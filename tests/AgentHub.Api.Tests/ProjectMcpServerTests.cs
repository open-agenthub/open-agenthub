using System.Security.Claims;
using System.Text.Json.Nodes;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Library;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>The MCP servers a project gives to its sessions (docs/project-mcp-servers.md), seen through the
/// configuration a routine's runs mount: it is built the way every session start builds its own.</summary>
[Collection("ScheduleClusterRig on Postgres")] // They lock the same session id, for the whole database.
public class ProjectMcpServerTests
{
    private static string Url(string host) => $$"""{"type":"http","url":"https://{{host}}.example.com/mcp"}""";

    private static void Select(ScheduleClusterRig rig, string project, params McpServerRecord[] servers) =>
        rig.SetProject(rig.Project(project) with { McpServers = servers.Select(s => new ProjectMcpServer(s.Id, s.Name)).ToList() });

    private static JsonObject Servers(ScheduleClusterRig rig) => JsonNode.Parse(rig.McpConfig!)!["mcpServers"]!.AsObject();
    private static string[] Names(ScheduleClusterRig rig) => Servers(rig).Select(s => s.Key).Order().ToArray();
    private static string UrlOf(ScheduleClusterRig rig, string name) => Servers(rig)[name]!["url"]!.GetValue<string>();

    [Fact]
    public async Task TheProjectsServers_JoinTheSessionsOwn_AndTheOwnWinOnTheSameName()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var own = rig.McpServers.Add(McpServerRecord.OrgOwner, "docs", configJson: Url("own"));
        rig.McpShares.Ids.Add(own.Id);
        rig.Record.McpServerIdsJson = $"""["{own.Id}"]""";
        rig.Record.McpConfigJson = """{"mcpServers":{"inline":{"type":"http","url":"https://inline-own.example.com/mcp"}}}""";
        await rig.EphemeralMcps.RegisterAsync(new("sid", "api", "owner",
            """{"specUrl":"https://api.example.com/openapi.json"}""", null));
        Select(rig, "source", rig.McpServers.Add("owner", "docs", configJson: Url("project")),
            rig.McpServers.Add("owner", "inline", configJson: Url("project")),
            rig.McpServers.Add("owner", "api", configJson: Url("project")),
            rig.McpServers.Add("owner", "tickets", configJson: Url("project")));

        await rig.Service.SyncRoutineMcpAsync("owner", ["sid"]);

