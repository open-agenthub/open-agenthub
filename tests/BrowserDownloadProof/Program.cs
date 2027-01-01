using System.Collections.Concurrent;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using AgentHub.Api.Browser;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Files;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Storage;
using Npgsql;

var builder = WebApplication.CreateBuilder();
builder.WebHost.UseUrls("http://127.0.0.1:0");
builder.Logging.ClearProviders();
var pg = new NpgsqlConnectionStringBuilder(Environment.GetEnvironmentVariable("AGENTHUB_TEST_POSTGRES_CONNECTION_STRING"));
if (pg.Host != "127.0.0.1") throw new InvalidOperationException("Set a local PostgreSQL test connection.");
await using var admin = new NpgsqlConnection(pg.ConnectionString);
await admin.OpenAsync();
pg.SearchPath = "download_" + Guid.NewGuid().ToString("N");
await using (var create = new NpgsqlCommand($"CREATE SCHEMA {pg.SearchPath}", admin)) await create.ExecuteNonQueryAsync();
try
{
    builder.Configuration["ConnectionStrings:Postgres"] = pg.ConnectionString;
    var sessions = new PostgresSessionStore(builder.Configuration);
    var leases = new PostgresBrowserLeaseStore(builder.Configuration);
    var files = new PostgresSessionFileRegistry(builder.Configuration);
    await sessions.InitializeAsync();
    await leases.InitializeAsync();
    await files.InitializeAsync();
    await sessions.UpsertAsync(Local.Session);
    await sessions.BeginModelLaunchAsync("demo", "fixture-agent", "first");
    await leases.TryCreateAsync(new("demo", "one", Local.Hash, BrowserPhase.Running, "127.0.0.1", null, DateTime.UtcNow, DateTime.UtcNow));
    var fixture = new Local();
    var services = builder.Services;
    services.AddSingleton<IAgentCallbackAuthorizer>(fixture);
    services.AddSingleton<IBrowserRequestAuthorizer>(fixture);
    services.AddSingleton(DispatchProxy.Create<IBrowserService, Local>());
    services.AddSingleton(DispatchProxy.Create<ISessionService, Local>());
    services.AddSingleton(DispatchProxy.Create<ISessionAccessService, Local>());
    services.AddSingleton(DispatchProxy.Create<IProjectFileAccess, Local>());
    services.AddSingleton(DispatchProxy.Create<IAgentFileClient, Local>());
    services.AddSingleton<ISessionFileRegistry>(files);
    services.AddSingleton(new SessionFileOptions { MaxDocumentBytes = 1024 });
    services.AddSingleton<IArtifactStore, Objects>();
    services.AddSingleton<ISessionFileService, SessionFileService>();
    services.AddSingleton<BrowserDownloads>();
    services.AddSingleton<BrowserUploadStore>();
    services.AddSingleton<IBrowserSessionLock, PostgresBrowserSessionLock>();
    services.AddTransient<BrowserUploads>();
    services.AddAuthorization();
    services.AddHttpClient<IBrowserRuntimeClient, BrowserRuntimeClient>();
    services.AddControllers().AddApplicationPart(typeof(BrowserController).Assembly)
        .ConfigureApplicationPartManager(manager => manager.FeatureProviders.Add(new Controllers()));
    await using var app = builder.Build();
    app.Use(async (context, next) =>
    {
        if (context.Request.Headers["X-Fixture-User"].FirstOrDefault() is { } user)
            context.User = new(new System.Security.Claims.ClaimsIdentity(
                [new System.Security.Claims.Claim("preferred_username", user)], "fixture"));
        await next();
    });
    app.UseAuthorization();
    app.MapDelete("/fixture/files", (IArtifactStore objects) => ((Objects)objects).Clear());
    app.MapPost("/fixture/routine", async () =>
    {
        await using var connection = new NpgsqlConnection(pg.ConnectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand("""
            UPDATE sessions SET mode='Scheduled' WHERE id='demo';
            UPDATE sessions SET scheduled_browser=true,run_uid='job',
                routine_upload_sites='{"https://portal.example.com":"grant"}' WHERE id='demo';
            UPDATE browser_leases SET run_uid='job',agent_pod_uid='pod' WHERE session_id='demo';
            """, connection);
        await command.ExecuteNonQueryAsync();
    });
    app.MapPost("/fixture/in-flight", async (BrowserUploadStore store) =>
    {
        var run = new ScheduledRun("job", "pod") { UploadGrants = ["grant"] };
        var id = await store.BeginAsync(Local.Session, "one",
            new("other", "ticket", "https://portal.example.com", [new("other.csv", 1, "digest", null)]),
            "Reports", [new("other.csv", 1, null)], default, run: run);
        return id is not null && await store.ClaimAsync(Local.Session, id, "one", default, run) is not null;
    });
    app.MapControllers();
    await app.StartAsync();
    Console.WriteLine(app.Urls.Single());
    await Console.In.ReadLineAsync();
    await app.StopAsync();
}
finally
{
    await using var drop = new NpgsqlCommand($"DROP SCHEMA {pg.SearchPath} CASCADE", admin);
    await drop.ExecuteNonQueryAsync();
}

sealed class Controllers : Microsoft.AspNetCore.Mvc.Controllers.ControllerFeatureProvider
{
    protected override bool IsController(TypeInfo type) => type == typeof(BrowserController)
        || type == typeof(BrowserUploadsController) || type == typeof(BrowserLeaseController) || type == typeof(InternalSessionFilesController);
}

// The two pods run as local processes. Keep the actual lease headers and HTTP routes.
public class Local : DispatchProxy, IBrowserRequestAuthorizer, IAgentCallbackAuthorizer
{
    public static readonly SessionRecord Session = new() { Id = "demo", Owner = "alice", CallbackToken = "fixture-agent" };
    public static readonly byte[] Hash = SHA256.HashData("fixture-browser"u8);
    private static readonly BrowserConnection Connection = new(new(BrowserPhase.Running), "", new("127.0.0.1", Hash), "one");
    public Task<BrowserCaller?> AuthorizeAsync(string sessionId, string? token, IPAddress sourceIp,
        ScheduledRun? claimed = null, CancellationToken ct = default) =>
        Task.FromResult(sessionId == Session.Id && token == Session.CallbackToken ? new BrowserCaller(Session, claimed is null ? null : new ScheduledRun("job", "pod") { UploadGrants = ["grant"] }) : null);
    public Task<SessionRecord?> AuthorizeAsync(HttpRequest request, string sessionId, CancellationToken ct = default) =>
        Task.FromResult(sessionId == Session.Id && request.Headers["X-Agent-Token"] == Session.CallbackToken ? Session : null);
    protected override object? Invoke(MethodInfo? method, object?[]? args) => method?.Name switch
    {
        "RunLeaseAsync" => Task.FromResult(new BrowserLease("demo", "one", Hash, BrowserPhase.Running,
            "127.0.0.1", null, DateTime.UtcNow, DateTime.UtcNow, "job", "pod")),
        "EnsureAsync" or "GetConnectionAsync" => Task.FromResult(Connection),
        "LeaseSessionAsync" => Task.FromResult(args![0] is "one" && args[1] is "fixture-browser" ? Session : null),
        "MaskSessionTextsAsync" => Task.FromResult<IReadOnlyList<string>>(((IReadOnlyList<string>)args![1]!)
            .Select(text => text.Replace("sample-private", "[masked]")).ToList()),
        "PrepareBrowserAsync" => Task.FromResult<(bool, IReadOnlyList<BrowserSecret>)>((false, [])),
        _ => throw new NotSupportedException(method?.Name)
    };
}

sealed class Objects : IArtifactStore
{
    private readonly ConcurrentDictionary<string, (byte[] Content, string? Mime)> entries = new();
    public void Clear() => entries.Clear();
    public string PresignPut(string key, TimeSpan ttl) => throw new NotSupportedException();
    public string PresignGet(string key, TimeSpan ttl) => "https://example.com/unused";
    public Task<string?> GetTextAsync(string key, CancellationToken ct = default) => throw new NotSupportedException();
    public Task DeleteAsync(string key, CancellationToken ct = default) { entries.TryRemove(key, out _); return Task.CompletedTask; }
    public async Task<bool> TryPutStreamAsync(string key, Stream content, string? contentType, long? contentLength = null, CancellationToken ct = default)
    {
        using var buffer = new MemoryStream();
        await content.CopyToAsync(buffer, ct);
        entries[key] = (buffer.ToArray(), contentType);
        return true;
    }
    public Task<Stream?> OpenReadAsync(string key, CancellationToken ct = default) =>
        Task.FromResult<Stream?>(entries.TryGetValue(key, out var item) ? new MemoryStream(item.Content) : null);
    public Task<ArtifactObjectInfo?> HeadAsync(string key, CancellationToken ct = default) =>
        Task.FromResult<ArtifactObjectInfo?>(entries.TryGetValue(key, out var item) ? new(item.Content.Length, item.Mime) : null);
}
