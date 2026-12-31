using k8s;
using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>The runs of a scheduled session as the cluster knows them.</summary>
public interface IScheduledRuns
{
    /// <summary>When the Job of this run was created, if it is the session's one live run; else null. Throws when the
    /// cluster does not answer, because unknown is not gone.</summary>
    Task<DateTime?> LiveSinceAsync(string sessionId, string runUid, CancellationToken ct = default);
}

public sealed class KubernetesScheduledRuns : IScheduledRuns
{
    private const int Attempts = 5;
    private readonly IKubernetes _k8s;
    private readonly string _namespace;
    private readonly TimeSpan _pause;

    public KubernetesScheduledRuns(IConfiguration configuration) : this(
        new Kubernetes(KubernetesClientConfiguration.IsInCluster()
            ? KubernetesClientConfiguration.InClusterConfig()
            : KubernetesClientConfiguration.BuildConfigFromConfigFile()),
        configuration["AgentHub:Namespace"] ?? "agenthub-sessions", TimeSpan.FromSeconds(1)) { }

    private KubernetesScheduledRuns(IKubernetes k8s, string podNamespace, TimeSpan pause) => (_k8s, _namespace, _pause) = (k8s, podNamespace, pause);

    public static KubernetesScheduledRuns For(IKubernetes k8s, string podNamespace, TimeSpan pause) => new(k8s, podNamespace, pause);

    public async Task<DateTime?> LiveSinceAsync(string sessionId, string runUid, CancellationToken ct = default)
    {
        for (var attempt = 1; ; attempt++)
        {
            if (await FindAsync(() => _k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{sessionId}", _namespace, cancellationToken: ct)) is not { } cron
                || cron.Metadata.DeletionTimestamp is not null) return null;
            // Ownership alone is not enough: a Job made by hand from the CronJob is owned by it too, but never listed.
            var live = new List<V1Job>();
            foreach (var active in cron.Status?.Active ?? [])
                if (await FindAsync(() => _k8s.BatchV1.ReadNamespacedJobAsync(active.Name, _namespace, cancellationToken: ct)) is { } job
                    && job.Metadata.Uid == active.Uid && job.Metadata.DeletionTimestamp is null
                    && job.Metadata.OwnerReferences?.Any(o => o.Kind == "CronJob" && o.Uid == cron.Metadata.Uid) == true
                    && job.Status?.Conditions?.Any(c => c.Type is "Complete" or "Failed" && c.Status == "True") != true)
                    live.Add(job);
            if (live.Count == 1) return live[0].Metadata.Uid == runUid ? live[0].Metadata.CreationTimestamp : null;
            // Two at once: neither is "the" run. None: the controller lists a Job just after it made it.
            if (live.Count > 1 || attempt == Attempts) return null;
            await Task.Delay(_pause, ct);
        }
    }

    private static async Task<T?> FindAsync<T>(Func<Task<T>> read) where T : class
    {
        try { return await read(); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return null; }
    }
}
