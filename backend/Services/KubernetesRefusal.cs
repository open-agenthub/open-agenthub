using System.Text.RegularExpressions;
using k8s.Autorest;

namespace AgentHub.Api.Services;

/// <summary>
/// Why the cluster refused an object, for the person who asked for it. The text is ours, chosen by
/// what the API server's answer mentions; from the answer itself only names on a fixed list and
/// strictly shaped quantities are taken over. A pod carries the task, tokens and upload urls, and
/// an admission policy or webhook may put any part of it into its message.
/// </summary>
public static partial class KubernetesRefusal
{
    private static readonly string[] Resources =
        ["requests.cpu", "requests.memory", "requests.ephemeral-storage", "limits.cpu", "limits.memory", "limits.ephemeral-storage",
         "count/pods", "pods", "cpu", "memory", "ephemeral-storage"];

    // The fields Pod Security names, so an agent can tell which part of its request to change.
    private static readonly string[] SecurityFields =
        ["allowPrivilegeEscalation", "capabilities", "runAsNonRoot", "runAsUser", "seccompProfile", "privileged", "hostPath", "host namespaces", "hostPort"];

    public static bool IsQuota(string? answer) => Mentions(answer, "quota");
    public static bool IsUnsupportedDryRun(string? answer) => Mentions(answer, "does not support dry run");

    public static string Describe(HttpOperationException refusal) =>
        Describe(refusal.Response?.Content, refusal.Response is { } response ? (int)response.StatusCode : null);

    public static string Describe(string? answer, int? status = null)
    {
        var suffix = status is null ? "" : $" (HTTP {status})";
        if (IsQuota(answer))
            return $"resource quota exceeded{Named(answer!, Resources)}{suffix}. Free resources or ask an administrator to increase the quota.";
        if (LimitRange().Match(answer ?? "") is { Success: true } limit)
            return $"{limit.Groups["bound"].Value} {limit.Groups["resource"].Value} usage per {limit.Groups["scope"].Value} is {limit.Groups["value"].Value} in this namespace{suffix}. Choose values within it or ask an administrator.";
        if (Mentions(answer, "PodSecurity"))
            return $"the namespace's pod security level does not allow it{Named(answer!, SecurityFields)}{suffix}.";
        if (Mentions(answer, "admission webhook"))
            return $"an admission webhook denied it{suffix}. An administrator can see the reason at the webhook.";
        if (Mentions(answer, "ValidatingAdmissionPolicy"))
            return $"an admission policy denied it{suffix}. An administrator can see which one applies.";
        if (Mentions(answer, "must be less than or equal to"))
            return $"a resource request is above its limit{suffix}.";
        return status switch
        {
            401 or 403 => $"it is not permitted{suffix}. An administrator can check the cluster's policies.",
            400 or 422 => $"the specification is not valid for this cluster{suffix}. Check the session's image and resources, or ask an administrator.",
            409 => $"it conflicts with an existing object{suffix}. Try again in a moment.",
            429 or >= 500 => $"the cluster's API could not process the request{suffix}. Try again later.",
            _ => $"the cluster gave no usable reason{suffix}. An administrator can check the cluster's policies and quotas."
        };
    }

    private static bool Mentions(string? answer, string word) => answer?.Contains(word, StringComparison.OrdinalIgnoreCase) == true;

    /// <summary>The entries of <paramref name="known"/> the answer names, as whole words.</summary>
    private static string Named(string answer, string[] known)
    {
        var found = known.Where(name => Regex.IsMatch(answer, $@"(?<![\w./-]){Regex.Escape(name)}(?![\w/-]|\.\w)", RegexOptions.None, TimeSpan.FromSeconds(1))).ToList();
        return found.Count == 0 ? "" : $" ({string.Join(", ", found)})";
    }

    [GeneratedRegex(@"\b(?<bound>maximum|minimum) (?<resource>cpu|memory|ephemeral-storage) usage per (?<scope>Container|Pod) is (?<value>\d{1,6}(?:\.\d{1,3})?(?:m|k|M|G|T|Ki|Mi|Gi|Ti)?)(?=[\s,.\]]|$)")]
    private static partial Regex LimitRange();
}
