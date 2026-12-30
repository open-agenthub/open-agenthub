using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public class ChatFollowUpTests
{
    [Theory]
    [InlineData(SessionMode.Autonomous, "Succeeded", true)]
    [InlineData(SessionMode.Autonomous, "Failed", true)]
    [InlineData(SessionMode.Autonomous, "Paused", false)]
    [InlineData(SessionMode.Autonomous, "Running", false)]
    [InlineData(SessionMode.Scheduled, "Scheduled", false)]
    [InlineData(SessionMode.Scheduled, "Succeeded", true)]
    [InlineData(SessionMode.Interactive, "Failed", false)]
    public void OnlyFinishedRunsCanStartFromChat(SessionMode mode, string phase, bool expected)
    {
        var session = new SessionInfo { Id = "s", Owner = "alice", Title = "Task", Mode = mode, Phase = phase };
        Assert.Equal(expected, ChatFollowUps.Qualifies(session));
    }

    [Theory]
    [InlineData("private", "12")]
    [InlineData("group", null)]
    [InlineData("supergroup", null)]
    public void AGroupMemberIsNotAPrivateSender(string kind, string? expected)
    {
        var update = TelegramUpdate.Parse($$$"""
            {"message":{"chat":{"id":12,"type":"{{{kind}}}"},"from":{"id":12},"text":"Continue"}}
            """);
        Assert.NotNull(update);
        Assert.Equal(expected, update.PrivateSender);
    }

    [Fact]
    public async Task AProjectDeletedMeanwhile_IsSaidInTheChat()
    {
        var record = new SessionRecord { Id = "s", Owner = "alice", CallbackToken = "t", Mode = SessionMode.Autonomous, Status = "Succeeded" };
        var followUps = new ChatFollowUps(
            RuntimeProofProxy.Make<ISessionService>((method, _) => method.Name == "ConvertSessionAsync"
                ? Task.FromException<SessionInfo>(new ProjectDeletingException()) : null),
            RuntimeProofProxy.Make<ISessionStore>((method, _) => method.Name switch
            {
                "GetAsync" => Task.FromResult<SessionRecord?>(record),
                "ListAsync" => Task.FromResult<IReadOnlyList<SessionRecord>>([record]),
                _ => null
            }),
            RuntimeProofProxy.Make<ISessionExpiryLock>((_, _) => Task.FromResult<IAsyncDisposable?>(new MemoryStream())),
            null!, null!, new ConfigurationBuilder().Build(), NullLogger<ChatFollowUps>.Instance, null!);
        var said = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        await followUps.StartAsync(default);
        await followUps.EnqueueAsync(new() { Id = "s", Owner = "alice", Title = "Task", Mode = SessionMode.Autonomous, Phase = "Succeeded" }, "telegram",
            "Continue", _ => Task.FromResult(true), (text, _) => { said.TrySetResult(text); return Task.CompletedTask; }, default);

        Assert.Contains("project of this session was just deleted", await said.Task.WaitAsync(TimeSpan.FromSeconds(10)));
        await followUps.StopAsync(default);
    }

    [PostgreSqlFact]
    public async Task ScheduleBurstReusesOnlyALiveCopyAcrossReplicas()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "source");
        await db.AddSessionAsync("alice", "copy");
        var first = new ChatCompletions(db.Configuration);
        var second = new ChatCompletions(db.Configuration);
        await first.InitializeAsync();
        Assert.Null(await second.RecentCopyAsync("source", default));
        await first.RememberCopyAsync("source", "copy", default);
        Assert.Equal("copy", await second.RecentCopyAsync("source", default));
        await db.Sessions.DeleteAsync("copy");
        Assert.Null(await first.RecentCopyAsync("source", default));
    }
}
