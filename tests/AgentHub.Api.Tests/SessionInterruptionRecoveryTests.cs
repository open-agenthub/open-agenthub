using System.Collections.Concurrent;
using AgentHub.Api.Agents;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using k8s.Models;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// The interruption recovery (#621): which pod endings count as a platform loss, when a session is
/// restarted, backed off, given up on or left alone, and that a second replica or an owner acting
/// at the same moment makes the pass skip the session.
/// </summary>
public class SessionInterruptionRecoveryTests
{
    private static readonly DateTime Now = new(2026, 12, 17, 12, 0, 0, DateTimeKind.Utc);
    private static readonly SessionInterruptionOptions Options = new();

    // ------------------------------------------------------------------ classification

    [Fact]
    public void AMissingPod_IsLost() => Assert.Equal(PodCondition.Lost, Classify(null));

    [Theory]
    [InlineData("Failed")]
    [InlineData("Succeeded")]
    [InlineData("Unknown")]
    public void AFinishedPod_IsLost(string phase) => Assert.Equal(PodCondition.Lost, Classify(Pod(phase)));

    [Theory]
    [InlineData("Pending")]
    [InlineData("Running")]
    public void AStartingOrRunningPod_IsHealthy(string phase) => Assert.Equal(PodCondition.Healthy, Classify(Pod(phase)));

    [Fact]
    public void AnAgentContainerKilledForMemory_IsTheSessionsOwnFailure()
    {
        var pod = Pod("Failed", terminatedReason: "OOMKilled");
        Assert.Equal(PodCondition.AgentFailure, Classify(pod));
        pod.Status.Phase = "Running";
        var agent = pod.Status.ContainerStatuses.Single();
        agent.LastState = agent.State;
        agent.State = new() { Running = new() };
        Assert.Equal(PodCondition.Healthy, Classify(pod));
    }

    [Theory]
    [InlineData("Evicted")]
    [InlineData("Terminated")]
    public void APodTheKubeletEndedForTheNode_IsLost_EvenWithAnOomKilledAgent(string reason)
    {
        // Node-pressure eviction: the node ran out of memory, not the session's own limit.
        var pod = Pod("Failed", terminatedReason: "OOMKilled");
        pod.Status.Reason = reason;
        Assert.Equal(PodCondition.Lost, Classify(pod));
    }

    [Theory]
    [InlineData(3, 4, 40, "machine ran short")]
    [InlineData(3, 4, 46, "not clear")]
    [InlineData(3, 19, 10, "not clear")]
    [InlineData(18, 19, 10, "probably reached")]
    public void MemoryAdviceRequiresRecentEvidence(long anon, long peak, int seconds, string expected)
    {
        const long gib = 1L << 30;
        var pod = Pod("Failed", terminatedReason: "OOMKilled");
        pod.Spec = new V1PodSpec { Containers = [new V1Container { Name = "agent",
            Resources = new V1ResourceRequirements { Limits = new Dictionary<string, ResourceQuantity> { ["memory"] = new("20Gi") } } }] };
        var end = pod.Status.ContainerStatuses.Single().State.Terminated;
        end.StartedAt = Now.AddMinutes(-1);
        end.FinishedAt = Now;
        var record = Record();
        record.MemorySampleAt = Now.AddSeconds(-seconds);
        record.MemorySample = new((anon + 1) * gib, peak * gib, (anon - 1) * gib, gib, 0, 0, Limit: 20 * gib, Shmem: gib, Slab: 0);
        var reason = SessionInterruptionPolicy.Decide(record, null, PodCondition.AgentFailure, Now, new(), pod).Reason;
        Assert.Contains(expected, reason);
        Assert.Contains($"{seconds} s before", reason);
        if (anon == 18) Assert.Contains("administrator", SessionInterruptionPolicy.OutOfMemoryReason(pod, "20Gi", record));
        Assert.Contains($"{anon} of 20 GiB", reason);
        record.MemorySample = record.MemorySample with { Limit = 20 * gib - 65535 };
        Assert.Contains(expected, SessionInterruptionPolicy.OutOfMemoryReason(pod, null, record));
        record.MemorySample = record.MemorySample with { Limit = 20 * gib - 65536 };
        Assert.Contains("not clear", SessionInterruptionPolicy.OutOfMemoryReason(pod, null, record));
        record.MemorySample = record.MemorySample with { Limit = 20 * gib };
        pod.Spec.Resources = new V1ResourceRequirements { Limits = new Dictionary<string, ResourceQuantity> { ["memory"] = new("10Gi") } };
        Assert.Contains("not clear", SessionInterruptionPolicy.OutOfMemoryReason(pod, null, record));
        record.MemorySampleAt = Now.AddMinutes(-2);
        Assert.DoesNotContain("GiB", SessionInterruptionPolicy.OutOfMemoryReason(pod, null, record));
    }

