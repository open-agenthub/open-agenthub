using System.Net;
using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using AgentHub.Api.Persistence;
using AgentHub.Api.Storage;

namespace AgentHub.Api.Browser;

public sealed class KubernetesBrowserService : IBrowserService
{
    private static readonly TimeSpan StateUrlTtl = TimeSpan.FromMinutes(15);
    private readonly IBrowserLeaseStore _leases;
    private readonly ISessionStore _sessions;
    private readonly IArtifactStore _artifacts;
    private readonly IBrowserClusterClient _cluster;
    private readonly IBrowserRuntimeClient _runtime;
    private readonly ILogger<KubernetesBrowserService> _log;
    private readonly IBrowserSessionLock _sessionLock;
    private readonly IAgentPodIdentityResolver? _pods;
    private readonly RunBlocks? _blocks;
    private readonly BrowserOptions _options;
    private readonly string _namespace;
    private readonly string _controlNamespace;
    private readonly string _callbackBaseUrl;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _sessionLocks = new();

    public KubernetesBrowserService(IConfiguration configuration, IBrowserLeaseStore leases,
        ISessionStore sessions, IArtifactStore artifacts, IBrowserClusterClient cluster,
        IBrowserRuntimeClient runtime, IBrowserSessionLock sessionLock, ILogger<KubernetesBrowserService> log,
        IAgentPodIdentityResolver? pods = null, RunBlocks? blocks = null)
    {
        _leases = leases;
        _sessions = sessions;
        _artifacts = artifacts;
        _cluster = cluster;
        _runtime = runtime;
        _log = log;
        _sessionLock = sessionLock;
        _pods = pods;
        _blocks = blocks;
        _options = configuration.GetSection("Browser").Get<BrowserOptions>() ?? new BrowserOptions();
        _namespace = configuration["AgentHub:Namespace"] ?? "agenthub-sessions";
        _controlNamespace = configuration["AgentHub:ControlNamespace"] ?? "agenthub";
        _callbackBaseUrl = (configuration["AgentHub:CallbackBaseUrl"] ??
            "http://agenthub-backend.agenthub.svc.cluster.local").TrimEnd('/');
    }

