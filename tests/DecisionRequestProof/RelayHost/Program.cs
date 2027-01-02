// The real decision-request path for the #613 proof: InternalController (the agent's callback,
// authenticated by the session's callback token), DecisionsController (people's API), the
// Postgres stores and the real sharing access rules. Only the sign-in is a stand-in: the
// X-Proof-User header names the user, so one run can act as owner, collaborator, viewer and
// stranger. Relays are a recording notifier and observer, written to the host's output.
// Part C adds the real Telegram and Slack relays (TelegramDecisionRelay, SlackDecisionRelay) and
// the real inbound services (TelegramUpdateService long-polling getUpdates, SlackSocketModeService
// on a Socket Mode WebSocket) against in-process stand-ins of the Bot API and the Slack Web API;
// /__tg/update and /__slack/envelope inject what a person does in the chat apps.
using System.Reflection;
using System.Security.Claims;
using System.Text.Encodings.Web;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Licensing;
using AgentHub.Api.Models;
using AgentHub.Api.Notifications;
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Ee.Slack;
using AgentHub.Api.Permissions;
using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.Extensions.Options;

var builder = WebApplication.CreateBuilder(args);
var resume = Environment.GetEnvironmentVariable("RESUME_PROOF") == "1";
var completionProof = resume || Environment.GetEnvironmentVariable("COMPLETION_PROOF") == "1";
if (completionProof)
{
    builder.Configuration["FrontendOrigin"] = "https://example.com";
    builder.Configuration["AgentHub:AgentPort"] = resume ? "18658" : "18656";
    builder.Services.AddSingleton<WorkingIndicator>();
    builder.Services.AddSingleton<TelegramConversationFactory>();
    builder.Services.AddSingleton<ChatCompletions>();
    builder.Services.AddSingleton<INotifier, TelegramNotifier>();
    builder.Services.AddSingleton<INotifier, SlackNotifier>();
    builder.Services.AddHostedService<ChatCompletionWorker>();
    builder.Services.AddSingleton<ChatDeliveries>();
    builder.Services.AddHostedService(sp => sp.GetRequiredService<ChatDeliveries>());
}
// The copies for Collaborators (tests/ReminderTurnProof): carol's own private chat is 7.
var copies = Environment.GetEnvironmentVariable("SHARED_PROOF") == "1";
if (copies)
{
    builder.Services.AddSingleton<SharedChatStore>();
    builder.Services.AddSingleton<Func<DecisionRequestService>>(sp => sp.GetRequiredService<DecisionRequestService>);
    builder.Services.AddKeyedSingleton<ChatDeliveries>(SharedChatRelay.Deliveries);
    builder.Services.AddSingleton<IHostedService>(sp => sp.GetRequiredKeyedService<ChatDeliveries>(SharedChatRelay.Deliveries));
    builder.Services.AddSingleton<ISharedChat, SharedTelegramChat>();
    builder.Services.AddSingleton<SharedChatRelay>();
    builder.Services.AddSingleton<INotifier>(sp => sp.GetRequiredService<SharedChatRelay>());
}
var service = DispatchProxy.Create<ISessionService, Unused>();
builder.Services.AddSingleton(service);
builder.Services.AddSingleton(new ChatTitles(() => service));
if (resume)
{
    builder.Services.AddSingleton<ISessionExpiryLock, PostgresSessionExpiryLock>();
    builder.Services.AddSingleton<ResumeFixture>();
    builder.Services.AddSingleton<IAgentPodRequests>(sp => sp.GetRequiredService<ResumeFixture>());
    FileFixture.Register(builder.Services);
    builder.Services.AddSingleton<ChatFollowUps>();
    builder.Services.AddHostedService(sp => sp.GetRequiredService<ChatFollowUps>());
}
builder.Services.AddAuthentication("proof").AddScheme<AuthenticationSchemeOptions, ProofAuth>("proof", null);
builder.Services.AddAuthorization();
builder.Services.AddControllers().AddApplicationPart(typeof(InternalController).Assembly)
    .ConfigureApplicationPartManager(m => m.FeatureProviders.Add(new Only(typeof(AgentHub.Api.Files.InternalSessionFilesController), typeof(InternalController), typeof(DecisionsController))))
    .AddControllersAsServices();
