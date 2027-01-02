using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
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

namespace AgentHub.Api.Tests;

public enum ScheduleFault { ListRuns, StoreRecord, WriteSecretCopies, ReplaceTemplate }

/// <summary>A stateful stand-in for the cluster API around one scheduled session "sid": its CronJob
/// (merge and JSON patches, with resourceVersion), runs, pods and secrets, with a fault switch per
/// step. Used by the scheduled move (#295) and template refresh (#301) tests.</summary>
internal sealed class ScheduleClusterRig : IAsyncDisposable
{
    private WebApplication _app = null!;
    private Kubernetes _cluster = null!;
    public KubernetesSessionService Service = null!;
    public Kubernetes Cluster => _cluster;
    public SessionRecord Record = null!;
    public ScheduleFault? Fault;
    public bool ActiveRun;
    public V1Pod? BrowserPod;
    // The session is hidden while Start stores the secrets, so their syncs leave the template and
    // copies as the test set them up.
    private bool _ready;
    /// <summary>Refuses deleting the session's secret copies, on top of any <see cref="Fault"/>.</summary>
    public bool RefuseCopyDeletes;
    /// <summary>Refuses writes to secrets with an answer that repeats what was submitted, as an API
    /// server or an admission webhook may.</summary>
    public bool EchoRefusedWrites;
    /// <summary>Every write to a copy answers 409, as if somebody else kept writing it.</summary>
    public bool CopyConflicts;
    /// <summary>Awaited once, before the next write to this secret is applied: a request on its way
    /// while others go on.</summary>
    public (string Secret, TaskCompletionSource Arrived, TaskCompletionSource Release)? HoldNext;
    /// <summary>Awaited once, before the next pod is admitted: a create on its way.</summary>
    public (TaskCompletionSource Arrived, TaskCompletionSource Release)? HoldCreate;
    /// <summary>What creating a pod or CronJob is answered with instead of admitting it.</summary>
    public int? CreateStatus;
    /// <summary>The connection breaks off after the pod or CronJob was admitted.</summary>
    public bool LoseCreateAnswer;
    /// <summary>The pod admitted without an answer.</summary>
    public V1Pod? Unanswered;
    /// <summary>Reading a pod or CronJob is answered with this instead.</summary>
    public int? ReadStatus;
    /// <summary>Runs once before the next secret is deleted: a write that got in first.</summary>
    public Action? BeforeSecretDelete;
    /// <summary>The session's row was deleted.</summary>
    public bool RecordDeleted;
    /// <summary>The session's own pod is running.</summary>
    public bool LivePod;
    public HashSet<string> BrowserUses { get; } = [];
    /// <summary>Whether an answer's claim still stands; Postgres asks the request's row.</summary>
    public Func<SecretAnswerClaim, bool>? ClaimHeld;
    /// <summary>Set: a pod that is created runs at once, at this address.</summary>
    public string? StartedPodIp;
    public void SetScheduleOwner(string owner) => _cron["metadata"]!["labels"]!["agenthub.dev/owner"] = KubernetesSessionService.OwnerKey(owner);
    public bool HasSchedule => !_cronDeleted;
    /// <summary>How many template patches answer 409 while <see cref="ScheduleFault.ReplaceTemplate"/> is set; null = all.</summary>
    public int? FaultsLeft;
    public readonly List<string> Deleted = [];
    /// <summary>Every attempt to write a session's copy, refused ones too: what a consumer could have read.</summary>
    public readonly List<(string Copy, Dictionary<string, string> Data, bool Refused)> CopyWrites = [];
    /// <summary>How many copy writes fail; null = as <see cref="Fault"/> says.</summary>
    public int? CopyFaultsLeft;
    private JsonObject _cron = null!;
    private bool _cronDeleted;
    /// <summary>Pods and CronJobs the service asked for.</summary>
    public readonly System.Collections.Concurrent.ConcurrentQueue<string> Started = new();
    /// <summary>CronJobs that were created, by name. "session-sid" has one from the beginning, which is not among them.</summary>
    public readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> CreatedSchedules = new();
    /// <summary>The selector of every request for a list of CronJobs.</summary>
    public readonly System.Collections.Concurrent.ConcurrentQueue<string> ScheduleLists = new();
    /// <summary>Runs before such a list is answered; true for one from the cache.</summary>
    public Action<bool>? BeforeScheduleList;
    /// <summary>The answer to a list that is not from the cache.</summary>
    public int? DirectListStatus;
    /// <summary>The service's writes of API sources, in order. All after the limit fail, as if the hub had ended.</summary>
    public readonly System.Collections.Concurrent.ConcurrentQueue<string> SourceWrites = new();
    public int SourceWriteLimit = int.MaxValue;
    /// <summary>Lists of CronJobs are never answered.</summary>
    public bool SilentLists;
    /// <summary>The cache has not seen any CronJob yet.</summary>
    public bool StaleListIsEmpty;
    private int _version = 1;
    // Apart from the CronJob's, and well above the version SeedCopies gives.
    private int _secretVersion = 1000;
    private readonly Dictionary<string, V1Secret> _secrets = new();
    private readonly Dictionary<string, ProjectInfo> _projects = new();

