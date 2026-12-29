using AgentHub.Api.Services;
using System.Net;
using k8s;
using k8s.Models;

namespace AgentHub.Api.Browser;

public sealed class KubernetesAgentPodIdentityResolver : IAgentPodIdentityResolver
{
    private readonly WorkloadClient _kubernetes;
    private readonly string _namespace;

    public KubernetesAgentPodIdentityResolver(IConfiguration configuration, PodmanRuntime? local = null)
    {
        _namespace = configuration["AgentHub:Namespace"] ?? "agenthub-sessions";
        _kubernetes = new WorkloadClient(null, local);
    }

    public KubernetesAgentPodIdentityResolver(Kubernetes kubernetes, string podNamespace)
    {
        _kubernetes = kubernetes;
        _namespace = podNamespace;
    }

    public async Task<bool> IsLiveSessionPodAsync(string sessionId, IPAddress sourceIp,
        CancellationToken ct = default)
    {
        var pods = await _kubernetes.CoreV1.ListNamespacedPodAsync(
            _namespace,
            labelSelector: $"agenthub.dev/session={sessionId},agenthub.dev/component=agent",
            fieldSelector: $"metadata.name=session-{sessionId}",
            cancellationToken: ct);
        return MatchesLivePod(pods.Items, sessionId, sourceIp);
    }

    public static bool MatchesLivePod(IEnumerable<V1Pod> pods, string sessionId,
        IPAddress sourceIp) => pods.Any(pod => pod.Metadata?.Name == $"session-{sessionId}"
            && MatchesAgent(pod, sessionId, sourceIp));

    public async Task<bool> IsLiveScheduledAgentAsync(string sessionId, IPAddress address, string callbackToken, CancellationToken ct)
    {
        var cron = await _kubernetes.BatchV1.ReadNamespacedCronJobAsync($"session-{sessionId}", _namespace, cancellationToken: ct);
        if (cron.Metadata.DeletionTimestamp is not null || cron.Status?.Active is not { Count: > 0 } active) return false;
        // Read pods last, immediately before sending. A label match alone proves neither
        // membership in the current run nor possession of this session's callback token.
        var pods = await _kubernetes.CoreV1.ListNamespacedPodAsync(_namespace,
            labelSelector: $"agenthub.dev/session={sessionId},agenthub.dev/component=agent",
            fieldSelector: "status.phase=Running", cancellationToken: ct);
        return pods.Items.Any(p => MatchesScheduledAgent(p, active, sessionId, address, callbackToken));
    }

    public static bool MatchesScheduledAgent(V1Pod pod, IEnumerable<V1ObjectReference> active,
        string sessionId, IPAddress address, string callbackToken) =>
        MatchesAgent(pod, sessionId, address) &&
        pod.Metadata.OwnerReferences?.Any(owner => owner is { Controller: true, Kind: "Job", Uid.Length: > 0 }
            && active.Any(job => job.Kind == "Job" && job.Uid == owner.Uid && job.Name == owner.Name)) == true &&
        !string.IsNullOrEmpty(callbackToken) &&
        pod.Spec.Containers.Any(c => c.Name == "agent" && c.Env?.Any(e =>
            e.Name == "AGENTHUB_CALLBACK_TOKEN" && e.Value == callbackToken) == true);

    private static bool MatchesAgent(V1Pod pod, string sessionId, IPAddress sourceIp) =>
            pod.Metadata?.DeletionTimestamp is null &&
            string.Equals(pod.Status?.Phase, "Running", StringComparison.Ordinal) &&
            pod.Metadata?.Labels is { } labels &&
            labels.TryGetValue("agenthub.dev/session", out var podSession) &&
            string.Equals(podSession, sessionId, StringComparison.Ordinal) &&
            labels.TryGetValue("agenthub.dev/component", out var component) &&
            string.Equals(component, "agent", StringComparison.Ordinal) &&
            IPAddress.TryParse(pod.Status?.PodIP, out var podIp) &&
            IpAddressNormalization.Equals(sourceIp, podIp);
}