builder.Services.AddSingleton<PostgresSessionStore>();
builder.Services.AddSingleton<ISessionStore>(s => s.GetRequiredService<PostgresSessionStore>());
builder.Services.AddSingleton<SessionShareStore>();
builder.Services.AddSingleton<ISessionAccessStore>(s => s.GetRequiredService<SessionShareStore>());
builder.Services.AddSingleton<IEnterpriseLicense, ProofLicense>();
builder.Services.AddSingleton<ISessionAccessService, SessionAccessService>();
builder.Services.AddSingleton<ISessionSharingService>(s => new SessionSharingService(
    s.GetRequiredService<SessionShareStore>(), s.GetRequiredService<IEnterpriseLicense>(), null));
builder.Services.AddSingleton<IDecisionRequestStore, PostgresDecisionRequestStore>();
builder.Services.AddSingleton<ISecretRequestStore, PostgresSecretRequestStore>();
builder.Services.AddSingleton<INotifier, RecordingRelay>();
builder.Services.AddSingleton<IDecisionObserver, RecordingRelay>();
builder.Services.AddSingleton<DecisionRequestService>();
// CHAT_URL: stand-ins of the chats outside this process, which live on when it stops (tests/ChatDeliveryProof).
var selfUrl = Environment.GetEnvironmentVariable("PROOF_URL") ?? "http://127.0.0.1:8613";
var standIns = new StandIns();
builder.Services.AddSingleton(standIns);
builder.Services.AddSingleton<IHttpClientFactory>(new StandInFactory(new Uri(Environment.GetEnvironmentVariable("CHAT_URL") ?? selfUrl)));
builder.Services.AddSingleton(new TelegramOptions { Enabled = true, BotToken = "stand-in" });
builder.Services.AddSingleton<TelegramClient>();
builder.Services.AddSingleton(new SlackOptions { Enabled = true, BotToken = "xoxb-proof", AppToken = "xapp-proof" });
builder.Services.AddSingleton<SlackClient>();
builder.Services.AddSingleton<UserDirectory>();
builder.Services.AddSingleton<ChatBindingStore>();
builder.Services.AddSingleton<SlackThreadStore>();
builder.Services.AddSingleton<PermissionStore>();
builder.Services.AddSingleton<ChatLinkCodeStore>();
builder.Services.AddSingleton<ISlackTargetResolver, DirectMessages>();
builder.Services.AddSingleton<IDecisionObserver, TelegramDecisionRelay>();
builder.Services.AddSingleton<IDecisionObserver, SlackDecisionRelay>();
builder.Services.AddTransient<InternalController>(s => new InternalController(
    s.GetRequiredService<ISessionStore>(), s.GetServices<INotifier>(), service, null!, [], [], null!, null!,
    configuration: s.GetRequiredService<IConfiguration>(), decisions: s.GetRequiredService<DecisionRequestService>(), completions: s.GetService<ChatCompletions>(), deliveries: s.GetService<ChatDeliveries>()));
var app = builder.Build();

var sessions = app.Services.GetRequiredService<PostgresSessionStore>();
await sessions.InitializeAsync();
if (resume)
{
    await FileFixture.MapAsync(app);
    var fixture = app.Services.GetRequiredService<ResumeFixture>();
    ((Unused)service).Resume = fixture;
    app.MapPost("/__limit/{max:int}", (int max) =>
    {
        app.Configuration["AgentHub:MaxRunningSessionsPerOwner"] = max.ToString();
        return Results.Ok();
    });
    // What Pause needs of the real service: the lifecycle lock, and a refusal without it.
    app.MapPost("/__pause/{id}", async (string id, ISessionExpiryLock locks, ISessionStore store) =>
    {
        await using var held = await locks.TryAcquireAsync(id);
        if (held is null) return Results.Conflict("Session maintenance is already in progress.");
        await store.UpdateStatusAsync(id, "Paused");
        return Results.Ok();
    });
    app.MapGet("/__resume/{id}", async (string id) => new { info = await fixture.InfoAsync(id), fixture.Starts });
}
var users = app.Services.GetRequiredService<UserDirectory>();
await users.InitializeAsync();
foreach (var user in new[] { "alice", "carol", "victor", "mallory" })
    await users.RecordLoginAsync(user, $"{user}@example.com", user);