    public async Task<BrowserConnection> EnsureAsync(
        BrowserCaller caller, IPAddress agentPodIp, CancellationToken ct = default)
    {
        var session = caller.Session;
        if (!_options.Enabled)
            throw new BrowserStartException(BrowserStartException.Disabled, "Integrated browsers are disabled.");
        var scheduled = session.Mode == Models.SessionMode.Scheduled;
        if (scheduled && !_options.AllowsRunsOf(session))
            throw new BrowserStartException(BrowserStartException.Disabled, "This routine may not use the browser.");

        var gate = _sessionLocks.GetOrAdd(session.Id, _ => new SemaphoreSlim(1, 1));
        BrowserLease lease;
        await gate.WaitAsync(ct);
        try
        {
            await using var distributedLock = await LockForStartAsync(session.Id, ct);
            // Read again under the lock: a request that waited for it may belong to a run that has ended meanwhile, and its
            // address may be the next run's. So it has to be the run that was authorized, not just any.
            var run = !scheduled ? null : await _pods!.FindRunAsync(session.Id, agentPodIp, session.CallbackToken, ct);
            if (scheduled && run?.Is(caller.Run) != true)
                throw new BrowserStartException(BrowserStartException.NotCurrentRun, "This is not the routine's current run.");
            if (run is not null && await IsRunBlockedAsync(session.Id, run.JobUid, ct))
                throw new BrowserStartException(BrowserStartException.RunBlocked, "This run is blocked. It gets no browser any more.");
            var existing = await _leases.GetBySessionAsync(session.Id, ct);
            // The caller is the current run, so whatever another run or an earlier pod left behind goes.
            if (run is not null && existing is not null && !run.Owns(existing))
                existing = existing with { Phase = BrowserPhase.Stopping };
            if (existing is { Phase: BrowserPhase.Running, PodIp: not null })
            {
                // The lease says Running whatever has happened to the pod since. Handing out its
                // recorded address after the pod was evicted or its browser exited gave the agent
                // an endpoint nobody answers, on every start, until someone stopped the browser
                // by hand (#240).
                var pod = await _cluster.GetAsync(_namespace, session.Id, ct);
                if (PodServes(pod, existing) && pod!.Ready)
                {
                    if (pod.PodIp != existing.PodIp)
                        await _leases.SetRunningAsync(existing.LeaseId, pod.PodIp!, ct);
                    return Connection(existing with { PodIp = pod.PodIp });
                }
                if (!PodServes(pod, existing))
                {
                    _log.LogWarning("Browser pod for session {SessionId} is gone; replacing it", session.Id);
                    existing = existing with { Phase = BrowserPhase.Failed };
                }
            }
            if (existing?.Phase is BrowserPhase.Failed or BrowserPhase.Stopping)
            {
                if (scheduled) await _leases.SetStoppingAsync(existing.LeaseId, ct);
                if (!await _cluster.DeleteAsync(_namespace, session.Id, ct) && scheduled)
                    throw new BrowserStartException(BrowserStartException.PreviousStopping,
                        "The previous browser of this routine is still stopping. Try again later.");
                await _leases.DeleteAsync(existing.LeaseId, ct);
                existing = null;
            }

            if (existing is null)
            {
                var rawToken = RandomToken();
                lease = BrowserLease.Pending(session.Id, RandomId(), HashToken(rawToken)) with
                    { RunUid = run?.JobUid, AgentPodUid = run?.PodUid };
                if (run is null ? await _leases.TryCreateAsync(lease, ct)
                    : await _leases.TryCreateForRunAsync(lease, _options.Scheduled.MaxRunning, ct))
                {
                    var resources = BrowserPodSpecFactory.Build(session, lease, new BrowserPodContext
                    {
                        Namespace = _namespace,
                        ControlNamespace = _controlNamespace,
                        // Without an address the supervisor neither restores nor saves anything.
                        CallbackUrl = run is not null ? "" : $"{_callbackBaseUrl}/internal/browser-leases/{lease.LeaseId}/state",
                        PreparationUrl = $"{_callbackBaseUrl}/internal/browser-leases/{lease.LeaseId}/state/values",
                        Run = run,
                        LeaseToken = rawToken,
                        AgentPodIp = agentPodIp,
                        Options = _options
                    });
                    try
                    {
                        await _cluster.CreateAsync(resources, ct);
                    }
                    catch (OperationCanceledException)
                    {
                        if (await CanCleanCreateAsync(lease)) await CleanupCancelledAsync(lease);
                        throw;
                    }
                    catch
                    {
                        if (await CanCleanCreateAsync(lease)) await FailAndCleanAsync(lease, "startup_timeout", CancellationToken.None);
                        throw;
                    }
                }
                else
                {
                    lease = existing = await _leases.GetBySessionAsync(session.Id, ct)
                        ?? throw new InvalidOperationException("Browser lease creation raced without a winner.");
                }
            }
            else
            {
                lease = existing;
            }
            // Adoption starts another full readiness wait. Refresh under the same lock as
            // the sweep, without replacing a pod that may already be serving the session.
            if (existing?.Phase == BrowserPhase.Pending)
                await _leases.RefreshPendingAsync(lease.LeaseId, ct);
        }
        finally
        {
            gate.Release();
        }

        try
        {
            var deadline = DateTime.UtcNow.AddSeconds(_options.StartupTimeoutSeconds);
            while (DateTime.UtcNow < deadline)
            {
                ct.ThrowIfCancellationRequested();
                await RequireStartingLeaseAsync(lease, ct);
                // Readiness I/O and the delay must not occupy the advisory-lock pool. A stop
                // may replace this generation while GetAsync is in flight; commit under the lock.
                var pod = await _cluster.GetAsync(_namespace, session.Id, ct);
                if (pod?.FailureCode is { } failure)
                {
                    await FinishStartupAsync(lease, () => FailAndCleanAsync(lease, failure, CancellationToken.None), ct);
                    throw new BrowserStartException(failure, $"Browser startup failed: {failure}.");
                }
                if (pod is not null && !string.Equals(pod.LeaseId, lease.LeaseId, StringComparison.Ordinal))
                {
                    await FinishStartupAsync(lease, () => FailAndCleanAsync(lease, "lease_conflict", CancellationToken.None), ct);
                    throw new BrowserStartException("lease_conflict", "Browser pod belongs to a different lease generation.");
                }
                if (pod is { Ready: true, PodIp: not null })
                {
                    await FinishStartupAsync(lease, () => _leases.SetRunningAsync(lease.LeaseId, pod.PodIp, ct), ct);
                    return Connection(lease with { Phase = BrowserPhase.Running, PodIp = pod.PodIp });
                }
                await Task.Delay(TimeSpan.FromMilliseconds(250), ct);
            }

            await FinishStartupAsync(lease, () => FailAndCleanAsync(lease, "startup_timeout", CancellationToken.None), ct);
            throw new TimeoutException("Browser did not become ready before the startup timeout.");
        }
        catch (OperationCanceledException)
        {
            // Cancellation of an old waiter must never delete a newer start's pod by session name.
            await FinishStartupAsync(lease, () => CleanupCancelledAsync(lease), CancellationToken.None,
                ignoreSuperseded: true);
            throw;
        }
    }

