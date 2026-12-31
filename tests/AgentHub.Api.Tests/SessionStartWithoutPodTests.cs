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
        public static async Task<Scene> StartAsync(string status = "Paused")
        {
            var database = await PostgresSharingDatabase.CreateAsync();
            await new PostgresSessionInterruptionStore(database.Configuration).InitializeAsync();
            var rig = await ScheduleClusterRig.Start();
            (rig.Record.Mode, rig.Record.ProjectId, rig.Record.Status) = (SessionMode.Interactive, null, status);
            await database.Sessions.UpsertAsync(rig.Record);
            // One object for both, as in a real replica: the service asks it whether the recovery's lock still holds.
            var locks = new PostgresSessionExpiryLock(database.Configuration);
            var service = rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration),
                startMarker: new PostgresSessionStartMarker(database.Configuration), interruptions: new PostgresSessionInterruptionStore(database.Configuration), lifecycle: locks);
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

    // ---- The same creation request more than once (docs/session-creation.md)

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
        Assert.Equal(("a", "alice-1"), await store.FindCreationAsync("alice", key));
        Assert.Equal(("b", "bob-1"), await store.FindCreationAsync("bob", key));

        // Neither a second one nor a failed one of bob's touches alice's.
        await Assert.ThrowsAsync<SessionCreationTakenException>(() => store.AddCreatedAsync(Of("bob", 2), [], new SessionCreation(key, "c")));
        Assert.Null(await store.GetByIdAsync("bob-2"));
        await store.ForgetCreationAsync("bob", key);
        Assert.Null(await store.FindCreationAsync("bob", key));
        Assert.Equal(("a", "alice-1"), await store.FindCreationAsync("alice", key));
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
        Assert.Equal(("Pending", (string?)null), (info.Phase, (await scene.RowAsync(info.Id)).FailureReason));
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
    public async Task AskingForAnUnconfirmedRoutine_CompletesIt()
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        scene.Rig.CreateStatus = 500;
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
        scene.Rig.CreateStatus = null;
        var found = await scene.Service.FindCreatedAsync("owner", key);
        Assert.Equal([$"session-{found!.Id}"], scene.Rig.CreatedSchedules.Keys);
        Assert.Null(found.FailureReason);
        Assert.Single(await scene.Rig.EphemeralMcps.ListBySessionAsync(found.Id));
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

        // The session cannot be taken back: the key stays with it.
        await scene.SqlAsync("""
            CREATE FUNCTION keep() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'kept'; END $$;
            CREATE TRIGGER keep BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION keep();
            """);
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
        var kept = Assert.Single(await RoutinesAsync(scene));
        scene.Rig.CreateStatus = null;
        Assert.Equal(kept.Id, (await scene.Service.CreateSessionOnceAsync("owner", Routine(), key)).Id);
        Assert.Single(await RoutinesAsync(scene));
    }

    /// <summary>The first request may still be carried out, so a refusal of the second one takes nothing back.</summary>
    [PostgreSqlFact]
    public async Task ARefusalAfterAnOpenRequest_TakesNothingBack()
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        scene.Rig.CreateStatus = 500;
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key));
        scene.Rig.CreateStatus = 403;
        Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key))).Status);
        Assert.Single(await RoutinesAsync(scene));
        // Too old to arrive.
        await scene.SqlAsync("UPDATE sessions SET starting_since = starting_since - interval '6 minutes' WHERE id <> 'sid'");
        Assert.Equal(422, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", Routine(), key))).Status);
        Assert.Empty(await RoutinesAsync(scene));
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
