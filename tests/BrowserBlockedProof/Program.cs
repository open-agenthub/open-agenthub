// One hub of proof.mjs: the real controllers, stores, locks, run reports and browser service on PostgreSQL. What the
// cluster would say (which run is going, the browser's pod) comes from proof.mjs, the same for both hubs.
// Usage: dotnet run -- <port> <address of the rig> <public address of the hubs> <schema>
using System.Net.Http.Json;
using System.Net;
using System.Reflection;
using AgentHub.Api.Browser;
using AgentHub.Api.Chat;
using AgentHub.Api.Controllers;
using AgentHub.Api.Library;
using AgentHub.Api.Models;
using AgentHub.Api.Notifications;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Storage;
using AgentHub.Api.Ee.Sharing;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.AspNetCore.Mvc.Controllers;
using Npgsql;

var builder = WebApplication.CreateBuilder();
builder.WebHost.UseUrls($"http://127.0.0.1:{args[0]}");
// A schema of its own, which proof.mjs has removed at the end.
var schema = args[3];
var admin = Environment.GetEnvironmentVariable("AGENTHUB_TEST_POSTGRES_CONNECTION_STRING")!;
async Task AdminAsync(string sql)
{
    await using var connection = new NpgsqlConnection(admin);
    await connection.OpenAsync();
    await using var command = new NpgsqlCommand(sql, connection);
    await command.ExecuteNonQueryAsync();
}
await AdminAsync($"CREATE SCHEMA IF NOT EXISTS {schema}");
builder.Logging.SetMinimumLevel(LogLevel.Warning);
builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
{
    ["ConnectionStrings:Postgres"] = new NpgsqlConnectionStringBuilder(admin) { SearchPath = schema }.ConnectionString,
    ["AgentHub:Namespace"] = "proof", ["AgentHub:CallbackBaseUrl"] = args[2],
    ["Browser:Enabled"] = "true", ["Browser:Scheduled:Enabled"] = "true"
});
var services = builder.Services;
var rig = new Rig(new HttpClient { BaseAddress = new(args[1]) });
services.AddSingleton<IScheduledRuns>(rig).AddSingleton<IAgentPodIdentityResolver>(rig).AddSingleton<IBrowserClusterClient>(rig);
services.AddSingleton<ISessionStore, PostgresSessionStore>().AddSingleton<IBrowserLeaseStore, PostgresBrowserLeaseStore>();
services.AddSingleton<IBrowserSessionLock, PostgresBrowserSessionLock>().AddSingleton<ISessionInterruptionStore, PostgresSessionInterruptionStore>();
services.AddSingleton<RunReports>().AddSingleton<RunBlocks>().AddSingleton<ChatCompletions>();
services.AddSingleton<IBrowserService, KubernetesBrowserService>().AddSingleton<IBrowserRequestAuthorizer, BrowserRequestAuthorizer>();
services.AddSingleton<IBrowserRuntimeClient>(new BrowserRuntimeClient(new HttpClient()));
services.AddSingleton<INotifier, Chat>();
// What these requests pass through without anything to decide.
services.AddSingleton(Stub<ISessionService>.Create()).AddSingleton(Stub<IArtifactStore>.Create())
    .AddSingleton(Stub<ISessionMcpPolicyReader>.Create()).AddSingleton(Stub<ILibraryAccess>.Create());
services.AddSingleton<PermissionStore>();
services.AddControllers().ConfigureApplicationPartManager(parts =>
{
    parts.ApplicationParts.Clear();
    parts.ApplicationParts.Add(new AssemblyPart(typeof(BrowserController).Assembly));
    parts.FeatureProviders.Clear();
    parts.FeatureProviders.Add(new Only());
});
var app = builder.Build();
await app.Services.GetRequiredService<ISessionStore>().InitializeAsync();
await app.Services.GetRequiredService<ISessionInterruptionStore>().InitializeAsync();
await app.Services.GetRequiredService<IBrowserLeaseStore>().InitializeAsync();
await app.Services.GetRequiredService<ChatCompletions>().InitializeAsync();
app.MapControllers();
var store = app.Services.GetRequiredService<ISessionStore>();
app.MapPost("/proof/session", async () =>
{
    await store.UpsertAsync(new SessionRecord
    {
        Id = "s1", Owner = "alice", Title = "Invoices", CallbackToken = "synthetic", AgentSessionId = "thread",
        Mode = SessionMode.Scheduled, ScheduledBrowser = true, Status = "Scheduled"
    });
    return "";
});
// What the page and the chat show.
app.MapGet("/proof/seen", async (ChatCompletions chat, IBrowserLeaseStore leases) =>
{
    var session = (await store.GetByIdAsync("s1"))!;
    await using var connection = new NpgsqlConnection(builder.Configuration["ConnectionStrings:Postgres"]);
    await connection.OpenAsync();
    await using (var due = new NpgsqlCommand("UPDATE chat_completions SET due=now() WHERE due IS NOT NULL", connection)) await due.ExecuteNonQueryAsync();
    return new { session.Status, session.FailureReason, chat = (await chat.ClaimAsync(default))?.Text, browsers = (await leases.ListAsync()).Count };
});
app.MapDelete("/proof", () => AdminAsync($"DROP SCHEMA {schema} CASCADE"));
await app.RunAsync();

