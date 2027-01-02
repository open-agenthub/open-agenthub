using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Sharing;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Xunit;
using HeaderUser = AgentHub.Api.Tests.SessionFileDeleteHttpPostgresTests.HeaderUser;

namespace AgentHub.Api.Tests;

public sealed class SessionAccessHttpTests
{
    // Kestrel enforces the request limits before the controller receives the body.
    private static async Task<WebApplication> StartAsync(PostgresSharingDatabase db, Permissions.PermissionStore? permissions = null)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddAuthentication(HeaderUser.Scheme)
            .AddScheme<AuthenticationSchemeOptions, HeaderUser>(HeaderUser.Scheme, null);
        builder.Services.AddControllers().AddApplicationPart(typeof(InternalController).Assembly).AddControllersAsServices();
        builder.Services.AddSingleton<ISessionSharingService>(
            new SessionSharingService(db.Shares, new FakeEnterpriseLicense(true), null));
        builder.Services.AddTransient(_ => new InternalController(db.Sessions, [], new SecretRequestFlowTests.Sessions(),
            null!, [], [], null!, null!));
        if (permissions is not null)
        {
            builder.Services.AddSingleton(permissions);
            builder.Services.AddSingleton<ISessionAccessService>(new SessionAccessService(db.Shares, new FakeEnterpriseLicense(true)));
        }
        var app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapControllers();
        await app.StartAsync();
        return app;
    }

    [PostgreSqlFact]
    public async Task ViewerApprovalReflectsOnlyTheCurrentStartAndOnlyWhileRunning()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await db.AddSessionAsync("owner", "s");
        await db.AddUserAsync("reader");
        await db.AddUserAsync("writer");
        await db.Shares.UpsertDirectAsync("owner", "s", "reader", ShareRole.Viewer);
        await db.Shares.UpsertDirectAsync("owner", "s", "writer", ShareRole.Collaborator);
        var link = await db.Shares.CreateLinkAsync("owner", "s", ShareRole.Viewer, null);
        var permissions = new Permissions.PermissionStore(db.Configuration);
        await permissions.InitializeAsync();
        await using var app = await StartAsync(db, permissions);
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        async Task Check(bool pending)
        {
            foreach (var user in new[] { "reader", "writer", "link" })
            {
                using var request = new HttpRequestMessage(HttpMethod.Get,
                    user == "link" ? $"/api/shared/{link.Token}/session" : "/api/sessions/shared");
                if (user != "link") request.Headers.Add(HeaderUser.Header, user);
                using var response = await client.SendAsync(request);
                response.EnsureSuccessStatusCode();
                var json = await response.Content.ReadAsStringAsync();
                Assert.DoesNotContain("private-", json);
                var result = JsonSerializer.Deserialize<JsonElement>(json);
                var row = user == "link" ? result : Assert.Single(result.EnumerateArray());
                Assert.Equal(pending && user != "writer", row.TryGetProperty("approvalPending", out var flag) && flag.GetBoolean());
            }
        }
        Task<bool> Ask(string id) => permissions.CreateAsync(new()
            { Id = "private-" + id, Owner = "owner", SessionId = "s", Tool = "private-tool", Summary = "private-input" });
        await db.ExecuteAsync("UPDATE sessions SET status='Running'");
        await Ask("unstamped");
        await db.Sessions.BeginModelLaunchAsync("s", "callback-s", "first");
        // The request still belongs to the original owner if the session moved or disappeared.
        foreach (var id in new[] { "s", "deleted" })
        {
            Assert.True(await permissions.CreateAsync(new()
                { Id = id, Owner = "previous", SessionId = id, Tool = "private-tool" }));
        }
        Assert.Equal(2L, await db.ScalarAsync<long>(
            "SELECT count(*) FROM permission_requests WHERE owner='previous' AND approval_start IS NULL"));
        // A replica from before the update can still insert a request.
        await db.ExecuteAsync("INSERT INTO permission_requests (id, session_id, owner, tool) VALUES ('old','s','owner','private-old')");
        await Check(false);
        await Ask("one");
        await Ask("two");
        await Check(true);
        await permissions.ResolveAsync("private-one", "allow");
        await Check(true);
        await permissions.ResolveAsync("private-two", "deny");
        await Check(false);
        await Ask("three");
        await db.ExecuteAsync("UPDATE sessions SET status='Succeeded'");
        await Check(false);
        await db.Sessions.BeginModelLaunchAsync("s", "callback-s", "second");
        await db.ExecuteAsync("UPDATE sessions SET status='Running'");
        Assert.False(await Ask("three"));
        await permissions.CreateAsync(new()
            { Id = "late", Owner = "owner", SessionId = "s", Tool = "example", Launch = "first" });
        await Check(false);
        await db.ExecuteAsync("UPDATE sessions SET mode='Scheduled',run_uid='run1',run_ended=false");
        await Ask("scheduled");
        await Check(false);
    }

    [PostgreSqlFact]
    public async Task StartFilesRecordOnlyTheCurrentLaunchOverHttp()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var files = Models.StartFiles.New([new("one.txt", "text/plain", 5)], DateTime.UtcNow);
        await db.Sessions.UpsertAsync(new Persistence.SessionRecord
        {
            Owner = "owner", Id = "s", CallbackToken = "callback-s",
            StartFiles = files with { Confirmed = true, Released = "current" }
        });
        await using var app = await StartAsync(db);
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        client.DefaultRequestHeaders.Add("X-Agent-Token", "callback-s");
        await db.Sessions.BeginModelLaunchAsync("s", "callback-s", "current");
        var started = false;
        foreach (var launch in new[] { "retired", "current", "retired" })
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "/internal/sessions/s/agent-state");
            request.Headers.Add("X-Agent-Launch", launch);
            request.Content = new StringContent("""{"state":"working","firstTurn":true}""", Encoding.UTF8, "application/json");
            using var answer = await client.SendAsync(request);
            Assert.Equal(HttpStatusCode.NoContent, answer.StatusCode);
            var row = (await db.Sessions.GetByIdAsync("s"))!;
            Assert.Equal(launch == "current" || started, row.StartFiles!.Started);
            started = row.StartFiles.Started;
        }
    }

    [PostgreSqlTheory]
    [InlineData("""{"current":1.5}""")]
    [InlineData("""{"peak":9223372036854775808}""")]
    [InlineData("""{"current":-1}""")]
    public async Task BadMemoryCountersDoNotLoseActivity(string memory)
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await db.AddSessionAsync("owner", "s");
        await using var app = await StartAsync(db);
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        client.DefaultRequestHeaders.Add("X-Agent-Token", "callback-s");
        var launch = Guid.NewGuid().ToString("N");
        client.DefaultRequestHeaders.Add("X-Agent-Launch", launch);
        await db.Sessions.BeginModelLaunchAsync("s", "callback-s", launch);
        using var content = new StringContent($$"""{"state":"working","memory":{{memory}}}""", Encoding.UTF8, "application/json");
        using var answer = await client.PostAsync("/internal/sessions/s/agent-state", content);
        Assert.Equal(HttpStatusCode.NoContent, answer.StatusCode);
        var row = (await db.Sessions.GetByIdAsync("s"))!;
        Assert.NotNull(row.AgentWorkingAt);
        Assert.Null(row.MemorySample);
    }

    [PostgreSqlTheory]
    [InlineData("terminal-approval", """{"waitId":"b35081de-06fc-4175-a086-55560a3c2012","open":true}""")]
    [InlineData("agent-state", """{"state":"working"}""")]
    public async Task CallbackAcceptsExactlyOneKiB(string route, string body)
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await db.AddSessionAsync("owner", "s");
        await using var app = await StartAsync(db);
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        client.DefaultRequestHeaders.Add("X-Agent-Token", "callback-s");
        // JSON whitespace changes only the byte count, keeping the report valid.
        foreach (var size in new[] { 1024, 1025 })
        {
            using var content = new StringContent(body.PadRight(size), Encoding.UTF8, "application/json");
            using var answer = await client.PostAsync($"/internal/sessions/s/{route}", content);
            Assert.Equal(size == 1024 ? HttpStatusCode.NoContent : HttpStatusCode.RequestEntityTooLarge, answer.StatusCode);
        }
    }

    [PostgreSqlFact]
    public async Task SharedListShowsTheTerminalWaitButOnlyTheCollaboratorCountsIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await db.AddSessionAsync("owner", "s");
        await db.AddUserAsync("reader");
        await db.AddUserAsync("writer");
        await db.Shares.UpsertDirectAsync("owner", "s", "reader", ShareRole.Viewer);
        await db.Shares.UpsertDirectAsync("owner", "s", "writer", ShareRole.Collaborator);
        await using var app = await StartAsync(db);
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        await db.Sessions.SetTerminalApprovalAsync("s", "owner", Guid.NewGuid(), true);
        foreach (var (user, role, count) in new[] { ("reader", "Viewer", 0), ("writer", "Collaborator", 1) })
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, "/api/sessions/shared");
            request.Headers.Add(HeaderUser.Header, user);
            using var response = await client.SendAsync(request);
            response.EnsureSuccessStatusCode();
            var json = await response.Content.ReadAsStringAsync();
            var row = Assert.Single(JsonSerializer.Deserialize<JsonElement[]>(json)!);
            Assert.Equal("s", row.GetProperty("id").GetString());
            Assert.Equal(role, row.GetProperty("accessRole").GetString());
            Assert.True(row.GetProperty("questionOpen").GetBoolean());
            Assert.Equal("Approval waiting in the terminal", row.GetProperty("questionTitle").GetString());
            Assert.Equal(count, await InboxCountAsync(json));
        }
    }

    // Use the web app's own counter. Repeating the role rule here would only test the fixture.
    private static async Task<int> InboxCountAsync(string json)
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root != null && !File.Exists(Path.Join(root.FullName, "frontend/src/lib/inbox.js")))
            root = root.Parent;
        Assert.NotNull(root);
        var start = new ProcessStartInfo("node")
        {
            WorkingDirectory = root.FullName,
            RedirectStandardInput = true, RedirectStandardOutput = true, UseShellExecute = false,
            ArgumentList = { "--input-type=module", "-e", """
                import { readFileSync } from 'node:fs'
                import { answerCount } from './frontend/src/lib/inbox.js'
                console.log(answerCount({ sessions: JSON.parse(readFileSync(0, 'utf8')) }))
                """ }
        };
        using var process = Process.Start(start)!;
        await process.StandardInput.WriteAsync(json);
        process.StandardInput.Close();
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal(0, process.ExitCode);
        return JsonSerializer.Deserialize<int>(await process.StandardOutput.ReadToEndAsync());
    }
}
