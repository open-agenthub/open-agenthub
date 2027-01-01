using System.Text.RegularExpressions;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using k8s.Models;

namespace AgentHub.Api.Services;

public sealed record SessionStartupFailure(string Step, string Message, bool Terminal)
{
    public const string SlowStart = "The session is still starting after five minutes.";

    public static SessionStartupFailure? FromPod(V1Pod? pod, IReadOnlyList<RepoRef> repos, string? memoryCeiling = null, SessionRecord? record = null)
    {
        var status = pod?.Status;
        if (status is null) return null;
        foreach (var container in (status.InitContainerStatuses ?? []).Concat(status.ContainerStatuses ?? []))
        {
            var init = status.InitContainerStatuses?.Contains(container) == true;
            if (container.State?.Terminated is { ExitCode: not 0 } dead)
            {
                if (init && container.Name == "check-start-files")
                    return Failure("initialization", "This runtime image is too old to start with files. Ask your administrator to update the agent runtime and resume the session.", true);
                var step = container.Name == "git-clone" ? "clone" : init ? "initialization" : "agent start";
                var detail = dead.Message ?? dead.Reason ?? $"Exit code {dead.ExitCode}";
                if (step == "clone") detail = CloneDetail(detail, repos);
                if (dead.Reason == "OOMKilled") return Failure(step, SessionInterruptionPolicy.OutOfMemoryReason(pod, memoryCeiling,
                    !init && container.Name == "agent" ? record : null), true);
                return Failure(step, $"{step}: {detail}", true);
            }
            if (container.State?.Waiting is { } waiting && waiting.Reason is not (null or "ContainerCreating" or "PodInitializing"))
            {
                var image = waiting.Reason is "ImagePullBackOff" or "ErrImagePull" or "InvalidImageName";
                var step = image ? "image pull" : init ? "initialization" : "agent start";
                return Failure(step, $"{step}: {waiting.Message ?? waiting.Reason}" +
                    (image ? " Check the image name and registry access." : ""), false);
            }
        }
        var unscheduled = status.Conditions?.FirstOrDefault(c => c.Type == "PodScheduled" && c.Status == "False");
        if (unscheduled is not null)
            return Failure("scheduling", $"No node for the session yet: {unscheduled.Message ?? unscheduled.Reason}. Check available cluster capacity and scheduling constraints.", false);
        if (status.Phase == "Pending" && pod?.Metadata?.CreationTimestamp is { } created && DateTime.UtcNow - created >= TimeSpan.FromMinutes(5))
            return new("starting", SlowStart, false);
        if (status.Phase == "Failed")
            return Failure("agent start", $"Session failed: {status.Message ?? status.Reason ?? "The pod failed without a diagnostic."}", true);
        return null;
    }

    /// <summary>The cluster refused to create the session's pod.</summary>
    public static SessionStartupFailure Admission(string? answer, int? status = null)
        => new(KubernetesRefusal.IsQuota(answer) ? "quota" : "scheduling",
            $"The cluster refused the session's pod: {KubernetesRefusal.Describe(answer, status)}", true);

    private const string LegacyQuota = "Quota: ", LegacyScheduling = "Scheduling: ", ClientError = "Operation returned an invalid status code";

    /// <summary>LIKE patterns of the reasons <see cref="Stored"/> rewrites.</summary>
    internal static readonly string[] LegacyPatterns = [LegacyQuota + "%", LegacyScheduling + "%", $"%{ClientError}%"];

    /// <summary>
    /// A stored reason as it may be shown. Earlier versions put the API server's own text behind
    /// "Quota: " or "Scheduling: " and stored the client's error text after a failed restart. The
    /// scheduler's verdict on a pod used the same start, and nothing in a stored text says reliably
    /// which one it was, so all of them get today's wording; a pod that still waits reports its
    /// current reason again. Nothing written today starts or reads like these.
    /// </summary>
    public static string? Stored(string? reason)
    {
        if (string.IsNullOrEmpty(reason)) return reason;
        var legacy = reason.StartsWith(LegacyQuota, StringComparison.Ordinal) || reason.StartsWith(LegacyScheduling, StringComparison.Ordinal)
            || reason.Contains(ClientError, StringComparison.Ordinal);
        return legacy ? "The cluster refused an earlier start of this session: " + KubernetesRefusal.Describe(reason) : reason;
    }

