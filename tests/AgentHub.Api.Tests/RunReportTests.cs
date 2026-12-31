using System.Reflection;
using AgentHub.Api.Chat;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A scheduled session has one record for all its runs (#974). Two hubs, each with its own stores, on one
/// PostgreSQL: the first still handles the final report of a run when the next one begins at the second.</summary>
public class RunReportTests
{
    [PostgreSqlFact]
    public async Task AFinalReportHeldAcrossTheNextRun_LeavesThatRunAlone()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var record = (await db.Sessions.GetByIdAsync("s1"))!;
        record.Mode = SessionMode.Scheduled;
        await db.Sessions.UpsertAsync(record);
        var first = new Hub(db); var second = new Hub(db);
        await first.Completions.InitializeAsync();

        await first.StatusAsync("Running");
        first.HoldFinalStatus = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = first.StatusAsync("Succeeded");
        await first.Holding.Task.WaitAsync(TimeSpan.FromSeconds(5));

        await second.StatusAsync("Running");
        await second.Controller.Notify("s1", new InternalController.NotifyBody("Which file?", "question"), default);
        first.HoldFinalStatus.SetResult();
        await held;

        var after = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.Equal(("Running", true, false),
            (after.Status, after.QuestionPending, await second.Completions.TrackedAsync("s1", default)));
    }

    private sealed class Hub
    {
        public TaskCompletionSource? HoldFinalStatus;
        public readonly TaskCompletionSource Holding = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public ChatCompletions Completions { get; }
        public InternalController Controller { get; }

        public Hub(PostgresSharingDatabase db)
        {
            Completions = new ChatCompletions(db.Configuration);
            var store = DispatchProxy.Create<ISessionStore, StoreProxy>();
            ((StoreProxy)(object)store).Hub = this;
            ((StoreProxy)(object)store).Inner = new PostgresSessionStore(db.Configuration);
            var http = new DefaultHttpContext();
            http.Request.Headers["X-Agent-Token"] = store.GetByIdAsync("s1").GetAwaiter().GetResult()!.CallbackToken;
            Controller = new InternalController(store, [new Chat()], DispatchProxy.Create<ISessionService, ServiceProxy>(),
                null!, [], [], null!, null!, completions: Completions)
            { ControllerContext = new ControllerContext { HttpContext = http } };
        }

        public Task<IActionResult> StatusAsync(string status) => Controller.Status("s1", new InternalController.StatusBody(status), default);
    }

    private sealed class Chat : ICompletionObserver
    {
        public bool Enabled => true;
        public string Platform => "slack";
        public Task CompleteAsync(SessionRecord session, string message, CancellationToken ct) => Task.CompletedTask;
        public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default) => Task.CompletedTask;
    }

    // Holds the final report after its token was accepted and before its first write.
    public class StoreProxy : DispatchProxy
    {
        internal object Hub = null!; internal ISessionStore Inner = null!;
        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            var hub = (Hub)Hub;
            if (method!.Name == nameof(ISessionStore.UpdateStatusAsync) && args![1] is "Succeeded" && hub.HoldFinalStatus is { } hold)
                return HeldAsync(hub, hold, method, args);
            return method.Invoke(Inner, args);
        }
        private async Task HeldAsync(Hub hub, TaskCompletionSource hold, MethodInfo method, object?[] args)
        {
            hub.Holding.TrySetResult();
            await hold.Task;
            await (Task)method.Invoke(Inner, args)!;
        }
    }

    public class ServiceProxy : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? method, object?[]? args) => method!.Name == nameof(ISessionService.MaskSessionSecretsAsync)
            ? Task.FromResult((string)args![1]!) : throw new NotSupportedException(method.Name);
    }
}
