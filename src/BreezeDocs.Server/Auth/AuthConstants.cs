namespace BreezeDocs.Server.Auth;

public static class AuthConstants
{
    public const string AdminRole = "Admin";
    public const string AdminClientId = "breeze-docs-admin";

    /// <summary>Use the MCP tools.</summary>
    public const string ReadScope = "docs.read";
    /// <summary>Call the admin API. Only the admin client may ask for it, and the user needs the role too.</summary>
    public const string AdminScope = "docs.admin";

    public const string McpPolicy = "Mcp";
    public const string ApiPolicy = "Api";
    public const string AdminPolicy = "Admin";

    public const string McpPath = "/mcp";
    public const string ApiPath = "/api";
    public const string RegistrationPath = "/connect/register";
}

/// <summary>The server's public address, and what is derived from it. Never taken from a request.</summary>
public class ServerUrls
{
    public ServerUrls(IConfiguration configuration)
    {
        var value = configuration["PublicUrl"];
        if (!Uri.TryCreate(value, UriKind.Absolute, out var url) || url.PathAndQuery != "/")
            throw new InvalidOperationException("PublicUrl must be an origin, such as https://docs.example.com.");
        if (url.Scheme != Uri.UriSchemeHttps && !(url.Scheme == Uri.UriSchemeHttp && url.IsLoopback))
            throw new InvalidOperationException("PublicUrl must use https, except on localhost.");

        Issuer = url;
        Origin = url.GetLeftPart(UriPartial.Authority);
        AdminOrigins = configuration.GetSection("AdminOrigins").Get<string[]>() ?? [];
    }

    /// <summary>With a trailing slash. Clients compare it as a string, so use it unchanged everywhere.</summary>
    public Uri Issuer { get; }
    public string Origin { get; }
    /// <summary>Where the admin client may run besides <see cref="Origin"/>: its dev server.</summary>
    public string[] AdminOrigins { get; }

    /// <summary>The audience of a token for the MCP endpoint. Must be exactly the address clients use.</summary>
    public string McpResource => Origin + AuthConstants.McpPath;
    public string ApiResource => Origin + AuthConstants.ApiPath;
    public string ResourceMetadata => $"{Origin}/.well-known/oauth-protected-resource{AuthConstants.McpPath}";
}
