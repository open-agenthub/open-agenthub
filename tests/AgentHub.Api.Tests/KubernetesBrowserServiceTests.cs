using System.Net;
using System.Security.Cryptography;
using System.Text;
using AgentHub.Api.Browser;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Storage;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public sealed partial class KubernetesBrowserServiceTests
{
    [Fact]
    public async Task ConcurrentEnsure_CreatesOnePodAndReturnsOneLease()
    {
        var leases = new MemoryLeaseStore();
        var cluster = new RecordingBrowserCluster();
        var distributedLock = new RecordingBrowserSessionLock();
        var service = Service(leases, cluster, new RecordingArtifacts(), distributedLock);

        var connections = await Task.WhenAll(
            service.EnsureAsync(new(Session()), IPAddress.Parse("10.0.0.8")), service.EnsureAsync(new(Session()), IPAddress.Parse("10.0.0.8")));

        Assert.Equal(1, cluster.CreateCalls);
        Assert.Single(leases.Items);
        Assert.True(distributedLock.AcquireCalls >= 2);
        Assert.Equal(1, distributedLock.MaxConcurrent);
        Assert.All(connections, c => Assert.Equal("10.0.0.9", c.PodIp));
    }

    [Fact]
    public async Task CancelledStartup_CleansPodPoliciesAndLease()
    {
        var leases = new MemoryLeaseStore();
        var cluster = new RecordingBrowserCluster
        {
            Get = _ => throw new OperationCanceledException()
        };
        var service = Service(leases, cluster, new RecordingArtifacts());

        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            service.EnsureAsync(new(Session()), IPAddress.Parse("10.0.0.8")));

        Assert.Equal(1, cluster.DeleteCalls);
        Assert.Empty(leases.Items);
    }
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CreateErrorSurvivesUnavailableCleanupCheck(bool cancelled)
    {
        Exception original = cancelled ? new OperationCanceledException() : new HttpRequestException();
        var leases = new MemoryLeaseStore();
        var cluster = new RecordingBrowserCluster { Create = _ => throw original };
        var service = Service(leases, cluster, new RecordingArtifacts(), new RecordingBrowserSessionLock { Offline = true });

        var observed = await Record.ExceptionAsync(() => service.EnsureAsync(new(Session()), IPAddress.Loopback));

        Assert.Same(original, observed);
        Assert.Equal(0, cluster.DeleteCalls);
        Assert.Equal(BrowserPhase.Pending, Assert.Single(leases.Items).Value.Phase);
    }

    [Fact]
    public async Task CancelledCreate_CleansPartialResourcesAndLease()
    {
        var leases = new MemoryLeaseStore();
        var cluster = new RecordingBrowserCluster
        {
            Create = _ => throw new OperationCanceledException()
        };
        var service = Service(leases, cluster, new RecordingArtifacts());

        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            service.EnsureAsync(new(Session()), IPAddress.Parse("10.0.0.8")));

        Assert.Equal(1, cluster.DeleteCalls);
        Assert.Empty(leases.Items);
    }

    [Fact]
    public async Task StoppingLease_IsDeletedBeforeANewGenerationStarts()
    {
        var leases = new MemoryLeaseStore();
        await leases.TryCreateAsync(BrowserLease.Pending("session-1", "old-lease", [1]) with
        { Phase = BrowserPhase.Stopping });
        var cluster = new RecordingBrowserCluster();
        var service = Service(leases, cluster, new RecordingArtifacts());

        var connection = await service.EnsureAsync(new(Session()), IPAddress.Parse("10.0.0.8"));

        Assert.Equal(1, cluster.DeleteCalls);
        Assert.Equal(1, cluster.CreateCalls);
        Assert.Equal(BrowserPhase.Running, connection.Browser.Phase);
        Assert.DoesNotContain(leases.Items.Values, lease => lease.LeaseId == "old-lease");
    }

    [Fact]
    public async Task ReadyPodFromAnotherGeneration_IsRejectedAndCleaned()
    {
        var leases = new MemoryLeaseStore();
        var cluster = new RecordingBrowserCluster
        {
            Get = _ => Task.FromResult<BrowserPodSnapshot?>(
                new("10.0.0.9", true, null, "foreign-lease"))
        };
        var service = Service(leases, cluster, new RecordingArtifacts());

        await Assert.ThrowsAsync<BrowserStartException>(() =>
            service.EnsureAsync(new(Session()), IPAddress.Parse("10.0.0.8")));

        Assert.Equal(1, cluster.DeleteCalls);
        Assert.Equal(BrowserPhase.Failed, leases.Items.Values.Single().Phase);
        Assert.Equal("lease_conflict", leases.Items.Values.Single().FailureCode);
    }
    [Fact]
    public async Task MintStateUrls_RequiresExactBrowserToken()
    {
        var leases = new MemoryLeaseStore();
        var rawToken = "browser-secret";
        await leases.TryCreateAsync(BrowserLease.Pending(
            "session-1", "lease-1", SHA256.HashData(Encoding.UTF8.GetBytes(rawToken))));
        var artifacts = new RecordingArtifacts();
        var service = Service(leases, new RecordingBrowserCluster(), artifacts);

        Assert.Null(await service.MintStateUrlsAsync("lease-1", "wrong"));
        Assert.Null(await service.LeaseSessionAsync("lease-1", "wrong", default));
        Assert.Equal("session-1", (await service.LeaseSessionAsync("lease-1", rawToken, default))!.Id);
        var controller = new AgentHub.Api.Controllers.BrowserLeaseController(service)
        {
            ControllerContext = new() { HttpContext = new Microsoft.AspNetCore.Http.DefaultHttpContext() }
        };
        controller.Request.Headers["X-Agent-Token"] = "session-token";
        Assert.IsType<Microsoft.AspNetCore.Mvc.UnauthorizedResult>(await controller.Values("lease-1", null!, default));
        controller.Request.Headers["X-Browser-Token"] = "wrong";
        Assert.IsType<Microsoft.AspNetCore.Mvc.UnauthorizedResult>(await controller.Values("lease-1", null!, default));
        var urls = await service.MintStateUrlsAsync("lease-1", rawToken);

        Assert.NotNull(urls);
        Assert.EndsWith("browser-cookies.json", artifacts.LastGetKey);
        Assert.Equal(artifacts.LastGetKey, artifacts.LastPutKey);
    }

    [Fact]
    public async Task Resize_RunningLeaseTargetsItsRecordedPodWithoutMutatingTheLease()
    {
        var leases = new MemoryLeaseStore();
        await leases.TryCreateAsync(BrowserLease.Pending("session-1", "lease-1", [1]));
        await leases.SetRunningAsync("lease-1", "10.0.0.9");
        var runtime = new RecordingBrowserRuntime();
        var service = Service(leases, new RecordingBrowserCluster(), new RecordingArtifacts(), runtime: runtime);

        await service.ResizeAsync("session-1", new BrowserViewport(800, 600));

        Assert.Equal("10.0.0.9", runtime.PodIp);
        Assert.Equal(new BrowserViewport(800, 600), runtime.Viewport);
        Assert.Equal(BrowserPhase.Running, leases.Items["session-1"].Phase);
    }

    [Fact]
    public async Task Resize_RejectsBrowserWithoutARunningPod()
    {
        var leases = new MemoryLeaseStore();
        await leases.TryCreateAsync(BrowserLease.Pending("session-1", "lease-1", [1]));
        var runtime = new RecordingBrowserRuntime();
        var service = Service(leases, new RecordingBrowserCluster(), new RecordingArtifacts(), runtime: runtime);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            service.ResizeAsync("session-1", new BrowserViewport(800, 600)));

        Assert.Null(runtime.PodIp);
    }

    [Fact]
    public async Task Resize_RuntimeFailureDoesNotStopOrMutateTheLease()
    {
        var leases = new MemoryLeaseStore();
        await leases.TryCreateAsync(BrowserLease.Pending("session-1", "lease-1", [1]));
        await leases.SetRunningAsync("lease-1", "10.0.0.9");
        var runtime = new RecordingBrowserRuntime { Error = new HttpRequestException("runtime failed") };
        var service = Service(leases, new RecordingBrowserCluster(), new RecordingArtifacts(), runtime: runtime);

        await Assert.ThrowsAsync<HttpRequestException>(() =>
            service.ResizeAsync("session-1", new BrowserViewport(800, 600)));

        Assert.Equal(BrowserPhase.Running, leases.Items["session-1"].Phase);
    }

    [Theory]
    [InlineData("ended")]
    [InlineData("missing")]
    [InlineData("foreign")]
    public async Task Ensure_RunningLeaseWhosePodIsGone_ReplacesThePod(string state)
    {
        var leases = new MemoryLeaseStore();
        await leases.TryCreateAsync(RunningLease("10.0.0.5"));
        var gets = 0;
        RecordingBrowserCluster cluster = null!;
        cluster = new RecordingBrowserCluster
        {
            Get = _ => Task.FromResult<BrowserPodSnapshot?>(Interlocked.Increment(ref gets) == 1
                ? state switch
                {
                    "ended" => new("10.0.0.5", false, null, "lease-1", Gone: true),
                    "foreign" => new("10.0.0.5", true, null, "someone-else"),
                    _ => null
                }
                : new("10.0.0.9", true, null, cluster.CreatedLeaseId))
        };
        var service = Service(leases, cluster, new RecordingArtifacts());

        var connection = await service.EnsureAsync(new(Session()), IPAddress.Parse("10.0.0.8"));

        Assert.Equal(1, cluster.DeleteCalls);
        Assert.Equal(1, cluster.CreateCalls);
        Assert.Equal("http://10.0.0.9:9222", connection.CdpEndpoint);
        Assert.NotEqual("lease-1", leases.Items["session-1"].LeaseId);
        Assert.Equal(BrowserPhase.Running, leases.Items["session-1"].Phase);
    }

    [Fact]
    public async Task Ensure_RunningLeaseWithLivePod_ReturnsItWithoutCreating()
    {
        var leases = new MemoryLeaseStore();
        await leases.TryCreateAsync(RunningLease("10.0.0.5"));
        var cluster = new RecordingBrowserCluster
        { Get = _ => Task.FromResult<BrowserPodSnapshot?>(new("10.0.0.5", true, null, "lease-1")) };
        var service = Service(leases, cluster, new RecordingArtifacts());

        var connection = await service.EnsureAsync(new(Session()), IPAddress.Parse("10.0.0.8"));

        Assert.Equal(0, cluster.CreateCalls);
        Assert.Equal(0, cluster.DeleteCalls);
        Assert.Equal("http://10.0.0.5:9222", connection.CdpEndpoint);
    }

    [Fact]
    public async Task Status_RunningLeaseWhosePodEnded_ReportsPodGone()
    {
        var leases = new MemoryLeaseStore();
        await leases.TryCreateAsync(RunningLease("10.0.0.5"));
        var cluster = new RecordingBrowserCluster
        { Get = _ => Task.FromResult<BrowserPodSnapshot?>(new("10.0.0.5", false, null, "lease-1", Gone: true)) };
        var service = Service(leases, cluster, new RecordingArtifacts());

        var summary = await service.GetSummaryAsync("session-1");

        Assert.Equal(BrowserPhase.Failed, summary.Phase);
        Assert.Equal(KubernetesBrowserService.PodGone, summary.FailureCode);
        Assert.Equal(BrowserPhase.Failed, leases.Items["session-1"].Phase);
    }

    [Fact]
    public async Task Status_KeepsTheRecordedLeaseWhenTheApiServerDoesNotAnswer()
    {
        var leases = new MemoryLeaseStore();
        await leases.TryCreateAsync(RunningLease("10.0.0.5"));
        var cluster = new RecordingBrowserCluster { Get = _ => throw new HttpRequestException("down") };
        var service = Service(leases, cluster, new RecordingArtifacts());

        Assert.Equal(BrowserPhase.Running, (await service.GetSummaryAsync("session-1")).Phase);
    }

    private static BrowserLease RunningLease(string podIp) =>
        BrowserLease.Pending("session-1", "lease-1", [1]) with { Phase = BrowserPhase.Running, PodIp = podIp };

    [Fact]
    public async Task Stop_RemovesClusterResourcesAndLease()
    {
        var leases = new MemoryLeaseStore();
        await leases.TryCreateAsync(BrowserLease.Pending("session-1", "lease-1", [1]));
        var cluster = new RecordingBrowserCluster();
        var service = Service(leases, cluster, new RecordingArtifacts());

        await service.StopAsync("session-1");

        Assert.Equal(1, cluster.DeleteCalls);
        Assert.Empty(leases.Items);
    }

    private static KubernetesBrowserService Service(
        IBrowserLeaseStore leases, IBrowserClusterClient cluster, IArtifactStore artifacts,
        IBrowserSessionLock? sessionLock = null, IBrowserRuntimeClient? runtime = null,
        IConfiguration? configuration = null, IAgentPodIdentityResolver? pods = null, RunBlocks? blocks = null)
    {
        var config = configuration ?? new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["AgentHub:Namespace"] = "sessions-ns",
            ["AgentHub:CallbackBaseUrl"] = "http://backend.control-ns.svc.cluster.local",
            ["Browser:StartupTimeoutSeconds"] = "2"
        }).Build();
        return new KubernetesBrowserService(config, leases, new FixedSessionStore(Session()), artifacts, cluster,
            runtime ?? new RecordingBrowserRuntime(), sessionLock ?? new RecordingBrowserSessionLock(), NullLogger<KubernetesBrowserService>.Instance, pods, blocks);
    }

    private static SessionRecord Session(string id = "session-1") => new()
    {
        Id = id, Owner = "owner", CallbackToken = "callback",
        AgentSessionId = "thread", Mode = SessionMode.Interactive
    };

    private sealed class FixedSessionStore(SessionRecord session) : ISessionStore
    {
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task UpsertAsync(SessionRecord r, CancellationToken ct = default) => Task.CompletedTask;
        public Task<SessionRecord?> GetAsync(string owner, string id, CancellationToken ct = default) =>
            Task.FromResult<SessionRecord?>(session.Owner == owner && session.Id == id ? session : null);
        public Task<SessionRecord?> GetByIdAsync(string id, CancellationToken ct = default) =>
            Task.FromResult<SessionRecord?>(session.Id == id ? session : null);
        public Task<SessionRecord?> GetByCallbackTokenAsync(string token, CancellationToken ct = default) =>
            Task.FromResult<SessionRecord?>(session.CallbackToken == token ? session : null);
        public Task<IReadOnlyList<SessionRecord>> ListAsync(string owner, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<SessionRecord>>([session]);
        public Task UpdateStatusAsync(string id, string status, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetQuestionPendingAsync(string id, bool pending, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetScrollbackAsync(string id, string text, CancellationToken ct = default) => Task.CompletedTask;
        public Task<string?> GetScrollbackAsync(string id, CancellationToken ct = default) => Task.FromResult<string?>(null);
        public Task DeleteAsync(string id, CancellationToken ct = default) => Task.CompletedTask;
    }

    private sealed class RecordingBrowserSessionLock : IBrowserSessionLock
    {
        private readonly SemaphoreSlim gate = new(1, 1);
        private int concurrent;
        public bool Offline;
        public Task<bool> ConfirmAsync(string id) => Offline ? throw new DatabaseBusyException() : Task.FromResult(true);
        public int AcquireCalls;
        public int MaxConcurrent;
        public async Task<IAsyncDisposable> AcquireAsync(string sessionId, CancellationToken ct = default)
        {
            Interlocked.Increment(ref AcquireCalls);
            await gate.WaitAsync(ct);
            var current = Interlocked.Increment(ref concurrent);
            MaxConcurrent = Math.Max(MaxConcurrent, current);
            return new Release(() => { Interlocked.Decrement(ref concurrent); gate.Release(); });
        }
        private sealed class Release(Action release) : IAsyncDisposable
        {
            public ValueTask DisposeAsync() { release(); return ValueTask.CompletedTask; }
        }
    }
    private sealed class RecordingBrowserRuntime : IBrowserRuntimeClient
    {
        public string? PodIp { get; private set; }
        public BrowserViewport? Viewport { get; private set; }
        public Exception? Error { get; init; }
        public Task ResizeAsync(BrowserTarget target, BrowserViewport viewport, CancellationToken ct = default)
        {
            PodIp = target.PodIp;
            Viewport = viewport;
            return Error is null ? Task.CompletedTask : Task.FromException(Error);
        }
        public Task PasteAsync(BrowserTarget target, string text, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<BrowserDialogState?> DialogAsync(BrowserTarget target, string leaseId, BrowserDialogRequest request, CancellationToken ct) =>
            throw new NotSupportedException();
        public Task<string> CopyAsync(BrowserTarget target, bool cut, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    private sealed class RecordingBrowserCluster : IBrowserClusterClient
    {
        public int CreateCalls;
        public int DeleteCalls;
        public string? CreatedLeaseId;
        public Func<CancellationToken, Task>? Create { get; init; }
        public Func<CancellationToken, Task<BrowserPodSnapshot?>>? Get { get; init; }
        public Task CreateAsync(BrowserPodResources resources, CancellationToken ct = default)
        {
            Interlocked.Increment(ref CreateCalls);
            CreatedLeaseId = resources.Pod.Metadata.Labels[BrowserPodSpecFactory.LeaseLabel];
            return Create?.Invoke(ct) ?? Task.CompletedTask;
        }
        public Task<BrowserPodSnapshot?> GetAsync(string namespaceName, string sessionId,
            CancellationToken ct = default) => Get?.Invoke(ct) ??
                Task.FromResult<BrowserPodSnapshot?>(new("10.0.0.9", true, null, CreatedLeaseId));
        public Task<bool> DeleteAsync(string namespaceName, string sessionId, CancellationToken ct = default)
        { Interlocked.Increment(ref DeleteCalls); return Task.FromResult(true); }
        public Task<IReadOnlyCollection<string>> ListSessionIdsAsync(string namespaceName,
            CancellationToken ct = default) => Task.FromResult<IReadOnlyCollection<string>>([]);
    }

    private sealed class MemoryLeaseStore : IBrowserLeaseStore
    {
        public Dictionary<string, BrowserLease> Items { get; } = new();
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task<bool> TryCreateAsync(BrowserLease lease, CancellationToken ct = default)
        { lock (Items) { if (Items.ContainsKey(lease.SessionId)) return Task.FromResult(false); Items[lease.SessionId] = lease; return Task.FromResult(true); } }
        public Task<bool> TryCreateForRunAsync(BrowserLease lease, int limit, CancellationToken ct = default) => TryCreateAsync(lease, ct);
        public Task<BrowserLease?> GetBySessionAsync(string sessionId, CancellationToken ct = default)
        { lock (Items) return Task.FromResult(Items.GetValueOrDefault(sessionId)); }
        public Task<BrowserLease?> GetByLeaseAsync(string leaseId, CancellationToken ct = default)
        { lock (Items) return Task.FromResult(Items.Values.SingleOrDefault(x => x.LeaseId == leaseId)); }
        public Task<IReadOnlyDictionary<string, BrowserLease>> ListBySessionsAsync(
            IReadOnlyCollection<string> sessionIds, CancellationToken ct = default)
        { lock (Items) return Task.FromResult<IReadOnlyDictionary<string, BrowserLease>>(
            Items.Where(x => sessionIds.Contains(x.Key)).ToDictionary()); }
        public Task<IReadOnlyCollection<BrowserLease>> ListAsync(CancellationToken ct = default)
        { lock (Items) return Task.FromResult<IReadOnlyCollection<BrowserLease>>(Items.Values.ToArray()); }
        public Task RefreshPendingAsync(string leaseId, CancellationToken ct) =>
            Update(leaseId, x => x.Phase == BrowserPhase.Pending ? x with { UpdatedAt = DateTime.UtcNow } : x);
        public Task SetRunningAsync(string leaseId, string podIp, CancellationToken ct = default) =>
            Update(leaseId, x => x with { Phase = BrowserPhase.Running, PodIp = podIp });
        public Task SetFailedAsync(string leaseId, string failureCode, CancellationToken ct = default) =>
            Update(leaseId, x => x with { Phase = BrowserPhase.Failed, FailureCode = failureCode });
        public Task SetStoppingAsync(string leaseId, CancellationToken ct = default) =>
            Update(leaseId, x => x with { Phase = BrowserPhase.Stopping });
        public Task DeleteAsync(string leaseId, CancellationToken ct = default)
        { lock (Items) { var item = Items.SingleOrDefault(x => x.Value.LeaseId == leaseId); if (item.Key is not null) Items.Remove(item.Key); } return Task.CompletedTask; }
        private Task Update(string leaseId, Func<BrowserLease, BrowserLease> update)
        { lock (Items) { var item = Items.Single(x => x.Value.LeaseId == leaseId); Items[item.Key] = update(item.Value); } return Task.CompletedTask; }
    }

    private sealed class RecordingArtifacts : IArtifactStore
    {
        public string? LastGetKey { get; private set; }
        public string? LastPutKey { get; private set; }
        public string PresignPut(string key, TimeSpan ttl) { LastPutKey = key; return "put"; }
        public string PresignGet(string key, TimeSpan ttl) { LastGetKey = key; return "get"; }
        public Task<string?> GetTextAsync(string key, CancellationToken ct = default) => Task.FromResult<string?>(null);
        public Task<bool> TryPutTextAsync(string key, string text, CancellationToken ct = default) => Task.FromResult(false);
        public Task DeleteAsync(string key, CancellationToken ct = default) => Task.CompletedTask;
    }
}