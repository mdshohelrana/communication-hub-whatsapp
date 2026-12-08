using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using UnifiedMessaging.Api.Adapters;
using UnifiedMessaging.Api.Adapters.LinkedIn;
using UnifiedMessaging.Api.Adapters.WhatsApp;
using UnifiedMessaging.Api.Auth;
using UnifiedMessaging.Api.Contracts;
using UnifiedMessaging.Api.Data;
using UnifiedMessaging.Api.Models;
using UnifiedMessaging.Api.Realtime;
using UnifiedMessaging.Api.Webhooks;

namespace UnifiedMessaging.Api.Endpoints;

public static class AccountEndpoints
{
    public static void MapAccountEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/api/accounts").WithTags("Accounts");

        // Create an account, owned by the caller's API key. The password is
        // required and set once; every /api/accounts/{id}/* call must then send
        // both X-Api-Key (this client) and X-Account-Password (this account).
        group.MapPost("/", async (CreateAccountRequest req, ProviderResolver resolver, HttpRequest http, AppDbContext db, CancellationToken ct) =>
        {
            var (client, clientError) = await ClientAuth.ResolveAsync(http, db, ct);
            if (clientError is not null) return clientError;

            if (!resolver.Supports(req.Provider))
                return Results.BadRequest(new { error = $"Unknown provider '{req.Provider}'." });
            if (string.IsNullOrWhiteSpace(req.Password) || req.Password.Length < 6)
                return Results.BadRequest(new { error = "password is required (min 6 chars)" });

            var account = new UnifiedAccount
            {
                ClientId = client!.Id,
                Provider = req.Provider,
                DisplayName = req.DisplayName,
                PasswordHash = AccountPasswords.Hash(req.Password),
            };
            db.Accounts.Add(account);
            await db.SaveChangesAsync();
            return Results.Created($"/api/accounts/{account.Id}", account);
        });

        // Only this client's own accounts.
        group.MapGet("/", async (HttpRequest http, AppDbContext db, CancellationToken ct) =>
        {
            var (client, clientError) = await ClientAuth.ResolveAsync(http, db, ct);
            if (clientError is not null) return clientError;

            var accounts = await db.Accounts.AsNoTracking()
                .Where(a => a.ClientId == client!.Id)
                .OrderByDescending(a => a.CreatedAt)
                .ToListAsync(ct);
            return Results.Ok(accounts);
        });

        // Requires the password (returns the account, or verifies credentials).
        group.MapGet("/{id:guid}", async (Guid id, HttpRequest http, AppDbContext db, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            return error ?? Results.Ok(account);
        });

        // Begin the connect flow (QR for WhatsApp, cookie+proxy for LinkedIn, OAuth redirect for others).
        // Optional JSON body carries provider-specific connect input, e.g. for LinkedIn:
        //   { "li_at": "...", "jsessionid": "...", "proxyUrl": "http://user:pass@host:port", "userAgent": "..." }
        group.MapPost("/{id:guid}/connect", async (
            Guid id, HttpRequest http, ProviderResolver resolver, AppDbContext db,
            AccountRealtimeNotifier notifier, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;

            var credentials = await ReadCredentialsAsync(http, ct);

            var adapter = resolver.Get(account!.Provider);

            ConnectResult result;
            try
            {
                result = await adapter.ConnectAccountAsync(
                    new ConnectRequest(account.Id, account.Provider, account.DisplayName, credentials), ct);
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = $"connector unavailable: {ex.Message}" },
                    statusCode: StatusCodes.Status502BadGateway);
            }

