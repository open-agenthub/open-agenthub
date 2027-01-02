using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Signal;
using Microsoft.Extensions.Logging.Abstractions;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>The copies in Signal (docs/chat-relay.md): no buttons and no edits, so quotes and lines of their own.</summary>
public partial class SharedTelegramTests
{
    private const string NumberOne = "+15550000001", NumberTwo = "+15550000002", NumberReader = "+15550000003";
    private static readonly string Invalid = SharedChatRelay.Invalid;

    private static async Task<(PostgresSharingDatabase Db, SignalService Signal)> SetupSignal()
    {
        var db = await Setup();
        await new ChatBindingStore(db.Configuration).InitializeAsync();
        await Notices(db).InitializeAsync();
        await new PermissionStore(db.Configuration).InitializeAsync();
        var users = new UserDirectory(db.Configuration);
        foreach (var (name, number) in new[] { ("one", NumberOne), ("two", NumberTwo), ("reader", NumberReader) })
        {
            await users.ClearTelegramLinkAsync(name);
            await users.SetSignalNumberAsync(name, number);
            await users.SetSignalVerifiedAsync(name, true);
        }
        return (db, new());
    }

    private static Replica With(PostgresSharingDatabase db, SignalService signal, DecisionRelayPostgresTests.RecordingTelegram? bot = null) =>
        new(db, bot ?? new(), signal: signal);

    [PostgreSqlFact]
    public async Task SignalCopiesAreAnsweredByQuotingAndTheOthersGetOneLine()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        await new UserDirectory(db.Configuration).SetTelegramLinkAsync("two", "22", false);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        Replica a = With(db, signal, bot), b = With(db, signal, bot);
        var request = await a.Ask();

        Assert.Equal([NumberOne, NumberTwo], signal.Sent.Select(m => m.To).Order());
        Assert.Single(bot.Calls); // "two" has both chats and gets both
        Assert.All(signal.Sent, m =>
        {
            Assert.Contains("owner shared this session with you. Quote a message with !off", m.Text);
            Assert.Contains("Continue ***?\n1. Yes\n2. No", m.Text);
            Assert.Contains("with the number of an option", m.Text);
            Assert.DoesNotContain("private-value", m.Text);
        });

        string first = signal.To(NumberOne).Single().Id, second = signal.To(NumberTwo).Single().Id;
        await Task.WhenAll(a.HandleSignal(NumberOne, "2", first), b.HandleSignal(NumberTwo, "Use main", second));
        await Task.WhenAll(a.Drain(), b.Drain());

