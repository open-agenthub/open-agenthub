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

    // #1150
    [PostgreSqlFact]
    public async Task AnEarlierResultIsClaimedOnceAcrossReplicas_AndAWebPromptStillDropsIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var stores = new[] { new ChatCompletions(db.Configuration), new ChatCompletions(db.Configuration) };
        await stores[0].InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Scheduled;
        foreach (var platform in new[] { "telegram", "slack" }) await stores[0].QueueAsync(session, platform, $"to {platform}", default);

        await Task.WhenAll(stores.Select(store => store.ResetAsync("s1", true, default)));
        await db.ExecuteAsync("UPDATE chat_earlier_results SET due=now()");
        var claims = await Task.WhenAll(Enumerable.Range(0, 8).Select(i => stores[i % 2].ClaimAsync(default)));
        // A claim that meets a row another one just takes finds nothing, and the worker asks again.
        var texts = claims.Append(await stores[0].ClaimAsync(default)).Append(await stores[1].ClaimAsync(default))
            .Where(claim => claim is not null).Select(claim => claim!.Value.Text).Order();
        Assert.Equal(["to slack", "to telegram"], texts);

        await stores[0].QueueAsync(session, "telegram", "seen in the web", default);
        await stores[0].ResetAsync("s1", false, default);
        Assert.Equal(0L, await db.ScalarAsync<long>("SELECT count(*) FROM chat_earlier_results"));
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
        Assert.Equal(("s1", "alice", "slack", "last", false), Assert.Single(claims, c => c.HasValue)!.Value);
        await store.ResetAsync("s1", false, default);
        Assert.False(await other.TrackedAsync("s1", default));
    }

    [PostgreSqlFact]
    public async Task AFailureIsStillOneAfterAnAdditionAndAfterANewRun()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        await db.AddSessionAsync("alice", "s2");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        foreach (var id in new[] { "s1", "s2" })
        {
            var session = (await db.Sessions.GetByIdAsync(id))!;
            session.Mode = SessionMode.Autonomous;
            await store.QueueAsync(session, "slack", "stopped with an error", default, new("turn", Failed: true));
            await store.QueueAsync(session, "slack", "an addition", default, new("turn", Added: true));
            // Another notice takes the place of this one, and with it whether it failed.
            await store.QueueAsync(session, "telegram", "failed", default, new(Failed: true));
            await store.QueueAsync(session, "telegram", "done", default);
        }
        await store.ResetAsync("s2", true, default);
        await Task.Delay(3100);
        var claims = new List<(string, string, bool)>();
        while (await store.ClaimAsync(default) is { } item) claims.Add((item.Id, item.Platform, item.Failed));
        Assert.Equal([("s1", "slack", true), ("s1", "telegram", false), ("s2", "slack", true), ("s2", "telegram", false)], claims.Order());

        // A hub of the version before knows no mark: what it writes into the same row later is a result.
        await using var source = Npgsql.NpgsqlDataSource.Create(db.Configuration["ConnectionStrings:Postgres"]!);
        await using var before = source.CreateCommand("UPDATE chat_completions SET notice='done', due=now() WHERE session_id='s1' AND platform='slack'");
        Assert.Equal(1, await before.ExecuteNonQueryAsync());
        Assert.Equal(("s1", "alice", "slack", "done", false), await store.ClaimAsync(default));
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

        // A third message arrives before the answer to the first was sent. Nothing of the three is lost.
        foreach (var hurry in new[] { false, true })
        {
            await Write("A");
            await Write("B");
            await End("answer to A", "t20", "B");
            await Write("C");
            if (!hurry) Assert.Equal("answer to A", await SentAsync());
            await End("answer to B", "t21", "C");
            if (!hurry) Assert.Equal("answer to B", await SentAsync());
            await End("answer to C", "t22");
            Assert.Equal(hurry ? "answer to A\n\nanswer to B\n\nanswer to C" : "answer to C", await SentAsync());
            await End("web answer", "t23");
            Assert.Null(await SentAsync());
        }

        // An answer that was not sent yet when the person writes again.
        await Write("A");
        await End("answer to A", "t24");
        await Write("B");
        Assert.Equal("answer to A", await SentAsync());
        await End("answer to B", "t25");
        Assert.Equal("answer to B", await SentAsync());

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

    // A message with a file starts with its path, and Claude does not say the text of such a prompt while it waits.
    [PostgreSqlFact]
    public async Task AMessageWithAFileStaysOpenUntilItHasStarted()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Interactive;
        const string hidden = ChatPromptKey.Hidden, photo = "/workspace/.agenthub/files/a/photo.png What is this?", report = "/workspace/.agenthub/files/b/report.pdf";
        string Key(string text) => ChatPromptKey.For(text, session.CallbackToken);
        Task Write(string text) => store.BeginAsync("s1", "alice", "slack", default, text);
        Task End(string answer, string turn, string[] waiting, params string[] started) =>
            store.QueueAsync(session, "slack", answer, default, new(turn, false, waiting, started.Select(Key).ToArray()));
        async Task<string?> SentAsync()
        {
            await db.ExecuteAsync("UPDATE chat_completions SET due=now() WHERE due IS NOT NULL");
            return (await store.ClaimAsync(default))?.Text;
        }
        // Behind a turn from the web.
        await Write(photo);
        await End("web answer", "t1", [hidden]);
        Assert.Null(await SentAsync());
        await End("a cat", "t2", []);
        Assert.Equal("a cat", await SentAsync());

        // Running, while somebody typed /compact in the web.
        await Write(photo);
        await End("a cat", "t3", [hidden], photo);
        Assert.Equal("a cat", await SentAsync());

        // A message without a file is never taken for a hidden one.
        await Write("And the tests?");
        await End("the tests pass", "t4", [hidden]);
        Assert.Equal("the tests pass", await SentAsync());

        // Two with files: the first is running. The second is reported as a prompt when it starts, before the answer to
        // the first was sent, and that takes neither away.
        await Write(photo);
        await Write(report);
        await End("a cat", "t5", [hidden], photo);
        await store.ResetAsync("s1", false, default);
        Assert.Equal("a cat", await SentAsync());
        await End("the report says", "t6", []);
        Assert.Equal("the report says", await SentAsync());

        // An agent that does not say which has started: the later one is the one that waits.
        await Write(photo);
        await Write(report);
        await End("a cat", "t7", [hidden]);
        Assert.Equal("a cat", await SentAsync());
        await End("the report says", "t8", []);
        Assert.Equal("the report says", await SentAsync());

        // The same path typed again: its earlier turn says nothing about this one.
        await Write(report);
        await End("first", "t30", []);
        Assert.Equal("first", await SentAsync());
        await Write(report);
        await End("web answer", "t31", [hidden]);
        Assert.Null(await SentAsync());
        await End("second", "t32", []);
        Assert.Equal("second", await SentAsync());
        // Twice at once, one running and one waiting.
        await Write(report);
        await Write(report);
        await End("first", "t33", [hidden], report);
        Assert.Equal("first", await SentAsync());
        await End("second", "t34", []);
        Assert.Equal("second", await SentAsync());

        // Both wait, and a text besides.
        await Write(photo);
        await Write("And the tests?");
        await Write(report);
        await End("web answer", "t9", [hidden, Key("And the tests?"), hidden]);
        Assert.Null(await SentAsync());
        await End("all three", "t10", []);
        Assert.Equal("all three", await SentAsync());

        // An ordinary prompt from the web still ends the tracking.
        await store.ResetAsync("s1", false, default);
        Assert.False(await store.TrackedAsync("s1", default));
    }

    [Fact]
    public void AReportKeepsOnlyEntriesOfTheRightShape() =>
        Assert.Equal(["/", new string('a', 32)], ChatPromptKey.Clean(["/", "", "x", new string('a', 32), new string('b', 33), null!]));

    /// <summary>
    /// A person in the chat and one in the web write at any moment, and the agent takes prompts as Claude does: into the
    /// running turn, or all that wait as the next one. Whatever the sequence, a message from chat gets the end of the turn
    /// that answered it, once, and the chat gets no other. The reports are what the runtime makes of that state
    /// (waiting-prompts.test.js runs the same kind of sequence against the rows of the transcript).
    /// </summary>
    [PostgreSqlFact]
    public async Task EveryMessageGetsTheEndOfTheTurnThatAnsweredIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: true);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Interactive;
        // Texts repeat. The ones of the two people differ: of two equal prompts nobody can say which one waits.
        string[] chat = ["ok", "And the tests?", "/files/a/photo.png What is this?", "/files/b/report.pdf"], web = ["go on", "/compact", "/files/c/web.png"];
        bool Hidden(string text) => text.StartsWith('/');
        string Key(string text) => ChatPromptKey.For(text, session.CallbackToken);
        for (var seed = 0; seed < 150; seed++)
        {
            var random = new Random(seed);
            var steps = new List<string>();
            List<(string Text, bool Chat)> queue = [], turn = [];
            await store.ResetAsync("s1", true, default);
            for (var step = 0; step < 14 || turn.Count > 0; step++)
            {
                // Towards the end only turns end, until nothing waits.
                var what = step < 14 ? random.Next(5) : 4;
                if (what < 3)
                {
                    var fromChat = what < 2;
                    var text = fromChat ? chat[random.Next(chat.Length)] : web[random.Next(web.Length)];
                    steps.Add($"{(fromChat ? "chat" : "web")}: {text}{(turn.Count == 0 ? " (starts)" : "")}");
                    if (fromChat) await store.BeginAsync("s1", "alice", "telegram", default, text);
                    (turn.Count == 0 ? turn : queue).Add((text, fromChat));
                }
                else if (what == 3)
                {
                    // The CLI takes what waits into the running turn.
                    steps.Add("taken in: " + queue.Count);
                    turn.AddRange(queue);
                    queue.Clear();
                }
                else if (turn.Count > 0)
                {
                    steps.Add($"end {step}, waiting {queue.Count}");
                    await store.QueueAsync(session, "telegram", $"end {step}", default, new($"t{step}", false,
                        queue.Select(p => Hidden(p.Text) ? ChatPromptKey.Hidden : Key(p.Text)).ToArray(),
                        queue.Any(p => Hidden(p.Text)) ? turn.Where(p => Hidden(p.Text)).Select(p => Key(p.Text)).ToArray() : []));
                    await db.ExecuteAsync("UPDATE chat_completions SET due=now() WHERE due IS NOT NULL");
                    var sent = (await store.ClaimAsync(default))?.Text;
                    Assert.True(sent == (turn.Any(p => p.Chat) ? $"end {step}" : null), $"seed {seed}: sent {sent ?? "nothing"} after\n" + string.Join("\n", steps));
                    turn = [.. queue];
                    queue.Clear();
                }
            }
        }
    }

    [PostgreSqlFact]
    public async Task AMessageTheAgentTakesAtTheThirdAttempt_IsOnePrompt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: true);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        Task<long> Open() => db.ScalarAsync<long>("SELECT cardinality(open)::bigint FROM chat_completions");
        await store.BeginAsync("s1", "alice", "telegram", default, "/files/a.png");
        foreach (var _ in new[] { 2, 3 }) await store.BeginAsync("s1", "alice", "telegram", default, "/files/a.png", again: true);
        Assert.Equal(1L, await Open());
        // Written twice is two prompts, and only the last one is the same attempt.
        await store.BeginAsync("s1", "alice", "telegram", default, "/files/a.png");
        await store.BeginAsync("s1", "alice", "telegram", default, "ok", again: true);
        Assert.Equal(3L, await Open());
        for (var i = 0; i < 20; i++) await store.BeginAsync("s1", "alice", "telegram", default, "message " + i);
        Assert.Equal(10L, await Open());
    }

    [PostgreSqlFact]
    public async Task AMessageIsNotedOnlyForTheSessionsOwner_AlsoDuringAHandover()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: true);
        await db.AddSessionAsync("alice", "s1");
        var store = new ChatCompletions(db.Configuration);
        await store.InitializeAsync();
        Assert.False(await store.BeginAsync("s1", "bob", "telegram", default, "ok"));
        Assert.False(await store.BeginAsync("gone", "alice", "telegram", default, "ok"));
        Assert.Equal(0L, await db.ScalarAsync<long>("SELECT count(*) FROM chat_completions"));

        // The switch has changed the owner and is not committed yet.
        await using var connection = new Npgsql.NpgsqlConnection(db.Configuration["ConnectionStrings:Postgres"]);
        await connection.OpenAsync();
        await using var tx = await connection.BeginTransactionAsync();
        await using (var move = new Npgsql.NpgsqlCommand("UPDATE sessions SET owner = 'bob' WHERE id = 's1'", connection, tx)) await move.ExecuteNonQueryAsync();
        var late = store.BeginAsync("s1", "alice", "telegram", default, "ok");
        await Task.Delay(300);
        Assert.False(late.IsCompleted);
        await tx.CommitAsync();
        Assert.False(await late.WaitAsync(TimeSpan.FromSeconds(10)));
        Assert.True(await store.BeginAsync("s1", "bob", "telegram", default, "ok"));
        Assert.Equal(1L, await db.ScalarAsync<long>("SELECT count(*) FROM chat_completions WHERE owner = 'bob'"));
    }
}