await new PostgresProjectStore(builder.Configuration).InitializeAsync();
await new AgentHub.Api.Ee.Identity.UserGroupStore(builder.Configuration).InitializeAsync();
var shares = app.Services.GetRequiredService<SessionShareStore>();
await shares.InitializeAsync();
await app.Services.GetRequiredService<IDecisionRequestStore>().InitializeAsync();
await app.Services.GetRequiredService<ISecretRequestStore>().InitializeAsync();
var bindings = app.Services.GetRequiredService<ChatBindingStore>();
await bindings.InitializeAsync();
var threads = app.Services.GetRequiredService<SlackThreadStore>();
await threads.InitializeAsync();
var permissions = app.Services.GetRequiredService<PermissionStore>();
await permissions.InitializeAsync();
var codes = app.Services.GetRequiredService<ChatLinkCodeStore>();
await codes.InitializeAsync();
await users.SetTelegramLinkAsync("alice", "5", false);
foreach (var agent in new[] { "claude", "codex" })
{
    await sessions.UpsertAsync(new SessionRecord
    {
        Id = $"s-{agent}", Owner = "alice", Title = $"{agent} deploy bot", CallbackToken = $"proof-token-{agent}",
        Mode = resume ? SessionMode.Autonomous : SessionMode.Interactive, Agent = Enum.Parse<AgentKind>(agent, true),
        Status = resume ? (agent == "claude" ? "Succeeded" : "Failed") : "Running"
    });
    await shares.UpsertDirectAsync("alice", $"s-{agent}", "carol", ShareRole.Collaborator);
    await shares.UpsertDirectAsync("alice", $"s-{agent}", "victor", ShareRole.Viewer);
    // SLACK_THREAD=0: the session has no thread, so its prompt is a message with a thread of its own (#795).
    if (Environment.GetEnvironmentVariable("SLACK_THREAD") != "0")
        await threads.UpsertAsync(new SlackThread($"s-{agent}", "alice", "C0PROOF", agent == "claude" ? "1700000000.000100" : "1700000000.000200"));
}
var completions = app.Services.GetService<ChatCompletions>();
if (completions is not null)
{
    await completions.InitializeAsync();
    await users.SetSlackPrefsAsync("alice", true, "C0PROOF");
    await users.SetTelegramEnabledAsync("alice", true);
    foreach (var agent in new[] { "claude", "codex" })
    {
        await completions.ResetAsync($"s-{agent}", true, default);
        await bindings.UpsertAsync(new ChatBinding("telegram", $"s-{agent}", "alice", "5",
            agent == "claude" ? "11" : "22", null, false));
        await sessions.UpsertAsync(new SessionRecord
        {
            Id = $"job-{agent}", Owner = "alice", Title = $"{agent} job", CallbackToken = $"job-token-{agent}",
            Mode = agent == "claude" ? SessionMode.Autonomous : SessionMode.Scheduled, Status = "Running"
        });
    }
    if (resume)
    {
        await sessions.UpsertAsync(new SessionRecord
        {
            Id = "schedule", Owner = "alice", Title = "Daily", CallbackToken = "proof-schedule",
            Mode = SessionMode.Scheduled, Schedule = "0 6 * * *", Prompt = "Scheduled work", Status = "Succeeded"
        });
        await bindings.UpsertAsync(new ChatBinding("telegram", "schedule", "alice", "5", "33", null, false));
        app.MapGet("/__copy", async () => new
        {
            target = await completions.RecentCopyAsync("schedule", default),
            schedule = (await sessions.GetByIdAsync("schedule"))!.Schedule
        });
    }
    if (copies)
    {
        await users.SetTelegramLinkAsync("carol", "7", false);
        await users.SetTelegramEnabledAsync("carol", true);
        foreach (var agent in new[] { "claude", "codex" })
            await shares.UpsertDirectAsync("alice", $"job-{agent}", "carol", ShareRole.Collaborator);
    }
    // A message with a file as ChatFollowUps notes it once the file is in the workspace (tests/ReminderTurnProof).
    app.MapPost("/__begin/{id}/{platform}", async (string id, string platform, HttpRequest request) =>
        await completions.BeginAsync(id, "alice", platform, default, await new StreamReader(request.Body).ReadToEndAsync()));
    app.MapPost("/__enabled/{enabled:bool}", async (bool enabled) =>
    {
        await users.SetTelegramEnabledAsync("alice", enabled);
        await users.SetSlackPrefsAsync("alice", enabled, "C0PROOF");
    });
}
app.UseWebSockets();
app.UseAuthentication();
app.UseAuthorization();
app.MapControllers();
app.MapGet("/__session/{id}", async (string id) => await sessions.GetByIdAsync(id) is { } r
    ? Results.Ok(new { r.Id, r.QuestionPending }) : Results.NotFound());
