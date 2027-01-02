using AgentHub.Api.Services;

namespace AgentHub.Api.Models;

/// <summary>First observation and advice for an agent. Never interpolate a diagnostic into a tool or message.</summary>
public sealed record StartProblem(string Code, string Message, DateTime? Since, bool? Retry, string Action)
{
    public static StartProblem RecoveryStopped(DateTime since) => new("recovery",
        "The session stopped because of a cluster problem and could not be restarted.", since, true,
        "Resume it when the cluster has room.");

    public static StartProblem? Describe(string phase, string? reason, DateTime? since)
    {
        if (phase is SessionStatus.Paused or SessionStatus.Succeeded or SessionStatus.Scheduled) return null;
        var failed = phase == SessionStatus.Failed;
        bool Starts(string prefix) => reason?.StartsWith(prefix, StringComparison.Ordinal) == true;
        if (Starts("Ran out of memory"))
            return new("memory", "The session ran out of memory.", since, false,
                "Ask the owner to check the session limit and available machine memory before resuming.");
        if (Starts("clone:"))
            return new("clone", "The repository could not be cloned.", since, false,
                "Check the repository address, branch and access before trying again.");
        if (Starts("image pull:"))
            return new("image", "The runtime image could not be downloaded.", since, false,
                "Ask the administrator to check the image and registry access.");
        if (Starts("No node for the session yet:") || Starts("The cluster refused the session's pod:"))
            return new("scheduling", failed ? "The cluster refused the start." : "The session is waiting for a suitable machine.",
                since, failed, failed ? "Check capacity and policy with the administrator, then resume later."
                    : "Wait for room in the cluster. Ask the administrator to check capacity and placement rules if this continues.");
        if (reason == StartFiles.TimeoutReason)
            return new("files", "The start files did not arrive in time.", since, false, "Ask the owner to start a new task.");
        if (reason == SessionStartupFailure.SlowStart)
            return new("slow", "The session is taking longer than usual to start.", since, false, "Wait for the start to finish. If the delay continues, ask the administrator to check the session.");
        if (reason == SessionInterruptionRecoveryService.AbandonedStart)
            return new("timeout", "The start took too long and no pod was found.", since, true, "Resume later.");
        if (Starts("This runtime image is too old"))
            return new("runtime", "The runtime needs an update.", since, false, "Ask the administrator to update the runtime.");
        if (Starts(Browser.RunBlocks.Prefix))
            return new("sign_in", "The run stopped at a sign-in, a code or a captcha.", since, false,
                "Ask the owner to give the routine a browser secret, or to do the task in a session.");
        if (failed)
            return new("failed", "The session failed.", since, null, "Ask the owner to check the session before retrying.");
        return string.IsNullOrEmpty(reason) ? null :
            new("waiting", "The session has not finished starting.", since, null, "Wait and check the session again.");
    }

    // Older clients display failureReason directly, including on the external session list.
    internal static SessionInfo ForAgent(SessionInfo session)
    {
        if (session.AccessRole is not (null or "Owner")) return session;
        var problem = session.StartProblem ?? Describe(session.Phase, session.FailureReason, null);
        return session with { StartProblem = problem, FailureReason = problem?.Message,
            Interruption = session.Interruption is { } interruption ? interruption with { Reason = null } : null };
    }
}
