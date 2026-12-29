using k8s;
using k8s.Models;

namespace AgentHub.Api.Services;

// Keep the existing workload builder and the Kubernetes backend. A local deployment
// consumes the same objects directly; it never loads a kubeconfig or contacts an API server.
public sealed class WorkloadClient
{
    public IKubernetes? Cluster { get; }
    public PodmanRuntime? Local { get; }
    public WorkloadClient CoreV1 => this;
    public IBatchV1Operations BatchV1 => Cluster?.BatchV1 ?? throw new NotSupportedException("Schedules require Kubernetes.");
    public WorkloadClient(IKubernetes? cluster, PodmanRuntime? local)
    {
        Local = local;
        if (local is null) Cluster = cluster ?? new Kubernetes(KubernetesClientConfiguration.IsInCluster()
            ? KubernetesClientConfiguration.InClusterConfig() : KubernetesClientConfiguration.BuildConfigFromConfigFile());
    }
    public static implicit operator WorkloadClient(Kubernetes cluster) => new(cluster, null);

    public Task<V1Pod> ReadNamespacedPodAsync(string name, string ns, CancellationToken cancellationToken) => Local is null
        ? Cluster!.CoreV1.ReadNamespacedPodAsync(name, ns, cancellationToken: cancellationToken)
        : Local.ReadAsync(name, cancellationToken);
    public Task<V1PodList> ListNamespacedPodAsync(string ns, string? labelSelector = null, string? resourceVersion = null, string? fieldSelector = null, CancellationToken cancellationToken = default) => Local is null
        ? Cluster!.CoreV1.ListNamespacedPodAsync(ns, fieldSelector: fieldSelector, labelSelector: labelSelector, resourceVersion: resourceVersion, cancellationToken: cancellationToken)
        : Local.ListAsync(labelSelector, cancellationToken);
    public Task<V1Pod> CreateNamespacedPodAsync(V1Pod body, string ns, CancellationToken cancellationToken, string? dryRun = null) => Local is null
        ? Cluster!.CoreV1.CreateNamespacedPodAsync(body, ns, dryRun: dryRun, cancellationToken: cancellationToken)
        : dryRun is null ? Local.StartAsync(body, cancellationToken) : throw new NotSupportedException("No Podman admission dry run.");
    public Task DeleteNamespacedPodAsync(string name, string ns, V1DeleteOptions? body = null, int? gracePeriodSeconds = null, CancellationToken cancellationToken = default) => Local is null
        ? Cluster!.CoreV1.DeleteNamespacedPodAsync(name, ns, body: body, gracePeriodSeconds: gracePeriodSeconds, cancellationToken: cancellationToken)
        : Local.DeleteAsync(name, body?.Preconditions?.Uid, gracePeriodSeconds ?? 10, cancellationToken);
    public Task<V1Secret> ReadNamespacedSecretAsync(string name, string ns, CancellationToken cancellationToken) => Local is null
        ? Cluster!.CoreV1.ReadNamespacedSecretAsync(name, ns, cancellationToken: cancellationToken)
        : Local.Secrets.ReadAsync(name, cancellationToken);
    public Task<V1SecretList> ListNamespacedSecretAsync(string ns, string? labelSelector = null, string? resourceVersion = null, CancellationToken cancellationToken = default) => Local is null
        ? Cluster!.CoreV1.ListNamespacedSecretAsync(ns, labelSelector: labelSelector, resourceVersion: resourceVersion, cancellationToken: cancellationToken)
        : Local.Secrets.ListAsync(labelSelector, cancellationToken);
    public Task<V1Secret> CreateNamespacedSecretAsync(V1Secret body, string ns, CancellationToken cancellationToken) => Local is null
        ? Cluster!.CoreV1.CreateNamespacedSecretAsync(body, ns, cancellationToken: cancellationToken)
        : Local.Secrets.WriteAsync(body, true, cancellationToken);
    public Task<V1Secret> ReplaceNamespacedSecretAsync(V1Secret body, string name, string ns, CancellationToken cancellationToken) => Local is null
        ? Cluster!.CoreV1.ReplaceNamespacedSecretAsync(body, name, ns, cancellationToken: cancellationToken)
        : Local.Secrets.WriteAsync(body, false, cancellationToken);
    public Task DeleteNamespacedSecretAsync(string name, string ns, CancellationToken cancellationToken) => Local is null
        ? Cluster!.CoreV1.DeleteNamespacedSecretAsync(name, ns, cancellationToken: cancellationToken)
        : Local.Secrets.DeleteAsync(name, cancellationToken);
}