// ---- Stand-in Slack: Web API and Socket Mode ----
var slackEmails = new Dictionary<string, string> { ["U_ALICE"] = "alice", ["U_CAROL"] = "carol", ["U_VICTOR"] = "victor", ["U_MALLORY"] = "mallory" };
app.MapPost("/slack/api/apps.connections.open", () => Results.Json(new { ok = true, url = selfUrl.Replace("http://", "ws://") + "/slack/socket" }));
app.MapGet("/slack/api/users.info", (string user) => slackEmails.TryGetValue(user, out var name)
    ? Results.Json(new { ok = true, user = new { id = user, profile = new { email = $"{name}@example.com" } } })
    : Results.Json(new { ok = false, error = "user_not_found" }));
app.MapPost("/slack/api/{method}", async (string method, HttpRequest request) =>
{
    standIns.Record("slack", method, await new StreamReader(request.Body).ReadToEndAsync());
    return Results.Json(new { ok = true, ts = $"1700000099.{standIns.Next():D6}" });
});
app.Map("/slack/socket", async (HttpContext ctx) =>
{
    using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
    standIns.Socket = ws;
    var buf = new byte[16 * 1024];
    while (ws.State == WebSocketState.Open)
    {
        WebSocketReceiveResult r;
        try { r = await ws.ReceiveAsync(buf, ctx.RequestAborted); } catch { break; }
        if (r.MessageType == WebSocketMessageType.Close) break;
        using var ack = JsonDocument.Parse(Encoding.UTF8.GetString(buf, 0, r.Count));
        standIns.Acks.Enqueue(ack.RootElement.GetProperty("envelope_id").GetString()!);
    }
});
// Delivers one envelope over the socket and returns once the service has handled it: it acks
// each envelope before handling it and handles them in order, so the ack of a following no-op
// means this one is done.
app.MapPost("/__slack/envelope", async (HttpRequest request) =>
{
    var socket = standIns.Socket ?? throw new InvalidOperationException("Socket Mode not connected");
    var id = $"env-{standIns.Next()}";
    using var doc = JsonDocument.Parse(await new StreamReader(request.Body).ReadToEndAsync());
    var envelope = JsonSerializer.Serialize(new { type = doc.RootElement.TryGetProperty("event", out _) ? "events_api" : "interactive", envelope_id = id, payload = doc.RootElement });
    await socket.SendAsync(Encoding.UTF8.GetBytes(envelope), WebSocketMessageType.Text, true, CancellationToken.None);
    var fence = $"fence-{id}";
    await socket.SendAsync(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { type = "noop", envelope_id = fence })),
        WebSocketMessageType.Text, true, CancellationToken.None);
    for (var i = 0; i < 400 && !standIns.Acks.Contains(fence); i++) await Task.Delay(25);
    return Results.Ok(new { handled = standIns.Acks.Contains(fence) });
});
// ---- Stand-in Bot API: getUpdates long poll and recorded writes ----
app.MapGet("/tg/bot{token}/getUpdates", async (long offset) =>
{
    for (var i = 0; i < 40 && standIns.Updates.IsEmpty; i++) await Task.Delay(250);
    var list = new List<JsonElement>();
    while (standIns.Updates.TryDequeue(out var u)) list.Add(u);
    return Results.Json(new { ok = true, result = list });
});
app.MapPost("/tg/bot{token}/{method}", async (string method, HttpRequest request) =>
{
    standIns.Record("telegram", method, await new StreamReader(request.Body).ReadToEndAsync());
    return Results.Json(new { ok = true, result = new { message_id = standIns.Next() } });
});
app.MapPost("/__tg/update", async (HttpRequest request) =>
{
    using var doc = JsonDocument.Parse(await new StreamReader(request.Body).ReadToEndAsync());
    var update = new Dictionary<string, JsonElement> { ["update_id"] = JsonSerializer.SerializeToElement(standIns.Next()) };
    foreach (var p in doc.RootElement.EnumerateObject()) update[p.Name] = p.Value.Clone();
    standIns.Updates.Enqueue(JsonSerializer.SerializeToElement(update));
    return Results.Ok();
});
app.MapGet("/__relay/calls", () => Results.Json(standIns.Calls.ToList()));
app.MapGet("/__relay/prompt/{id}", async (string id, string? platform, IDecisionRequestStore store) =>
    await store.GetAsync(id) is { } r && r.Prompts.FirstOrDefault(p => p.Platform == (platform ?? "telegram")) is { } prompt
        ? Results.Ok(new { prompt.MessageRef }) : Results.NotFound());