    public bool Suspended => _cron["spec"]?["suspend"]?.GetValue<bool>() == true;
    public IReadOnlyList<string> MoveAnnotations => (_cron["metadata"]!["annotations"] as JsonObject)?
        .Select(a => a.Key).Where(k => k.StartsWith("agenthub.dev/project-move")).ToList() ?? [];
    public string? UploadSnapshot => _cron["spec"]!["jobTemplate"]!["spec"]!["template"]!["metadata"]?["annotations"]?["upload-grants"]?.GetValue<string>();
    public IReadOnlyList<string> TemplateEnvNames => _cron["spec"]!["jobTemplate"]!["spec"]!["template"]!["spec"]!["containers"]!
        .AsArray().Single(c => c!["name"]!.GetValue<string>() == "agent")!["env"]!.AsArray().Select(e => e!["name"]!.GetValue<string>()).ToList();
    /// <summary>The template's reference for <paramref name="name"/> into the variable copy: what a run's pod resolves.</summary>
    public (string Secret, string Key, bool Optional) TemplateReference(string name)
    {
        var reference = _cron["spec"]!["jobTemplate"]!["spec"]!["template"]!["spec"]!["containers"]!.AsArray()
            .Single(c => c!["name"]!.GetValue<string>() == "agent")!["env"]!.AsArray()
            .Single(e => e!["name"]!.GetValue<string>() == name)!["valueFrom"]!["secretKeyRef"]!;
        return (reference["name"]!.GetValue<string>(), reference["key"]!.GetValue<string>(), reference["optional"]?.GetValue<bool>() == true);
    }
    public string? TemplateEnvValue(string name) => _cron["spec"]!["jobTemplate"]!["spec"]!["template"]!["spec"]!["containers"]!
        .AsArray().Single(c => c!["name"]!.GetValue<string>() == "agent")!["env"]!.AsArray()
        .Single(e => e!["name"]!.GetValue<string>() == name)!["value"]?.GetValue<string>();
    public System.Collections.Concurrent.ConcurrentQueue<string> SecretReads { get; } = new();
    public string? UnreadableSecret;
    public bool HasSecret(string name) => _secrets.ContainsKey(name);
    public Dictionary<string, string> EnvCopy => Copy("env");
    public Dictionary<string, string> Copy(string delivery) => _secrets[CopyName(delivery)].Data?
        .ToDictionary(d => d.Key, d => Encoding.UTF8.GetString(d.Value)) ?? [];
    public static string CopyName(string delivery) => delivery == "env"
        ? SessionSecretDeliveryFactory.EnvSecretName("sid") : SessionSecretDeliveryFactory.FilesSecretName("sid");
    public string? SecretVersion(string name) => _secrets.GetValueOrDefault(name)?.Metadata.ResourceVersion;
    public void DropSecret(string name) { lock (_secrets) _secrets.Remove(name); }

    /// <summary>The library the service resolves MCP servers from.</summary>
    public readonly InMemoryMcpServerStore McpServers = new();
    public readonly FakeLibraryShareReader McpShares = new();
    public readonly InMemoryEphemeralApiMcpStore EphemeralMcps = new();
    public string? McpConfig => _secrets.TryGetValue("mcp-sid", out var secret) ? Encoding.UTF8.GetString((secret.Data ?? new Dictionary<string, byte[]>()).Values.Single()) : null;
    internal readonly McpGatewayTokenService McpTokens = new(new Microsoft.AspNetCore.DataProtection.EphemeralDataProtectionProvider());
    public void ReplaceInMcpConfig(string old, string replacement) { var data = _secrets["mcp-sid"].Data; var key = data.Keys.Single();
        data[key] = Encoding.UTF8.GetBytes(Encoding.UTF8.GetString(data[key]).Replace(old, replacement)); }
    public Func<Task>? BeforePodDelete;
    /// <summary>Writes of the MCP configuration are refused.</summary>
    public bool RefuseMcpWrites;