    private async Task RequireStartingLeaseAsync(BrowserLease lease, CancellationToken ct)
    {
        var current = await _leases.GetBySessionAsync(lease.SessionId, ct);
        if (current is null || current.LeaseId != lease.LeaseId ||
            current.Phase is not (BrowserPhase.Pending or BrowserPhase.Running))
            throw new InvalidOperationException("Browser start was stopped or superseded by another start.");
    }

    private async Task FinishStartupAsync(BrowserLease lease, Func<Task> finish, CancellationToken ct,
        bool ignoreSuperseded = false)
    {
        var gate = _sessionLocks.GetOrAdd(lease.SessionId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        try
        {
            await using var distributedLock = await _sessionLock.AcquireAsync(lease.SessionId, ct);
            if (ignoreSuperseded)
            {
                var current = await _leases.GetBySessionAsync(lease.SessionId, ct);
                if (current is null || current.LeaseId != lease.LeaseId || current.Phase != BrowserPhase.Pending) return;
            }
            else await RequireStartingLeaseAsync(lease, ct);
            await finish();
        }
        finally { gate.Release(); }
    }

    public async Task<BrowserSummary> GetSummaryAsync(
        string sessionId, CancellationToken ct = default) =>
        await GetSummaryAsync(await _leases.GetBySessionAsync(sessionId, ct), ct);

    public async Task<BrowserSummary> GetSummaryAsync(BrowserLease? lease, CancellationToken ct = default)
    {
        if (lease is { Phase: BrowserPhase.Running } && !await PodServesAsync(lease, ct))
        {
            // A run's lease is only stored as failed once its pod is confirmed gone, because it counts until then.
            // This one may still be stopping; the reconciler finds out.
            if (lease.RunUid is null) await _leases.SetFailedAsync(lease.LeaseId, PodGone, ct);
            lease = lease with { Phase = BrowserPhase.Failed, FailureCode = PodGone };
        }
        return lease?.ToSummary(_options.ScreenWidth, _options.ScreenHeight)
            ?? new BrowserSummary(BrowserPhase.Stopped, _options.ScreenWidth, _options.ScreenHeight);
    }

    // Reported once a Running browser's pod has ended, is being deleted, is missing or belongs to
    // another lease generation. browser_start replaces such a pod.
    public const string PodGone = "pod_gone";

    // Whether the pod can still be this lease's browser. Alive but not ready (a readiness blip)
    // still is; ended, deleted, missing or relabelled never will be again.
    internal static bool PodServes(BrowserPodSnapshot? pod, BrowserLease lease) =>
        pod is { Gone: false, FailureCode: null } &&
        string.Equals(pod.LeaseId, lease.LeaseId, StringComparison.Ordinal);

    // Status is also read for every session view and browser proxy request; an API server that
    // does not answer leaves the lease as recorded rather than failing those.
    private async Task<bool> PodServesAsync(BrowserLease lease, CancellationToken ct)
    {
        try { return PodServes(await _cluster.GetAsync(_namespace, lease.SessionId, ct), lease); }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            _log.LogWarning(error, "Browser pod check for session {SessionId} failed", lease.SessionId);
            return true;
        }
    }

    public async Task<IReadOnlyDictionary<string, BrowserSummary>> GetSummariesAsync(
        IReadOnlyCollection<string> sessionIds, CancellationToken ct = default)
    {
        var leases = await _leases.ListBySessionsAsync(sessionIds, ct);
        return sessionIds.Distinct(StringComparer.Ordinal).ToDictionary(
            id => id,
            id => leases.TryGetValue(id, out var lease)
                ? lease.ToSummary(_options.ScreenWidth, _options.ScreenHeight)
                : new BrowserSummary(BrowserPhase.Stopped, _options.ScreenWidth, _options.ScreenHeight),
            StringComparer.Ordinal);
    }