app.Urls.Add(selfUrl);
await app.StartAsync();
// The inbound services as Program.cs runs them: hosted, polling and listening on their own.
var decisionsService = app.Services.GetRequiredService<DecisionRequestService>();
var decisionStore = app.Services.GetRequiredService<IDecisionRequestStore>();
var noPods = new NoPods(completionProof);
var tgOpts = app.Services.GetRequiredService<TelegramOptions>();
var tgClient = app.Services.GetRequiredService<TelegramClient>();
var telegram = new TelegramUpdateService(tgOpts, tgClient, bindings, codes, users, permissions, service,
    new TelegramConversationFactory(tgClient, bindings, users, app.Configuration, NullLogger<TelegramConversationFactory>.Instance),
    new ChatRepoService(null!, NullLogger<ChatRepoService>.Instance), app.Services.GetService<WorkingIndicator>() ?? new WorkingIndicator(), noPods, app.Configuration,
    NullLogger<TelegramUpdateService>.Instance, decisionsService, decisionStore, completions, followUps: app.Services.GetService<ChatFollowUps>());
var slackClient = app.Services.GetRequiredService<SlackClient>();
var slackService = new SlackSocketModeService(app.Services.GetRequiredService<SlackOptions>(), app.Services.GetRequiredService<IEnterpriseLicense>(),
    slackClient, threads, permissions, service, users, new ChatRepoService(null!, NullLogger<ChatRepoService>.Instance),
    app.Services.GetService<WorkingIndicator>() ?? new WorkingIndicator(), noPods, new SlackSenderGate(slackClient, users, app.Services.GetRequiredService<ISessionAccessService>()),
    app.Configuration, app.Services.GetRequiredService<ILogger<SlackSocketModeService>>(), decisionsService, decisionStore, completions, followUps: app.Services.GetService<ChatFollowUps>());
await telegram.StartAsync(CancellationToken.None);
await slackService.StartAsync(CancellationToken.None);
await app.WaitForShutdownAsync();

sealed class StandIns
{
    private int _n = 100;
    public ConcurrentQueue<object> Calls { get; } = new();
    public ConcurrentQueue<string> Acks { get; } = new();
    public ConcurrentQueue<JsonElement> Updates { get; } = new();
    public WebSocket? Socket { get; set; }
    public int Next() => Interlocked.Increment(ref _n);
    public void Record(string platform, string method, string body)
    {
        Calls.Enqueue(new { platform, method, body });
        Console.WriteLine($"STANDIN {platform} {method} {body}");
    }
}

/// <summary>Sends the clients' fixed https://slack.com and https://api.telegram.org calls to the stand-ins here.</summary>
sealed class StandInFactory(Uri self) : IHttpClientFactory
{
    private sealed class Redirect(Uri self, HttpClientHandler inner) : DelegatingHandler(inner)
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var uri = request.RequestUri!;
            var prefix = uri.Host switch
            {
                "slack.com" or "files.slack.com" => "/slack",
                "api.telegram.org" => "/tg",
                _ => throw new InvalidOperationException($"Unexpected outbound host {uri.Host}")
            };
            request.RequestUri = new Uri(self, prefix + uri.PathAndQuery);
            return base.SendAsync(request, ct);
        }
    }
    // DelegatingHandler disposes its inner handler with itself, and the client disposes this one.
    private readonly HttpClient _client = new(new Redirect(self, new HttpClientHandler()), disposeHandler: true);
    public HttpClient CreateClient(string name) => name == ChatFiles.ClientName
        ? new HttpClient(new Redirect(self, new HttpClientHandler { AllowAutoRedirect = false })) : _client;
}

sealed class DirectMessages : ISlackTargetResolver
{
    public Task<string?> ResolveAsync(string owner, CancellationToken ct = default) => Task.FromResult<string?>("C0PROOF");
    public void Invalidate(string owner) { }
}

