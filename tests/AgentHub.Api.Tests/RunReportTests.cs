using System.Reflection;
using AgentHub.Api.Chat;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A scheduled session has one record for all its runs (#974). Two hubs, each with its own stores, on one
/// PostgreSQL: the first still handles the final report of a run when the next one begins at the second.</summary>
public class RunReportTests
{
    private const string A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222",
        C = "33333333-3333-3333-3333-333333333333", D = "44444444-4444-4444-4444-444444444444";

    [PostgreSqlFact]
    public async Task AFinalReportHeldAcrossTheNextRun_LeavesThatRunAlone()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns { [A] = 0 };
        var first = new Hub(db, runs, A); var second = new Hub(db, runs, B);
        await first.StatusAsync("Running");
        first.HoldFinalStatus = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = first.StatusAsync("Succeeded");
        await first.Holding.Task.WaitAsync(TimeSpan.FromSeconds(5));

        runs.Remove(A); runs[B] = 1;
        await second.StatusAsync("Running");
        await second.AskAsync();
        first.HoldFinalStatus.SetResult();
        await held;
        await first.AskAsync();
        await AssertStateAsync(db, "Running", true, false);
        Assert.Equal(["question"], second.Chat.Events);
        Assert.Empty(first.Chat.Events);

        // The run itself still ends, once, whatever is repeated.
        await second.StatusAsync("Succeeded");
        await second.StatusAsync("Failed");
        await second.StatusAsync("Running");
        await AssertStateAsync(db, "Succeeded", false, true);
        // The pod repeats a report whose answer was lost. Nobody hears of it twice.
        Assert.Equal(["question", "finished"], second.Webhook.Events);
        Assert.Empty(first.Webhook.Events);
    }

    [PostgreSqlFact]
    public async Task ADelayedFirstReportOfAnOlderRun_IsDropped()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns { [B] = 1 };
        await new Hub(db, runs, B).StatusAsync("Running");
        var late = new Hub(db, runs, A);
        await late.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);
        Assert.Contains("its run is not live", Assert.Single(late.Log));
        // Both unlisted, so nothing says which is the current one, except their age.
        runs.Unlisted.Add(B); runs.Unlisted.Add(A); runs[A] = 0;
        await late.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);
        Assert.Contains("a newer run is recorded", late.Log[^1]);
    }

    [PostgreSqlFact]
    public async Task AReportWithoutARun_CountsOnlyForAnOlderImageThatIsLive()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns();
        var older = new Hub(db, runs, null);
        await older.StatusAsync("Running");
        await older.StatusAsync("Succeeded");
        await AssertStateAsync(db, "Succeeded", false, true);

        runs[B] = 1;
        var newer = new Hub(db, runs, B);
        await newer.StatusAsync("Running");
        await newer.AskAsync();
        await older.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", true, false);
        // A second live run settles nothing: the working one is neither ended nor asked to give way.
        runs[C] = 2;
        Assert.Equal(503, Assert.IsType<StatusCodeResult>(await older.StatusAsync("Failed")).StatusCode);
        await AssertStateAsync(db, "Running", true, false);
        runs.Remove(C);
        await newer.StatusAsync("Succeeded");
        runs.Remove(B);
        // Late once more, with nothing live that could have sent it.
        await older.StatusAsync("Failed");
        await AssertStateAsync(db, "Succeeded", false, true);

        // The routine went back to the older image.
        runs[C] = 2;
        var back = new Hub(db, runs, null, sender: C);
        await back.StatusAsync("Running");
        await AssertStateAsync(db, "Running", false, false);
        await older.StatusAsync("Succeeded");
        await AssertStateAsync(db, "Running", false, false);
        await back.StatusAsync("Failed");
        await AssertStateAsync(db, "Failed", false, true);
    }

    [PostgreSqlFact]
    public async Task ARunStartedByHand_CountsWhileNoScheduledOneIsLive()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns { [A] = 0 };
        runs.Unlisted.Add(A);
        var hand = new Hub(db, runs, A);
        await hand.StatusAsync("Running");
        await AssertStateAsync(db, "Running", false, false);
        // The schedule comes round meanwhile. Its run is the newer one.
        runs[B] = 1;
        await new Hub(db, runs, B).StatusAsync("Running");
        await hand.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);
        Assert.Single(hand.Log);
        // The other way round it is asked to repeat, and counts once the scheduled one is over.
        await new Hub(db, runs, B).StatusAsync("Succeeded");
        runs[C] = 2; runs.Unlisted.Add(C);
        var second = new Hub(db, runs, C);
        Assert.Equal(503, Assert.IsType<StatusCodeResult>(await second.StatusAsync("Failed")).StatusCode);
        runs.Remove(B); runs.Remove(A);
        await second.StatusAsync("Failed");
        await AssertStateAsync(db, "Failed", false, true);
    }

    [PostgreSqlFact]
    public async Task AListedRun_TakesPriorityOverOneStartedByHand()
    {
        await using var db = await SceneAsync();
        // Started by hand and recorded; the scheduled one is live now but has not reported yet.
        var runs = new FakeRuns { [A] = 1 };
        runs.Unlisted.Add(A);
        var hand = new Hub(db, runs, A);
        await hand.StatusAsync("Running");
        runs[B] = 0;
        Assert.Equal(503, Assert.IsType<StatusCodeResult>(await hand.StatusAsync("Failed")).StatusCode);
        await AssertStateAsync(db, "Running", false, false);
        // Listed counts more than newer.
        var scheduled = new Hub(db, runs, B);
        await scheduled.StatusAsync("Running");
        await scheduled.AskAsync();
        Assert.Equal(503, Assert.IsType<StatusCodeResult>(await hand.StatusAsync("Failed")).StatusCode);
        await AssertStateAsync(db, "Running", true, false);
        await scheduled.StatusAsync("Succeeded");
        await AssertStateAsync(db, "Succeeded", false, true);
    }

    [PostgreSqlFact]
    public async Task ALateReportWithoutARun_IsNotTakenForTheRunThatJustBegan()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns { [B] = 1 };
        await new Hub(db, runs, B).StatusAsync("Succeeded");
        runs.Remove(B); runs[C] = 2;
        await new Hub(db, runs, null).StatusAsync("Failed");
        await AssertStateAsync(db, "Succeeded", false, true);
        await new Hub(db, runs, C).StatusAsync("Running");
        await AssertStateAsync(db, "Running", false, false);
    }

    [PostgreSqlFact]
    public async Task TwoJobsOfTheSameSecond_AreToldApart()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns { [A] = 0 };
        var first = new Hub(db, runs, A);
        await first.StatusAsync("Running");
        await first.StatusAsync("Succeeded");
        runs.Remove(A); runs[B] = 0;
        await new Hub(db, runs, B).StatusAsync("Running");
        await AssertStateAsync(db, "Running", false, false);

        // C was seen live before D was admitted, both from that second. It must not take D's place.
        runs.Remove(B); runs[C] = 0;
        var overtaken = new Hub(db, runs, C);
        runs.AfterLook = async () =>
        {
            runs.AfterLook = null; runs.Remove(C); runs[D] = 0;
            await new Hub(db, runs, D).StatusAsync("Running");
        };
        await overtaken.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);
        Assert.Contains("its run is not live", Assert.Single(overtaken.Log));
    }

    [PostgreSqlFact]
    public async Task ASilentCluster_DelaysOnlyARunTheHubDoesNotKnow()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns { Silent = true };
        var hub = new Hub(db, runs, A);
        Assert.Equal(503, Assert.IsType<StatusCodeResult>(await hub.StatusAsync("Running")).StatusCode);
        await AssertStateAsync(db, "Pending", false, false);

        runs.Silent = false; runs[A] = 0;
        Assert.IsType<NoContentResult>(await hub.StatusAsync("Running"));
        runs.Silent = true;
        Assert.IsType<NoContentResult>(await hub.StatusAsync("Succeeded"));
        await AssertStateAsync(db, "Succeeded", false, true);
    }

    [PostgreSqlFact]
    public async Task AnEffectThatFails_TakesTheStatusBackWithIt()
    {
        await using var db = await SceneAsync();
        var hub = new Hub(db, new FakeRuns { [A] = 0 }, A);
        await hub.StatusAsync("Running");
        await using (var conn = new Npgsql.NpgsqlConnection(db.Configuration.GetConnectionString("Postgres")))
        {
            await conn.OpenAsync();
            await using var drop = new Npgsql.NpgsqlCommand("ALTER TABLE chat_completions RENAME TO away", conn);
            await drop.ExecuteNonQueryAsync();
        }
        await Assert.ThrowsAsync<Npgsql.PostgresException>(() => hub.StatusAsync("Succeeded"));
        Assert.Equal("Running", (await db.Sessions.GetByIdAsync("s1"))!.Status);
        Assert.Empty(hub.Chat.Events);
    }

    private static async Task<PostgresSharingDatabase> SceneAsync()
    {
        var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var record = (await db.Sessions.GetByIdAsync("s1"))!;
        (record.Mode, record.Status) = (SessionMode.Scheduled, "Pending");
        await db.Sessions.UpsertAsync(record);
        await new ChatCompletions(db.Configuration).InitializeAsync();
        await new PostgresSessionInterruptionStore(db.Configuration).InitializeAsync();
        return db;
    }

    private static async Task AssertStateAsync(PostgresSharingDatabase db, string status, bool asks, bool completed)
    {
        var after = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.Equal((status, asks, completed),
            (after.Status, after.QuestionPending, await new ChatCompletions(db.Configuration).TrackedAsync("s1", default)));
    }

    /// <summary>The live runs, each with the minute its Job was created. What follows from them is decided by the real rule.</summary>
    private sealed class FakeRuns : Dictionary<string, int>, IScheduledRuns
    {
        public bool Silent;
        public Func<Task>? AfterLook;
        public readonly HashSet<string> Unlisted = [];
        public async Task<ScheduledRun?> FindAsync(string sessionId, string? runUid, System.Net.IPAddress? sender, CancellationToken ct = default)
        {
            if (Silent) throw new HttpRequestException("no answer");
            var found = KubernetesScheduledRuns.Choose(this.Select(run =>
                new ScheduledRun(run.Key, new DateTime(2026, 1, 1, 8, run.Value, 0, DateTimeKind.Utc), !Unlisted.Contains(run.Key))).ToList(), runUid);
            if (runUid is null && !Address(found?.Uid).Equals(sender)) found = null;
            if (AfterLook is { } after) await after();
            return found;
        }
    }

    // Each run's pod has an address of its own; a report from no pod that is still there comes from another one.
    private static System.Net.IPAddress Address(string? run) => System.Net.IPAddress.Parse("10.0.0." + (run is null ? '9' : run[0]));

    private sealed class Hub : Microsoft.Extensions.Logging.ILogger<RunReports>
    {
        public readonly List<string> Log = [];
        IDisposable? Microsoft.Extensions.Logging.ILogger.BeginScope<TState>(TState state) => null;
        bool Microsoft.Extensions.Logging.ILogger.IsEnabled(Microsoft.Extensions.Logging.LogLevel level) => true;
        void Microsoft.Extensions.Logging.ILogger.Log<TState>(Microsoft.Extensions.Logging.LogLevel level, Microsoft.Extensions.Logging.EventId id, TState state,
            Exception? error, Func<TState, Exception?, string> text) => Log.Add(text(state, error));

        public TaskCompletionSource? HoldFinalStatus;
        public readonly TaskCompletionSource Holding = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Chat Chat { get; } = new();
        public Plain Webhook { get; } = new();
        public InternalController Controller { get; }

        public Hub(PostgresSharingDatabase db, IScheduledRuns runs, string? run, string? sender = null)
        {
            var store = DispatchProxy.Create<ISessionStore, StoreProxy>();
            ((StoreProxy)(object)store).Hub = this;
            ((StoreProxy)(object)store).Inner = new PostgresSessionStore(db.Configuration);
            var http = new DefaultHttpContext();
            http.Request.Headers["X-Agent-Token"] = store.GetByIdAsync("s1").GetAwaiter().GetResult()!.CallbackToken;
            http.Connection.RemoteIpAddress = Address(run ?? sender);
            if (run is not null) http.Request.Headers["X-Agent-Run"] = run;
            Controller = new InternalController(store, [Chat, Webhook], DispatchProxy.Create<ISessionService, ServiceProxy>(),
                null!, [], [], null!, null!, interruptions: new PostgresSessionInterruptionStore(db.Configuration),
                completions: new ChatCompletions(db.Configuration), runs: new RunReports(db.Configuration, runs, this))
            { ControllerContext = new ControllerContext { HttpContext = http } };
        }

        public Task AskAsync() => Controller.Notify("s1", new InternalController.NotifyBody("Which file?", "question"), default);
        public Task<IActionResult> StatusAsync(string status) => Controller.Status("s1", new InternalController.StatusBody(status), default);
    }

    private sealed class Plain : AgentHub.Api.Notifications.INotifier
    {
        public readonly List<string> Events = [];
        public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default) { Events.Add(eventType); return Task.CompletedTask; }
    }

    private sealed class Chat : ICompletionObserver
    {
        public bool Enabled => true;
        public string Platform => "slack";
        public Task CompleteAsync(SessionRecord session, string message, CancellationToken ct) => Task.CompletedTask;
        public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default) { Events.Add(eventType); return Task.CompletedTask; }
        public readonly List<string> Events = [];
    }

    // Holds the final report after its token was accepted and before its first write.
    public class StoreProxy : DispatchProxy
    {
        internal object Hub = null!; internal ISessionStore Inner = null!;
        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            var hub = (Hub)Hub;
            if (method!.Name == nameof(ISessionStore.GetTranscriptAsync) && hub.HoldFinalStatus is { } hold)
                return HeldAsync(hub, hold, method, args!);
            return method.Invoke(Inner, args);
        }
        private async Task<string?> HeldAsync(Hub hub, TaskCompletionSource hold, MethodInfo method, object?[] args)
        {
            hub.Holding.TrySetResult();
            await hold.Task;
            return await (Task<string?>)method.Invoke(Inner, args)!;
        }
    }

    public class ServiceProxy : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? method, object?[]? args) => method!.Name == nameof(ISessionService.MaskSessionSecretsAsync)
            ? Task.FromResult((string)args![1]!) : throw new NotSupportedException(method.Name);
    }
}
