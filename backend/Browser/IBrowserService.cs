using System.Net;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Browser;

public interface IBrowserService
{
    Task<BrowserConnection> EnsureAsync(BrowserCaller caller, IPAddress agentPodIp, CancellationToken ct = default);
    Task<BrowserSummary> GetSummaryAsync(string sessionId, CancellationToken ct = default);
    /// <summary>For exactly this lease, whatever the session has by now.</summary>
    Task<BrowserSummary> GetSummaryAsync(BrowserLease? lease, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, BrowserSummary>> GetSummariesAsync(
        IReadOnlyCollection<string> sessionIds, CancellationToken ct = default);
    Task<BrowserConnection?> GetConnectionAsync(string sessionId, CancellationToken ct = default);
    Task ResizeAsync(string sessionId, BrowserViewport viewport, CancellationToken ct = default);
    Task StopAsync(string sessionId, CancellationToken ct = default);
    /// <summary>The lease of exactly this run and pod, or null when the session's browser is another's.</summary>
    Task<BrowserLease?> RunLeaseAsync(string sessionId, ScheduledRun run, CancellationToken ct = default);
    /// <summary>Stops the browser only while the session still has this lease.</summary>
    Task StopLeaseAsync(string sessionId, string leaseId, CancellationToken ct = default);
    Task<SessionRecord?> LeaseSessionAsync(string leaseId, string token, CancellationToken ct, bool prepare = false)
        => Task.FromResult<SessionRecord?>(null);
    /// <summary>Ends the browser of the caller's run for good: no call of this run gets one again.</summary>
    Task BlockRunAsync(BrowserCaller caller, IPAddress agentPodIp, string reason, CancellationToken ct = default)
        => throw new NotSupportedException();
    Task<bool> IsRunBlockedAsync(string sessionId, string run, CancellationToken ct = default) => Task.FromResult(false);
    Task<BrowserStateUrls?> MintStateUrlsAsync(
        string leaseId, string token, CancellationToken ct = default);
    Task DeleteStateAsync(SessionRecord session, CancellationToken ct = default);
}