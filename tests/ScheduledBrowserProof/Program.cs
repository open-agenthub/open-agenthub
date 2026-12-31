// #785, step B2: the real browser service, cluster client, run check, reconciler, lease store and session lock on a
// real kube-apiserver with its CronJob and Job controllers, and a real PostgreSQL. See README.md.
// There is no kubelet: this program gives pods their phase and address, and ends the runs.
using System.Net;
using System.Reflection;
using AgentHub.Api.Browser;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Storage;
using k8s;
using k8s.Autorest;
using k8s.Models;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

var ns = "routine-" + Guid.NewGuid().ToString("N")[..8];
var hold = new HoldDelete();
var kube = KubernetesClientConfiguration.BuildConfigFromConfigFile(Environment.GetEnvironmentVariable("KUBECONFIG"));
var k8s = new Kubernetes(kube);
var cluster = new KubernetesBrowserClusterClient(new Kubernetes(kube, hold));
await k8s.CoreV1.CreateNamespaceAsync(new V1Namespace { Metadata = new() { Name = ns } });
foreach (var account in new[] { "agenthub-agent", "agenthub-browser" })
    try { await k8s.CoreV1.CreateNamespacedServiceAccountAsync(new V1ServiceAccount { Metadata = new() { Name = account } }, ns); } catch (HttpOperationException) { }

var postgres = Environment.GetEnvironmentVariable("AGENTHUB_TEST_POSTGRES_CONNECTION_STRING")
    ?? throw new InvalidOperationException("AGENTHUB_TEST_POSTGRES_CONNECTION_STRING is not set.");
var schema = ns.Replace('-', '_');
await Sql($"CREATE SCHEMA {schema}; CREATE TABLE {schema}.sessions (id text PRIMARY KEY); INSERT INTO {schema}.sessions VALUES ('r1'), ('r2')");
var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
{
    ["ConnectionStrings:Postgres"] = new NpgsqlConnectionStringBuilder(postgres) { SearchPath = schema }.ConnectionString,
    ["AgentHub:Namespace"] = ns, ["AgentHub:CallbackBaseUrl"] = "http://backend.example.com",
    ["Browser:Image"] = "example.com/browser:proof", ["Browser:PreviewPorts:0"] = "5173"
}).Build();
var leases = new PostgresBrowserLeaseStore(config);
await leases.InitializeAsync();
var pods = new KubernetesAgentPodIdentityResolver(k8s, ns);

var ok = true;
using var stop = new CancellationTokenSource();
var kubelet = Task.Run(Kubelet);
try
{
    await Task.WhenAll(TwoRuns(), Stuck());
}
finally
{
    stop.Cancel();
    await kubelet;
    await k8s.CoreV1.DeleteNamespaceAsync(ns);
    await Sql($"DROP SCHEMA {schema} CASCADE");
}
Console.WriteLine(ok ? "VERDICT PASS" : "VERDICT FAIL");
return ok ? 0 : 1;

