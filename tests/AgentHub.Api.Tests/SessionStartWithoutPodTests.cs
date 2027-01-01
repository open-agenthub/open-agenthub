using AgentHub.Api.Mcp;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using OpenIddict.Abstractions;
using System.Security.Claims;
using k8s.Models;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A start that ends without a pod does not stay at "starting" for ever (docs/session-startup-failures.md).</summary>
[Collection("ScheduleClusterRig on Postgres")]
public class SessionStartWithoutPodTests
{
    private sealed record Scene(PostgresSharingDatabase Database, ScheduleClusterRig Rig, KubernetesSessionService Service, PostgresSessionExpiryLock Locks) : IAsyncDisposable
    {
        public static async Task<Scene> StartAsync(string status = "Paused", bool savedState = false)
        {
            var database = await PostgresSharingDatabase.CreateAsync();
            await new PostgresSessionInterruptionStore(database.Configuration).InitializeAsync();
            var rig = await ScheduleClusterRig.Start();
            (rig.Record.Mode, rig.Record.ProjectId, rig.Record.Status) = (SessionMode.Interactive, null, status);
            await database.Sessions.UpsertAsync(rig.Record);
            // One object for both, as in a real replica: the service asks it whether the recovery's lock still holds.
            var locks = new PostgresSessionExpiryLock(database.Configuration);
            var service = rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration),
                startMarker: new PostgresSessionStartMarker(database.Configuration), interruptions: new PostgresSessionInterruptionStore(database.Configuration), lifecycle: locks, savedState: savedState);
            await service.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
            return new(database, rig, service, locks);
        }
        public async Task SqlAsync(string sql)
        {
            await using var connection = new NpgsqlConnection(Database.Configuration.GetConnectionString("Postgres"));
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand(sql, connection);
            await command.ExecuteNonQueryAsync();
        }
        public async Task<SessionRecord> RowAsync(string id = "sid") => (await Database.Sessions.GetByIdAsync(id))!;
        public Task<int> CheckAsync(ISessionExpiryLock? locks = null) => new SessionInterruptionRecoveryService(new PostgresSessionInterruptionStore(Database.Configuration), Database.Sessions,
            Service, locks ?? Locks, new(), NullLogger<SessionInterruptionRecoveryService>.Instance).RunOnceAsync(default);
        public async ValueTask DisposeAsync() { await Rig.DisposeAsync(); await Database.DisposeAsync(); }
    }

    private sealed class InboxDelivery : ISessionMessageDelivery
    {
        public int Attempts { get; private set; }

        public Task<MessageDelivery> TryInjectAsync(SessionInfo target, SessionMessageRecord message, string? fromTitle, CancellationToken ct)
        {
            Assert.Equal("parent", target.Id);
            Attempts++;
            return Task.FromResult(MessageDelivery.Inbox);
        }
    }

    private static async Task<StartProblemStore> AddParentAsync(Scene scene)
    {
        await new PostgresSessionMessageStore(scene.Database.Configuration).InitializeAsync();
        await scene.Database.Sessions.UpsertAsync(new SessionRecord
        {
            Id = "parent", Owner = "owner", Mode = SessionMode.Interactive, CallbackToken = "parent-token", Status = "Paused"
        });
        await scene.SqlAsync("UPDATE sessions SET parent_session_id = 'parent' WHERE id = 'sid'");
        return new StartProblemStore(scene.Database.Configuration);
    }

    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OnlyRequestedResumeStartsANewIncident(bool automatic)
    {
        await using var scene = await Scene.StartAsync("Pending", savedState: true);
        var notices = await AddParentAsync(scene);
        await scene.Database.Sessions.SetFailureReasonAsync("sid", "clone: failed", true);
        Assert.Single(await notices.QueueAsync(default));
        if (automatic)
        {
            await using var held = await scene.Locks.TryAcquireAsync("sid", default);
            await scene.Service.RestartInterruptedAsync(await scene.RowAsync());
        }
        else await scene.Service.ResumeSessionAsync("owner", "sid");
        Assert.Equal("Pending", (await scene.RowAsync()).Status);
        await scene.Database.Sessions.SetFailureReasonAsync("sid", "clone: failed", true);
        Assert.Equal(automatic ? 0 : 1, (await notices.QueueAsync(default)).Count);
    }

    [PostgreSqlFact]
    public async Task RecoveryThatGivesUpExplainsThePauseOnce()
    {
        await using var scene = await Scene.StartAsync("Paused");
        var notices = await AddParentAsync(scene);
        Assert.Null((await scene.Service.GetSessionAsync("owner", "sid"))!.StartProblem);
        Assert.Empty(await notices.QueueAsync(default));
        await scene.Database.Sessions.UpdateStatusAsync("sid", "Running");
        var rows = new PostgresSessionInterruptionStore(scene.Database.Configuration);
        var when = DateTime.UtcNow.AddHours(-1);
        await rows.UpsertAsync(new("sid", SessionInterruption.Restarting, 5, when, when, when, "canary"));
        await scene.CheckAsync();
        var detail = (await scene.Service.GetSessionAsync("owner", "sid"))!;
        Assert.Equal("Paused", detail.Phase);
        Assert.Equal("recovery", detail.StartProblem!.Code);
        Assert.True(detail.StartProblem.Retry);
        Assert.Equal((await rows.GetAsync("sid"))!.InterruptedAt, detail.StartProblem.Since);
        Assert.Null((await new ExternalSessionAccess(scene.Service, null, null).GetAsync("owner", "sid", default))!.Interruption!.Reason);
        Assert.Equal(detail.StartProblem, (await scene.Service.ListSessionsAsync("owner")).Single(s => s.Id == "sid").StartProblem);
        var message = Assert.Single(await notices.QueueAsync(default));
        Assert.Contains("cluster", message.Body);
        Assert.DoesNotContain("canary", message.Body);
        Assert.Empty(await notices.QueueAsync(default));
    }

    [PostgreSqlFact]
    public async Task RecoveryNoticesCapacityWithoutAPageRead()
    {
        await using var scene = await Scene.StartAsync("Pending");
        var config = scene.Database.Configuration;
        var store = await AddParentAsync(scene);
        var delivery = new InboxDelivery();
        var monitor = new StartProblemMonitor(store, scene.Service, scene.Database.Sessions,
            scene.Locks, delivery, NullLogger<StartProblemMonitor>.Instance);
        var recovery = new SessionInterruptionRecoveryService(new PostgresSessionInterruptionStore(config),
            scene.Database.Sessions, scene.Service, scene.Locks, new(), NullLogger<SessionInterruptionRecoveryService>.Instance,
            problems: monitor);
        scene.Rig.LivePod = true;
        scene.Rig.AgentPod = new V1Pod
        {
            Metadata = new() { Name = "session-sid", Labels = new Dictionary<string, string> { ["agenthub.dev/session"] = "sid" } },
            Status = new() { Phase = "Pending", Conditions = [new() { Type = "PodScheduled", Status = "False", Reason = "Unschedulable" }] }
        };
        await recovery.RunOnceAsync(default);
        Assert.NotNull((await scene.RowAsync()).StartProblemAt);
        Assert.Equal(0, delivery.Attempts);
        await scene.SqlAsync("UPDATE sessions SET capacity_wait_at = now() - interval '3 minutes' WHERE id = 'sid'");
        await recovery.RunOnceAsync(default);
        await recovery.RunOnceAsync(default);
        Assert.Equal(1, delivery.Attempts);
        Assert.Contains("Wait for room", Assert.Single(await new PostgresSessionMessageStore(config).TakeUndeliveredAsync("parent", 10, "inbox")).Body);
    }

    [PostgreSqlFact]
    public async Task DirectoryOfTwoHundredUsesTheSameStartAdviceAsDetail()
    {
        await using var scene = await Scene.StartAsync("Pending");
        await scene.SqlAsync("""
            INSERT INTO sessions (id, agent_session_id, owner, title, mode, callback_token, status, failure_reason)
            SELECT 'peer' || i, 'agent' || i, 'owner', 'Peer', 'Interactive', 'fixture' || i, 'Failed', 'clone: canary'
            FROM generate_series(1,199) i
            """);
        scene.Rig.LivePod = true;
        scene.Rig.AgentPod = new V1Pod
        {
            Metadata = new() { Name = "session-sid", Labels = new Dictionary<string, string> { ["agenthub.dev/session"] = "sid" } },
            Status = new() { Phase = "Pending", Conditions = [new() { Type = "PodScheduled", Status = "False", Reason = "Unschedulable" }] }
        };
        var first = await scene.Service.GetSessionAsync("owner", "sid");
        Assert.Equal("scheduling", first!.StartProblem!.Code);
        var directory = await scene.Service.ListSessionsAsync("owner");
        Assert.Equal(200, directory.Count);
        Assert.All(directory.Where(s => s.Id != "sid"), s => Assert.Equal("clone", s.StartProblem!.Code));
        var wait = directory.Single(s => s.Id == "sid").StartProblem;
        Assert.NotNull(wait!.Since);
        Assert.Equal(wait, (await scene.Service.GetSessionAsync("owner", "sid"))!.StartProblem);
        scene.Rig.AgentPod = null;
        Assert.Null((await scene.Service.GetSessionAsync("owner", "sid"))!.StartProblem);
    }

    [PostgreSqlTheory]
    [InlineData("read first")]
    [InlineData("recovery first")]
    [InlineData("two reads")]
    public async Task OutOfMemoryAdviceSurvivesReadsAndPodCollection(string order)
    {
        await using var scene = await Scene.StartAsync("Running");
        var store = scene.Database.Sessions;
        var token = (await scene.RowAsync()).CallbackToken;
        var launch = Guid.NewGuid().ToString("N");
        await store.BeginModelLaunchAsync("sid", token, launch);
        const long gib = 1L << 30;
        await store.SetAgentWorkingAsync("sid", token, memory: new(gib, gib, gib, 0, Limit: gib, Shmem: 0, Slab: 0), launch: launch);
        var at = Assert.NotNull((await scene.RowAsync()).MemorySampleAt);
        scene.Rig.LivePod = true;
        scene.Rig.AgentPod = new V1Pod
        {
            Metadata = new() { Name = "session-sid", Labels = new Dictionary<string, string> { ["agenthub.dev/session"] = "sid" } },
            Spec = new() { Containers = [new() { Name = "agent", Resources = new() { Limits = new Dictionary<string, ResourceQuantity> { ["memory"] = new("1Gi") } } }] },
            Status = new() { Phase = "Failed", ContainerStatuses = [new() { Name = "agent", Image = "agent", ImageID = "agent",
                State = new() { Terminated = new() { Reason = "OOMKilled", ExitCode = 137, StartedAt = at.AddMinutes(-1), FinishedAt = at.AddSeconds(12) } } }] }
        };
        async Task<string?> Detail() => (await scene.Service.GetSessionAsync("owner", "sid"))!.FailureReason;
        async Task<string?> List() => (await scene.Service.ListSessionsAsync("owner")).Single(r => r.Id == "sid").FailureReason;
        if (order == "recovery first") await scene.CheckAsync();
        if (order == "read first") await List();
        if (order == "two reads") { await Detail(); await Detail(); }
        if (order != "recovery first") await scene.CheckAsync();
        var reason = (await scene.RowAsync()).FailureReason;
        Assert.Contains("1 of 1 GiB", reason);
        Assert.EndsWith("Increase the session's memory limit, then resume it.", reason);
        Assert.Equal(reason, await List());
        Assert.Equal(reason, await Detail());
        scene.Rig.LivePod = false;
        Assert.Equal(reason, await Detail());
        Assert.Equal(reason, await List());
        Assert.Equal(reason, (await scene.RowAsync()).FailureReason);
    }

    [PostgreSqlTheory]
    [InlineData(500), InlineData(503), InlineData(504), InlineData(429), InlineData(409), InlineData(404)]
    public async Task AResumeTheClusterDoesNotCarryOut_IsFailedWithTheReason_AndCanBeRepeated(int status)
    {
        await using var scene = await Scene.StartAsync();
        scene.Rig.CreateStatus = status;

        var info = await scene.Service.ResumeSessionAsync("owner", "sid");

        Assert.Equal("Failed", info.Phase);
        Assert.True(info.CanResume);
        Assert.StartsWith("The session was not started: ", info.FailureReason);
        Assert.Contains(status.ToString(), info.FailureReason);
        var row = await scene.RowAsync();
        Assert.Equal(("Failed", info.FailureReason), (row.Status, row.FailureReason));

        scene.Rig.CreateStatus = null;
        Assert.Equal("Pending", (await scene.Service.ResumeSessionAsync("owner", "sid")).Phase);
        Assert.Null((await scene.RowAsync()).FailureReason);
    }

    [PostgreSqlTheory]
    [InlineData("Paused")]
    [InlineData("Failed")]
    public async Task AgentControlsRefuseAnAutonomousReplayBeforeAsking(string status)
    {
        await using var scene = await Scene.StartAsync(status, savedState: true);
        var db = scene.Database;
        await db.AddSessionAsync("owner", "source");
        await scene.SqlAsync("UPDATE sessions SET parent_session_id = 'source', mode = 'Autonomous' WHERE id = 'sid'");
        var store = new AgentControlStore(db.Configuration);
        var controls = new AgentControls(new AgentControlPolicy(db.Sessions, new PostgresProjectStore(db.Configuration)),
            store, scene.Locks, scene.Service, null!);
        var caller = new ControlCaller("owner", "session source", await db.Sessions.GetByIdAsync("source"));
        var result = await controls.ActAsync(caller, "sid", true, new("Try again", Guid.NewGuid()), default);
        Assert.Contains("run its task again", result.Message);
        Assert.Empty(scene.Rig.Started);
        Assert.Empty(await store.HistoryAsync("owner", "sid", default));
    }

    [PostgreSqlFact]
    public async Task AgentControlsRecordTheApprovedClientOnTheOwnersSession()
    {
        await using var scene = await Scene.StartAsync("Failed", savedState: true);
        var db = scene.Database;
        var store = new AgentControlStore(db.Configuration);
        var clients = new McpClientStore(db.Configuration);
        await clients.InitializeAsync();
        await clients.AddAsync("desktop", "Desk", ["https://example.com/callback"]);
        var controls = new AgentControls(new AgentControlPolicy(db.Sessions, new PostgresProjectStore(db.Configuration)),
            store, scene.Locks, scene.Service, null!);
        await using var services = new ServiceCollection().AddSingleton(clients).AddSingleton(controls).BuildServiceProvider();
        var user = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "owner")], "test"));
        user.SetPresenters("desktop");
        var http = new HttpContextAccessor { HttpContext = new DefaultHttpContext { User = user, RequestServices = services } };
        var tools = new AgentHubMcpTools(http, scene.Service, NullLogger<AgentHubMcpTools>.Instance);
        await clients.ApproveAsync("desktop", "other");
        await Assert.ThrowsAsync<ModelContextProtocol.McpException>(() => tools.ResumeSession("sid", "Retry", Guid.NewGuid()));
        Assert.Empty(scene.Rig.Started);
        await clients.ApproveAsync("desktop", "owner");
        var result = await tools.ResumeSession("sid", "Retry", Guid.NewGuid());
        Assert.Equal("resumed", result.Status);
        Assert.Equal("via MCP client Desk", Assert.Single(await store.HistoryAsync("owner", "sid", default)).Actor);
    }

    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AgentControlsAskOnceForThisPauseAndRequireARecentAnswer(bool recent)
    {
        await using var scene = await Scene.StartAsync(savedState: true);
        var db = scene.Database;
        await db.AddSessionAsync("owner", "source");
        await scene.SqlAsync("UPDATE sessions SET parent_session_id = 'source' WHERE id = 'sid'");
        var decisions = new PostgresDecisionRequestStore(db.Configuration);
        await decisions.InitializeAsync();
        var store = new AgentControlStore(db.Configuration);
        var controls = new AgentControls(new AgentControlPolicy(db.Sessions, new PostgresProjectStore(db.Configuration)),
            store, scene.Locks, scene.Service, new DecisionRequestService(decisions, db.Sessions, null!, scene.Service, [], []));
        var caller = new ControlCaller("owner", "session source", await db.Sessions.GetByIdAsync("source"));
        var request = new ControlRequest("Continue the report", Guid.NewGuid());
        var pending = await controls.ActAsync(caller, "sid", true, request, default);
        Assert.Equal("pending", pending.Status);
        Assert.Empty(scene.Rig.Started);
        var answered = await decisions.ResolveAsync(pending.DecisionId!, new("answered", "Allow one resume", 1, "owner", "web"));
        Assert.NotNull(answered);
        if (!recent) await scene.SqlAsync("UPDATE decision_requests SET resolved_at = now() - interval '11 minutes'");
        var result = await controls.ActAsync(caller, "sid", true, request with { DecisionId = pending.DecisionId }, default);
        Assert.Equal(recent ? "resumed" : "refused", result.Status);
        if (recent)
        {
            Assert.Equal(["pod"], scene.Rig.Started);
            var row = Assert.Single(await store.HistoryAsync("owner", "sid", default));
            Assert.Equal("Continue the report", row.Reason);
            Assert.Equal("resumed", row.Outcome);
        }
        else Assert.Empty(scene.Rig.Started);
    }

    [PostgreSqlTheory]
    [InlineData(403, true)]
    [InlineData(422, true)]
    [InlineData(503, false)]
    [InlineData(409, false)]
    public async Task AgentControlsRequireProofWhenThereIsNoArchive(int status, bool allowed)
    {
        await using var scene = await Scene.StartAsync();
        var db = scene.Database;
        var store = new AgentControlStore(db.Configuration);
        var controls = new AgentControls(new AgentControlPolicy(db.Sessions, new PostgresProjectStore(db.Configuration)),
            store, scene.Locks, scene.Service, null!);
        scene.Rig.CreateStatus = status;
        var info = await scene.Service.CreateSessionAsync("owner", new CreateSessionRequest
            { Title = "new", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Interactive });
        Assert.Equal("Failed", info.Phase);
        Assert.Equal(allowed, (await store.ReadAsync("owner", info.Id, default)).NeverStarted);
        scene.Rig.CreateStatus = null;
        var result = await controls.ActAsync(new("owner", "via API token desk"), info.Id, true,
            new("Try again", Guid.NewGuid()), default);
        Assert.Equal(allowed ? "resumed" : "refused", result.Status);
        Assert.Equal(allowed ? "Pending" : "Failed", (await scene.RowAsync(info.Id)).Status);
        if (!allowed) Assert.Contains("saved conversation", result.Message);
        if (allowed)
        {
            var row = Assert.Single(await store.HistoryAsync("owner", info.Id, default));
            Assert.Equal("resumed", row.Outcome);
            Assert.Equal("via API token desk", row.Actor);
            Assert.Null((await store.ReadAsync("owner", info.Id, default)).FirstLaunch);
        }
    }

    [PostgreSqlFact]
    public async Task ANewSessionTheClusterDoesNotStart_IsKeptAndFailedWithTheReason()
    {
        await using var scene = await Scene.StartAsync();
        scene.Rig.CreateStatus = 503;
        var info = await scene.Service.CreateSessionAsync("owner", new CreateSessionRequest { Title = "new", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Interactive });
        Assert.Equal("Failed", info.Phase);
        Assert.Contains("HTTP 503", info.FailureReason);
        Assert.Equal("Failed", (await scene.RowAsync(info.Id)).Status);
    }

    [PostgreSqlTheory]
    [InlineData(false, true, false)]
    [InlineData(false, null, false)]
    [InlineData(null, true, true)]
    [InlineData(true, false, false)]
    public async Task AChildCreatedWithAParentDoesNotBringRepositorySettingsIn(bool? parentValue, bool? asked, bool? stored)
    {
        // The way of session_create over MCP, which does not go through the parent's own callback.
        await using var scene = await Scene.StartAsync();
        scene.Rig.CreateStatus = 503;
        CreateSessionRequest Request(bool? use, string? parent) => new() { Title = "t", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey,
            Mode = SessionMode.Interactive, RepositorySettings = use, ParentSessionId = parent };
        var parent = await scene.Service.CreateSessionAsync("owner", Request(parentValue, null));
        var child = await scene.Service.CreateSessionAsync("owner", Request(asked, parent.Id));
        Assert.Equal(stored, (await scene.RowAsync(child.Id)).RepositorySettings);
        Assert.Equal(stored, child.RepositorySettings);
    }

    // ---- The same creation request more than once (docs/session-creation.md)

    [PostgreSqlFact]
    public async Task StartFilesUseOneKeyAndOnlyTheCurrentLaunchCanConfirm()
    {
        await using var scene = await Scene.StartAsync(savedState: true);
        var key = Guid.NewGuid();
        var request = Asked() with { InitialFiles = [new("chart.png", "image/png", 9)] };
        var first = await scene.Service.CreateSessionOnceAsync("owner", request, key);
        Assert.Equal(1, first.WaitingForFiles!.Missing);
        Assert.Equal(first.Id, (await scene.Service.CreateSessionOnceAsync("owner", request, key)).Id);
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Asked(), key));
        Assert.Equal(["pod"], scene.Rig.Started);
        var id = first.Id;
        var store = scene.Database.Sessions;
        var token = (await store.GetByIdAsync(id))!.CallbackToken;
        var a = new StartFileStore(scene.Database.Configuration);
        var b = new StartFileStore(scene.Database.Configuration);
        var upload = Guid.NewGuid();
        var starts = await Task.WhenAll(new[] { a, b }.Select(db =>
            db.ChangeAsync("owner", id, (s, now) => s.Begin(0, upload, now), default)));
        var reserved = Assert.Single(starts, s => s is not null)!;
        var ready = await a.ChangeAsync("owner", id, (s, now) => s.Finish(0, upload, "file", now), default);
        Assert.True(ready!.Confirmed);
        await store.BeginModelLaunchAsync(id, token, "new");
        Task<StartFiles?> Ack(string launch, Guid revision) => b.ChangeAsync("owner", id,
            (s, now) => s.Acknowledge(revision, launch, null, now), default, token, launch);
        Assert.Null(await Ack("old", ready.Revision));
        Assert.Null(await Ack("new", reserved.Revision));
        Assert.Equal("new", (await Ack("new", ready.Revision))!.Released);
        Assert.Equal("new", (await Ack("new", ready.Revision))!.Released);
        Assert.Null((await scene.Service.FindCreatedAsync("owner", key))!.WaitingForFiles);

        // A long sign-in followed by a pause must leave the original task recoverable.
        await a.ChangeAsync("owner", id, (s, now) => s with { Deadline = now.AddMinutes(-90) }, default);
        await scene.Service.PauseSessionAsync("owner", id);
        await scene.Service.ExpireFileStartsAsync(a, default);
        Assert.Equal("Paused", (await scene.RowAsync(id)).Status);
        var before = DateTime.UtcNow;
        var resumed = await scene.Service.ResumeSessionAsync("owner", id);
        Assert.NotNull(resumed.WaitingForFiles);
        var again = (await scene.RowAsync(id)).StartFiles!;
        Assert.True(again.Confirmed);
        Assert.True(again.Deadline >= before.AddMinutes(29));
        Assert.Equal("Do it", (await scene.RowAsync(id)).Prompt);
        Assert.Equal("chart.png", Assert.Single(again.Files).Spec.Name);
        Assert.Null(again.Released);
        Assert.Equal("file", Assert.Single(again.Files).Id);
        Assert.NotEqual(ready.Revision, again.Revision);
        Assert.Null(await Ack("new", ready.Revision));
    }

    [PostgreSqlFact]
    public async Task StartFilesSurvivePauseAndPreventCopyOrConversion()
    {
        await using var scene = await Scene.StartAsync();
        var session = await scene.Service.CreateSessionOnceAsync("owner",
            Asked() with { InitialFiles = [new("chart.png", "image/png", 9)] }, Guid.NewGuid());
        var id = session.Id;
        await scene.Service.PauseSessionAsync("owner", id);
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            scene.Service.DuplicateSessionAsync("owner", id, new("copy", null, false)));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            scene.Service.ConvertSessionAsync("owner", id, new()));
        var resumed = await scene.Service.ResumeSessionAsync("owner", id);
        Assert.Equal(session.WaitingForFiles, resumed.WaitingForFiles);
    }

    [PostgreSqlFact]
    public async Task StartFilesRefuseRestartOnlyModelChangesUnderTheLifecycleLock()
    {
        await using var scene = await Scene.StartAsync();
        var session = await scene.Service.CreateSessionOnceAsync("owner", Asked() with
        {
            Agent = AgentKind.Claude, Mode = SessionMode.Interactive, UiMode = SessionUiMode.Chat,
            InitialFiles = [new("chart.png", "image/png", 9)]
        }, Guid.NewGuid());
        using var http = new HttpClient();
        var models = new SessionModelSwitch(TestPods.Live(http), scene.Service, scene.Database.Sessions,
            scene.Database.Configuration, lifecycle: scene.Locks);
        var stale = new SessionRecord { Id = session.Id, Owner = "owner", CallbackToken = "unused" };
        var before = (await scene.RowAsync(session.Id)).ModelName;
        var error = await Assert.ThrowsAsync<ModelSwitchRefusedException>(() => models.SwitchAsync(stale, "sonnet", default));
        Assert.Equal("waiting_for_files", error.Code);
        Assert.Equal(before, (await scene.RowAsync(session.Id)).ModelName);
    }

    private sealed class ClearedPod : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Assert.Equal("/agenthub/context-clear", request.RequestUri!.AbsolutePath);
            return Task.FromResult(new HttpResponseMessage
            {
                Content = System.Net.Http.Json.JsonContent.Create(new ContextClearOutcome(true))
            });
        }
    }

    [PostgreSqlTheory]
    [InlineData(true, true)]
    [InlineData(false, true)]
    [InlineData(false, false)]
    public async Task StartFilesResumeAccordingToSavedStateEvenWhenHistoryIsEmpty(bool clear, bool saved)
    {
        await using var scene = await Scene.StartAsync(savedState: saved);
        var session = await scene.Service.CreateSessionOnceAsync("owner",
            Asked() with { InitialFiles = [new("chart.png", "image/png", 9)] }, Guid.NewGuid());
        var id = session.Id;
        var store = scene.Database.Sessions;
        var token = (await scene.RowAsync(id)).CallbackToken;
        var db = new StartFileStore(scene.Database.Configuration);
        await store.BeginModelLaunchAsync(id, token, "current");
        await db.ChangeAsync("owner", id, (s, _) => s with
        {
            Files = [new(s.Files[0].Spec, "deleted")], Confirmed = true, Released = "current"
        }, default);
        await store.SetAgentWorkingAsync(id, token, launch: "retired", firstTurn: true);
        await store.SetAgentWorkingAsync(id, token, launch: "current");
        Assert.False((await scene.RowAsync(id)).StartFiles!.Started);
        await store.SetAgentWorkingAsync(id, token, launch: "current", firstTurn: true);
        Assert.True((await scene.RowAsync(id)).StartFiles!.Started);
        if (clear)
        {
            using var http = new HttpClient(new ClearedPod());
            var context = new SessionContextClear(TestPods.Live(http), store, scene.Database.Configuration);
            var outcome = await context.ScheduleAsync(session with
            {
                Phase = "Running", PodIp = "127.0.0.1", UiMode = SessionUiMode.Terminal,
                Agent = AgentKind.Claude, Mode = SessionMode.Interactive
            }, new("Continue"), default);
            Assert.True(outcome.Scheduled);
        }
        await scene.Service.PauseSessionAsync("owner", id);
        var resumed = await scene.Service.ResumeSessionAsync("owner", id);
        Assert.True((await scene.RowAsync(id)).StartFiles!.Started);
        if (saved) Assert.Null(resumed.WaitingForFiles);
        else
        {
            Assert.NotNull(resumed.WaitingForFiles);
            var missing = await db.ChangeAsync("owner", id,
                (s, now) => s.Acknowledge(s.Revision, "replacement", "deleted", now), default);
            Assert.True(missing!.ReadFailed);
            Assert.Equal(1, (await scene.Service.GetSessionAsync("owner", id))!.WaitingForFiles!.Missing);
            var partial = await db.ChangeAsync("owner", id, (s, now) => s.Confirm(missing.Revision, now), default);
            Assert.Null(Assert.Single(partial!.Files).Id);
        }
    }

    [PostgreSqlTheory]
    [InlineData("sign-in")]
    [InlineData("hub-restarted")]
    [InlineData("still-waiting")]
    [InlineData("finished")]
    public async Task StartFilesProtectLiveReleasesWhenWorkReportsAreMissing(string scenario)
    {
        await using var scene = await Scene.StartAsync("Running");
        var store = scene.Database.Sessions;
        var db = new StartFileStore(scene.Database.Configuration);
        var token = (await scene.RowAsync()).CallbackToken;
        var state = StartFiles.New([new("one.txt", "text/plain", 5)], DateTime.UtcNow.AddHours(-2)) with
        {
            Files = [new(new("one.txt", "text/plain", 5), "ready")], Confirmed = true, Released = "launch"
        };
        await using var connection = new NpgsqlConnection(scene.Database.Configuration.GetConnectionString("Postgres"));
        await connection.OpenAsync();
        await using var seed = new NpgsqlCommand("UPDATE sessions SET start_files=$1::jsonb WHERE id='sid'", connection);
        seed.Parameters.AddWithValue(System.Text.Json.JsonSerializer.Serialize(state));
        await seed.ExecuteNonQueryAsync();
        await store.BeginModelLaunchAsync("sid", token, "launch");
        scene.Rig.LivePod = scenario != "finished";
        if (scenario == "finished") await store.UpdateStatusAsync("sid", "Succeeded");
        Assert.Empty(await db.DueAsync(default));
        await scene.Service.ExpireFileStartsAsync(db, default);
        if (scenario == "finished")
        {
            Assert.Equal("Succeeded", (await scene.RowAsync()).Status);
            return;
        }
        Assert.False((await scene.RowAsync()).StartFiles!.Expired);
        Assert.Empty(scene.Rig.Deleted);
        if (scenario == "hub-restarted")
            await store.SetAgentWorkingAsync("sid", token, launch: "launch", firstTurn: true);
        if (scenario == "still-waiting")
            Assert.NotNull(await db.ChangeAsync("owner", "sid", (s, now) => s.GiveUp(state.Revision, "launch", now),
                default, token, "launch"));
        await scene.Service.ExpireFileStartsAsync(db, default);
        Assert.Equal(scenario == "still-waiting", (await scene.RowAsync()).StartFiles!.Expired);
        Assert.Equal(scenario == "still-waiting", scene.Rig.Deleted.Contains("pod/session-sid"));
    }

    private sealed class LoseOnce : ISessionExpiryLock, IAsyncDisposable
    {
        private bool _lost;
        public Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default) =>
            Task.FromResult<IAsyncDisposable?>(this);
        public Task EnsureKeptAsync(string sessionId, CancellationToken ct = default)
        {
            if (_lost) return Task.CompletedTask;
            _lost = true;
            throw new SessionLockLostException();
        }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    [PostgreSqlFact]
    public async Task StartFilesContinueAfterLostLockAndRetryNextPass()
    {
        await using var scene = await Scene.StartAsync();
        var db = new StartFileStore(scene.Database.Configuration);
        var service = scene.Rig.CreateService(scene.Database, lifecycle: new LoseOnce());
        for (var i = 0; i < 2; i++)
        {
            var created = await scene.Service.CreateSessionOnceAsync("owner",
                Asked() with { InitialFiles = [new("chart.png", "image/png", 9)] }, Guid.NewGuid());
            await db.ChangeAsync("owner", created.Id, (s, now) => s with { Deadline = now.AddMinutes(-1) }, default);
        }
        await service.ExpireFileStartsAsync(db, default);
        Assert.Single(await db.DueAsync(default));
        await service.ExpireFileStartsAsync(db, default);
        Assert.Empty(await db.DueAsync(default));
    }

    [PostgreSqlFact]
    public async Task StartFilesExpireWithoutAViewerAndRefuseALateReply()
    {
        await using var scene = await Scene.StartAsync();
        var created = await scene.Service.CreateSessionOnceAsync("owner",
            Asked() with { InitialFiles = [new("chart.png", "image/png", 9)] }, Guid.NewGuid());
        var db = new StartFileStore(scene.Database.Configuration);
        await db.ChangeAsync("owner", created.Id, (s, now) => s with { Deadline = now.AddMinutes(-1) }, default);
        await scene.Service.ExpireFileStartsAsync(db, default);
        Assert.Contains("pod/session-" + created.Id, scene.Rig.Deleted);
        var row = (await scene.Database.Sessions.GetByIdAsync(created.Id))!;
        Assert.True(row.StartFiles!.Expired);
        Assert.Equal("Failed", row.Status);
        Assert.Equal(StartFiles.TimeoutReason, row.FailureReason);
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            scene.Service.ResumeSessionAsync("owner", created.Id));
        Assert.Equal(StartFiles.TimeoutReason, failure.Message);
        Assert.Null(await db.ChangeAsync("owner", created.Id, (s, now) => s.Confirm(s.Revision, now), default));
    }

    private static CreateSessionRequest Asked(string title = "new") =>
        new() { Title = title, Prompt = "Do it", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Interactive };

    [PostgreSqlFact]
    public async Task OneCreationKey_GivesOneSession()
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        Assert.Null(await scene.Service.FindCreatedAsync("owner", key));
        var first = await scene.Service.CreateSessionOnceAsync("owner", Asked(), key);
        Assert.Equal(first.Id, (await scene.Service.CreateSessionOnceAsync("owner", Asked(), key)).Id);
        Assert.Equal(first.Id, (await scene.Service.FindCreatedAsync("owner", key))!.Id);
        Assert.Equal(["pod"], scene.Rig.Started);

        // Another task with the same key is refused, and nothing about the first one changes.
        var changed = await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Asked("other"), key));
        Assert.Equal((409, "creation_changed"), (changed.Status, changed.Code));
        Assert.Equal("new", (await scene.RowAsync(first.Id)).Title);

        // The key means nothing to anybody else.
        Assert.Null(await scene.Service.FindCreatedAsync("stranger", key));

        await scene.Service.DeleteSessionAsync("owner", first.Id);
        var gone = await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Asked(), key));
        Assert.Equal((410, "creation_deleted"), (gone.Status, gone.Code));
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.FindCreatedAsync("owner", key));
        Assert.Equal(["pod"], scene.Rig.Started);
    }

    [PostgreSqlFact]
    public async Task OneKeyOfTwoOwners_IsTwoKeys()
    {
        await using var scene = await Scene.StartAsync();
        var store = scene.Database.Sessions;
        var key = Guid.NewGuid();
        SessionRecord Of(string owner, int number = 1) => new() { Id = $"{owner}-{number}", Owner = owner, Title = owner, Mode = SessionMode.Interactive, AgentSessionId = owner, CallbackToken = owner };
        await store.AddCreatedAsync(Of("alice"), [], new SessionCreation(key, "a"));
        await store.AddCreatedAsync(Of("bob"), [], new SessionCreation(key, "b"));
        Assert.Equal(new("a", "alice-1", "open"), await store.FindCreationAsync("alice", key));
        Assert.Equal(new("b", "bob-1", "open"), await store.FindCreationAsync("bob", key));

        // Neither a second one nor a failed one of bob's touches alice's.
        await Assert.ThrowsAsync<SessionCreationTakenException>(() => store.AddCreatedAsync(Of("bob", 2), [], new SessionCreation(key, "c")));
        Assert.Null(await store.GetByIdAsync("bob-2"));
        await store.ForgetCreationAsync("bob", key, "bob-1"); // not while its session is there
        Assert.NotNull(await store.FindCreationAsync("bob", key));
        await store.DeleteAsync("bob-1");
        Assert.False(await store.ForgetCreationAsync("bob", key, "another"));
        Assert.True(await store.ForgetCreationAsync("bob", key, "bob-1"));
        Assert.Null(await store.FindCreationAsync("bob", key));
        Assert.Equal(new("a", "alice-1", "open"), await store.FindCreationAsync("alice", key));
    }

    [PostgreSqlFact]
    public async Task ManyAtOnceWithOneKey_GiveOneSession()
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        var other = scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(scene.Database.Configuration),
            startMarker: new PostgresSessionStartMarker(scene.Database.Configuration), interruptions: new PostgresSessionInterruptionStore(scene.Database.Configuration),
            lifecycle: new PostgresSessionExpiryLock(scene.Database.Configuration));
        var created = await Task.WhenAll(Enumerable.Range(0, 8).Select(i => (i % 2 == 0 ? scene.Service : other).CreateSessionOnceAsync("owner", Asked(), key)));
        Assert.Single(created.Select(s => s.Id).Distinct());
        Assert.Equal(["pod"], scene.Rig.Started);
        Assert.Equal(2, (await scene.Database.Sessions.ListAsync("owner")).Count);
    }

    [PostgreSqlFact]
    public async Task ACallerWhoLeavesAfterTheSessionIsStored_StillGetsItStarted()
    {
        await using var scene = await Scene.StartAsync();
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.HoldCreate = (arrived, release);
        using var caller = new CancellationTokenSource();
        var key = Guid.NewGuid();
        var start = scene.Service.CreateSessionOnceAsync("owner", Asked(), key, caller.Token);
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));
        caller.Cancel();
        // Found while its start is still running.
        Assert.Equal("Pending", (await scene.Service.FindCreatedAsync("owner", key))!.Phase);
        release.SetResult();
        var info = await start;
        Assert.Equal("Pending", info.Phase);
        Assert.Null((await scene.RowAsync(info.Id)).FailureReason);
        Assert.Equal(["pod"], scene.Rig.Started);
    }

    [PostgreSqlFact]
    public async Task ACallerWhoLeavesBeforeTheSessionIsStored_LeavesNothing()
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => scene.Service.CreateSessionOnceAsync("owner", Asked(), key, new CancellationToken(true)));
        Assert.Null(await scene.Service.FindCreatedAsync("owner", key));
        Assert.Single(await scene.Database.Sessions.ListAsync("owner"));
    }

    [PostgreSqlFact]
    public async Task AHubThatStops_EndsAnUnattendedStart()
    {
        await using var scene = await Scene.StartAsync();
        var life = new Lifetime();
        var service = scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(scene.Database.Configuration),
            startMarker: new PostgresSessionStartMarker(scene.Database.Configuration), interruptions: new PostgresSessionInterruptionStore(scene.Database.Configuration),
            lifecycle: scene.Locks, lifetime: life);
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.HoldCreate = (arrived, release);
        var start = service.CreateSessionOnceAsync("owner", Asked(), Guid.NewGuid());
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));
        life.StopApplication();
        var watch = System.Diagnostics.Stopwatch.StartNew();
        var info = await start.WaitAsync(TimeSpan.FromSeconds(60));
        Assert.InRange(watch.Elapsed.TotalSeconds, 15, 50);
        // Not left at "starting".
        Assert.Equal("Failed", info.Phase);
        release.SetResult();
    }

    // ---- A routine whose CronJob is not confirmed

    private static CreateSessionRequest Routine() => new() { Title = "daily", Prompt = "Go", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Scheduled, Schedule = "0 6 * * *",
        EphemeralApiSources = [new EphemeralApiSource { Name = "prices", SpecUrl = "https://api.example.com/openapi.json" }] };

    private static async Task<List<SessionRecord>> RoutinesAsync(Scene scene) => (await scene.Database.Sessions.ListAsync("owner")).Where(r => r.Id != "sid").ToList();

    [PostgreSqlTheory]
    [InlineData(500), InlineData(503), InlineData(504)]
    public async Task ARoutineTheClusterDoesNotConfirm_KeepsItsKey_AndIsCompleted_NotRepeated(int status)
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        scene.Rig.CreateStatus = status;
        var open = await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
        Assert.Equal((503, "creation_unsettled"), (open.Status, open.Code));
        var kept = Assert.Single(await RoutinesAsync(scene));
        Assert.Contains("did not confirm the schedule", kept.FailureReason);

        // Still refused: still the same one.
        Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key))).Status);
        Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.FindCreatedAsync("owner", key))).Status);

        scene.Rig.CreateStatus = null;
        Assert.Equal(kept.Id, (await scene.Service.CreateSessionOnceAsync("owner", Routine(), key)).Id);
        Assert.Null(Assert.Single(await RoutinesAsync(scene)).FailureReason);
        Assert.Equal([$"session-{kept.Id}"], scene.Rig.CreatedSchedules.Keys);
        Assert.Equal("prices", Assert.Single(await scene.Rig.EphemeralMcps.ListBySessionAsync(kept.Id)).Name);
        Assert.Equal(kept.Id, (await scene.Service.FindCreatedAsync("owner", key))!.Id);
        Assert.Equal(["cronjob"], scene.Rig.Started);
    }

    [PostgreSqlFact]
    public async Task AskingForAnUnconfirmedRoutine_ChangesNothing_AndItsKeyAloneCompletesIt()
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        scene.Rig.CreateStatus = 500;
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
        scene.Rig.CreateStatus = null;
        Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.FindCreatedAsync("owner", key))).Status);
        Assert.Empty(scene.Rig.CreatedSchedules);
        Assert.Null(await scene.Service.CompleteCreatedAsync("stranger", key));
        var found = await scene.Service.CompleteCreatedAsync("owner", key);
        Assert.Equal([$"session-{found!.Id}"], scene.Rig.CreatedSchedules.Keys);
        Assert.Null(found.FailureReason);
        Assert.Single(await scene.Rig.EphemeralMcps.ListBySessionAsync(found.Id));
    }

    /// <summary>The start worked once; what is missing now was removed later, and a repetition is no request to change that.</summary>
    [PostgreSqlTheory]
    [InlineData("at once"), InlineData("repeated"), InlineData("completed"), InlineData("found late")]
    public async Task AConfirmedRoutine_IsNeitherTakenBackNorScheduledAgain(string confirmed)
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        if (confirmed != "at once")
        {
            if (confirmed == "found late") (scene.Rig.LoseCreateAnswer, scene.Rig.ReadStatus) = (true, 503);
            else scene.Rig.CreateStatus = 500;
            await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
            (scene.Rig.CreateStatus, scene.Rig.LoseCreateAnswer, scene.Rig.ReadStatus) = (null, false, null);
        }
        // The schedule is there, but asking writes nothing down, so it does not say so yet.
        if (confirmed == "found late") Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.FindCreatedAsync("owner", key))).Status);
        var routine = confirmed switch
        {
            "completed" or "found late" => await scene.Service.CompleteCreatedAsync("owner", key),
            _ => await scene.Service.CreateSessionOnceAsync("owner", Routine(), key)
        };
        await scene.SqlAsync("UPDATE sessions SET starting_since = starting_since - interval '6 minutes'");
        scene.Rig.CreatedSchedules.Clear();
        foreach (var refusal in new int?[] { 403, 500, null })
        {
            scene.Rig.CreateStatus = refusal;
            Assert.Equal(routine!.Id, (await scene.Service.CreateSessionOnceAsync("owner", Routine(), key)).Id);
            Assert.Equal(routine.Id, (await scene.Service.FindCreatedAsync("owner", key))!.Id);
            Assert.Equal(routine.Id, (await scene.Service.CompleteCreatedAsync("owner", key))!.Id);
        }
        Assert.Null(Assert.Single(await RoutinesAsync(scene)).FailureReason);
        Assert.Empty(scene.Rig.CreatedSchedules);
    }

    [PostgreSqlTheory]
    [InlineData(false), InlineData(true)]
    public async Task ARoutineWhoseAnswerIsLost_IsFoundInTheCluster(bool unreadable)
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        scene.Rig.LoseCreateAnswer = true;
        if (unreadable)
        {
            scene.Rig.ReadStatus = 503;
            await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
            scene.Rig.ReadStatus = null;
        }
        var routine = await scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        Assert.Equal(routine.Id, Assert.Single(await RoutinesAsync(scene)).Id);
        Assert.Null(routine.FailureReason);
        Assert.Equal(["cronjob"], scene.Rig.Started);
    }

    [PostgreSqlTheory]
    [InlineData(403), InlineData(422), InlineData(429)]
    public async Task ARoutineTheClusterRefuses_IsTakenBack_AndOnlyThenItsKey(int status)
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        scene.Rig.CreateStatus = status;
        var refused = await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
        Assert.Equal((422, "creation_failed"), (refused.Status, refused.Code));
        Assert.StartsWith("The routine was not saved: ", refused.Message);
        Assert.Empty(await RoutinesAsync(scene));
        Assert.Null(await scene.Service.FindCreatedAsync("owner", key));

        // The session cannot be taken back: the key stays with it, and the next try goes on taking it back.
        await scene.SqlAsync("""
            CREATE FUNCTION keep() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'kept'; END $$;
            CREATE TRIGGER keep BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION keep();
            """);
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
        var kept = Assert.Single(await RoutinesAsync(scene));
        scene.Rig.CreateStatus = null;
        Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key))).Status);
        Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.FindCreatedAsync("owner", key))).Status);
        Assert.Equal(kept.Id, Assert.Single(await RoutinesAsync(scene)).Id);
        await scene.SqlAsync("DROP TRIGGER keep ON sessions");
        var routine = await scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        Assert.Equal(routine.Id, Assert.Single(await RoutinesAsync(scene)).Id);
        Assert.Equal([$"session-{routine.Id}"], scene.Rig.CreatedSchedules.Keys);
    }

    /// <summary>Two hubs at once: what one has confirmed the other cannot take back, and the other way round.</summary>
    [PostgreSqlFact]
    public async Task ConfirmingAndTakingBack_ExcludeEachOther()
    {
        await using var scene = await Scene.StartAsync();
        var store = scene.Database.Sessions;
        var won = new HashSet<string>();
        for (var i = 0; i < 40; i++)
        {
            var (key, id) = (Guid.NewGuid(), $"r{i}");
            await store.AddCreatedAsync(new() { Id = id, Owner = "owner", Title = "r", Mode = SessionMode.Scheduled, AgentSessionId = "a", CallbackToken = "t", FailureReason = "doubt" }, [], new SessionCreation(key, "a"));
            var confirm = Task.Run(() => store.ConfirmCreationAsync("owner", key, id, "doubt"));
            var withdraw = Task.Run(() => store.WithdrawCreationAsync("owner", key, id));
            Assert.True(await confirm ^ await withdraw);
            // Final, and the session says the same.
            Assert.Equal(await confirm, await store.ConfirmCreationAsync("owner", key, id, "doubt"));
            Assert.Equal(await withdraw, await store.WithdrawCreationAsync("owner", key, id));
            Assert.Equal(await confirm ? null : "doubt", (await scene.RowAsync($"r{i}")).FailureReason);
            won.Add((await store.FindCreationAsync("owner", key))!.State);
        }
        Assert.Subset(new HashSet<string> { "confirmed", "withdrawn" }, won);
    }

    /// <summary>A key stored before there was a state, or by a hub that does not know it.</summary>
    [PostgreSqlFact]
    public async Task AKeyWithoutAState_CountsAsConfirmed()
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        var routine = await scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        await scene.SqlAsync("ALTER TABLE session_creations DROP COLUMN state; DELETE FROM schema_scripts WHERE name = 'SessionCreation';");
        await scene.Database.Sessions.InitializeAsync();
        scene.Rig.CreatedSchedules.Clear();
        scene.Rig.CreateStatus = 403;
        Assert.Equal(routine.Id, (await scene.Service.CreateSessionOnceAsync("owner", Routine(), key)).Id);
        Assert.Single(await RoutinesAsync(scene));
    }

    /// <summary>The reviewer's two reproductions.</summary>
    [PostgreSqlTheory]
    [InlineData(true), InlineData(false)]
    public async Task ConfirmedRoutineSurvivesRetry(bool lookup)
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        if (lookup)
        {
            scene.Rig.CreateStatus = 500;
            await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
            scene.Rig.CreateStatus = null;
        }
        var routine = await scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        Assert.Single(scene.Rig.CreatedSchedules);
        await scene.SqlAsync("UPDATE sessions SET starting_since = starting_since - interval '6 minutes' WHERE id <> 'sid'");
        scene.Rig.CreatedSchedules.Clear();
        scene.Rig.CreateStatus = 403;
        try
        {
            if (lookup) await scene.Service.FindCreatedAsync("owner", key);
            else await scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        }
        catch (SessionCreationRefusedException)
        {
            // "Not known" is an allowed answer here; only what is left of the routine counts.
        }
        Assert.Equal(routine.Id, Assert.Single(await RoutinesAsync(scene)).Id);
    }

    /// <summary>Whether the schedule existed meanwhile is not known, so a refused repetition takes nothing back, however late.</summary>
    [PostgreSqlTheory]
    [InlineData(false), InlineData(true)]
    public async Task ARefusedRepetition_TakesNothingBack(bool late)
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        scene.Rig.CreateStatus = 500;
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
        if (late) await scene.SqlAsync("UPDATE sessions SET starting_since = starting_since - interval '6 minutes' WHERE id <> 'sid'");
        scene.Rig.CreateStatus = 403;
        foreach (var again in new Func<Task>[] { () => scene.Service.CreateSessionOnceAsync("owner", Routine(), key), () => scene.Service.CompleteCreatedAsync("owner", key), () => scene.Service.FindCreatedAsync("owner", key) })
            Assert.Equal(503, (await Record.ExceptionAsync(again) as SessionCreationRefusedException)?.Status);
        var kept = Assert.Single(await RoutinesAsync(scene));
        scene.Rig.CreateStatus = null;
        Assert.Equal(kept.Id, (await scene.Service.CreateSessionOnceAsync("owner", Routine(), key)).Id);
    }

    [PostgreSqlFact]
    public async Task ManyAtOnceForOneRoutine_WaitForItsSchedule()
    {
        await using var scene = await Scene.StartAsync();
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.HoldCreate = (arrived, release);
        var key = Guid.NewGuid();
        var first = scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));
        var second = scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        // Not called a routine before it has a schedule.
        Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.FindCreatedAsync("owner", key))).Status);
        Assert.False(second.IsCompleted);
        release.SetResult();
        Assert.Equal((await first).Id, (await second).Id);
        Assert.Equal(["cronjob"], scene.Rig.Started);
    }

    private sealed class DelayOnce(PostgresSessionExpiryLock inner) : ISessionExpiryLock
    {
        public readonly TaskCompletionSource Seen = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource Go = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public async Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default)
        {
            Seen.TrySetResult();
            await Go.Task.WaitAsync(TimeSpan.FromSeconds(15));
            return await inner.TryAcquireAsync(sessionId, ct);
        }
    }

    [PostgreSqlFact]
    public async Task LateWithdrawalCannotForgetReplacement()
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        scene.Rig.CreateStatus = 403;
        await scene.SqlAsync("""
            CREATE FUNCTION keep() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'kept'; END $$;
            CREATE TRIGGER keep BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION keep();
            """);
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
        await scene.SqlAsync("DROP TRIGGER keep ON sessions");
        scene.Rig.CreateStatus = null;
        var cfg = scene.Database.Configuration;
        var gate = new DelayOnce(new PostgresSessionExpiryLock(cfg));
        var b = scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(cfg),
                startMarker: new PostgresSessionStartMarker(cfg), lifecycle: gate);
        var delayed = b.CompleteCreatedAsync("owner", key);
        await gate.Seen.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var first = await scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        gate.Go.SetResult();
        try { await delayed; }
        catch (SessionCreationRefusedException)
        {
            // The late hub may say that it does not know. What counts is that it changes nothing.
        }
        var next = await scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        Assert.True(first.Id == next.Id, $"rows={(await RoutinesAsync(scene)).Count}, schedules={scene.Rig.CreatedSchedules.Count}");
    }

    /// <summary>A hub that stood still acts on a key that belongs to a newer session by now.</summary>
    [PostgreSqlTheory]
    [InlineData("open"), InlineData("confirmed"), InlineData("withdrawn")]
    public async Task ALateChange_LeavesTheReplacementAlone(string state)
    {
        await using var scene = await Scene.StartAsync();
        var store = scene.Database.Sessions;
        var key = Guid.NewGuid();
        SessionRecord Of(string id) => new() { Id = id, Owner = "owner", Title = id, Mode = SessionMode.Scheduled, AgentSessionId = id, CallbackToken = id, FailureReason = "doubt" };
        await store.AddCreatedAsync(Of("old"), [], new SessionCreation(key, "a"));
        Assert.True(await store.WithdrawCreationAsync("owner", key, "old"));
        await store.DeleteAsync("old");
        Assert.True(await store.ForgetCreationAsync("owner", key, "old"));
        await store.AddCreatedAsync(Of("new"), [], new SessionCreation(key, "a"));
        if (state == "confirmed") await store.ConfirmCreationAsync("owner", key, "new", "other");
        if (state == "withdrawn") await store.WithdrawCreationAsync("owner", key, "new");

        Assert.False(await store.ConfirmCreationAsync("owner", key, "old", "doubt"));
        Assert.False(await store.WithdrawCreationAsync("owner", key, "old"));
        Assert.False(await store.ForgetCreationAsync("owner", key, "old"));
        Assert.Equal(new("a", "new", state), await store.FindCreationAsync("owner", key));
        Assert.Equal("doubt", (await scene.RowAsync("new")).FailureReason);
    }

    /// <summary>The first request is refused, but before it can withdraw, another hub has replaced its session.</summary>
    [PostgreSqlTheory]
    [InlineData(403), InlineData(null)]
    public async Task AFirstRequestThatWasReplaced_AnswersWithTheReplacement(int? answer)
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.HoldCreate = (arrived, release);
        var first = scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));
        var old = Assert.Single(await RoutinesAsync(scene)).Id;
        // As another hub leaves it after this one lost its lock.
        var store = scene.Database.Sessions;
        Assert.True(await store.WithdrawCreationAsync("owner", key, old));
        await store.DeleteAsync(old);
        Assert.True(await store.ForgetCreationAsync("owner", key, old));
        var second = await scene.Service.CreateSessionOnceAsync("owner", Routine(), key);
        if (answer is not null) scene.Rig.CreateStatus = answer;
        release.SetResult();
        Assert.Equal(second.Id, (await first).Id);
        Assert.Equal(second.Id, Assert.Single(await RoutinesAsync(scene)).Id);
        Assert.Equal(new(SessionCreation.For(key, Routine()).Content, second.Id, "confirmed"), await store.FindCreationAsync("owner", key));
        // A schedule that was still created for the old one is gone as well.
        Assert.Equal([$"session-{second.Id}"], scene.Rig.CreatedSchedules.Keys);
    }

    [PostgreSqlFact]
    public async Task AnOldKey_IsOnlyRemovedWhenNothingDependsOnIt()
    {
        await using var scene = await Scene.StartAsync();
        var store = scene.Database.Sessions;
        var keys = new Dictionary<string, Guid>();
        foreach (var id in new[] { "open", "withdrawn", "confirmed", "gone" })
        {
            keys[id] = Guid.NewGuid();
            await store.AddCreatedAsync(new() { Id = id, Owner = "owner", Title = id, Mode = SessionMode.Scheduled, AgentSessionId = id, CallbackToken = id }, [], new SessionCreation(keys[id], "a"));
        }
        await store.WithdrawCreationAsync("owner", keys["withdrawn"], "withdrawn");
        await store.ConfirmCreationAsync("owner", keys["confirmed"], "confirmed", "");
        await store.DeleteAsync("gone");
        await scene.SqlAsync("UPDATE session_creations SET created_at = now() - interval '8 days'");
        await store.AddCreatedAsync(new() { Id = "next", Owner = "owner", Title = "next", Mode = SessionMode.Scheduled, AgentSessionId = "next", CallbackToken = "next" }, [], new SessionCreation(Guid.NewGuid(), "a"));
        foreach (var (id, key) in keys) Assert.Equal(id is "open" or "withdrawn", await store.FindCreationAsync("owner", key) is not null);
    }

    private sealed class Lifetime : Microsoft.Extensions.Hosting.IHostApplicationLifetime
    {
        private readonly CancellationTokenSource _stopping = new();
        public CancellationToken ApplicationStarted => default;
        public CancellationToken ApplicationStopping => _stopping.Token;
        public CancellationToken ApplicationStopped => default;
        public void StopApplication() => _stopping.Cancel();
    }

    [PostgreSqlFact]
    public async Task APodThatWasCreatedWithoutAnAnswer_CountsAsStarted()
    {
        await using var scene = await Scene.StartAsync();
        scene.Rig.LoseCreateAnswer = true;
        var info = await scene.Service.ResumeSessionAsync("owner", "sid");
        Assert.Equal("Pending", info.Phase);
        Assert.Null(info.FailureReason);
        Assert.Equal("Pending", (await scene.RowAsync()).Status);
        Assert.Equal(["pod"], scene.Rig.Started);
    }

    [PostgreSqlFact]
    public async Task ACallerWhoLeavesDuringTheStart_DoesNotLeaveItOpen()
    {
        await using var scene = await Scene.StartAsync();
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.HoldCreate = (arrived, release);
        scene.Rig.CreateStatus = 503;
        using var caller = new CancellationTokenSource();
        var start = scene.Service.ResumeSessionAsync("owner", "sid", caller.Token);
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));
        caller.Cancel();
        await Record.ExceptionAsync(() => start);
        release.SetResult();
        Assert.Equal("Failed", (await scene.RowAsync()).Status);
    }

    /// <summary>The pod of an earlier request comes up while this one is being refused.</summary>
    [PostgreSqlTheory]
    [InlineData(403), InlineData(503)]
    public async Task ALateRefusal_DoesNotOverwriteARunningSession(int refusal)
    {
        await using var scene = await Scene.StartAsync();
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.HoldCreate = (arrived, release);
        scene.Rig.CreateStatus = refusal;
        var start = scene.Service.ResumeSessionAsync("owner", "sid");
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));
        scene.Rig.LivePod = true;
        await scene.Database.Sessions.UpdateStatusAsync("sid", "Running");
        release.SetResult();
        var info = await start;

        Assert.Equal("Running", info.Phase);
        var row = await scene.RowAsync();
        Assert.Equal(("Running", null), (row.Status, row.FailureReason));
    }

    /// <summary>The database refuses the last status, after the pod is gone.</summary>
    [PostgreSqlFact]
    public async Task ADeleteThatCannotSayItIsPending_IsNotStartedAgain()
    {
        await using var scene = await Scene.StartAsync("Running");
        await scene.SqlAsync("ALTER TABLE sessions ADD CONSTRAINT test_failure CHECK (failure_reason IS NULL OR failure_reason NOT LIKE '%deletion pending%')");
        Assert.IsType<Npgsql.PostgresException>(await Record.ExceptionAsync(() => scene.Service.DeleteSessionAsync("owner", "sid")));
        await scene.CheckAsync();
        Assert.Empty(scene.Rig.Started);
        await scene.SqlAsync("ALTER TABLE sessions DROP CONSTRAINT test_failure");
        await scene.CheckAsync();
        Assert.Empty(scene.Rig.Started);
        Assert.Equal(("Failed", SessionInterruptionPolicy.DeletionPending), ((await scene.RowAsync()).Status, (await scene.RowAsync()).FailureReason));
    }

    [PostgreSqlTheory]
    [InlineData(false, "Failed"), InlineData(true, "Pending")]
    public async Task WhenNobodyCanLook_NothingIsClaimed_UntilTheCheckFindsOut(bool podIsThere, string later)
    {
        await using var scene = await Scene.StartAsync();
        (scene.Rig.CreateStatus, scene.Rig.ReadStatus) = (503, 503);

        var info = await scene.Service.ResumeSessionAsync("owner", "sid");

        Assert.Equal("Pending", info.Phase);
        Assert.Contains("not known whether the session was started", info.FailureReason);
        await scene.SqlAsync("UPDATE sessions SET updated_at = now() - interval '6 minutes', starting_since = starting_since - interval '6 minutes'");
        // Still no answer: still no claim.
        await scene.CheckAsync();
        Assert.Equal("Pending", (await scene.RowAsync()).Status);

        (scene.Rig.ReadStatus, scene.Rig.LivePod) = (null, podIsThere);
        await scene.CheckAsync();
        Assert.Equal(later, (await scene.RowAsync()).Status);
    }

    [PostgreSqlTheory]
    [InlineData("abandoned", true)]
    [InlineData("its pod exists", false)]
    [InlineData("its request may be on its way", false)]
    [InlineData("it began just now", false)]
    [InlineData("another replica holds it", false)]
    [InlineData("a provider switch holds it", false)]
    [InlineData("the recovery restarts it", false)]
    [InlineData("it is a schedule", false)]
    public async Task OnlyAStartNobodyWorksOn_IsFailed_AndNothingIsDeletedOrStarted(string state, bool failed)
    {
        await using var scene = await Scene.StartAsync("Pending");
        await scene.SqlAsync("UPDATE sessions SET updated_at = now() - interval '6 minutes'");
        IAsyncDisposable? held = null;
        if (state == "its pod exists") scene.Rig.LivePod = true;
        if (state == "its request may be on its way") await scene.SqlAsync("UPDATE sessions SET starting_since = now() - interval '4 minutes'");
        if (state == "it began just now") await scene.SqlAsync("UPDATE sessions SET updated_at = now() - interval '4 minutes'");
        if (state == "another replica holds it") held = await new PostgresSessionExpiryLock(scene.Database.Configuration).TryAcquireAsync("sid");
        if (state == "a provider switch holds it") await scene.SqlAsync("UPDATE sessions SET provider_switch_pending = true");
        if (state == "it is a schedule") await scene.SqlAsync("UPDATE sessions SET mode = 'Scheduled'");
        if (state == "the recovery restarts it") await new PostgresSessionInterruptionStore(scene.Database.Configuration)
            .UpsertAsync(new("sid", SessionInterruption.Restarting, 1, DateTime.UtcNow, DateTime.UtcNow, DateTime.UtcNow.AddMinutes(1), null));

        await scene.CheckAsync();

        var row = await scene.RowAsync();
        Assert.Equal(failed ? "Failed" : "Pending", row.Status);
        Assert.Equal(failed ? SessionInterruptionRecoveryService.AbandonedStart : null, row.FailureReason);
        Assert.Empty(scene.Rig.Started);
        Assert.Empty(scene.Rig.Deleted);
        if (held is not null) await held.DisposeAsync();
    }

    /// <summary>The hub is about to start the session again by itself; its owner acts first.</summary>
    /// <param name="noticed">The recovery has an entry for it. Without one it only says "running" and has no pod.</param>
    [PostgreSqlTheory]
    [InlineData("nobody acts", 1, true), InlineData("nobody acts", 1, false)]
    [InlineData("pause", 0, true), InlineData("pause", 0, false)]
    [InlineData("delete that fails halfway", 0, true), InlineData("delete that fails halfway", 0, false)]
    [InlineData("delete", 0, true), InlineData("delete", 0, false)]
    [InlineData("handover", 0, true), InlineData("handover", 0, false)]
    public async Task TheRecoveryGivesWay(string action, int starts, bool noticed)
    {
        await using var scene = await Scene.StartAsync(noticed ? "Pending" : "Running");
        var rows = new PostgresSessionInterruptionStore(scene.Database.Configuration);
        if (noticed) await rows.UpsertAsync(new("sid", SessionInterruption.Restarting, 1, DateTime.UtcNow, DateTime.UtcNow, DateTime.UtcNow.AddSeconds(-1), null));
        var (id, owner) = ("sid", "owner");
        if (action == "pause") await scene.Service.PauseSessionAsync(owner, id);
        if (action == "delete that fails halfway")
        {
            // As the row says after storage could not be cleaned up.
            scene.Rig.RefuseCopyDeletes = true;
            scene.Rig.SeedCopies();
            Assert.NotNull(await Record.ExceptionAsync(() => scene.Service.DeleteSessionAsync(owner, id)));
            Assert.Contains("deletion pending", (await scene.RowAsync()).FailureReason);
        }
        if (action == "delete") await scene.Service.DeleteSessionAsync(owner, id);
        if (action == "handover")
        {
            var handover = new AgentHub.Api.Admin.OwnerHandoverStore(scene.Database.Configuration);
            await handover.InitializeAsync();
            var observed = await handover.ObserveAsync(owner);
            await handover.ApplyAsync("root", owner, "next", false, (await handover.InventoryAsync(owner, "next")).Moves, default, observed);
            var moved = await scene.RowAsync();
            Assert.Equal(("next", "Paused"), (moved.Owner, moved.Status));
        }

        await scene.CheckAsync();

        Assert.Equal(starts, scene.Rig.Started.Count);
        if (starts == 0) Assert.Null(await rows.GetAsync(id));
    }

    /// <summary>The process ends right after it removed the pod: nothing it would do next is done.</summary>
    [PostgreSqlTheory]
    [InlineData("pause", "Paused"), InlineData("delete", "Failed")]
    public async Task AStopThatEndsRightAfterThePod_IsNotTakenForALoss(string action, string status)
    {
        await using var scene = await Scene.StartAsync("Running");
        // A pause of a running pod needs object storage first; what counts here is the same after that.
        scene.Rig.LivePod = action == "delete";
        TaskCompletionSource removed = new(TaskCreationOptions.RunContinuationsAsynchronously), never = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.BeforePodDelete = async () => { scene.Rig.LivePod = false; removed.TrySetResult(); await never.Task; };
        // A backend of its own, which stands still from here on; its lock goes with its connection.
        var dying = scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(scene.Database.Configuration),
            interruptions: new PostgresSessionInterruptionStore(scene.Database.Configuration));
        var stop = action == "pause" ? dying.PauseSessionAsync("owner", "sid") : dying.DeleteSessionAsync("owner", "sid");
        await removed.Task.WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Equal("Running", (await scene.RowAsync()).Status);
        await scene.CheckAsync();
        Assert.Equal("Running", (await scene.RowAsync()).Status); // it still holds the lock

        // Another replica's pass. Without a real lock: the test's process cannot die.
        await scene.CheckAsync(new Free());

        var row = await scene.RowAsync();
        Assert.Equal(status, row.Status);
        Assert.Equal(action == "delete" ? SessionInterruptionPolicy.DeletionPending : null, row.FailureReason);
        Assert.Empty(scene.Rig.Started);
        Assert.Null(await new PostgresSessionInterruptionStore(scene.Database.Configuration).GetAsync("sid"));
        await scene.CheckAsync(new Free());
        Assert.Empty(scene.Rig.Started);
        never.SetResult();
        await Record.ExceptionAsync(() => stop);
    }

    /// <summary>The API server carries out the removal only after a check has seen the pod alive.</summary>
    [PostgreSqlTheory]
    [InlineData(false), InlineData(true)]
    public async Task ARemovalThatArrivesAfterTheFirstCheck_IsNotTakenForALoss(bool resumed)
    {
        await using var scene = await Scene.StartAsync("Running");
        scene.Rig.LivePod = true;
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.BeforePodDelete = async () => { arrived.TrySetResult(); await release.Task; };
        using var caller = new CancellationTokenSource();
        var stop = scene.Service.DeleteSessionAsync("owner", "sid", caller.Token);
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));
        caller.Cancel();
        Assert.NotNull(await Record.ExceptionAsync(() => stop.WaitAsync(TimeSpan.FromSeconds(20))));
        await scene.CheckAsync();
        await scene.CheckAsync();
        Assert.Equal("Running", (await scene.RowAsync()).Status);
        release.SetResult();
        for (var i = 0; i < 200 && scene.Rig.LivePod; i++) await Task.Delay(20);
        Assert.False(scene.Rig.LivePod);
        if (resumed)
        {
            // Its owner wants it back: a loss after that is one.
            await scene.Service.ResumeSessionAsync("owner", "sid");
            Assert.Null(await new PostgresSessionInterruptionStore(scene.Database.Configuration).GetAsync("sid"));
            await scene.Database.Sessions.UpdateStatusAsync("sid", "Running");
            await scene.CheckAsync();
            Assert.Equal(["pod", "pod"], scene.Rig.Started);
            return;
        }
        await scene.CheckAsync();
        Assert.Empty(scene.Rig.Started);
        Assert.Equal(("Failed", SessionInterruptionPolicy.DeletionPending), ((await scene.RowAsync()).Status, (await scene.RowAsync()).FailureReason));
    }

    [PostgreSqlTheory]
    [InlineData(SessionInterruption.Pausing), InlineData(SessionInterruption.Deleting)]
    public async Task AStopThatEndedBeforeThePod_IsForgotten_AndALaterLossIsALoss(string state)
    {
        await using var scene = await Scene.StartAsync("Running");
        var rows = new PostgresSessionInterruptionStore(scene.Database.Configuration);
        await rows.UpsertAsync(new("sid", state, 0, DateTime.UtcNow, null, null, null));
        scene.Rig.LivePod = true;
        await scene.CheckAsync();
        await scene.CheckAsync();
        Assert.Equal(state, (await rows.GetAsync("sid"))?.State);
        await scene.SqlAsync("UPDATE session_interruptions SET last_attempt_at = last_attempt_at - interval '6 minutes'");
        await scene.CheckAsync();
        Assert.Null(await rows.GetAsync("sid"));
        Assert.Equal("Running", (await scene.RowAsync()).Status);
        scene.Rig.LivePod = false;
        await scene.CheckAsync();
        Assert.Equal(["pod"], scene.Rig.Started);
    }

    private sealed class Free : ISessionExpiryLock, IAsyncDisposable
    {
        public Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default) => Task.FromResult<IAsyncDisposable?>(this);
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    [PostgreSqlFact]
    public async Task APodThatReportsRunningAtThatMoment_IsNotFailed()
    {
        await using var scene = await Scene.StartAsync("Running");
        Assert.False(await scene.Database.Sessions.FailStartAsync("sid", "reason"));
        Assert.Equal("Running", (await scene.RowAsync()).Status);
    }
}
