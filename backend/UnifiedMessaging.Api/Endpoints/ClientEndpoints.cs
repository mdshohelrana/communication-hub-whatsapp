using UnifiedMessaging.Api.Auth;
using UnifiedMessaging.Api.Data;
using UnifiedMessaging.Api.Models;

namespace UnifiedMessaging.Api.Endpoints;

public static class ClientEndpoints
{
    /// <summary>Mints new API-key clients. Gated by X-Admin-Secret, checked in Program.cs
    /// alongside the existing connector-secret gate — nothing else creates a Client.</summary>
    public static void MapClientEndpoints(this IEndpointRouteBuilder app)
    {
        app.MapPost("/api/clients", async (CreateClientRequest req, AppDbContext db) =>
        {
            if (string.IsNullOrWhiteSpace(req.Name))
                return Results.BadRequest(new { error = "name is required" });

            var (key, hash) = ClientAuth.GenerateKey();
            var client = new Client { Name = req.Name, ApiKeyHash = hash };
            db.Clients.Add(client);
            await db.SaveChangesAsync();

            // The plaintext key is only ever returned here — only the hash is stored.
            return Results.Created($"/api/clients/{client.Id}",
                new { client.Id, client.Name, client.CreatedAt, apiKey = key });
        }).WithTags("Clients");
    }
}

public record CreateClientRequest(string Name);
