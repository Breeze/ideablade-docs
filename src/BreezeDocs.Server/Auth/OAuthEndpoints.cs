using System.Security.Claims;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Identity;
using OpenIddict.Abstractions;
using OpenIddict.Server.AspNetCore;
using static OpenIddict.Abstractions.OpenIddictConstants;

namespace BreezeDocs.Server.Auth;

/// <summary>The endpoints around OpenIddict. Sign-in and consent are Razor pages.</summary>
public static class OAuthEndpoints
{
    public static void MapOAuth(this IEndpointRouteBuilder app)
    {
        // Open to everyone: OpenIddict authenticates the client, and the others are how a client
        // that knows nothing yet gets started.
        app.MapPost("/connect/token", ExchangeAsync).AllowAnonymous().DisableAntiforgery();
        app.MapGet("/connect/logout", LogoutAsync).AllowAnonymous();
        app.MapPost(AuthConstants.RegistrationPath, RegisterAsync).AllowAnonymous();

        // RFC 9728. Clients look under the MCP path first, then at the root.
        app.MapGet("/.well-known/oauth-protected-resource/mcp", ResourceMetadata).AllowAnonymous();
        app.MapGet("/.well-known/oauth-protected-resource", ResourceMetadata).AllowAnonymous();
    }

    /// <summary>The claims of a token. Roles are read again whenever a token is issued or refreshed.</summary>
    public static async Task<ClaimsIdentity> CreateIdentityAsync(
        IdentityUser user, UserManager<IdentityUser> users,
        IEnumerable<string> scopes, IEnumerable<string> resources)
    {
        var identity = new ClaimsIdentity(
            OpenIddictServerAspNetCoreDefaults.AuthenticationScheme, Claims.Name, Claims.Role);
        identity.SetClaim(Claims.Subject, user.Id)
            .SetClaim(Claims.Name, user.UserName)
            .SetClaims(Claims.Role, [.. await users.GetRolesAsync(user)]);
        identity.SetScopes(scopes);
        identity.SetResources(resources);
        identity.SetDestinations(_ => [Destinations.AccessToken]);
        return identity;
    }

    private static async Task<IResult> ExchangeAsync(HttpContext context, UserManager<IdentityUser> users)
    {
        // For the code and refresh token grants, this is what the code or the token was issued with.
        var result = await context.AuthenticateAsync(OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
        var granted = result.Principal;
        var user = granted?.GetClaim(Claims.Subject) is { } id ? await users.FindByIdAsync(id) : null;
        if (granted is null || user is null)
        {
            return Results.Forbid(
                new AuthenticationProperties(new Dictionary<string, string?>
                {
                    [OpenIddictServerAspNetCoreConstants.Properties.Error] = Errors.InvalidGrant,
                    [OpenIddictServerAspNetCoreConstants.Properties.ErrorDescription] = "The account no longer exists.",
                }),
                [OpenIddictServerAspNetCoreDefaults.AuthenticationScheme]);
        }

        var identity = await CreateIdentityAsync(user, users, granted.GetScopes(), granted.GetResources());
        // Keeps the new tokens tied to the same authorization, so that revoking it ends them all.
        identity.SetAuthorizationId(granted.GetAuthorizationId());
        return Results.SignIn(new ClaimsPrincipal(identity),
            authenticationScheme: OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
    }

    private static async Task<IResult> LogoutAsync(SignInManager<IdentityUser> signIn)
    {
        await signIn.SignOutAsync();
        // OpenIddict then redirects to the address it has validated, or to "/" without one.
        return Results.SignOut(new AuthenticationProperties { RedirectUri = "/" },
            [OpenIddictServerAspNetCoreDefaults.AuthenticationScheme]);
    }

    /// <summary>
    /// Dynamic Client Registration (RFC 7591), which MCP has deprecated, for clients that don't
    /// support metadata documents yet. It is rate limited in Program.cs.
    /// </summary>
    private static async Task<IResult> RegisterAsync(
        RegistrationRequest request, IOpenIddictApplicationManager applications, ServerUrls urls,
        CancellationToken cancellationToken)
    {
        var redirectUris = McpClients.ParseRedirectUris(request.RedirectUris);
        if (redirectUris is null)
            return Error("invalid_redirect_uri", "redirect_uris must use https, or http on localhost.");
        if (request.TokenEndpointAuthMethod is not (null or "none"))
            return Error("invalid_client_metadata", "Only public clients are supported: use token_endpoint_auth_method none.");

        var clientId = Guid.NewGuid().ToString("N");
        var name = string.IsNullOrWhiteSpace(request.ClientName) ? "Unnamed client" : request.ClientName;
        await applications.CreateAsync(
            McpClients.Describe(clientId, name, redirectUris, urls), cancellationToken);

        return Results.Json(new
        {
            client_id = clientId,
            client_id_issued_at = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            client_name = name,
            redirect_uris = request.RedirectUris,
            grant_types = new[] { GrantTypes.AuthorizationCode, GrantTypes.RefreshToken },
            response_types = new[] { ResponseTypes.Code },
            token_endpoint_auth_method = "none",
        }, statusCode: StatusCodes.Status201Created);

        static IResult Error(string error, string description) =>
            Results.Json(new { error, error_description = description }, statusCode: StatusCodes.Status400BadRequest);
    }

    private static IResult ResourceMetadata(ServerUrls urls) => Results.Json(new
    {
        resource = urls.McpResource,
        authorization_servers = new[] { urls.Issuer.AbsoluteUri },
        scopes_supported = new[] { AuthConstants.ReadScope },
        bearer_methods_supported = new[] { "header" },
        resource_name = "Breeze 3 documentation",
    });

    private record RegistrationRequest(
        [property: JsonPropertyName("client_name")] string? ClientName,
        [property: JsonPropertyName("redirect_uris")] string[]? RedirectUris,
        [property: JsonPropertyName("token_endpoint_auth_method")] string? TokenEndpointAuthMethod);
}