    public static async Task<ScheduleClusterRig> Start(bool suspended = false, bool mcpVolume = false)
    {
        var rig = new ScheduleClusterRig();
        var spec = SessionSecretPodSpecTests.Build(withSecrets: true, envNames: ["OLD_NAME"]);
        if (mcpVolume) (spec.Volumes ??= []).Add(new V1Volume { Name = "mcp", Secret = new() { SecretName = "mcp-sid" } });
        var cron = new V1CronJob { ApiVersion = "batch/v1", Kind = "CronJob",
            Metadata = new() { Name = "session-sid", NamespaceProperty = "proof",
                Labels = new Dictionary<string, string> { ["agenthub.dev/session"] = "sid", ["agenthub.dev/component"] = "cronjob" }, Annotations = new Dictionary<string, string> { ["agenthub.dev/title"] = "s" } },
            Spec = new() { Schedule = "0 3 * * *", Suspend = suspended, JobTemplate = new() { Spec = new() { Template = new() { Spec = spec } } } } };
        rig._cron = JsonNode.Parse(KubernetesJson.Serialize(cron))!.AsObject();
        rig.Stamp();
        rig.Record = new() { Id = "sid", Owner = "owner", CallbackToken = "t", Mode = SessionMode.Scheduled,
            Status = "Scheduled", Schedule = "0 3 * * *", ProjectId = "source", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey };

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0"); builder.Logging.ClearProviders();
        rig._app = builder.Build();
        rig.MapCluster(rig._app);
        await rig._app.StartAsync();
        rig._cluster = new Kubernetes(new KubernetesClientConfiguration { Host = rig._app.Urls.Single() });
        rig.Service = rig.CreateService();
        var old = await rig.Service.UpsertSessionSecretAsync("owner", new("OLD_NAME", "env", "old-value", null));
        var neu = await rig.Service.UpsertSessionSecretAsync("owner", new("NEW_NAME", "env", "new-value", null));
        rig._projects["source"] = new("source", "Source", null, 0, [old.Id]);
        rig._projects["target"] = new("target", "Target", null, 1, [neu.Id]);
        rig._ready = true;
        return rig;
    }

    private void Stamp() => _cron["metadata"]!["resourceVersion"] = (_version++).ToString();

    private IResult Fail(ScheduleFault step) => Results.Json(new V1Status { Code = 500, Message = step + " failed" }, statusCode: 500);

