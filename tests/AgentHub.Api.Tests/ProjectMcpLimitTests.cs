using System.Reflection;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Library;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Library;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Which of a project's MCP servers a session gets when another session started it, when the project is being
/// deleted, and when the library entry changes (docs/project-mcp-servers.md).</summary>
[Collection("ScheduleClusterRig on Postgres")] // They lock the same session id, for the whole database.
public class ProjectMcpLimitTests
{
    private static string Url(string host) => $$"""{"type":"http","url":"https://{{host}}.example.com/mcp"}""";

    private static void Select(ScheduleClusterRig rig, string project, params McpServerRecord[] servers) =>
        rig.SetProject(rig.Project(project) with { McpServers = servers.Select(s => new ProjectMcpServer(s.Id, s.Name)).ToList() });

    private static string[] Names(ScheduleClusterRig rig) =>
        JsonNode.Parse(rig.McpConfig!)!["mcpServers"]!.AsObject().Select(s => s.Key).Order().ToArray();

    private static SessionRecord Parent(string? project, params McpServerRecord[] own) => new()
    {
        Id = "parent", Owner = "owner", CallbackToken = "p", ProjectId = project,
        McpServerIdsJson = own.Length == 0 ? null : JsonSerializer.Serialize(own.Select(s => s.Id))
    };

    private static CreateSessionRequest Child(string? project, params McpServerRecord[] own) =>
        new() { Title = "child", ProjectId = project, McpServerIds = own.Select(s => s.Id).ToList() };

    // ------------------------------------------------------------------ Child sessions

    [Fact]
    public async Task AChildInAnotherProject_GetsOnlyWhatItsParentHas()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var (common, own, foreign) = (rig.McpServers.Add("owner", "common"), rig.McpServers.Add("owner", "own"), rig.McpServers.Add("owner", "foreign"));
        Select(rig, "source", common);
        Select(rig, "target", common, own, foreign);

        var child = await rig.Service.LimitChildMcpAsync(Parent("source", own), Child("target"));

        Assert.Equal(new[] { common.Id, own.Id }.Order(), child.McpCeiling!.Order());
        (rig.Record.ProjectId, rig.Record.McpCeilingJson) = ("target", JsonSerializer.Serialize(child.McpCeiling));
        await rig.Service.SyncRoutineMcpAsync("owner", ["sid"]);
        Assert.Equal(["common", "own"], Names(rig));
        Assert.Equal([new ProjectMcpProblem("foreign", "limited")], (await rig.Service.GetSessionAsync("owner", "sid"))!.ProjectMcpProblems);