        Assert.Equal("https://own.example.com/mcp", UrlOf(rig, "docs"));
        Assert.Equal("https://inline-own.example.com/mcp", UrlOf(rig, "inline"));
        Assert.EndsWith("/mcp/session/sid/api", UrlOf(rig, "api"));
        Assert.Equal("https://project.example.com/mcp", UrlOf(rig, "tickets"));
        // The session's own selection stays its own: otherwise leaving the project would not take the servers away.
        Assert.Equal($"""["{own.Id}"]""", rig.Record.McpServerIdsJson);
        Assert.Empty((await rig.Service.GetSessionAsync("owner", "sid"))!.ProjectMcpProblems);
    }

    [Fact]
    public async Task ABlockedServer_StaysOutWhenItComesFromTheProject()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        Select(rig, "source", rig.McpServers.Add("owner", "blocked"), rig.McpServers.Add("owner", "allowed"));
        var service = rig.CreateService(policies: new Policy(["blocked"]));

        await service.SyncRoutineMcpAsync("owner", ["sid"]);

        Assert.Equal(["allowed"], Names(rig));
    }

    [Fact]
    public async Task AServerThatCannotBeUsed_IsLeftOutAndNamedToTheOwner()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var deleted = rig.McpServers.Add("owner", "deleted");
        var unshared = rig.McpServers.Add("somebody-else", "unshared", configJson: Url("foreign"));
        var unreadable = rig.McpServers.Add("owner", "unreadable");
        unreadable.NeedsReentry = true;
        var broken = rig.McpServers.Add("owner", "broken", configJson: "not json");
        Select(rig, "source", deleted, unshared, unreadable, broken, rig.McpServers.Add("owner", "good"));
        await rig.McpServers.DeleteAsync("owner", deleted.Id);

        await rig.Service.SyncRoutineMcpAsync("owner", ["sid"]);

        Assert.Equal(["good"], Names(rig));
        ProjectMcpProblem[] expected = [new("deleted", "deleted"), new("unshared", "unshared"), new("unreadable", "secret"), new("broken", "config")];
        Assert.Equal(expected, (await rig.Service.GetSessionAsync("owner", "sid"))!.ProjectMcpProblems);
        Assert.Equal(expected, (await rig.Service.ListSessionsAsync("owner")).Single().ProjectMcpProblems);
        var project = (await rig.Service.WithMcpProblemsAsync("owner", [rig.Project("source")])).Single();
        Assert.Equal(["deleted", "unshared", "secret", "config", null], project.McpServers!.Select(s => s.Problem));
    }

    [Fact]
    public async Task ARoutineMovedBetweenProjects_TakesTheServersOfTheOneItIsIn()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        Select(rig, "source", rig.McpServers.Add("owner", "first"));
        Select(rig, "target", rig.McpServers.Add("owner", "second"));

        await rig.Service.MoveScheduledSessionAsync("owner", "sid", "target", false);
        Assert.Equal(["second"], Names(rig));

        await rig.Service.MoveScheduledSessionAsync("owner", "sid", null, false);
        // Empty, not gone: a run whose secret is missing never starts.
        Assert.Empty(Names(rig));
    }

    [Fact]
    public async Task ARoutineWithoutAPlaceForServers_IsLeftAloneAndSaysSo()
    {
        await using var rig = await ScheduleClusterRig.Start();
        Select(rig, "source", rig.McpServers.Add("owner", "docs"));

        await rig.Service.SyncRoutineMcpAsync("owner", ["sid"]);

        Assert.Null(rig.McpConfig);
        Assert.Equal([new ProjectMcpProblem("docs", "schedule")], (await rig.Service.GetSessionAsync("owner", "sid"))!.ProjectMcpProblems);
    }

    [Fact]
    public async Task OnlyServersTheOwnerCanUse_CanBeSelected()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var foreign = rig.McpServers.Add("somebody-else", "private");
        await Assert.ThrowsAsync<ArgumentException>(() => rig.Service.SelectProjectMcpServersAsync("owner", [foreign.Id]));
        rig.McpShares.Ids.Add(foreign.Id);
        Assert.Equal([new ProjectMcpServer(foreign.Id, "private")], await rig.Service.SelectProjectMcpServersAsync("owner", [foreign.Id]));
    }

    [Fact]
    public async Task ASelectedServerThatIsGone_StaysMarked_AndDoesNotBlockOtherChanges()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var (gone, docs) = (rig.McpServers.Add("owner", "gone"), rig.McpServers.Add("owner", "docs"));
        await rig.McpServers.DeleteAsync("owner", gone.Id);
        ProjectMcpServer[] current = [new(gone.Id, "gone")];

        Assert.Equal([new(gone.Id, "gone"), new ProjectMcpServer(docs.Id, "docs")],
            await rig.Service.SelectProjectMcpServersAsync("owner", [gone.Id, docs.Id], current));
        await Assert.ThrowsAsync<ArgumentException>(() => rig.Service.SelectProjectMcpServersAsync("owner", [gone.Id]));
    }

    [Fact]
    public async Task ChangingAndDeletingTheProject_ReachesItsRoutines_AndAFailureIsSaidAndCanBeRetried()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var projects = new InMemoryProjectStore();
        var project = projects.Add("owner");
        rig.Record.ProjectId = project.Id;
        var service = rig.CreateService(projectStore: projects);
        var server = rig.McpServers.Add("owner", "docs");
        var controller = Controller(projects, service, "owner");

        var saved = Assert.IsType<OkObjectResult>((await controller.Update(project.Id, new(null, null, null, McpServerIds: [server.Id]), default)).Result);
        Assert.Equal([new ProjectMcpServer(server.Id, "docs")], Assert.IsType<ProjectInfo>(saved.Value).McpServers);
        Assert.Equal(["docs"], Names(rig));

        // Leaving the field out keeps the servers.
        await controller.Update(project.Id, new("Renamed", null, null), default);
        Assert.Single((await projects.GetAsync("owner", project.Id))!.McpServers!);

        rig.RefuseMcpWrites = true;
        Assert.Equal(503, Assert.IsType<ObjectResult>(await controller.Delete(project.Id, default)).StatusCode);
        // Still there, so deleting can be tried again.
        Assert.NotNull(await projects.GetAsync("owner", project.Id));
        Assert.Equal(["docs"], Names(rig));

        rig.RefuseMcpWrites = false;
        Assert.IsType<NoContentResult>(await controller.Delete(project.Id, default));
        Assert.Empty(Names(rig));
    }

    [Fact]
    public async Task SomebodyElse_NeitherSeesNorChangesTheServersOfAProject()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var projects = new InMemoryProjectStore();
        var project = projects.Add("owner");
        var server = rig.McpServers.Add("owner", "docs");
        await projects.UpdateAsync("owner", project.Id, new(null, null, null) { McpServers = [new(server.Id, "docs")] });
        var theirs = rig.McpServers.Add("collaborator", "theirs");
        var controller = Controller(projects, rig.CreateService(projectStore: projects), "collaborator");

        Assert.Empty(await controller.List(default));
        Assert.IsType<NotFoundResult>((await controller.Update(project.Id, new(null, null, null, McpServerIds: [theirs.Id]), default)).Result);
        Assert.IsType<NotFoundResult>(await controller.Delete(project.Id, default));
        Assert.Equal([new ProjectMcpServer(server.Id, "docs")], (await projects.GetAsync("owner", project.Id))!.McpServers);
        Assert.Null(rig.McpConfig);
    }

    [PostgreSqlFact]
    public async Task TheSelectionIsStored_NullKeepsIt_AndEmptyClearsIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var project = await db.Projects.CreateAsync("owner", new("P", null) { McpServers = [new("a", "docs")] });
        Assert.Equal([new ProjectMcpServer("a", "docs")], project.McpServers);
        Assert.Single((await db.Projects.UpdateAsync("owner", project.Id, new("Q", null, null)))!.McpServers!);
        Assert.Single((await db.Projects.ListAsync("owner")).Single().McpServers!);
        Assert.Empty((await db.Projects.UpdateAsync("owner", project.Id, new(null, null, null) { McpServers = [] }))!.McpServers ?? []);
        Assert.Empty((await db.Projects.GetAsync("owner", project.Id))!.McpServers ?? []);
    }

    [PostgreSqlFact]
    public async Task OfTwoReplicasWritingARoutine_TheNewerSelectionStays()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var one = rig.CreateService(lifecycle: new PostgresSessionExpiryLock(db.Configuration));
        var two = rig.CreateService(lifecycle: new PostgresSessionExpiryLock(db.Configuration));
        Select(rig, "source", rig.McpServers.Add("owner", "older"));
        var (arrived, release) = (new TaskCompletionSource(), new TaskCompletionSource());
        rig.HoldNext = ("mcp-sid", arrived, release);
        var first = one.SyncRoutineMcpAsync("owner", ["sid"]);
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));

        Select(rig, "source", rig.McpServers.Add("owner", "newer"));
        var second = two.SyncRoutineMcpAsync("owner", ["sid"]);
        await Task.Delay(500);
        Assert.False(second.IsCompleted);
        release.SetResult();
        await Task.WhenAll(first, second);

        Assert.Equal(["newer"], Names(rig));
    }

    private static ProjectsController Controller(IProjectStore store, ISessionService sessions, string user) => new(store, sessions)
    {
        ControllerContext = new() { HttpContext = new DefaultHttpContext {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", user)], "test")) } }
    };

    private sealed class Policy(IReadOnlyList<string> blocked) : ISessionMcpPolicyReader
    {
        public Task<SessionMcpPolicy?> GetMcpPolicyAsync(string sessionId, CancellationToken ct = default) =>
            Task.FromResult<SessionMcpPolicy?>(new(blocked, [], DateTime.UtcNow));
    }
}
