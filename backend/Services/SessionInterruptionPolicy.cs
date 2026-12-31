using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>What a session's pod says about a session whose agent last reported that it was running.</summary>
public enum PodCondition
{
    /// <summary>The pod is there and starting or running, or the platform is still removing it.</summary>
    Healthy,
    /// <summary>The platform took the pod away: gone, finished, failed or unknown without the agent reporting an end.</summary>
    Lost,
    /// <summary>The pod ended in a way that is the session's own doing, so a restart would end the same way.</summary>
    AgentFailure
}

public enum RecoveryAction { None, Recovered, Wait, Restart, GiveUp, AgentFailure, FinishStop, WatchStop, ForgetStop }

public sealed record RecoveryDecision(RecoveryAction Action, string? Reason = null);

public sealed class SessionInterruptionOptions
{
    public int MaxAttempts { get; init; } = 5;
    public TimeSpan BaseDelay { get; init; } = TimeSpan.FromSeconds(30);
    public TimeSpan MaxDelay { get; init; } = TimeSpan.FromMinutes(10);
    /// <summary>How long a restarted session has to keep running before its interruption counts as over.</summary>
    public TimeSpan StableAfter { get; init; } = TimeSpan.FromMinutes(10);
    /// <summary>A session last heard from longer ago than this is not restarted automatically.</summary>
    public TimeSpan Window { get; init; } = TimeSpan.FromHours(72);
    /// <summary>How long a pod may stay in deletion before it counts as stuck on a node that is gone.</summary>
    public TimeSpan StuckDeletion { get; init; } = TimeSpan.FromMinutes(3);

    /// <summary>The highest memory limit a session may set, null when it is not known.</summary>
    public string? MemoryCeiling { get; init; }

    public static SessionInterruptionOptions From(IConfiguration configuration)
    {
        var section = configuration.GetSection("AgentHub:InterruptionRecovery");
        var defaults = new SessionInterruptionOptions();
        return new SessionInterruptionOptions
        {
            MaxAttempts = Math.Clamp(section.GetValue("MaxAttempts", defaults.MaxAttempts), 0, 50),
            BaseDelay = TimeSpan.FromSeconds(Math.Clamp(section.GetValue("BaseDelaySeconds", 30), 1, 3600)),
            MaxDelay = TimeSpan.FromSeconds(Math.Clamp(section.GetValue("MaxDelaySeconds", 600), 1, 86400)),
            StableAfter = TimeSpan.FromSeconds(Math.Clamp(section.GetValue("StableAfterSeconds", 600), 1, 86400)),
            Window = TimeSpan.FromHours(Math.Clamp(section.GetValue("WindowHours", 72), 1, 24 * 90)),
            MemoryCeiling = ResourceBounds.Memory(configuration.GetSection("AgentHub").Get<AgentHubOptions>() ?? new AgentHubOptions()).Ceiling,
        };
    }
}

/// <summary>
/// Pure decisions of the interruption recovery (docs/session-interruption-recovery.md), apart
/// from the cluster and the database so each case can be tested on its own.
/// </summary>
public static class SessionInterruptionPolicy
{
    /// <summary>
    /// The signal the classification rests on: the session agent posts its own end (Succeeded or
    /// Failed, a signal exit included, #535) before its process exits, and a pause writes Paused
    /// before the pod goes. A pod that is gone or finished while the record still says Running was
    /// therefore not ended by the agent or its owner — the node, the kubelet or an eviction took it.
    /// </summary>
    public static PodCondition Classify(V1Pod? pod, DateTime now, TimeSpan stuckDeletion)
    {
        if (pod is null) return PodCondition.Lost;
        // The kubelet ended the pod for the node's sake — node-pressure eviction, a node shutdown —
        // whatever its containers report: an evicted agent can also show OOMKilled when the node,
        // not the session's own limit, ran out of memory.
        if (pod.Status?.Reason is "Evicted" or "Terminated" or "NodeShutdown" or "NodeLost" or "Shutdown")
            return PodCondition.Lost;
        var agent = pod.Status?.ContainerStatuses?.FirstOrDefault(c => c.Name == "agent");
        // Avoid an automatic restart loop under either node or session memory pressure.
        if (agent?.State?.Terminated?.Reason == "OOMKilled" || agent?.LastState?.Terminated?.Reason == "OOMKilled")
            return PodCondition.AgentFailure;
        if (pod.Metadata?.DeletionTimestamp is { } deleting)
            // A pod on a node that is gone stays in deletion until somebody force-deletes it.
            return now - DateTime.SpecifyKind(deleting, DateTimeKind.Utc) > stuckDeletion ? PodCondition.Lost : PodCondition.Healthy;
        if (pod.Status?.Phase is "Failed" or "Succeeded" or "Unknown") return PodCondition.Lost;
        // Session pods have no restarting sidecars; an agent container that terminated while the
        // phase still says Running is a pod on its way to Failed.
        if (agent?.State?.Terminated is not null) return PodCondition.Lost;
        return PodCondition.Healthy;
    }

