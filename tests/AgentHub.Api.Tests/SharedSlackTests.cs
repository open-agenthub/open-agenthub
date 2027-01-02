using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Ee.Slack;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>The copies in Slack (docs/chat-relay.md). Same database, core and Telegram part as the other copies.</summary>
public partial class SharedTelegramTests
{
    private const string One = "one@example.com", Two = "two@example.com";

    private static async Task<(PostgresSharingDatabase Db, SlackWorkspace Slack)> SetupSlack()
    {
        var db = await Setup();
        // The socket service looks there first for a thread.
        await new ChatBindingStore(db.Configuration).InitializeAsync();
        await new SlackThreadStore(db.Configuration).InitializeAsync();
        var users = new UserDirectory(db.Configuration);
        foreach (var name in new[] { "one", "two", "reader" })
        {
            await users.ClearTelegramLinkAsync(name);
            await users.RecordLoginAsync(name, $"{name}@example.com", name, true);
        }
        var slack = new SlackWorkspace();
        foreach (var name in new[] { "one", "two", "reader" }) slack.People[$"{name}@example.com"] = new { id = "U" + name, team_id = "T1", profile = new { email = $"{name}@example.com" } };
        return (db, slack);
    }

    private static Replica With(PostgresSharingDatabase db, SlackWorkspace slack, DecisionRelayPostgresTests.RecordingTelegram? bot = null) =>
        new(db, bot ?? new(), slack: slack);

    [PostgreSqlFact]
    public async Task SlackCopiesGoToTheDirectMessageAndTheFirstAnswerCounts()
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        var users = new UserDirectory(db.Configuration);
        await users.SetTelegramLinkAsync("two", "22", false);
        // The channel somebody chose for their own sessions is readable by others.
        await users.SetSlackPrefsAsync("one", true, "C0PUBLIC");
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        Replica a = With(db, slack, bot), b = With(db, slack, bot);
        var request = await a.Ask();

        Assert.Equal(["DUone", "DUtwo"], slack.Posts.Select(p => p.Channel).Order());
        Assert.Single(bot.Calls); // "two" has both chats and gets both
        Assert.All(slack.Posts, post =>
        {
            Assert.Contains("owner shared this session with you", post.Text);
            Assert.Contains("Continue ***?", post.Text);
            Assert.DoesNotContain("private-value", post.Body);
            Assert.Equal(["shared:0", "shared:1", "shared:off"], post.Actions);
        });

        var copies = await a.Store.ReceiptsAsync(request.Id, null, null, Ct);
        var one = copies.Single(c => c.Target.Recipient == "one");
        var two = copies.Single(c => c.Target is { Recipient: "two", Platform: "slack" });
        await Task.WhenAll(a.HandleSlack(one, "Uone"), b.HandleSlack(two, "Utwo", "Use &lt;main&gt;"));
        await Task.WhenAll(a.Drain(), b.Drain());

