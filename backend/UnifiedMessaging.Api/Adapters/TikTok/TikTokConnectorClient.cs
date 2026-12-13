using System.Net.Http.Json;
using UnifiedMessaging.Api.Adapters.WhatsApp; // ConnectorException, ConnectorSendResult

namespace UnifiedMessaging.Api.Adapters.TikTok;

/// <summary>Thin typed client over the Node TikTok connector (official OAuth API + unofficial DM session).</summary>
public class TikTokConnectorClient(HttpClient http)
{
    /// <summary>
    /// Empty <paramref name="credentials"/> starts OAuth (response carries <c>redirectUrl</c>);
    /// <c>sessionid</c> / <c>cookieHeader</c> (+ <c>proxyUrl</c>, <c>userAgent</c>) starts the DM session.
    /// </summary>
    public async Task<TikTokStatusResponse?> ConnectAsync(
        Guid accountId, IDictionary<string, string>? credentials, CancellationToken ct = default)
    {
        var resp = await http.PostAsJsonAsync(
            $"/accounts/{accountId}/connect", credentials ?? new Dictionary<string, string>(), ct);
        return await ReadAsync<TikTokStatusResponse>(resp, "tiktok connect failed", ct);
    }

    public async Task<TikTokStatusResponse?> GetStatusAsync(Guid accountId, CancellationToken ct = default) =>
        await http.GetFromJsonAsync<TikTokStatusResponse>($"/accounts/{accountId}/status", ct);

    /// <summary><paramref name="to"/> is the recipient's TikTok username.</summary>
    public async Task<ConnectorSendResult> SendTextAsync(Guid accountId, string to, string text, CancellationToken ct = default)
    {
        var resp = await http.PostAsJsonAsync($"/accounts/{accountId}/send", new { to, text }, ct);
        return await ReadAsync<ConnectorSendResult>(resp, "tiktok send failed", ct) ?? new ConnectorSendResult(null, null);
    }

    public async Task LogoutAsync(Guid accountId, CancellationToken ct = default)
    {
        var resp = await http.PostAsync($"/accounts/{accountId}/logout", content: null, ct);
        resp.EnsureSuccessStatusCode();
    }

    /// <summary>Raw JSON pass-through for the official-API routes (profile, videos, publish).</summary>
    public async Task<string> GetRawAsync(string path, CancellationToken ct = default) =>
        await RawAsync(await http.GetAsync(path, ct), ct);

    public async Task<string> PostRawAsync(string path, object body, CancellationToken ct = default) =>
        await RawAsync(await http.PostAsJsonAsync(path, body, ct), ct);

    private static async Task<string> RawAsync(HttpResponseMessage resp, CancellationToken ct)
    {
        var body = await resp.Content.ReadAsStringAsync(ct);
        if (!resp.IsSuccessStatusCode)
            throw new ConnectorException((int)resp.StatusCode, ErrorText(body));
        return body;
    }

    // The connector answers {"error":"..."}; surface that text instead of escaped JSON.
    private static string ErrorText(string body)
    {
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("error", out var e) && e.ValueKind == System.Text.Json.JsonValueKind.String)
                return e.GetString()!;
        }
        catch (System.Text.Json.JsonException) { }
        return $"tiktok connector: {body}";
    }

    private static async Task<T?> ReadAsync<T>(HttpResponseMessage resp, string what, CancellationToken ct)
    {
        if (resp.IsSuccessStatusCode) return await resp.Content.ReadFromJsonAsync<T>(ct);
        var body = await resp.Content.ReadAsStringAsync(ct);
        throw new ConnectorException((int)resp.StatusCode, $"{what}: {body}");
    }
}

/// <summary><c>Oauth</c>: tokens held; <c>Dm</c>: DM browser session status (null = none).</summary>
public record TikTokStatusResponse(
    string? Status, string? RedirectUrl, bool Oauth, string? Dm, string? ExternalAccountId);
