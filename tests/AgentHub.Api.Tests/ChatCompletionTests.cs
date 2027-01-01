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
        await other.AnsweredAsync(session, "telegram", (await store.PromptsAsync("s1", default))["telegram"], default);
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

    // #1116: a report is delivered after it was accepted, and a person can write in between.
    [PostgreSqlTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AReportAnswersThePromptThatWasOpenThen_AndNoLaterOne(bool answerIsQueuedFirst)
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Interactive;
        async Task<Guid?> OpenAsync() => (await store.PromptsAsync("s1", default)).TryGetValue("telegram", out var prompt) ? prompt : null;
        async Task<string?> SentAsync()
        {
            await db.ExecuteAsync("UPDATE chat_completions SET due=now() WHERE due IS NOT NULL");
            return (await store.ClaimAsync(default))?.Text;
        }
        // An answer from the web waits for its delivery. Nobody asked from chat.
        var web = await OpenAsync();
        Assert.Null(web);
        await store.BeginAsync("s1", "alice", "telegram", default);
        var first = await OpenAsync();
        Assert.NotNull(first);
        if (answerIsQueuedFirst) await store.QueueAsync(session, "telegram", "the answer", default);
        await store.AnsweredAsync(session, "telegram", web, default);
        if (!answerIsQueuedFirst) await store.QueueAsync(session, "telegram", "the answer", default);
        Assert.Equal("the answer", await SentAsync());

        // The same with a question that answered the first prompt and is delivered during the second.
        await store.BeginAsync("s1", "alice", "telegram", default);
        var second = await OpenAsync();
        Assert.NotEqual(first, second);
        if (answerIsQueuedFirst) await store.QueueAsync(session, "telegram", "the second answer", default);
        await store.AnsweredAsync(session, "telegram", first, default);
        if (!answerIsQueuedFirst) await store.QueueAsync(session, "telegram", "the second answer", default);
        Assert.Equal("the second answer", await SentAsync());

        // Delivered in time, it does answer its prompt.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await store.AnsweredAsync(session, "telegram", await OpenAsync(), default);
        await store.QueueAsync(session, "telegram", "late", default);
        Assert.Null(await SentAsync());

        // A row that an older hub wrote names no prompt and counts as one.
        await store.BeginAsync("s1", "alice", "telegram", default);
        await db.ExecuteAsync("UPDATE chat_completions SET prompt=NULL");
        await store.AnsweredAsync(session, "telegram", await OpenAsync(), default);
        await store.QueueAsync(session, "telegram", "late", default);
        Assert.Null(await SentAsync());

        // The message of an unattended run, as before; but not onto a prompt that came later.
        await store.ResetAsync("s1", true, default);
        session.Mode = SessionMode.Autonomous;
        await store.AnsweredAsync(session, "telegram", null, default);
        Assert.NotNull(await OpenAsync());
        await store.BeginAsync("s1", "alice", "telegram", default);
        await store.AnsweredAsync(session, "telegram", null, default);
        session.Mode = SessionMode.Interactive;
        await store.QueueAsync(session, "telegram", "after the conversion", default);
        Assert.Equal("after the conversion", await SentAsync());
    }

    public record PromptCase(string Prompt, string Text, string Key);

    [Fact]
    public void APromptHasTheSameKeyAsInTheRuntime()
    {
        var cases = System.Text.Json.JsonSerializer.Deserialize<PromptCase[]>(
            File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "prompt-keys.json")), System.Text.Json.JsonSerializerOptions.Web)!;
        Assert.NotEmpty(cases);
        Assert.All(cases, c => Assert.Equal((c.Text, c.Key), (ChatPromptKey.Text(c.Prompt), ChatPromptKey.For(c.Prompt, "callback-token"))));
    }

    // #1121: Claude runs a message that arrives late in a turn as the next turn.
    [PostgreSqlFact]
    public async Task TheEndOfATurnIsNoAnswerToAPromptThatHadNotStarted()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Interactive;
        string Key(string text) => ChatPromptKey.For(text, session.CallbackToken);
        Task Write(string text) => store.BeginAsync("s1", "alice", "telegram", default, text);
        Task End(string answer, string turn, params string[] waiting) =>
            store.QueueAsync(session, "telegram", answer, default, new(turn, false, waiting.Select(Key).ToArray()));
        async Task<string?> SentAsync()
        {
            await db.ExecuteAsync("UPDATE chat_completions SET due=now() WHERE due IS NOT NULL");
            return (await store.ClaimAsync(default))?.Text;
        }
        // A turn from the web ends while the message waits. The answer comes any time later.
        await Write("And the tests?");
        await End("web answer", "t1", "And the tests?");
        Assert.Null(await SentAsync());
        await End("the tests pass", "t2");
        Assert.Equal("the tests pass", await SentAsync());
        await End("next web answer", "t3");
        Assert.Null(await SentAsync());

        // The message from chat is running, and what waits was typed in the web.
        await Write("And the tests?");
        await End("the tests pass", "t4", "something else");
        Assert.Equal("the tests pass", await SentAsync());

        // Two messages from chat: the first is running, the second waits. Each gets its answer, also in a hurry.
        foreach (var hurry in new[] { false, true })
            foreach (var second in new[] { "And the docs?", "And the tests?" })
            {
                await Write("And the tests?");
                await Write(second);
                await End("the tests pass", "t5", second);
                if (!hurry) Assert.Equal("the tests pass", await SentAsync());
                await End("the docs are ready", "t6");
                Assert.Equal(hurry ? "the tests pass\n\nthe docs are ready" : "the docs are ready", await SentAsync());
                await End("web answer", "t7");
                Assert.Null(await SentAsync());
            }

        // Both wait behind a turn from the web, and the CLI takes both as one turn.
        await Write("And the tests?");
        await Write("And the docs?");
        await End("web answer", "t8", "And the tests?", "And the docs?");
        Assert.Null(await SentAsync());
        await End("both are ready", "t9");
        Assert.Equal("both are ready", await SentAsync());

        // Many messages, and one whose text the hub did not note.
        for (var i = 0; i < 25; i++) await Write("message " + i);
        await End("web answer", "t10", Enumerable.Range(16, 9).Select(i => "message " + i).ToArray());
        Assert.Equal("web answer", await SentAsync());
        await End("all done", "t11");
        Assert.Equal("all done", await SentAsync());
        await store.BeginAsync("s1", "alice", "telegram", default);
        await End("an answer", "t12", "something else");
        Assert.Equal("an answer", await SentAsync());
    }
}
