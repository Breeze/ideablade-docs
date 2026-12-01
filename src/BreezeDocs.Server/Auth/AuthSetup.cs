using System.Security.Cryptography.X509Certificates;
using System.Threading.RateLimiting;
using BreezeDocs.Server.Data;
using Microsoft.AspNetCore;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Identity;
using OpenIddict.Abstractions;
using OpenIddict.Validation.AspNetCore;
using static OpenIddict.Abstractions.OpenIddictConstants;
using static OpenIddict.Server.OpenIddictServerEvents;
using ValidationEvents = OpenIddict.Validation.OpenIddictValidationEvents;

namespace BreezeDocs.Server.Auth;

public static class AuthSetup
{
    public static void AddAuth(this WebApplicationBuilder builder, ServerUrls urls)
    {
        var services = builder.Services;
        services.AddSingleton(urls);
        services.AddMemoryCache();
        services.AddHttpClient<ClientMetadataDocuments>(ClientMetadataDocuments.ConfigureHttpClient)
            .ConfigurePrimaryHttpMessageHandler(PublicHttpHandler.Create);

        services.AddIdentity<IdentityUser, IdentityRole>(options =>
            {
                options.Password.RequiredLength = 12;
                options.Password.RequireDigit = false;
                options.Password.RequireLowercase = false;
                options.Password.RequireUppercase = false;
                options.Password.RequireNonAlphanumeric = false;
                options.Lockout.MaxFailedAccessAttempts = 5;
                options.Lockout.DefaultLockoutTimeSpan = TimeSpan.FromMinutes(5);
            })
            .AddEntityFrameworkStores<DocsDbContext>();
        services.ConfigureApplicationCookie(options =>
        {
            options.LoginPath = "/account/login";
            options.AccessDeniedPath = "/account/login";
            options.Cookie.Name = "breeze-docs";
            options.ExpireTimeSpan = TimeSpan.FromHours(8);
        });

        services.AddOpenIddict()
            .AddCore(options => options.UseEntityFrameworkCore().UseDbContext<DocsDbContext>())
            .AddServer(options =>
            {
                options.SetIssuer(urls.Issuer)
                    .SetAuthorizationEndpointUris("connect/authorize")
                    .SetTokenEndpointUris("connect/token")
                    .SetRevocationEndpointUris("connect/revoke")
                    .SetEndSessionEndpointUris("connect/logout");

                options.AllowAuthorizationCodeFlow().AllowRefreshTokenFlow().RequireProofKeyForCodeExchange();
                // OAuth 2.1 and MCP want S256; OpenIddict allows plain as well by default.
                options.Configure(o => o.CodeChallengeMethods.Remove(CodeChallengeMethods.Plain));

                options.RegisterScopes(AuthConstants.ReadScope, AuthConstants.AdminScope, Scopes.OfflineAccess);
                options.RegisterResources(urls.McpResource, urls.ApiResource);
                options.SetAccessTokenLifetime(TimeSpan.FromMinutes(30));
                options.SetRefreshTokenLifetime(TimeSpan.FromDays(14));

                AddKeys(options, builder);

                var aspNetCore = options.UseAspNetCore()
                    .EnableAuthorizationEndpointPassthrough()
                    .EnableTokenEndpointPassthrough()
                    .EnableEndSessionEndpointPassthrough();
                // ServerUrls allows plain HTTP on localhost only.
                if (urls.Issuer.Scheme == Uri.UriSchemeHttp)
                    aspNetCore.DisableTransportSecurityRequirement();

                AddClientMetadataDocuments(options, urls);
            })
            .AddValidation(options =>
            {
                options.UseLocalServer();
                options.UseAspNetCore();
                // A revoked token stops working at once, instead of when it expires.
                options.EnableTokenEntryValidation();
                AddAudienceCheck(options, urls);
            });

        services.AddAuthorizationBuilder()
            .AddPolicy(AuthConstants.McpPolicy, policy => Bearer(policy, AuthConstants.ReadScope))
            .AddPolicy(AuthConstants.ApiPolicy, policy => Bearer(policy, AuthConstants.AdminScope))
            .AddPolicy(AuthConstants.AdminPolicy, policy =>
                Bearer(policy, AuthConstants.AdminScope).RequireRole(AuthConstants.AdminRole))
            // An endpoint nobody thought about is closed.
            .SetFallbackPolicy(new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build());

        // Only bearer tokens: a cookie would open these endpoints to cross-site requests.
        static AuthorizationPolicyBuilder Bearer(AuthorizationPolicyBuilder policy, string scope) => policy
            .AddAuthenticationSchemes(OpenIddictValidationAspNetCoreDefaults.AuthenticationScheme)
            .RequireAuthenticatedUser()
            .RequireAssertion(context => context.User.HasScope(scope));

        AddRateLimits(services);
    }

