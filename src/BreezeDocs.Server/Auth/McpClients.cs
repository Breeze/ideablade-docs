using OpenIddict.Abstractions;
using static OpenIddict.Abstractions.OpenIddictConstants;

namespace BreezeDocs.Server.Auth;

/// <summary>What every MCP client gets, whichever way it registered.</summary>
public static class McpClients
{
    private const int MaxRedirectUris = 10;
    private const int MaxNameLength = 100;

    /// <summary>
    /// A public client that must use PKCE, can only get tokens for the MCP endpoint, and always
    /// needs the user's consent.
    /// </summary>
    public static OpenIddictApplicationDescriptor Describe(
        string clientId, string name, IReadOnlyCollection<Uri> redirectUris, ServerUrls urls)
    {
        var descriptor = new OpenIddictApplicationDescriptor
        {
            ClientId = clientId,
            ClientType = ClientTypes.Public,
            ConsentType = ConsentTypes.Explicit,
            // For a native client, OpenIddict accepts any port on a registered loopback address
            // (RFC 8252, section 7.3). Claude Code picks a free port each time.
            ApplicationType = redirectUris.Any(u => u.IsLoopback) ? ApplicationTypes.Native : ApplicationTypes.Web,
            DisplayName = name.Length > MaxNameLength ? name[..MaxNameLength] : name,
            Permissions =
            {
                Permissions.Endpoints.Authorization,
                Permissions.Endpoints.Token,
                Permissions.Endpoints.Revocation,
                Permissions.GrantTypes.AuthorizationCode,
                Permissions.GrantTypes.RefreshToken,
                Permissions.ResponseTypes.Code,
                Permissions.Prefixes.Scope + AuthConstants.ReadScope,
            },
            Requirements = { Requirements.Features.ProofKeyForCodeExchange },
        };
        descriptor.AddResourcePermissions(urls.McpResource);
        descriptor.RedirectUris.UnionWith(redirectUris);
        return descriptor;
    }

    /// <summary>HTTPS, or HTTP on this machine. Null if any of them is something else.</summary>
    public static IReadOnlyCollection<Uri>? ParseRedirectUris(IReadOnlyCollection<string>? values)
    {
        if (values is null || values.Count is 0 or > MaxRedirectUris)
            return null;

        var uris = new List<Uri>();
        foreach (var value in values)
        {
            if (!Uri.TryCreate(value, UriKind.Absolute, out var uri)
                || uri.Fragment.Length > 0 || uri.UserInfo.Length > 0
                || !(uri.Scheme == Uri.UriSchemeHttps || (uri.Scheme == Uri.UriSchemeHttp && uri.IsLoopback)))
                return null;
            uris.Add(uri);
        }
        return uris;
    }
}