async Task TwoRuns()
{
    var session = Routine("r1");
    var service = Service(session);
    var caller = new BrowserRequestAuthorizer(Stub<ISessionStore>.With(session), pods);

    // A template made by an older version: the switch adds what it lacks.
    await CreateCronJob("r1");
    var cron = await k8s.BatchV1.ReadNamespacedCronJobAsync("session-r1", ns);
    await k8s.BatchV1.PatchNamespacedCronJobAsync(new V1Patch(KubernetesJson.Serialize(
        ScheduledTemplateBrowser.Operations(cron.Spec.JobTemplate.Spec.Template.Spec, true)), V1Patch.PatchType.JsonPatch), "session-r1", ns);

    var first = await StartRun("r1", "10.9.0.1");
    var env = first.Spec.Containers[0].Env.ToDictionary(e => e.Name);
    Check("the run has the switch and its own identity", env[ScheduledTemplateBrowser.Variable].Value == "1"
        && env["AGENTHUB_POD_UID"].ValueFrom.FieldRef.FieldPath == "metadata.uid"
        && env["AGENTHUB_RUN_UID"].ValueFrom.FieldRef.FieldPath.Contains("controller-uid"));
    Check("the hub recognises the pod as the current run",
        (await caller.AuthorizeAsync("r1", "token-r1", IPAddress.Parse("10.9.0.1"), Run(first)))?.Run is { } run && run.PodUid == first.Metadata.Uid);

    var hand = await StartByHand("r1", "10.9.0.77");
    Check("a Job made by hand from the CronJob gets no browser",
        await caller.AuthorizeAsync("r1", "token-r1", IPAddress.Parse("10.9.0.77"), Run(hand)) is null
        && await Code(() => service.EnsureAsync(new(session, Run(hand)), IPAddress.Parse("10.9.0.77"))) == BrowserStartException.NotCurrentRun);
    await End(hand);

    await service.EnsureAsync(new(session, Run(first)), IPAddress.Parse("10.9.0.1"));
    var lease = (await leases.GetBySessionAsync("r1"))!;
    var browser = await k8s.CoreV1.ReadNamespacedPodAsync("browser-r1", ns);
    var policies = await Policies("r1");
    Check($"the API server accepted the browser pod and {policies.Count} policies", policies.Count == 6);
    Check("the browser pod ends with its run at the latest", browser.Spec.ActiveDeadlineSeconds is > 0 and <= 6 * 3600);
    Check("no policy names an address", !policies.Any(p => KubernetesJson.Serialize(p).Contains("10.9.0.")));
    Check("the browser has no address for storage", browser.Spec.Containers[0].Env.Single(e => e.Name == "AGENTHUB_BROWSER_CALLBACK_URL").Value is null or "");

    // The run ends without a last word. The next one is overdue, gets the same address and asks at once.
    await End(first);
    var second = await StartRun("r1", "10.9.0.1");
    var selected = await Selected(policies.Single(p => p.Metadata.Name.EndsWith("-cdp-out", StringComparison.Ordinal)));
    Check("the policies of the first run select its pod only", selected.SequenceEqual([first.Metadata.Uid]));
    var late = await Code(() => service.EnsureAsync(new(session, Run(first)), IPAddress.Parse("10.9.0.1")));
    Check("a late request of the first run from the same address is refused and changes nothing",
        late == BrowserStartException.NotCurrentRun && (await leases.GetBySessionAsync("r1"))!.LeaseId == lease.LeaseId);
    // Its first delete is answered late: the API server gets it once the second run has its browser.
    hold.Arm($"/pods/browser-r1");
    await service.EnsureAsync(new(session, Run(second)), IPAddress.Parse("10.9.0.1"));
    var next = (await leases.GetBySessionAsync("r1"))!;
    var fresh = await k8s.CoreV1.ReadNamespacedPodAsync("browser-r1", ns);
    Check("the second run replaced the browser of the first", next.LeaseId != lease.LeaseId
        && next.AgentPodUid == second.Metadata.Uid && fresh.Metadata.Uid != browser.Metadata.Uid);
    Check("all policies are the second run's", (await Policies("r1")) is { Count: 6 } now
        && now.All(p => p.Metadata.Labels[BrowserPodSpecFactory.LeaseLabel] == next.LeaseId));
    Check($"a delete meant for the first browser that arrives late is refused ({(int)await hold.ReplayAsync()})",
        hold.Replayed == HttpStatusCode.Conflict && (await k8s.CoreV1.ReadNamespacedPodAsync("browser-r1", ns)).Metadata.DeletionTimestamp is null);

    // It looks at every lease, so it has to know the routine of the other half as well: it stops a deleted one's browser.
    var reconciler = new BrowserReconcileService(config, leases, Stub<ISessionStore>.With(session, Routine("r2")), cluster, service,
        new PostgresBrowserSessionLock(config), pods, NullLogger<BrowserReconcileService>.Instance);
    await reconciler.ReconcileRunsAsync(CancellationToken.None);
    Check("the reconciler leaves the browser of a live run", await leases.GetBySessionAsync("r1") is not null);
    var unreachable = new BrowserReconcileService(config, leases, Stub<ISessionStore>.With(session, Routine("r2")), cluster, service,
        new PostgresBrowserSessionLock(config), new KubernetesAgentPodIdentityResolver(
            new Kubernetes(new KubernetesClientConfiguration { Host = "http://127.0.0.1:9" }), ns), NullLogger<BrowserReconcileService>.Instance);
    await unreachable.ReconcileRunsAsync(CancellationToken.None);
    Check("and stops nothing while the API server does not answer", await leases.GetBySessionAsync("r1") is not null);
    await k8s.BatchV1.PatchNamespacedCronJobAsync(new V1Patch("""{"spec":{"suspend":true}}""", V1Patch.PatchType.MergePatch), "session-r1", ns);
    await End(second);
    await reconciler.ReconcileRunsAsync(CancellationToken.None);
    Check("after the run it removes lease, pod and policies", await leases.GetBySessionAsync("r1") is null
        && (await Policies("r1")).Count == 0 && !(await k8s.CoreV1.ListNamespacedPodAsync(ns, labelSelector: "agenthub.dev/session=r1,agenthub.dev/component=browser")).Items.Any());
}

