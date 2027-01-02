using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Browser;

public sealed class BrowserReconcileService(
    IConfiguration configuration,
    IBrowserLeaseStore leases,
    ISessionStore sessions,
    IBrowserClusterClient cluster,
    IBrowserService browsers,
    IBrowserSessionLock sessionLock,
    IAgentPodIdentityResolver pods,
    ILogger<BrowserReconcileService> log) : BackgroundService
{
    private readonly string _namespace = configuration["AgentHub:Namespace"] ?? "agenthub-sessions";
    private readonly BrowserOptions _options = configuration.GetSection("Browser").Get<BrowserOptions>() ?? new();

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Runs every minute, because a killed run sends no last report and its browser holds a place in the limit.
        for (var minute = 0; !stoppingToken.IsCancellationRequested; minute++)
        {
            try
            {
                await ReconcileRunsAsync(stoppingToken);
                if (minute % 5 == 0) await ReconcileAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception error) { log.LogError(error, "Browser reconciliation failed"); }
            await Task.Delay(TimeSpan.FromMinutes(1), stoppingToken);
        }
    }

    /// <summary>Stops the browsers of runs that have ended, or that may not have one any more.</summary>
    public async Task ReconcileRunsAsync(CancellationToken ct)
    {
        foreach (var lease in (await leases.ListAsync(ct)).Where(lease => lease.RunUid is not null))
        {
            try
            {
                if (lease.Phase != BrowserPhase.Stopping
                    && await sessions.GetByIdAsync(lease.SessionId, ct) is { } session && _options.AllowsRunsOf(session)
                    && !await browsers.IsRunBlockedAsync(lease.SessionId, lease.RunUid!, ct)
                    && await pods.IsRunLiveAsync(lease.SessionId, new(lease.RunUid!, lease.AgentPodUid!), ct)) continue;
                // By lease: since it was listed, a new run may have started its own.
                await browsers.StopLeaseAsync(lease.SessionId, lease.LeaseId, ct);
            }
            // An API server that does not answer says nothing about the run. The others are still looked at.
            catch (Exception error) when (!ct.IsCancellationRequested)
            {
                log.LogWarning(error, "The browser of a scheduled run of session {SessionId} was not checked", lease.SessionId);
            }
        }
    }

    public async Task ReconcileAsync(CancellationToken ct)
    {
        var currentLeases = await leases.ListAsync(ct);
        foreach (var lease in currentLeases)
        {
            var session = await sessions.GetByIdAsync(lease.SessionId, ct);
            if (lease.RunUid is not null && (session is null || lease.Phase == BrowserPhase.Stopping)) continue;
            // The status of a scheduled session is its last run's; ReconcileRunsAsync asks for the run itself.
            var sessionIsLive = lease.RunUid is not null || session is not null &&
                session.Status is SessionStatus.Pending or SessionStatus.Running;
            if (!sessionIsLive || lease.Phase == BrowserPhase.Stopping)
            {
                await browsers.StopAsync(lease.SessionId, ct);
                continue;
            }

            await using var distributedLock = await sessionLock.AcquireAsync(lease.SessionId, ct);
            var currentLease = await leases.GetBySessionAsync(lease.SessionId, ct);
            if (currentLease?.LeaseId != lease.LeaseId || currentLease.Phase != lease.Phase) continue;

            var pod = await cluster.GetAsync(_namespace, lease.SessionId, ct);
            if (pod is not null && !string.Equals(pod.LeaseId, lease.LeaseId, StringComparison.Ordinal))
            {
                await FailAsync(lease, "lease_conflict", ct);
                continue;
            }
            if (lease.Phase == BrowserPhase.Failed)
            {
                await cluster.DeleteAsync(_namespace, lease.SessionId, ct);
            }
            else if (pod is null || pod.Gone)
            {
                // A Running lease's pod that ended or vanished is not a startup that timed out:
                // the session list shows pod_gone, and browser_start replaces it.
                await FailAsync(lease,
                    lease.Phase == BrowserPhase.Running ? KubernetesBrowserService.PodGone : "startup_timeout", ct);
            }
            else if (pod.FailureCode is { } failure)
            {
                await FailAsync(lease, failure, ct);
            }
            else if (lease.Phase == BrowserPhase.Pending && pod is { Ready: true, PodIp: not null })
            {
                await leases.SetRunningAsync(lease.LeaseId, pod.PodIp, ct);
            }
            // A waiter may have adopted this generation since we listed it. Only a start
            // refreshes a Pending lease, so ordinary status reads cannot postpone cleanup.
            else if (currentLease.Phase == BrowserPhase.Pending &&
                DateTime.UtcNow - currentLease.UpdatedAt > TimeSpan.FromSeconds(_options.StartupTimeoutSeconds) + TimeSpan.FromMinutes(5))
            {
                await FailAsync(currentLease, "startup_timeout", ct);
            }
        }

        foreach (var sessionId in await cluster.ListSessionIdsAsync(_namespace, ct))
        {
            await using var distributedLock = await sessionLock.AcquireAsync(sessionId, ct);
            var currentLease = await leases.GetBySessionAsync(sessionId, ct);
            var currentSession = await sessions.GetByIdAsync(sessionId, ct);
            if (currentLease is null || currentSession is null || currentLease.RunUid is null &&
                currentSession.Status is not (SessionStatus.Pending or SessionStatus.Running))
                await cluster.DeleteAsync(_namespace, sessionId, ct);
        }
    }

    private async Task FailAsync(BrowserLease lease, string failure, CancellationToken ct)
    {
        var gone = await cluster.DeleteAsync(_namespace, lease.SessionId, ct);
        if (gone || lease.RunUid is null) await leases.SetFailedAsync(lease.LeaseId, failure, ct);
        else await leases.SetStoppingAsync(lease.LeaseId, ct);
    }
}