    [Fact]
    public void MissingSampleKeepsTheCauseOpen()
        => AssertOutOfMemory("2Gi", "4Gi", "Ran out of memory. It is not clear whether the session or its machine ran short. Resume it. If it happens again, ask your administrator to check the session limit and the machine running it.");

    [Theory]
    [InlineData(null, null, "4Gi")]
    [InlineData("8Gi", "", "8Gi")]
    [InlineData("8Gi", "20Gi", "20Gi")]
    public void TheMemoryCeiling_IsTheOneASessionIsCheckedAgainst(string? max, string? ceiling, string expected)
        => Assert.Equal(expected, SessionInterruptionOptions.From(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            { ["AgentHub:MaxMemory"] = max, ["AgentHub:MemoryLimitCeiling"] = ceiling }.Where(e => e.Value is not null)).Build()).MemoryCeiling);

    private static void AssertOutOfMemory(string limit, string? ceiling, string expected)
    {
        var pod = Pod("Failed", terminatedReason: "OOMKilled");
        pod.Spec = new V1PodSpec { Containers = [new V1Container { Name = "agent",
            Resources = new V1ResourceRequirements { Limits = new Dictionary<string, ResourceQuantity> { ["memory"] = new(limit) } } }] };
        var options = new SessionInterruptionOptions { MemoryCeiling = ceiling };
        Assert.Equal(expected, SessionInterruptionPolicy.Decide(Record(), null, PodCondition.AgentFailure, Now, options, pod).Reason);
        Assert.Equal(expected, SessionStartupFailure.FromPod(pod, [], ceiling)!.Message);
    }

    [Fact]
    public void AnAgentContainerThatTerminatedUnderARunningPhase_IsLost()
        // What the kubelet reports for a moment after a node restart, before the phase follows.
        => Assert.Equal(PodCondition.Lost, Classify(Pod("Running", terminatedReason: "Unknown")));

    [Fact]
    public void APodBeingDeleted_IsLeftAlone_UntilItIsStuck()
    {
        Assert.Equal(PodCondition.Healthy, Classify(Pod("Running", deletingSince: Now.AddSeconds(-30))));
        Assert.Equal(PodCondition.Lost, Classify(Pod("Running", deletingSince: Now.AddMinutes(-10))));
    }

    // ------------------------------------------------------------------ decisions

    [Fact]
    public void ARunningSessionWithALostPod_IsRestarted()
        => Assert.Equal(RecoveryAction.Restart, Decide(Record(), null, PodCondition.Lost).Action);

    [Theory]
    [InlineData("Succeeded")]
    [InlineData("Failed")]
    [InlineData("Paused")]
    [InlineData("Pending")]
    public void ASessionWhoseAgentEndedOrWasPaused_IsNotRestarted(string status)
        // The agent posts Succeeded/Failed before it exits (a signal exit included, #535), and a
        // pause writes Paused before the pod goes: neither is an interruption.
        => Assert.Equal(RecoveryAction.None, Decide(Record(status), null, PodCondition.Lost).Action);

    [Fact]
    public void AScheduledSessionIsNeverRestartedByTheRecovery()
        => Assert.Equal(RecoveryAction.None, Decide(Record(mode: SessionMode.Scheduled), null, PodCondition.Lost).Action);

    [Fact]
    public void AHeldProviderSwitch_IsLeftToItsOwnWorker()
    {
        var record = Record();
        record.ProviderSwitchPending = true;
        Assert.Equal(RecoveryAction.None, Decide(record, null, PodCondition.Lost).Action);
    }

    [Fact]
    public void AnOutOfMemoryEnd_IsReportedAsTheSessionsFailure()
        => Assert.Equal(RecoveryAction.AgentFailure, Decide(Record(), null, PodCondition.AgentFailure).Action);

    [Fact]
    public void ASessionLastHeardFromLongAgo_IsLeftPaused_NotRestarted()
    {
        var record = Record();
        record.UpdatedAt = Now - Options.Window - TimeSpan.FromMinutes(1);
        var decision = Decide(record, null, PodCondition.Lost);
        Assert.Equal(RecoveryAction.GiveUp, decision.Action);
        Assert.Contains("too long ago", decision.Reason);
    }

    [Fact]
    public void ARestartThatIsLostAgain_WaitsForItsBackoff_ThenRetries()
    {
        var row = Row(attempts: 1, next: Now.AddSeconds(10));
        Assert.Equal(RecoveryAction.Wait, Decide(Record("Pending"), row, PodCondition.Lost).Action);
        Assert.Equal(RecoveryAction.Restart, Decide(Record("Pending"), row with { NextAttemptAt = Now.AddSeconds(-1) }, PodCondition.Lost).Action);
    }

    [Fact]
    public void AfterTheLimit_TheSessionIsLeftPaused_WithTheLastError()
    {
        var row = Row(attempts: Options.MaxAttempts, next: Now.AddSeconds(-1)) with { Reason = "pods \"session-a\" already exists" };
        var decision = Decide(Record("Failed"), row, PodCondition.Lost);
        Assert.Equal(RecoveryAction.GiveUp, decision.Action);
        Assert.Contains($"{Options.MaxAttempts} automatic restarts", decision.Reason);
        Assert.Contains("already exists", decision.Reason);
    }

    [Fact]
    public void ARestartedSession_CountsAsRecovered_OnlyOnceItKeptRunning()
    {
        var fresh = Row(attempts: 2, last: Now.AddMinutes(-1));
        Assert.Equal(RecoveryAction.None, Decide(Record(), fresh, PodCondition.Healthy).Action);
        Assert.Equal(RecoveryAction.None, Decide(Record("Pending"), fresh with { LastAttemptAt = Now.AddHours(-1) }, PodCondition.Healthy).Action);
        Assert.Equal(RecoveryAction.Recovered, Decide(Record(), fresh with { LastAttemptAt = Now.AddHours(-1) }, PodCondition.Healthy).Action);
    }

    [Fact]
    public void TheBackoffDoubles_UpToItsCeiling()
    {
        Assert.Equal(TimeSpan.FromSeconds(30), SessionInterruptionPolicy.Delay(1, Options));
        Assert.Equal(TimeSpan.FromSeconds(60), SessionInterruptionPolicy.Delay(2, Options));
        Assert.Equal(TimeSpan.FromSeconds(120), SessionInterruptionPolicy.Delay(3, Options));
        Assert.Equal(Options.MaxDelay, SessionInterruptionPolicy.Delay(30, Options));
    }

    // ------------------------------------------------------------------ the pass

    [Fact]
    public async Task APassRestartsALostSession_AndRecordsTheAttemptFirst()
    {
        var world = new World();
        world.Add(Record(id: "a"));
        world.Runtime.OnRestart = _ =>
            // Recorded before the attempt, so a backend dying mid-restart still counts it.
            Assert.Equal(1, world.Interruptions.Rows["a"].Attempts);

        Assert.Equal(1, await world.Service().RunOnceAsync(CancellationToken.None));

        Assert.Equal(["a"], world.Runtime.Restarted);
        Assert.Equal(["a"], world.Runtime.Removed);
        var row = world.Interruptions.Rows["a"];
        Assert.Equal(SessionInterruption.Restarting, row.State);
        Assert.Equal(Now + Options.BaseDelay, row.NextAttemptAt);
    }

    [Fact]
    public async Task AHealthyRunningSession_CostsNoLock()
    {
        var world = new World();
        world.Add(Record(id: "a"), Pod("Running"));

        Assert.Equal(0, await world.Service().RunOnceAsync(CancellationToken.None));
        Assert.Empty(world.Locks.Taken);
        Assert.Empty(world.Runtime.Restarted);
    }

    [Fact]
    public async Task ALockHeldElsewhere_MeansAnotherReplicaOrTheOwnerIsOnIt()
    {
        var world = new World();
        world.Add(Record(id: "a"));
        world.Add(Record(id: "b"));
        world.Locks.Held.TryAdd("a", true);

        await world.Service().RunOnceAsync(CancellationToken.None);

        Assert.Equal(["b"], world.Runtime.Restarted);
        Assert.False(world.Interruptions.Rows.ContainsKey("a"));
    }

    [Fact]
    public async Task TwoReplicasRacingOneSession_RestartItOnce()
    {
        var world = new World();
        world.Add(Record(id: "a"));
        var first = world.Service();
        var second = world.Service();
        // The second replica's pass runs while the first holds the lock in the middle of its restart.
        world.Runtime.OnRestart = _ => second.RunOnceAsync(CancellationToken.None).GetAwaiter().GetResult();

        await first.RunOnceAsync(CancellationToken.None);

        Assert.Equal(["a"], world.Runtime.Restarted);
        Assert.Equal(1, world.Interruptions.Rows["a"].Attempts);
    }

    [Fact]
    public async Task ARefusedRestart_LeavesTheSessionPaused_WithoutRetrying()
    {
        var world = new World();
        world.Add(Record(id: "a"));
        world.Runtime.OnRestart = _ => throw new AgentHub.Api.Usage.UsageLimitExceededException("Monthly budget reached.");

        await world.Service().RunOnceAsync(CancellationToken.None);

        Assert.Equal(SessionStatus.Paused, world.Sessions.Records["a"].Status);
        var row = world.Interruptions.Rows["a"];
        Assert.Equal(SessionInterruption.GaveUp, row.State);
        Assert.Contains("Monthly budget reached.", row.Reason);
    }

    [Fact]
    public async Task TheStoredReasonOfARefusedRestart_IsRedacted()
    {
        var world = new World();
        world.Add(Record(id: "a"));
        world.Runtime.OnRestart = _ => throw new InvalidOperationException("Could not read https://user:example-value@git.example.com/repo");

        await world.Service().RunOnceAsync(CancellationToken.None);

        var row = world.Interruptions.Rows["a"];
        Assert.Equal(SessionInterruption.GaveUp, row.State);
        Assert.Contains("git.example.com/repo", row.Reason);
        Assert.DoesNotContain("example-value", row.Reason);
    }

    [Fact]
    public async Task AProjectDeletedDuringTheRestart_IsRetried()
    {
        var world = new World();
        world.Add(Record(id: "a"));
        world.Runtime.OnRestart = _ => throw new AgentHub.Api.Models.ProjectDeletingException();
        var service = world.Service();

        await service.RunOnceAsync(CancellationToken.None);
        Assert.NotEqual(SessionInterruption.GaveUp, world.Interruptions.Rows["a"].State);
        world.Clock.Advance(Options.MaxDelay);
        await service.RunOnceAsync(CancellationToken.None);

        Assert.Equal(2, world.Runtime.Restarted.Count);
    }

    [Fact]
    public async Task ATransientFailure_IsRetriedAfterTheBackoff_AndGivenUpAtTheLimit()
    {
        var world = new World();
        world.Add(Record(id: "a"));
        world.Runtime.OnRestart = _ => throw new HttpRequestException("Connection refused (192.0.2.7:443)");
        var service = world.Service();

        await service.RunOnceAsync(CancellationToken.None);
        Assert.Equal("The session was not started: the cluster did not answer. Try again later.", world.Interruptions.Rows["a"].Reason);
        // Inside the backoff nothing happens.
        await service.RunOnceAsync(CancellationToken.None);
        Assert.Single(world.Runtime.Restarted);

        for (var attempt = 2; attempt <= Options.MaxAttempts; attempt++)
        {
            world.Clock.Advance(Options.MaxDelay);
            await service.RunOnceAsync(CancellationToken.None);
        }
        Assert.Equal(Options.MaxAttempts, world.Runtime.Restarted.Count);
        world.Clock.Advance(Options.MaxDelay);
        await service.RunOnceAsync(CancellationToken.None);

        Assert.Equal(Options.MaxAttempts, world.Runtime.Restarted.Count);
        Assert.Equal(SessionStatus.Paused, world.Sessions.Records["a"].Status);
        Assert.Equal(SessionInterruption.GaveUp, world.Interruptions.Rows["a"].State);
    }

    [Fact]
    public async Task ASessionThatHangs_DoesNotHoldUpTheOthers()
    {
        var world = new World();
        for (var i = 0; i < 6; i++) world.Add(Record(id: "s" + i));
        var hang = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        world.Runtime.Hang["s0"] = hang.Task;
        var pass = world.Service().RunOnceAsync(CancellationToken.None);
        for (var end = DateTime.UtcNow.AddSeconds(20); world.Runtime.Restarted.Count < 5 && DateTime.UtcNow < end;) await Task.Delay(20);
        Assert.Equal(["s1", "s2", "s3", "s4", "s5"], world.Runtime.Restarted.Order());
        Assert.False(pass.IsCompleted);
        hang.SetResult();
        Assert.Equal(6, await pass);
    }

    [Fact]
    public async Task AnUnexpectedError_IsNotShownToTheOwner()
    {
        var world = new World();
        world.Add(Record(id: "a"));
        world.Runtime.OnRestart = _ => throw new Npgsql.NpgsqlException("Failed to connect to 192.0.2.7:5432");
        await world.Service().RunOnceAsync(CancellationToken.None);
        Assert.Contains("internal error", world.Interruptions.Rows["a"].Reason);
        Assert.DoesNotContain("192.0.2.7", world.Interruptions.Rows["a"].Reason);
    }

    [Fact]
    public async Task ASessionWhoseAgentFailedOnItsOwn_IsNotRestarted()
    {
        var world = new World();
        // What the callback leaves behind when the agent posts Failed before exiting.
        world.Add(Record(id: "a", status: SessionStatus.Failed), Pod("Failed"));

        await world.Service().RunOnceAsync(CancellationToken.None);

        Assert.Empty(world.Runtime.Restarted);
        Assert.Empty(world.Interruptions.Rows);
    }

    [Fact]
    public async Task AnOwnerPauseDuringARecovery_EndsIt()
    {
        var world = new World();
        world.Add(Record(id: "a", status: SessionStatus.Paused));
        world.Interruptions.Rows["a"] = Row(attempts: 1, next: Now.AddMinutes(-1)) with { SessionId = "a" };

        await world.Service().RunOnceAsync(CancellationToken.None);

        Assert.Empty(world.Runtime.Restarted);
        Assert.Empty(world.Interruptions.Rows);
    }

    // ------------------------------------------------------------------ helpers

    private static PodCondition Classify(V1Pod? pod) => SessionInterruptionPolicy.Classify(pod, Now, Options.StuckDeletion);

    private static RecoveryDecision Decide(SessionRecord record, SessionInterruption? row, PodCondition pod)
        => SessionInterruptionPolicy.Decide(record, row, pod, Now, Options);

    private static SessionRecord Record(string status = SessionStatus.Running, SessionMode mode = SessionMode.Interactive, string id = "s1")
        => new() { Id = id, Owner = "alice", CallbackToken = "t", Status = status, Mode = mode, UpdatedAt = Now.AddMinutes(-1) };

    private static SessionInterruption Row(int attempts, DateTime? next = null, DateTime? last = null)
        => new("s1", SessionInterruption.Restarting, attempts, Now.AddMinutes(-5), last ?? Now.AddMinutes(-1), next, null);

    private static V1Pod Pod(string phase, string? terminatedReason = null, DateTime? deletingSince = null) => new()
    {
        Metadata = new V1ObjectMeta { Name = "session-s1", DeletionTimestamp = deletingSince },
        Status = new V1PodStatus
        {
            Phase = phase,
            ContainerStatuses = terminatedReason is null ? null :
            [
                new V1ContainerStatus
                {
                    Name = "agent", Image = "i", ImageID = "i", Ready = false, RestartCount = 0,
                    State = new V1ContainerState { Terminated = new V1ContainerStateTerminated { ExitCode = 137, Reason = terminatedReason } }
                }
            ]
        }
    };

    private sealed class World
    {
        public FakeClock Clock { get; } = new(Now);
        public FakeSessionStore Sessions { get; } = new();
        public FakeInterruptions Interruptions { get; }
        public FakeRuntime Runtime { get; } = new();
        public FakeLocks Locks { get; } = new();

        public World() => Interruptions = new FakeInterruptions(Sessions);

        public void Add(SessionRecord record, V1Pod? pod = null)
        {
            Sessions.Records[record.Id] = record;
            if (pod is not null) Runtime.Pods[record.Id] = pod;
        }

        public SessionInterruptionRecoveryService Service() => new(Interruptions, Sessions, Runtime, Locks, Options,
            NullLogger<SessionInterruptionRecoveryService>.Instance, Clock);
    }

    private sealed class FakeClock(DateTime start) : TimeProvider
    {
        private DateTimeOffset _now = start;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan by) => _now += by;
    }

    private sealed class FakeRuntime : ISessionRecoveryRuntime
    {
        public ConcurrentDictionary<string, V1Pod> Pods { get; } = [];
        public ConcurrentQueue<string> Restarted { get; } = [];
        public ConcurrentQueue<string> Removed { get; } = [];
        public Action<SessionRecord>? OnRestart { get; set; }

        public Task<IReadOnlyDictionary<string, V1Pod>> ListAgentPodsAsync(CancellationToken ct = default)
            => Task.FromResult<IReadOnlyDictionary<string, V1Pod>>(new Dictionary<string, V1Pod>(Pods));
        public Task<V1Pod?> ReadAgentPodAsync(string sessionId, CancellationToken ct = default)
            => Task.FromResult(Pods.GetValueOrDefault(sessionId));
        public Task RemoveLostPodAsync(string sessionId, CancellationToken ct = default)
        {
            Removed.Enqueue(sessionId);
            Pods.TryRemove(sessionId, out _);
            return Task.CompletedTask;
        }
        public Dictionary<string, Task> Hang { get; } = [];
        public async Task RestartInterruptedAsync(SessionRecord record, CancellationToken ct = default)
        {
            if (Hang.TryGetValue(record.Id, out var hang)) await hang;
            Restarted.Enqueue(record.Id);
            OnRestart?.Invoke(record);
            // The resume sets the record Pending and creates a pod that is starting.
            record.Status = SessionStatus.Pending;
            Pods[record.Id] = Pod("Pending");
        }
    }

    private sealed class FakeLocks : ISessionExpiryLock
    {
        public ConcurrentDictionary<string, bool> Held { get; } = [];
        public ConcurrentQueue<string> Taken { get; } = [];

        public Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default)
        {
            if (!Held.TryAdd(sessionId, true)) return Task.FromResult<IAsyncDisposable?>(null);
            Taken.Enqueue(sessionId);
            return Task.FromResult<IAsyncDisposable?>(new Release(() => Held.TryRemove(sessionId, out _)));
        }

        private sealed class Release(Action release) : IAsyncDisposable
        {
            public ValueTask DisposeAsync() { release(); return ValueTask.CompletedTask; }
        }
    }

    private sealed class FakeInterruptions(FakeSessionStore sessions) : ISessionInterruptionStore
    {
        public ConcurrentDictionary<string, SessionInterruption> Rows { get; } = [];
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task<SessionInterruption?> GetAsync(string sessionId, CancellationToken ct = default) => Task.FromResult(Rows.GetValueOrDefault(sessionId));
        public Task<IReadOnlyDictionary<string, SessionInterruption>> GetManyAsync(IReadOnlyCollection<string> ids, CancellationToken ct = default)
            => Task.FromResult<IReadOnlyDictionary<string, SessionInterruption>>(Rows.Where(r => ids.Contains(r.Key)).ToDictionary());
        public Task UpsertAsync(SessionInterruption row, CancellationToken ct = default) { Rows[row.SessionId] = row; return Task.CompletedTask; }
        public Task DeleteAsync(string sessionId, CancellationToken ct = default) { Rows.TryRemove(sessionId, out _); return Task.CompletedTask; }
        public Task<IReadOnlyList<string>> ListCandidateIdsAsync(CancellationToken ct = default)
            => Task.FromResult<IReadOnlyList<string>>(sessions.Records.Values
                .Where(r => r.Status == SessionStatus.Running && r.Mode != SessionMode.Scheduled).Select(r => r.Id)
                .Union(Rows.Values.Where(r => r.State == SessionInterruption.Restarting).Select(r => r.SessionId)).ToList());
    }

    private sealed class FakeSessionStore : ISessionStore
    {
        public Dictionary<string, SessionRecord> Records { get; } = [];
        public Task<SessionRecord?> GetByIdAsync(string id, CancellationToken ct = default) => Task.FromResult(Records.GetValueOrDefault(id));
        public Task UpdateStatusAsync(string id, string status, CancellationToken ct = default) { Records[id].Status = status; return Task.CompletedTask; }
        public Task SetFailureReasonAsync(string id, string? reason, bool terminal, CancellationToken ct = default)
        {
            Records[id].FailureReason = reason;
            if (terminal) Records[id].Status = SessionStatus.Failed;
            return Task.CompletedTask;
        }
        public Task SetQuestionPendingAsync(string id, bool pending, CancellationToken ct = default) => Task.CompletedTask;
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task UpsertAsync(SessionRecord r, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionRecord?> GetAsync(string owner, string id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionRecord?> GetByCallbackTokenAsync(string token, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<IReadOnlyList<SessionRecord>> ListAsync(string owner, CancellationToken ct = default) => throw new NotSupportedException();
        public Task SetScrollbackAsync(string id, string text, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<string?> GetScrollbackAsync(string id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task DeleteAsync(string id, CancellationToken ct = default) => throw new NotSupportedException();
    }
}
