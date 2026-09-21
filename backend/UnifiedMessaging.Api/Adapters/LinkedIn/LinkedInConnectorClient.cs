using System.Net.Http.Json;
using UnifiedMessaging.Api.Adapters.WhatsApp; // ConnectorException, ConnectorSendResult
using UnifiedMessaging.Api.Contracts; // OutboundMedia

namespace UnifiedMessaging.Api.Adapters.LinkedIn;

/// <summary>Thin typed client over the Node LinkedIn (Voyager) connector service.</summary>
public class LinkedInConnectorClient(HttpClient http)
{
    /// <summary>
    /// Submit the session cookie + ban-avoidance identity and start the realtime
    /// stream. <paramref name="credentials"/> keys: <c>li_at</c>, <c>jsessionid</c>,
    /// <c>proxyUrl</c> (required), <c>userAgent</c> (optional).
    /// </summary>
    public async Task<LinkedInStatusResponse?> ConnectAsync(
        Guid accountId, IDictionary<string, string>? credentials, CancellationToken ct = default)
    {
        var resp = await http.PostAsJsonAsync(
            $"/accounts/{accountId}/connect", credentials ?? new Dictionary<string, string>(), ct);
        if (resp.IsSuccessStatusCode)
            return await resp.Content.ReadFromJsonAsync<LinkedInStatusResponse>(ct);

        var body = await resp.Content.ReadAsStringAsync(ct);
        throw new ConnectorException((int)resp.StatusCode, $"linkedin connect failed: {body}");
    }

    public async Task<LinkedInStatusResponse?> GetStatusAsync(Guid accountId, CancellationToken ct = default) =>
        await http.GetFromJsonAsync<LinkedInStatusResponse>($"/accounts/{accountId}/qr", ct);

    /// <summary>Submit an emailed / SMS / authenticator code for a pending login checkpoint.</summary>
    public async Task<LinkedInStatusResponse?> SubmitChallengeAsync(Guid accountId, string code, CancellationToken ct = default)
    {
        var resp = await http.PostAsJsonAsync($"/accounts/{accountId}/challenge", new { code }, ct);
        if (resp.IsSuccessStatusCode)
            return await resp.Content.ReadFromJsonAsync<LinkedInStatusResponse>(ct);

        var body = await resp.Content.ReadAsStringAsync(ct);
        throw new ConnectorException((int)resp.StatusCode, $"linkedin challenge failed: {body}");
    }

    /// <summary><paramref name="to"/> is a thread id (<c>2-…==</c>) or a member URN.</summary>
    public async Task<ConnectorSendResult> SendTextAsync(
        Guid accountId, string to, string text, CancellationToken ct = default) =>
        await PostSend(accountId, new { to, text }, ct);

    /// <summary>Send a file attachment (plus optional caption as the message text).</summary>
    public async Task<ConnectorSendResult> SendMediaAsync(
        Guid accountId, string to, OutboundMedia media, CancellationToken ct = default) =>
        await PostSend(accountId, new
        {
            to,
            media = new
            {
                url = media.Url,
                dataBase64 = media.DataBase64,
                caption = media.Caption,
                fileName = media.FileName,
                mimeType = media.MimeType,
            },
        }, ct);

    private async Task<ConnectorSendResult> PostSend(Guid accountId, object body, CancellationToken ct)
    {
        var resp = await http.PostAsJsonAsync($"/accounts/{accountId}/send", body, ct);
        if (resp.IsSuccessStatusCode)
            return await resp.Content.ReadFromJsonAsync<ConnectorSendResult>(ct) ?? new ConnectorSendResult(null, null);

        var text = await resp.Content.ReadAsStringAsync(ct);
        throw new ConnectorException((int)resp.StatusCode, $"linkedin send failed: {text}");
    }

    /// <summary>React to a post. reactionType: LIKE | PRAISE | APPRECIATION | EMPATHY | INTEREST | ENTERTAINMENT.</summary>
    public async Task<ConnectorPostActionResult> ReactAsync(
        Guid accountId, string postUrn, string reactionType, CancellationToken ct = default) =>
        await PostAction($"/accounts/{accountId}/react", new { postUrn, reactionType }, ct);

    public async Task UnreactAsync(Guid accountId, string postUrn, CancellationToken ct = default)
    {
        var req = new HttpRequestMessage(HttpMethod.Delete, $"/accounts/{accountId}/react")
        {
            Content = JsonContent.Create(new { postUrn }),
        };
        var resp = await http.SendAsync(req, ct);
        if (!resp.IsSuccessStatusCode)
        {
            var body = await resp.Content.ReadAsStringAsync(ct);
            throw new ConnectorException((int)resp.StatusCode, $"linkedin unreact failed: {body}");
        }
    }

    public async Task<ConnectorPostActionResult> CommentAsync(
        Guid accountId, string postUrn, string text, CancellationToken ct = default) =>
        await PostAction($"/accounts/{accountId}/comment", new { postUrn, text }, ct);

