using System.Collections.Concurrent;
using System.Text;
using AgentHub.Api.Agents;
using AgentHub.Api.Browser;
using AgentHub.Api.Library;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Storage;
using AgentHub.Api.Usage;
using k8s;
using k8s.Models;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>One pass of the automatic runtime updates over several sessions (#930), over HTTP to a stand-in cluster.</summary>
public class RuntimeUpdateSweepTests
{
    private static readonly TimeSpan Limit = TimeSpan.FromSeconds(20);

    [Fact]
    public async Task ARuntimeThatDoesNotAnswer_DoesNotHoldUpTheOthers()
    {
        await using var world = await World.Start(6);
        world.Silent.Add("s0");
        var pass = world.Service.ReconcileRuntimeImagesAsync(CancellationToken.None);
        try
        {
            await world.Until(() => Enumerable.Range(1, 5).All(i => world.Pods.TryGetValue($"s{i}", out var pod) && pod.Image == "current"));
            Assert.False(pass.IsCompleted);
            Assert.Equal("old", world.Pods["s0"].Image);
        }
        finally { world.Answer.TrySetResult(); await pass.WaitAsync(Limit); }
    }

    [Fact]
    public async Task OnlyAFewSessionsAreSavedAtTheSameTime()
    {
        await using var world = await World.Start(9);
        foreach (var id in world.Pods.Keys) world.Silent.Add(id);
        var pass = world.Service.ReconcileRuntimeImagesAsync(CancellationToken.None);
        try
        {
            await world.Until(() => world.Asked.Count == SessionMaintenance.AtOnce);
            await Task.Delay(300);
            Assert.Equal(SessionMaintenance.AtOnce, world.Asked.Count);
        }
        finally { world.Answer.TrySetResult(); await pass.WaitAsync(Limit); }
        Assert.Equal(9, world.Asked.Count);
    }

    [Fact]
    public async Task ASessionWhoseUpdateFailed_ComesLastInTheNextPass()
    {
        await using var world = await World.Start(6);
        world.Refusing.Add("s0");
        await world.Service.ReconcileRuntimeImagesAsync(CancellationToken.None).WaitAsync(Limit);
        Assert.Equal("old", world.Pods["s0"].Image);

        foreach (var id in world.Pods.Keys) world.Pods[id] = ("old", 1);
        world.Asked.Clear();
        world.Refusing.Clear();
        foreach (var id in world.Pods.Keys) world.Silent.Add(id);
        var pass = world.Service.ReconcileRuntimeImagesAsync(CancellationToken.None);
        try
        {
            await world.Until(() => world.Asked.Count == SessionMaintenance.AtOnce);
            Assert.DoesNotContain("s0", world.Asked);
        }
        finally { world.Answer.TrySetResult(); await pass.WaitAsync(Limit); }
        Assert.Equal("current", world.Pods["s0"].Image);
    }

    [Fact]
    public async Task AnUnexpectedError_DoesNotStopTheOtherUpdates()
    {
        await using var world = await World.Start(6);
        world.Broken.Add("s0");
        await world.Service.ReconcileRuntimeImagesAsync(CancellationToken.None).WaitAsync(Limit);
        Assert.All(Enumerable.Range(1, 5), i => Assert.Equal("current", world.Pods[$"s{i}"].Image));
    }

    private sealed class World : IAsyncDisposable
    {
        private WebApplication _app = null!;
        private Kubernetes _cluster = null!;
        public KubernetesSessionService Service = null!;
        public readonly ConcurrentDictionary<string, (string Image, int Uid)> Pods = new();
        public readonly HashSet<string> Silent = [], Refusing = [], Broken = [];
        /// <summary>The sessions whose runtime was asked to save, in this order.</summary>
        public readonly ConcurrentQueue<string> Asked = new();
        public readonly TaskCompletionSource Answer = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly ConcurrentDictionary<string, bool> _saved = new();

        public async Task Until(Func<bool> reached)
        {
            for (var end = DateTime.UtcNow + Limit; !reached(); await Task.Delay(20))
                Assert.True(DateTime.UtcNow < end, "Not reached; asked: " + string.Join(", ", Asked));
        }

        private V1Pod Pod(string id) => new()
        {
            ApiVersion = "v1", Kind = "Pod",
            Metadata = new() { Name = "session-" + id, Uid = $"{id}-{Pods[id].Uid}", Labels = new Dictionary<string, string> { ["agenthub.dev/session"] = id } },
            Spec = new() { Containers = [new() { Name = "agent", Image = Pods[id].Image }] },
            Status = new() { Phase = "Running", PodIP = "127.0.0.1" }
        };

        public static async Task<World> Start(int sessions)
        {
            var world = new World();
            var records = new Dictionary<string, SessionRecord>();
            for (var i = 0; i < sessions; i++)
            {
                world.Pods["s" + i] = ("old", 0);
                records["s" + i] = new() { Id = "s" + i, Owner = "owner", CallbackToken = "s" + i, AgentSessionId = "conversation", Agent = AgentKind.Claude,
                    AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Interactive, UiMode = SessionUiMode.Chat, Status = "Running" };
            }
            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Logging.ClearProviders();
            var app = world._app = builder.Build();
            app.MapPost("/agenthub/runtime-drain", async (HttpRequest request) =>
            {
                var id = request.Headers["X-Agent-Token"].ToString();
                world.Asked.Enqueue(id);
                if (world.Refusing.Contains(id)) return Results.StatusCode(503);
                if (world.Silent.Contains(id)) await world.Answer.Task;
                world._saved[id] = true;
                return Results.Ok();
            });
            app.MapDelete("/agenthub/runtime-drain", () => Results.Ok());
            const string pods = "/api/v1/namespaces/{ns}/pods", secrets = "/api/v1/namespaces/{ns}/secrets";
            app.MapGet(pods, () => Results.Json(new V1PodList { ApiVersion = "v1", Kind = "PodList", Metadata = new(),
                Items = [.. world.Pods.Keys.Order().Select(world.Pod)] }));
            app.MapGet("/apis/batch/v1/namespaces/{ns}/cronjobs", () => Results.Json(new V1CronJobList { ApiVersion = "batch/v1", Kind = "CronJobList", Metadata = new(), Items = [] }));
            app.MapGet(pods + "/{name}", (string name) => world.Pods.ContainsKey(name[8..]) ? Results.Json(world.Pod(name[8..])) : Results.NotFound());
            app.MapDelete(pods + "/{name}", (string name) => { world.Pods.TryRemove(name[8..], out _); return Results.Json(new V1Pod { ApiVersion = "v1", Kind = "Pod" }); });
            app.MapPost(pods, async (HttpRequest request) =>
            {
                using var reader = new StreamReader(request.Body);
                var pod = KubernetesJson.Deserialize<V1Pod>(await reader.ReadToEndAsync());
                if (!request.Query.ContainsKey("dryRun"))
                    world.Pods[pod.Metadata.Name[8..]] = (pod.Spec.Containers.Single(c => c.Name == "agent").Image, 1);
                return Results.Json(pod);
            });
            app.MapGet(secrets + "/{name}", (string name) => Results.Json(new V1Secret { ApiVersion = "v1", Kind = "Secret", Metadata = new() { Name = name, ResourceVersion = "1" },
                Data = new Dictionary<string, byte[]> { ["anthropic_api_key"] = Encoding.UTF8.GetBytes("example") } }));
            app.MapPost(secrets, () => Results.Json(new V1Secret { ApiVersion = "v1", Kind = "Secret" }));
            app.MapPut(secrets + "/{name}", () => Results.Json(new V1Secret { ApiVersion = "v1", Kind = "Secret" }));
            app.MapDelete(secrets + "/{name}", () => Results.Json(new V1Secret { ApiVersion = "v1", Kind = "Secret" }));
            await app.StartAsync();

            var address = new Uri(app.Urls.Single());
            world._cluster = new Kubernetes(new KubernetesClientConfiguration { Host = address.ToString() });
            var store = RuntimeProofProxy.Make<ISessionStore>((method, args) => method.Name switch
            {
                "GetAsync" => Task.FromResult(records.GetValueOrDefault((string)args![1]!)),
                "GetByIdAsync" => world.Broken.Contains((string)args![0]!) ? Task.FromException<SessionRecord?>(new DatabaseBusyException())
                    : Task.FromResult(records.GetValueOrDefault((string)args[0]!)),
                "ListAsync" => Task.FromResult<IReadOnlyList<SessionRecord>>([.. records.Values]),
                _ => null
            });
            var artifacts = RuntimeProofProxy.Make<IArtifactStore>((method, args) => method.Name switch
            {
                "get_IsConfigured" => true,
                "HeadAsync" => Task.FromResult<ArtifactObjectInfo?>(new(1, "application/gzip", new DateTime(2026, 12, 16, 0, 0, 0, DateTimeKind.Utc),
                    world._saved.Keys.Any(id => ((string)args![0]!).Contains(id + "/")) ? "new" : "old")),
                "PresignGet" or "PresignPut" => "http://example.com/state.tgz",
                _ => null
            });
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["AgentHub:Namespace"] = "proof", ["AgentHub:AgentImage"] = "current", ["AgentHub:AgentPort"] = address.Port.ToString(),
                ["AgentHub:SkillLibraryMcp"] = "false", ["AgentHub:AutoUpdateRuntimeImages"] = "true"
            }).Build();
            world.Service = new(config, store, RuntimeProofProxy.Make<IProjectStore>((method, _) => method.Name == "ListAsync"
                    ? Task.FromResult<IReadOnlyList<ProjectInfo>>([]) : null), artifacts, RuntimeProofProxy.Make<IBrowserService>(), RuntimeProofProxy.Make<IGitAuthService>(),
                new UsageLimitService(RuntimeProofProxy.Make<IUsageStore>(), RuntimeProofProxy.Make<IPersonalUsageLimitSource>(), []), new AllowAllAgentsProvider(), null!, null!,
                new InMemoryEphemeralApiMcpStore(), null!, NullLogger<KubernetesSessionService>.Instance, runtimeUpdateLock: new Locks(), cluster: world._cluster,
                podRequests: TestPods.Live(new HttpClient()), providerSwitches: RuntimeProofProxy.Make<IProviderSwitchStore>());
            return world;
        }

        public async ValueTask DisposeAsync() { Answer.TrySetResult(); _cluster.Dispose(); await _app.DisposeAsync(); }
    }

    private sealed class Locks : ISessionExpiryLock
    {
        private readonly ConcurrentDictionary<string, bool> _held = new();
        public Task<IAsyncDisposable?> TryAcquireAsync(string id, CancellationToken ct = default) =>
            Task.FromResult<IAsyncDisposable?>(_held.TryAdd(id, true) ? new Lease(() => _held.TryRemove(id, out _)) : null);
        private sealed class Lease(Action release) : IAsyncDisposable
        {
            public ValueTask DisposeAsync() { release(); return ValueTask.CompletedTask; }
        }
    }
}
