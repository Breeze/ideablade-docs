using System.Collections.Immutable;
using System.Security.Claims;
using BreezeDocs.Server.Auth;
using Microsoft.AspNetCore;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;
using OpenIddict.Abstractions;
using OpenIddict.Server.AspNetCore;
using static OpenIddict.Abstractions.OpenIddictConstants;

namespace BreezeDocs.Server.Pages;

/// <summary>
/// The authorization endpoint. OpenIddict has already checked the client, the redirect URI, PKCE,
/// the scopes and the resources. Razor Pages checks the antiforgery token of the consent form.
/// </summary>
[AllowAnonymous]
public class AuthorizeModel(
    SignInManager<IdentityUser> signIn, UserManager<IdentityUser> users,
    IOpenIddictApplicationManager applications, ServerUrls urls) : PageModel
{
    public string ClientName { get; private set; } = "";
    /// <summary>Where the client's metadata document is, if it has one.</summary>
    public string? ClientHost { get; private set; }
    public string RedirectHost { get; private set; } = "";
    public bool IsLoopback { get; private set; }
    public string UserName { get; private set; } = "";
    public IEnumerable<KeyValuePair<string, string?>> Parameters { get; private set; } = [];

    public async Task<IActionResult> OnGetAsync()
    {
        var request = GetOAuthRequest();
        if (await GetUserAsync() is not { } user)
        {
            return request.HasPromptValue(PromptValues.None)
                ? Refuse(Errors.LoginRequired, "The user is not signed in.")
                : SignInFirst();
        }

        var client = await applications.FindByClientIdAsync(request.ClientId!)
            ?? throw new InvalidOperationException("OpenIddict accepted a client that doesn't exist.");
        if (await applications.HasConsentTypeAsync(client, ConsentTypes.Implicit))
            return await GrantAsync(request, user);

        // Always ask. Remembering the answer would let any program on the user's computer get a
        // token unnoticed, by using the id of a client that was allowed before (RFC 8252, 8.6).
        if (request.HasPromptValue(PromptValues.None))
            return Refuse(Errors.ConsentRequired, "The user has to allow this client.");

        var redirectUri = new Uri(request.RedirectUri!);
        ClientName = await applications.GetDisplayNameAsync(client) ?? request.ClientId!;
        ClientHost = ClientMetadataDocuments.IsDocumentUrl(request.ClientId) ? new Uri(request.ClientId!).Host : null;
        RedirectHost = redirectUri.Authority;
        IsLoopback = redirectUri.IsLoopback;
        UserName = user.UserName!;
        Parameters = Request.Query.SelectMany(p => p.Value, (p, value) => KeyValuePair.Create(p.Key, value));
        return Page();
    }

    public async Task<IActionResult> OnPostAsync([FromForm] string? consent)
    {
        var request = GetOAuthRequest();
        if (await GetUserAsync() is not { } user)
            return Refuse(Errors.LoginRequired, "The user is not signed in.");
        return consent == "allow"
            ? await GrantAsync(request, user)
            : Refuse(Errors.AccessDenied, "The user did not allow access.");
    }

    private OpenIddictRequest GetOAuthRequest() => HttpContext.GetOpenIddictServerRequest()
        ?? throw new InvalidOperationException("This is not an OAuth request.");

    /// <summary>Null as well if the password has changed since the user signed in.</summary>
    private async Task<IdentityUser?> GetUserAsync()
    {
        var result = await HttpContext.AuthenticateAsync(IdentityConstants.ApplicationScheme);
        return result.Succeeded ? await signIn.ValidateSecurityStampAsync(result.Principal) : null;
    }

    private async Task<IActionResult> GrantAsync(OpenIddictRequest request, IdentityUser user)
    {
        // Resources and scopes are optional, so use what each kind of client is for. OpenIddict
        // has already refused any that the client isn't allowed to have.
        var isAdminClient = request.ClientId == AuthConstants.AdminClientId;
        ImmutableArray<string> resources = request.GetResources();
        if (resources.IsEmpty)
            resources = [isAdminClient ? urls.ApiResource : urls.McpResource];
        ImmutableArray<string> scopes = request.GetScopes();
        if (scopes.IsEmpty)
            scopes = [isAdminClient ? AuthConstants.AdminScope : AuthConstants.ReadScope];

        var identity = await OAuthEndpoints.CreateIdentityAsync(user, users, scopes, resources);
        return SignIn(new ClaimsPrincipal(identity), OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
    }

    private ChallengeResult SignInFirst() => Challenge(
        new AuthenticationProperties { RedirectUri = Request.PathBase + Request.Path + Request.QueryString },
        IdentityConstants.ApplicationScheme);

    private ForbidResult Refuse(string error, string description) => Forbid(
        new AuthenticationProperties(new Dictionary<string, string?>
        {
            [OpenIddictServerAspNetCoreConstants.Properties.Error] = error,
            [OpenIddictServerAspNetCoreConstants.Properties.ErrorDescription] = description,
        }),
        OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
}
