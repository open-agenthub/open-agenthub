using System.Net;
using AgentHub.Api.Auth;
using AgentHub.Api.Browser;
using AgentHub.Api.Network;
using k8s.Models;

namespace AgentHub.Api.Services;

internal sealed class LocalCapabilities : IForwardedPeerGuard, IBrowserClusterClient, INetworkPolicyClient
{
    public Task<bool> CanForwardAsync(IPAddress address, CancellationToken ct) => Task.FromResult(IPAddress.IsLoopback(address));
    public Task CreateAsync(BrowserPodResources resources, CancellationToken ct) =>
        throw new NotSupportedException("Browser sessions require Kubernetes.");
    public Task<BrowserPodSnapshot?> GetAsync(string ns, string id, CancellationToken ct) => Task.FromResult<BrowserPodSnapshot?>(null);
    public Task DeleteAsync(string ns, string id, CancellationToken ct) => Task.CompletedTask;
    public Task<IReadOnlyCollection<string>> ListSessionIdsAsync(string ns, CancellationToken ct) => Task.FromResult<IReadOnlyCollection<string>>([]);
    public Task CreateAsync(IReadOnlyList<V1NetworkPolicy> policies, CancellationToken ct) =>
        throw new NotSupportedException("Dynamic port grants require Kubernetes.");
    public Task DeleteBySessionAsync(string ns, string id, CancellationToken ct) => Task.CompletedTask;
}