    public async Task<BrowserConnection?> GetConnectionAsync(
        string sessionId, CancellationToken ct = default)
    {
        var lease = await _leases.GetBySessionAsync(sessionId, ct);
        return lease is { Phase: BrowserPhase.Running, PodIp: not null }
            ? Connection(lease) : null;
    }

    public async Task ResizeAsync(
        string sessionId, BrowserViewport viewport, CancellationToken ct = default)
    {
        var lease = await _leases.GetBySessionAsync(sessionId, ct);
        if (lease is not { Phase: BrowserPhase.Running, PodIp: not null })
            throw new InvalidOperationException("Browser is not running.");
        await _runtime.ResizeAsync(new BrowserTarget(lease.PodIp, lease.TokenHash), viewport, ct);
    }

    // Only a stop holds the lock for long: up to 55 seconds, and a database command waits 30. So the reconciler or another
    // hub is stopping the previous browser. Without this the agent got an unexplained error instead of that.
    private async Task<IAsyncDisposable> LockForStartAsync(string sessionId, CancellationToken ct)
    {
        try { return await _sessionLock.AcquireForStartAsync(sessionId, ct); }
        catch (DatabaseBusyException error) when (error.InnerException is OperationCanceledException)
        {
            throw new BrowserStartException(BrowserStartException.PreviousStopping, "The previous browser is still stopping. Try again in a minute.");
        }
    }

    public Task StopAsync(string sessionId, CancellationToken ct = default) => StopAsync(sessionId, null, ct);

    public async Task<BrowserLease?> RunLeaseAsync(string sessionId, ScheduledRun run, CancellationToken ct = default) =>
        await _leases.GetBySessionAsync(sessionId, ct) is { } lease && run.Owns(lease) ? lease : null;

    public async Task<bool> IsRunBlockedAsync(string sessionId, string run, CancellationToken ct = default) =>
        _blocks is not null && await _blocks.GetAsync(sessionId, run, ct) is not null;