        var result = (await a.Requests.GetAsync(request.Id))!;
        Assert.Equal("signal", result.AnsweredVia);
        Assert.Equal(result.AnsweredBy == "one" ? "No" : "Use main", result.Answer);
        var (winner, other) = result.AnsweredBy == "one" ? (NumberOne, NumberTwo) : (NumberTwo, NumberOne);
        Assert.Equal("Answer accepted.", Assert.Single(signal.To(winner).Skip(1)).Text);
        Assert.Single(signal.To(other), m => m.Text == $"Already answered by {result.AnsweredBy}.");
        Assert.Single(signal.To(other), m => m.Text.Contains($"by {result.AnsweredBy} via Signal"));
        Assert.Contains($"by {result.AnsweredBy} via Signal", Assert.Single(bot.Calls, c => c.Method == "editMessageText").Text);
        Assert.Equal(5, signal.Sent.Count);
    }

    public static TheoryData<string, string?> Numbers => new()
    {
        { "verified", null }, { "not verified", "unverified" }, { "none", "unverified" }, { "off", "off" }, { "viewer", null }, { "switched off", null }
    };

    [PostgreSqlTheory, MemberData(nameof(Numbers))]
    public async Task OnlyAVerifiedNumberOfAWriterGetsASignalCopy(string state, string? problem)
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        await ChangeSignalAsync(db, state);
        var a = With(db, signal);
        await a.Ask();
        Assert.Equal(state == "verified" ? [NumberOne] : Array.Empty<string>(), signal.Sent.Select(m => m.To));
        Assert.Equal(problem, (await a.Relay.StatesAsync("one", Ct)).Single(s => s.Chat == "signal").Problem);
    }

    private static async Task ChangeSignalAsync(PostgresSharingDatabase db, string state)
    {
        var users = new UserDirectory(db.Configuration);
        switch (state)
        {
            case "not verified": await users.SetSignalVerifiedAsync("one", false); break;
            case "none": await users.SetSignalNumberAsync("one", null); break;
            case "off": await users.SetSignalEnabledAsync("one", false); break;
            case "viewer": await db.Shares.UpsertDirectAsync("owner", "s", "one", ShareRole.Viewer); break;
            case "removed": await db.Shares.DeleteDirectAsync("owner", "s", "one"); break;
            case "switched off": await db.ExecuteAsync("UPDATE session_shares SET send_messages = false WHERE recipient_owner = 'one'"); break;
            case "new number": await users.SetSignalNumberAsync("one", "+15550000009"); await users.SetSignalVerifiedAsync("one", true); break;
            // A recycled number: the copy was sent to it, but to somebody else.
            case "number of another person":
                await users.SetSignalNumberAsync("one", null);
                await users.SetSignalNumberAsync("two", NumberOne);
                await users.SetSignalVerifiedAsync("two", true);
                break;
        }
    }

    [PostgreSqlTheory]
    [InlineData("not verified", false)]
    [InlineData("off", false)]
    [InlineData("new number", false)]
    [InlineData("viewer", true)]
    [InlineData("removed", true)]
    [InlineData("switched off", true)]
    [InlineData("number of another person", true)]
    public async Task ASignalCopyEndsWithTheShareTheNumberAndTheSwitch(string change, bool told)
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        var a = With(db, signal);
        var request = await a.Ask();
        var copy = signal.To(NumberOne).Single().Id;
        await ChangeSignalAsync(db, change);
        var before = signal.Sent.Count;

        await a.HandleSignal(NumberOne, "1", copy);
        await a.HandleSignal(NumberOne, "!off", copy);
        Assert.Equal("pending", (await a.Requests.GetAsync(request.Id))!.Status);
        // Nobody answers a number that no longer belongs to anyone here.
        Assert.Equal(told ? [Invalid, Invalid] : Array.Empty<string>(), signal.Sent.Skip(before).Select(m => m.Text));

        // And the closing line goes only to whoever still has the copy.
        before = signal.Sent.Count;
        await a.Decisions.AnswerAsync("owner", request.Id, new(0, null), "web", Ct);
        await a.Drain();
        Assert.DoesNotContain(signal.Sent.Skip(before), m => m.To == NumberOne);
    }

    [PostgreSqlFact]
    public async Task OnlyTheQuotedCopyIsAnsweredAndNothingElseIsTyped()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        var a = With(db, signal);
        var strict = await a.Ask(allowText: false);
        var copy = signal.Sent.Single().Id;
        async Task<string> Says(string text, string? quoted, object? files = null)
        {
            var count = signal.Sent.Count;
            await a.HandleSignal(NumberOne, text, quoted, files);
            await a.Drain();
            return Assert.Single(signal.Sent.Skip(count)).Text;
        }

        Assert.Equal("No active session. !sessions lists them.", await Says("1", null)); // never the chat's current session
        Assert.Equal(SharedSignalChat.OffHint, await Says("!off", null));
        Assert.Equal(Invalid, await Says("1", "4711"));
        foreach (var wrong in new[] { "3", "0", "-1", "Yes please", "!use #s" })
            Assert.Contains("only the listed options", await Says(wrong, copy));
        Assert.Contains("Files are not accepted", await Says("", copy, new[] { new { contentType = "image/png" } }));
        Assert.Equal("pending", (await a.Requests.GetAsync(strict.Id))!.Status);
        Assert.Equal("Answer accepted.", await Says(" 2 ", copy, new[] { new { contentType = "text/x-signal-plain" } }));
        Assert.Equal("No", (await a.Requests.GetAsync(strict.Id))!.Answer);

        // "off" is an answer, "!off" is the switch.
        var open = await a.Ask();
        copy = signal.Sent.Last().Id;
        Assert.DoesNotContain("shared this session with you", signal.Sent.Last().Text); // only the first one explains
        Assert.Equal("Answer accepted.", await Says("off", copy));
        Assert.Equal("off", (await a.Requests.GetAsync(open.Id))!.Answer);
        Assert.Equal("Messages turned off.", await Says("!OFF", copy));
        var sent = signal.Sent.Count;
        await a.Ask();
        Assert.Equal(sent, signal.Sent.Count);
    }

    // A command may be allowed by the owner alone. A Collaborator sees that one waits, and can do nothing about it.
    [PostgreSqlFact]
    public async Task OnlyTheOwnerDecidesAboutACommand()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        const string numberOwner = "+15550000008";
        var users = new UserDirectory(db.Configuration);
        await users.RecordLoginAsync("owner", null, null);
        await users.SetSignalNumberAsync("owner", numberOwner);
        await users.SetSignalVerifiedAsync("owner", true);
        var a = With(db, signal);
        var permissions = new PermissionStore(db.Configuration);
        Assert.True(await permissions.CreateAsync(new() { Id = "p1", SessionId = "s", Owner = "owner", Tool = "Bash" }));
        await permissions.SetPromptMessageAsync("p1", "signal", numberOwner, "1752900000777");
        await a.Relay.ApprovalAsync((await db.Sessions.GetByIdAsync("s"))!, Ct);
        await a.Drain();

        var copy = Assert.Single(signal.Sent);
        Assert.Equal(NumberOne, copy.To);
        Assert.EndsWith("An approval is waiting for owner.", copy.Text);
        foreach (var message in new[] { copy.Id, "1752900000777" }) // the copy, and the owner's own prompt
        {
            foreach (var emoji in new[] { "👍", "👎" })
                await a.ReactInSignal(NumberOne, emoji, message);
        }
        Assert.Single(signal.Sent);
        foreach (var text in new[] { "always", "1", "yes" })
        {
            await a.HandleSignal(NumberOne, text, copy.Id);
            Assert.Equal("This message does not accept replies.", signal.Sent.Last().Text);
        }
        await a.HandleSignal(NumberOne, "always", "1752900000777");
        Assert.Equal(Invalid, signal.Sent.Last().Text);
        Assert.Null(await permissions.GetDecisionAsync("p1"));

        await a.ReactInSignal(numberOwner, "👍", "1752900000777");
        Assert.Equal("allow", await permissions.GetDecisionAsync("p1"));
    }

    // Who was a Collaborator still has the messages in their chat. None of them may decide anything any more.
    [PostgreSqlFact]
    public async Task AReactionOfAFormerCollaboratorDecidesNothing()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        const string numberOwner = "+15550000008";
        var users = new UserDirectory(db.Configuration);
        await users.RecordLoginAsync("owner", null, null);
        await users.SetSignalNumberAsync("owner", numberOwner);
        await users.SetSignalVerifiedAsync("owner", true);
        var a = With(db, signal);
        var permissions = new PermissionStore(db.Configuration);
        Assert.True(await permissions.CreateAsync(new() { Id = "p1", SessionId = "s", Owner = "owner", Tool = "Bash" }));
        await permissions.SetPromptMessageAsync("p1", "signal", numberOwner, "1752900000777");
        var request = await a.Ask();
        await a.Relay.ApprovalAsync((await db.Sessions.GetByIdAsync("s"))!, Ct);
        await a.Drain();
        var copies = signal.To(NumberOne).Select(m => m.Id).ToArray();
        Assert.Equal(2, copies.Length); // the decision and the notice

        await db.Shares.DeleteDirectAsync("owner", "s", "one");
        var count = signal.Sent.Count;
        foreach (var message in copies.Append("1752900000777"))
        {
            foreach (var emoji in new[] { "👍", "👎" })
                await a.ReactInSignal(NumberOne, emoji, message);
        }
        Assert.Null(await permissions.GetDecisionAsync("p1"));
        Assert.Equal("pending", (await a.Requests.GetAsync(request.Id))!.Status);
        Assert.Equal(count, signal.Sent.Count);

        // Words neither, and they get an answer.
        foreach (var message in copies) await a.HandleSignal(NumberOne, "1", message);
        Assert.Equal([Invalid, Invalid], signal.Sent.Skip(count).Select(m => m.Text));
        Assert.Equal("pending", (await a.Requests.GetAsync(request.Id))!.Status);
    }

    // 👍 is an answer to a command only. On a copy of a decision it must not choose the first option.
    [PostgreSqlFact]
    public async Task AReactionNeverAnswersADecision()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        var a = With(db, signal);
        var request = await a.Ask();
        var count = signal.Sent.Count;
        foreach (var emoji in new[] { "👍", "👎" }) await a.ReactInSignal(NumberOne, emoji, signal.To(NumberOne).Single().Id);
        // And nobody answers with a copy that was sent to somebody else.
        await a.HandleSignal(NumberReader, "1", signal.To(NumberOne).Single().Id);
        await a.HandleSignal(NumberTwo, "1", signal.To(NumberOne).Single().Id);
        Assert.Equal("pending", (await a.Requests.GetAsync(request.Id))!.Status);
        Assert.Equal([Invalid, Invalid], signal.Sent.Skip(count).Select(m => m.Text));
    }

    [PostgreSqlFact]
    public async Task ALongQuestionIsClosedWithOneShortLine()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        Replica a = With(db, signal), b = With(db, signal);
        // The secret crosses the place where the line is cut.
        var request = await a.Decisions.CreateAsync((await db.Sessions.GetByIdAsync("s"))!,
            new(new string('x', 180) + " private-value " + string.Concat(Enumerable.Repeat("word ", 60)), ["Yes"], true, null, null, null));
        await a.Drain();
        var before = signal.Sent.Count;
        // Two hubs hear of the answer.
        await a.Decisions.AnswerAsync("owner", request.Id, new(null, "Done"), "web", Ct);
        await b.Relay.ResolvedAsync((await a.Requests.GetAsync(request.Id))!, Ct);
        await Task.WhenAll(a.Drain(), b.Drain());
        var line = Assert.Single(signal.To(NumberOne), m => m.Text.Contains("by owner via the web app"));
        Assert.True(line.Text.Length < 400, line.Text);
        Assert.DoesNotContain("private", line.Text);
        Assert.Equal(2, signal.Sent.Count - before); // one for each person

        // The line is a message of the session too: it takes no answer, is not closed once more, and can turn the messages off.
        await a.HandleSignal(NumberOne, "1", line.Id);
        Assert.Equal("This message does not accept replies.", signal.Sent.Last().Text);
        before = signal.Sent.Count;
        await b.Relay.ResolvedAsync((await a.Requests.GetAsync(request.Id))!, Ct);
        await Task.WhenAll(a.Drain(), b.Drain());
        Assert.Equal(before, signal.Sent.Count);
        await a.HandleSignal(NumberTwo, "!off", line.Id); // sent to somebody else
        Assert.Equal(Invalid, signal.Sent.Last().Text);
        await a.HandleSignal(NumberOne, "!off", line.Id);
        Assert.Equal("Messages turned off.", signal.Sent.Last().Text);
        before = signal.To(NumberOne).Count;
        await a.Ask();
        Assert.Equal(before, signal.To(NumberOne).Count);
    }

    [PostgreSqlFact]
    public async Task AQuestionOfTheTerminalInSeveralPartsIsClosedOnce()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        var a = With(db, signal);
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        await a.AskQuestion(string.Concat(Enumerable.Repeat("a long answer first\n", 500)) + "Which one?");
        var parts = signal.Sent.Count;
        Assert.True(parts > 2);
        Assert.EndsWith("Quote this message to answer.", signal.Sent.Last().Text);
        await a.Relay.RetireAsync(session, Ct);
        await a.Drain();
        var closed = Assert.Single(signal.Sent.Skip(parts));
        Assert.Equal("📨 Shared by owner\nThis question is closed.", closed.Text);
        await a.HandleSignal(NumberOne, "a late answer", closed.Id);
        Assert.Equal("This message does not accept replies.", signal.Sent.Last().Text);

        // One that only points to AgentHub asked for nothing in the chat, so nothing has to be closed there.
        var prompt = new SharedChatRelay.Prompt(Guid.NewGuid());
        await db.Sessions.AskAsync("s", prompt.Id, Ct);
        await a.Relay.AskAsync((await db.Sessions.GetByIdAsync("s"))!, "Choose two", prompt);
        await a.Drain();
        Assert.Contains("Please answer this one in AgentHub.", signal.Sent.Last().Text);
        parts = signal.Sent.Count;
        await a.Relay.RetireAsync(session, Ct);
        await a.Drain();
        Assert.Equal(parts, signal.Sent.Count);
    }

    private static SignalNotices Notices(PostgresSharingDatabase db) => new(db.Configuration,
        new SignalOptions { Enabled = true, ApiUrl = "http://signal.example.com", Number = "+15550000000" },
        NullLogger<SignalNotices>.Instance);

    [PostgreSqlFact]
    public async Task SignalFailureIsPersonalEvenWhenAnotherChatGotTheDecision()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        await new UserDirectory(db.Configuration).SetTelegramLinkAsync("one", "11", false);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = With(db, signal, bot);
        signal.Failure = "UNREGISTERED_FAILURE";
        var request = await a.Ask();
        var receipts = await a.Store.ReceiptsAsync(request.Id, null, null, Ct);
        Assert.Equal(2, receipts.Count);
        Assert.Contains(receipts, r => r.Target.Platform == "signal" && r.Target.Recipient == "two");
        Assert.Contains(receipts, r => r.Target.Platform == "telegram" && r.Target.Recipient == "one");
        var read = Notices(db);
        Assert.Equal("failed", (await read.ReadAsync("one", ["s"], Ct))["s"]);
        foreach (var other in new[] { "owner", "two", "reader" })
            Assert.Empty(await read.ReadAsync(other, ["s"], Ct));
        await a.Decisions.AnswerAsync("owner", request.Id, new(0, null), "web", Ct);
        await a.Drain();
        Assert.Empty(await read.ReadAsync("one", ["s"], Ct));
        signal.Failure = null;
        await a.Relay.CompleteAsync((await db.Sessions.GetByIdAsync("s"))!, "Finished", Ct);
        await a.Drain();
        Assert.Empty(await read.ReadAsync("one", ["s"], Ct));
    }

    [PostgreSqlFact]
    public async Task SignalQuestionRetriesOnlyTheFailedPersonAndEndsWithTheQuestion()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        var a = With(db, signal);
        signal.Failure = "NETWORK_FAILURE";
        await a.AskQuestion("Which size?");
        Assert.Equal(2, signal.To(NumberOne).Count);
        Assert.Single(signal.To(NumberTwo));
        var read = Notices(db);
        Assert.Equal("failed-question", (await read.ReadAsync("one", ["s"], Ct))["s"]);
        await db.Sessions.SetQuestionPendingAsync("s", false, Ct);
        Assert.Empty(await read.ReadAsync("one", ["s"], Ct));
        await db.Sessions.SetQuestionPendingAsync("s", true, Ct);
        Assert.Empty(await read.ReadAsync("one", ["s"], Ct));
        await db.Sessions.AskAsync("s", Guid.NewGuid(), Ct);
        Assert.Empty(await read.ReadAsync("one", ["s"], Ct));
    }

    [PostgreSqlFact]
    public async Task SignalHintsCanBeSkippedWhileTheTableIsBusy()
    {
        var (db, _) = await SetupSignal();
        await using var database = db;
        await using var conn = await PostgresDataSources.Shared(db.Configuration).OpenConnectionAsync(Ct);
        await using var tx = await conn.BeginTransactionAsync(Ct);
        await using var cmd = new Npgsql.NpgsqlCommand("LOCK TABLE signal_notices IN ACCESS EXCLUSIVE MODE", conn, tx);
        await cmd.ExecuteNonQueryAsync(Ct);
        Assert.Empty(await Notices(db).ReadAsync("one", ["s"], Ct).WaitAsync(TimeSpan.FromSeconds(4)));
    }

    [PostgreSqlFact]
    public async Task SignalLateSendAfterAnswerWritesNoNotice()
    {
        var (db, _) = await SetupSignal();
        await using var database = db;
        var read = Notices(db);
        var first = Guid.NewGuid();
        await db.Sessions.AskAsync("s", first, Ct);
        await db.Sessions.SetQuestionPendingAsync("s", false, Ct);
        await db.Sessions.SetQuestionPendingAsync("s", true, Ct);
        await read.RecordAsync("s", "owner", "one", NumberOne, DateTime.UtcNow, default, first);
        await db.Sessions.AskAsync("s", Guid.NewGuid(), Ct);
        await read.RecordAsync("s", "owner", "one", NumberOne, DateTime.UtcNow, default, first);
        await using var cmd = PostgresDataSources.Shared(db.Configuration).CreateCommand("SELECT count(*) FROM signal_notices");
        Assert.Equal(0L, await cmd.ExecuteScalarAsync(Ct));
    }

    [PostgreSqlFact]
    public async Task SignalFallbackDoesNotClearAPartialFailure()
    {
        var (db, signal) = await SetupSignal();
        await using var _ = db;
        signal.Failure = "UNREGISTERED_FAILURE";
        signal.FailPart = 2;
        await With(db, signal).AskQuestion(string.Concat(Enumerable.Repeat("a long answer first\n", 500)) + "Which one?");
        var parts = signal.To(NumberOne);
        Assert.Equal(3, parts.Count);
        Assert.EndsWith(ChatFormatting.PartMissing, parts.Last().Text);
        Assert.Equal("failed-question", (await Notices(db).ReadAsync("one", ["s"], Ct))["s"]);
    }

    private sealed class SignalService : HttpMessageHandler
    {
        private readonly ConcurrentQueue<(string To, string Text, string Id)> _sent = new();
        public int? FailPart { get; set; }
        public string? Failure { get; set; }
        private long _clock = 1752900000000;
        public List<(string To, string Text, string Id)> Sent => _sent.ToList();
        public List<(string To, string Text, string Id)> To(string number) => Sent.Where(m => m.To == number).ToList();

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            var id = Interlocked.Increment(ref _clock).ToString();
            _sent.Enqueue((body.RootElement.GetProperty("recipients")[0].GetString()!, body.RootElement.GetProperty("message").GetString()!, id));
            if (Failure is not null && (FailPart is null || To(NumberOne).Count == FailPart) && body.RootElement.GetProperty("recipients")[0].GetString() == NumberOne)
                return new(HttpStatusCode.Created) { Content = new StringContent(JsonSerializer.Serialize(new[] {
                    new { timestamp = id, errors = new { recipients = new[] { new { number = NumberOne, reason = Failure } } } }
                })) };
            return new(HttpStatusCode.Created) { Content = new StringContent($$"""{"timestamp":"{{id}}"}""") };
        }
    }
}
