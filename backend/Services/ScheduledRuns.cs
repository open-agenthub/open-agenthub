using System.Net;
using k8s;
using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>One run of a scheduled session: the UID of its Job, when that was created, and whether the CronJob lists it.
/// One it does not list was started by hand, or only a moment ago.</summary>
public sealed record ScheduledRun(string Uid, DateTime Created, bool Listed);

/// <summary>Which run is the current one cannot be told right now. Not the same as "not live": nothing may be concluded
/// from it, and asking again can help.</summary>
public sealed class RunUnsettledException() : Exception("More than one run is live.");

/// <summary>The runs of a scheduled session as the cluster knows them.</summary>
public interface IScheduledRuns
{
    /// <summary>The run with this UID, if it is live and its reports count. Without a UID the only live run, if the
    /// report came from <paramref name="sender"/>, the address of its pod. Null when it is certainly not. Throws <see cref="RunUnsettledException"/>, or what the client throws when the cluster does not
    /// answer, because unknown is not gone.</summary>
    Task<ScheduledRun?> FindAsync(string sessionId, string? runUid, IPAddress? sender, CancellationToken ct = default);
}

public sealed class KubernetesScheduledRuns : IScheduledRuns
{
    private readonly IKubernetes _k8s;
    private readonly string _namespace;

    public KubernetesScheduledRuns(IConfiguration configuration) : this(
        new Kubernetes(KubernetesClientConfiguration.IsInCluster()
            ? KubernetesClientConfiguration.InClusterConfig()
            : KubernetesClientConfiguration.BuildConfigFromConfigFile()),
        configuration["AgentHub:Namespace"] ?? "agenthub-sessions") { }

    private KubernetesScheduledRuns(IKubernetes k8s, string podNamespace) => (_k8s, _namespace) = (k8s, podNamespace);

    public static KubernetesScheduledRuns For(IKubernetes k8s, string podNamespace) => new(k8s, podNamespace);

    public async Task<ScheduledRun?> FindAsync(string sessionId, string? runUid, IPAddress? sender, CancellationToken ct = default)
    {
        V1CronJob cron;
        try { cron = await _k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{sessionId}", _namespace, cancellationToken: ct); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return null; }
        if (cron.Metadata.DeletionTimestamp is not null) return null;
        var listed = cron.Status?.Active?.Select(a => a.Uid).ToHashSet() ?? [];
        var live = (await _k8s.BatchV1.ListNamespacedJobAsync(_namespace, cancellationToken: ct)).Items
            .Where(job => job.Metadata.DeletionTimestamp is null
                && job.Metadata.OwnerReferences?.Any(o => o.Kind == "CronJob" && o.Uid == cron.Metadata.Uid) == true
                && job.Status?.Conditions?.Any(c => c.Type is "Complete" or "Failed" && c.Status == "True") != true)
            .Select(job => new ScheduledRun(job.Metadata.Uid, job.Metadata.CreationTimestamp ?? default, listed.Contains(job.Metadata.Uid)));
        var run = Choose(live.ToList(), runUid);
        if (run is null || runUid is not null) return run;
        if (sender is null) return null;
        // That a run is live does not say the report is its own: a late one of an earlier run looks the same. Its
        // pod's address does.
        var pods = await _k8s.CoreV1.ListNamespacedPodAsync(_namespace, labelSelector: $"batch.kubernetes.io/controller-uid={run.Uid}",
            fieldSelector: "status.phase=Running", cancellationToken: ct);
        return pods.Items.Any(p => p.Metadata.DeletionTimestamp is null && IPAddress.TryParse(p.Status?.PodIP, out var ip)
            && Browser.IpAddressNormalization.Equals(ip, sender)) ? run : null;
    }

    /// <param name="live">The unfinished runs.</param>
    public static ScheduledRun? Choose(IReadOnlyList<ScheduledRun> live, string? uid)
    {
        var listed = live.Where(r => r.Listed).ToList();
        if (listed.Count > 1) throw new RunUnsettledException();
        var asked = live.FirstOrDefault(r => r.Uid == uid);
        if (listed.Count == 1)
            return uid is null || listed[0].Uid == uid ? listed[0] : asked is null ? null : throw new RunUnsettledException();
        if (uid is not null) return asked;
        return live.Count > 1 ? throw new RunUnsettledException() : live.FirstOrDefault();
    }
}