    /// <summary>Raw JSON of the connector's current notifications fetch (read-only, on-demand).</summary>
    public async Task<string> GetNotificationsAsync(Guid accountId, int count = 20, CancellationToken ct = default)
    {
        var resp = await http.GetAsync($"/accounts/{accountId}/notifications?count={count}", ct);
        var body = await resp.Content.ReadAsStringAsync(ct);
        if (!resp.IsSuccessStatusCode)
            throw new ConnectorException((int)resp.StatusCode, $"linkedin notifications fetch failed: {body}");
        return body;
    }

    /// <summary>The account's own home feed — already normalized by the connector.</summary>
    public Task<List<ConnectorPost>> GetFeedAsync(Guid accountId, int count = 20, CancellationToken ct = default) =>
        GetPosts($"/accounts/{accountId}/feed?count={count}", "linkedin feed fetch failed", ct);

    /// <summary>The logged-in account's own posts — no profile urn needed.</summary>
    public Task<List<ConnectorPost>> GetMyPostsAsync(Guid accountId, int count = 20, CancellationToken ct = default) =>
        GetPosts($"/accounts/{accountId}/posts?count={count}", "linkedin own-posts fetch failed", ct);

    /// <summary>Who reacted to a post — profile urn + raw reaction-type code (names not
    /// yet resolvable; see ConnectorReaction).</summary>
    public async Task<List<ConnectorReaction>> GetReactionsAsync(
        Guid accountId, string postUrn, int count = 20, int start = 0, CancellationToken ct = default)
    {
        var path = $"/accounts/{accountId}/posts/{Uri.EscapeDataString(postUrn)}/reactions?count={count}&start={start}";
        var resp = await http.GetAsync(path, ct);
        if (resp.IsSuccessStatusCode)
            return await resp.Content.ReadFromJsonAsync<List<ConnectorReaction>>(ct) ?? [];

        var body = await resp.Content.ReadAsStringAsync(ct);
        throw new ConnectorException((int)resp.StatusCode, $"linkedin reactions fetch failed: {body}");
    }

    /// <summary>Who reposted a post — no timestamp available (see ConnectorRepost).</summary>
    public async Task<List<ConnectorRepost>> GetRepostsAsync(Guid accountId, string postUrn, CancellationToken ct = default)
    {
        var path = $"/accounts/{accountId}/posts/{Uri.EscapeDataString(postUrn)}/reposts";
        var resp = await http.GetAsync(path, ct);
        if (resp.IsSuccessStatusCode)
            return await resp.Content.ReadFromJsonAsync<List<ConnectorRepost>>(ct) ?? [];

        var body = await resp.Content.ReadAsStringAsync(ct);
        throw new ConnectorException((int)resp.StatusCode, $"linkedin reposts fetch failed: {body}");
    }

    /// <summary>Comments on a post — who wrote what, and when. <paramref name="socialDetailUrn"/>
    /// comes from that post's own SocialDetailUrn field (from GetFeedAsync/GetMyPostsAsync/etc),
    /// not ProviderPostUrn — a different, more compound urn LinkedIn uses internally.</summary>
    public async Task<List<ConnectorComment>> GetCommentsAsync(
        Guid accountId, string socialDetailUrn, int count = 10, int start = 0, CancellationToken ct = default)
    {
        var path = $"/accounts/{accountId}/comments?socialDetailUrn={Uri.EscapeDataString(socialDetailUrn)}&count={count}&start={start}";
        var resp = await http.GetAsync(path, ct);
        if (resp.IsSuccessStatusCode)
            return await resp.Content.ReadFromJsonAsync<List<ConnectorComment>>(ct) ?? [];

        var body = await resp.Content.ReadAsStringAsync(ct);
        throw new ConnectorException((int)resp.StatusCode, $"linkedin comments fetch failed: {body}");
    }

    /// <summary>A specific member's posts — already normalized by the connector.</summary>
    public Task<List<ConnectorPost>> GetProfilePostsAsync(
        Guid accountId, string profileUrn, int count = 20, CancellationToken ct = default) =>
        GetPosts(
            $"/accounts/{accountId}/profiles/{Uri.EscapeDataString(profileUrn)}/posts?count={count}",
            "linkedin profile posts fetch failed", ct);

    private async Task<List<ConnectorPost>> GetPosts(string path, string errorPrefix, CancellationToken ct)
    {
        var resp = await http.GetAsync(path, ct);
        if (resp.IsSuccessStatusCode)
            return await resp.Content.ReadFromJsonAsync<List<ConnectorPost>>(ct) ?? [];

        var body = await resp.Content.ReadAsStringAsync(ct);
        throw new ConnectorException((int)resp.StatusCode, $"{errorPrefix}: {body}");
    }

    private async Task<ConnectorPostActionResult> PostAction(string path, object body, CancellationToken ct)
    {
        var resp = await http.PostAsJsonAsync(path, body, ct);
        if (resp.IsSuccessStatusCode)
            return await resp.Content.ReadFromJsonAsync<ConnectorPostActionResult>(ct) ?? new ConnectorPostActionResult(null);

        var text = await resp.Content.ReadAsStringAsync(ct);
        throw new ConnectorException((int)resp.StatusCode, $"linkedin post action failed: {text}");
    }

