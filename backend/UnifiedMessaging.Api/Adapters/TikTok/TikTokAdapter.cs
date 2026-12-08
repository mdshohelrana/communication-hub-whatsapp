using System.Text.Json;
using UnifiedMessaging.Api.Adapters.WhatsApp; // ConnectorException
using UnifiedMessaging.Api.Contracts;
using UnifiedMessaging.Api.Models;

namespace UnifiedMessaging.Api.Adapters.TikTok;

/// <summary>
/// TikTok, two halves on one account:
///  - official OAuth (Login Kit + Display + Content Posting): profile, videos, publishing;
///  - unofficial DM session (web cookie + browser): text DMs in and out.
/// Either one connected counts as <c>connected</c>.
/// </summary>
public class TikTokAdapter(TikTokConnectorClient connector, ILogger<TikTokAdapter> logger) : IMessagingProviderAdapter
{
    public string ProviderName => "tiktok";

    public async Task<ConnectResult> ConnectAccountAsync(ConnectRequest request, CancellationToken ct = default) =>
        ToResult(request.AccountId, await connector.ConnectAsync(request.AccountId, request.Credentials, ct));

    public async Task<ConnectResult> GetConnectStatusAsync(Guid accountId, CancellationToken ct = default) =>
        ToResult(accountId, await connector.GetStatusAsync(accountId, ct));

    private static ConnectResult ToResult(Guid accountId, TikTokStatusResponse? r) =>
        new(accountId, r?.Status switch
        {
            "connected" => AccountStatus.Connected,
            "waiting_for_credentials" => AccountStatus.WaitingForCredentials,
            "logged_out" => AccountStatus.NeedsReauth,
            _ => AccountStatus.Pending,
        }, RedirectUrl: r?.RedirectUrl);

    public async Task LogoutAsync(Guid accountId, CancellationToken ct = default)
    {
        try
        {
            await connector.LogoutAsync(accountId, ct);
        }
        catch (Exception ex) when (ex is HttpRequestException or ConnectorException)
        {
            logger.LogWarning(ex, "TikTok connector unreachable during logout for {AccountId}", accountId);
        }
    }

    public async Task<UnifiedMessage> SendMessageAsync(
        string accountId, string chatId, string text,
        string? replyToMessageId = null, string[]? mentions = null, CancellationToken ct = default)
    {
        var sent = await connector.SendTextAsync(Guid.Parse(accountId), chatId, text, ct);
        return new UnifiedMessage
        {
            AccountId = Guid.Parse(accountId),
            Provider = ProviderName,
            ChatId = chatId,
            SenderId = "me",
            // Same id the connector's poller derives, so the echo dedupes.
            ProviderMessageId = sent.Id,
            Text = text,
            Attachments = [],
            Direction = MessageDirection.Outbound,
            Timestamp = DateTime.UtcNow,
        };
    }

    public Task<UnifiedMessage> SendMediaAsync(string accountId, string chatId, OutboundMedia media, CancellationToken ct = default) =>
        throw new ConnectorException(501, "TikTok DMs are text-only here; publish videos via POST /tiktok/videos");

    public Task<UnifiedMessage> SendPollAsync(
        string accountId, string chatId, string name, string[] options, int selectableCount, CancellationToken ct = default) =>
        throw new ConnectorException(501, "TikTok has no polls.");

    /// <summary><c>{ accountId, raw: { chatId, messageId, from, fromMe, text, createdAt } }</c>.</summary>
    public UnifiedMessage? ParseIncoming(JsonElement payload)
    {
        if (!Guid.TryParse(Str(payload, "accountId"), out var accountId)) return null;
        if (!payload.TryGetProperty("raw", out var raw) || raw.ValueKind != JsonValueKind.Object) return null;

        var chatId = Str(raw, "chatId");
        var text = Str(raw, "text");
        if (chatId is null || string.IsNullOrEmpty(text)) return null;

        var fromMe = raw.TryGetProperty("fromMe", out var fm) && fm.ValueKind == JsonValueKind.True;
        var timestamp = raw.TryGetProperty("createdAt", out var c) && c.TryGetInt64(out var ms) && ms > 0
            ? DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime
            : DateTime.UtcNow;

        return new UnifiedMessage
        {
            AccountId = accountId,
            Provider = ProviderName,
            ChatId = chatId,
            SenderId = fromMe ? "me" : Str(raw, "from") ?? chatId,
            ProviderMessageId = Str(raw, "messageId"),
            Text = text,
            Attachments = [],
            Direction = fromMe ? MessageDirection.Outbound : MessageDirection.Inbound,
            Timestamp = timestamp,
            RawJson = raw.GetRawText(),
        };
    }

    private static string? Str(JsonElement el, string prop) =>
        el.ValueKind == JsonValueKind.Object && el.TryGetProperty(prop, out var p) && p.ValueKind == JsonValueKind.String
            ? p.GetString()
            : null;
}
