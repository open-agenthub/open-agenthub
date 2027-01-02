using System.Net;
using AgentHub.Api.Services;
using k8s;
using k8s.Models;

namespace AgentHub.Api.Browser;

public sealed class KubernetesAgentPodIdentityResolver : IAgentPodIdentityResolver
{
    private readonly Kubernetes _kubernetes;
    private readonly string _namespace;

    public KubernetesAgentPodIdentityResolver(IConfiguration configuration)
    {
        _namespace = configuration["AgentHub:Namespace"] ?? "agenthub-sessions";
        var clientConfiguration = KubernetesClientConfiguration.IsInCluster()
            ? KubernetesClientConfiguration.InClusterConfig()
            : KubernetesClientConfiguration.BuildConfigFromConfigFile();
        _kubernetes = new Kubernetes(clientConfiguration);
    }

    public KubernetesAgentPodIdentityResolver(Kubernetes kubernetes, string podNamespace)
    {
        _kubernetes = kubernetes;
        _namespace = podNamespace;
    }

    public async Task<RunTarget?> StopTargetAsync(Persistence.SessionRecord session, CancellationToken ct)
    {
        if (session.Mode == Models.SessionMode.Scheduled)
        {
            if (await RunsAsync(session.Id, "status.phase=Running", ct) is not { } current) return null;
            foreach (var pod in current.Pods)
                if (IPAddress.TryParse(pod.Status?.PodIP, out var address) &&
                    Find(current.Cron, current.Jobs, current.Pods, session.Id, address, session.CallbackToken) is { } run)
                    return new(address, run.JobUid, run.PodUid);
            return null;
        }
        var pods = await _kubernetes.CoreV1.ListNamespacedPodAsync(_namespace,
            fieldSelector: $"metadata.name=session-{session.Id}", cancellationToken: ct);
        if (pods.Items is not [var agent] || !IPAddress.TryParse(agent.Status?.PodIP, out var ip) ||
            !MatchesLivePod(pods.Items, session.Id, ip)) return null;
        var launch = agent.Spec.Containers.FirstOrDefault(c => c.Name == "agent")?.Env?
            .FirstOrDefault(e => e.Name == "AGENTHUB_MODEL_LAUNCH")?.Value;
        return new(ip, launch ?? "", agent.Metadata.Uid);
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

    public async Task<ScheduledRun?> FindRunAsync(string sessionId, IPAddress address, string callbackToken, CancellationToken ct = default) =>
        await RunsAsync(sessionId, "status.phase=Running", ct) is var (cron, jobs, pods)
            ? Find(cron, jobs, pods, sessionId, address, callbackToken) : null;

    public async Task<bool> IsRunLiveAsync(string sessionId, ScheduledRun run, CancellationToken ct = default) =>
        await RunsAsync(sessionId, null, ct) is var (cron, jobs, pods) && IsLive(cron, jobs, pods, run);

    /// <summary>Jobs and pods are counted before the address is looked at. With two live Jobs each request would
    /// match its own, and the two would take the browser from each other.</summary>
    public static ScheduledRun? Find(V1CronJob cron, IEnumerable<V1Job> jobs, IEnumerable<V1Pod> pods,
        string sessionId, IPAddress address, string callbackToken)
    {
        if (cron.Metadata.DeletionTimestamp is not null) return null;
        if (KubernetesScheduledRuns.Listed(cron, KubernetesScheduledRuns.Live(cron, jobs)) is not [var job]) return null;
        if (pods.Where(pod => Going(pod) && In(pod, job.Metadata.Uid)).ToList() is not [var agent]) return null;
        if (!MatchesScheduledAgent(agent, cron.Status!.Active, sessionId, address, callbackToken)) return null;
        var ends = job.Status?.StartTime is { } started && job.Spec?.ActiveDeadlineSeconds is { } seconds
            ? started.ToUniversalTime().AddSeconds(seconds) : (DateTime?)null;
        var annotations = job.Spec?.Template?.Metadata?.Annotations;
        return new(job.Metadata.Uid, agent.Metadata.Uid, ends) {
            UploadGrants = annotations is not null && annotations.TryGetValue(Services.RoutineUploadPolicy.Annotation, out var grants)
                ? grants.Split(',', StringSplitOptions.RemoveEmptyEntries) : []
        };
    }

    public static bool IsLive(V1CronJob cron, IEnumerable<V1Job> jobs, IEnumerable<V1Pod> pods, ScheduledRun run) =>
        KubernetesScheduledRuns.Live(cron, jobs).Any(job => job.Metadata.Uid == run.JobUid) &&
        pods.Any(pod => pod.Metadata.Uid == run.PodUid && Going(pod) && In(pod, run.JobUid));

    private static bool Going(V1Pod pod) =>
        pod.Metadata.DeletionTimestamp is null && pod.Status?.Phase is not ("Succeeded" or "Failed");

    private static bool In(V1Pod pod, string jobUid) =>
        pod.Metadata.OwnerReferences?.Any(o => o is { Controller: true, Kind: "Job" } && o.Uid == jobUid) == true;

    private async Task<(V1CronJob Cron, IList<V1Job> Jobs, IList<V1Pod> Pods)?> RunsAsync(string sessionId, string? phase, CancellationToken ct)
    {
        V1CronJob cron;
        try { cron = await _kubernetes.BatchV1.ReadNamespacedCronJobAsync($"session-{sessionId}", _namespace, cancellationToken: ct); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == HttpStatusCode.NotFound) { return null; }
        var jobs = await _kubernetes.BatchV1.ListNamespacedJobAsync(_namespace,
            labelSelector: $"agenthub.dev/session={sessionId}", cancellationToken: ct);
        var pods = await _kubernetes.CoreV1.ListNamespacedPodAsync(_namespace,
            labelSelector: $"agenthub.dev/session={sessionId},agenthub.dev/component=agent", fieldSelector: phase, cancellationToken: ct);
        return (cron, jobs.Items, pods.Items);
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