// A browser whose pod does not go away within the time it has to stop.
async Task Stuck()
{
    var session = Routine("r2");
    var service = Service(session);
    await CreateCronJob("r2");
    var first = await StartRun("r2", "10.9.1.1");
    await service.EnsureAsync(new(session, Run(first)), IPAddress.Parse("10.9.1.1"));
    var old = (await leases.GetBySessionAsync("r2"))!;
    await Finalizers("[\"example.com/proof\"]");
    await End(first);
    var second = await StartRun("r2", "10.9.1.2");
    var started = DateTime.UtcNow;
    var code = await Code(() => service.EnsureAsync(new(session, Run(second)), IPAddress.Parse("10.9.1.2")));
    var kept = await leases.GetBySessionAsync("r2");
    Check($"a browser that does not stop is reported after {(DateTime.UtcNow - started).TotalSeconds:0} s; its lease and policies stay",
        code == BrowserStartException.PreviousStopping && kept?.LeaseId == old.LeaseId && kept.Phase == BrowserPhase.Stopping && (await Policies("r2")).Count == 6);
    await Finalizers("null");
    await service.EnsureAsync(new(session, Run(second)), IPAddress.Parse("10.9.1.2"));
    Check("once it is gone the run gets its own", (await leases.GetBySessionAsync("r2"))!.LeaseId != old.LeaseId);

    Task Finalizers(string value) => k8s.CoreV1.PatchNamespacedPodAsync(
        new V1Patch($"{{\"metadata\":{{\"finalizers\":{value}}}}}", V1Patch.PatchType.MergePatch), "browser-r2", ns);
}

static ScheduledRun Run(V1Pod pod) => new(pod.Metadata.OwnerReferences.Single().Uid, pod.Metadata.Uid);

async Task Kubelet()
{
    // Browser pods are ready as soon as they exist.
    while (!stop.IsCancellationRequested)
    {
        foreach (var pod in (await k8s.CoreV1.ListNamespacedPodAsync(ns, labelSelector: "agenthub.dev/component=browser")).Items)
            if (pod.Metadata.DeletionTimestamp is null && pod.Status.Phase == "Pending") await Status(pod, "Running", "10.9.9.9");
        await Task.Delay(100);
    }
}

Task CreateCronJob(string id) => k8s.BatchV1.CreateNamespacedCronJobAsync(new V1CronJob
{
    Metadata = new() { Name = $"session-{id}" },
    Spec = new()
    {
        Schedule = "* * * * *", ConcurrencyPolicy = "Forbid", JobTemplate = new()
        {
            Spec = new()
            {
                BackoffLimit = 0, ActiveDeadlineSeconds = 6 * 3600, Template = new()
                {
                    Metadata = new() { Labels = new Dictionary<string, string> { ["agenthub.dev/session"] = id, ["agenthub.dev/component"] = "agent" } },
                    Spec = new()
                    {
                        RestartPolicy = "Never", Containers = [new() { Name = "agent", Image = "example.com/agent:proof",
                            Env = [new() { Name = "AGENTHUB_CALLBACK_TOKEN", Value = $"token-{id}" }, new() { Name = ScheduledTemplateBrowser.Variable, Value = "0" }] }]
                    }
                }
            }
        }
    }
}, ns);

