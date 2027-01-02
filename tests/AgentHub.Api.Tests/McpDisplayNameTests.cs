using System.Net.Http.Headers;
using System.Security.Claims;
using System.Text.Encodings.Web;
using AgentHub.Api.Mcp;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using OpenIddict.Validation.AspNetCore;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>#1138: the MCP sign-in knows only the username, so it does not change a person's name.</summary>
public class McpDisplayNameTests
{
    [PostgreSqlFact]
    public async Task McpUse_KeepsTheNameFromTheIdentityProvider()
    {
        await using var database = await PostgresUserDirectoryDatabase.CreateAsync();
        var users = database.Directory;
        await users.RecordLoginAsync("jdoe", "jane@example.com", "Jane Doe");
        await users.RecordLoginAsync("jdoe", null, "jdoe", nameIsUsername: true);
        var user = (await users.GetAsync("jdoe"))!;
        Assert.Equal(("Jane Doe", "jane@example.com"), (user.DisplayName, user.Email));
        await users.RecordLoginAsync("jdoe", "jane@example.com", "Jane Miller");
        Assert.Equal("Jane Miller", (await users.GetAsync("jdoe"))!.DisplayName);
    }

    [PostgreSqlFact]
    public async Task SomebodyWhoOnlyUsedMcp_HasTheUsernameAsName_UntilTheyOpenTheWebApp()
    {
        await using var database = await PostgresUserDirectoryDatabase.CreateAsync();
        var users = database.Directory;
        await users.RecordLoginAsync("jdoe", null, "jdoe", nameIsUsername: true);
        Assert.Equal("jdoe", (await users.GetAsync("jdoe"))!.DisplayName);
        await users.RecordLoginAsync("jdoe", "jane@example.com", "Jane Doe");
        Assert.Equal("Jane Doe", (await users.GetAsync("jdoe"))!.DisplayName);
    }

    /// <summary>The same claims from both schemes, through the real authorization middleware.</summary>
    [Fact]
    public async Task TheSchemeThatAcceptedTheRequest_TellsMcpFromWeb()
    {
        const string mcp = OpenIddictValidationAspNetCoreDefaults.AuthenticationScheme;
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddAuthentication("web").AddScheme<AuthenticationSchemeOptions, TokenHandler>("web", null)
            .AddScheme<AuthenticationSchemeOptions, TokenHandler>(mcp, null);
        builder.Services.AddAuthorization(o => o.AddPolicy("McpPolicy", p => p.AddAuthenticationSchemes(mcp).RequireAuthenticatedUser()));
        await using var app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapGet("/mcp", (HttpContext c) => $"{c.User.Identity!.IsAuthenticated} {McpSignIn.Accepted(c)}").RequireAuthorization("McpPolicy");
        app.MapGet("/web", (HttpContext c) => $"{c.User.Identity!.IsAuthenticated} {McpSignIn.Accepted(c)}").RequireAuthorization();
        app.MapGet("/open", (HttpContext c) => $"{c.User.Identity!.IsAuthenticated} {McpSignIn.Accepted(c)}");
        await app.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        async Task<string> Get(string path, string token)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, path);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using var response = await http.SendAsync(request);
            return await response.Content.ReadAsStringAsync();
        }
        Assert.Equal("True True", await Get("/mcp", mcp));
        Assert.Equal("True False", await Get("/web", "web"));
        Assert.Equal("True False", await Get("/open", "web"));
        Assert.Equal("False False", await Get("/open", mcp));
        await app.StopAsync();
    }

    private sealed class TokenHandler(IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder)
        : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        protected override Task<AuthenticateResult> HandleAuthenticateAsync() => Task.FromResult(
            Request.Headers.Authorization == "Bearer " + Scheme.Name
                ? AuthenticateResult.Success(new(new(new ClaimsIdentity([new("preferred_username", "jdoe"), new("name", "jdoe")], "same")), Scheme.Name))
                : AuthenticateResult.NoResult());
    }
}
