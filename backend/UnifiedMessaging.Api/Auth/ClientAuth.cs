using System.Security.Cryptography;
using Microsoft.EntityFrameworkCore;
using UnifiedMessaging.Api.Data;
using UnifiedMessaging.Api.Models;

namespace UnifiedMessaging.Api.Auth;

/// <summary>
/// The tenant boundary: every /api/accounts call must carry X-Api-Key for an
/// existing Client, and every UnifiedAccount it touches must belong to that
/// client. API keys are random tokens (not user-chosen passwords), so a plain
/// SHA-256 digest + unique index is enough to look one up by value.
/// </summary>
public static class ClientAuth
{
    /// <summary>Generates a new key: (plaintext to show the caller once, digest to store).</summary>
    public static (string Key, string Hash) GenerateKey()
    {
        var key = "umk_" + Convert.ToHexString(RandomNumberGenerator.GetBytes(24)).ToLowerInvariant();
        return (key, Hash(key));
    }

    public static string Hash(string key) =>
        Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(key))).ToLowerInvariant();

    public static async Task<(Client? Client, IResult? Error)> ResolveAsync(
        HttpRequest request, AppDbContext db, CancellationToken ct)
    {
        var key = request.Headers["X-Api-Key"].ToString();
        if (string.IsNullOrEmpty(key))
            return (null, Results.Json(new { error = "X-Api-Key header is required" },
                statusCode: StatusCodes.Status401Unauthorized));

        var client = await db.Clients.AsNoTracking()
            .SingleOrDefaultAsync(c => c.ApiKeyHash == Hash(key), ct);
        if (client is null)
            return (null, Results.Json(new { error = "invalid API key" },
                statusCode: StatusCodes.Status401Unauthorized));

        return (client, null);
    }
}
