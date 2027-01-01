using AgentHub.Api.Agents;
using AgentHub.Api.Persistence;
using k8s;
using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>The cluster side of the interruption recovery, so the pass can be tested without one.</summary>
public interface ISessionRecoveryRuntime
{
    /// <summary>Every interactive or autonomous session's agent pod, by session id.</summary>
    Task<IReadOnlyDictionary<string, V1Pod>> ListAgentPodsAsync(CancellationToken ct = default);
    /// <summary>The pod as the API server has it now, not from its watch cache.</summary>
    Task<V1Pod?> ReadAgentPodAsync(string sessionId, CancellationToken ct = default);
    /// <summary>Removes what is left of a lost pod and waits until its name is free again.</summary>
    Task RemoveLostPodAsync(string sessionId, CancellationToken ct = default);
    /// <summary>Starts the session again from its saved state, the way Resume does. The caller holds the session's lock.</summary>
    Task RestartInterruptedAsync(SessionRecord record, CancellationToken ct = default);
}

public sealed partial class KubernetesSessionService : ISessionRecoveryRuntime
{
    public async Task<IReadOnlyDictionary<string, V1Pod>> ListAgentPodsAsync(CancellationToken ct = default)
    {
        // From the watch cache: this only picks the candidates, and each one is read again under its lock.
        var pods = await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace,
            labelSelector: $"{ComponentLabel}=agent", resourceVersion: "0", cancellationToken: ct);
        var byId = new Dictionary<string, V1Pod>();
        foreach (var pod in pods.Items)
            // A scheduled run's pod carries the same session label under a Job's generated name.
            if (pod.Metadata.Labels?.TryGetValue(SessionLabel, out var id) == true && pod.Metadata.Name == $"session-{id}")
                byId[id] = pod;
        return byId;
    }

    public Task<V1Pod?> ReadAgentPodAsync(string sessionId, CancellationToken ct = default)
        => TryReadPodAsync($"session-{sessionId}", ct);

    public async Task RemoveLostPodAsync(string sessionId, CancellationToken ct = default)
    {
        var name = $"session-{sessionId}";
        if (await TryReadPodAsync(name, ct) is null) return;
        // Grace 0: the containers of a lost pod are already dead, and a pod on a node that is gone
        // never confirms a graceful deletion — without force its name stays taken and the new pod
        // cannot be created.
        await EnsureLockKeptAsync(sessionId, ct);
        try { await _k8s.CoreV1.DeleteNamespacedPodAsync(name, _opts.Namespace, gracePeriodSeconds: 0, cancellationToken: ct); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return; }
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            while (await TryReadPodAsync(name, deadline.Token) is not null)
                await Task.Delay(500, deadline.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new TimeoutException($"The lost pod {name} is still being removed.");
        }
    }

    public async Task RestartInterruptedAsync(SessionRecord record, CancellationToken ct = default)
    {
        // A resume with no archive would start an empty conversation and then upload that over the
        // one the session had; the owner decides that, not a background pass. Not reachable is a
        // transient error and comes back as an exception, which the pass retries.
        if (_artifacts.IsConfigured &&
            await _artifacts.HeadAsync(AgentSessionResourceOrchestrator.NativeStateKey(Sanitize(record.Owner), record), ct) is null)
            throw new InvalidOperationException("No saved conversation was found to continue from.");
        await ResumeSessionCoreAsync(record.Owner, record.Id, ct, recovery: true);
    }
}

