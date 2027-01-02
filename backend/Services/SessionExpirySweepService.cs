using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>
/// Deletes sessions whose self-deletion deadline has passed (docs/session-expiry.md). Runs in
/// the backend rather than as a Kubernetes TTL because only the backend knows the deadline's
/// basis and owns everything a session consists of besides its pod.
/// </summary>
public sealed class SessionExpirySweepService(
    ISessionStore store,
    ISessionService sessions,
    ISessionExpiryLock locks,
    IEnumerable<INotifier> notifiers,
    ILogger<SessionExpirySweepService> logger) : BackgroundService
{
    public static readonly TimeSpan Interval = TimeSpan.FromSeconds(60);

    /// <summary>
    /// Per pass. A backlog larger than this (a long outage) is drained over several passes
    /// rather than in one, so a single failure cannot stall hundreds of deletions.
    /// </summary>
    public const int BatchSize = 50;

    public const string NotifierEvent = "session-expired";

    private DateTime? _reachableSince, _lastPass;

    /// <summary>
    /// One pass of the timer. Deletes nothing until the database has answered for
    /// <see cref="SessionActivity.ReportGrace"/> without a gap: during an outage no pod could report that its agent
    /// works, and the first pass afterwards would take every working session for an idle one.
    /// </summary>
    public async Task<int> PassAsync(DateTime now, CancellationToken ct)
    {
        // A process that stood still did not take reports either.
        if (_lastPass is { } last && now - last > 3 * Interval) _reachableSince = null;
        _lastPass = now;
        try
        {
            if (_reachableSince is { } since && now - since >= SessionActivity.ReportGrace) return await SweepOnceAsync(now, ct);
            await store.ListExpiredAsync(now, 1, ct);
            _reachableSince ??= now;
            return 0;
        }
        catch { _reachableSince = null; throw; }
    }

    public async Task<int> SweepOnceAsync(DateTime now, CancellationToken ct)
    {
        var deleted = 0;
        foreach (var candidate in await store.ListExpiredAsync(now, BatchSize, ct))
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                if (await TryExpireAsync(candidate, now, ct)) deleted++;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception exception)
            {
                // The row is still there; the next pass lists it again.
                logger.LogWarning(exception, "Expiring session {SessionId} failed; retrying next pass", candidate.Id);
            }
        }
        return deleted;
    }

    private async Task<bool> TryExpireAsync(SessionRecord candidate, DateTime now, CancellationToken ct)
    {
        // A chat reply is on its way into it. The order of the two is in SessionLease.
        await using var delivery = await locks.TryAcquireAsync(SessionLease.ChatDelivery(candidate.Id), ct);
        if (delivery is null) return false;
        await using var held = await locks.TryAcquireAsync(candidate.Id, ct);
        // Another replica is on it.
        if (held is null) return false;

        var current = await store.GetByIdAsync(candidate.Id, ct);
        if (current is null || !SessionExpiry.IsDue(current, now)) return false;

        // Some destinations die with the registry row; capture them without sending a notice yet.
        var expiryNotifiers = new List<INotifier>();
        foreach (var notifier in notifiers)
            expiryNotifiers.Add(notifier is ISessionExpiryNotifier prepared
                ? await prepared.PrepareExpiryAsync(current, ct)
                : notifier);

        // Re-read under the lock and as late as possible: between the listing and here the agent may
        // have started to work, somebody may have used the session or switched the deadline off.
        current = await store.GetByIdAsync(candidate.Id, ct);
        if (current is null || !SessionExpiry.IsDue(current, now)) return false;

        // The expiry sweep already holds the same lock as runtime maintenance; reacquiring it
        // through the public delete would refuse every expiry on a real backend.
        if (sessions is KubernetesSessionService cluster)
            await cluster.DeleteSessionCoreAsync(current.Owner, current.Id, ct);
        else
            await sessions.DeleteSessionAsync(current.Owner, current.Id, ct);
        logger.LogInformation("Deleted session {SessionId} of {Owner}: auto-delete after {Seconds}s from {Basis}",
            current.Id, current.Owner, current.AutoDeleteAfterSeconds, current.AutoDeleteFrom);

        var basis = current.AutoDeleteFrom == SessionExpiry.FromStart ? "its start" : "its last activity";
        var message = $"The session was deleted automatically after {Describe(current.AutoDeleteAfterSeconds ?? 0)} since {basis}.";
        // Every notifier catches its own failures, as in InternalController.NotifyAllAsync.
        await Task.WhenAll(expiryNotifiers.Select(n => n.NotifyAsync(current, NotifierEvent, message, ct)));
        return true;
    }

    public static string Describe(int seconds) => seconds switch
    {
        >= 86400 when seconds % 86400 == 0 => $"{seconds / 86400} d",
        >= 3600 when seconds % 3600 == 0 => $"{seconds / 3600} h",
        _ => $"{seconds / 60} min"
    };

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(Interval);
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await PassAsync(DateTime.UtcNow, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception exception)
            {
                logger.LogError(exception, "Session expiry sweep failed");
            }
        }
    }
}
