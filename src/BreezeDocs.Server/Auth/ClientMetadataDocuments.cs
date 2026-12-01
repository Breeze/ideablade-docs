using System.Text.Json;
using System.Text.Json.Serialization;
using BreezeDocs.Server.Data;
using Microsoft.Extensions.Caching.Memory;
using OpenIddict.Abstractions;

namespace BreezeDocs.Server.Auth;

public class ClientMetadataException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>
/// Client ID Metadata Documents: the client id is an HTTPS address, and the document there
/// describes the client. It is how the MCP specification (2026-07-28) wants clients to identify
/// themselves. OpenIddict doesn't support it, so this stores the document as an ordinary client
/// just before OpenIddict looks for it.
/// </summary>
public class ClientMetadataDocuments(
    HttpClient http, IOpenIddictApplicationManager applications, IMemoryCache cache, ServerUrls urls)
{
    private const int MaxDocumentBytes = 16 * 1024;
    private static readonly TimeSpan MinCacheTime = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan MaxCacheTime = TimeSpan.FromHours(24);

    // Two sign-ins at once must not both create the client.
    private static readonly SemaphoreSlim StoreLock = new(1);

    /// <summary>HTTPS on the default port, with a path, and nothing that could disguise the address.</summary>
    public static bool IsDocumentUrl(string? clientId) =>
        clientId is { Length: <= DocsDbContext.MaxClientIdLength }
        && Uri.TryCreate(clientId, UriKind.Absolute, out var url)
        && url.Scheme == Uri.UriSchemeHttps
        && url.IsDefaultPort
        && url.AbsolutePath.Length > 1
        && url.Fragment.Length == 0
        && url.UserInfo.Length == 0
        // Rejects an id that isn't already in its normal form, such as one with "/../".
        && url.AbsoluteUri == clientId;

    /// <summary>Fetches the document, unless it is still fresh, and creates or updates the client.</summary>
    public async Task EnsureClientAsync(string clientId, CancellationToken cancellationToken)
    {
        var cacheKey = (typeof(ClientMetadataDocuments), clientId);
        if (cache.TryGetValue(cacheKey, out _))
            return;

        var (document, cacheTime) = await FetchAsync(clientId, cancellationToken);
        // Compared as strings: the specification wants an exact match.
        if (document.ClientId != clientId)
            throw new ClientMetadataException("client_id in the document is not its address.");
        if (string.IsNullOrWhiteSpace(document.ClientName))
            throw new ClientMetadataException("The document has no client_name.");
        if (document.TokenEndpointAuthMethod is not (null or "none"))
            throw new ClientMetadataException("Only public clients are supported (token_endpoint_auth_method none).");
        var redirectUris = McpClients.ParseRedirectUris(document.RedirectUris)
            ?? throw new ClientMetadataException("redirect_uris must use https, or http on localhost.");

        var descriptor = McpClients.Describe(clientId, document.ClientName, redirectUris, urls);
        await StoreLock.WaitAsync(cancellationToken);
        try
        {
            if (await applications.FindByClientIdAsync(clientId, cancellationToken) is { } existing)
                await applications.UpdateAsync(existing, descriptor, cancellationToken);
            else
                await applications.CreateAsync(descriptor, cancellationToken);
        }
        finally
        {
            StoreLock.Release();
        }
        cache.Set(cacheKey, true, new MemoryCacheEntryOptions { AbsoluteExpirationRelativeToNow = cacheTime });
    }

    private async Task<(ClientMetadata, TimeSpan)> FetchAsync(string clientId, CancellationToken cancellationToken)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, clientId);
            request.Headers.Accept.ParseAdd("application/json");
            // The client buffers the response, so its size limit and timeout cover the body too.
            using var response = await http.SendAsync(request, cancellationToken);
            if (response.StatusCode != System.Net.HttpStatusCode.OK)
                throw new ClientMetadataException($"The document's address answered {(int)response.StatusCode}.");

            var document = await response.Content.ReadFromJsonAsync<ClientMetadata>(cancellationToken)
                ?? throw new ClientMetadataException("The document is empty.");
            var maxAge = response.Headers.CacheControl?.MaxAge ?? MinCacheTime;
            return (document, TimeSpan.FromTicks(Math.Clamp(maxAge.Ticks, MinCacheTime.Ticks, MaxCacheTime.Ticks)));
        }
        catch (Exception ex) when (ex is HttpRequestException or JsonException or NotSupportedException
            or InvalidOperationException
            || (ex is TaskCanceledException && !cancellationToken.IsCancellationRequested))
        {
            throw new ClientMetadataException("The client's metadata document could not be read.", ex);
        }
    }

    public static void ConfigureHttpClient(HttpClient client)
    {
        client.Timeout = TimeSpan.FromSeconds(8);
        client.MaxResponseContentBufferSize = MaxDocumentBytes;
    }

    private record ClientMetadata(
        [property: JsonPropertyName("client_id")] string? ClientId,
        [property: JsonPropertyName("client_name")] string? ClientName,
        [property: JsonPropertyName("redirect_uris")] string[]? RedirectUris,
        [property: JsonPropertyName("token_endpoint_auth_method")] string? TokenEndpointAuthMethod);
}
