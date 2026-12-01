using BreezeDocs.Server.Data;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using OpenIddict.Abstractions;
using static OpenIddict.Abstractions.OpenIddictConstants;

namespace BreezeDocs.Server.Auth;

/// <summary>Applies migrations, then makes sure the admin client, the role and a first admin exist.</summary>
public static class DatabaseSetup
{
    public static async Task RunAsync(IServiceProvider root, IConfiguration configuration)
    {
        await using var scope = root.CreateAsyncScope();
        var services = scope.ServiceProvider;
        await services.GetRequiredService<DocsDbContext>().Database.MigrateAsync();
        await RegisterAdminClientAsync(
            services.GetRequiredService<IOpenIddictApplicationManager>(), services.GetRequiredService<ServerUrls>());
        await CreateFirstAdminAsync(services, configuration);
    }

    private static async Task RegisterAdminClientAsync(IOpenIddictApplicationManager applications, ServerUrls urls)
    {
        var descriptor = new OpenIddictApplicationDescriptor
        {
            ClientId = AuthConstants.AdminClientId,
            ClientType = ClientTypes.Public,
            // Part of this application, so there is nothing to consent to.
            ConsentType = ConsentTypes.Implicit,
            ApplicationType = ApplicationTypes.Web,
            DisplayName = "Breeze docs admin",
            Permissions =
            {
                Permissions.Endpoints.Authorization,
                Permissions.Endpoints.Token,
                Permissions.Endpoints.Revocation,
                Permissions.Endpoints.EndSession,
                Permissions.GrantTypes.AuthorizationCode,
                Permissions.GrantTypes.RefreshToken,
                Permissions.ResponseTypes.Code,
                Permissions.Prefixes.Scope + AuthConstants.AdminScope,
            },
            Requirements = { Requirements.Features.ProofKeyForCodeExchange },
        };
        descriptor.AddResourcePermissions(urls.ApiResource);
        foreach (var origin in urls.AdminOrigins.Append(urls.Origin))
        {
            descriptor.RedirectUris.Add(new Uri($"{origin}/callback"));
            descriptor.PostLogoutRedirectUris.Add(new Uri($"{origin}/"));
        }

        if (await applications.FindByClientIdAsync(AuthConstants.AdminClientId) is { } existing)
            await applications.UpdateAsync(existing, descriptor);
        else
            await applications.CreateAsync(descriptor);
    }

    private static async Task CreateFirstAdminAsync(IServiceProvider services, IConfiguration configuration)
    {
        var roles = services.GetRequiredService<RoleManager<IdentityRole>>();
        if (!await roles.RoleExistsAsync(AuthConstants.AdminRole))
            Check(await roles.CreateAsync(new IdentityRole(AuthConstants.AdminRole)));

        var users = services.GetRequiredService<UserManager<IdentityUser>>();
        if (await users.Users.AnyAsync())
            return;

        var email = configuration["FirstAdmin:Email"];
        var password = configuration["FirstAdmin:Password"];
        if (string.IsNullOrEmpty(email) || string.IsNullOrEmpty(password))
            throw new InvalidOperationException(
                "There are no users yet. Set FirstAdmin:Email and FirstAdmin:Password for the first start.");

        var admin = new IdentityUser { UserName = email, Email = email };
        Check(await users.CreateAsync(admin, password));
        Check(await users.AddToRoleAsync(admin, AuthConstants.AdminRole));
    }

    private static void Check(IdentityResult result)
    {
        if (!result.Succeeded)
            throw new InvalidOperationException(string.Join(" ", result.Errors.Select(e => e.Description)));
    }
}
