namespace AgentHub.Api.Browser;

/// <summary>One run of a scheduled session and the agent pod in it, by UID. Names and addresses come back with the
/// next run; these do not.</summary>
/// <param name="EndsAt">When Kubernetes ends the Job, if it has a deadline.</param>
public sealed record ScheduledRun(string JobUid, string PodUid, DateTime? EndsAt = null)
{
    public bool Owns(BrowserLease lease) => lease.RunUid == JobUid && lease.AgentPodUid == PodUid;
}

/// <summary>The reasons the agent is told. The browser server in the pod passes on these codes and nothing else
/// (agent-runtime/browser/client.mjs).</summary>
public sealed class BrowserStartException(string code, string message) : InvalidOperationException(message)
{
    public const string Disabled = "browser_disabled";
    public const string NotCurrentRun = "browser_run_not_current";
    public const string LimitReached = "browser_limit_reached";
    public const string PreviousStopping = "browser_previous_stopping";
    public const string StatusUnknown = "browser_status_unknown";

    public string Code { get; } = code;
}
