using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using UnifiedMessaging.Api.Adapters;
using UnifiedMessaging.Api.Adapters.LinkedIn;
using UnifiedMessaging.Api.Adapters.WhatsApp;
using UnifiedMessaging.Api.Contracts;
using UnifiedMessaging.Api.Data;
using UnifiedMessaging.Api.Models;
using UnifiedMessaging.Api.Realtime;
using UnifiedMessaging.Api.Webhooks;

namespace UnifiedMessaging.Api.Endpoints;

/// <summary>
/// Endpoints the Node/Baileys connector calls. In production these sit behind a
/// shared-secret check (see <c>ConnectorAuth</c> in Program.cs).
/// </summary>
public static class WebhookIngestEndpoints
{
    // camelCase connector JSON -> PascalCase ConnectorPost record; HttpClient's
    // ReadFromJsonAsync defaults to this automatically, plain JsonSerializer doesn't.
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private static string? Str(JsonElement el, string prop) =>
        el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    public static void MapConnectorEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/api").WithTags("Connector");

        // ---- Inbound messages from any provider connector ----
        group.MapPost("/webhooks/{provider}", async (
            string provider, HttpRequest request, ProviderResolver resolver, AppDbContext db,
            CustomerWebhookDispatcher dispatcher, ConversationService conversations,
            ILoggerFactory lf, CancellationToken ct) =>
        {
            var logger = lf.CreateLogger("WebhookIngest");

            if (!resolver.Supports(provider))
                return Results.BadRequest(new { error = $"Unknown provider '{provider}'." });

            var adapter = resolver.Get(provider);

            using var doc = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            var payload = doc.RootElement;

            if (adapter is WhatsAppAdapter wa)
            {
                // Emoji reactions — events, not messages.
                if (WhatsAppAdapter.IsReaction(payload))
                {
                    var reaction = wa.ParseReaction(payload);
                    if (reaction is null) return Results.Ok(new { ignored = true });
                    await dispatcher.DispatchAsync(WebhookEvent.Reaction(reaction), ct: ct);
                    return Results.Ok(new { reaction = true });
                }

                // Group membership / metadata changes.
                if (WhatsAppAdapter.IsGroupEvent(payload))
                {
                    var g = wa.ParseGroupEvent(payload);
                    if (g is null) return Results.Ok(new { ignored = true });
                    if (g.Subject is not null)
                        await conversations.SetGroupNameAsync(g.AccountId, g.GroupJid, g.Subject, ct);
                    await db.SaveChangesAsync(ct);
                    await dispatcher.DispatchAsync(WebhookEvent.Group(g), ct: ct);
                    return Results.Ok(new { groupEvent = g.Type });
                }

                // Poll votes (decrypted + aggregated by the connector).
                if (WhatsAppAdapter.IsPollVote(payload))
                {
                    var v = wa.ParsePollVote(payload);
                    if (v is null) return Results.Ok(new { ignored = true });
                    await dispatcher.DispatchAsync(WebhookEvent.PollVote(v), ct: ct);
                    return Results.Ok(new { pollVote = true });
                }
            }

            UnifiedMessage? message;
            try
            {
                message = adapter.ParseIncoming(payload);
            }
            catch (Exception ex)
            {
                // Never 500 the connector over one weird payload — log the raw and move on.
                logger.LogError(ex, "Failed to parse inbound {Provider} payload: {Raw}",
                    provider, payload.GetRawText());
                return Results.Ok(new { ignored = true, parseError = ex.Message });
            }
            if (message is null) return Results.Ok(new { ignored = true });

            // Idempotency: the connector may redeliver. Unique index on
            // (AccountId, ProviderMessageId) is the backstop; check first to avoid noise.
            if (message.ProviderMessageId is not null)
            {
                var exists = await db.Messages.AnyAsync(
                    m => m.AccountId == message.AccountId && m.ProviderMessageId == message.ProviderMessageId, ct);
                if (exists)
                {
                    logger.LogDebug("Duplicate message {Id} ignored", message.ProviderMessageId);
                    return Results.Ok(new { duplicate = true });
                }
            }

            db.Messages.Add(message);
            await conversations.ApplyMessageAsync(message, ct);
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException)
            {
                // Lost a race: either the same message (a true duplicate) or the first conversation row,
                // when two messages of a new chat arrive at once. Only the first is a duplicate.
                db.ChangeTracker.Clear();
                var duplicate = message.ProviderMessageId is not null && await db.Messages.AnyAsync(
                    m => m.AccountId == message.AccountId && m.ProviderMessageId == message.ProviderMessageId, ct);
                if (duplicate)
                {
                    logger.LogDebug("Duplicate message {Id} ignored (unique index)", message.ProviderMessageId);
                    return Results.Ok(new { duplicate = true });
                }
                // The conversation exists now — retry once against it.
                db.Messages.Add(message);
                await conversations.ApplyMessageAsync(message, ct);
                await db.SaveChangesAsync(ct);
            }

            await dispatcher.DispatchAsync(WebhookEvent.Message(message), message.Id, ct);
            return Results.Ok(new { id = message.Id });
        });

        // ---- Notifications synced in by a provider connector (LinkedIn's poller) ----
        group.MapPost("/webhooks/{provider}/notifications", async (
            string provider, HttpRequest request, AppDbContext db, ILoggerFactory lf, CancellationToken ct) =>
        {
            var logger = lf.CreateLogger("WebhookIngest");
            using var doc = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            var payload = doc.RootElement;

            if (!payload.TryGetProperty("accountId", out var accEl) ||
                !Guid.TryParse(accEl.GetString(), out var accountId) ||
                !payload.TryGetProperty("notification", out var n) ||
                !n.TryGetProperty("providerNotificationId", out var idEl) ||
                idEl.GetString() is not { } providerNotificationId)
            {
                return Results.Ok(new { ignored = true });
            }

            var exists = await db.Notifications.AnyAsync(
                x => x.AccountId == accountId && x.ProviderNotificationId == providerNotificationId, ct);
            if (exists) return Results.Ok(new { duplicate = true });

            string? Str(string prop) =>
                n.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

            var occurredAtMs = n.TryGetProperty("occurredAt", out var oa) && oa.TryGetInt64(out var ms) ? ms : (long?)null;

            db.Notifications.Add(new UnifiedNotification
            {
                AccountId = accountId,
                Provider = provider,
                ProviderNotificationId = providerNotificationId,
                Type = Str("type"),
                Text = Str("text"),
                ActorName = Str("actorName"),
                ActorUrn = Str("actorUrn"),
                OccurredAt = occurredAtMs is > 0 ? DateTimeOffset.FromUnixTimeMilliseconds(occurredAtMs.Value).UtcDateTime : DateTime.UtcNow,
                RawJson = n.GetRawText(),
            });
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException) // lost the race with a concurrent insert of the same notification
            {
                logger.LogDebug("Duplicate notification {Id} ignored", providerNotificationId);
                return Results.Ok(new { duplicate = true });
            }
            return Results.Ok(new { stored = true });
        });

        // ---- A new post detected by a provider connector's poller ----
        group.MapPost("/webhooks/{provider}/posts", async (
            string provider, HttpRequest request, AppDbContext db, CustomerWebhookDispatcher dispatcher,
            ILoggerFactory lf, CancellationToken ct) =>
        {
            var logger = lf.CreateLogger("WebhookIngest");
            using var doc = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            var payload = doc.RootElement;

            if (!payload.TryGetProperty("accountId", out var accEl) ||
                !Guid.TryParse(accEl.GetString(), out var accountId) ||
                !payload.TryGetProperty("post", out var p) ||
                !p.TryGetProperty("providerPostUrn", out var urnEl) ||
                urnEl.GetString() is not { } providerPostUrn)
            {
                return Results.Ok(new { ignored = true });
            }

            var exists = await db.Posts.AnyAsync(x => x.AccountId == accountId && x.ProviderPostUrn == providerPostUrn, ct);
            if (exists) return Results.Ok(new { duplicate = true });

            // Deserialize into the same ConnectorPost the on-demand /feed and /posts
            // endpoints already use, and share their exact field mapping (images,
            // videos, document, article, reaction/comment counts, repost info) —
            // a post detected by the poller gets identical fidelity to one fetched
            // on demand, instead of a hand-picked subset of fields.
            var connectorPost = JsonSerializer.Deserialize<ConnectorPost>(p.GetRawText(), JsonOptions);
            if (connectorPost is null) return Results.Ok(new { ignored = true });

            var post = new UnifiedPost { AccountId = accountId, Provider = provider, ProviderPostUrn = providerPostUrn };
            AccountEndpoints.ApplyPostFields(post, connectorPost);
            db.Posts.Add(post);
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException)
            {
                logger.LogDebug("Duplicate post {Urn} ignored", providerPostUrn);
                return Results.Ok(new { duplicate = true });
            }

            await dispatcher.DispatchAsync(WebhookEvent.Post(post), post.Id, ct);
            return Results.Ok(new { id = post.Id });
        });

        // ---- One full list from a connector's follow poller: the account's newsletters,
        // groups or events, or one newsletter's latest issues. Stores what's new; see
        // FollowScope for why the first list of a scope is stored without webhooks. ----
        group.MapPost("/webhooks/{provider}/items", async (
            string provider, HttpRequest request, AppDbContext db, CustomerWebhookDispatcher dispatcher,
            CancellationToken ct) =>
        {
            using var doc = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            var payload = doc.RootElement;

            if (!payload.TryGetProperty("accountId", out var accEl) ||
                !Guid.TryParse(accEl.GetString(), out var accountId) ||
                Str(payload, "kind") is not { } kind ||
                kind is not ("newsletter" or "newsletter_issue" or "group" or "event" or "invitation") ||
                !payload.TryGetProperty("items", out var itemsEl) || itemsEl.ValueKind != JsonValueKind.Array)
            {
                return Results.Ok(new { ignored = true });
            }
            var parentId = Str(payload, "parentId");

            var fresh = new List<FollowedItem>();
            foreach (var it in itemsEl.EnumerateArray())
            {
                if (Str(it, "id") is not { } itemId || fresh.Any(x => x.ProviderItemId == itemId)) continue;
                if (await db.FollowedItems.AnyAsync(
                        x => x.AccountId == accountId && x.Kind == kind && x.ProviderItemId == itemId, ct))
                    continue;
                fresh.Add(new FollowedItem
                {
                    AccountId = accountId,
                    Provider = provider,
                    Kind = kind,
                    ProviderItemId = itemId,
                    ParentId = parentId,
                    Title = Str(it, "title"),
                    Url = Str(it, "url"),
                    RawJson = it.TryGetProperty("data", out var data) ? data.GetRawText() : null,
                });
            }

            var notify = await FollowScope.WatchedSinceAsync(db, accountId, parentId is null ? kind : $"{kind}:{parentId}", ct) is not null;
            db.FollowedItems.AddRange(fresh);
            await db.SaveChangesAsync(ct);

            if (notify)
                foreach (var item in fresh)
                    await dispatcher.DispatchAsync(WebhookEvent.Followed(item), item.Id, ct);
            return Results.Ok(new { stored = fresh.Count, notified = notify ? fresh.Count : 0 });
        });

        // ---- One group's latest posts from a connector's follow poller — stored as regular
        // posts tagged with the group, same first-list-is-silent rule as /items. ----
        group.MapPost("/webhooks/{provider}/groups/posts", async (
            string provider, HttpRequest request, AppDbContext db, CustomerWebhookDispatcher dispatcher,
            CancellationToken ct) =>
        {
            using var doc = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            var payload = doc.RootElement;

            if (!payload.TryGetProperty("accountId", out var accEl) ||
                !Guid.TryParse(accEl.GetString(), out var accountId) ||
                Str(payload, "groupUrn") is not { } groupUrn ||
                !payload.TryGetProperty("posts", out var postsEl) || postsEl.ValueKind != JsonValueKind.Array)
            {
                return Results.Ok(new { ignored = true });
            }

            var fresh = new List<UnifiedPost>();
            foreach (var p in postsEl.EnumerateArray())
            {
                var connectorPost = JsonSerializer.Deserialize<ConnectorPost>(p.GetRawText(), JsonOptions);
                if (connectorPost?.ProviderPostUrn is not { } urn || fresh.Any(x => x.ProviderPostUrn == urn)) continue;
                if (await db.Posts.AnyAsync(x => x.AccountId == accountId && x.ProviderPostUrn == urn, ct)) continue;
                var post = new UnifiedPost { AccountId = accountId, Provider = provider, ProviderPostUrn = urn, GroupUrn = groupUrn };
                AccountEndpoints.ApplyPostFields(post, connectorPost);
                fresh.Add(post);
            }

            // A group feed is relevance-sorted, not newest-first, so a post missing from an
            // earlier list can still be old (seen live) — only posts published after we
            // started watching the group are news.
            var watchedSince = await FollowScope.WatchedSinceAsync(db, accountId, $"group_posts:{groupUrn}", ct);
            db.Posts.AddRange(fresh);
            await db.SaveChangesAsync(ct);

            var news = watchedSince is null ? [] : fresh.Where(p => p.PublishedAt > watchedSince).ToList();
            foreach (var post in news)
                await dispatcher.DispatchAsync(WebhookEvent.GroupPost(post), post.Id, ct);
            return Results.Ok(new { stored = fresh.Count, notified = news.Count });
        });

        // ---- A new comment on one of the account's own posts, detected by the poller ----
        group.MapPost("/webhooks/{provider}/posts/comments", async (
            string provider, HttpRequest request, AppDbContext db, CustomerWebhookDispatcher dispatcher,
            ILoggerFactory lf, CancellationToken ct) =>
        {
            var logger = lf.CreateLogger("WebhookIngest");
            using var doc = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            var payload = doc.RootElement;

            if (!payload.TryGetProperty("accountId", out var accEl) ||
                !Guid.TryParse(accEl.GetString(), out var accountId) ||
                !payload.TryGetProperty("postUrn", out var postUrnEl) ||
                postUrnEl.GetString() is not { } postUrn ||
                !payload.TryGetProperty("comment", out var c) ||
                !c.TryGetProperty("commentUrn", out var idEl) ||
                idEl.GetString() is not { } providerCommentId)
            {
                return Results.Ok(new { ignored = true });
            }

            var exists = await db.Comments.AnyAsync(x => x.AccountId == accountId && x.ProviderCommentId == providerCommentId, ct);
            if (exists) return Results.Ok(new { duplicate = true });

            string? Str(string prop) =>
                c.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            var createdAtMs = c.TryGetProperty("createdAt", out var ca) && ca.TryGetInt64(out var ms) ? ms : (long?)null;

            var comment = new UnifiedComment
            {
                AccountId = accountId,
                Provider = provider,
                PostUrn = postUrn,
                ProviderCommentId = providerCommentId,
                Text = Str("text"),
                AuthorName = Str("authorName"),
                AuthorUrn = Str("authorUrn"),
                OccurredAt = createdAtMs is > 0 ? DateTimeOffset.FromUnixTimeMilliseconds(createdAtMs.Value).UtcDateTime : DateTime.UtcNow,
                RawJson = c.GetRawText(),
            };
            db.Comments.Add(comment);
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException)
            {
                logger.LogDebug("Duplicate comment {Id} ignored", providerCommentId);
                return Results.Ok(new { duplicate = true });
            }

            await dispatcher.DispatchAsync(WebhookEvent.PostComment(comment), comment.Id, ct);
            return Results.Ok(new { id = comment.Id });
        });

        // ---- A new reaction on one of the account's own posts, detected by the poller ----
        group.MapPost("/webhooks/{provider}/posts/reactions", async (
            string provider, HttpRequest request, AppDbContext db, CustomerWebhookDispatcher dispatcher,
            ILoggerFactory lf, CancellationToken ct) =>
        {
            var logger = lf.CreateLogger("WebhookIngest");
            using var doc = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            var payload = doc.RootElement;

            if (!payload.TryGetProperty("accountId", out var accEl) ||
                !Guid.TryParse(accEl.GetString(), out var accountId) ||
                !payload.TryGetProperty("postUrn", out var postUrnEl) ||
                postUrnEl.GetString() is not { } postUrn ||
                !payload.TryGetProperty("reaction", out var r) ||
                !r.TryGetProperty("profileUrn", out var profEl) ||
                profEl.GetString() is not { } reactorProfileUrn)
            {
                return Results.Ok(new { ignored = true });
            }

            var exists = await db.PostReactions.AnyAsync(
                x => x.AccountId == accountId && x.PostUrn == postUrn && x.ReactorProfileUrn == reactorProfileUrn, ct);
            if (exists) return Results.Ok(new { duplicate = true });

            var reaction = new PostReaction
            {
                AccountId = accountId,
                Provider = provider,
                PostUrn = postUrn,
                ReactorProfileUrn = reactorProfileUrn,
                ReactionTypeCode = r.TryGetProperty("reactionTypeCode", out var tc) && tc.TryGetInt32(out var code) ? code : 0,
            };
            db.PostReactions.Add(reaction);
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException)
            {
                logger.LogDebug("Duplicate reaction from {Profile} ignored", reactorProfileUrn);
                return Results.Ok(new { duplicate = true });
            }

            await dispatcher.DispatchAsync(WebhookEvent.PostReacted(reaction), reaction.Id, ct);
            return Results.Ok(new { id = reaction.Id });
        });

        // ---- A new repost of one of the account's own posts, detected by the poller ----
        group.MapPost("/webhooks/{provider}/posts/reposts", async (
            string provider, HttpRequest request, AppDbContext db, CustomerWebhookDispatcher dispatcher,
            ILoggerFactory lf, CancellationToken ct) =>
        {
            var logger = lf.CreateLogger("WebhookIngest");
            using var doc = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            var payload = doc.RootElement;

            if (!payload.TryGetProperty("accountId", out var accEl) ||
                !Guid.TryParse(accEl.GetString(), out var accountId) ||
                !payload.TryGetProperty("postUrn", out var postUrnEl) ||
                postUrnEl.GetString() is not { } postUrn ||
                !payload.TryGetProperty("repost", out var rp) ||
                !rp.TryGetProperty("reposterUrn", out var profEl) ||
                profEl.GetString() is not { } reposterProfileUrn)
            {
                return Results.Ok(new { ignored = true });
            }

            var exists = await db.PostReposts.AnyAsync(
                x => x.AccountId == accountId && x.PostUrn == postUrn && x.ReposterProfileUrn == reposterProfileUrn, ct);
            if (exists) return Results.Ok(new { duplicate = true });

            string? Str(string prop) =>
                rp.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

            var repost = new PostRepost
            {
                AccountId = accountId,
                Provider = provider,
                PostUrn = postUrn,
                ReposterProfileUrn = reposterProfileUrn,
                ReposterName = Str("reposterName"),
                QuoteText = Str("quoteText"),
            };
            db.PostReposts.Add(repost);
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException)
            {
                logger.LogDebug("Duplicate repost from {Profile} ignored", reposterProfileUrn);
                return Results.Ok(new { duplicate = true });
            }

            await dispatcher.DispatchAsync(WebhookEvent.Reposted(repost), repost.Id, ct);
            return Results.Ok(new { id = repost.Id });
        });

        // ---- Connection status updates from any provider connector ----
        // (kept back-compatible: the WhatsApp connector still posts /internal/whatsapp/status)
        group.MapPost("/internal/{provider}/status", async (
            string provider, ConnectorStatusUpdate update, AppDbContext db, AccountRealtimeNotifier notifier,
            CustomerWebhookDispatcher dispatcher, CancellationToken ct) =>
        {
            if (!Guid.TryParse(update.AccountId, out var accountId)) return Results.BadRequest();

            var account = await db.Accounts.FindAsync([accountId], ct);
            if (account is null) return Results.NotFound();

            var mapped = update.Status switch
            {
                "connected" => AccountStatus.Connected,
                "waiting_for_scan" => AccountStatus.WaitingForScan,
                "waiting_for_credentials" => AccountStatus.WaitingForCredentials,
                "disconnected" => AccountStatus.Disconnected,
                "logged_out" => AccountStatus.NeedsReauth,
                _ => account.Status,
            };

            account.Status = mapped;
            if (update.ExternalAccountId is not null) account.ExternalAccountId = update.ExternalAccountId;
            account.UpdatedAt = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);

            await notifier.StatusAsync(accountId, mapped);

            if (mapped is AccountStatus.NeedsReauth)
                await dispatcher.DispatchAsync(WebhookEvent.AccountStatus(account, "account.needs_reauth"), ct: ct);
            else if (mapped is AccountStatus.Connected)
                await dispatcher.DispatchAsync(WebhookEvent.AccountStatus(account, "account.connected"), ct: ct);

            return Results.Ok();
        });
    }
}