    private void MapCluster(WebApplication app)
    {
        const string cronPath = "/apis/batch/v1/namespaces/{ns}/cronjobs/{name}";
        app.MapGet(cronPath, (string name) => ReadStatus is { } status ? Results.Json(new V1Status { Code = status }, statusCode: status)
            : name != "session-sid" || _cronDeleted ? CreatedSchedules.TryGetValue(name, out var made) ? Results.Text(made, "application/json") : Results.NotFound()
            : Results.Text(_cron.ToJsonString(), "application/json"));
        app.MapGet("/apis/batch/v1/namespaces/{ns}/cronjobs", async (string? labelSelector, string? resourceVersion, CancellationToken gone) =>
        {
            ScheduleLists.Enqueue(labelSelector ?? "");
            if (SilentLists) await Task.Delay(Timeout.Infinite, gone).ContinueWith(_ => { }, TaskScheduler.Default);
            if (BeforeScheduleList is { } before) before(resourceVersion == "0");
            if (resourceVersion != "0" && DirectListStatus is { } status) return Results.Json(new V1Status { Code = status }, statusCode: status);
            List<JsonNode> items = _cronDeleted || StaleListIsEmpty && resourceVersion == "0" ? [] : [_cron.DeepClone()];
            if (!(StaleListIsEmpty && resourceVersion == "0")) items.AddRange(CreatedSchedules.Values.Select(made => JsonNode.Parse(made)!));
            // The rig's own one has no owner label unless a test gives it one, and was always listed.
            var found = items.Where(item => item == items[0] && !_cronDeleted && labelSelector?.Contains(" in (") != true
                || Matches(item["metadata"]!["labels"]!.AsObject().ToDictionary(l => l.Key, l => l.Value!.GetValue<string>()), labelSelector));
            return Results.Text(new JsonObject { ["apiVersion"] = "batch/v1", ["kind"] = "CronJobList", ["items"] = new JsonArray(found.ToArray()) }.ToJsonString(), "application/json");
        });
        app.MapMethods(cronPath, ["PATCH"], async (HttpRequest request) =>
        {
            using var reader = new StreamReader(request.Body);
            var body = JsonNode.Parse(await reader.ReadToEndAsync())!;
            if (request.ContentType!.Contains("json-patch"))
            {
                if (Fault == ScheduleFault.ReplaceTemplate && (FaultsLeft is null || FaultsLeft-- > 0)) return Results.Json(new V1Status { Code = 409, Reason = "Conflict" }, statusCode: 409);
                foreach (var op in body.AsArray()) Apply(op!.AsObject());
            }
            else Merge(_cron, body.AsObject());
            Stamp();
            return Results.Text(_cron.ToJsonString(), "application/json");
        });
        app.MapGet("/apis/batch/v1/namespaces/{ns}/jobs", () => Fault == ScheduleFault.ListRuns ? Fail(ScheduleFault.ListRuns)
            : Results.Json(new V1JobList { ApiVersion = "batch/v1", Kind = "JobList", Items = ActiveRun ? [new V1Job { Metadata = new() { Name = "run-1",
                OwnerReferences = [new V1OwnerReference { Kind = "CronJob", Name = "session-sid", ApiVersion = "batch/v1", Uid = "u" }] } }] : [] }));
        app.MapDelete("/apis/batch/v1/namespaces/{ns}/jobs/{name}", (string name) => { Deleted.Add("job/" + name); return Results.Json(new V1Status { Code = 200 }); });
        app.MapGet("/api/v1/namespaces/{ns}/pods", (string? labelSelector) => Results.Json(new V1PodList { ApiVersion = "v1", Kind = "PodList",
            Items = labelSelector == "agenthub.dev/component=browser" ? (BrowserPod is null ? [] : [BrowserPod]) : ActiveRun
            ? [new V1Pod { Metadata = new() { Name = "run-1-pod" }, Status = new() { Phase = "Pending" } }] : LivePod ? [SessionPod()] : [] }));
        app.MapDelete("/api/v1/namespaces/{ns}/pods/{name}", async (string name) =>
        {
            if (BeforePodDelete is { } before) await before();
            Deleted.Add("pod/" + name); ActiveRun = false;
            if (name == "session-sid") LivePod = false;
            return Results.Json(new V1Pod { ApiVersion = "v1", Kind = "Pod" });
        });
        app.MapPost("/api/v1/namespaces/{ns}/pods", async (HttpRequest request) =>
        {
            using var reader = new StreamReader(request.Body);
            var body = await reader.ReadToEndAsync();
            if (HoldCreate is { } hold) { HoldCreate = null; hold.Arrived.SetResult(); await hold.Release.Task; }
            if (CreateStatus is { } status) return Results.Json(new V1Status { Code = status }, statusCode: status);
            Started.Enqueue("pod");
            if (LoseCreateAnswer) { Unanswered = KubernetesJson.Deserialize<V1Pod>(body); request.HttpContext.Abort(); }
            if (StartedPodIp is not null) LivePod = true;
            return Results.Text(body, "application/json", statusCode: EchoRefusedWrites ? 422 : 201);
        });
        app.MapGet("/api/v1/namespaces/{ns}/pods/{name}", (string name) => ReadStatus is { } status ? Results.Json(new V1Status { Code = status }, statusCode: status)
            : Unanswered?.Metadata.Name == name ? Results.Json(Unanswered) : LivePod && name == "session-sid" ? Results.Json(SessionPod()) : Results.NotFound());
        app.MapPost("/apis/batch/v1/namespaces/{ns}/cronjobs", async (HttpRequest request) =>
        {
            using var reader = new StreamReader(request.Body);
            var body = await reader.ReadToEndAsync();
            if (HoldCreate is { } hold) { HoldCreate = null; hold.Arrived.SetResult(); await hold.Release.Task; }
            if (CreateStatus is { } status) return Results.Json(new V1Status { Code = status }, statusCode: status);
            var name = KubernetesJson.Deserialize<V1CronJob>(body).Metadata.Name;
            if (!CreatedSchedules.TryAdd(name, body)) return Results.Json(new V1Status { Code = 409, Reason = "AlreadyExists" }, statusCode: 409);
            Started.Enqueue("cronjob");
            if (LoseCreateAnswer) request.HttpContext.Abort();
            return Results.Text(body, "application/json", statusCode: 201);
        });
        app.MapDelete(cronPath, (string name) =>
        {
            if (name == "session-sid") _cronDeleted = true;
            else if (!CreatedSchedules.TryRemove(name, out _)) return Results.NotFound();
            return Results.Json(new V1Status { Code = 200 });
        });
        app.MapGet("/api/v1/namespaces/{ns}/secrets/{name}", (string name) => {
            SecretReads.Enqueue(name);
            if (name == UnreadableSecret) return Fail(ScheduleFault.WriteSecretCopies);
            return _secrets.TryGetValue(name, out var s) ? Results.Json(s) : Results.NotFound();
        });
        app.MapGet("/api/v1/namespaces/{ns}/secrets", (string? labelSelector) => Results.Json(new V1SecretList { ApiVersion = "v1", Kind = "SecretList",
            Items = SecretList().Where(secret => Matches(secret.Metadata.Labels, labelSelector)).ToList() }));
        app.MapPost("/api/v1/namespaces/{ns}/secrets", async (V1Secret secret) => { await HoldAsync(secret); return Write(secret, create: true); });
        app.MapPut("/api/v1/namespaces/{ns}/secrets/{name}", async (V1Secret secret) => { await HoldAsync(secret); return Write(secret, create: false); });
        app.MapDelete("/api/v1/namespaces/{ns}/secrets/{name}", async (string name, HttpRequest request) =>
        {
            using var reader = new StreamReader(request.Body);
            var body = await reader.ReadToEndAsync();
            if (BeforeSecretDelete is { } change) { BeforeSecretDelete = null; change(); }
            var expected = body.Length == 0 ? null : KubernetesJson.Deserialize<V1DeleteOptions>(body).Preconditions?.ResourceVersion;
            if (expected is not null && SecretVersion(name) is { } version && version != expected)
                return Results.Json(new V1Status { Code = 409, Reason = "Conflict" }, statusCode: 409);
            if (RefuseCopyDeletes && name.StartsWith("session")) return Results.Json(new V1Status { Code = 403, Reason = "Forbidden" }, statusCode: 403);
            lock (_secrets) return _secrets.Remove(name) ? Results.Json(new V1Status { Code = 200 }) : Results.Json(new V1Status { Code = 404 }, statusCode: 404);
        });
    }