sealed class Only : ControllerFeatureProvider
{
    protected override bool IsController(TypeInfo type) =>
        type == typeof(BrowserController) || type == typeof(InternalController) || type == typeof(BrowserLeaseController);
}

sealed class Chat : ICompletionObserver
{
    public bool Enabled => true;
    public string Platform => "slack";
    public Task CompleteAsync(SessionRecord session, string message, CancellationToken ct) => Task.CompletedTask;
    public Task NotifyAsync(SessionRecord session, string eventType, string message, CancellationToken ct = default) => Task.CompletedTask;
}

/// <summary>The cluster as proof.mjs plays it: one current run and one browser pod.</summary>
sealed class Rig(HttpClient http) : IScheduledRuns, IAgentPodIdentityResolver, IBrowserClusterClient
{
    private sealed record Now(string Job, string Pod);
    private sealed record Browser(string? LeaseId);
    private async Task<Now> NowAsync(CancellationToken ct) => (await http.GetFromJsonAsync<Now>("run", ct))!;

    public async Task<RunPlace> PlaceAsync(string sessionId, string runUid, CancellationToken ct = default) =>
        (await NowAsync(ct)).Job == runUid ? RunPlace.Current : RunPlace.No;
    public Task<bool> IsLiveSessionPodAsync(string sessionId, IPAddress sourceIp, CancellationToken ct = default) => Task.FromResult(false);
    public async Task<ScheduledRun?> FindRunAsync(string sessionId, IPAddress address, string callbackToken, CancellationToken ct = default) =>
        await NowAsync(ct) is var now ? new(now.Job, now.Pod) : null;
    public async Task<bool> IsRunLiveAsync(string sessionId, ScheduledRun run, CancellationToken ct = default) =>
        await NowAsync(ct) is var now && now.Job == run.JobUid && now.Pod == run.PodUid;

    public async Task CreateAsync(BrowserPodResources resources, CancellationToken ct = default)
    {
        var env = resources.Pod.Spec.Containers.Single().Env.ToDictionary(e => e.Name, e => e.Value);
        (await http.PostAsJsonAsync("browser", env, ct)).EnsureSuccessStatusCode();
    }
    public async Task<BrowserPodSnapshot?> GetAsync(string namespaceName, string sessionId, CancellationToken ct = default) =>
        (await http.GetFromJsonAsync<Browser>("browser", ct))!.LeaseId is { } lease ? new("127.0.0.1", true, null, lease) : null;
    public async Task<bool> DeleteAsync(string namespaceName, string sessionId, CancellationToken ct = default) =>
        (await http.DeleteAsync("browser", ct)).IsSuccessStatusCode;
    public Task<IReadOnlyCollection<string>> ListSessionIdsAsync(string namespaceName, CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyCollection<string>>([]);
}

class Stub<T> : DispatchProxy where T : class
{
    public static T Create() => Create<T, Stub<T>>();
    protected override object? Invoke(MethodInfo? method, object?[]? args)
    {
        if (method!.Name == nameof(ISessionService.MaskSessionSecretsAsync)) return Task.FromResult((string)args![1]!);
        var type = method.ReturnType;
        if (type == typeof(Task)) return Task.CompletedTask;
        if (method.Name == nameof(ISessionService.PrepareBrowserAsync)) return Empty(type);
        if (!type.IsGenericType) return type.IsValueType && type != typeof(void) ? Activator.CreateInstance(type) : null;
        var inner = type.GetGenericArguments()[0];
        return typeof(Task).GetMethod(nameof(Task.FromResult))!.MakeGenericMethod(inner).Invoke(null, [inner.IsValueType ? Activator.CreateInstance(inner) : null]);
    }

    // (false, no secrets), whatever the tuple's second part is called.
    private static object Empty(Type task)
    {
        var tuple = task.GetGenericArguments()[0];
        var list = Array.CreateInstance(tuple.GetGenericArguments()[1].GetGenericArguments()[0], 0);
        return typeof(Task).GetMethod(nameof(Task.FromResult))!.MakeGenericMethod(tuple).Invoke(null, [Activator.CreateInstance(tuple, false, list)])!;
    }
}
