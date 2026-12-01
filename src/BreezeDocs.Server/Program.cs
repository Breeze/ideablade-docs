using System.Net;
using System.Text.Json.Serialization;
using BreezeDocs.Server.Api;
using BreezeDocs.Server.Auth;
using BreezeDocs.Server.Data;
using BreezeDocs.Server.Embeddings;
using BreezeDocs.Server.Ingestion;
using BreezeDocs.Server.Mcp;
using BreezeDocs.Server.Search;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;
using Pgvector.EntityFrameworkCore;

var builder = WebApplication.CreateBuilder(args);
var services = builder.Services;
var urls = new ServerUrls(builder.Configuration);

services.AddDbContext<DocsDbContext>(options =>
    options.UseNpgsql(builder.Configuration.GetConnectionString("Docs"), npgsql => npgsql.UseVector()));
services.AddSingleton(TimeProvider.System);
services.AddProblemDetails();
services.ConfigureHttpJsonOptions(options =>
    options.SerializerOptions.Converters.Add(new JsonStringEnumConverter()));

services.Configure<SourceOptions>(builder.Configuration.GetSection(SourceOptions.Section));
services.Configure<EmbeddingOptions>(builder.Configuration.GetSection(EmbeddingOptions.Section));
services.AddHttpClient<SiteCrawler>(client =>
{
    client.Timeout = TimeSpan.FromSeconds(30);
    client.DefaultRequestHeaders.UserAgent.ParseAdd("docs-ingestion/1.0");
});
// The first request after a pause also loads the model, which can take a while on a laptop.
services.AddHttpClient<EmbeddingClient>(client => client.Timeout = TimeSpan.FromMinutes(3));
services.AddScoped<IngestionPipeline>();
services.AddScoped<DocsSearch>();
services.AddSingleton<IngestionService>();
services.AddHostedService(provider => provider.GetRequiredService<IngestionService>());

services.AddMcpServer(options =>
    {
        options.ServerInfo = new() { Name = "breeze-docs", Title = "Breeze 3 documentation", Version = "1.0.0" };
        options.ServerInstructions = DocsTools.Instructions;
    })
    .WithHttpTransport(options => options.Stateless = true)
    .WithTools<DocsTools>();

builder.AddAuth(urls);
services.AddRazorPages();
services.AddCors(options => options.AddDefaultPolicy(policy =>
    policy.WithOrigins(urls.AdminOrigins).AllowAnyHeader().AllowAnyMethod()));

// The keys that protect the sign-in cookie. Without a fixed place, a container loses them.
if (builder.Configuration["DataProtection:KeyPath"] is { Length: > 0 } keyPath)
    services.AddDataProtection().SetApplicationName("breeze-docs").PersistKeysToFileSystem(new DirectoryInfo(keyPath));

// Behind a reverse proxy, list its addresses. Nobody else's forwarded headers are believed.
services.Configure<ForwardedHeadersOptions>(options =>
{
    options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    foreach (var proxy in builder.Configuration.GetSection("KnownProxies").Get<string[]>() ?? [])
        options.KnownProxies.Add(IPAddress.Parse(proxy));
});

var app = builder.Build();
// "dotnet ef" builds the application to find the DbContext, and must not start using the database.
if (!EF.IsDesignTime)
    await DatabaseSetup.RunAsync(app.Services, app.Configuration);

app.UseForwardedHeaders();
if (!app.Environment.IsDevelopment())
{
    app.UseExceptionHandler();
    app.UseHsts();
}
app.Use((context, next) =>
{
    context.Response.Headers.ContentSecurityPolicy = "frame-ancestors 'none'";
    context.Response.Headers.XContentTypeOptions = "nosniff";
    context.Response.Headers["Referrer-Policy"] = "no-referrer";
    return next(context);
});

// The built admin client, if there is one. Before authorization: it has to load to sign anyone in.
app.UseDefaultFiles();
app.UseStaticFiles();
app.UseRouting();
app.UseCors();
// Before authentication: OpenIddict handles its own endpoints there.
app.UseRateLimiter();
app.UseMcpChallenge(urls);
app.UseAuthentication();
app.UseAuthorization();

app.MapOAuth();
app.MapAdminApi();
app.MapRazorPages();
app.MapMcp(AuthConstants.McpPath).RequireAuthorization(AuthConstants.McpPolicy);

// Unknown addresses here must be a 404. OAuth clients try several, and would take the admin
// client's index.html for an answer.
foreach (var prefix in new[] { "/.well-known", "/connect", "/account", AuthConstants.ApiPath })
    app.Map(prefix + "/{**rest}", () => Results.NotFound()).AllowAnonymous().WithOrder(int.MaxValue - 1);
// MapMcp only matches the requests it can handle. Any other, such as the GET some clients start
// with, has to get the same 401, because that says where to sign in.
app.Map(AuthConstants.McpPath + "/{**rest}", () => Results.StatusCode(StatusCodes.Status405MethodNotAllowed))
    .RequireAuthorization(AuthConstants.McpPolicy).WithOrder(int.MaxValue - 1);
app.MapFallbackToFile("index.html").AllowAnonymous();

app.Run();

public partial class Program;
