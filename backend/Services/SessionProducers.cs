using System.Net;
using k8s;

namespace AgentHub.Api.Services;

/// <summary>
/// Whether anything that uploads a session's storage objects may still exist: its pod (including
/// one terminating), its schedule, or a job the schedule started. Jobs that rewrite stored objects
/// check this under the session's resume/delete lock: DELETE acceptance and a Paused status do not
/// mean the pod's final SIGTERM upload has finished, and a rewrite before it would be overwritten,
/// or overwrite it.
/// </summary>
public static class SessionProducers
{
    public static async Task<bool> ExistAsync(WorkloadClient cluster, string ns, string id, CancellationToken ct)
    {
        var name = $"session-{id}";
        if ((await cluster.CoreV1.ListNamespacedPodAsync(ns,
            labelSelector: $"agenthub.dev/session={id}", cancellationToken: ct)).Items.Count != 0) return true;
        if (await ExistsAsync(() => cluster.CoreV1.ReadNamespacedPodAsync(name, ns, cancellationToken: ct))) return true;
        if (cluster.Local is not null) return false;
        if (await ExistsAsync(() => cluster.BatchV1.ReadNamespacedCronJobAsync(name, ns, cancellationToken: ct))) return true;
        return (await cluster.BatchV1.ListNamespacedJobAsync(ns, cancellationToken: ct)).Items
            .Any(job => job.Metadata.OwnerReferences?.Any(reference => reference.Kind == "CronJob" && reference.Name == name) == true);
    }

    private static async Task<bool> ExistsAsync<T>(Func<Task<T>> read)
    {
        try { await read(); return true; }
        catch (k8s.Autorest.HttpOperationException ex) when (ex.Response.StatusCode == HttpStatusCode.NotFound)
        { return false; }
    }
}