            account.Status = result.Status;
            // Keep the last-used proxy so the console can prefill it next time;
            // a reconnect that supplies none (reusing the saved session) keeps
            // whatever was there before instead of blanking it out.
            if (credentials?.TryGetValue("proxyUrl", out var proxyUrl) is true && !string.IsNullOrWhiteSpace(proxyUrl))
                account.ProxyUrl = proxyUrl;
            account.UpdatedAt = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);

            if (result.QrImageDataUrl is not null)
                await notifier.QrAsync(account.Id, result.QrImageDataUrl);
            await notifier.StatusAsync(account.Id, result.Status);

            return Results.Ok(result);
        });

        group.MapGet("/{id:guid}/connect", async (
            Guid id, HttpRequest http, ProviderResolver resolver, AppDbContext db, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;

            var result = await resolver.Get(account!.Provider).GetConnectStatusAsync(id, ct);
            return Results.Ok(result);
        });

        // End the provider session and wipe stored credentials (next connect = fresh QR / cookie).
        group.MapPost("/{id:guid}/logout", async (
            Guid id, HttpRequest http, ProviderResolver resolver, AppDbContext db,
            AccountRealtimeNotifier notifier, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;

            // Adapters swallow "connector unreachable" — we still clear local state.
            await resolver.Get(account!.Provider).LogoutAsync(id, ct);

            account.Status = AccountStatus.Disconnected;
            account.ExternalAccountId = null;
            account.UpdatedAt = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);
            await notifier.StatusAsync(id, AccountStatus.Disconnected);

            return Results.Ok(new { status = "logged_out" });
        });

        // Send an outbound message through this account.
        group.MapPost("/{id:guid}/messages", async (
            Guid id, HttpRequest http, SendMessageRequest req, ProviderResolver resolver, AppDbContext db,
            CustomerWebhookDispatcher dispatcher, ConversationService conversations, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            if (string.IsNullOrEmpty(req.Text) && req.Media is null)
                return Results.BadRequest(new { error = "provide 'text' or 'media'" });
            if (req.Media is { } m && string.IsNullOrEmpty(m.Url) && string.IsNullOrEmpty(m.DataBase64))
                return Results.BadRequest(new { error = "media needs 'url' or 'dataBase64'" });

            var adapter = resolver.Get(account.Provider);

            UnifiedMessage message;
            try
            {
                message = req.Media is { } media
                    ? await adapter.SendMediaAsync(id.ToString(), req.ChatId, media, ct)
                    : await adapter.SendMessageAsync(id.ToString(), req.ChatId, req.Text!,
                        req.ReplyToMessageId, req.Mentions, ct);
            }
            catch (ConnectorException ex)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
            catch (HttpRequestException ex)
            {
                return Results.Json(new { error = $"connector unreachable: {ex.Message}" },
                    statusCode: StatusCodes.Status502BadGateway);
            }

            return await PersistOutboundAsync(message, db, dispatcher, conversations, id, ct);
        });

        // Create a poll.
        group.MapPost("/{id:guid}/polls", async (
            Guid id, HttpRequest http, SendPollRequest req, ProviderResolver resolver, AppDbContext db,
            CustomerWebhookDispatcher dispatcher, ConversationService conversations, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });
            if (string.IsNullOrWhiteSpace(req.Name) || req.Options is not { Length: >= 2 })
                return Results.BadRequest(new { error = "poll needs a name and at least 2 options" });

            var adapter = resolver.Get(account.Provider);
            UnifiedMessage message;
            try
            {
                message = await adapter.SendPollAsync(
                    id.ToString(), req.ChatId, req.Name, req.Options,
                    Math.Clamp(req.SelectableCount, 1, req.Options.Length), ct);
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }

            return await PersistOutboundAsync(message, db, dispatcher, conversations, id, ct);
        });

        // React to a message with an emoji (Emoji = "" removes the reaction).
        group.MapPost("/{id:guid}/reactions", async (
            Guid id, HttpRequest http, SendReactionRequest req, AppDbContext db,
            WhatsAppConnectorClient connector, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            var jid = req.ChatId.Contains('@') ? req.ChatId : $"{req.ChatId.TrimStart('+')}@s.whatsapp.net";
            try
            {
                await connector.SendReactionAsync(
                    id, jid, req.TargetMessageId, req.TargetFromMe, req.TargetParticipant, req.Emoji, ct);
                return Results.Accepted($"/api/accounts/{id}/messages",
                    new { status = req.Emoji == "" ? "reaction_removed" : "reaction_sent" });
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // ---- Post engagement (LinkedIn-only) ----

        group.MapPost("/{id:guid}/posts/react", async (
            Guid id, HttpRequest http, ReactToPostRequest req, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "post reactions are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                var result = await connector.ReactAsync(id, req.PostUrn, req.ReactionType, ct);
                db.PostEngagements.Add(new PostEngagement
                {
                    AccountId = id, Provider = "linkedin", PostUrn = req.PostUrn,
                    ActionType = "react", ReactionType = req.ReactionType, ProviderActionId = result.Id,
                });
                await db.SaveChangesAsync(ct);
                return Results.Ok(new { status = "reacted", providerActionId = result.Id });
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        group.MapDelete("/{id:guid}/posts/react", async (
            Guid id, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct, string postUrn) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "post reactions are LinkedIn-only" });

            try
            {
                await connector.UnreactAsync(id, postUrn, ct);
                db.PostEngagements.Add(new PostEngagement { AccountId = id, Provider = "linkedin", PostUrn = postUrn, ActionType = "unreact" });
                await db.SaveChangesAsync(ct);
                return Results.Ok(new { status = "removed" });
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        group.MapPost("/{id:guid}/posts/comment", async (
            Guid id, HttpRequest http, CommentOnPostRequest req, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "post comments are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                var result = await connector.CommentAsync(id, req.PostUrn, req.Text, ct);
                db.PostEngagements.Add(new PostEngagement
                {
                    AccountId = id, Provider = "linkedin", PostUrn = req.PostUrn,
                    ActionType = "comment", CommentText = req.Text, ProviderActionId = result.Id,
                });
                await db.SaveChangesAsync(ct);
                return Results.Ok(new { status = "commented", providerActionId = result.Id });
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // Notifications synced in by the connector's poller — reads from our DB,
        // same pattern as /messages (the connector keeps it fresh in the background).
        group.MapGet("/{id:guid}/notifications", async (
            Guid id, HttpRequest http, AppDbContext db, CancellationToken ct, int take = 50) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "notifications are LinkedIn-only" });

            var rows = await db.Notifications.AsNoTracking()
                .Where(n => n.AccountId == id)
                .OrderByDescending(n => n.OccurredAt)
                .Take(Math.Clamp(take, 1, 200))
                .ToListAsync(ct);
            return Results.Ok(rows);
        });

        // Newsletters, newsletter issues, groups and events the follow poller has stored,
        // newest first. ?kind= narrows to one of newsletter|newsletter_issue|group|event|invitation.
        group.MapGet("/{id:guid}/followed-items", async (
            Guid id, HttpRequest http, AppDbContext db, CancellationToken ct, string? kind = null, int take = 50) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "followed items are LinkedIn-only" });

            var rows = await db.FollowedItems.AsNoTracking()
                .Where(x => x.AccountId == id && (kind == null || x.Kind == kind))
                .OrderByDescending(x => x.DetectedAt)
                .Take(Math.Clamp(take, 1, 200))
                .ToListAsync(ct);
            return Results.Ok(rows);
        });

        // The account's own home feed — fetched live on demand, stored + deduped, rows returned.
        group.MapGet("/{id:guid}/feed", async (
            Guid id, HttpRequest http, AppDbContext db, LinkedInConnectorClient connector, CancellationToken ct, int take = 20) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "the feed is LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                var posts = await connector.GetFeedAsync(id, take, ct);
                return Results.Ok(await StorePostsAsync(db, id, "linkedin", posts, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // The logged-in account's own posts — no profile urn needed, same shape as /feed.
        group.MapGet("/{id:guid}/posts", async (
            Guid id, HttpRequest http, AppDbContext db, LinkedInConnectorClient connector, CancellationToken ct, int take = 20) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "posts are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                var posts = await connector.GetMyPostsAsync(id, take, ct);
                return Results.Ok(await StorePostsAsync(db, id, "linkedin", posts, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // Who reacted to a post (read-only, on demand) — profile urns + raw reaction
        // codes; not persisted (live, changes over time, no natural dedupe key).
        // :postUrn MUST be the post's ShareUrn (ugcPost:/share:), not ProviderPostUrn
        // (activity:) — confirmed live that the activity urn silently returns zero
        // results instead of erroring, which looks like "no reactions" when it's
        // really the wrong urn.
        group.MapGet("/{id:guid}/posts/{postUrn}/reactions", async (
            Guid id, string postUrn, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct, int take = 20, int start = 0) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "reactions are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                return Results.Ok(await connector.GetReactionsAsync(id, postUrn, take, start, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // Who reposted a post (read-only, on demand) — no timestamp available.
        // :postUrn should be the post's ShareUrn, same requirement as reactions above.
        group.MapGet("/{id:guid}/posts/{postUrn}/reposts", async (
            Guid id, string postUrn, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "reposts are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                return Results.Ok(await connector.GetRepostsAsync(id, postUrn, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // Comments on a post (read-only, on demand) — who wrote what, and when.
        // socialDetailUrn comes from a post's own SocialDetailUrn field (from /feed
        // or /posts), not its ProviderPostUrn. Not persisted, same reasoning as reactions.
        group.MapGet("/{id:guid}/comments", async (
            Guid id, string socialDetailUrn, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct, int take = 10, int start = 0) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "comments are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                return Results.Ok(await connector.GetCommentsAsync(id, socialDetailUrn, take, start, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // Newsletters the account is subscribed to, 10 per page from ?start= (read-only,
        // on demand — see LinkedInConnectorClient.GetMyNewslettersAsync). Not persisted.
        group.MapGet("/{id:guid}/newsletters", async (
            Guid id, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct, int start = 0) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "newsletters are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                return Results.Ok(await connector.GetMyNewslettersAsync(id, start, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // A LinkedIn Newsletter's metadata by its public slug (read-only, on demand) —
        // not persisted, same reasoning as reactions/reposts. :slug is the last path
        // segment of linkedin.com/newsletters/<slug>.
        group.MapGet("/{id:guid}/newsletters/{slug}", async (
            Guid id, string slug, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "newsletters are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                return Results.Ok(await connector.GetNewsletterAsync(id, slug, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // A newsletter's issues, newest first (read-only, on demand). :seriesUrn comes
        // from the SeriesUrn field returned above.
        group.MapGet("/{id:guid}/newsletters/{seriesUrn}/issues", async (
            Guid id, string seriesUrn, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct, int take = 6, int start = 0) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "newsletters are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                return Results.Ok(await connector.GetNewsletterIssuesAsync(id, seriesUrn, take, start, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // A specific member's posts — same fetch-store-return shape as /feed.
        group.MapGet("/{id:guid}/profiles/{profileUrn}/posts", async (
            Guid id, string profileUrn, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct, int take = 20) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "profile posts are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                var posts = await connector.GetProfilePostsAsync(id, profileUrn, take, ct);
                return Results.Ok(await StorePostsAsync(db, id, "linkedin", posts, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // List the groups the account is in. WhatsApp: so you can grab a group JID to
        // message. LinkedIn: one page ({ total, groups }) of the groups it's a member of.
        group.MapGet("/{id:guid}/groups", async (
            Guid id, HttpRequest http, AppDbContext db, WhatsAppConnectorClient connector,
            LinkedInConnectorClient linkedIn, CancellationToken ct, int take = 10, int start = 0) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider is not ("whatsapp" or "linkedin"))
                return Results.BadRequest(new { error = "group listing is WhatsApp/LinkedIn-only" });

            try
            {
                if (account.Provider == "linkedin")
                    return account.Status != AccountStatus.Connected
                        ? Results.Conflict(new { error = $"Account is '{account.Status}', not connected." })
                        : Results.Ok(await linkedIn.GetMyGroupsAsync(id, take, start, ct));
                return Results.Ok(await connector.GetGroupsAsync(id, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // One group's details. WhatsApp: full metadata + participants, by group JID.
        // LinkedIn: by the number in linkedin.com/groups/<id>/.
        group.MapGet("/{id:guid}/groups/{groupJid}", async (
            Guid id, string groupJid, HttpRequest http, AppDbContext db,
            WhatsAppConnectorClient connector, LinkedInConnectorClient linkedIn, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider is not ("whatsapp" or "linkedin"))
                return Results.BadRequest(new { error = "groups are WhatsApp/LinkedIn-only" });

            try
            {
                if (account.Provider == "linkedin")
                    return account.Status != AccountStatus.Connected
                        ? Results.Conflict(new { error = $"Account is '{account.Status}', not connected." })
                        : Results.Ok(await linkedIn.GetGroupAsync(id, groupJid, ct));
                return Results.Content(await connector.GetGroupMetadataAsync(id, groupJid, ct), "application/json");
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // A LinkedIn group's posts — same fetch-store-return shape as /feed.
        group.MapGet("/{id:guid}/groups/{groupId}/posts", async (
            Guid id, string groupId, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct, int take = 10, int start = 0) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "group posts are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                var posts = await connector.GetGroupPostsAsync(id, groupId, take, start, ct);
                return Results.Ok(await StorePostsAsync(db, id, "linkedin", posts, ct, $"urn:li:fsd_group:{groupId}"));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // The LinkedIn account's events — ids only; /events/{eventId} has the details. Not persisted.
        group.MapGet("/{id:guid}/events", async (
            Guid id, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct, int take = 10, int start = 0) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "events are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                return Results.Ok(await connector.GetMyEventsAsync(id, take, start, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // A LinkedIn event's details by the number in linkedin.com/events/<id>/. Not persisted.
        group.MapGet("/{id:guid}/events/{eventId}", async (
            Guid id, string eventId, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient connector, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "events are LinkedIn-only" });
            if (account.Status != AccountStatus.Connected)
                return Results.Conflict(new { error = $"Account is '{account.Status}', not connected." });

            try
            {
                return Results.Ok(await connector.GetEventAsync(id, eventId, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        });

        // Inbox view: one row per chat, newest first.
        group.MapGet("/{id:guid}/conversations", async (
            Guid id, HttpRequest http, AppDbContext db, CancellationToken ct, int take = 100) =>
        {
            var (_, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;

            var rows = await db.Conversations.AsNoTracking()
                .Where(c => c.AccountId == id)
                .OrderByDescending(c => c.LastMessageAt ?? c.UpdatedAt)
                .Take(Math.Clamp(take, 1, 500))
                .ToListAsync(ct);
            return Results.Ok(rows);
        });

        // Mark a conversation read: resets our unread count, and for WhatsApp
        // also sends real read receipts (blue ticks) — best-effort, since a
        // connector hiccup shouldn't block the local read-state update.
        group.MapPost("/{id:guid}/conversations/{chatId}/read", async (
            Guid id, string chatId, HttpRequest http, AppDbContext db,
            WhatsAppConnectorClient waConnector, ILoggerFactory loggerFactory, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;

            var updated = await db.Conversations
                .Where(c => c.AccountId == id && c.ChatId == chatId)
                .ExecuteUpdateAsync(s => s.SetProperty(c => c.UnreadCount, 0), ct);
            if (updated == 0) return Results.NotFound();

            if (account!.Provider == "whatsapp")
            {
                try { await waConnector.MarkReadAsync(id, chatId, ct); }
                catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
                {
                    loggerFactory.CreateLogger("AccountEndpoints")
                        .LogWarning(ex, "WhatsApp read-receipt failed for {AccountId}/{ChatId}", id, chatId);
                }
            }

            return Results.NoContent();
        });

        // Optional filters: ?direction=inbound|outbound  ?chatId=<jid>  ?take=
        group.MapGet("/{id:guid}/messages", async (
            Guid id, HttpRequest http, AppDbContext db, CancellationToken ct,
            string? direction = null, string? chatId = null, int take = 50) =>
        {
            var (_, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;

            var q = db.Messages.AsNoTracking().Include(m => m.Attachments).Where(m => m.AccountId == id);
            if (direction is MessageDirection.Inbound or MessageDirection.Outbound)
                q = q.Where(m => m.Direction == direction);
            if (!string.IsNullOrWhiteSpace(chatId))
                q = q.Where(m => m.ChatId == chatId);

            var rows = await q.OrderByDescending(m => m.Timestamp)
                .Take(Math.Clamp(take, 1, 200))
                .ToListAsync(ct);
            return Results.Ok(rows);
        });

        // WhatsApp connector debug buffer (not per-account; dev troubleshooting only).
        app.MapGet("/api/whatsapp/debug/events", async (WhatsAppConnectorClient connector, CancellationToken ct) =>
        {
            try
            {
                return Results.Content(await connector.GetDebugEventsAsync(ct), "application/json");
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = $"connector unreachable: {ex.Message}" },
                    statusCode: StatusCodes.Status502BadGateway);
            }
        }).WithTags("Debug");

        // LinkedIn connector debug buffer (not per-account; dev troubleshooting only).
        app.MapGet("/api/linkedin/debug/events", async (LinkedInConnectorClient connector, CancellationToken ct) =>
        {
            try
            {
                return Results.Content(await connector.GetDebugEventsAsync(ct), "application/json");
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = $"connector unreachable: {ex.Message}" },
                    statusCode: StatusCodes.Status502BadGateway);
            }
        }).WithTags("Debug");

        // Login-failure screenshots for one LinkedIn account (see login.js in the connector).
        group.MapGet("/{id:guid}/linkedin/debug/screenshots", async (
            Guid id, HttpRequest http, AppDbContext db, LinkedInConnectorClient connector, CancellationToken ct) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "debug screenshots are LinkedIn-only" });

            try
            {
                return Results.Ok(await connector.GetDebugScreenshotsAsync(id, ct));
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        }).WithTags("Debug");

        group.MapGet("/{id:guid}/linkedin/debug/screenshot", async (
            Guid id, HttpRequest http, AppDbContext db, LinkedInConnectorClient connector,
            CancellationToken ct, string? file = null) =>
        {
            var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
            if (error is not null) return error;
            if (account!.Provider != "linkedin")
                return Results.BadRequest(new { error = "debug screenshots are LinkedIn-only" });

            try
            {
                var png = await connector.GetDebugScreenshotAsync(id, file, ct);
                return Results.File(png, "image/png");
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
            }
        }).WithTags("Debug");
    }

    /// <summary>
    /// Reads the optional connect body as a flat string->string map. Tolerates an
    /// empty body (WhatsApp sends none) and non-string JSON values (coerced to text).
    /// </summary>
    private static async Task<Dictionary<string, string>?> ReadCredentialsAsync(HttpRequest http, CancellationToken ct)
    {
        if (http.ContentLength is null or 0) return null;

        try
        {
            using var doc = await JsonDocument.ParseAsync(http.Body, cancellationToken: ct);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return null;

            var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                var value = prop.Value.ValueKind switch
                {
                    JsonValueKind.String => prop.Value.GetString(),
                    JsonValueKind.Null or JsonValueKind.Undefined => null,
                    _ => prop.Value.GetRawText(),
                };
                if (value is not null) map[prop.Name] = value;
            }
            return map.Count > 0 ? map : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    /// <summary>
    /// Dedupe + store connector-fetched posts, then return the rows that
    /// belong to this fetch (whether newly inserted or already on file).
    /// </summary>
    private static async Task<List<UnifiedPost>> StorePostsAsync(
        AppDbContext db, Guid accountId, string provider, List<ConnectorPost> fetched, CancellationToken ct,
        string? groupUrn = null)
    {
        var result = new List<UnifiedPost>();
        foreach (var p in fetched)
        {
            var existing = await db.Posts.FirstOrDefaultAsync(
                x => x.AccountId == accountId && x.ProviderPostUrn == p.ProviderPostUrn, ct);

            // Refresh a previously-stored post too — not just insert-if-new — so a
            // schema/extraction change (or a count that's simply gone up since last
            // fetch) actually reaches rows the account already had before that change.
            var post = existing ?? new UnifiedPost { AccountId = accountId, Provider = provider, ProviderPostUrn = p.ProviderPostUrn };
            ApplyPostFields(post, p);
            post.GroupUrn ??= groupUrn;

            if (existing is null) db.Posts.Add(post);
            result.Add(post);
        }
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            // Lost a race with a concurrent fetch inserting the same post — fine,
            // the row exists either way; nothing further to reconcile here.
        }
        return result;
    }

    /// <summary>Every field a ConnectorPost carries, onto a UnifiedPost row — the one
    /// place both the on-demand fetch (StorePostsAsync) and the poller's ingest
    /// endpoint (WebhookIngestEndpoints) map fields, so neither drifts from the other.</summary>
    public static void ApplyPostFields(UnifiedPost post, ConnectorPost p)
    {
        post.AuthorName = p.AuthorName;
        post.AuthorUrn = p.AuthorUrn;
        post.Text = p.Text;
        post.Url = p.Url;
        post.PublishedAt = p.PublishedAt is > 0
            ? DateTimeOffset.FromUnixTimeMilliseconds(p.PublishedAt.Value).UtcDateTime
            : post.PublishedAt;
        post.Images = p.Images ?? [];
        post.Videos = p.Videos ?? [];
        post.ReactionCount = p.ReactionCount;
        post.CommentCount = p.CommentCount;
        post.SocialDetailUrn = p.SocialDetailUrn;
        post.SocialDetailUrnEncoded = p.SocialDetailUrnEncoded;
        post.ShareUrn = p.ShareUrn;
        post.IsRepost = p.IsRepost;
        post.QuoteText = p.QuoteText;
        post.RepostedPostUrn = p.RepostedPost?.ProviderPostUrn;
        post.ArticleTitle = p.Article?.Title;
        post.ArticleUrl = p.Article?.Url;
        post.DocumentTitle = p.Document?.Title;
        post.DocumentUrl = p.Document?.Url;
        post.DocumentPageCount = p.Document?.PageCount;
        post.RawJson = JsonSerializer.Serialize(p);
    }

    internal static async Task<IResult> PersistOutboundAsync(
        UnifiedMessage message, AppDbContext db, CustomerWebhookDispatcher dispatcher,
        ConversationService conversations, Guid accountId, CancellationToken ct)
    {
        var already = message.ProviderMessageId is not null && await db.Messages.AnyAsync(
            m => m.AccountId == message.AccountId && m.ProviderMessageId == message.ProviderMessageId, ct);
        if (already)
            return Results.Accepted($"/api/accounts/{accountId}/messages", new { status = "sent", deduped = true });

        db.Messages.Add(message);
        await conversations.ApplyMessageAsync(message, ct);
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return Results.Accepted($"/api/accounts/{accountId}/messages", new { status = "sent", deduped = true });
        }

        await dispatcher.DispatchAsync(WebhookEvent.Message(message), message.Id, ct);
        return Results.Accepted($"/api/accounts/{accountId}/messages/{message.Id}", message);
    }
}