    public static string OutOfMemoryReason(V1Pod? pod, string? ceiling, SessionRecord? record = null)
    {
        var limit = pod?.Spec?.Containers?.FirstOrDefault(c => c.Name == "agent")?.Resources?.Limits?
            .TryGetValue("memory", out var quantity) == true ? quantity.ToString() : null;
        const string prefix = "Ran out of memory";
        const string unknown = ". It is not clear whether the session or its node ran short. Resume it. If it happens again, raise the memory limit or ask your administrator to check the node.";
        var agent = pod?.Status?.ContainerStatuses?.FirstOrDefault(c => c.Name == "agent");
        var end = agent?.State?.Terminated?.Reason == "OOMKilled"
            ? agent.State.Terminated : agent?.LastState?.Terminated;
        // A resumed session keeps its row. Only the terminated container's lifetime identifies its samples.
        if (record?.MemorySampleAt is not { } at || record.MemorySample is not { Current: >= 0 } sample ||
            end?.StartedAt is not { } start || end.FinishedAt is not { } finish || at < start || at > finish)
            return prefix + unknown;

        var age = finish - at;
        // File includes tmpfs. Anonymous memory alone misses that and unreclaimable kernel allocations.
        if (sample is not { Anon: >= 0, Shmem: >= 0, Slab: >= 0 }) return prefix + unknown;
        decimal retained = (decimal)sample.Anon.Value + sample.Shmem.Value + sample.Slab.Value;
        if (retained > sample.Current) return prefix + unknown;

        static string GiB(decimal bytes) => bytes is > 0 and < 10737418.24m ? "<0.01"
            : FormattableString.Invariant($"{bytes / 1073741824m:0.##}");
        var configured = SessionResources.Parse(limit);
        var amount = configured is > 0 ? $"{GiB(retained)} of {GiB(configured.Value)}" : GiB(retained);
        var detail = $"{amount} GiB, {(long)age.TotalSeconds} s before it stopped";
        var reading = $"{prefix}. It used {detail}";
        var podLimit = pod?.Spec?.Resources?.Limits?.TryGetValue("memory", out var shared) == true
            ? SessionResources.Parse(shared.ToString()) : null;
        // The kernel rounds down to a page. A genuinely different or shared cap makes attribution unsafe.
        if (age > TimeSpan.FromSeconds(45) || configured is not { } cap || cap <= 0 ||
            sample.Limit is not > 0 || cap - sample.Limit.Value is < 0 or >= 65536 || podLimit <= cap)
            return reading + unknown;

        if (retained >= cap * 0.9m)
        {
            // Keep the existing action sentence so the stopped notice offers the limit editor.
            var likely = reading + ". The session probably reached its limit";
            if (SessionResources.Parse(ceiling) is { } most && cap >= most)
                return likely + ". Ask your administrator to raise the hub ceiling or give the agent smaller steps.";
            return likely + ". Increase the session's memory limit, then resume it.";
        }
        if (sample.Peak >= sample.Current && sample.Peak <= cap / 2 && sample.Oom == 0 && sample.Max == 0)
            return $"{prefix}, although it used only {detail}. The node was probably short of memory. Resume it. If it happens again, run fewer sessions at once, raise the session's memory request or add memory.";
        return reading + unknown;
    }

    /// <summary>What a session says whose delete stopped its pod and did not get further.</summary>
    public const string DeletionPending = "Session stopped; deletion pending. Retry delete to finish cleanup.";

