using System.Net;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Browser;

public sealed record RunTarget(IPAddress Address, string Launch, string Pod);

public interface IAgentPodIdentityResolver
{
    Task<RunTarget?> StopTargetAsync(SessionRecord session, CancellationToken ct) => Task.FromResult<RunTarget?>(null);

    Task<bool> IsLiveSessionPodAsync(
        string sessionId, IPAddress sourceIp, CancellationToken ct = default);

    // Scheduled credentials and run controls must also verify the Job and callback token.
    Task<bool> IsLiveScheduledAgentAsync(string sessionId, IPAddress address, string callbackToken, CancellationToken ct)
        => Task.FromResult(false);

    /// <summary>The run whose agent pod has this address and token, or null. It is the only live Job the session's
    /// CronJob lists, and the pod is the only one running in it.</summary>
    Task<ScheduledRun?> FindRunAsync(string sessionId, IPAddress address, string callbackToken, CancellationToken ct = default)
        => throw new NotSupportedException();

    /// <summary>Whether the run's Job and this pod of it are still going. Throws when the cluster does not answer.</summary>
    Task<bool> IsRunLiveAsync(string sessionId, ScheduledRun run, CancellationToken ct = default)
        => throw new NotSupportedException();
}

/// <summary>The session, and for a scheduled one the run, that a browser request comes from.</summary>
/// <param name="Run">Set for a scheduled session, null for any other.</param>
public sealed record BrowserCaller(SessionRecord Session, ScheduledRun? Run = null);

public interface IBrowserRequestAuthorizer
{
    /// <summary>Finds the session, and for a scheduled one the run, that a browser request comes from. Null if it is not allowed.</summary>
    /// <param name="claimed">The run and pod the request names. Needed for a scheduled session and never enough: they have
    /// to be the ones that the cluster has at this address.</param>
    Task<BrowserCaller?> AuthorizeAsync(string sessionId, string? token, IPAddress sourceIp,
        ScheduledRun? claimed = null, CancellationToken ct = default);
}

public sealed class BrowserRequestAuthorizer(
    ISessionStore sessions,
    IAgentPodIdentityResolver pods) : IBrowserRequestAuthorizer
{
    // The CronJob's list of active Jobs is written by another process and can come after the pod's first request.
    private static readonly TimeSpan RunListed = TimeSpan.FromSeconds(5);

    public async Task<BrowserCaller?> AuthorizeAsync(string sessionId, string? token,
        IPAddress sourceIp, ScheduledRun? claimed = null, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(token)) return null;
        var session = await sessions.GetByCallbackTokenAsync(token, ct);
        if (session is null || !string.Equals(session.Id, sessionId, StringComparison.Ordinal))
            return null;
        if (session.Mode != Models.SessionMode.Scheduled)
            return await pods.IsLiveSessionPodAsync(sessionId, sourceIp, ct) ? new(session) : null;
        // An address alone can already be the next run's when a late request of the previous one is looked at.
        if (claimed is null)
            throw new BrowserStartException(BrowserStartException.RuntimeOutdated, "The runtime of this routine is too old for the browser. Its owner has to update it.");
        var waited = System.Diagnostics.Stopwatch.StartNew();
        while (true)
        {
            if (await pods.FindRunAsync(sessionId, sourceIp, token, ct) is { } run && run.Is(claimed)) return new(session, run);
            if (waited.Elapsed >= RunListed) return null;
            await Task.Delay(TimeSpan.FromSeconds(1), ct);
        }
    }
}

public static class IpAddressNormalization
{
    public static bool Equals(IPAddress left, IPAddress right)
    {
        if (left.IsIPv4MappedToIPv6) left = left.MapToIPv4();
        if (right.IsIPv4MappedToIPv6) right = right.MapToIPv4();
        return left.Equals(right);
    }
}