    private static bool Matches(IDictionary<string, string>? labels, string? selector) =>
        string.IsNullOrEmpty(selector) || System.Text.RegularExpressions.Regex.Split(selector, @",(?![^(]*\))").All(term => term.Split(" in (") is [var key, var ids]
            ? labels?.TryGetValue(key, out var one) == true && ids.TrimEnd(')').Split(",").Contains(one)
            : labels?.TryGetValue(term.Split("=")[0], out var value) == true && value == term.Split("=")[1]);

    private List<V1Secret> SecretList() { lock (_secrets) return _secrets.Values.ToList(); }

    public V1Pod? AgentPod;
    private V1Pod SessionPod() => AgentPod ?? new V1Pod() { ApiVersion = "v1", Kind = "Pod", Metadata = new() { Name = "session-sid",
        Uid = "pod-uid", Labels = new Dictionary<string, string> { ["agenthub.dev/session"] = "sid", ["agenthub.dev/owner"] = KubernetesSessionService.OwnerKey("owner") } },
        Status = new() { Phase = "Running", PodIP = StartedPodIp } };

    private async Task HoldAsync(V1Secret secret)
    {
        if (HoldNext is not { } hold || hold.Secret != secret.Metadata.Name) return;
        HoldNext = null;
        hold.Arrived.SetResult();
        await hold.Release.Task;
    }

