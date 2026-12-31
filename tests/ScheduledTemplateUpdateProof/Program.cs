// #974: a routine made by the released version, updated by this one, on a real API server. See README.md.
// Built twice from this file: "create" with the backend of the old version, "update" with the current one.
using System.Reflection;
using System.Text.Json;
using AgentHub.Api.Agents;
using AgentHub.Api.Browser;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using k8s;
using k8s.Autorest;
using k8s.Models;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

const string ns = "template-update", Run = "AGENTHUB_RUN_UID", Pod = "AGENTHUB_POD_UID";
var (mode, file) = (args[0], args[1]);
var k8s = new Kubernetes(KubernetesClientConfiguration.BuildConfigFromConfigFile(Environment.GetEnvironmentVariable("KUBECONFIG")));
if (mode == "create")
{
    try { await k8s.CoreV1.DeleteNamespaceAsync(ns); } catch (HttpOperationException) { }
    while ((await k8s.CoreV1.ListNamespaceAsync()).Items.Any(n => n.Metadata.Name == ns)) await Task.Delay(300);
    await k8s.CoreV1.CreateNamespaceAsync(new V1Namespace { Metadata = new() { Name = ns } });
    try { await k8s.CoreV1.CreateNamespacedServiceAccountAsync(new V1ServiceAccount { Metadata = new() { Name = "agenthub-agent" } }, ns); } catch (HttpOperationException) { }
    var records = new Dictionary<string, SessionRecord>();
    var service = Service(records, "example.com/claude:1.40.0");
    await service.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-ant-dummy" });
    foreach (var image in new[] { null, "example.com/own:1" })
        await service.CreateSessionAsync("owner", new CreateSessionRequest
        {
            Title = "Nightly", Mode = SessionMode.Scheduled, Schedule = "* * * * *", Prompt = "Summarise the night",
            Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Image = image
        });
    if (records.Values.FirstOrDefault(r => r.Status == SessionStatus.Failed) is { } failed) throw new InvalidOperationException(failed.FailureReason);
    await File.WriteAllTextAsync(file, JsonSerializer.Serialize(records));
    Console.WriteLine($"created {records.Count} routines with backend {typeof(KubernetesSessionService).Assembly.Location}");
    return 0;
}

