using k8s;
using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>What a run of a scheduled session is right now: the one its CronJob lists, one started by hand while none
/// is listed, or neither.</summary>
public enum RunPlace { No, Current, Manual }

/// <summary>Which run is the current one cannot be told right now. Nothing may be concluded from it; asking again
/// can help.</summary>
public sealed class RunUnsettledException(string reason) : Exception(reason);

/// <summary>The runs of a scheduled session as the cluster knows them. Throws what the client throws when the cluster
/// does not answer, because unknown is not gone.</summary>
public interface IScheduledRuns
{
    Task<RunPlace> PlaceAsync(string sessionId, string runUid, CancellationToken ct = default);
}

public sealed class KubernetesScheduledRuns(IKubernetes k8s, string podNamespace) : IScheduledRuns
{
    public async Task<RunPlace> PlaceAsync(string sessionId, string runUid, CancellationToken ct = default) =>
        await ReadAsync(sessionId, ct) is var (cron, jobs) ? Place(cron, jobs, runUid) : RunPlace.No;

    public static RunPlace Place(V1CronJob cron, IEnumerable<V1Job> jobs, string uid)
    {
        var live = Live(cron, jobs);
        var listed = Listed(cron, live);
        if (listed.Count > 1) throw new RunUnsettledException("more than one run is listed");
        if (listed.Count == 1) return listed[0].Metadata.Uid == uid ? RunPlace.Current : RunPlace.No;
        if (live.FirstOrDefault(j => j.Metadata.Uid == uid) is not { } job) return RunPlace.No;
        // Set by "kubectl create job --from=cronjob/...". Without it the controller has only not listed the Job yet.
        return job.Metadata.Annotations?.TryGetValue("cronjob.kubernetes.io/instantiate", out var how) == true && how == "manual"
            ? RunPlace.Manual : throw new RunUnsettledException("the run is not listed yet");
    }

    internal static List<V1Job> Live(V1CronJob cron, IEnumerable<V1Job> jobs) => jobs.Where(job => job.Metadata.DeletionTimestamp is null
        && job.Metadata.OwnerReferences?.Any(o => o.Kind == "CronJob" && o.Uid == cron.Metadata.Uid) == true
        && job.Status?.Conditions?.Any(c => c.Type is "Complete" or "Failed" && c.Status == "True") != true).ToList();

    internal static List<V1Job> Listed(V1CronJob cron, List<V1Job> live) =>
        live.Where(job => cron.Status?.Active?.Any(a => a.Uid == job.Metadata.Uid) == true).ToList();

    private async Task<(V1CronJob Cron, IList<V1Job> Jobs)?> ReadAsync(string sessionId, CancellationToken ct)
    {
        V1CronJob cron;
        try { cron = await k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{sessionId}", podNamespace, cancellationToken: ct); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return null; }
        // The Job template sets no labels, so the API server gives each Job those of the pod template.
        return (cron, (await k8s.BatchV1.ListNamespacedJobAsync(podNamespace, labelSelector: $"agenthub.dev/session={sessionId}", cancellationToken: ct)).Items);
    }
}
