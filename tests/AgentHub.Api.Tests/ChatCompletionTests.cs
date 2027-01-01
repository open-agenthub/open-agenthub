using AgentHub.Api.Chat;
using AgentHub.Api.Models;
using Xunit;

namespace AgentHub.Api.Tests;

public class ChatCompletionTests
{
    [Fact]
    public void SummaryTakesLastNonemptyLineAndKeepsSurrogatePairsIntact()
    {
        Assert.Equal("finish", ChatCompletions.Line("start\n  finish \r\n\n"));
        Assert.Equal(new string('x', 198) + "…", ChatCompletions.Line(new string('x', 198) + "🚀more"));
    }

    [PostgreSqlFact]
    public async Task OnlyAnUnansweredChannelCanClaimOnceAcrossReplicas()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        var other = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Interactive;
        foreach (var platform in new[] { "telegram", "slack" })
        {
            await store.BeginAsync("s1", "alice", platform, default);
            await other.QueueAsync(session, platform, "first", default);
        }
        await other.AnsweredAsync(session, "telegram", default);
        await store.QueueAsync(session, "telegram", "late", default);
        await store.QueueAsync(session, "slack", "last", default);
        Assert.Null(await other.ClaimAsync(default));
        await Task.Delay(3100);
        var claims = await Task.WhenAll(store.ClaimAsync(default), other.ClaimAsync(default));
        Assert.Equal(("s1", "alice", "slack", "last"), Assert.Single(claims, c => c.HasValue)!.Value);
        await store.ResetAsync("s1", false, default);
        Assert.False(await other.TrackedAsync("s1", default));
    }

    // #1105: what the agent says after the answer it already reported for the same message.
    [PostgreSqlFact]
    public async Task AnAddedNoticeJoinsAWaitingOne_AndIsSentOnceAfterASentOne_OnlyWhereAskedFor()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Interactive;
        async Task<string?> DueAsync()
        {
            await db.ExecuteAsync("UPDATE chat_completions SET due=now() WHERE due IS NOT NULL");
            return (await store.ClaimAsync(default))?.Text;
        }
        await store.QueueAsync(session, "telegram", "nobody asked", default, added: true);
        Assert.Null(await DueAsync());

        await store.BeginAsync("s1", "alice", "telegram", default);
        await store.QueueAsync(session, "telegram", "answer", default);
        await store.QueueAsync(session, "telegram", "question", default, added: true);
        await store.QueueAsync(session, "slack", "question", default, added: true);
        // A hook that reports twice, before the notice left and after it.
        await store.QueueAsync(session, "telegram", "question", default, added: true);
        Assert.Equal("answer\n\nquestion", await DueAsync());
        await store.QueueAsync(session, "telegram", "question", default, added: true);
        Assert.Null(await DueAsync());

        await store.QueueAsync(session, "telegram", "late plain idle", default);
        Assert.Null(await DueAsync());
        await store.QueueAsync(session, "telegram", "error", default, added: true);
        Assert.Equal("error", await DueAsync());
        Assert.Null(await DueAsync());

        // The next turn comes from the web: its prompt ends the tracking, and nothing revives the old message.
        await store.ResetAsync("s1", false, default);
        await store.QueueAsync(session, "telegram", "web answer", default, added: true);
        Assert.Null(await DueAsync());
        Assert.False(await store.TrackedAsync("s1", default));
        // The same text is a new one for the next message.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await store.QueueAsync(session, "telegram", "error", default, added: true);
        Assert.Equal("error", await DueAsync());
    }
}
