namespace AgentHub.Api.Browser;

/// <summary>One run of a scheduled session and the agent pod in it, by UID. Names and addresses come back with the
/// next run; these do not.</summary>
/// <param name="EndsAt">When Kubernetes ends the Job, if it has a deadline.</param>
public sealed record ScheduledRun(string JobUid, string PodUid, DateTime? EndsAt = null)
{
    public string[] UploadGrants { get; init; } = [];

    /// <summary>Whether both mean the same pod of the same Job. The end is not part of the identity.</summary>
    public bool Is(ScheduledRun? other) => other is not null && other.JobUid == JobUid && other.PodUid == PodUid;
    public bool Owns(BrowserLease lease) => lease.RunUid == JobUid && lease.AgentPodUid == PodUid;
}

/// <summary>The reasons the agent is told. The browser server in the pod passes on these codes and nothing else
/// (agent-runtime/browser/client.mjs).</summary>
public sealed class BrowserStartException(string code, string message) : InvalidOperationException(message)
{
    public const string Disabled = "browser_disabled";
    public const string NotCurrentRun = "browser_run_not_current";
    public const string RuntimeOutdated = "browser_runtime_outdated";
    public const string LimitReached = "browser_limit_reached";
    public const string PreviousStopping = "browser_previous_stopping";
    public const string RunBlocked = "browser_run_blocked";
    public const string StatusUnknown = "browser_status_unknown";

    public string Code { get; } = code;
}
