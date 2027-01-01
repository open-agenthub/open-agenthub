using AgentHub.Api.Chat;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A message to a chat does not end with the request that reported it (#1116).</summary>
public class ChatDeliveriesTests
{
    private static ChatDeliveries Create(Lines? log = null) => new(log ?? new Lines());

    [Fact]
    public async Task OneAtATimeForASessionAndChat_InOrder_WhileOthersGoOn()
    {
        var deliveries = Create();
        var order = new List<int>();
        var gate = new TaskCompletionSource();
        var active = 0;
        for (var i = 0; i < 10; i++)
        {
            var number = i;
            Assert.True(deliveries.Enqueue("s1", "telegram", async _ =>
            {
                Assert.Equal(1, Interlocked.Increment(ref active));
                await gate.Task;
                order.Add(number);
                Interlocked.Decrement(ref active);
            }));
        }
        var other = new TaskCompletionSource();
        deliveries.Enqueue("s1", "slack", _ => { other.SetResult(); return Task.CompletedTask; });
        await other.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Empty(order);
        gate.SetResult();
        await deliveries.DrainAsync().WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(Enumerable.Range(0, 10), order);
    }

    /// <summary>The account is marked before its message goes out, so a message that ends with the request is lost.</summary>
    [Fact]
    public async Task AnAccountMessageWaitsForTheAnswerBeforeIt_AndOutlivesItsRequest()
    {
        var deliveries = Create();
        var chat = new AccountChat();
        var webhook = new Webhook();
        var gate = new TaskCompletionSource();
        deliveries.Enqueue("s1", nameof(AccountChat), async _ => { await gate.Task; chat.Told.Add("answer"); });
        using var request = new CancellationTokenSource();
        await new INotifier[] { chat, webhook }.SendAccountEventAsync([new SessionRecord { Id = "s1", Owner = "o", Title = "t", CallbackToken = "t" }],
            AccountEvents.Refused, "refused", request.Token, deliveries: deliveries).WaitAsync(TimeSpan.FromSeconds(5));
        await request.CancelAsync();
        Assert.Empty(chat.Told);
        gate.SetResult();
        await deliveries.DrainAsync().WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(["answer", "refused"], chat.Told);
        Assert.Equal(["refused"], webhook.Told);
    }

    private class Webhook : INotifier
    {
        public List<string> Told { get; } = [];
        public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default)
        {
            ct.ThrowIfCancellationRequested();
            Told.Add(message);
            return Task.CompletedTask;
        }
    }

    private sealed class AccountChat : Webhook, IAccountChat
    {
        public Task<bool> HasConversationAsync(SessionRecord session, CancellationToken ct) => Task.FromResult(true);
    }

    [Fact]
    public async Task AFailedDeliveryDoesNotHoldUpTheNext_NorDoesOneThatNeverEnds()
    {
        var deliveries = Create();
        deliveries.Limit = TimeSpan.FromMilliseconds(50);
        var reached = false;
        deliveries.Enqueue("s1", "telegram", _ => throw new InvalidOperationException());
        deliveries.Enqueue("s1", "telegram", ct => Task.Delay(Timeout.Infinite, ct));
        deliveries.Enqueue("s1", "telegram", _ => { reached = true; return Task.CompletedTask; });
        await deliveries.DrainAsync().WaitAsync(TimeSpan.FromSeconds(5));
        Assert.True(reached);
    }

    [Fact]
    public async Task OverTheBound_AMessageIsDroppedWithALineInTheLog()
    {
        var log = new Lines();
        var deliveries = Create(log);
        var gate = new TaskCompletionSource();
        var started = new TaskCompletionSource();
        var sent = 0;
        deliveries.Enqueue("s1", "telegram", async _ => { started.SetResult(); await gate.Task; });
        await started.Task;
        for (var i = 0; i < ChatDeliveries.MaxPerChat + 3; i++)
            Assert.True(deliveries.Enqueue("s1", "telegram", _ => { sent++; return Task.CompletedTask; }));
        Assert.Equal(3, log.All.Count(line => line.Contains("s1") && line.Contains("dropped")));
        gate.SetResult();
        await deliveries.DrainAsync().WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(ChatDeliveries.MaxPerChat, sent);
    }

    [Fact]
    public async Task AShutdownFinishesWhatIsRunning_AndTakesNothingNew()
    {
        var deliveries = Create();
        var sent = new List<string>();
        foreach (var text in new[] { "a", "b" })
            deliveries.Enqueue("s1", "telegram", async ct => { await Task.Delay(100, ct); sent.Add(text); });
        var stopping = deliveries.StopAsync(default);
        // The web server still answers requests while it stops.
        Assert.True(deliveries.Enqueue("s1", "telegram", async ct => { await Task.Delay(20, ct); sent.Add("c"); }));
        await stopping.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(["a", "b", "c"], sent);
        Assert.False(deliveries.Enqueue("s1", "telegram", _ => Task.CompletedTask));
    }

    [Fact]
    public async Task WhatAShutdownCannotFinish_SaysSoInTheChat_AndInTheLog()
    {
        var log = new Lines();
        var deliveries = Create(log);
        deliveries.FinishWithin = TimeSpan.FromMilliseconds(100);
        var sent = new List<string>();
        var first = new TaskCompletionSource();
        deliveries.Enqueue("s1", "telegram", ct => ChatFormatting.SendPartsAsync(["one", "two", "three"], _ => Task.FromResult(true),
            (i, text, _) => { sent.Add(text); first.TrySetResult(); return Task.FromResult(true); }, ct, paceMs: 60_000));
        deliveries.Enqueue("s1", "telegram", _ => { sent.Add("next message"); return Task.CompletedTask; });
        await first.Task;
        await deliveries.StopAsync(default).WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(["one", ChatFormatting.PartMissing], sent);
        Assert.Contains(log.All, line => line.Contains("s1") && line.Contains("was not sent"));
    }

    [Fact]
    public async Task TheEndIsCountedFromTheSignal_NotFromTheTurnOfThisService()
    {
        var lifetime = new Microsoft.Extensions.Hosting.Internal.ApplicationLifetime(
            Microsoft.Extensions.Logging.Abstractions.NullLogger<Microsoft.Extensions.Hosting.Internal.ApplicationLifetime>.Instance);
        var deliveries = new ChatDeliveries(new Lines(), lifetime) { FinishWithin = TimeSpan.FromMilliseconds(100) };
        await deliveries.StartAsync(default);
        var stopped = new TaskCompletionSource();
        deliveries.Enqueue("s1", "telegram", async ct =>
        {
            try { await Task.Delay(Timeout.Infinite, ct); } finally { stopped.SetResult(); }
        });
        lifetime.StopApplication();
        await stopped.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await deliveries.StopAsync(new CancellationToken(true));
    }

    [Theory]
    [InlineData(0, new[] { "one" })]
    [InlineData(1, new[] { "one", "two", ChatFormatting.PartMissing })]
    [InlineData(2, new[] { "one", "two", "three", ChatFormatting.PartMissing })]
    public async Task APartThatDoesNotArrive_EndsTheMessageWithAHint(int failing, string[] expected)
    {
        var tried = new List<string>();
        Assert.False(await ChatFormatting.SendPartsAsync(["one", "two", "three"], _ => Task.FromResult(true),
            (i, text, _) => { tried.Add(text); return Task.FromResult(i != failing || text == ChatFormatting.PartMissing); }, default, paceMs: 0));
        Assert.Equal(expected, tried);
    }

    [Fact]
    public async Task ADeletedSessionOrAnotherChat_EndsTheMessageWithoutAWord()
    {
        var tried = new List<string>();
        Assert.False(await ChatFormatting.SendPartsAsync(["one", "two", "three"], _ => Task.FromResult(tried.Count < 2),
            (_, text, _) => { tried.Add(text); return Task.FromResult(true); }, default, paceMs: 0));
        Assert.Equal(["one", "two"], tried);
    }

    private sealed class Lines : ILogger<ChatDeliveries>
    {
        public readonly List<string> All = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => true;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? error, Func<TState, Exception?, string> text)
        { lock (All) All.Add(text(state, error)); }
    }
}
