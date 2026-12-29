using k8s;
using k8s.Autorest;
using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>
/// The only way the backend creates or replaces a Kubernetes secret (KubernetesSecretWritesTests
/// checks that). A failure keeps its type and status, which callers decide on (409, 404), and
/// carries neither the request nor the API server's answer.
/// </summary>
public static class KubernetesSecretWrites
{
    public static Task<V1Secret> CreateSecretAsync(this IKubernetes cluster, V1Secret secret, string ns, CancellationToken ct = default) =>
        StatusOnlyAsync(() => cluster.CoreV1.CreateNamespacedSecretAsync(secret, ns, cancellationToken: ct));

    /// <summary>With a resourceVersion in the metadata, only that version is replaced (409 otherwise).</summary>
    public static Task<V1Secret> ReplaceSecretAsync(this IKubernetes cluster, V1Secret secret, string ns, CancellationToken ct = default) =>
        StatusOnlyAsync(() => cluster.CoreV1.ReplaceNamespacedSecretAsync(secret, secret.Metadata.Name, ns, cancellationToken: ct));

    private static async Task<V1Secret> StatusOnlyAsync(Func<Task<V1Secret>> write)
    {
        try { return await write(); }
        catch (HttpOperationException e)
        {
            var status = e.Response.StatusCode;
            // The wrapper copies the status and headers; nothing refers to the message afterwards.
            using var answer = new HttpResponseMessage(status);
            // Not as the inner exception either: a logger prints those too.
            throw new HttpOperationException($"Writing a Kubernetes secret failed with status {(int)status} ({status}).")
            {
                Response = new HttpResponseMessageWrapper(answer, "")
            };
        }
    }
}