    private IResult Write(V1Secret secret, bool create)
    {
        if (EchoRefusedWrites) return Results.Json(new V1Status { Code = 422, Message = "refused: " + string.Join(", ",
            (secret.Data ?? new Dictionary<string, byte[]>()).Values.SelectMany(v => new[] { Encoding.UTF8.GetString(v), Convert.ToBase64String(v) })) }, statusCode: 422);
        if (RefuseMcpWrites && secret.Metadata.Name.StartsWith("mcp-")) return Results.Json(new V1Status { Code = 403, Reason = "Forbidden" }, statusCode: 403);
        if (CopyConflicts && secret.Metadata.Name.StartsWith("session")) return Results.Json(new V1Status { Code = 409, Reason = "Conflict" }, statusCode: 409);
        lock (_secrets)
        {
            if (secret.Metadata.Name.StartsWith("session"))
            {
                var refused = Fault == ScheduleFault.WriteSecretCopies || CopyFaultsLeft-- > 0;
                CopyWrites.Add((secret.Metadata.Name, (secret.Data ?? new Dictionary<string, byte[]>()).ToDictionary(d => d.Key, d => Encoding.UTF8.GetString(d.Value)), refused));
                if (refused) return Fail(ScheduleFault.WriteSecretCopies);
            }
            // As the API server does: a replace needs an existing object, one that names a
            // resourceVersion applies to that version only, and one that changes nothing keeps it.
            var current = _secrets.GetValueOrDefault(secret.Metadata.Name);
            if (create && current is not null) return Results.Json(new V1Status { Code = 409, Reason = "AlreadyExists" }, statusCode: 409);
            if (!create && current is null) return Results.Json(new V1Status { Code = 404, Reason = "NotFound" }, statusCode: 404);
            if (!create && secret.Metadata.ResourceVersion is { Length: > 0 } expected && expected != current!.Metadata.ResourceVersion)
                return Results.Json(new V1Status { Code = 409, Reason = "Conflict" }, statusCode: 409);
            secret.ApiVersion = "v1"; secret.Kind = "Secret";
            secret.Metadata.ResourceVersion = current is not null && Same(current, secret)
                ? current.Metadata.ResourceVersion : Interlocked.Increment(ref _secretVersion).ToString();
            _secrets[secret.Metadata.Name] = secret;
            return Results.Json(secret);
        }
    }

    private static bool Same(V1Secret a, V1Secret b) =>
        (a.Data?.Count ?? 0) == (b.Data?.Count ?? 0)
        && (a.Data is null || a.Data.All(d => b.Data!.TryGetValue(d.Key, out var value) && value.SequenceEqual(d.Value)))
        && (a.Metadata.Labels ?? new Dictionary<string, string>()).OrderBy(l => l.Key).SequenceEqual((b.Metadata.Labels ?? new Dictionary<string, string>()).OrderBy(l => l.Key));

    private void Apply(JsonObject op)
    {
        var path = op["path"]!.GetValue<string>().Split('/').Skip(1).Select(p => p.Replace("~1", "/").Replace("~0", "~")).ToArray();
        JsonNode parent = _cron;
        foreach (var part in path[..^1]) parent = parent is JsonArray array ? array[int.Parse(part)]! : parent[part]!;
        var key = path[^1];
        switch (op["op"]!.GetValue<string>())
        {
            case "test":
                if (parent[key]!.ToJsonString() != op["value"]!.ToJsonString()) throw new InvalidOperationException("test failed");
                break;
            case "remove" when parent is JsonArray items: items.RemoveAt(int.Parse(key)); break;
            case "remove": parent.AsObject().Remove(key); break;
            default:
                if (parent is JsonArray all && key == "-") all.Add(op["value"]!.DeepClone());
                else if (parent is JsonArray list) list[int.Parse(key)] = op["value"]!.DeepClone();
                else parent[key] = op["value"]!.DeepClone();
                break;
        }
    }

    private static void Merge(JsonObject target, JsonObject patch)
    {
        foreach (var (key, value) in patch.ToList())
        {
            if (value is null) target.Remove(key);
            else if (value is JsonObject child && target[key] is JsonObject existing) Merge(existing, child);
            else target[key] = value.DeepClone();
        }
    }