    private static SessionStartupFailure Failure(string step, string message, bool terminal)
        => new(step, Redact(message), terminal);

    private static string CloneDetail(string detail, IReadOnlyList<RepoRef> repos)
    {
        var match = Regex.Match(detail, @"repository-index: (\d+)");
        if (!match.Success || !int.TryParse(match.Groups[1].Value, out var index) || index < 1 || index > repos.Count)
            return detail + " Edit the session's repositories and check Git credentials.";
        var repo = repos[index - 1];
        var label = $"repository {repo.Url} (branch {repo.Branch ?? "default"})";
        // The clone step marks a failure it has already retried as a network fault. Saying so
        // keeps the user from editing a correct repository or credential when the cluster's DNS
        // or egress was what failed.
        if (Regex.IsMatch(detail, @"(?m)^failure: network\s*$"))
        {
            var attempts = Regex.Match(detail, @"(?m)^attempts: (\d+)");
            var seconds = Regex.Match(detail, @"(?m)^elapsed-seconds: (\d+)");
            var tried = attempts.Success && seconds.Success
                ? $" after {attempts.Groups[1].Value} attempts over {seconds.Groups[1].Value} s" : "";
            var git = Regex.Replace(detail, @"(?m)^(repository-index|failure|attempts|elapsed-seconds): .*\r?\n?", "").Trim();
            return $"Network error: could not reach {label}{tried}. Check the cluster's DNS and outbound access, then start the session again. {git}";
        }
        if (detail.Contains("Remote branch", StringComparison.OrdinalIgnoreCase) && detail.Contains("not found", StringComparison.OrdinalIgnoreCase))
        {
            var defaultBranch = Regex.Match(detail, @"(?m)^default-branch: (.+)$");
            return $"Branch {repo.Branch} does not exist in {repo.Url}. " +
                (defaultBranch.Success ? $"The default branch is {defaultBranch.Groups[1].Value.Trim()}. " : "") +
                "Edit the session's repositories.";
        }
        if (detail.Contains("Authentication failed", StringComparison.OrdinalIgnoreCase) || detail.Contains("Permission denied", StringComparison.OrdinalIgnoreCase))
            return $"Cannot authenticate to {label}. Check the session's Git credentials and repository access.";
        return $"Could not clone {label}: {detail}";
    }

    // Redact before truncating: cutting a URL or header first can hide the marker needed to
    // recognize its secret. The same boundary protects persisted and freshly read failures.
    public static string Redact(string? message)
    {
        if (string.IsNullOrWhiteSpace(message)) return "";
        // Git helpers sometimes repeat a password outside its URL. Remove the exact value
        // wherever it occurs, including percent-decoded credentials, before removing userinfo.
        var secrets = Regex.Matches(message, @"(?i)[a-z][a-z0-9+.-]*://([^\s/]+)@")
            .Select(credential => credential.Groups[1].Value)
            .Select(userinfo => userinfo.Contains(':') ? userinfo[(userinfo.IndexOf(':') + 1)..] : userinfo)
            .Where(secret => secret.Length > 0);
        foreach (var secret in secrets)
        {
            message = message.Replace(secret, "[redacted]", StringComparison.Ordinal);
            var decoded = Uri.UnescapeDataString(secret);
            if (decoded.Length > 0) message = message.Replace(decoded, "[redacted]", StringComparison.Ordinal);
        }
        var text = Regex.Replace(message, @"(?i)([a-z][a-z0-9+.-]*://)[^\s/]*@", "$1[redacted]@");
        text = Regex.Replace(text, @"(?im)(\b(?:authorization|proxy-authorization|cookie|set-cookie|x-[a-z-]*(?:token|key))\s*[:=]\s*)[^\r\n]+", "$1[redacted]");
        text = Regex.Replace(text, @"(?i)\b(?:Bearer|Basic)\s+[^\s,;]+", "[redacted]");
        text = Regex.Replace(text, @"(?i)((?:[a-z_]*(?:token|password|passwd|secret|api[_-]?key|credential)[a-z_]*|signature)\s*[=:]\s*)[^\s&;,]+", "$1[redacted]");
        text = Regex.Replace(text, @"\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]+)\b", "[redacted]");
        text = Regex.Replace(text, @"[\x00-\x08\x0b-\x1f\x7f]", "").Trim();
        return text.Length > 2000 ? text[..2000] + "…" : text;
    }
}