    public async Task BlockRunAsync(BrowserCaller caller, IPAddress agentPodIp, string reason, CancellationToken ct = default)
    {
        var id = caller.Session.Id;
        var gate = _sessionLocks.GetOrAdd(id, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        try
        {
            // The lock of a start: one that is under way either sees the block or has its lease stopped below. The run is
            // read again for the same reason as there, or a late call would block the next run.
            await using var distributedLock = await LockForStartAsync(id, ct);
            var run = await _pods!.FindRunAsync(id, agentPodIp, caller.Session.CallbackToken, ct);
            if (run?.Is(caller.Run) != true || !await _blocks!.SetAsync(id, run.JobUid, reason, ct))
                throw new BrowserStartException(BrowserStartException.NotCurrentRun, "This is not the routine's current run.");
        }
        finally { gate.Release(); }
        try
        {
            // Stored is what counts. An agent that stops waiting must not keep the browser open.
            if (await RunLeaseAsync(id, caller.Run!, CancellationToken.None) is { } lease)
                await StopLeaseAsync(id, lease.LeaseId, CancellationToken.None);
        }
        catch (Exception error)
        {
            _log.LogWarning(error, "The browser of a blocked run of session {SessionId} was not stopped; the reconciler does it", id);
        }
    }

    public Task StopLeaseAsync(string sessionId, string leaseId, CancellationToken ct = default) => StopAsync(sessionId, leaseId, ct);

    private async Task StopAsync(string sessionId, string? only, CancellationToken ct)
    {
        var gate = _sessionLocks.GetOrAdd(sessionId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        try
        {
            await using var distributedLock = await _sessionLock.AcquireForStopAsync(sessionId, ct);
            var lease = await _leases.GetBySessionAsync(sessionId, ct);
            if (only is not null && lease?.LeaseId != only) return;
            if (lease is not null) await _leases.SetStoppingAsync(lease.LeaseId, ct);
            var gone = await _cluster.DeleteAsync(_namespace, sessionId, ct);
            // The lease of a run stays with a pod that does not stop: it counts, and the reconciler tries again.
            if (lease is not null && (gone || lease.RunUid is null)) await _leases.DeleteAsync(lease.LeaseId, ct);
        }
        finally
        {
            gate.Release();
        }
    }

    public async Task<SessionRecord?> LeaseSessionAsync(string leaseId, string token, CancellationToken ct, bool prepare = false)
    {
        if (string.IsNullOrEmpty(token) || token.Length > 512) return null;
        var lease = await _leases.GetByLeaseAsync(leaseId, ct);
        if (lease is null || (!prepare && lease.RunUid is not null)) return null;
        var supplied = HashToken(token);
        if (supplied.Length != lease.TokenHash.Length ||
            !CryptographicOperations.FixedTimeEquals(supplied, lease.TokenHash))
            return null;

        var session = await _sessions.GetByIdAsync(lease.SessionId, ct);
        if (lease.RunUid is not null && session?.Mode != AgentHub.Api.Models.SessionMode.Scheduled) return null;
        return session;
    }

    public async Task<BrowserStateUrls?> MintStateUrlsAsync(
        string leaseId, string token, CancellationToken ct = default)
    {
        var session = await LeaseSessionAsync(leaseId, token, ct);
        if (session is null) return null;
        var key = IArtifactStore.BrowserCookiesKey(SanitizeOwner(session.Owner), session.Id);
        return new BrowserStateUrls(
            _artifacts.PresignGet(key, StateUrlTtl),
            _artifacts.PresignPut(key, StateUrlTtl));
    }

    public Task DeleteStateAsync(SessionRecord session, CancellationToken ct = default) =>
        _artifacts.DeleteAsync(IArtifactStore.BrowserCookiesKey(
            SanitizeOwner(session.Owner), session.Id), ct);

    // A CREATE may outlive its lock connection. Cleanup deletes by session name, so a late
    // failure must not remove a browser another replica adopted or replaced.
    private async Task<bool> CanCleanCreateAsync(BrowserLease lease)
    {
        try
        {
            if (!await _sessionLock.ConfirmAsync(lease.SessionId)) return false;
            var current = await _leases.GetBySessionAsync(lease.SessionId, CancellationToken.None);
            return current is { Phase: BrowserPhase.Pending } && current.LeaseId == lease.LeaseId;
        }
        catch (Exception error) when (error is DatabaseBusyException or Npgsql.NpgsqlException or TimeoutException
            or OperationCanceledException or IOException or InvalidOperationException)
        {
            // Preserve the original create error. The reconciler can retry with a fresh view.
            _log.LogWarning("Browser cleanup deferred after {Failure}", error.GetType().Name);
            return false;
        }
    }

    private async Task CleanupCancelledAsync(BrowserLease lease)
    {
        using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var gone = lease.RunUid is null;
        try { gone |= await _cluster.DeleteAsync(_namespace, lease.SessionId, cleanup.Token); }
        finally
        {
            if (gone) await _leases.DeleteAsync(lease.LeaseId, CancellationToken.None);
            else await _leases.SetStoppingAsync(lease.LeaseId, CancellationToken.None);
        }
    }

    private async Task FailAndCleanAsync(BrowserLease lease, string failure, CancellationToken ct)
    {
        using var cleanup = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cleanup.CancelAfter(TimeSpan.FromSeconds(60));
        var gone = lease.RunUid is null;
        try { gone |= await _cluster.DeleteAsync(_namespace, lease.SessionId, cleanup.Token); }
        finally
        {
            if (gone) await _leases.SetFailedAsync(lease.LeaseId, failure, CancellationToken.None);
            else await _leases.SetStoppingAsync(lease.LeaseId, CancellationToken.None);
        }
        _log.LogWarning("Browser startup for session {SessionId} failed with {Failure}",
            lease.SessionId, failure);
    }

    private BrowserConnection Connection(BrowserLease lease) => new(
        lease.ToSummary(_options.ScreenWidth, _options.ScreenHeight),
        $"http://{lease.PodIp}:9222", new(lease.PodIp!, lease.TokenHash), lease.LeaseId);

    private static byte[] HashToken(string token) =>
        SHA256.HashData(Encoding.UTF8.GetBytes(token));
    private static string RandomToken() =>
        Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
    private static string RandomId() =>
        Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
    private static string SanitizeOwner(string owner)
    {
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(owner)))[..16]
            .ToLowerInvariant();
        return $"u-{hash}";
    }
}