    public static TimeSpan Delay(int attempts, SessionInterruptionOptions options)
    {
        var factor = Math.Pow(2, Math.Clamp(attempts - 1, 0, 20));
        var delay = TimeSpan.FromTicks((long)Math.Min(options.BaseDelay.Ticks * factor, options.MaxDelay.Ticks));
        return delay;
    }

    /// <summary>
    /// What the recovery pass does with one session: nothing, wait for its backoff, restart it,
    /// record the agent's own out-of-memory end, mark it recovered, or leave it paused.
    /// </summary>
    /// <param name="record">The session, read under its lock.</param>
    /// <param name="row">Its interruption, null when none is recorded.</param>
    public static RecoveryDecision Decide(SessionRecord record, SessionInterruption? row, PodCondition pod,
        DateTime now, SessionInterruptionOptions options, V1Pod? livePod = null)
    {
        if (record.Mode == SessionMode.Scheduled) return new(RecoveryAction.None);
        // A provider replacement (#529) holds the session; its own worker finishes or rolls back.
        if (record.ProviderSwitchPending) return new(RecoveryAction.None);
        // Read under the lock, so whoever was stopping it is gone.
        if (row?.State is SessionInterruption.Pausing or SessionInterruption.Deleting)
        {
            if (pod != PodCondition.Healthy) return new(RecoveryAction.FinishStop);
            if (livePod?.Metadata?.DeletionTimestamp is not null) return new(RecoveryAction.None);
            // It may have asked for the pod's removal, and the API server carries that out later. Counted from the first
            // pass that finds nobody at it, because a delete can take minutes before it gets to the pod.
            return row.LastAttemptAt is not { } seen ? new(RecoveryAction.WatchStop)
                : now - seen > Persistence.PostgresSessionStartMarker.Settled ? new(RecoveryAction.ForgetStop) : new(RecoveryAction.None);
        }
        var restarting = row?.State == SessionInterruption.Restarting;
        // Without a recorded interruption only an agent that said Running and never said it ended counts.
        if (!restarting && record.Status != SessionStatus.Running) return new(RecoveryAction.None);
        // The owner paused it meanwhile; the pause also forgets the interruption.
        if (record.Status == SessionStatus.Paused) return new(RecoveryAction.None);

        if (pod == PodCondition.AgentFailure) return new(RecoveryAction.AgentFailure, OutOfMemoryReason(livePod, options.MemoryCeiling, record));
        if (pod == PodCondition.Healthy)
        {
            // Back for good once the agent has said Running again and kept running for a while; a
            // node that keeps failing would otherwise reset the counter on every short-lived start.
            return restarting && record.Status == SessionStatus.Running && row!.LastAttemptAt is { } last
                && now - last >= options.StableAfter
                ? new(RecoveryAction.Recovered) : new(RecoveryAction.None);
        }

        if (!restarting)
        {
            // The pod rewrites the row at least every 30 seconds while it lives (scrollback), so
            // this is when the session was last heard from. A Running record whose pod vanished
            // long ago — removed by hand, a cluster that was rebuilt — is not brought back
            // unasked days later; it is left paused for its owner to decide.
            if (now - DateTime.SpecifyKind(record.UpdatedAt, DateTimeKind.Utc) > options.Window)
                return new(RecoveryAction.GiveUp,
                    $"The session stopped because the platform lost its pod more than {options.Window.TotalHours:0} h ago, which is too long ago to restart it automatically.");
            return options.MaxAttempts == 0
                ? new(RecoveryAction.GiveUp, "The session stopped because the platform lost its pod. Automatic restarts are switched off.")
                : new(RecoveryAction.Restart);
        }
        if (options.MaxAttempts == 0)
            return new(RecoveryAction.GiveUp, "The session stopped because of a problem in the cluster. Automatic restarts are switched off." +
                (string.IsNullOrWhiteSpace(row!.Reason) ? "" : $" Last error: {row.Reason}"));
        if (row!.Attempts >= options.MaxAttempts)
            return new(RecoveryAction.GiveUp,
                $"The session stopped because of a problem in the cluster, and {row.Attempts} automatic restart{(row.Attempts == 1 ? "" : "s")} did not bring it back." +
                (string.IsNullOrWhiteSpace(row.Reason) ? "" : $" Last error: {row.Reason}"));
        return row.NextAttemptAt is { } next && next > now ? new(RecoveryAction.Wait) : new(RecoveryAction.Restart);
    }
}