    internal KubernetesSessionService CreateService(PostgresSharingDatabase? database = null,
        ISessionSecretCopyLock? copyLock = null, ILogger<KubernetesSessionService>? log = null, ISessionExpiryLock? lifecycle = null,
        AgentHub.Api.Ee.Sharing.ISessionMcpPolicyReader? policies = null, IProjectStore? projectStore = null, ISessionStartMarker? startMarker = null,
        ISessionInterruptionStore? interruptions = null, Microsoft.Extensions.Hosting.IHostApplicationLifetime? lifetime = null,
        RepositorySettingsChoices? settingsChoices = null, SessionDefaultsStore? defaults = null, bool savedState = false, IModelCatalogStore? catalogs = null)
    {
        var sources = RuntimeProofProxy.Make<IEphemeralApiMcpStore>((method, args) =>
        {
            if (method.Name is "RegisterAsync" or "DeleteBySessionAsync")
            {
                SourceWrites.Enqueue(method.Name);
                if (SourceWrites.Count > SourceWriteLimit) return Task.FromException(new InvalidOperationException("The hub has ended."));
            }
            return method.Invoke(EphemeralMcps, args);
        });
        var store = RuntimeProofProxy.Make<ISessionStore>((method, args) => method.Name switch
        {
            "BrowserUsesAsync" => Task.FromResult<IReadOnlySet<string>>(BrowserUses),
            "GetAsync" => Task.FromResult(_ready && !RecordDeleted && args![0] as string == Record.Owner && args[1] as string == Record.Id ? Copy(Record) : null),
            "GetByIdAsync" => Task.FromResult(_ready && !RecordDeleted && args![0] as string == Record.Id ? Copy(Record) : null),
            "ListAsync" => Task.FromResult<IReadOnlyList<SessionRecord>>(_ready && !RecordDeleted ? [Copy(Record)] : []),
            "ListRoutinesUsingMcpServerAsync" or "ListRoutinesWithMcpServersAsync" =>
                Task.FromResult<IReadOnlyList<(string, string)>>([(Record.Owner, Record.Id)]),
            "DeleteAsync" => Task.FromResult(RecordDeleted = true),
            "TryUpdateSecretGrantsAsync" => args![4] is SecretAnswerClaim claim && ClaimHeld?.Invoke(claim) == false
                ? Task.FromException<bool>(new SecretAnswerClaimLostException())
                : Task.FromResult(UpdateGrants((SecretGrantColumns)args[2]!, (SecretGrantColumns)args[3]!)),
            "UpsertAsync" or "UpsertSelectingAsync" => Fault == ScheduleFault.StoreRecord ? Task.FromException(new InvalidOperationException("store failed"))
                : Store((SessionRecord)args![0]!),
            _ => null
        });
        var projects = RuntimeProofProxy.Make<IProjectStore>((method, args) => method.Name switch
        {
            "GetAsync" => Task.FromResult(_projects.GetValueOrDefault((string)args![1]!)),
            "ListAsync" => Task.FromResult<IReadOnlyList<ProjectInfo>>(_projects.Values.ToList()),
            _ => null
        });
        var browsers = RuntimeProofProxy.Make<IBrowserService>((method, args) => method.Name switch
        {
            "GetSummaryAsync" => Task.FromResult(BrowserSummary.Stopped),
            "StopAsync" => Stopped(),
            "GetSummariesAsync" => Task.FromResult<IReadOnlyDictionary<string, BrowserSummary>>(
                ((IEnumerable<string>)args![0]!).ToDictionary(id => id, _ => BrowserSummary.Stopped)),
            _ => null
        });
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["AgentHub:Namespace"] = "proof", ["AgentHub:SkillLibraryMcp"] = "false"
        }).Build();
        return new(config, database?.Sessions ?? store, projectStore ?? projects, RuntimeProofProxy.Make<IArtifactStore>((method, _) => method.Name switch
        {
            "get_IsConfigured" => savedState,
            "HeadAsync" => Task.FromResult<ArtifactObjectInfo?>(savedState ? new(100, null, DateTime.UtcNow) : null),
            "PresignGet" when savedState => "https://example.com/state",
            _ => null
        }), browsers, RuntimeProofProxy.Make<IGitAuthService>(),
            new UsageLimitService(RuntimeProofProxy.Make<IUsageStore>(), RuntimeProofProxy.Make<IPersonalUsageLimitSource>(), []),
            new AllowAllAgentsProvider(), new LibraryAccessService(McpServers, new InMemorySkillStore(), McpShares, new FakeEnterpriseLicense(true)), McpServers, sources, McpTokens,
            log ?? NullLogger<KubernetesSessionService>.Instance, secretCopyLock: copyLock, startMarker: startMarker, interruptions: interruptions, mcpPolicies: policies, runtimeUpdateLock: lifecycle ?? (database is null ? new OpenLock() : new PostgresSessionExpiryLock(database.Configuration)), cluster: _cluster, switchCatalogs: catalogs, settingsChoices: settingsChoices, defaults: defaults, lifetime: lifetime);
    }

    public List<bool> ScheduleGoneAtBrowserStop { get; } = [];
    private Task Stopped() { ScheduleGoneAtBrowserStop.Add(_cronDeleted); return Task.CompletedTask; }

    private Task Store(SessionRecord record)
    {
        // A copy, as Postgres would hold it: the service's in-memory edits must not count as stored,
        // and the grants of a stored session only change through TryUpdateSecretGrantsAsync.
        var stored = Copy(record);
        (stored.SecretGrantIdsJson, stored.SecretCeilingJson) = (Record.SecretGrantIdsJson, Record.SecretCeilingJson);
        Record = stored;
        return Task.CompletedTask;
    }

    private bool UpdateGrants(SecretGrantColumns expected, SecretGrantColumns next)
    {
        lock (_projects)
        {
            if (RecordDeleted || SecretGrantColumns.Of(Record) != expected) return false;
            (Record.SecretGrantIdsJson, Record.SecretCeilingJson) = (next.Grants, next.Ceiling);
            return true;
        }
    }

    private static SessionRecord Copy(SessionRecord record) => JsonSerializer.Deserialize<SessionRecord>(JsonSerializer.Serialize(record))!;

    public async ValueTask DisposeAsync() { _cluster.Dispose(); await _app.DisposeAsync(); }

    /// <summary>The copies a spawn writes, so a sync has this session to bring up to date.</summary>
    public void SeedCopies(params string[] envNames)
    {
        var labels = new Dictionary<string, string> { ["agenthub.dev/owner"] = KubernetesSessionService.OwnerKey("owner"), ["agenthub.dev/session"] = "sid" };
        _secrets[SessionSecretDeliveryFactory.FilesSecretName("sid")] = new V1Secret { ApiVersion = "v1", Kind = "Secret",
            Metadata = new() { Name = SessionSecretDeliveryFactory.FilesSecretName("sid"), ResourceVersion = "1",
                Labels = new Dictionary<string, string>(labels) { ["agenthub.dev/component"] = SessionSecretDeliveryFactory.FilesComponent } } };
        _secrets[SessionSecretDeliveryFactory.EnvSecretName("sid")] = new V1Secret { ApiVersion = "v1", Kind = "Secret",
            Metadata = new() { Name = SessionSecretDeliveryFactory.EnvSecretName("sid"), ResourceVersion = "1",
                Labels = new Dictionary<string, string>(labels) { ["agenthub.dev/component"] = SessionSecretDeliveryFactory.EnvComponent } },
            Data = envNames.ToDictionary(n => n, _ => Encoding.UTF8.GetBytes("seeded")) };
    }

    /// <summary>Gives a stored secret a name that was still allowed when it was stored.</summary>
    public void RenameStored(string from, string to)
    {
        lock (_secrets)
        {
            var store = _secrets.Single(s => s.Key.StartsWith("usersecrets-", StringComparison.Ordinal)).Value;
            SessionSecretStoreTests.RenameInIndex(store.Data, from, to);
            store.Metadata.ResourceVersion = Interlocked.Increment(ref _secretVersion).ToString();
        }
    }

    public string? CopyOwner(string delivery) => _secrets[CopyName(delivery)].Metadata.Labels["agenthub.dev/owner"];
    public void SetCopyOwner(string owner)
    {
        foreach (var copy in new[] { "env", "file" }.Select(delivery => _secrets[CopyName(delivery)]))
        {
            copy.Metadata.Labels["agenthub.dev/owner"] = KubernetesSessionService.OwnerKey(owner);
            copy.Metadata.ResourceVersion = Interlocked.Increment(ref _secretVersion).ToString();
        }
    }

    public void Annotate(string key, string value) =>
        ((_cron["metadata"]!["annotations"] ??= new JsonObject()) as JsonObject)![key] = value;

    public ProjectInfo Project(string id) => _projects[id];
    public void SetProject(ProjectInfo project) => _projects[project.Id] = project;

    private sealed class OpenLock : ISessionExpiryLock
    {
        public Task<IAsyncDisposable?> TryAcquireAsync(string id, CancellationToken ct = default) => Task.FromResult<IAsyncDisposable?>(new Held());
        private sealed class Held : IAsyncDisposable { public ValueTask DisposeAsync() => ValueTask.CompletedTask; }
    }
}
