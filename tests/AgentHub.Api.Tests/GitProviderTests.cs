using System.Net;
using System.Net.Http.Json;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;
using static AgentHub.Api.Tests.GitOAuthRefreshTests;

namespace AgentHub.Api.Tests;

public sealed class GitProviderTests
{
    private const string Origin = "https://git.example.com:8443";
    private const string Owner = "owner";

    private sealed class Endpoint(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) => send(request, ct);
    }

    private static GitAuthService Service(string? origin = Origin, string kind = "forgejo", HttpMessageHandler? endpoint = null)
    {
        var config = Config();
        config["Git:Providers:0:BaseUrl"] = origin;
        config["Git:Providers:0:Type"] = kind;
        config["Git:Providers:0:Id"] = "work";
        var store = new MemoryTokenStore();
        store.TryWriteAsync(new GitTokenSnapshot("work", new Dictionary<string, byte[]>(), null),
            new Dictionary<string, byte[]> { ["work.access"] = "test-token"u8.ToArray() }, default).GetAwaiter().GetResult();
        return new GitAuthService(config, new Factory(endpoint ?? new Endpoint((_, _) => throw new InvalidOperationException())),
            NullLogger<GitAuthService>.Instance, store, new KeyedLock(), new GitOAuthRefreshOptions());
    }

    [Fact]
    public void UnknownTypeIdentifiesTheConfiguredProvider()
    {
        var error = Assert.Throws<InvalidOperationException>(() => Service(kind: "forje"));
        Assert.Contains("work", error.Message);
        Assert.Contains("forje", error.Message);
    }

    [Theory]
    [InlineData("")]
    [InlineData("http://git.example.com")]
    [InlineData("https://user@git.example.com")]
    [InlineData(Origin + "/shared/")]
    [InlineData(Origin + "/shared/..")]
    [InlineData(Origin + "/?query")]
    [InlineData(Origin + "#fragment")]
    public void Forgejo_RequiresDedicatedHttpsOrigin(string url) =>
        Assert.Throws<InvalidOperationException>(() => Service(url));

    [Theory]
    [InlineData("forgejo", Origin + "/", "forgejo", "git.example.com:8443")]
    [InlineData("github", Origin, "x-access-token", "git.example.com:8443")]
    [InlineData("gitlab", Origin, "oauth2", "git.example.com:8443")]
    [InlineData("github", null, "x-access-token", ManualGitCredentials.DefaultGitHubHost)]
    [InlineData("gitlab", null, "oauth2", ManualGitCredentials.DefaultGitLabHost)]
    public async Task Store_KeepsProviderUserAndPort(string kind, string? url, string user, string host)
    {
        var git = Service(url, kind);
        var store = await git.BuildCredentialStoreAsync(Owner, [new RepoRef { ProviderId = "work", Url = $"https://{host}/a/b.git" }]);
        Assert.Equal($"https://{user}:test-token@{host}\n", store);
    }

    private static HttpResponseMessage Page(IEnumerable<object> repos, bool more = false)
    {
        var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(repos) };
        if (more) response.Headers.Add("Link", "<https://other.example.com/page>; rel=\"next\"");
        return response;
    }

    private static object Repo(string name, string? url) => new { name, full_name = $"team/{name}", clone_url = url, default_branch = "main" };

    [Fact]
    public async Task Discovery_FiltersAcrossPagesAndKeepsCredentialsOnConfiguredOrigin()
    {
        var calls = 0;
        var git = Service(endpoint: new Endpoint((request, _) =>
        {
            Assert.Equal($"{Origin}/api/v1/user/repos?limit=50&page={++calls}", request.RequestUri!.AbsoluteUri);
            Assert.Equal("Bearer test-token", request.Headers.Authorization!.ToString());
            return Task.FromResult(calls == 1 ? Page([
                Repo("other", Origin + "/team/other.git"), Repo("demo", "not a URL"),
                Repo("demo", "https://git.example.com/team/demo.git"), Repo("demo", "http://git.example.com:8443/team/demo.git"),
                Repo("demo", "https://user@git.example.com:8443/team/demo.git"), Repo("demo", "https://other.example.com/team/demo.git"),
                Repo("demo", null), new { full_name = "team/demo" }, Repo("demo", Origin + "/team/demo.git?token=bad")], more: true)
                : Page([Repo("Demo", Origin + "/team/Demo.git")]));
        }));
        var project = Assert.Single(await git.SearchProjectsAsync(Owner, "work", "TEAM/demo"));
        Assert.Equal(2, calls);
        Assert.Equal(Origin + "/team/Demo.git", project.Url);
        Assert.Equal("work", project.ProviderId);
    }

    [Theory]
    [InlineData("demo", 50, 1)]
    [InlineData("absent", 0, 100)]
    public async Task Discovery_StopsAtMatchOrPageLimit(string query, int matches, int pages)
    {
        var calls = 0;
        var git = Service(endpoint: new Endpoint((_, _) =>
        {
            calls++;
            return Task.FromResult(Page(Enumerable.Range(1, 50).Select(i => Repo($"demo{i}", $"{Origin}/team/demo{i}.git")), more: true));
        }));
        Assert.Equal(matches, (await git.SearchProjectsAsync(Owner, "work", query)).Count);
        Assert.Equal(pages, calls);
    }

    [Fact]
    public async Task Discovery_CancellationStopsPaging()
    {
        using var cancel = new CancellationTokenSource();
        var calls = 0;
        var git = Service(endpoint: new Endpoint((_, ct) =>
        {
            if (++calls == 2) cancel.Cancel();
            ct.ThrowIfCancellationRequested();
            return Task.FromResult(Page([], more: true));
        }));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => git.SearchProjectsAsync(Owner, "work", null, cancel.Token));
        Assert.Equal(2, calls);
    }
}