    private static void AddKeys(OpenIddictServerBuilder options, WebApplicationBuilder builder)
    {
        if (builder.Environment.IsDevelopment())
        {
            options.AddDevelopmentSigningCertificate().AddDevelopmentEncryptionCertificate();
            return;
        }

        // Keep these the same across deployments: new keys sign everyone out.
        options.AddSigningCertificate(Load("OAuth:SigningCertificate"));
        options.AddEncryptionCertificate(Load("OAuth:EncryptionCertificate"));

        X509Certificate2 Load(string setting)
        {
            var path = builder.Configuration[$"{setting}:Path"];
            if (string.IsNullOrEmpty(path) || !File.Exists(path))
                throw new InvalidOperationException($"{setting}:Path must name a PFX file. Found: '{path}'.");
            return X509CertificateLoader.LoadPkcs12FromFile(path, builder.Configuration[$"{setting}:Password"]);
        }
    }

    private static void AddClientMetadataDocuments(OpenIddictServerBuilder options, ServerUrls urls)
    {
        options.AddEventHandler<HandleConfigurationRequestContext>(handler => handler
            .UseInlineHandler(context =>
            {
                context.Metadata["client_id_metadata_document_supported"] = true;
                context.Metadata["registration_endpoint"] = urls.Origin + AuthConstants.RegistrationPath;
                // Claude only uses a metadata document if the server lists this.
                context.TokenEndpointAuthenticationMethods.Add(ClientAuthenticationMethods.None);
                return default;
            }));

        // Runs before OpenIddict looks for the client.
        options.AddEventHandler<ValidateAuthorizationRequestContext>(handler => handler
            .SetOrder(int.MinValue)
            .UseInlineHandler(async context =>
            {
                if (!ClientMetadataDocuments.IsDocumentUrl(context.ClientId))
                    return;

                var services = context.Transaction.GetHttpRequest()!.HttpContext.RequestServices;
                try
                {
                    await services.GetRequiredService<ClientMetadataDocuments>()
                        .EnsureClientAsync(context.ClientId!, context.CancellationToken);
                }
                catch (ClientMetadataException ex)
                {
                    services.GetRequiredService<ILoggerFactory>().CreateLogger<ClientMetadataDocuments>()
                        .LogWarning(ex, "Refused the client {ClientId}", context.ClientId);
                    // The message only: an inner exception could describe this server's network.
                    context.Reject(Errors.InvalidClient, ex.Message);
                }
            }));
    }

    /// <summary>
    /// A token only works for the resource it was issued for. OpenIddict can check one list of
    /// audiences for the whole application; this checks the one that belongs to the path. A
    /// rejected token counts as no token, so the answer is the 401 that MCP requires.
    /// </summary>
    private static void AddAudienceCheck(OpenIddictValidationBuilder options, ServerUrls urls) =>
        options.AddEventHandler<ValidationEvents.ProcessAuthenticationContext>(handler => handler
            .SetOrder(int.MaxValue)
            .UseInlineHandler(context =>
            {
                var path = context.Transaction.GetHttpRequest()!.Path;
                var resource = path.StartsWithSegments(AuthConstants.McpPath) ? urls.McpResource
                    : path.StartsWithSegments(AuthConstants.ApiPath) ? urls.ApiResource
                    : null;
                if (context.AccessTokenPrincipal is { } principal
                    && (resource is null || !principal.HasAudience(resource)))
                    context.Reject(Errors.InvalidToken, "The token was issued for another resource.");
                return default;
            }));

    /// <summary>The addresses that work without signing in and cost something: a password check, a row, a request.</summary>
    private static void AddRateLimits(IServiceCollection services) =>
        services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(context =>
            {
                var path = context.Request.Path;
                var (name, limit) =
                    path.StartsWithSegments(AuthConstants.RegistrationPath) ? ("register", 10)
                    : path.StartsWithSegments("/connect/authorize") ? ("authorize", 30)
                    : path.StartsWithSegments("/account/login") && HttpMethods.IsPost(context.Request.Method) ? ("login", 10)
                    : ("", 0);
                return limit == 0
                    ? RateLimitPartition.GetNoLimiter("")
                    : RateLimitPartition.GetFixedWindowLimiter(
                        $"{name} {context.Connection.RemoteIpAddress}",
                        _ => new FixedWindowRateLimiterOptions { PermitLimit = limit, Window = TimeSpan.FromMinutes(1) });
            });
        });

    /// <summary>
    /// Says where to sign in on a 401, and what is missing on a 403, as MCP requires. Replaces
    /// OpenIddict's header, because some clients only read the first one.
    /// </summary>
    public static void UseMcpChallenge(this IApplicationBuilder app, ServerUrls urls) =>
        app.UseWhen(context => context.Request.Path.StartsWithSegments(AuthConstants.McpPath), branch =>
            branch.Use((context, next) =>
            {
                context.Response.OnStarting(() =>
                {
                    var error = context.Response.StatusCode switch
                    {
                        StatusCodes.Status401Unauthorized =>
                            context.Request.Headers.Authorization.Count > 0 ? "error=\"invalid_token\", " : "",
                        StatusCodes.Status403Forbidden => "error=\"insufficient_scope\", ",
                        _ => null,
                    };
                    if (error is not null)
                        context.Response.Headers.WWWAuthenticate =
                            $"Bearer {error}scope=\"{AuthConstants.ReadScope}\", resource_metadata=\"{urls.ResourceMetadata}\"";
                    return Task.CompletedTask;
                });
                return next(context);
            }));
}