/// <summary>No session pod: a decision answer never reaches a terminal, and the proof shows it.</summary>
sealed class NoPods(bool completionProof) : IAgentPodRequests
{
    public Task<HttpResponseMessage> SendAsync(string sessionId, HttpRequestMessage request, HttpCompletionOption completion,
        TimeSpan timeout, CancellationToken ct) => throw new InvalidOperationException($"terminal input for {sessionId}");
    public Task ConfirmAsync(string sessionId, string? podIp, CancellationToken ct)
        => completionProof ? Task.CompletedTask : throw new InvalidOperationException($"terminal input for {sessionId}");
}

sealed class ProofAuth(IOptionsMonitor<AuthenticationSchemeOptions> o, ILoggerFactory l, UrlEncoder e)
    : AuthenticationHandler<AuthenticationSchemeOptions>(o, l, e)
{
    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var user = Request.Headers["X-Proof-User"].ToString();
        if (string.IsNullOrEmpty(user)) return Task.FromResult(AuthenticateResult.NoResult());
        var identity = new ClaimsIdentity([new Claim("preferred_username", user)], "proof");
        return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), "proof")));
    }
}

/// <summary>Stands in for Telegram/Slack: prints what a relay would post and every close.</summary>
sealed class RecordingRelay : INotifier, IDecisionObserver
{
    public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default)
    { Console.WriteLine($"RELAY {eventType} {s.Id}: {message}"); return Task.CompletedTask; }
    public Task OpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct = default)
    { Console.WriteLine($"OBSERVER opened {request.Id} {session.Id}"); return Task.CompletedTask; }
    public Task ResolvedAsync(DecisionRequest request, CancellationToken ct = default)
    { Console.WriteLine($"OBSERVER {request.Status} {request.Id} by {request.AnsweredBy} via {request.AnsweredVia}"); return Task.CompletedTask; }
}

public class Unused : DispatchProxy
{
    internal ResumeFixture? Resume;
    protected override object? Invoke(MethodInfo? method, object?[]? args) =>
        method?.Name switch
        {
            "MaskSessionSecretsAsync" => Task.FromResult(SecretMask.Apply((string)args![1]!,
                SecretMask.SessionCredentials("proof-hidden-value", null))),
            "OwnerMaskAsync" => Task.FromResult<Func<string, string>>(text => text),
            "MaskSessionTextsAsync" => Task.FromResult<IReadOnlyList<string>>(((IReadOnlyList<string>)args![1]!)
                .Select(text => SecretMask.Apply(text, SecretMask.SessionCredentials("proof-hidden-value", null))).ToList()),
            "GetScrollbackAsync" when Resume is not null => Task.FromResult<string?>(null),
            "OpenTranscriptFileAsync" when Resume is not null => Task.FromResult<Stream?>(null),
            "GetSessionAsync" when Resume is not null => Resume.InfoAsync((string)args![1]!),
            "CreateSessionAsync" when Resume is not null => Resume.CreateAsync((CreateSessionRequest)args![1]!),
            "ConvertHeldSessionAsync" when Resume is not null => Resume.ConvertAsync((string)args![1]!, (ConvertSessionRequest)args[2]!),
            "GetSessionAsync" => Task.FromResult(new SessionInfo
            {
                Id = (string)args![1]!, Owner = "alice", Title = "Proof", Phase = "Running",
                Mode = SessionMode.Interactive, PodIp = "127.0.0.1"
            }),
            "TouchActivityAsync" => Task.CompletedTask,
            _ => throw new InvalidOperationException($"Unexpected service call: {method?.Name}")
        };
}

sealed class ProofLicense : IEnterpriseLicense
{
    public LicenseStatus Status => new() { Present = true, Valid = true, Plan = "proof", Seats = 5 };
    public bool Enabled => true;
    public Task ReloadAsync(CancellationToken ct = default) => Task.CompletedTask;
}

sealed class Only(params Type[] keep) : IApplicationFeatureProvider<ControllerFeature>
{
    public void PopulateFeature(IEnumerable<ApplicationPart> parts, ControllerFeature feature)
    {
        foreach (var type in feature.Controllers.Where(t => !keep.Contains(t.AsType())).ToArray())
            feature.Controllers.Remove(type);
    }
}
