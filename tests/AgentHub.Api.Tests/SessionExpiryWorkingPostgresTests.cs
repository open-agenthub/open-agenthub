using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Notifications;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Auto-delete and an agent at work (#916): the real sweep, lock and stores.</summary>
[Collection("Session s on Postgres")] // They lock the same session id, for the whole database.
public sealed class SessionExpiryWorkingPostgresTests
{
    [PostgreSqlFact]
    public async Task MissingCountersDoNotRefreshThePreviousSample()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        var memory = new AgentMemory(42, 55, 30, 10, 0, 0);
        var controller = scene.Controller("token-s");
        var launch = Guid.NewGuid().ToString("N");
        await scene.Db.Sessions.BeginModelLaunchAsync("s", "token-s", launch);
        controller.Request.Headers["X-Agent-Launch"] = launch;
        var body = new InternalController.AgentStateBody("working", System.Text.Json.JsonSerializer.SerializeToElement(new
        {
            current = 42, peak = 55, anon = 30, file = 10, max = 0, oom = 0
        }));
        await controller.AgentState("s", body, default);
        var first = (await scene.Db.Sessions.GetByIdAsync("s"))!;
        Assert.Equal(memory, first.MemorySample);
        Assert.NotNull(first.MemorySampleAt);
        await scene.ReportAsync("s");
        var last = (await scene.Db.Sessions.GetByIdAsync("s"))!;
        Assert.Equal(first.MemorySampleAt, last.MemorySampleAt);
        var next = Guid.NewGuid().ToString("N");
        await scene.Db.Sessions.BeginModelLaunchAsync("s", "token-s", next);
        Assert.Null((await scene.Db.Sessions.GetByIdAsync("s"))!.MemorySample);
        await controller.AgentState("s", body, default);
        var late = (await scene.Db.Sessions.GetByIdAsync("s"))!;
        Assert.Null(late.MemorySampleAt);
        Assert.True(late.AgentWorkingAt > last.AgentWorkingAt);
        controller.Request.Headers["X-Agent-Launch"] = next;
        await controller.AgentState("s", body, default);
        Assert.Equal(memory, (await scene.Db.Sessions.GetByIdAsync("s"))!.MemorySample);
    }

    private const int Hour = 3600;

    [PostgreSqlFact]
    public async Task AWorkingSessionStays_AndGoesOnceItsReportsAreOldEnough()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("works", TimeSpan.FromHours(5));
        await scene.AddAsync("idle", TimeSpan.FromHours(5));
        await scene.ReportAsync("works");

        await scene.SweepAsync(DateTime.UtcNow);
        Assert.Equal(["idle"], scene.Deleted);
        // Its pod is gone, or two reports in a row were lost: neither shortens the time that was set.
        await scene.SweepAsync(DateTime.UtcNow.AddMinutes(59));
        Assert.Equal(["idle"], scene.Deleted);
        await scene.SweepAsync(DateTime.UtcNow.AddMinutes(61));
        Assert.Equal(["idle", "works"], scene.Deleted);
    }

    [PostgreSqlFact]
    public async Task AReportThatArrivesJustBeforeTheDelete_KeepsTheSession()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        scene.BeforeDelete = () => scene.ReportAsync("s");
        await scene.SweepAsync(DateTime.UtcNow);
        Assert.Empty(scene.Deleted);
    }

    [PostgreSqlFact]
    public async Task AReportAfterTheDelete_BringsNothingBack()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        await scene.SweepAsync(DateTime.UtcNow);
        await scene.ReportAsync("s");
        Assert.Null(await scene.Db.Sessions.GetByIdAsync("s"));
        Assert.IsType<UnauthorizedResult>(await scene.Controller("token-s").AgentState("s", new("working"), default));
    }

    [PostgreSqlFact]
    public async Task AfterStart_DeletesAWorkingSessionToo()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5), SessionExpiry.FromStart);
        await scene.ReportAsync("s");
        await scene.SweepAsync(DateTime.UtcNow);
        Assert.Equal(["s"], scene.Deleted);
    }

    [PostgreSqlTheory]
    [InlineData("waiting")]
    [InlineData("idle")]
    public async Task TheEndOfWorkAlsoStartsTheInactivityCountdown(string state)
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        Assert.IsType<NoContentResult>(await scene.Controller("token-s").AgentState("s", new(state), default));
        var stored = (await scene.Db.Sessions.GetByIdAsync("s"))!;
        var reported = Assert.NotNull(stored.AgentWorkingAt);
        Assert.Equal(reported.AddSeconds(Hour), SessionExpiry.ExpiresAt(stored));
    }

    [PostgreSqlFact]
    public async Task McpNoticesBelongToOneLaunch()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        var controller = scene.Controller("token-s");
        var launch = Guid.NewGuid().ToString("N");
        await scene.Db.Sessions.BeginModelLaunchAsync("s", "token-s", launch);
        controller.Request.Headers["X-Agent-Launch"] = launch;
        Assert.IsType<UnauthorizedResult>(await scene.Controller("wrong").ReportMcp("s", new([new("bad", "url")]), default));
        Assert.IsType<BadRequestResult>(await controller.ReportMcp("s", new([new("bad", "unknown")]), default));
        var name = new string('x', 63) + "😀";
        Assert.IsType<BadRequestResult>(await controller.ReportMcp("s", new([new(name + "x", "name")]), default));
        Assert.IsType<BadRequestResult>(await controller.ReportMcp("s", new([new("a\u202eb", "name")]), default));
        // A name of ours always comes with the reason for it, and no other notice has one.
        Assert.IsType<BadRequestResult>(await controller.ReportMcp("s", new([new("a.b", "renamed", "a_b_2")]), default));
        Assert.IsType<NoContentResult>(await controller.ReportMcp("s", new([new("inputs, servers", "beside"), new("issues", "input")]), default));
        Assert.IsType<BadRequestResult>(await controller.ReportMcp("s", new([new("a.b", "token", "a_b_2", "a_b")]), default));
        Assert.IsType<NoContentResult>(await controller.ReportMcp("s", new([new("a.b", "renamed", "a_b_2", "a_b")]), default));
        Assert.Equal(new("a.b", "renamed", "a_b_2", "a_b"), Assert.Single((await scene.Db.Sessions.GetByIdAsync("s"))!.RuntimeMcpProblems));
        await controller.ReportMcp("s", new([new(name, "name"), new("bad", "token")]), default);
        var stored = (await scene.Db.Sessions.GetByIdAsync("s"))!;
        Assert.Equal([name, "bad"], stored.RuntimeMcpProblems.Select(p => p.Name));
        Assert.Equal("token", stored.RuntimeMcpProblems[1].Reason);
        await scene.Db.Sessions.BeginModelLaunchAsync("s", "token-s", Guid.NewGuid().ToString("N"));
        await controller.ReportMcp("s", new([new("late", "token")]), default);
        Assert.Empty((await scene.Db.Sessions.GetByIdAsync("s"))!.RuntimeMcpProblems);
    }

    [PostgreSqlFact]
    public async Task TheAnswerAboutRepositorySettingsBelongsToOneLaunch()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        var controller = scene.Controller("token-s");
        async Task<RepositorySettingsReport?> Stored() => (await scene.Db.Sessions.GetByIdAsync("s"))!.RepositorySettingsReport;
        RepositorySettingsReport Left(params string[] files) => new(files, [], []);
        var launch = Guid.NewGuid().ToString("N");
        await scene.Db.Sessions.BeginModelLaunchAsync("s", "token-s", launch);
        controller.Request.Headers["X-Agent-Launch"] = launch;
        Assert.Null(await Stored());
        Assert.IsType<UnauthorizedResult>(await scene.Controller("wrong").ReportRepositorySettings("s", Left(), default));
        foreach (var bad in new[] { Left(""), Left(new string('x', 201)), Left("a\u202eb"), Left("a\nb"), Left([.. Enumerable.Repeat("x", 51)]), new(null!, [], []), new([], [], [], ["a\nb"]), new([], [], [], [null!]), new([], [], [], null, ["a\nb"]) })
            Assert.IsType<BadRequestResult>(await controller.ReportRepositorySettings("s", bad, default));
        // Nothing to leave out is an answer too.
        await controller.ReportRepositorySettings("s", Left(), default);
        Assert.Empty((await Stored())!.LeftOut);
        await controller.ReportRepositorySettings("s", new([".mcp.json"], [".codex/config.toml"], [".claude/x"]), default);
        var stored = (await Stored())!;
        Assert.Equal([".mcp.json", ".codex/config.toml", ".claude/x"], [.. stored.LeftOut, .. stored.Present, .. stored.Own]);
        Assert.Null(stored.NotAllowed); // An older runtime does not send it.
        await controller.ReportRepositorySettings("s", new([], [], [], ["Shell(git push)"], ["a → b"]), default);
        Assert.Equal(["Shell(git push)", "a → b"], [.. (await Stored())!.NotAllowed!, .. (await Stored())!.SetAside!]);
        await scene.Db.Sessions.BeginModelLaunchAsync("s", "token-s", Guid.NewGuid().ToString("N"));
        await controller.ReportRepositorySettings("s", Left("late"), default);
        Assert.Null(await Stored());
    }

    [PostgreSqlFact]
    public async Task AModelReportIsDisplayOnlyAndBelongsToOneLaunch()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        var before = (await scene.Db.Sessions.GetByIdAsync("s"))!;
        var controller = scene.Controller("token-s");
        Assert.IsType<UnauthorizedResult>(await scene.Controller("wrong").ReportModel("s", new("other"), default));
        foreach (var invalid in new[] { "", "bad value", "<tag>", "a\n", new string('x', 201) })
            Assert.IsType<BadRequestResult>(await controller.ReportModel("s", new(invalid), default));
        var launch = Guid.NewGuid().ToString("N");
        await scene.Db.Sessions.BeginModelLaunchAsync("s", before.CallbackToken, launch);
        controller.Request.Headers["X-Agent-Launch"] = launch;
        await controller.ReportModel("s", new("demo/model-v1"), default);
        var after = (await scene.Db.Sessions.GetByIdAsync("s"))!;
        Assert.Equal("demo/model-v1", after.ReportedModel);
        Assert.Equal((before.ModelName, before.LastActivityAt), (after.ModelName, after.LastActivityAt));
        await scene.Db.ExecuteAsync("UPDATE sessions SET status='Paused' WHERE id='s'");
        Assert.Null((await scene.Db.Sessions.GetByIdAsync("s"))!.ReportedModel);
        var next = Guid.NewGuid().ToString("N");
        await scene.Db.Sessions.BeginModelLaunchAsync("s", before.CallbackToken, next);
        var resumed = scene.Controller("token-s");
        resumed.Request.Headers["X-Agent-Launch"] = next;
        await resumed.ReportModel("s", new("demo/model-v2"), default);
        await controller.ReportModel("s", new("late"), default);
        Assert.Equal("demo/model-v2", (await scene.Db.Sessions.GetByIdAsync("s"))!.ReportedModel);
    }

    [PostgreSqlFact]
    public async Task AReport_ChangesNothingElse_AndNoEditOrOldPodCanUndoOrFakeIt()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        var before = (await scene.Db.Sessions.GetByIdAsync("s"))!;

        await scene.Db.Sessions.SetAgentWorkingAsync("s", "token-of-an-earlier-pod");
        Assert.Null((await scene.Db.Sessions.GetByIdAsync("s"))!.AgentWorkingAt);
        Assert.IsType<UnauthorizedResult>(await scene.Controller("wrong").AgentState("s", new("working"), default));
        Assert.IsType<BadRequestResult>(await scene.Controller("token-s").AgentState("s", new("dancing"), default));
        Assert.IsType<NoContentResult>(await scene.Controller("token-s").AgentState("s", new("working"), default));

        var after = (await scene.Db.Sessions.GetByIdAsync("s"))!;
        var workingAt = Assert.NotNull(after.AgentWorkingAt);
        Assert.Equal((before.UpdatedAt, before.LastActivityAt, before.LastAgentActivityAt), (after.UpdatedAt, after.LastActivityAt, after.LastAgentActivityAt));
        // The countdown people see is the one the sweep goes by.
        Assert.Equal(workingAt.AddSeconds(Hour), SessionExpiry.ExpiresAt(after));

        // An edit writes back a record it read before the report.
        before.Title = "renamed";
        await scene.Db.Sessions.UpsertAsync(before);
        Assert.Equal(after.AgentWorkingAt, (await scene.Db.Sessions.GetByIdAsync("s"))!.AgentWorkingAt);
    }

    [PostgreSqlTheory]
    [InlineData("turn"), InlineData("turn-end"), InlineData("message"), InlineData("decision"), InlineData("approval"), InlineData("secret refused")]
    [InlineData("secret provided")]
    public async Task WhatHappensToASession_CountsAsActivity(string what)
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        await scene.OpenRequestsAsync("s");
        await scene.SetIdleAsync("s", TimeSpan.FromHours(5));
        await (what switch
        {
            "turn" => scene.Db.Sessions.RecordTurnAsync("s"),
            "turn-end" => scene.Controller("token-s").Notify("s", new("Done.", "question", Idle: true), default),
            "message" => scene.Messages.AddAsync(new() { Id = "m", ToSessionId = "s", FromSessionId = "other", Owner = "alice", Body = "hello" }),
            "decision" => scene.Decisions.ResolveAsync("d", new(DecisionRequest.Answered, "yes", null, "alice", "web")),
            "approval" => scene.Permissions.ResolveAsync("p", "allow"),
            "secret refused" => scene.Secrets.ResolveAsync("x", SecretRequest.Refused, null, "alice"),
            _ => ProvideAsync()
        });
        await scene.SweepAsync(DateTime.UtcNow);
        Assert.Empty(scene.Deleted);

        async Task ProvideAsync()
        {
            Assert.True(await scene.Secrets.ClaimAsync("x", "alice", "claim", "alice", "secret", new(true, "claim")));
            Assert.True(await scene.Secrets.CompleteAsync("x", "alice", "claim"));
        }
    }

    [PostgreSqlFact]
    public async Task NobodyAnswering_IsNoActivity()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        await scene.OpenRequestsAsync("s");
        await scene.SetIdleAsync("s", TimeSpan.FromHours(5));
        await scene.Decisions.ResolveAsync("d", new(DecisionRequest.Cancelled, null, null, null, null));
        await scene.Permissions.ResolveAsync("p", "expired");
        await scene.Secrets.ResolveAsync("x", SecretRequest.Expired, null, null);
        await scene.SweepAsync(DateTime.UtcNow);
        Assert.Equal(["s"], scene.Deleted);
    }

    [PostgreSqlFact]
    public async Task AfterAnOutage_TheSweepWaitsForTheReports()
    {
        await using var scene = await Scene.StartAsync();
        await scene.AddAsync("s", TimeSpan.FromHours(5));
        var now = DateTime.UtcNow;
        // Just started, then twice after a minute.
        foreach (var minute in new[] { 0, 1 })
        {
            Assert.Equal(0, await scene.Sweep.PassAsync(now.AddMinutes(minute), default));
            Assert.Empty(scene.Deleted);
        }
        // The database goes away, or the process stands still, before it was long enough: the time starts again.
        await scene.Db.ExecuteAsync("ALTER TABLE sessions RENAME TO away");
        await Assert.ThrowsAsync<PostgresException>(() => scene.Sweep.PassAsync(now.AddMinutes(2), default));
        await scene.Db.ExecuteAsync("ALTER TABLE away RENAME TO sessions");
        Assert.Equal(0, await scene.Sweep.PassAsync(now.AddMinutes(3), default));
        Assert.Equal(0, await scene.Sweep.PassAsync(now.AddMinutes(4), default));
        Assert.Equal(0, await scene.Sweep.PassAsync(now.AddMinutes(30), default));
        Assert.Equal(0, await scene.Sweep.PassAsync(now.AddMinutes(31), default));
        Assert.Equal(1, await scene.Sweep.PassAsync(now.AddMinutes(32), default));
    }

    private sealed class Scene : IAsyncDisposable
    {
        public required PostgresSharingDatabase Db { get; init; }
        public required PostgresSessionMessageStore Messages { get; init; }
        public required PostgresDecisionRequestStore Decisions { get; init; }
        public required PostgresSecretRequestStore Secrets { get; init; }
        public required PermissionStore Permissions { get; init; }
        public SessionExpirySweepService Sweep { get; private set; } = null!;
        public List<string> Deleted { get; } = [];
        /// <summary>Runs after the session was found due under its lock.</summary>
        public Func<Task>? BeforeDelete { get; set; }

        public static async Task<Scene> StartAsync()
        {
            var db = await PostgresSharingDatabase.CreateAsync();
            var scene = new Scene
            {
                Db = db, Messages = new(db.Configuration), Decisions = new(db.Configuration), Secrets = new(db.Configuration),
                Permissions = new(db.Configuration)
            };
            await scene.Messages.InitializeAsync();
            await scene.Decisions.InitializeAsync();
            await scene.Secrets.InitializeAsync();
            await scene.Permissions.InitializeAsync();
            var service = RuntimeProofProxy.Make<ISessionService>((method, args) =>
            {
                Assert.Equal(nameof(ISessionService.DeleteSessionAsync), method.Name);
                scene.Deleted.Add((string)args![1]!);
                return db.Sessions.DeleteAsync((string)args[1]!);
            });
            scene.Sweep = new(db.Sessions, service, new PostgresSessionExpiryLock(db.Configuration), [new Prepares(scene)],
                NullLogger<SessionExpirySweepService>.Instance);
            return scene;
        }

        public async Task AddAsync(string id, TimeSpan idle, string from = SessionExpiry.FromLastActivity)
        {
            await Db.Sessions.UpsertAsync(new()
            {
                Id = id, Owner = "alice", Title = id, Mode = SessionMode.Interactive, AgentSessionId = "agent-" + id, CallbackToken = "token-" + id,
                AutoDeleteAfterSeconds = Hour, AutoDeleteFrom = from
            });
            await SetIdleAsync(id, idle);
        }

        public Task SetIdleAsync(string id, TimeSpan idle) => Db.ExecuteAsync(
            "UPDATE sessions SET created_at = @t, updated_at = @t, last_activity_at = @t WHERE id = @id", new NpgsqlParameter("t", DateTime.UtcNow - idle), new NpgsqlParameter("id", id));

        public async Task OpenRequestsAsync(string id)
        {
            await Decisions.CreateAsync(new() { Id = "d", SessionId = id, Owner = "alice", Question = "Go on?" });
            await Secrets.CreateAsync(new() { Id = "x", SessionId = id, Owner = "alice", Name = "KEY", Delivery = "env" });
            await Db.ExecuteAsync("INSERT INTO permission_requests (id, session_id, owner, tool) VALUES ('p', @id, 'alice', 'Bash')", new NpgsqlParameter("id", id));
        }

        public Task ReportAsync(string id) => Db.Sessions.SetAgentWorkingAsync(id, "token-" + id);
        public Task<int> SweepAsync(DateTime now) => Sweep.SweepOnceAsync(now, default);

        public InternalController Controller(string token)
        {
            var controller = new InternalController(Db.Sessions, [], RuntimeProofProxy.Make<ISessionService>((_, args) => Task.FromResult((string)args![1]!)),
                null!, [], [], null!, null!) { ControllerContext = new() { HttpContext = new DefaultHttpContext() } };
            controller.Request.Headers["X-Agent-Token"] = token;
            return controller;
        }

        public ValueTask DisposeAsync() => Db.DisposeAsync();

        private sealed class Prepares(Scene scene) : INotifier, ISessionExpiryNotifier
        {
            public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default) => Task.CompletedTask;
            public async Task<INotifier> PrepareExpiryAsync(SessionRecord session, CancellationToken ct = default)
            {
                if (scene.BeforeDelete is { } act) await act();
                return this;
            }
        }
    }
}
