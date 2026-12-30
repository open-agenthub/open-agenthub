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
        public Task<int> CheckAsync() => new SessionInterruptionRecoveryService(new PostgresSessionInterruptionStore(Database.Configuration), Database.Sessions,
            Service, Locks, new(), NullLogger<SessionInterruptionRecoveryService>.Instance).RunOnceAsync(default);
        public async ValueTask DisposeAsync() { await Rig.DisposeAsync(); await Database.DisposeAsync(); }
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
    [PostgreSqlTheory]
    [InlineData("nobody acts", 1)]
    [InlineData("pause", 0), InlineData("delete that fails halfway", 0), InlineData("delete", 0), InlineData("handover", 0)]
    public async Task TheRecoveryGivesWay(string action, int starts)
    {
        await using var scene = await Scene.StartAsync("Pending");
        var rows = new PostgresSessionInterruptionStore(scene.Database.Configuration);
        await rows.UpsertAsync(new("sid", SessionInterruption.Restarting, 1, DateTime.UtcNow, DateTime.UtcNow, DateTime.UtcNow.AddSeconds(-1), null));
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

    [PostgreSqlFact]
    public async Task APodThatReportsRunningAtThatMoment_IsNotFailed()
    {
        await using var scene = await Scene.StartAsync("Running");
        Assert.False(await scene.Database.Sessions.FailStartAsync("sid", "reason"));
        Assert.Equal("Running", (await scene.RowAsync()).Status);
    }
}
