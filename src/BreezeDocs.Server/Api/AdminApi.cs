using System.Security.Claims;
using BreezeDocs.Server.Auth;
using BreezeDocs.Server.Data;
using BreezeDocs.Server.Embeddings;
using BreezeDocs.Server.Ingestion;
using BreezeDocs.Server.Search;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using OpenIddict.Abstractions;

namespace BreezeDocs.Server.Api;

public record StartRunRequest(IngestionKind Kind, bool AllowLargeRemoval = false);
public record SettingsDto(int? UpdateEveryHours);
public record CreateUserRequest(string Email, string Password, bool IsAdmin);
public record SetPasswordRequest(string Password);

/// <summary>What the admin client calls.</summary>
public static class AdminApi
{
    private const int MaxRuns = 50;
    private const int MaxHours = 24 * 30;

    public static void MapAdminApi(this IEndpointRouteBuilder app)
    {
        // Without the role check, so that the client can tell a user who isn't an admin.
        app.MapGet("/api/me", (ClaimsPrincipal user) => new
        {
            Name = user.GetClaim(OpenIddictConstants.Claims.Name),
            IsAdmin = user.HasClaim(OpenIddictConstants.Claims.Role, AuthConstants.AdminRole),
        }).RequireAuthorization(AuthConstants.ApiPolicy);

        var api = app.MapGroup(AuthConstants.ApiPath).RequireAuthorization(AuthConstants.AdminPolicy);
        MapStore(api);
        MapRuns(api);
        MapUsers(api.MapGroup("/users"));
    }

    private static void MapStore(RouteGroupBuilder api)
    {
        api.MapGet("/status", async (
            DocsDbContext db, EmbeddingClient embeddings, IOptions<SourceOptions> source, ServerUrls urls,
            CancellationToken token) => new
            {
                Pages = await db.DocPages.CountAsync(token),
                Chunks = await db.DocChunks.CountAsync(token),
                OutdatedChunks = await db.DocChunks.CountAsync(c => c.EmbeddingModel != embeddings.ModelId, token),
                UpdatedAt = await db.DocPages.MaxAsync(p => (DateTimeOffset?)p.UpdatedAt, token),
                EmbeddingModel = embeddings.ModelId,
                SourceUrl = source.Value.BaseUrl,
                McpUrl = urls.McpResource,
            });

        api.MapGet("/pages", (DocsDbContext db, CancellationToken token) => db.DocPages.AsNoTracking()
            .OrderBy(p => p.Path)
            .Select(p => new { p.Id, p.Path, p.Url, p.Title, p.Section, p.UpdatedAt, Chunks = p.Chunks.Count })
            .ToListAsync(token));

        api.MapGet("/pages/{id:int}", async (int id, DocsDbContext db, CancellationToken token) =>
            await db.DocPages.AsNoTracking()
                .Where(p => p.Id == id)
                .Select(p => new
                {
                    p.Title,
                    p.Url,
                    Chunks = p.Chunks.OrderBy(c => c.Ordinal)
                        .Select(c => new { c.Ordinal, c.HeadingPath, c.Content })
                        .ToList(),
                })
                .FirstOrDefaultAsync(token) is { } page
                ? Results.Ok(page)
                : Results.NotFound());

        // The same search as the MCP tool's, to see what an assistant would get.
        api.MapGet("/search", async (string q, string? section, DocsSearch search, CancellationToken token) =>
            string.IsNullOrWhiteSpace(q)
                ? Results.Ok(new SearchResult([], null))
                : Results.Ok(await search.SearchAsync(q, section, 10, token)));
    }