var ok = true;
var stored = JsonSerializer.Deserialize<Dictionary<string, SessionRecord>>(await File.ReadAllTextAsync(file))!;
var ours = stored.Values.Single(r => string.IsNullOrEmpty(r.Image)).Id;
var custom = stored.Values.Single(r => !string.IsNullOrEmpty(r.Image)).Id;
var hub = Service(stored, "example.com/claude:1.40.1");
try
{
    var old = await Cron(ours);
    Check("the routine of the old version has the old image and does not name its run and pod",
        Agent(old).Image == "example.com/claude:1.40.0" && Agent(old).Env.All(e => e.Name is not (Run or Pod)));
    var before = await StartRun(ours);

    await hub.UpdateRuntimeImageAsync("owner", ours);
    var updated = await Cron(ours);
    Check("the update sets the image and adds the variables at the end", Agent(updated).Image == "example.com/claude:1.40.1"
        && Agent(updated).Env.Select(e => e.Name).SequenceEqual([.. Agent(old).Env.Select(e => e.Name), Run, Pod]));
    Check("nothing else in the template changed", Same(old, updated));
    Check("the run in progress goes on with its own copy", (await Pods(ours)).Single() is { } going && going.Metadata.Uid == before.Metadata.Uid
        && going.Spec.Containers.Single(c => c.Name == "agent").Image == "example.com/claude:1.40.0");

    await hub.UpdateRuntimeImageAsync("owner", ours);
    Check("a second update writes nothing", (await Cron(ours)).Metadata.ResourceVersion == updated.Metadata.ResourceVersion);

    // An image that is already the wanted one, as after a version that updated the image only.
    var index = Agent(updated).Env.Count - 2;
    await k8s.BatchV1.PatchNamespacedCronJobAsync(new V1Patch(
        $$"""[{"op":"remove","path":"/spec/jobTemplate/spec/template/spec/containers/0/env/{{index}}"}]""", V1Patch.PatchType.JsonPatch), $"session-{ours}", ns);
    await hub.UpdateRuntimeImageAsync("owner", ours);
    Check("with the wanted image already there, the missing variable is still added, once",
        Agent(await Cron(ours)).Env.Count(e => e.Name == Run) == 1);

    var untouched = await Cron(custom);
    var refused = false;
    try { await hub.UpdateRuntimeImageAsync("owner", custom); } catch (InvalidOperationException) { refused = true; }
    Check("a routine with an image of its own stays as it is", refused && (await Cron(custom)).Metadata.Generation == untouched.Metadata.Generation
        && Agent(await Cron(custom)).Env.All(e => e.Name is not (Run or Pod)));
    // As JSON, because the old version has no such field and this file is built with both.
    await hub.UpdateSessionAsync("owner", custom, JsonSerializer.Deserialize<UpdateSessionRequest>("""{"ScheduledBrowser":true}""")!);
    var allowed = Agent(await Cron(custom));
    Check("until its owner switches the browser on, which adds them and keeps the image", allowed.Image == "example.com/own:1"
        && allowed.Env.Single(e => e.Name == "AGENTHUB_BROWSER_ENABLED").Value == "1" && allowed.Env.Count(e => e.Name is Run or Pod) == 2);

    // One step for the owner of an old routine: the switch brings the runtime that knows about it.
    var newer = Service(stored, "example.com/claude:1.41.0");
    await newer.UpdateSessionAsync("owner", ours, JsonSerializer.Deserialize<UpdateSessionRequest>("""{"ScheduledBrowser":true}""")!);
    Check("switching the browser on also sets the new image, and the run in progress goes on", Agent(await Cron(ours)).Image == "example.com/claude:1.41.0"
        && (await Pods(ours)).Single().Metadata.Uid == before.Metadata.Uid);

    await End(before);
    var next = await StartRun(ours);
    var field = next.Spec.Containers.Single(c => c.Name == "agent").Env.Single(e => e.Name == Run).ValueFrom.FieldRef.FieldPath;
    Check("the next run's pod names the label that holds its Job's UID", field == "metadata.labels['batch.kubernetes.io/controller-uid']"
        && next.Metadata.Labels["batch.kubernetes.io/controller-uid"] == next.Metadata.OwnerReferences.Single().Uid);
}
finally { await k8s.CoreV1.DeleteNamespaceAsync(ns); }
Console.WriteLine(ok ? "VERDICT PASS" : "VERDICT FAIL");
return ok ? 0 : 1;

Task<V1CronJob> Cron(string id) => k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{id}", ns);
static V1Container Agent(V1CronJob cron) => cron.Spec.JobTemplate.Spec.Template.Spec.Containers.Single(c => c.Name == "agent");
async Task<IList<V1Pod>> Pods(string id) =>
    (await k8s.CoreV1.ListNamespacedPodAsync(ns, labelSelector: $"agenthub.dev/session={id},agenthub.dev/component=agent")).Items;

static bool Same(V1CronJob a, V1CronJob b)
{
    static string Rest(V1CronJob cron)
    {
        var copy = KubernetesJson.Deserialize<V1CronJob>(KubernetesJson.Serialize(cron));
        Agent(copy).Env = [.. Agent(copy).Env.Where(e => e.Name is not (Run or Pod))];
        return KubernetesJson.Serialize(copy.Spec).Replace("claude:1.40.1", "claude:1.40.0");
    }
    return Rest(a) == Rest(b);
}

// There is no kubelet: this gives the pod its phase.
// The controller starts a run that is overdue. It names a Job after its minute, so a second run in the same minute has
// to wait for the next one; asking again keeps the controller from backing off meanwhile.
async Task<V1Pod> StartRun(string id)
{
    for (var until = DateTime.UtcNow.AddSeconds(90); DateTime.UtcNow < until; await Task.Delay(1000))
    {
        if ((await Pods(id)).FirstOrDefault(p => p.Status.Phase == "Pending") is { } pod) { await Phase(pod, "Running"); return pod; }
        await k8s.BatchV1.PatchNamespacedCronJobStatusAsync(new V1Patch(
            $"{{\"status\":{{\"lastScheduleTime\":\"{DateTime.UtcNow.AddMinutes(-3):yyyy-MM-ddTHH:mm:ssZ}\"}}}}", V1Patch.PatchType.MergePatch), $"session-{id}", ns);
    }
    throw new TimeoutException("No run started");
}
async Task End(V1Pod pod) => await Phase(pod, "Succeeded");
Task Phase(V1Pod pod, string phase) => k8s.CoreV1.PatchNamespacedPodStatusAsync(
    new V1Patch($"{{\"status\":{{\"phase\":\"{phase}\"}}}}", V1Patch.PatchType.MergePatch), pod.Metadata.Name, ns);

