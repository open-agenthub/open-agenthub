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
    private const string A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222";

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
    }

    [PostgreSqlFact]
    public async Task ADelayedFirstReportOfAnOlderRun_IsDropped()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns { [B] = 1 };
        await new Hub(db, runs, B).StatusAsync("Running");
        // Still live by some error, but older than the recorded run.
        runs[A] = 0;
        await new Hub(db, runs, A).StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);
        // Not a run of the schedule: a Job made by hand is not live here.
        await new Hub(db, runs, "by-hand").StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);
    }

    [PostgreSqlFact]
    public async Task AReportWithoutARun_CountsWhileNoNewerRunIsLive()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns();
        var older = new Hub(db, runs, null);
        await older.StatusAsync("Running");
        await older.StatusAsync("Succeeded");
        await AssertStateAsync(db, "Succeeded", false, true);

        runs[B] = 1;
        await new Hub(db, runs, B).StatusAsync("Running");
        await older.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);

        // Run B was killed without a report, and the routine went back to the older image.
        runs.Remove(B);
        await older.StatusAsync("Running");
        await older.StatusAsync("Failed");
        await AssertStateAsync(db, "Failed", false, true);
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

    /// <summary>The live runs, each with the minute its Job was created.</summary>
    private sealed class FakeRuns : Dictionary<string, int>, IScheduledRuns
    {
        public bool Silent;
        public Task<DateTime?> LiveSinceAsync(string sessionId, string runUid, CancellationToken ct = default) => Silent
            ? throw new HttpRequestException("no answer")
            : Task.FromResult<DateTime?>(TryGetValue(runUid, out var minute) ? new DateTime(2026, 1, 1, 8, minute, 0, DateTimeKind.Utc) : null);
    }

    private sealed class Hub
    {
        public TaskCompletionSource? HoldFinalStatus;
        public readonly TaskCompletionSource Holding = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Chat Chat { get; } = new();
        public InternalController Controller { get; }

        public Hub(PostgresSharingDatabase db, IScheduledRuns runs, string? run)
        {
            var store = DispatchProxy.Create<ISessionStore, StoreProxy>();
            ((StoreProxy)(object)store).Hub = this;
            ((StoreProxy)(object)store).Inner = new PostgresSessionStore(db.Configuration);
            var http = new DefaultHttpContext();
            http.Request.Headers["X-Agent-Token"] = store.GetByIdAsync("s1").GetAwaiter().GetResult()!.CallbackToken;
            if (run is not null) http.Request.Headers["X-Agent-Run"] = run;
            Controller = new InternalController(store, [Chat], DispatchProxy.Create<ISessionService, ServiceProxy>(),
                null!, [], [], null!, null!, interruptions: new PostgresSessionInterruptionStore(db.Configuration),
                completions: new ChatCompletions(db.Configuration), runs: new RunReports(db.Configuration, runs))
            { ControllerContext = new ControllerContext { HttpContext = http } };
        }

        public Task AskAsync() => Controller.Notify("s1", new InternalController.NotifyBody("Which file?", "question"), default);
        public Task<IActionResult> StatusAsync(string status) => Controller.Status("s1", new InternalController.StatusBody(status), default);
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