    private static void MapRuns(RouteGroupBuilder api)
    {
        api.MapGet("/runs", (DocsDbContext db, CancellationToken token) =>
            db.IngestionRuns.AsNoTracking().OrderByDescending(r => r.Id).Take(MaxRuns).ToListAsync(token));

        api.MapPost("/runs", async (
            StartRunRequest request, ClaimsPrincipal user, IngestionService ingestion, CancellationToken token) =>
            !Enum.IsDefined(request.Kind)
                ? Problem("Unknown kind of run.")
                : await ingestion.StartAsync(
                    request.Kind, user.GetClaim(OpenIddictConstants.Claims.Name) ?? "unknown",
                    request.AllowLargeRemoval, token) is { } run
                    ? Results.Accepted($"/api/runs/{run.Id}", run)
                    : Results.Problem("A run is already queued or running.", statusCode: StatusCodes.Status409Conflict));

        api.MapPost("/runs/{id:int}/cancel", (int id, IngestionService ingestion) =>
            ingestion.Cancel(id)
                ? Results.Accepted()
                : Results.Problem("That run isn't running.", statusCode: StatusCodes.Status409Conflict));

        api.MapGet("/settings", (DocsDbContext db, CancellationToken token) =>
            db.IngestionSettings.Select(s => new SettingsDto(s.UpdateEveryHours)).SingleAsync(token));

        api.MapPut("/settings", async (SettingsDto request, DocsDbContext db, CancellationToken token) =>
        {
            if (request.UpdateEveryHours is < 1 or > MaxHours)
                return Problem($"The interval must be from 1 to {MaxHours} hours.");
            var settings = await db.IngestionSettings.SingleAsync(token);
            settings.UpdateEveryHours = request.UpdateEveryHours;
            await db.SaveChangesAsync(token);
            return Results.NoContent();
        });
    }

    private static void MapUsers(RouteGroupBuilder users)
    {
        users.MapGet("/", async (UserManager<IdentityUser> manager, CancellationToken token) =>
        {
            var admins = (await manager.GetUsersInRoleAsync(AuthConstants.AdminRole)).Select(u => u.Id).ToHashSet();
            var all = await manager.Users.OrderBy(u => u.Email).ToListAsync(token);
            return all.Select(u => new { u.Id, u.Email, IsAdmin = admins.Contains(u.Id) });
        });

        users.MapPost("/", async (CreateUserRequest request, UserManager<IdentityUser> manager) =>
        {
            var user = new IdentityUser { UserName = request.Email, Email = request.Email };
            var result = await manager.CreateAsync(user, request.Password);
            if (result.Succeeded && request.IsAdmin)
                result = await manager.AddToRoleAsync(user, AuthConstants.AdminRole);
            return result.Succeeded ? Results.NoContent() : Problem(result);
        });

        users.MapPut("/{id}/password", async (
            string id, SetPasswordRequest request, UserManager<IdentityUser> manager,
            IOpenIddictTokenManager tokens, CancellationToken token) =>
        {
            if (await manager.FindByIdAsync(id) is not { } user)
                return Results.NotFound();

            // Check the new password before removing the old one.
            foreach (var validator in manager.PasswordValidators)
            {
                var valid = await validator.ValidateAsync(manager, user, request.Password);
                if (!valid.Succeeded)
                    return Problem(valid);
            }
            user.PasswordHash = manager.PasswordHasher.HashPassword(user, request.Password);
            // Saves the user, and ends the sessions that are signed in with the old password.
            var result = await manager.UpdateSecurityStampAsync(user);
            if (!result.Succeeded)
                return Problem(result);
            await tokens.RevokeBySubjectAsync(id, token);
            return Results.NoContent();
        });

        users.MapDelete("/{id}", async (
            string id, ClaimsPrincipal current, UserManager<IdentityUser> manager,
            IOpenIddictTokenManager tokens, CancellationToken token) =>
        {
            // This also means that there is always an admin left.
            if (current.GetClaim(OpenIddictConstants.Claims.Subject) == id)
                return Problem("You can't delete your own account.");
            if (await manager.FindByIdAsync(id) is not { } user)
                return Results.NotFound();
            var result = await manager.DeleteAsync(user);
            if (!result.Succeeded)
                return Problem(result);
            await tokens.RevokeBySubjectAsync(id, token);
            return Results.NoContent();
        });
    }

    private static IResult Problem(IdentityResult result) =>
        Problem(string.Join(" ", result.Errors.Select(e => e.Description).Distinct()));

    private static IResult Problem(string detail) =>
        Results.Problem(detail, statusCode: StatusCodes.Status400BadRequest);
}