        // One added to the project later does not come in either.
        Select(rig, "target", common, own, foreign, rig.McpServers.Add("owner", "later"));
        await rig.Service.SyncRoutineMcpAsync("owner", ["sid"]);
        Assert.Equal(["common", "own"], Names(rig));
    }

    [Fact]
    public async Task AChildInTheSameProject_FollowsItLikeItsParent()
    {
        await using var rig = await ScheduleClusterRig.Start();
        Select(rig, "source", rig.McpServers.Add("owner", "docs"));
        Assert.Null((await rig.Service.LimitChildMcpAsync(Parent("source"), Child("source"))).McpCeiling);
        Assert.Null((await rig.Service.LimitChildMcpAsync(Parent(null), Child(null))).McpCeiling);
    }

    [Fact]
    public async Task AParentOutsideAnyProject_HandsOnNoneOfAProject()
    {
        await using var rig = await ScheduleClusterRig.Start();
        Select(rig, "target", rig.McpServers.Add("owner", "docs"));
        Assert.Empty((await rig.Service.LimitChildMcpAsync(Parent(null), Child("target"))).McpCeiling!);
    }

    [Fact]
    public async Task TheLimit_PassesToGrandchildren_AndToAnUnreadableOneCountsAsNothing()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var (allowed, foreign) = (rig.McpServers.Add("owner", "allowed"), rig.McpServers.Add("owner", "foreign"));
        Select(rig, "source", allowed, foreign);
        var child = Parent("source");
        child.McpCeilingJson = JsonSerializer.Serialize(new[] { allowed.Id });

        Assert.Equal([allowed.Id], (await rig.Service.LimitChildMcpAsync(child, Child("source"))).McpCeiling);
        child.McpCeilingJson = "broken";
        Assert.Empty((await rig.Service.LimitChildMcpAsync(child, Child("source"))).McpCeiling!);
    }

    [Fact]
    public async Task AServerBlockedForTheParent_DoesNotComeBackThroughAChild()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var (blockedOwn, fine) = (rig.McpServers.Add("owner", "own-blocked"), rig.McpServers.Add("owner", "fine"));
        Select(rig, "source", rig.McpServers.Add("owner", "blocked"), fine);
        var service = rig.CreateService(policies: new Policy(["blocked", "own-blocked", "inline"]));

        var child = await service.LimitChildMcpAsync(Parent("source", blockedOwn), Child("source", blockedOwn, fine) with
            { McpConfigJson = """{"mcpServers":{"inline":{"command":"a"},"kept":{"command":"b"}}}""" });

        Assert.Equal([fine.Id], child.McpCeiling);
        Assert.Empty(child.McpServerIds!); // "fine" comes through the project.
        Assert.Equal("""{"mcpServers":{"kept":{"command":"b"}}}""", child.McpConfigJson);
    }

    [Fact]
    public async Task AnAgentNamesOnlyServersItsOwnSessionHas()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var (own, project, foreign) = (rig.McpServers.Add("owner", "own"), rig.McpServers.Add("owner", "project"), rig.McpServers.Add("owner", "foreign"));
        var blocked = rig.McpServers.Add("owner", "blocked");
        Select(rig, "source", project, blocked);
        Select(rig, "target", foreign);
        var service = rig.CreateService(policies: new Policy(["blocked"]));

        // The project's comes through the child's project, so that it ends when the project drops it.
        Assert.Equal([own.Id], (await service.LimitChildMcpAsync(Parent("source", own), Child("source", own, project))).McpServerIds);
        foreach (var elsewhere in new[] { "target", null })
            await Assert.ThrowsAsync<CredentialScopeException>(() => service.LimitChildMcpAsync(Parent("source", own), Child(elsewhere, own, project)));
        Select(rig, "target", foreign, project);
        var other = await service.LimitChildMcpAsync(Parent("source", own), Child("target", own, project));
        Assert.Equal([own.Id], other.McpServerIds);
        Assert.Contains(project.Id, other.McpCeiling!);
        foreach (var refused in new[] { foreign, blocked, new McpServerRecord { Id = "unknown", Owner = "owner", Name = "unknown" } })
            Assert.Equal("mcp_server_not_allowed", (await Assert.ThrowsAsync<CredentialScopeException>(() =>
                service.LimitChildMcpAsync(Parent("source", own), Child("target", own, refused)))).Code);
    }

    [Fact]
    public async Task OnlyTheOwnersMove_EndsTheLimit()
    {
        await using var rig = await ScheduleClusterRig.Start();
        (rig.Record.Mode, rig.Record.Status, rig.Record.McpCeilingJson) = (SessionMode.Interactive, "Succeeded", "[]");

        await rig.Service.UpdateSessionAsync("owner", "sid", new() { Title = "Renamed", ProjectId = "source", OwnerMoves = true });
        Assert.Equal("[]", rig.Record.McpCeilingJson); // The project it is in already: the edit dialog sends it back.
        await rig.Service.UpdateSessionAsync("owner", "sid", new() { ProjectId = "target" });
        Assert.Equal(("target", "[]"), (rig.Record.ProjectId, rig.Record.McpCeilingJson));
        await rig.Service.UpdateSessionAsync("owner", "sid", new() { ProjectId = "source", OwnerMoves = true });
        Assert.Null(rig.Record.McpCeilingJson);
    }

    [Fact]
    public async Task ARoutineTheOwnerMoves_LosesTheLimit()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        Select(rig, "target", rig.McpServers.Add("owner", "docs"));
        rig.Record.McpCeilingJson = "[]";
        await rig.Service.MoveScheduledSessionAsync("owner", "sid", "target", false);
        Assert.Null(rig.Record.McpCeilingJson);
        Assert.Equal(["docs"], Names(rig));
    }

    [Fact]
    public void ACopy_KeepsTheLimit_UntilItGoesIntoAnotherProject()
    {
        var source = Parent("source");
        source.McpCeilingJson = """["a"]""";
        Assert.Equal(["a"], SessionDuplication.CopyableRequest(source, new("Copy", "source", IncludeMcp: true)).McpCeiling);
        Assert.Null(SessionDuplication.CopyableRequest(source, new("Copy", "target", IncludeMcp: true)).McpCeiling);
    }

    [Fact]
    public void TheLimitAndTheOwnersMove_CannotComeFromARequest()
    {
        var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        Assert.Null(JsonSerializer.Deserialize<CreateSessionRequest>("""{"title":"a","mcpCeiling":["x"]}""", web)!.McpCeiling);
        Assert.False(JsonSerializer.Deserialize<UpdateSessionRequest>("""{"ownerMoves":true}""", web)!.OwnerMoves);
    }

    [PostgreSqlFact]
    public async Task TheLimitIsStored_AndAnEditKeepsIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var record = new SessionRecord { Id = "s", Owner = "owner", CallbackToken = "t", McpCeilingJson = """["a"]""" };
        await db.Sessions.UpsertAsync(record);
        record = (await db.Sessions.GetAsync("owner", "s"))!;
        record.Title = "Renamed";
        await db.Sessions.UpsertAsync(record);
        Assert.Equal("""["a"]""", (await db.Sessions.GetAsync("owner", "s"))!.McpCeilingJson);
    }

    // ------------------------------------------------------------------ Deleting a project

    [PostgreSqlFact]
    public async Task KeepIsOwnerOnlyAndReportsAPendingRoutine()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var project = await db.Projects.CreateAsync("owner", new("P", null));
        await db.Sessions.UpsertAsync(new() { Id = "sid", Owner = "owner", CallbackToken = "t",
            Mode = SessionMode.Scheduled, Status = "Scheduled", ProjectId = project.Id });
        var service = rig.CreateService(db, projectStore: db.Projects);
        var attempt = await db.Projects.BeginDeleteAsync("owner", project.Id);
        Assert.NotNull(attempt);
        var before = await db.Projects.GetAsync("owner", project.Id);
        Assert.True(before!.Deleting);
        var other = Signed(new ProjectsController(db.Projects, service), "other");
        Assert.IsType<NotFoundResult>((await other.Keep(project.Id, default)).Result);
        Assert.Equal(JsonSerializer.Serialize(before), JsonSerializer.Serialize(await db.Projects.GetAsync("owner", project.Id)));
        Assert.Equal(project.Id, (await db.Sessions.GetAsync("owner", "sid"))!.ProjectId);

        // Keeping changes the project first. The routine can still be busy at that point.
        var owner = Signed(new ProjectsController(db.Projects, service), "owner");
        await using var held = await new PostgresSessionExpiryLock(db.Configuration).TryAcquireAsync("sid");
        Assert.NotNull(held);
        Assert.Equal(503, Assert.IsType<ObjectResult>((await owner.Keep(project.Id, default)).Result).StatusCode);
        Assert.False((await db.Projects.GetAsync("owner", project.Id))!.Deleting);
    }

    [PostgreSqlFact]
    public async Task NothingEntersAProjectThatIsBeingDeleted_UntilItIsKept()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var project = await db.Projects.CreateAsync("owner", new("P", null));
        var inside = new SessionRecord { Id = "inside", Owner = "owner", CallbackToken = "1", ProjectId = project.Id };
        var outside = new SessionRecord { Id = "outside", Owner = "owner", CallbackToken = "2" };
        await db.Sessions.UpsertAsync(inside);
        await db.Sessions.UpsertAsync(outside);
        var attempt = await db.Projects.BeginDeleteAsync("owner", project.Id);

        Assert.True((await db.Projects.GetAsync("owner", project.Id))!.Deleting);
        outside.ProjectId = project.Id;
        await Assert.ThrowsAsync<ProjectDeletingException>(() => db.Sessions.UpsertAsync(outside));
        await Assert.ThrowsAsync<ProjectDeletingException>(() => db.Sessions.UpsertAsync(
            new() { Id = "new", Owner = "owner", CallbackToken = "3", ProjectId = project.Id }));
        Assert.Null((await db.Sessions.GetAsync("owner", "outside"))!.ProjectId);
        Assert.Null(await db.Sessions.GetAsync("owner", "new"));
        inside.Title = "Still editable";
        await db.Sessions.UpsertAsync(inside);
        await Assert.ThrowsAsync<ProjectDeletingException>(() => db.Projects.UpdateAsync("owner", project.Id, new(null, null, null) { McpServers = [] }));

        Assert.True(await db.Projects.KeepAsync("owner", project.Id));
        await db.Sessions.UpsertAsync(outside);
        // The attempt that was undone cannot finish any more, and neither can one a later one took over from.
        Assert.False(await db.Projects.DeleteAsync("owner", project.Id, attempt!));
        var (first, second) = (await db.Projects.BeginDeleteAsync("owner", project.Id), await db.Projects.BeginDeleteAsync("owner", project.Id));
        Assert.False(await db.Projects.DeleteAsync("owner", project.Id, first!));
        Assert.True(await db.Projects.DeleteAsync("owner", project.Id, second!));
        Assert.Null((await db.Sessions.GetAsync("owner", "inside"))!.ProjectId);
        // A record read before the deletion does not put the session back into a project that is gone.
        await Assert.ThrowsAsync<ProjectDeletingException>(() => db.Sessions.UpsertAsync(inside));
    }

    [PostgreSqlFact]
    public async Task AMoveAtTheSameTimeAsTheDeletion_IsRefusedOrFoundByIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var (refused, found) = (0, 0);
        for (var i = 0; i < 60; i++)
        {
            var project = await db.Projects.CreateAsync("owner", new($"P{i}", null));
            var session = new SessionRecord { Id = $"s{i}", Owner = "owner", CallbackToken = $"t{i}", ProjectId = null };
            await db.Sessions.UpsertAsync(session);
            session.ProjectId = project.Id;
            using var start = new Barrier(2);
            var move = Task.Run(async () =>
            {
                start.SignalAndWait();
                if (i % 3 == 1) await Task.Delay(1);
                try { await db.Sessions.UpsertAsync(session); return true; }
                catch (ProjectDeletingException) { return false; }
            });
            var delete = Task.Run(async () =>
            {
                start.SignalAndWait();
                if (i % 3 == 2) await Task.Delay(1);
                await db.Projects.BeginDeleteAsync("owner", project.Id);
                // What the routines to rewrite are taken from.
                return (await db.Sessions.ListAsync("owner")).Any(s => s.ProjectId == project.Id);
            });
            var (moved, listed) = (await move, await delete);
            Assert.Equal(moved, listed);
            if (moved) found++; else refused++;
        }
        Assert.True(refused > 0 && found > 0, $"Both orders have to occur: {refused} refused, {found} found.");
    }

    [PostgreSqlFact]
    public async Task ADeletionWaits_ForAMoveThatFoundTheProjectOpen()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var project = await db.Projects.CreateAsync("owner", new("P", null));
        var session = new SessionRecord { Id = "s", Owner = "owner", CallbackToken = "t" };
        await db.Sessions.UpsertAsync(session);
        session.ProjectId = project.Id;
        await using var source = Npgsql.NpgsqlDataSource.Create(db.Configuration["ConnectionStrings:Postgres"]!);
        await using var connection = await source.OpenConnectionAsync();
        await using var held = await connection.BeginTransactionAsync();
        await using (var hold = new Npgsql.NpgsqlCommand("SELECT 1 FROM sessions WHERE id = 's' FOR UPDATE", connection, held)) await hold.ExecuteScalarAsync();

        // The move has read the project and now waits for the session's row.
        var move = db.Sessions.UpsertAsync(session);
        await Task.Delay(500);
        Assert.False(move.IsCompleted);
        var delete = db.Projects.BeginDeleteAsync("owner", project.Id);
        await Task.Delay(500);
        // Without the wait the deletion would list its routines before the session is in the project.
        Assert.False(delete.IsCompleted);
        await held.CommitAsync();
        await move;
        await delete;
        Assert.Equal(project.Id, (await db.Sessions.GetAsync("owner", "s"))!.ProjectId);
    }

    [PostgreSqlFact]
    public async Task AProjectDeletedWhileASessionIsPaused_DoesNotLeaveItRunningWithoutAPod()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start();
        var project = await db.Projects.CreateAsync("owner", new("P", null));
        await db.Sessions.UpsertAsync(new() { Id = "sid", Owner = "owner", CallbackToken = "t", Status = "Running",
            Mode = SessionMode.Interactive, ProjectId = project.Id });
        rig.BeforePodDelete = async () =>
            Assert.True(await db.Projects.DeleteAsync("owner", project.Id, (await db.Projects.BeginDeleteAsync("owner", project.Id))!));

        await rig.CreateService(db, projectStore: db.Projects).PauseSessionAsync("owner", "sid");

        Assert.Contains("pod/session-sid", rig.Deleted);
        var stored = (await db.Sessions.GetAsync("owner", "sid"))!;
        Assert.Equal((SessionStatus.Paused, null), (stored.Status, stored.ProjectId));
    }

    [PostgreSqlTheory]
    [InlineData("changed"), InlineData("handed over"), InlineData("deleted")]
    public async Task WhatOthersStoreWhileASessionIsPaused_Stays(string meanwhile)
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start();
        var project = await db.Projects.CreateAsync("owner", new("P", null));
        await db.Sessions.UpsertAsync(new() { Id = "sid", Owner = "owner", CallbackToken = "t", Status = "Running", Title = "Before",
            Mode = SessionMode.Interactive, ProjectId = project.Id });
        rig.BeforePodDelete = async () =>
        {
            // The project goes too: the whole record was written a second time after that refusal.
            Assert.True(await db.Projects.DeleteAsync("owner", project.Id, (await db.Projects.BeginDeleteAsync("owner", project.Id))!));
            await db.ExecuteAsync(meanwhile switch
            {
                "changed" => "UPDATE sessions SET title = 'After' WHERE id = 'sid'",
                "handed over" => "UPDATE sessions SET owner = 'next', title = 'After' WHERE id = 'sid'",
                _ => "DELETE FROM sessions WHERE id = 'sid'"
            });
        };
        var pause = () => rig.CreateService(db, projectStore: db.Projects).PauseSessionAsync("owner", "sid");

        if (meanwhile == "changed") await pause();
        else if (meanwhile == "handed over") await Assert.ThrowsAsync<SessionOwnerChangedException>(pause);
        else await Assert.ThrowsAsync<KeyNotFoundException>(pause);

        var stored = await db.Sessions.GetByIdAsync("sid");
        if (meanwhile == "deleted") Assert.Null(stored);
        else Assert.Equal(meanwhile == "changed" ? ("owner", "After", SessionStatus.Paused) : ("next", "After", "Running"),
            (stored!.Owner, stored.Title, stored.Status));
    }

    [PostgreSqlFact]
    public async Task AQuestionAskedWhileGitAccountsAreSaved_StaysPending()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var project = await db.Projects.CreateAsync("owner", new("P", null));
        await db.Sessions.UpsertAsync(new() { Id = "sid", Owner = "owner", CallbackToken = "t", ProjectId = project.Id });
        var read = (await db.Sessions.GetAsync("owner", "sid"))!;
        await db.Sessions.SetQuestionPendingAsync("sid", true);
        Assert.True(await db.Projects.DeleteAsync("owner", project.Id, (await db.Projects.BeginDeleteAsync("owner", project.Id))!));

        read.GitPatIdsJson = "[]";
        Assert.True(await db.Sessions.UpdateFieldsAsync(read, [nameof(SessionRecord.GitPatIdsJson)]));

        var stored = (await db.Sessions.GetAsync("owner", "sid"))!;
        Assert.Equal((true, "[]", null), (stored.QuestionPending, stored.GitPatIdsJson, read.ProjectId));
    }

    [Fact]
    public async Task ADeletionThatFailed_TakesTheServersAway_AndCanBeUndoneOrRepeated()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var projects = new InMemoryProjectStore();
        var project = projects.Add("owner");
        rig.Record.ProjectId = project.Id;
        var server = rig.McpServers.Add("owner", "docs");
        var service = rig.CreateService(projectStore: projects);
        var controller = Signed(new ProjectsController(projects, service), "owner");
        await controller.Update(project.Id, new(null, null, null, McpServerIds: [server.Id]), default);

        rig.RefuseMcpWrites = true;
        Assert.Equal(503, Assert.IsType<ObjectResult>(await controller.Delete(project.Id, default)).StatusCode);
        rig.RefuseMcpWrites = false;
        Assert.True((await controller.List(default)).Single().Deleting);
        Assert.IsType<ConflictObjectResult>((await controller.Update(project.Id, new(null, null, null, McpServerIds: []), default)).Result);
        await Assert.ThrowsAsync<ProjectDeletingException>(() => service.CreateSessionAsync("owner", new() { Title = "t", ProjectId = project.Id }));
        await service.SyncRoutineMcpAsync("owner", ["sid"]);
        Assert.Empty(Names(rig));

        Assert.False(Assert.IsType<ProjectInfo>(Assert.IsType<OkObjectResult>((await controller.Keep(project.Id, default)).Result).Value).Deleting);
        Assert.Equal(["docs"], Names(rig));
        Assert.IsType<NoContentResult>(await controller.Delete(project.Id, default));
        Assert.Empty(Names(rig));
        Assert.IsType<NotFoundResult>((await controller.Keep(project.Id, default)).Result);
    }

    // ------------------------------------------------------------------ Two windows

    [PostgreSqlFact]
    public async Task ASelectionMadeFromAnOlderOne_IsRefused_AndTheOtherPartIsNotTouched()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var opened = await db.Projects.CreateAsync("owner", new("P", null, ["a", "b"]) { McpServers = [new("m", "docs")] });
        // Window B withdraws "a"; window A, opened before, then changes the servers.
        var withdrawn = (await db.Projects.UpdateAsync("owner", opened.Id, new(null, null, null, ["b"], SecretsVersion: opened.SecretsVersion)))!;
        var servers = (await db.Projects.UpdateAsync("owner", opened.Id, new(null, null, null, McpVersion: opened.McpVersion) { McpServers = [] }))!;
        Assert.Equal(["b"], servers.SecretIds);

        await Assert.ThrowsAsync<ProjectChangedException>(() => db.Projects.UpdateAsync("owner", opened.Id,
            new(null, null, null, ["a", "b", "c"], SecretsVersion: opened.SecretsVersion)));
        await Assert.ThrowsAsync<ProjectChangedException>(() => db.Projects.UpdateAsync("owner", opened.Id,
            new(null, null, null, McpVersion: opened.McpVersion) { McpServers = [new("m", "docs")] }));
        Assert.Equal(["b", "c"], (await db.Projects.UpdateAsync("owner", opened.Id,
            new(null, null, null, ["b", "c"], SecretsVersion: withdrawn.SecretsVersion)))!.SecretIds);
    }

    // ------------------------------------------------------------------ Library entries

    [Fact]
    public async Task ADeletedUnsharedOrChangedEntry_ReachesTheRoutine_ItsOwnAndItsProjects()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var own = rig.McpServers.Add("owner", "own", configJson: Url("own"));
        var shared = rig.McpServers.Add("somebody-else", "shared", configJson: Url("shared"));
        var organisation = rig.McpServers.Add(McpServerRecord.OrgOwner, "organisation", configJson: Url("organisation"));
        rig.McpShares.Ids.Add(shared.Id);
        rig.McpShares.Ids.Add(organisation.Id);
        rig.Record.McpServerIdsJson = JsonSerializer.Serialize(new[] { own.Id, shared.Id });
        Select(rig, "source", organisation);
        var controller = Signed(new McpServersController(rig.McpServers, new LibraryAccessService(rig.McpServers, new InMemorySkillStore(),
            rig.McpShares, new FakeEnterpriseLicense(true)), RuntimeProofProxy.Make<ILibraryShareStore>(), rig.Service), "owner");
        await rig.Service.SyncMcpServerAsync(own.Id);
        Assert.Equal(["organisation", "own", "shared"], Names(rig));

        await controller.Update(own.Id, new("own", null, "raw", Url("moved"), null), default);
        Assert.Contains("https://moved.example.com/mcp", rig.McpConfig);

        Assert.IsType<NoContentResult>(await controller.Delete(own.Id, default));
        Assert.Equal(["organisation", "shared"], Names(rig));
        rig.McpShares.Ids.Clear();
        await rig.Service.SyncMcpServerAsync(shared.Id);
        Assert.Empty(Names(rig));

        ProjectMcpProblem[] expected = [new("", "deleted", true), new("", "unshared", true), new("organisation", "unshared")];
        Assert.Equal(expected, (await rig.Service.GetSessionAsync("owner", "sid"))!.ProjectMcpProblems);
        Assert.Equal(expected, (await rig.Service.ListSessionsAsync("owner")).Single().ProjectMcpProblems);
    }

    [Fact]
    public async Task AnUnreadableOwnServer_DoesNotKeepTheOthersInARoutine()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var (unreadable, gone) = (rig.McpServers.Add("owner", "unreadable"), rig.McpServers.Add("owner", "gone"));
        rig.Record.McpServerIdsJson = JsonSerializer.Serialize(new[] { unreadable.Id, gone.Id });
        await rig.Service.SyncMcpServerAsync(gone.Id);
        unreadable.NeedsReentry = true;
        await rig.McpServers.DeleteAsync("owner", gone.Id);
        await rig.Service.SyncMcpServerAsync(gone.Id);
        Assert.Empty(Names(rig));
    }

    [Fact]
    public async Task ARoutineThatCouldNotBeWritten_IsSaidAndTriedAgain()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var server = rig.McpServers.Add("owner", "docs");
        rig.Record.McpServerIdsJson = JsonSerializer.Serialize(new[] { server.Id });
        await rig.Service.SyncMcpServerAsync(server.Id);
        var controller = Signed(new McpServersController(rig.McpServers, RuntimeProofProxy.Make<ILibraryAccess>(),
            RuntimeProofProxy.Make<ILibraryShareStore>(), rig.Service), "owner");

        rig.RefuseMcpWrites = true;
        Assert.Equal(503, Assert.IsType<ObjectResult>(await controller.Delete(server.Id, default)).StatusCode);
        Assert.True(rig.Service.RoutineMcpPending);
        Assert.Equal(1, await rig.Service.RepairRoutineMcpAsync(default));
        Assert.True(rig.Service.RoutineMcpPending);
        rig.RefuseMcpWrites = false;
        Assert.Equal(0, await rig.Service.RepairRoutineMcpAsync(default));
        Assert.False(rig.Service.RoutineMcpPending);
        Assert.Empty(Names(rig));
    }

    [Fact]
    public async Task ARoutinesExpiredTokenForAnApiServer_IsRenewedByTheRegularCheck()
    {
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var server = rig.McpServers.Add("owner", "tickets", kind: "api", configJson: """{"specType":"openapi","specUrl":"https://api.example.com/openapi.json"}""");
        rig.Record.McpServerIdsJson = JsonSerializer.Serialize(new[] { server.Id });
        await rig.Service.SyncMcpServerAsync(server.Id);
        string Token() => JsonNode.Parse(rig.McpConfig!)!["mcpServers"]!["tickets"]!["headers"]![McpGatewayTokenService.HeaderName]!.GetValue<string>();
        bool Valid() => rig.McpTokens.TryValidate(Token(), server.Id, out _);
        rig.ReplaceInMcpConfig(Token(), rig.McpTokens.Issue("sid", server.Id, "owner", TimeSpan.FromHours(-1)));
        Assert.False(Valid());

        Assert.Equal(0, await rig.Service.RepairRoutineMcpAsync(default));
        Assert.True(Valid());
    }

    [PostgreSqlTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ARoutineThatMissedTheLastServersRemoval_IsStillFound(bool byTheRegularCheck)
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var shared = rig.McpServers.Add("somebody-else", "shared");
        rig.McpShares.Ids.Add(shared.Id);
        var project = await db.Projects.CreateAsync("owner", new("P", null));
        await db.Sessions.UpsertAsync(new() { Id = "sid", Owner = "owner", CallbackToken = "t", Mode = SessionMode.Scheduled,
            Status = "Scheduled", ProjectId = project.Id });
        var service = rig.CreateService(db, projectStore: db.Projects);
        var controller = Signed(new ProjectsController(db.Projects, service), "owner");
        await controller.Update(project.Id, new(null, null, null, McpServerIds: [shared.Id]), default);
        Assert.Equal(["shared"], Names(rig));
        Assert.Null(await db.Sessions.GetRoutineMcpMarkAsync("sid"));

        // Its only server leaves the project while something else holds the routine.
        await using (await new PostgresSessionExpiryLock(db.Configuration).TryAcquireAsync("sid"))
            Assert.Equal(503, Assert.IsType<ObjectResult>((await controller.Update(project.Id, new(null, null, null, McpServerIds: []), default)).Result).StatusCode);
        Assert.Empty((await db.Projects.GetAsync("owner", project.Id))!.McpServers!);
        Assert.Null((await db.Sessions.GetAsync("owner", "sid"))!.McpServerIdsJson);
        Assert.Equal(["shared"], Names(rig));

        // Then its owner unshares it and deletes it; the hub has been restarted since.
        rig.McpShares.Ids.Clear();
        await rig.McpServers.DeleteAsync("somebody-else", shared.Id);
        var restarted = rig.CreateService(db, projectStore: db.Projects);
        if (byTheRegularCheck) Assert.Equal(0, await restarted.RepairRoutineMcpAsync(default));
        else await restarted.SyncMcpServerAsync(shared.Id);
        Assert.Empty(Names(rig));
        Assert.Null(await db.Sessions.GetRoutineMcpMarkAsync("sid"));
        Assert.Empty(await db.Sessions.ListRoutinesWithMcpServersAsync());
    }

    [PostgreSqlFact]
    public async Task AMarkSetWhileTheConfigurationIsWritten_Stays_AndAMoveSetsOne()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var project = await db.Projects.CreateAsync("owner", new("P", null));
        var routine = new SessionRecord { Id = "r", Owner = "owner", CallbackToken = "t", Mode = SessionMode.Scheduled };
        await db.Sessions.UpsertAsync(routine);
        routine.ProjectId = project.Id;
        await db.Sessions.UpsertAsync(routine);
        var first = await db.Sessions.GetRoutineMcpMarkAsync("r");
        Assert.NotNull(first);
        await db.Projects.UpdateAsync("owner", project.Id, new(null, null, null) { McpServers = [] });
        await db.Sessions.ClearRoutineMcpMarkAsync("r", first);
        var second = await db.Sessions.GetRoutineMcpMarkAsync("r");
        Assert.NotNull(second);
        routine.Title = "Renamed";
        await db.Sessions.UpsertAsync(routine);
        Assert.Equal(second, await db.Sessions.GetRoutineMcpMarkAsync("r"));
        await db.Sessions.ClearRoutineMcpMarkAsync("r", second);
        Assert.Null(await db.Sessions.GetRoutineMcpMarkAsync("r"));
    }

    [PostgreSqlFact]
    public async Task EditingAnEntrySkipsAnUnrelatedPendingRoutineAndRepairStillUpdatesIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var selected = rig.McpServers.Add("owner", "tickets");
        var other = rig.McpServers.Add("owner", "notes");
        await db.Sessions.UpsertAsync(new() { Id = "sid", Owner = "owner", CallbackToken = "t", Mode = SessionMode.Scheduled,
            Status = "Scheduled", McpServerIdsJson = JsonSerializer.Serialize(new[] { selected.Id }) });
        await db.ExecuteAsync("UPDATE sessions SET mcp_pending='repair' WHERE id='sid'");
        var service = rig.CreateService(db, projectStore: db.Projects);
        var controller = Signed(new McpServersController(rig.McpServers, RuntimeProofProxy.Make<ILibraryAccess>(),
            RuntimeProofProxy.Make<ILibraryShareStore>(), service), "owner");

        await using (var held = await new PostgresSessionExpiryLock(db.Configuration).TryAcquireAsync("sid"))
        {
            Assert.NotNull(held);
            Assert.IsType<OkObjectResult>(await controller.Update(other.Id, new("notes", null, "raw", Url("changed"), null), default));
            Assert.Equal("repair", await db.Sessions.GetRoutineMcpMarkAsync("sid"));
            Assert.False(service.RoutineMcpPending);
        }
        Assert.Equal(0, await service.RepairRoutineMcpAsync(default));
        Assert.Null(await db.Sessions.GetRoutineMcpMarkAsync("sid"));
        Assert.Equal(["tickets"], Names(rig));
    }

    [PostgreSqlFact]
    public async Task OnlyTheSelectedRoutineCountsWhenASaveCannotReachIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var server = rig.McpServers.Add("owner", "tickets");
        var selected = Guid.NewGuid().ToString("N");
        var other = Guid.NewGuid().ToString("N");
        foreach (var id in new[] { selected, other })
            await db.Sessions.UpsertAsync(new() { Id = id, Owner = "owner", CallbackToken = id, Mode = SessionMode.Scheduled,
                McpServerIdsJson = id == selected ? JsonSerializer.Serialize(new[] { server.Id }) : null });
        await db.ExecuteAsync("UPDATE sessions SET mcp_pending='repair'");
        var locks = new PostgresSessionExpiryLock(db.Configuration);
        await using var a = await locks.TryAcquireAsync(selected);
        await using var b = await locks.TryAcquireAsync(other);
        Assert.NotNull(a);
        Assert.NotNull(b);
        var service = rig.CreateService(db, projectStore: db.Projects);
        var pending = await Assert.ThrowsAsync<RoutineMcpPendingException>(() => service.SyncMcpServerAsync(server.Id, includePending: false));
        Assert.Equal(1, pending.Sessions);
    }

    [PostgreSqlFact]
    public async Task TheRoutinesOfAnEntry_AreFoundForEveryOwner_ThroughThemselvesOrTheirProject()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var project = await db.Projects.CreateAsync("bob", new("P", null) { McpServers = [new("abc", "docs")] });
        async Task Add(string owner, string id, SessionMode mode, string? servers, string? projectId = null) => await db.Sessions.UpsertAsync(
            new() { Id = id, Owner = owner, CallbackToken = id, Mode = mode, McpServerIdsJson = servers, ProjectId = projectId });
        await Add("alice", "own", SessionMode.Scheduled, """["x","abc"]""");
        await Add("bob", "project", SessionMode.Scheduled, null, project.Id);
        await Add("bob", "interactive", SessionMode.Interactive, """["abc"]""", project.Id);
        await Add("bob", "other", SessionMode.Scheduled, """["abcd"]""");
        await Add("bob", "none", SessionMode.Scheduled, null);

        await db.ExecuteAsync("UPDATE sessions SET mcp_pending='repair' WHERE id='other'");
        Assert.Equal([("alice", "own"), ("bob", "project")], await db.Sessions.ListRoutinesUsingMcpServerAsync("abc", includePending: false));
        Assert.Equal(["other", "own", "project"], (await db.Sessions.ListRoutinesUsingMcpServerAsync("abc")).Select(r => r.Id));
        Assert.Equal(["other", "own", "project"], (await db.Sessions.ListRoutinesWithMcpServersAsync()).Select(r => r.Id));
    }

    // ------------------------------------------------------------------ Provider replacement

    [Fact]
    public async Task WhatWasReviewedBeforeAReplacement_ChangesWithTheProjectsServers()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var (docs, tickets) = (rig.McpServers.Add("owner", "docs"), rig.McpServers.Add("owner", "tickets"));
        Select(rig, "source", docs);
        var reviewed = typeof(KubernetesSessionService).GetMethod("ReviewedMcpAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;
        Task<string> Review() => (Task<string>)reviewed.Invoke(rig.Service, [Parent("source"), CancellationToken.None])!;

        var before = await Review();
        Assert.Equal(before, await Review());
        Select(rig, "source", docs, tickets);
        Assert.NotEqual(before, await Review());
        Select(rig, "source", docs);
        Assert.Equal(before, await Review());
        await rig.McpServers.DeleteAsync("owner", docs.Id);
        Assert.NotEqual(before, await Review());
    }

    private static T Signed<T>(T controller, string user) where T : ControllerBase
    {
        controller.ControllerContext = new() { HttpContext = new DefaultHttpContext {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", user)], "test")) } };
        return controller;
    }

    private sealed class Policy(IReadOnlyList<string> blocked) : ISessionMcpPolicyReader
    {
        public Task<SessionMcpPolicy?> GetMcpPolicyAsync(string sessionId, CancellationToken ct = default) =>
            Task.FromResult<SessionMcpPolicy?>(new(blocked, [], DateTime.UtcNow));
    }
}
