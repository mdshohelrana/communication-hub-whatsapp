using UnifiedMessaging.Api.Adapters.LinkedIn;
using UnifiedMessaging.Api.Adapters.WhatsApp; // ConnectorException
using UnifiedMessaging.Api.Auth;
using UnifiedMessaging.Api.Data;
using UnifiedMessaging.Api.Models;
using UnifiedMessaging.Api.Webhooks;

namespace UnifiedMessaging.Api.Endpoints;

/// <summary>
/// LinkedIn outreach (DEV-7): connection requests with notes, received
/// requests, InMail and Open Profile messages, and the profile lookup that
/// tells a caller which of those applies. `recipient` everywhere accepts a
/// profile urn, an ACoAA id, a linkedin.com/in/ URL or a public id.
/// </summary>
public static class LinkedInOutreachEndpoints
{
    public record SendInvitationRequest(string Recipient, string? Note = null);
    public record ReplyInvitationRequest(string SharedSecret);
    public record SendInMailRequest(string Recipient, string Text, string? Subject = null);

    public static void MapLinkedInOutreachEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/api/accounts/{id:guid}").WithTags("LinkedIn outreach");

        // Name, headline, connected?, premium?, openProfile? (null = LinkedIn didn't say).
        group.MapGet("/linkedin/profiles/{recipient}", (Guid id, string recipient, HttpRequest http, AppDbContext db,
                LinkedInConnectorClient c, CancellationToken ct) =>
            Call(id, http, db, ct, () => c.GetProfileRawAsync(id, recipient, ct)));

        // Connection request with an optional note (≤ 300 chars).
        group.MapPost("/invitations", (Guid id, SendInvitationRequest req, HttpRequest http, AppDbContext db,
                LinkedInConnectorClient c, CancellationToken ct) =>
            string.IsNullOrWhiteSpace(req.Recipient) ? Task.FromResult(Results.BadRequest(new { error = "recipient is required" }))
            : req.Note is { Length: > 300 } ? Task.FromResult(Results.BadRequest(new { error = "note is longer than 300 characters" }))
            : Call(id, http, db, ct, () => c.SendInvitationRawAsync(id, req.Recipient, req.Note, ct)));

        // Live list of pending requests received, each with its note and the sharedSecret to reply with.
        // (The poller also stores them: GET /followed-items?kind=invitation, webhook invitation.received.)
        group.MapGet("/invitations", (Guid id, HttpRequest http, AppDbContext db, LinkedInConnectorClient c,
                CancellationToken ct, int count = 20, int start = 0) =>
            Call(id, http, db, ct, () => c.GetInvitationsRawAsync(id, Math.Clamp(count, 1, 100), Math.Max(start, 0), ct)));

        group.MapPost("/invitations/{invitationId}/accept", (Guid id, string invitationId, ReplyInvitationRequest req,
                HttpRequest http, AppDbContext db, LinkedInConnectorClient c, CancellationToken ct) =>
            Call(id, http, db, ct, () => c.ReplyInvitationRawAsync(id, invitationId, req.SharedSecret, "accept", ct)));

        group.MapPost("/invitations/{invitationId}/ignore", (Guid id, string invitationId, ReplyInvitationRequest req,
                HttpRequest http, AppDbContext db, LinkedInConnectorClient c, CancellationToken ct) =>
            Call(id, http, db, ct, () => c.ReplyInvitationRawAsync(id, invitationId, req.SharedSecret, "ignore", ct)));

        // InMail — also the route for Open Profile members (free for them, a credit otherwise).
        // Stored + webhooked as message.sent with subject / isInMail, like any outbound message.
        group.MapPost("/inmail", async (Guid id, SendInMailRequest req, HttpRequest http, AppDbContext db,
            LinkedInConnectorClient c, CustomerWebhookDispatcher dispatcher, ConversationService conversations,
            CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Recipient) || string.IsNullOrWhiteSpace(req.Text))
                return Results.BadRequest(new { error = "recipient and text are required" });
            var (_, error) = await LinkedInAccountAsync(id, http, db, ct);
            if (error is not null) return error;

            InMailSendResult sent;
            try
            {
                sent = await c.SendInMailAsync(id, req.Recipient, req.Subject, req.Text, ct);
            }
            catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
            {
                return ConnectorError(ex);
            }

            var message = new UnifiedMessage
            {
                AccountId = id,
                Provider = "linkedin",
                ChatId = sent.ThreadId ?? sent.ProfileUrn ?? req.Recipient,
                SenderId = "me",
                ProviderMessageId = sent.Id,
                Text = req.Text,
                Subject = req.Subject,
                IsInMail = true,
                Attachments = [],
                Direction = MessageDirection.Outbound,
                Timestamp = DateTime.UtcNow,
            };
            return await AccountEndpoints.PersistOutboundAsync(message, db, dispatcher, conversations, id, ct);
        });
    }

    private static async Task<(UnifiedAccount?, IResult?)> LinkedInAccountAsync(
        Guid id, HttpRequest http, AppDbContext db, CancellationToken ct)
    {
        var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
        if (error is not null) return (null, error);
        if (account!.Provider != "linkedin") return (null, Results.BadRequest(new { error = "LinkedIn-only endpoint" }));
        if (account.Status != AccountStatus.Connected)
            return (null, Results.Conflict(new { error = $"Account is '{account.Status}', not connected." }));
        return (account, null);
    }

    private static async Task<IResult> Call(Guid id, HttpRequest http, AppDbContext db, CancellationToken ct, Func<Task<string>> fetch)
    {
        var (_, error) = await LinkedInAccountAsync(id, http, db, ct);
        if (error is not null) return error;
        try
        {
            return Results.Content(await fetch(), "application/json");
        }
        catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
        {
            return ConnectorError(ex);
        }
    }

    // Pass the connector's 4xx through (400 bad note, 404 unknown profile, 409, 429 cap hit); the rest is a bad
    // gateway. Not 401: that's a dead LinkedIn session, and would read as "your API key is wrong".
    private static IResult ConnectorError(Exception ex) =>
        Results.Json(new { error = ex.Message },
            statusCode: ex is ConnectorException { StatusCode: >= 400 and < 500 and not 401 } ce ? ce.StatusCode : StatusCodes.Status502BadGateway);
}