        var result = (await a.Requests.GetAsync(request.Id))!;
        Assert.Equal("slack", result.AnsweredVia);
        Assert.Equal(result.AnsweredBy == "one" ? "Yes" : "Use <main>", result.Answer);
        Assert.Equal(2, slack.Edits.Count);
        Assert.All(slack.Edits, e => { Assert.Contains($"by {result.AnsweredBy} via Slack", e.Text); Assert.Empty(e.Actions); });
        Assert.Contains($"by {result.AnsweredBy} via Slack", Assert.Single(bot.Calls, c => c.Method == "editMessageText").Text);
        Assert.Contains(slack.Notices, n => n.Text.EndsWith("Answer accepted."));
        await b.HandleSlack(two, "Utwo", "Late");
        Assert.Contains($"Already answered by {result.AnsweredBy}", slack.Notices.Last().Text);
    }

    public static TheoryData<string, string?, bool> Addresses => new()
    {
        { "unknown", "unconfirmed", false }, { "no", "unconfirmed", false }, { "none", "no-address", false },
        { "two confirmed", "shared", false }, { "beside unknown", null, false }, { "off", "off", false },
        { "deactivated", "unknown", false }, { "bot", "unknown", false }, { "not confirmed in Slack", "unknown", false },
        { "stranger", "outside", false }, { "other team", "outside", false }, { "other team, not a stranger", "outside", false },
        { "no team", "outside", false }, { "Grid, member", null, false }, { "Grid, not a member", "outside", false }, { "auth.test refused", "unavailable", false }, { "another address", "unknown", false }, { "not in Slack", "unknown", false },
        { "Slack is down", "unavailable", false },
        { "unknown", null, true }, { "no", "unconfirmed", true }, { "unknown beside unknown", "shared", true }, { "unknown beside confirmed", "shared", true }
    };

    [PostgreSqlTheory, MemberData(nameof(Addresses))]
    public async Task OnlyAPersonWithAConfirmedAddressOfTheirOwnGetsASlackCopy(string state, string? problem, bool managed)
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        var users = new UserDirectory(db.Configuration);
        object Person(string email = One, bool deleted = false, bool is_bot = false, bool is_stranger = false, bool is_email_confirmed = true) =>
            new { id = "Uone", team_id = "T1", deleted, is_bot, is_stranger, is_email_confirmed, profile = new { email } };
        async Task AddressAsync(bool? verified)
        {
            await db.ExecuteAsync("UPDATE app_users SET email_verified = NULL, email_verified_for = NULL WHERE owner = 'one'");
            await users.RecordLoginAsync("one", One, "one", verified);
        }
        switch (state)
        {
            case "unknown": await AddressAsync(null); break;
            case "no": await AddressAsync(false); break;
            case "none": await db.ExecuteAsync("UPDATE app_users SET email = NULL WHERE owner = 'one'"); break;
            case "two confirmed": await users.RecordLoginAsync("two", "ONE@example.com", "two", true); break;
            case "beside unknown": await users.RecordLoginAsync("two", One, "two"); break;
            case "unknown beside unknown": await AddressAsync(null); await users.RecordLoginAsync("two", One, "two"); break;
            case "unknown beside confirmed": await AddressAsync(null); await users.RecordLoginAsync("two", One, "two", true); break;
            case "off": await users.SetSlackPrefsAsync("one", false, null); break;
            case "deactivated": slack.People[One] = Person(deleted: true); break;
            case "bot": slack.People[One] = Person(is_bot: true); break;
            case "not confirmed in Slack": slack.People[One] = Person(is_email_confirmed: false); break;
            case "stranger": slack.People[One] = Person(is_stranger: true); break;
            case "other team": slack.People[One] = new { id = "Uone", team_id = "T2", profile = new { email = One } }; break;
            case "other team, not a stranger": slack.People[One] = new { id = "Uone", team_id = "T2", is_stranger = false, profile = new { email = One } }; break;
            case "no team": slack.People[One] = new { id = "Uone", profile = new { email = One } }; break;
            case "Grid, member": slack.People[One] = new { id = "Uone", team_id = "T2", enterprise_user = new { teams = new[] { "T3", "T1" } }, profile = new { email = One } }; break;
            case "Grid, not a member": slack.People[One] = new { id = "Uone", team_id = "T2", enterprise_user = new { teams = new[] { "T3" } }, profile = new { email = One } }; break;
            case "auth.test refused": slack.Team = null; break;
            case "another address": slack.People[One] = Person("one@other.example.com"); break;
            case "not in Slack": slack.People.Clear(); break;
            case "Slack is down": slack.Down = true; break;
        }
        var a = new Replica(db, new DecisionRelayPostgresTests.RecordingTelegram(), slack: slack, managed: managed);
        await a.Ask();
        Assert.Equal(problem is null ? ["DUone"] : Array.Empty<string>(), slack.Posts.Select(p => p.Channel));
        Assert.Equal(problem, (await a.Relay.StatesAsync("one", Ct)).Single(s => s.Chat == "slack").Problem);
    }

    [PostgreSqlTheory]
    [InlineData("somebody else")]
    [InlineData("removed")]
    [InlineData("viewer")]
    [InlineData("address not confirmed")]
    [InlineData("new address")]
    [InlineData("same address elsewhere")]
    [InlineData("off in settings")]
    [InlineData("off and on again")]
    [InlineData("left Slack")]
    public async Task ASlackAnswerNeedsEverythingThatTheCopyNeeded(string change)
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        var users = new UserDirectory(db.Configuration);
        var a = With(db, slack);
        var request = await a.Ask();
        var copy = (await a.Store.ReceiptsAsync(request.Id, null, null, Ct)).Single(c => c.Target.Recipient == "one");
        var sender = "Uone";
        switch (change)
        {
            case "somebody else": sender = "Utwo"; break;
            case "removed": await db.Shares.DeleteDirectAsync("owner", "s", "one"); break;
            case "viewer": await db.Shares.UpsertDirectAsync("owner", "s", "one", ShareRole.Viewer); break;
            case "address not confirmed": await users.RecordLoginAsync("one", One, "one", false); break;
            case "new address": await users.RecordLoginAsync("one", "new@example.com", "one", true); break;
            case "same address elsewhere": await users.RecordLoginAsync("reader", One, "reader", true); break;
            case "off in settings": await users.SetSlackPrefsAsync("one", false, null); break;
            case "off and on again": await a.Store.SetAsync("one", "s", false, Ct); await a.Store.SetAsync("one", "s", true, Ct); break;
            case "left Slack": slack.People.Remove(One, out var gone); break;
        }
        await a.HandleSlack(copy, sender);
        await a.HandleSlack(copy, sender, "Words");
        await a.HandleSlack(copy, sender, button: "off");
        Assert.Equal(DecisionRequest.Pending, (await a.Requests.GetAsync(request.Id))!.Status);
        Assert.Equal(3, slack.Notices.Count);
        Assert.All(slack.Notices, n => { Assert.Contains(SharedChatRelay.Invalid, n.Text); Assert.Equal(sender, n.User); });
        // The statement that elects the answer looks again, past every check before it.
        if (change is not ("somebody else" or "left Slack" or "viewer" or "removed"))
            await Assert.ThrowsAsync<DecisionRefusedException>(() => a.Decisions.AnswerAsync("one", request.Id, new(0, null), "slack", Ct, copy));
        await a.Decisions.AnswerAsync("owner", request.Id, new(0, null), "web");
        await a.Drain();
        Assert.Equal(change == "somebody else" ? ["DUone", "DUtwo"] : ["DUtwo"], slack.Edits.Select(e => e.Channel).Order());
    }

    [PostgreSqlFact]
    public async Task ALongResultStaysInOneThreadAndStopsWithTheShare()
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        var a = With(db, slack);
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        await a.Relay.CompleteAsync(session, string.Join('\n', Enumerable.Repeat("a <b> & c", 500)), Ct);
        await a.Drain();
        var posts = slack.Posts.ToArray();
        Assert.True(posts.Length > 2);
        Assert.Null(posts[0].Thread);
        Assert.Equal(["shared:off"], posts[0].Actions);
        Assert.All(posts.Skip(1), p => { Assert.Equal(posts[0].Ts, p.Thread); Assert.Empty(p.Actions); });
        Assert.All(posts, p => { Assert.InRange(p.Text.Length, 1, 3000); Assert.DoesNotContain("<b>", p.Text); Assert.StartsWith("📨 Shared by owner", p.Text); });
        Assert.Equal(500, posts.Sum(p => p.Text.Split("a &lt;b&gt; &amp; c").Length - 1));
        var copy = Assert.Single(await a.Store.ReceiptsAsync(null, "DUone", posts[0].Ts, Ct));
        await a.HandleSlack(copy, "Uone", "Thanks");
        Assert.Contains("does not accept replies", slack.Notices.Last().Text);

        slack.Posts.Clear();
        slack.AfterPost = () => db.Shares.DeleteDirectAsync("owner", "s", "one");
        await a.Relay.CompleteAsync(session, new string('x', 9000), Ct);
        await a.Drain();
        Assert.Single(slack.Posts);
        Assert.DoesNotContain("shared this session with you", slack.Posts.Single().Text);
    }

    [PostgreSqlFact]
    public async Task EachChatExplainsItselfOnceAndOneButtonTurnsAllOff()
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = With(db, slack, bot);
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        async Task Result() { await a.Relay.CompleteAsync(session, "Done", Ct); await a.Drain(); }
        await new UserDirectory(db.Configuration).SetTelegramLinkAsync("one", "21", false);
        await new UserDirectory(db.Configuration).SetSlackPrefsAsync("one", false, null);
        await Result();
        await new UserDirectory(db.Configuration).SetSlackPrefsAsync("one", true, null);
        await Result();
        await Result();
        Assert.Equal([true, false], slack.Posts.Select(p => p.Text.Contains("shared this session with you")));
        Assert.Equal([true, false, false], bot.Calls.Select(c => c.Text.Contains("shared this session with you")));
        await a.Relay.ApprovalAsync(session, Ct);
        await a.Drain();
        Assert.Contains("An approval is waiting for owner.", slack.Posts.Last().Text);
        Assert.Equal(["shared:off"], slack.Posts.Last().Actions);

        var copy = Assert.Single(await a.Store.ReceiptsAsync(null, "DUone", slack.Posts.Last().Ts, Ct));
        await a.HandleSlack(copy, "Uone", button: "off");
        Assert.Contains("Messages turned off.", slack.Notices.Last().Text);
        var before = (slack.Posts.Count, bot.Calls.Count);
        await Result();
        Assert.Equal(before, (slack.Posts.Count, bot.Calls.Count));
    }

    [PostgreSqlFact]
    public async Task AQuestionOfTheTerminalTakesOneReplyFromSlack()
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        var input = new ConcurrentQueue<string>();
        await using var app = await Terminal(input);
        var port = new Uri(app.Urls.Single()).Port;
        Replica New() => new(db, new DecisionRelayPostgresTests.RecordingTelegram(), new LocalPod(), port, slack);
        Replica a = New(), b = New();
        await a.AskQuestion("Which?");
        Assert.All(slack.Posts, p => Assert.Contains("Reply in the thread of this message to answer.", p.Text));
        var id = (await a.Store.ForOwnerAsync("s", "owner", null, Ct))!.Value;
        var copies = (await a.Store.ReceiptsAsync(null, null, null, Ct, id)).OrderBy(c => c.Target.Recipient).ToArray();
        await Task.WhenAll(a.HandleSlack(copies[0], "Uone", "/clear"), b.HandleSlack(copies[1], "Utwo", "/clear"));
        await Task.WhenAll(a.Drain(), b.Drain());
        Assert.Equal(2, input.Count);
        var winner = input.First() == "[Reply from one] /clear" ? "one" : "two";
        Assert.Equal([$"[Reply from {winner}] /clear", "\r"], input);
        Assert.Equal(2, slack.Edits.Count);
        Assert.All(slack.Edits, e => Assert.Contains($"Answered by {winner}.", e.Text));
        Assert.Single(slack.Notices, n => n.Text.Contains("Answer accepted."));
    }

    [PostgreSqlFact]
    public async Task SlackOutageAsksToTryAgainAndOtherThreadsAreLeftAlone()
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        var a = With(db, slack);
        var request = await a.Ask();
        var copy = (await a.Store.ReceiptsAsync(request.Id, null, null, Ct)).Single(c => c.Target.Recipient == "one");
        slack.Down = true;
        await a.HandleSlack(copy, "Uone");
        slack.Down = false;
        Assert.Contains("try again", slack.Notices.Single().Text);
        // A thread in a channel that is nobody's copy.
        await a.HandleSlack(copy with { Target = copy.Target with { Chat = "C1" } }, "Uone", "Hello", thread: "9.9");
        Assert.Single(slack.Notices);
        Assert.Equal(DecisionRequest.Pending, (await a.Requests.GetAsync(request.Id))!.Status);
    }

    [PostgreSqlTheory]
    [InlineData("users.lookupByEmail", false)]
    [InlineData("conversations.open", false)]
    [InlineData("users.lookupByEmail", true)]
    public async Task ACopyWaitsWhenSlackRefusesTooManyLookups(string method, bool removed)
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        var a = With(db, slack);
        slack.Refuse = method;
        slack.Refusals = 2;
        // The first lookup finds the conversation; the one before sending is refused.
        if (removed) { slack.RefuseAfter = 1; slack.OnRefusal = () => db.Shares.DeleteDirectAsync("owner", "s", "one"); }
        var started = DateTime.UtcNow;
        await a.Relay.CompleteAsync((await db.Sessions.GetByIdAsync("s"))!, "Done", Ct);
        await a.Drain();
        Assert.Equal(0, slack.Refusals);
        Assert.InRange(DateTime.UtcNow - started, TimeSpan.FromSeconds(1.9), TimeSpan.FromSeconds(30));
        Assert.Equal(removed ? 0 : 1, slack.Posts.Count);
        if (removed) return;

        // An answer does not wait: the sender is asked to try again.
        slack.Refuse = "users.lookupByEmail";
        slack.Refusals = 1;
        await a.HandleSlack(Assert.Single(await a.Store.ReceiptsAsync(null, "DUone", slack.Posts.Single().Ts, Ct)), "Uone", button: "off");
        Assert.Contains("try again", slack.Notices.Single().Text);
    }

    [PostgreSqlTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ACopyWaitsWhenSlackRefusesTheMessageItself(bool removed)
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        var a = With(db, slack);
        (slack.Refuse, slack.Refusals) = ("chat.postMessage", 2);
        if (removed) slack.OnRefusal = () => db.Shares.DeleteDirectAsync("owner", "s", "one");
        var request = await a.Ask();
        await a.Drain();
        Assert.Equal(removed ? 1 : 0, slack.Refusals);
        Assert.Equal(removed ? 0 : 1, slack.Posts.Count);
        Assert.Equal(removed ? 0 : 1, (await a.Store.ReceiptsAsync(request.Id, null, null, Ct)).Count);
    }

    private sealed class SlackWorkspace : HttpMessageHandler
    {
        public sealed record Call(string Channel, string Text, string? Thread, string Ts, string Body, string[] Actions, string? User);
        public readonly ConcurrentDictionary<string, object> People = new(StringComparer.OrdinalIgnoreCase);
        public readonly ConcurrentQueue<Call> Posts = new(), Edits = new(), Notices = new();
        public bool Down;
        public string? Team = "T1";
        public string? Refuse;
        public int Refusals, RefuseAfter;
        public Func<Task>? OnRefusal;
        public Func<Task>? AfterPost;
        private int _count;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var method = request.RequestUri!.Segments.Last();
            static HttpResponseMessage Json(object value) => new(HttpStatusCode.OK) { Content = new StringContent(JsonSerializer.Serialize(value)) };
            if (method == Refuse && Refusals > 0 && RefuseAfter-- <= 0)
            {
                Refusals--;
                if (OnRefusal is { } happens) { OnRefusal = null; await happens(); }
                return new(HttpStatusCode.TooManyRequests)
                {
                    Headers = { RetryAfter = new(TimeSpan.FromSeconds(1)) }, Content = new StringContent("""{"ok":false,"error":"ratelimited"}""")
                };
            }
            if (method == "users.lookupByEmail")
                return Down ? Json(new { ok = false, error = "ratelimited" })
                    : People.TryGetValue(Uri.UnescapeDataString(request.RequestUri.Query["?email=".Length..]), out var user) ? Json(new { ok = true, user })
                    : Json(new { ok = false, error = "users_not_found" });
            if (method == "auth.test") return Team is null ? Json(new { ok = false, error = "invalid_auth" }) : Json(new { ok = true, team_id = Team });
            var body = await request.Content!.ReadAsStringAsync(ct);
            using var doc = JsonDocument.Parse(body);
            string? Value(string name) => doc.RootElement.TryGetProperty(name, out var v) ? v.GetString() : null;
            if (method == "conversations.open") return Json(new { ok = true, channel = new { id = "D" + Value("users") } });
            var actions = doc.RootElement.TryGetProperty("blocks", out var blocks)
                ? blocks.EnumerateArray().Where(b => b.GetProperty("type").GetString() == "actions")
                    .SelectMany(b => b.GetProperty("elements").EnumerateArray()).Select(e => e.GetProperty("action_id").GetString()!).ToArray() : [];
            var call = new Call(Value("channel")!, Value("text")!, Value("thread_ts"), Value("ts") ?? $"1.{Interlocked.Increment(ref _count)}", body, actions, Value("user"));
            (method switch { "chat.postMessage" => Posts, "chat.update" => Edits, "chat.postEphemeral" => Notices, _ => throw new InvalidOperationException(method) }).Enqueue(call);
            if (method == "chat.postMessage" && AfterPost is { } after) { AfterPost = null; await after(); }
            return Json(new { ok = true, ts = call.Ts });
        }
    }
}