void Check(string what, bool holds) { ok &= holds; Console.WriteLine($"{(holds ? "ok  " : "FAIL")} {what}"); }

KubernetesSessionService Service(Dictionary<string, SessionRecord> records, string image)
{
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
        ["AgentHub:Namespace"] = ns, ["AgentHub:AgentImage"] = image, ["AgentHub:ClaudeAgentImage"] = image, ["AgentHub:SkillLibraryMcp"] = "false"
    }).Build();
    // Only what creating and updating a routine reads. Everything else answers with a default.
    object? Answer(MethodInfo method, object?[] a) => method.Name switch
    {
        "UpsertAsync" or "UpsertSelectingAsync" => Keep((SessionRecord)a[0]!),
        "GetAsync" when method.DeclaringType == typeof(ISessionStore) => Task.FromResult(records.GetValueOrDefault((string)a[1]!)),
        "GetByIdAsync" when method.DeclaringType == typeof(ISessionStore) => Task.FromResult(records.GetValueOrDefault((string)a[0]!)),
        "GetSummaryAsync" => Task.FromResult(BrowserSummary.Stopped),
        "TryAcquireAsync" => Task.FromResult<IAsyncDisposable?>(new Held()),
        "UpdateFieldsAsync" or "FailStartAsync" => Task.FromResult(true),
        _ => null
    };
    Task Keep(SessionRecord record) { records[record.Id] = record; return Task.CompletedTask; }
    var constructor = typeof(KubernetesSessionService).GetConstructors().Single();
    return (KubernetesSessionService)constructor.Invoke(constructor.GetParameters().Select(p =>
        p.ParameterType == typeof(IConfiguration) ? config
        : p.ParameterType == typeof(Kubernetes) ? k8s
        : p.ParameterType == typeof(IAllowedAgentsProvider) ? new AllowAllAgentsProvider()
        : p.Name == "log" ? NullLogger<KubernetesSessionService>.Instance
        : p.Name == "usageLimits" ? new AgentHub.Api.Usage.UsageLimitService(Stub.Of<IUsageStore>(Answer), Stub.Of<AgentHub.Api.Usage.IPersonalUsageLimitSource>(Answer), [])
        : p.HasDefaultValue && p.Name != "runtimeUpdateLock" ? null
        : Stub.Of(p.ParameterType, Answer)).ToArray());
}

sealed class Held : IAsyncDisposable { public ValueTask DisposeAsync() => ValueTask.CompletedTask; }

public class Stub : DispatchProxy
{
    private Func<MethodInfo, object?[], object?> answer = null!;
    public static T Of<T>(Func<MethodInfo, object?[], object?> answer) => (T)Of(typeof(T), answer);
    public static object Of(Type type, Func<MethodInfo, object?[], object?> answer)
    {
        var proxy = DispatchProxy.Create(type, typeof(Stub));
        ((Stub)proxy).answer = answer;
        return proxy;
    }
    protected override object? Invoke(MethodInfo? method, object?[]? args) => answer(method!, args ?? []) ?? Default(method!.ReturnType);
    private static object? Default(Type type)
    {
        if (type == typeof(void)) return null;
        if (type == typeof(Task)) return Task.CompletedTask;
        if (type.IsGenericType && type.GetGenericTypeDefinition() == typeof(Task<>))
        {
            var inner = type.GetGenericArguments()[0];
            return typeof(Task).GetMethod(nameof(Task.FromResult))!.MakeGenericMethod(inner).Invoke(null, [Default(inner)]);
        }
        if (type.IsValueType) return Activator.CreateInstance(type);
        if (type == typeof(string)) return "";
        if (type.IsGenericType && type.GetGenericArguments() is [var item] && type.IsAssignableFrom(item.MakeArrayType())) return Array.CreateInstance(item, 0);
        return null;
    }
}
