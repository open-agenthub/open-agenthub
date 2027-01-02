using System.Net;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Messages for people who reach a session through a group, a project or a parent session (#949).</summary>
public partial class SharedTelegramTests
{
    // "s" is a child of "parent" and lies in the project "p"; "elsewhere" lies in no project.
    private static async Task<PostgresSharingDatabase> SetupChoices()
    {
        var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("owner", "parent");
        await db.AddSessionAsync("owner", "s");
        await db.AddSessionAsync("owner", "elsewhere");
        await db.ExecuteAsync("INSERT INTO projects (id, owner, name) VALUES ('p', 'owner', 'Shop'), ('q', 'owner', 'Other')");
        await db.ExecuteAsync("UPDATE sessions SET project_id = 'p', parent_session_id = 'parent' WHERE id = 's'");
        await db.Sessions.BeginModelLaunchAsync("s", "callback-s", "launch-a");
        var users = new UserDirectory(db.Configuration);
        foreach (var (name, chat) in new[] { ("owner", "20"), ("kim", "21"), ("sam", "22") })
        {
            await db.AddUserAsync(name);
            await users.SetTelegramLinkAsync(name, chat, false);
        }
        foreach (var name in new[] { "owner", "kim" }) await db.Groups.ReplaceGroupsAsync(name, ["ops"]);
        await new PostgresDecisionRequestStore(db.Configuration).InitializeAsync();
        return db;
    }

    private static Task Open(PostgresSharingDatabase db, string way, ShareRole role = ShareRole.Collaborator) => way switch
    {
        "group" => db.Shares.UpsertGroupAsync("owner", "s", "ops", role),
        "parent" => db.Shares.UpsertDirectAsync("owner", "parent", "kim", role),
        "parent's group" => db.Shares.UpsertGroupAsync("owner", "parent", "ops", role),
        "project" => db.Shares.UpsertProjectShareAsync("owner", "p", ProjectShareSubjectType.User, "kim", role),
        _ => db.Shares.UpsertProjectShareAsync("owner", "p", ProjectShareSubjectType.Group, "ops", role)
    };

    private static Task Close(PostgresSharingDatabase db, string way) => way switch
    {
        "group" or "parent's group" or "project's group" => db.Groups.ReplaceGroupsAsync("kim", []),
        "parent" => db.Shares.DeleteDirectAsync("owner", "parent", "kim"),
        _ => db.Shares.DeleteProjectShareAsync("owner", "p", ProjectShareSubjectType.User, "kim")
    };

    private static async Task Return(PostgresSharingDatabase db, string way)
    {
        await db.Groups.ReplaceGroupsAsync("kim", ["ops"]);
        await Open(db, way);
    }

    private static async Task<SharedSessionInfo> Listed(PostgresSharingDatabase db, string id = "s") =>
        (await new SessionSharingService(db.Shares, new FakeEnterpriseLicense(true), null).ListSharedWithAsync("kim")).Single(s => s.Id == id);

    [PostgreSqlTheory]
    [InlineData("group")]
    [InlineData("parent")]
    [InlineData("parent's group")]
    [InlineData("project")]
    [InlineData("project's group")]
    public async Task AnInheritedSessionSendsNothingUntilThePersonSwitchesItOn_AndNothingAfterTheEnd(string way)
    {
        await using var db = await SetupChoices();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var b = new Replica(db, bot);
        Assert.False(await a.Store.SetAsync("kim", "s", true, Ct));
        await Open(db, way);
        var unseen = await a.Ask();
        Assert.Empty(bot.Calls);
        await a.Decisions.AnswerAsync("owner", unseen.Id, new(0, null), "web");
        Assert.Equal((false, SharedMessages.None), ((await Listed(db)).SendMessages, (await Listed(db)).Messages));

        Assert.True(await a.Store.SetAsync("kim", "s", true, Ct));
        Assert.Equal(SharedMessages.All, (await Listed(db)).Messages);
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        await a.Relay.CompleteAsync(session, "Result private-value", Ct);
        await a.Drain();
        var first = Assert.Single(bot.Calls);
        Assert.Contains("You switched on messages for this session of owner.", first.Text);
        Assert.DoesNotContain("private-value", first.Text);
        var request = await a.Ask();
        Assert.DoesNotContain("You switched on", bot.Calls.Last().Text);
        var copy = Assert.Single(await a.Store.ReceiptsAsync(request.Id, null, null, Ct));
        Assert.Equal("kim", copy.Target.Recipient);
        await b.Handle(copy);
        Assert.Equal("kim", (await a.Requests.GetAsync(request.Id))!.AnsweredBy);

        // A check that finds no access ends the choice: coming back does not revive it, nor the buttons from before.
        request = await a.Ask();
        copy = Assert.Single(await a.Store.ReceiptsAsync(request.Id, null, null, Ct));
        await Close(db, way);
        var sent = bot.Calls.Count;
        await a.Relay.CompleteAsync(session, "Later", Ct);
        await a.Drain();
        Assert.Equal(sent, bot.Calls.Count);
        await Return(db, way);
        await b.Handle(copy);
        Assert.Contains("no longer valid", bot.Calls.Last().Text);
        Assert.Equal(DecisionRequest.Pending, (await a.Requests.GetAsync(request.Id))!.Status);
        Assert.Equal(SharedMessages.None, (await Listed(db)).Messages);
    }

    [PostgreSqlFact]
    public async Task AViewerCannotSwitchOn_AndBecomingOneEndsTheChoice()
    {
        await using var db = await SetupChoices();
        var a = new Replica(db, new DecisionRelayPostgresTests.RecordingTelegram());
        foreach (var way in new[] { "group", "project" }) await Open(db, way, ShareRole.Viewer);
        Assert.False(await a.Store.SetAsync("kim", "s", true, Ct));
        Assert.False(await a.Store.SetProjectAsync("kim", "p", true, Ct));
        Assert.Empty(await a.Store.ProjectsAsync("kim", Ct));
        Assert.Null((await Listed(db)).Messages);
        foreach (var way in new[] { "group", "project" }) await Open(db, way);
        Assert.True(await a.Store.SetAsync("kim", "s", true, Ct));
        foreach (var way in new[] { "group", "project" }) await Open(db, way, ShareRole.Viewer);
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
        foreach (var way in new[] { "group", "project" }) await Open(db, way);
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
    }

    [PostgreSqlFact]
    public async Task ADirectViewerWhoMayWriteThroughAGroupCanSwitchOn()
    {
        await using var db = await SetupChoices();
        var a = new Replica(db, new DecisionRelayPostgresTests.RecordingTelegram());
        await db.Shares.UpsertDirectAsync("owner", "s", "kim", ShareRole.Viewer);
        await Open(db, "group");
        Assert.Equal(SharedMessages.None, (await Listed(db)).Messages);
        Assert.True(await a.Store.SetAsync("kim", "s", true, Ct));
        Assert.Equal("kim", Assert.Single(await a.Store.CandidatesAsync("s", "owner", Ct)).Recipient);
    }

    [PostgreSqlFact]
    public async Task AProjectSendsQuestionsDecisionsAndFailuresOfAllItsSessions_ButNoResults()
    {
        await using var db = await SetupChoices();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        await Open(db, "project's group");
        Assert.Equal([new SharedProjectMessages("p", "Shop", "owner", false)], await a.Store.ProjectsAsync("kim", Ct));
        // Not for the owner, who is in the group too, nor for somebody outside.
        foreach (var other in new[] { "owner", "sam" })
        {
            Assert.Empty(await a.Store.ProjectsAsync(other, Ct));
            Assert.False(await a.Store.SetProjectAsync(other, "p", true, Ct));
        }
        Assert.False(await a.Store.SetProjectAsync("kim", "q", true, Ct));
        Assert.True(await a.Store.SetProjectAsync("kim", "p", true, Ct));
        Assert.True(Assert.Single(await a.Store.ProjectsAsync("kim", Ct)).Enabled);
        var listed = await Listed(db);
        Assert.Equal((true, SharedMessages.Questions, true), (listed.SendMessages, listed.Messages, listed.ProjectMessages));

        var session = (await db.Sessions.GetByIdAsync("s"))!;
        await a.Relay.CompleteAsync(session, "Result", Ct);
        await a.Relay.NotifyAsync(session, "finished", "Result");
        await a.Relay.ApprovalAsync(session, Ct);
        await a.Drain();
        Assert.Empty(bot.Calls);
        await a.AskQuestion("Which one?");
        Assert.Contains("You switched on questions and failures from all sessions in Shop.", Assert.Single(bot.Calls).Text);
        Assert.Contains("https://example.com", bot.Calls.Last().Text);
        await a.Ask();
        await a.Relay.NotifyAsync(session, "failed", "Session failed.");
        await a.Relay.CompleteAsync(session, "stopped with an error", true, Ct);
        await a.Drain();
        Assert.Equal(4, bot.Calls.Count(c => c.Method == "sendMessage"));
        Assert.DoesNotContain("You switched on", bot.Calls.Last().Text);

        // A session that joins later is covered, one that leaves is not, and the choice for the project stays.
        await db.ExecuteAsync("UPDATE sessions SET project_id = 'p' WHERE id = 'elsewhere'");
        Assert.Equal("kim", Assert.Single(await a.Store.CandidatesAsync("elsewhere", "owner", Ct)).Recipient);
        await db.ExecuteAsync("UPDATE sessions SET project_id = NULL WHERE id = 'elsewhere'");
        Assert.Empty(await a.Store.CandidatesAsync("elsewhere", "owner", Ct));
        Assert.Single(await a.Store.CandidatesAsync("s", "owner", Ct));
    }

    [PostgreSqlFact]
    public async Task TheChoiceForASessionComesBeforeTheOneForItsProject()
    {
        await using var db = await SetupChoices();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        await Open(db, "project");
        await a.Store.SetProjectAsync("kim", "p", true, Ct);
        var request = await a.Ask();
        var copy = Assert.Single(await a.Store.ReceiptsAsync(request.Id, null, null, Ct));
        // More messages: what is open can still be answered.
        Assert.True(await a.Store.SetAsync("kim", "s", true, Ct));
        Assert.Equal(SharedMessages.All, (await Listed(db)).Messages);
        Assert.True(await a.Store.CurrentAsync(copy.Target, Ct));
        // Off in the chat is for this session, and following the project again does not revive the old buttons.
        await a.Handle(copy, button: "off");
        Assert.Contains("turned off", bot.Calls.Last().Text);
        Assert.Equal(SharedMessages.None, (await Listed(db)).Messages);
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
        Assert.True(Assert.Single(await a.Store.ProjectsAsync("kim", Ct)).Enabled);
        await a.Store.ResetAsync("kim", "s", Ct);
        Assert.Equal(SharedMessages.Questions, (await Listed(db)).Messages);
        await a.Handle(copy);
        Assert.Contains("no longer valid", bot.Calls.Last().Text);
        // The project off and on again does not revive them either.
        request = await a.Ask();
        copy = Assert.Single(await a.Store.ReceiptsAsync(request.Id, null, null, Ct));
        Assert.True(await a.Store.SetProjectAsync("kim", "p", false, Ct));
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
        Assert.True(await a.Store.SetProjectAsync("kim", "p", true, Ct));
        Assert.False(await a.Store.CurrentAsync(copy.Target, Ct));
    }

    [PostgreSqlFact]
    public async Task ADirectShareIsOnAsBefore_AndSwitchedOffItStaysOffInASwitchedOnProject()
    {
        await using var db = await SetupChoices();
        var a = new Replica(db, new DecisionRelayPostgresTests.RecordingTelegram());
        await Open(db, "project");
        await a.Store.SetProjectAsync("kim", "p", true, Ct);
        await db.Shares.UpsertDirectAsync("owner", "s", "kim", ShareRole.Collaborator);
        Assert.Equal(SharedChatStore.FromShare, Assert.Single(await a.Store.CandidatesAsync("s", "owner", Ct, everything: true)).Source);
        Assert.Equal((SharedMessages.All, false), ((await Listed(db)).Messages, (await Listed(db)).ProjectMessages));
        Assert.True(await a.Store.SetAsync("kim", "s", false, Ct));
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
        await db.Shares.DeleteDirectAsync("owner", "s", "kim");
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
        // A hub of the version before knows only the switch of the share.
        await a.Store.ResetAsync("kim", "s", Ct);
        await db.Shares.UpsertDirectAsync("owner", "s", "kim", ShareRole.Collaborator);
        await db.ExecuteAsync("UPDATE session_shares SET send_messages = false WHERE recipient_owner = 'kim'");
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
        Assert.Equal(SharedMessages.None, (await Listed(db)).Messages);
    }

    [PostgreSqlFact]
    public async Task AParentsSwitchDoesNotCoverItsChildren()
    {
        await using var db = await SetupChoices();
        var a = new Replica(db, new DecisionRelayPostgresTests.RecordingTelegram());
        await Open(db, "parent");
        Assert.Single(await a.Store.CandidatesAsync("parent", "owner", Ct));
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
    }

    [PostgreSqlFact]
    public async Task OnlyAClearEndDeletesAChoice()
    {
        await using var db = await SetupChoices();
        var a = new Replica(db, new DecisionRelayPostgresTests.RecordingTelegram());
        await Open(db, "group");
        await Open(db, "project's group");
        await a.Store.SetProjectAsync("kim", "p", true, Ct);
        await a.Store.SetAsync("kim", "s", true, Ct);
        var target = Assert.Single(await a.Store.CandidatesAsync("s", "owner", Ct));

        // No licence for a while.
        var unlicensed = new SharedChatStore(db.Configuration, new SessionAccessService(db.Shares, new FakeEnterpriseLicense(false)));
        Assert.False(await unlicensed.CurrentAsync(target, Ct));
        Assert.Single(await a.Store.CandidatesAsync("s", "owner", Ct));

        // The identity provider does not answer for too long. Nothing is sent, and the choice waits.
        Assert.Equal(1, await db.Groups.ExpireIdpGroupsAsync("kim", TimeSpan.Zero));
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
        Assert.False(await a.Store.CurrentAsync(target, Ct));
        await db.Groups.ReplaceGroupsAsync("kim", ["ops"]);
        Assert.Single(await a.Store.CandidatesAsync("s", "owner", Ct));
        Assert.True(Assert.Single(await a.Store.ProjectsAsync("kim", Ct)).Enabled);

        // The check itself fails.
        await db.ExecuteAsync("ALTER TABLE project_shares RENAME TO project_shares_gone");
        await Assert.ThrowsAnyAsync<Exception>(() => a.Store.CandidatesAsync("s", "owner", Ct));
        await Assert.ThrowsAnyAsync<Exception>(() => a.Store.CurrentAsync(target, Ct));
        await db.ExecuteAsync("ALTER TABLE project_shares_gone RENAME TO project_shares");
        Assert.Single(await a.Store.CandidatesAsync("s", "owner", Ct));

        // The provider says that they left.
        await db.Groups.ReplaceGroupsAsync("kim", []);
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
        await db.Groups.ReplaceGroupsAsync("kim", ["ops"]);
        Assert.Empty(await a.Store.CandidatesAsync("s", "owner", Ct));
        Assert.False(Assert.Single(await a.Store.ProjectsAsync("kim", Ct)).Enabled);
    }

    [PostgreSqlFact]
    public async Task LeavingTheGroupBetweenTheCheckAndTheAnswerStopsTheAnswer()
    {
        await using var db = await SetupChoices();
        var a = new Replica(db, new DecisionRelayPostgresTests.RecordingTelegram());
        await Open(db, "group");
        await a.Store.SetAsync("kim", "s", true, Ct);
        var request = await a.Ask();
        var copy = Assert.Single(await a.Store.ReceiptsAsync(request.Id, null, null, Ct));
        await db.Groups.ReplaceGroupsAsync("kim", []);
        // The last step alone, as if every check before it had passed.
        var answer = new DecisionResolution(DecisionRequest.Answered, "Yes", 0, "kim", "telegram", "Yes");
        typeof(DecisionResolution).GetProperty("Receipt", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!.SetValue(answer, copy);
        Assert.Null(await a.Requests.ResolveAsync(request.Id, answer));
        await db.Groups.ReplaceGroupsAsync("kim", ["ops"]);
        Assert.NotNull(await a.Requests.ResolveAsync(request.Id, answer));
    }

    [PostgreSqlFact]
    public async Task PurgeAndHandoverLeaveNoChoice()
    {
        await using var db = await SetupChoices();
        var a = new Replica(db, new DecisionRelayPostgresTests.RecordingTelegram());
        await Open(db, "group");
        await Open(db, "project");
        await a.Store.SetAsync("kim", "s", true, Ct);
        await a.Store.SetProjectAsync("kim", "p", true, Ct);
        await a.Ask();
        await new AccountPurgeStore(db.Configuration, NullLogger<AccountPurgeStore>.Instance).PurgeAsync("kim", []);
        foreach (var table in new[] { "session_message_choices", "project_message_choices", "shared_chat_receipts" })
            Assert.Equal(0L, await db.ScalarAsync<long>($"SELECT count(*) FROM {table}"));
    }

    /// <summary>Somebody with many sessions: their copies leave room for their own messages to the same chat.</summary>
    [PostgreSqlFact]
    public async Task ManySwitchedOnSessionsAreSentOneByOne_AndTheOwnersMessageDoesNotWait()
    {
        await using var db = await SetupChoices();
        for (var i = 0; i < 12; i++) await db.AddSessionAsync("owner", $"many{i}");
        await db.ExecuteAsync("UPDATE sessions SET project_id = 'p' WHERE id LIKE 'many%'");
        await Open(db, "project");
        var bot = new OneASecond();
        var a = new Replica(db, bot, pause: TimeSpan.FromMilliseconds(300));
        await a.Store.SetProjectAsync("kim", "p", true, Ct);
        for (var i = 0; i < 12; i++) await a.Relay.CompleteAsync((await db.Sessions.GetByIdAsync($"many{i}"))!, $"failed {i}", true, Ct);
        await bot.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var watch = System.Diagnostics.Stopwatch.StartNew();
        // kim's own session, through the queue of its own that the owner's messages have.
        var own = new ChatDeliveries(NullLogger<ChatDeliveries>.Instance);
        own.Enqueue("kims", "telegram", async ct => await a.Telegram.SendMessageAsync("21", "own message", null, null, ct));
        await own.DrainAsync();
        Assert.True(bot.Texts.Count < 6, $"{bot.Texts.Count} copies were sent before the own message");
        Assert.Contains("own message", bot.Texts);
        await a.Drain();
        Assert.Equal(13, bot.Texts.Count);
        Assert.Equal(1, bot.MostAtOnce);
    }

    private sealed class OneASecond : HttpMessageHandler
    {
        private int _now, _id;
        public int MostAtOnce;
        public TaskCompletionSource Arrived { get; } = new();
        public System.Collections.Concurrent.ConcurrentQueue<string> Texts { get; } = new();
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            using var json = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            var text = json.RootElement.GetProperty("text").GetString()!;
            var copy = text != "own message";
            if (copy) MostAtOnce = Math.Max(MostAtOnce, Interlocked.Increment(ref _now));
            await Task.Delay(20, ct);
            if (copy) Interlocked.Decrement(ref _now);
            Texts.Enqueue(text);
            Arrived.TrySetResult();
            return new(HttpStatusCode.OK) { Content = new StringContent(JsonSerializer.Serialize(new { ok = true, result = new { message_id = Interlocked.Increment(ref _id) } })) };
        }
    }
}