// The controller starts a run that is overdue. It names a Job after its minute, so a second run in the same minute has
// to wait for the next one; asking again keeps the controller from backing off meanwhile.
async Task<V1Pod> StartRun(string id, string address)
{
    return await Running(id, address, () => k8s.BatchV1.PatchNamespacedCronJobStatusAsync(new V1Patch(
        $"{{\"status\":{{\"lastScheduleTime\":\"{DateTime.UtcNow.AddMinutes(-3):yyyy-MM-ddTHH:mm:ssZ}\"}}}}", V1Patch.PatchType.MergePatch), $"session-{id}", ns));
}

async Task<V1Pod> StartByHand(string id, string address)
{
    var cron = await k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{id}", ns);
    await k8s.BatchV1.CreateNamespacedJobAsync(new V1Job
    {
        Metadata = new()
        {
            Name = $"by-hand-{id}", Annotations = new Dictionary<string, string> { ["cronjob.kubernetes.io/instantiate"] = "manual" },
            OwnerReferences = [new() { ApiVersion = "batch/v1", Kind = "CronJob", Name = cron.Metadata.Name, Uid = cron.Metadata.Uid, Controller = true }]
        },
        Spec = cron.Spec.JobTemplate.Spec
    }, ns);
    return await Running(id, address);
}

async Task<V1Pod> Running(string id, string address, Func<Task>? ask = null)
{
    for (var until = DateTime.UtcNow.AddSeconds(90); DateTime.UtcNow < until; await Task.Delay(1000))
    {
        if ((await AgentPods(id)).FirstOrDefault(p => p.Status.Phase == "Pending") is { } pod) { await Status(pod, "Running", address); return pod; }
        if (ask is not null) await ask();
    }
    throw new TimeoutException($"No pod for {id}");
}

async Task End(V1Pod pod)
{
    await Status(pod, "Succeeded", null);
    var job = pod.Metadata.OwnerReferences.Single().Name;
    for (var until = DateTime.UtcNow.AddSeconds(20); DateTime.UtcNow < until; await Task.Delay(100))
        if ((await k8s.BatchV1.ReadNamespacedJobAsync(job, ns)).Status.Conditions?.Any(c => c.Type == "Complete" && c.Status == "True") == true) return;
    throw new TimeoutException($"Job {job} did not end");
}

async Task Status(V1Pod pod, string phase, string? address)
{
    // Only the address stays as it was: a finished pod keeps it.
    var ip = address is null ? "" : $",\"podIP\":\"{address}\",\"podIPs\":[{{\"ip\":\"{address}\"}}]";
    var ready = phase == "Running" ? "True" : "False";
    try
    {
        await k8s.CoreV1.PatchNamespacedPodStatusAsync(new V1Patch(
            $"{{\"status\":{{\"phase\":\"{phase}\"{ip},\"conditions\":[{{\"type\":\"Ready\",\"status\":\"{ready}\"}}]}}}}", V1Patch.PatchType.MergePatch), pod.Metadata.Name, ns);
    }
    catch (HttpOperationException e) when (e.Response.StatusCode == HttpStatusCode.NotFound) { }
}

async Task<IList<V1Pod>> AgentPods(string id) =>
    (await k8s.CoreV1.ListNamespacedPodAsync(ns, labelSelector: $"agenthub.dev/session={id},agenthub.dev/component=agent")).Items;
async Task<IList<V1NetworkPolicy>> Policies(string id) =>
    (await k8s.NetworkingV1.ListNamespacedNetworkPolicyAsync(ns, labelSelector: $"agenthub.dev/session={id}")).Items;
