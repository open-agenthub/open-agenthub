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

    // #1105: what the agent says after the answer its turn already reported.
    [PostgreSqlFact]
    public async Task AnAdditionBelongsToTheTurnItWasMadeIn()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Interactive;
        Task Answer(string text, string? turn) => store.QueueAsync(session, "telegram", text, default, new(turn, false));
        Task Add(string text, string? turn) => store.QueueAsync(session, "telegram", text, default, new(turn, true));
        async Task<string?> SentAsync()
        {
            await db.ExecuteAsync("UPDATE chat_completions SET due=now() WHERE due IS NOT NULL");
            return (await store.ClaimAsync(default))?.Text;
        }
        await Add("nobody asked from chat", "t1");
        Assert.Null(await SentAsync());

        // Repeated while the notice waits, and after it left.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await Answer("answer", "t1");
        await Add("question", "t1");
        await Add("question", "t1");
        Assert.Equal("answer\n\nquestion", await SentAsync());
        await Add("question", "t1");
        Assert.Null(await SentAsync());

        // A second addition, and again the first one.
        await Add("error", "t1");
        await Add("question", "t1");
        Assert.Equal("error", await SentAsync());
        await Add("error", "t1");
        await Answer("plain end", "t1");
        Assert.Null(await SentAsync());

        // A turn from the web whose start was not reported: the row is still there, and belongs to another turn.
        Assert.True(await store.TrackedAsync("s1", default));
        await Add("web answer", "t2");
        await Add("no turn named", null);
        Assert.Null(await SentAsync());

        // Cursor reports no prompt at all: every later turn finds the row of the old message.
        foreach (var turn in new[] { "t3", "t4", "t5" })
        {
            await Answer("answer of " + turn, turn);
            await Add("continuation of " + turn, turn);
            Assert.Null(await SentAsync());
        }

        // One side names no turn: nothing is added to a sent notice, and a waiting one is not replaced.
        foreach (var (first, second) in new[] { (null, "t1"), ("t1", null), ((string?)null, (string?)null) })
        {
            await store.BeginAsync("s1", "alice", "telegram", default);
            await Answer("old answer", first);
            await Add("quick question", second);
            await Add("quick question", second);
            Assert.Equal("old answer\n\nquick question", await SentAsync());
            await Add("late question", null);
            await Add("late question", "t9");
            Assert.Null(await SentAsync());
        }
        await store.BeginAsync("s1", "alice", "telegram", default);
        await Answer("old answer", null);
        Assert.Equal("old answer", await SentAsync());
        await Add("question", "t1");
        await Add("question", null);
        Assert.Null(await SentAsync());

        // A person wrote from chat into the running turn: the first text after that is the answer.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await Add("question", "t1");
        Assert.Equal("question", await SentAsync());
    }

    [PostgreSqlFact]
    public async Task WhileANoticeWaits_EveryTurnJoinsIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Interactive;
        Task Answer(string text, string? turn) => store.QueueAsync(session, "telegram", text, default, new(turn, false));
        Task Add(string text, string? turn) => store.QueueAsync(session, "telegram", text, default, new(turn, true));
        async Task<string?> SentAsync()
        {
            await db.ExecuteAsync("UPDATE chat_completions SET due=now() WHERE due IS NOT NULL");
            return (await store.ClaimAsync(default))?.Text;
        }
        // The next turn comes from the web and its start was not reported. The answer to the person stays.
        foreach (var plainFirst in new[] { false, true })
        {
            await store.BeginAsync("s1", "alice", "telegram", default);
            await Answer("answer", "t1");
            if (plainFirst) await Answer("web answer", "t2");
            await Add("web addition", "t2");
            // Repeats of both turns.
            await Answer("answer", "t1");
            await Add("web addition", "t2");
            Assert.Equal(plainFirst ? "answer\n\nweb answer\n\nweb addition" : "answer\n\nweb addition", await SentAsync());
            // The row names the later turn now.
            await Answer("answer", "t1");
            await Answer("another web answer", "t2");
            await Add("late for t1", "t1");
            Assert.Null(await SentAsync());
            await Add("question", "t2");
            Assert.Equal("question", await SentAsync());
        }

        // A person writes while a turn from the web is running: its end comes first, then their answer.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await Answer("end of the web turn", "t1");
        await Answer("answer to the person", "t2");
        Assert.Equal("end of the web turn\n\nanswer to the person", await SentAsync());

        // Two turns can say the same.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await Answer("Done.", "t1");
        await Answer("Done.", "t2");
        await Answer("Done.", "t1");
        Assert.Equal("Done.\n\nDone.", await SentAsync());

        // An addition that arrives before the answer it belongs to.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await Add("question", "t1");
        await Answer("answer", "t1");
        Assert.Equal("question\n\nanswer", await SentAsync());

        // One side names no turn: a plain notice replaces, as it always did.
        foreach (var (first, second) in new[] { (null, "t1"), ("t1", null), ((string?)null, (string?)null) })
        {
            await store.BeginAsync("s1", "alice", "telegram", default);
            await Answer("first stop", first);
            await Answer("second stop", second);
            Assert.Equal("second stop", await SentAsync());
        }

        // The answer itself reported twice, before and after an addition and after it left.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await Answer("answer", "t1");
        await Answer("answer", "t1");
        await Add("question", "t1");
        await Answer("answer", "t1");
        await Add("question", "t1");
        Assert.Equal("answer\n\nquestion", await SentAsync());
        await Answer("answer", "t1");
        await Add("answer", "t1");
        Assert.Null(await SentAsync());

        // A new prompt from chat is open for every turn again.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await Answer("web answer", "t2");
        Assert.Equal("web answer", await SentAsync());
    }
}
