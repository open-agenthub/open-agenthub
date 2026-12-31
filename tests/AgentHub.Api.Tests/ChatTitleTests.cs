using System.Net;
using AgentHub.Api.Chat;
using AgentHub.Api.Models;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Session titles in chats: prepared for every relay, kept for a short time, and never in the way of a message.</summary>
public class ChatTitleTests
{
    private const string Value = "example-value-0123456789";
    private static readonly Func<string, string> Mask = text => text.Replace(Value, "[secret:TOKEN]");

    [Fact]
    public async Task WithoutAPreparedTitle_PeopleSeeTheShortId()
    {
        var sessions = new SecretRequestFlowTests.Sessions { Value = Value };
        var titles = new ChatTitles(() => sessions);
        Assert.Equal("Deploy [secret:TOKEN] (#abcd)", ChatFormatting.SessionLabel("abcdef", await titles.ForChatAsync("alice", $"Deploy {Value}")));
        sessions.CopiesUnreadable = true;
        var none = await titles.ForChatAsync("alice", $"Deploy {Value}");
        Assert.Equal(("#abcd", "#abcd"), (ChatFormatting.SessionLabel("abcdef", none), none.Or("abcdef")));
        Assert.Equal(default, await titles.ForChatAsync("alice", null));
        Assert.Equal("#abcd", ChatFormatting.SessionLabel("abcdef", default));
    }

    [Fact]
    public async Task AMaskIsReadOnce_KeptForAMinute_AndForgottenOnRequest()
    {
        var clock = new GitOAuthRefreshTests.ManualTime(DateTimeOffset.UnixEpoch);
        var masks = new OwnerMasks(clock);
        var reads = 0;
        var gate = new TaskCompletionSource();
        async Task<Func<string, string>> Read(CancellationToken _) { Interlocked.Increment(ref reads); await gate.Task; return Mask; }
        var many = Enumerable.Range(0, 20).Select(_ => masks.GetAsync("alice", Read, default)).ToList();
        // One caller that gives up does not end the read for the others.
        using var gone = new CancellationTokenSource();
        var left = masks.GetAsync("alice", Read, gone.Token);
        gone.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => left);
        gate.SetResult();
        await Task.WhenAll(many);
        Assert.Equal(1, reads);

        clock.Now += OwnerMasks.Kept - TimeSpan.FromSeconds(1);
        await masks.GetAsync("alice", Read, default);
        Assert.Equal(1, reads);
        await masks.GetAsync("bob", Read, default);
        Assert.Equal(2, reads);
        clock.Now += TimeSpan.FromSeconds(1);
        await masks.GetAsync("alice", Read, default);
        Assert.Equal(3, reads);
        masks.Forget("alice");
        await masks.GetAsync("alice", Read, default);
        Assert.Equal(4, reads);
    }

    [Fact]
    public async Task ARead_ThatAWriteOvertakes_IsNotKept()
    {
        var masks = new OwnerMasks();
        var gate = new TaskCompletionSource();
        var before = masks.GetAsync("alice", async _ => { await gate.Task; return text => text; }, default);
        masks.Forget("alice");
        var after = await masks.GetAsync("alice", _ => Task.FromResult(Mask), default);
        gate.SetResult();
        await before;
        Assert.Equal("[secret:TOKEN]", after(Value));
        Assert.Equal("[secret:TOKEN]", (await masks.GetAsync("alice", _ => throw new InvalidOperationException(), default))(Value));
    }

    [Fact]
    public async Task AFailedRead_IsNotRepeatedForAWhile()
    {
        var clock = new GitOAuthRefreshTests.ManualTime(DateTimeOffset.UnixEpoch);
        var masks = new OwnerMasks(clock);
        var reads = 0;
        Task<Func<string, string>> Read(CancellationToken _) { reads++; throw new HttpRequestException(); }
        for (var i = 0; i < 5; i++) await Assert.ThrowsAsync<HttpRequestException>(() => masks.GetAsync("alice", Read, default));
        Assert.Equal(1, reads);
        clock.Now += OwnerMasks.Pause;
        await Assert.ThrowsAsync<HttpRequestException>(() => masks.GetAsync("alice", Read, default));
        Assert.Equal(2, reads);
        // A cluster that hangs costs two seconds, once.
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => masks.GetAsync("carol", _ => new TaskCompletionSource<Func<string, string>>().Task, default));
    }

    [Fact]
    public async Task TheWebhookGetsThePreparedTitle()
    {
        var seen = new Webhook();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["N8n:WebhookUrl"] = "http://hook.example.com/" }).Build();
        var sessions = new SecretRequestFlowTests.Sessions { Value = Value };
        var notifier = new N8nNotifier(new HttpClient(seen), config, NullLogger<N8nNotifier>.Instance, new ChatTitles(() => sessions));
        await notifier.NotifyAsync(new SessionRecord { Id = "abcdef", Owner = "alice", Title = $"Deploy {Value}", CallbackToken = "t", Mode = SessionMode.Interactive }, "question", "Hello");
        Assert.Contains("Deploy [secret:TOKEN]", seen.Body);
        Assert.DoesNotContain(Value, seen.Body);
    }

    private sealed class Webhook : HttpMessageHandler
    {
        public string Body = "";
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Body = await request.Content!.ReadAsStringAsync(ct);
            return new(HttpStatusCode.OK);
        }
    }
}
