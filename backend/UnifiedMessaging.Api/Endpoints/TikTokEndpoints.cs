using UnifiedMessaging.Api.Adapters.TikTok;
using UnifiedMessaging.Api.Adapters.WhatsApp; // ConnectorException
using UnifiedMessaging.Api.Auth;
using UnifiedMessaging.Api.Data;

namespace UnifiedMessaging.Api.Endpoints;

/// <summary>
/// TikTok official-API routes (need the OAuth half connected). Raw JSON
/// pass-through of TikTok's <c>data</c> object — not persisted.
/// </summary>
public static class TikTokEndpoints
{
    public record PublishVideoRequest(
        string VideoUrl, string? Title = null, string PrivacyLevel = "SELF_ONLY",
        bool DisableComment = false, bool DisableDuet = false, bool DisableStitch = false);
    public record PublishPhotosRequest(
        string[] ImageUrls, string? Title = null, string? Description = null, string PrivacyLevel = "SELF_ONLY",
        int CoverIndex = 0, bool DisableComment = false, bool AutoAddMusic = true);
    public record PostCommentRequest(string Video, string Text);

    public static void MapTikTokEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/api/accounts/{id:guid}/tiktok").WithTags("TikTok");

        group.MapGet("/profile", (Guid id, HttpRequest http, AppDbContext db, TikTokConnectorClient c, CancellationToken ct) =>
            Call(id, http, db, ct, () => c.GetRawAsync($"/accounts/{id}/profile", ct)));

        group.MapGet("/videos", (Guid id, HttpRequest http, AppDbContext db, TikTokConnectorClient c, CancellationToken ct,
                string? cursor = null, int count = 20) =>
            Call(id, http, db, ct, () => c.GetRawAsync(
                $"/accounts/{id}/videos?count={count}&cursor={Uri.EscapeDataString(cursor ?? "")}", ct)));

        // Privacy levels / limits the creator allows — TikTok wants this shown before publishing.
        group.MapGet("/creator-info", (Guid id, HttpRequest http, AppDbContext db, TikTokConnectorClient c, CancellationToken ct) =>
            Call(id, http, db, ct, () => c.GetRawAsync($"/accounts/{id}/creator-info", ct)));

        // Direct Post from a public URL; returns { publish_id }. Poll the status route below.
        group.MapPost("/videos", (Guid id, HttpRequest http, PublishVideoRequest req, AppDbContext db, TikTokConnectorClient c, CancellationToken ct) =>
            string.IsNullOrWhiteSpace(req.VideoUrl)
                ? Task.FromResult(Results.BadRequest(new { error = "videoUrl is required" }))
                : Call(id, http, db, ct, () => c.PostRawAsync($"/accounts/{id}/videos", req, ct)));

        group.MapGet("/videos/publish/{publishId}", (Guid id, string publishId, HttpRequest http, AppDbContext db, TikTokConnectorClient c, CancellationToken ct) =>
            Call(id, http, db, ct, () => c.GetRawAsync($"/accounts/{id}/videos/publish/{Uri.EscapeDataString(publishId)}", ct)));

        // Photo post (1–35 JPG/WEBP URLs on a verified domain); returns { publish_id } — same status route as videos.
        group.MapPost("/photos", (Guid id, HttpRequest http, PublishPhotosRequest req, AppDbContext db, TikTokConnectorClient c, CancellationToken ct) =>
            req.ImageUrls is not { Length: >= 1 and <= 35 }
                ? Task.FromResult(Results.BadRequest(new { error = "imageUrls must be 1–35 image URLs" }))
                : Call(id, http, db, ct, () => c.PostRawAsync($"/accounts/{id}/photos", req, ct)));

        // Comments go through the web (cookie) session, not OAuth. `video` = tiktok.com video URL or a video id of this account.
        group.MapGet("/comments", (Guid id, string video, HttpRequest http, AppDbContext db, TikTokConnectorClient c, CancellationToken ct) =>
            Call(id, http, db, ct, () => c.GetRawAsync($"/accounts/{id}/comments?video={Uri.EscapeDataString(video)}", ct)));

        // Comments captured in the person's own browser (wwwroot/tiktok-capture.html); GET /comments then serves them.
        group.MapPost("/comments/captured", (Guid id, HttpRequest http, System.Text.Json.JsonElement body, AppDbContext db, TikTokConnectorClient c, CancellationToken ct) =>
            Call(id, http, db, ct, () => c.PostRawAsync($"/accounts/{id}/comments/captured", body, ct)));

        group.MapPost("/comments", (Guid id, HttpRequest http, PostCommentRequest req, AppDbContext db, TikTokConnectorClient c, CancellationToken ct) =>
            string.IsNullOrWhiteSpace(req.Video) || string.IsNullOrWhiteSpace(req.Text)
                ? Task.FromResult(Results.BadRequest(new { error = "video and text are required" }))
                : req.Text.Length > 150 ? Task.FromResult(Results.BadRequest(new { error = "text is longer than 150 characters" }))
                : Call(id, http, db, ct, () => c.PostRawAsync($"/accounts/{id}/comments", req, ct)));
    }

    private static async Task<IResult> Call(Guid id, HttpRequest http, AppDbContext db, CancellationToken ct, Func<Task<string>> fetch)
    {
        var (account, error) = await AccountAuth.ResolveAsync(id, http, db, ct);
        if (error is not null) return error;
        if (account!.Provider != "tiktok")
            return Results.BadRequest(new { error = "TikTok-only endpoint" });

        try
        {
            return Results.Content(await fetch(), "application/json");
        }
        catch (ConnectorException ex)
        {
            // Pass the connector's 4xx, 501 (official API not configured) and 503 (TikTok blocked/throttled) through;
            // anything else is a bad gateway.
            var status = ex.StatusCode is >= 400 and < 500 or 501 or 503 ? ex.StatusCode : StatusCodes.Status502BadGateway;
            return Results.Json(new { error = ex.Message }, statusCode: status);
        }
        catch (HttpRequestException ex)
        {
            return Results.Json(new { error = $"connector unreachable: {ex.Message}" }, statusCode: StatusCodes.Status502BadGateway);
        }
    }
}