/// <summary>
/// Brings back sessions whose pod the platform lost while their agent ran — a node or cluster
/// restart, an eviction, a deleted pod (docs/session-interruption-recovery.md). Session pods run
/// with restartPolicy Never on purpose (an agent that exits must not be started again by the
/// kubelet), so nothing below the backend would.
/// </summary>
public sealed class SessionInterruptionRecoveryService(
    ISessionInterruptionStore interruptions,
    ISessionStore sessions,
    ISessionRecoveryRuntime runtime,
    ISessionExpiryLock locks,
    SessionInterruptionOptions options,
    ILogger<SessionInterruptionRecoveryService> logger,
    TimeProvider? clock = null, StartProblemMonitor? problems = null) : BackgroundService
{
    public static readonly TimeSpan Interval = TimeSpan.FromSeconds(30);
    /// <summary>
    /// The first pass after start. Not at once: after a whole-cluster restart the backend often
    /// comes up before object storage and the API server's watch cache, and a restart that finds
    /// no state archive leaves the session paused rather than retrying.
    /// </summary>
    public static readonly TimeSpan StartupDelay = TimeSpan.FromSeconds(20);

    private readonly TimeProvider _clock = clock ?? TimeProvider.System;

    public async Task<int> RunOnceAsync(CancellationToken ct)
    {
        var ids = await interruptions.ListCandidateIdsAsync(ct);
        var starts = await interruptions.ListOldStartsAsync(ct: ct);
        if (problems is null && ids.Count == 0 && starts.Count == 0) return 0;
        var pods = await runtime.ListAgentPodsAsync(ct);
        var rows = await interruptions.GetManyAsync(ids, ct);
        var acted = 0;
        await SessionMaintenance.ForEachAsync(ids, async id =>
        {
            var condition = SessionInterruptionPolicy.Classify(pods.GetValueOrDefault(id), Now, options.StuckDeletion);
            // The common case — a running session with a healthy pod and no interruption — costs no
            // lock and no further read.
            if (condition == PodCondition.Healthy && !rows.ContainsKey(id)) return;
            try
            {
                if (await ReconcileAsync(id, ct)) Interlocked.Increment(ref acted);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception exception) when (BackgroundPass.GoesOn(exception, ct))
            {
                logger.LogWarning(exception, "Interruption recovery of session {SessionId} failed; retrying next pass", id);
            }
        }, ct);
        foreach (var id in starts.Where(id => !pods.ContainsKey(id)))
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                if (await FailAbandonedStartAsync(id, ct)) acted++;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception exception) when (BackgroundPass.GoesOn(exception, ct))
            {
                logger.LogWarning(exception, "Checking the start of session {SessionId} failed; retrying next pass", id);
            }
        }
        if (problems is not null) await problems.ObserveAsync(pods, ct);
        return acted;
    }

    /// <summary>
    /// A start that ended without a word: the hub was restarted in the middle of it, or lost the session's lock
    /// or the cluster. Such a session says "starting" for ever and offers no Resume. It is only marked; nothing
    /// is started, because its owner was there and may not want it any more, and nothing is deleted.
    /// </summary>
    private async Task<bool> FailAbandonedStartAsync(string id, CancellationToken ct)
    {
        await using var held = await locks.TryAcquireAsync(id, ct);
        if (held is null) return false;
        // Again under the lock, and the pod from the API server itself: another replica may have started it since.
        if ((await interruptions.ListOldStartsAsync(id, ct)).Count == 0 || await runtime.ReadAgentPodAsync(id, ct) is not null) return false;
        await locks.EnsureKeptAsync(id, ct);
        if (!await sessions.FailStartAsync(id, AbandonedStart, ct)) return false;
        logger.LogInformation("Session {SessionId} was starting without a pod; marked as failed", id);
        return true;
    }

    public const string AbandonedStart =
        "The session did not start: it has no pod, for example because the hub was restarted at that moment. Resume it to try again.";

    private DateTime Now => _clock.GetUtcNow().UtcDateTime;

    private async Task<bool> ReconcileAsync(string id, CancellationToken ct)
    {
        // The same per-session lock pause, resume, delete and runtime maintenance hold: a second
        // replica, or the owner pressing Resume this moment, makes this pass skip the session.
        await using var held = await locks.TryAcquireAsync(id, ct);
        if (held is null) return false;
        // Re-read everything under the lock; the listing may be seconds old.
        var record = await sessions.GetByIdAsync(id, ct);
        if (record is null) return false;
        var row = await interruptions.GetAsync(id, ct);
        var pod = await runtime.ReadAgentPodAsync(id, ct);
        var condition = SessionInterruptionPolicy.Classify(pod, Now, options.StuckDeletion);
        var decision = SessionInterruptionPolicy.Decide(record, row, condition, Now, options, pod);
        switch (decision.Action)
        {
            case RecoveryAction.None:
            case RecoveryAction.Wait:
                if (row?.State == SessionInterruption.Restarting && record.Status == SessionStatus.Paused)
                    await interruptions.DeleteAsync(id, ct);
                return false;
            case RecoveryAction.Recovered:
                await interruptions.DeleteAsync(id, ct);
                logger.LogInformation("Session {SessionId} is running again after an interruption ({Attempts} restart(s))", id, row?.Attempts);
                return true;
            case RecoveryAction.AgentFailure:
                await interruptions.DeleteAsync(id, ct);
                await sessions.SetFailureReasonAsync(id, decision.Reason, true, ct);
                logger.LogInformation("Session {SessionId} ended on its own (out of memory); not restarted", id);
                return true;
            case RecoveryAction.WatchStop:
                await interruptions.UpsertAsync(row! with { LastAttemptAt = Now }, ct);
                return false;
            case RecoveryAction.ForgetStop:
                // It ended before it asked for the pod's removal: the session simply runs on.
                await interruptions.DeleteAsync(id, ct);
                return false;
            case RecoveryAction.FinishStop:
                await FinishStopAsync(record, row!, ct);
                return true;
            case RecoveryAction.GiveUp:
                await GiveUpAsync(record, row, decision.Reason!, ct);
                return true;
            case RecoveryAction.Restart:
                await RestartAsync(record, row, ct);
                return true;
            default:
                return false;
        }
    }

    /// <summary>The session's pod is gone because its owner wanted that. Only the status is written that the pause or
    /// delete did not get to; what a delete still has to remove, the next delete removes.</summary>
    private async Task FinishStopAsync(SessionRecord record, SessionInterruption row, CancellationToken ct)
    {
        await locks.EnsureKeptAsync(record.Id, ct);
        if (record.Status is SessionStatus.Running or SessionStatus.Pending)
        {
            if (row.State == SessionInterruption.Deleting)
                await sessions.SetFailureReasonAsync(record.Id, SessionInterruptionPolicy.DeletionPending, true, ct);
            else await sessions.UpdateStatusAsync(record.Id, SessionStatus.Paused, ct);
            await sessions.SetQuestionPendingAsync(record.Id, false, ct);
            await sessions.SetQuestionDialogAsync(record.Id, false, null, ct);
            logger.LogInformation("Session {SessionId} was stopped by its owner ({State}); not restarted", record.Id, row.State);
        }
        await interruptions.DeleteAsync(record.Id, ct);
    }

    private async Task RestartAsync(SessionRecord record, SessionInterruption? row, CancellationToken ct)
    {
        var now = Now;
        var attempts = (row?.Attempts ?? 0) + 1;
        // Recorded before the attempt: a backend that dies in the middle of it must still count it,
        // or a restart that kills the backend (a node that falls over again) would loop forever.
        var next = new SessionInterruption(record.Id, SessionInterruption.Restarting, attempts,
            row?.InterruptedAt ?? now, now, now + SessionInterruptionPolicy.Delay(attempts, options), row?.Reason);
        await interruptions.UpsertAsync(next, ct);
        logger.LogInformation("Restarting session {SessionId} of {Owner} after an interruption (attempt {Attempt} of {Max})",
            record.Id, record.Owner, attempts, options.MaxAttempts);
        try
        {
            await runtime.RemoveLostPodAsync(record.Id, ct);
            await runtime.RestartInterruptedAsync(record, ct);
        }
        catch (Exception exception) when (IsRefusal(exception))
        {
            // The hub itself refuses this start — a usage limit, an agent no longer allowed, no
            // saved conversation. Retrying cannot change that; the owner can.
            await GiveUpAsync(record, next, $"The session stopped because of a problem in the cluster, and it could not be restarted: {exception.Message}", ct);
        }
        catch (Exception exception) when (exception is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            // The owner reads this. Any other text can name internal addresses; it is in the log.
            await interruptions.UpsertAsync(next with { Reason = exception switch
            {
                k8s.Autorest.HttpOperationException refusal => "The cluster refused the request: " + KubernetesRefusal.Describe(refusal),
                Models.ProjectDeletingException or SessionLockLostException => SessionStartupFailure.Redact(exception.Message),
                _ when KubernetesSessionService.ClusterFailed(exception) => "The session was not started: " + KubernetesSessionService.ClusterReason(exception),
                _ => "The session was not started because of an internal error. An administrator finds the details in the hub's log.",
            } }, ct);
            logger.LogWarning(exception, "Restart of session {SessionId} after an interruption failed (attempt {Attempt})", record.Id, attempts);
        }
    }

    // Not a project deleted while the session was being restarted: the next pass reads the session without it.
    private static bool IsRefusal(Exception exception)
        => exception is not (Models.ProjectDeletingException or SessionLockLostException) && exception is InvalidOperationException or ArgumentException or AgentNotAllowedException;

    private async Task GiveUpAsync(SessionRecord record, SessionInterruption? row, string reason, CancellationToken ct)
    {
        // Paused, not Failed: nothing about the session itself is wrong, its state is kept, and
        // Paused is what offers the one-click Resume.
        try { await runtime.RemoveLostPodAsync(record.Id, ct); }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogWarning(exception, "Removing the lost pod of session {SessionId} failed", record.Id);
        }
        await sessions.UpdateStatusAsync(record.Id, SessionStatus.Paused, ct);
        await sessions.SetFailureReasonAsync(record.Id, null, false, ct);
        await sessions.SetQuestionPendingAsync(record.Id, false, ct);
        await sessions.SetQuestionDialogAsync(record.Id, false, null, ct);
        var now = Now;
        await interruptions.UpsertAsync(new SessionInterruption(record.Id, SessionInterruption.GaveUp, row?.Attempts ?? 0,
            row?.InterruptedAt ?? now, row?.LastAttemptAt, null, SessionStartupFailure.Redact(reason)), ct);
        // Not the reason itself: it can quote the cluster's or a tool's answer, and the owner's page has it.
        logger.LogWarning("Session {SessionId} of {Owner} left paused after an interruption and {Attempts} restart(s); the reason is stored with the session",
            record.Id, record.Owner, row?.Attempts ?? 0);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try { await Task.Delay(StartupDelay, _clock, stoppingToken); }
        catch (OperationCanceledException) { return; }
        using var timer = new PeriodicTimer(Interval, _clock);
        do
        {
            try
            {
                await RunOnceAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception exception) when (BackgroundPass.GoesOn(exception, stoppingToken))
            {
                logger.LogError(exception, "Session interruption recovery pass failed");
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