    public async Task LogoutAsync(Guid accountId, CancellationToken ct = default)
    {
        var resp = await http.PostAsync($"/accounts/{accountId}/logout", content: null, ct);
        resp.EnsureSuccessStatusCode();
    }

    /// <summary>Raw JSON of the connector's recent-activity debug buffer.</summary>
    public async Task<string> GetDebugEventsAsync(CancellationToken ct = default) =>
        await http.GetStringAsync("/debug/events", ct);

    /// <summary>Login-failure screenshot filenames saved for this account (newest first).</summary>
    public async Task<List<string>> GetDebugScreenshotsAsync(Guid accountId, CancellationToken ct = default) =>
        await http.GetFromJsonAsync<List<string>>($"/accounts/{accountId}/debug/screenshots", ct) ?? [];

    /// <summary>The most recent (or a named) login-failure screenshot as PNG bytes.</summary>
    public async Task<byte[]> GetDebugScreenshotAsync(Guid accountId, string? file, CancellationToken ct = default)
    {
        var qs = file is null ? "" : $"?file={Uri.EscapeDataString(file)}";
        var resp = await http.GetAsync($"/accounts/{accountId}/debug/screenshot{qs}", ct);
        if (!resp.IsSuccessStatusCode)
        {
            var body = await resp.Content.ReadAsStringAsync(ct);
            throw new ConnectorException((int)resp.StatusCode, $"linkedin screenshot fetch failed: {body}");
        }
        return await resp.Content.ReadAsByteArrayAsync(ct);
    }
}

/// <summary>Body the LinkedIn connector returns from /connect, /challenge and /qr.</summary>
public record LinkedInStatusResponse(
    string? Status, string? Qr, string? ExternalAccountId,
    bool Checkpoint = false, string? CheckpointType = null);

/// <summary>Body the connector returns from /react and /comment — the resulting provider-side id, if any.</summary>
public record ConnectorPostActionResult(string? Id);

/// <summary>One normalized entry from the connector's /feed or /profiles/.../posts.</summary>
public record ConnectorPost(
    string ProviderPostUrn, string? AuthorName, string? AuthorUrn,
    string? Text, string? Url, long? PublishedAt,
    List<string>? Images = null,
    List<string>? Videos = null,
    int? ReactionCount = null,
    int? CommentCount = null,
    Dictionary<string, int>? ReactionBreakdown = null,
    /// <summary>ReactionBreakdown re-keyed by emoji instead of type name (e.g. "👍": 392)
    /// — safe/confirmed, since the underlying type names are real strings from LinkedIn.</summary>
    Dictionary<string, int>? ReactionEmojis = null,
    ConnectorArticle? Article = null,
    ConnectorDocument? Document = null,
    bool IsRepost = false,
    string? QuoteText = null,
    ConnectorPost? RepostedPost = null,
    /// <summary>Needed to fetch this post's comments (GetCommentsAsync) — a different,
    /// more compound urn than ProviderPostUrn.</summary>
    string? SocialDetailUrn = null,
    /// <summary>Same value as SocialDetailUrn, pre-encoded — paste directly into the
    /// comments endpoint's query string without running it through an encoder yourself.</summary>
    string? SocialDetailUrnEncoded = null,
    /// <summary>Pass this — not ProviderPostUrn — to GetReactionsAsync/GetRepostsAsync.
    /// Confirmed live: the activity urn (ProviderPostUrn) silently returns zero results
    /// instead of erroring, which looks like "no reactions" when it's really the wrong urn.</summary>
    string? ShareUrn = null);

/// <summary>A link/article share attached to a post — "quote text" is <see cref="Title"/>.</summary>
public record ConnectorArticle(string? Title, string? Url, string? Image);

/// <summary>A PDF/document attachment on a post.</summary>
public record ConnectorDocument(string? Title, string? Url, int? PageCount);

/// <summary>One reactor on a post. <see cref="ReactionTypeCode"/> is LinkedIn's raw numeric
/// code — only 0 has ever been observed, and <see cref="ReactionEmoji"/> is an inferred
/// (not confirmed) guess that 0 means LIKE; the reactor's display name isn't resolvable
/// from this call (see sessionManager.js getReactions).</summary>
public record ConnectorReaction(string ProfileUrn, int ReactionTypeCode, string? ReactionEmoji = null);

/// <summary>One comment on a post — who wrote what, and when.</summary>
public record ConnectorComment(string CommentUrn, string? Text, string? AuthorName, string? AuthorUrn, long? CreatedAt);

/// <summary>One repost of a post. No timestamp field exists in LinkedIn's response
/// for a reshare event itself, so "when" isn't available here.</summary>
public record ConnectorRepost(string? ReposterName, string? ReposterUrn, string? QuoteText);