async Task<IEnumerable<string>> Selected(V1NetworkPolicy policy) => (await k8s.CoreV1.ListNamespacedPodAsync(ns,
    labelSelector: string.Join(',', policy.Spec.PodSelector.MatchLabels.Select(l => $"{l.Key}={l.Value}")))).Items.Select(p => p.Metadata.Uid);

KubernetesBrowserService Service(SessionRecord session) => new(config, leases, Stub<ISessionStore>.With(session),
    Stub<IArtifactStore>.With(session), cluster, Stub<IBrowserRuntimeClient>.With(session), new PostgresBrowserSessionLock(config),
    NullLogger<KubernetesBrowserService>.Instance, pods);

static SessionRecord Routine(string id) => new()
{
    Id = id, Owner = "owner", CallbackToken = $"token-{id}", AgentSessionId = "thread", Mode = SessionMode.Scheduled, ScheduledBrowser = true
};

static async Task<string?> Code(Func<Task> start)
{
    try { await start(); return null; } catch (BrowserStartException e) { return e.Code; }
}

async Task Sql(string text)
{
    await using var db = NpgsqlDataSource.Create(postgres);
    await using var command = db.CreateCommand(text);
    await command.ExecuteNonQueryAsync();
}

void Check(string what, bool holds) { lock (config) { ok &= holds; Console.WriteLine($"{(holds ? "ok  " : "FAIL")} {what}"); } }

// Keeps a copy of one delete and sends it again later, as a request that was long on its way.
sealed class HoldDelete : DelegatingHandler
{
    private string? path;
    private (Uri Uri, string Body, string? Type)? held;
    public HttpStatusCode Replayed;
    public void Arm(string suffix) => path = suffix;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        if (path is not null && request.Method == HttpMethod.Delete && request.RequestUri!.AbsolutePath.EndsWith(path, StringComparison.Ordinal))
        {
            path = null;
            held = (request.RequestUri, await request.Content!.ReadAsStringAsync(ct), request.Content.Headers.ContentType?.ToString());
        }
        return await base.SendAsync(request, ct);
    }
    public async Task<HttpStatusCode> ReplayAsync()
    {
        var (uri, body, type) = held!.Value;
        using var request = new HttpRequestMessage(HttpMethod.Delete, uri) { Content = new StringContent(body) };
        if (type is not null) request.Content.Headers.ContentType = System.Net.Http.Headers.MediaTypeHeaderValue.Parse(type);
        request.Headers.Authorization = authorization;
        return Replayed = (await base.SendAsync(request, CancellationToken.None)).StatusCode;
    }
    private readonly System.Net.Http.Headers.AuthenticationHeaderValue? authorization =
        KubernetesClientConfiguration.BuildConfigFromConfigFile(Environment.GetEnvironmentVariable("KUBECONFIG")).AccessToken is { } token ? new("Bearer", token) : null;
}

// The session by its ID or token; everything else answers with a default.
class Stub<T> : DispatchProxy where T : class
{
    private SessionRecord[] sessions = [];
    public static T With(params SessionRecord[] sessions)
    {
        var proxy = Create<T, Stub<T>>();
        ((Stub<T>)(object)proxy).sessions = sessions;
        return proxy;
    }
    protected override object? Invoke(MethodInfo? method, object?[]? args)
    {
        if (method!.Name is "GetByIdAsync" or "GetByCallbackTokenAsync")
            return Task.FromResult(sessions.FirstOrDefault(x => args![0] as string == x.Id || args[0] as string == x.CallbackToken));
        var type = method.ReturnType;
        if (type == typeof(Task)) return Task.CompletedTask;
        if (type == typeof(string)) return "http://storage.example.com/x";
        if (!type.IsGenericType) return type.IsValueType && type != typeof(void) ? Activator.CreateInstance(type) : null;
        var inner = type.GetGenericArguments()[0];
        return typeof(Task).GetMethod(nameof(Task.FromResult))!.MakeGenericMethod(inner).Invoke(null, [inner.IsValueType ? Activator.CreateInstance(inner) : null]);
    }
}
