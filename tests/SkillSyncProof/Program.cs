// Fixed session identities let two independent runtimes exercise the production
// controllers without needing a cluster or a signed-in user.
using System.Reflection;
using AgentHub.Api.Controllers;
using AgentHub.Api.Services;
using AgentHub.Api.Permissions;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Library;
using AgentHub.Api.Persistence;
using AgentHub.Api.Storage;

var builder = WebApplication.CreateBuilder(args);
var port = Environment.GetEnvironmentVariable("PROOF_PORT") ?? "18176";
builder.WebHost.UseUrls($"http://127.0.0.1:{port}");
builder.Services.AddControllers().AddApplicationPart(typeof(SkillLibraryMcpController).Assembly);
var session = new SessionRecord { Id = "s1", Owner = "proof-owner", CallbackToken = "proof-token" };
var other = new SessionRecord { Id = "s2", Owner = "proof-owner", CallbackToken = "other-token" };
builder.Services.AddSingleton<ISessionStore>(Stub<ISessionStore>.Make((m, a) => m.Name switch
{
    "GetByCallbackTokenAsync" => Task.FromResult<SessionRecord?>((string)a![0]! == session.CallbackToken ? session : (string)a[0]! == other.CallbackToken ? other : null),
    "GetByIdAsync" => Task.FromResult<SessionRecord?>(session),
    _ => throw new NotSupportedException(m.Name)
}));
builder.Services.AddSingleton<PermissionStore>();
builder.Services.AddSingleton(Stub<ISessionService>.Make((m, _) => throw new NotSupportedException(m.Name)));
builder.Services.AddSingleton(Stub<ISessionMcpPolicyReader>.Make((m, _) => throw new NotSupportedException(m.Name)));
// The backend's own fallback when S3 is not configured: skills stay in Postgres.
if (builder.Configuration["S3:Bucket"] == null) builder.Services.AddSingleton<IArtifactStore, NullArtifactStore>();
else builder.Services.AddSingleton<IArtifactStore, S3ArtifactStore>();
builder.Services.AddSingleton<IProjectStore, PostgresProjectStore>();
builder.Services.AddSingleton<ISkillStore, SkillStore>();
builder.Services.AddDataProtection();
builder.Services.AddSingleton<IMcpSecretProtector, McpSecretProtector>();
builder.Services.AddSingleton<IMcpServerStore, McpServerStore>();
builder.Services.AddSingleton<ILibraryShareReader, EmptyLibraryShareReader>();
// No licence: enterprise sharing stays off, which this path does not use.
builder.Services.AddSingleton<AgentHub.Api.Licensing.IEnterpriseLicense>(Stub<AgentHub.Api.Licensing.IEnterpriseLicense>.Make((m, _) => m.ReturnType.IsValueType && m.ReturnType != typeof(void) ? Activator.CreateInstance(m.ReturnType) : null));
builder.Services.AddSingleton<ILibraryAccess, LibraryAccessService>();
builder.Services.AddSingleton<ISkillEmbeddingStore, SkillEmbeddingStore>();
builder.Services.AddSingleton<IEmbeddingProvider, OpenAiCompatibleEmbeddingProvider>();
builder.Services.AddSingleton<SkillSearchService>();
builder.Services.AddSingleton<SkillLibraryMcpService>();
builder.Services.AddSingleton<SkillImporter>();
builder.Services.AddHttpClient();
var app = builder.Build();
await app.Services.GetRequiredService<IProjectStore>().InitializeAsync();
await app.Services.GetRequiredService<ISkillStore>().InitializeAsync();
await app.Services.GetRequiredService<IMcpServerStore>().InitializeAsync();
try { await app.Services.GetRequiredService<ISkillEmbeddingStore>().InitializeAsync(); }
catch (Exception e) { Console.WriteLine("embeddings unavailable (no pgvector): " + e.Message); }
if (Environment.GetEnvironmentVariable("DELETE_RACE") == "1")
{
    await Deletion.RunAsync(app.Services, builder.Configuration.GetConnectionString("Postgres")!);
    return;
}
app.MapControllers();
Console.WriteLine("proof host ready");
await app.RunAsync();

public class Stub<T> : DispatchProxy where T : class
{
    private Func<MethodInfo, object?[]?, object?> _f = null!;
    public static T Make(Func<MethodInfo, object?[]?, object?> f) { var p = Create<T, Stub<T>>(); ((Stub<T>)(object)p)._f = f; return p; }
    protected override object? Invoke(MethodInfo? m, object?[]? a) => _f(m!, a);
}
