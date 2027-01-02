using System.Net;
using System.Reflection;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Signal;
using AgentHub.Api.Models;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>#365: a deleted session leaves no chat binding behind, on any platform.</summary>
public class ChatSessionDeletionPostgresTests
{
    private static Task AddSession(PostgresPurgeDatabase db, string id, string owner = "alice", int minutesOld = 0)
        => db.Sessions.UpsertAsync(new SessionRecord
        {
            Id = id, Owner = owner, Title = "Title " + id, CallbackToken = "cb-" + id,
            LastActivityAt = DateTime.UtcNow.AddMinutes(-minutesOld)
        });

    [PostgreSqlFact]
    public async Task RemoveSession_DropsEveryPlatformsBinding_AndLeavesAMarker()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        await AddSession(db, "gone");
        await AddSession(db, "kept");
        await db.Bindings.UpsertAsync(new("telegram", "gone", "alice", "chat-1", "77", null, false));
        await db.Bindings.UpsertAsync(new("signal", "gone", "alice", "+100", null, null, false));
        await db.Bindings.UpsertAsync(new("telegram", "kept", "alice", "chat-1", null, null, false));
        await db.Bindings.SetActiveAsync("telegram", "chat-1", "gone");
        await db.Bindings.RecordMessageAsync("telegram", "chat-1", "1", "gone");
        await db.Bindings.RecordMessageAsync("signal", "+100", "2", "gone");
        await db.Bindings.RecordMessageAsync("telegram", "chat-1", "3", "kept");

        await db.Bindings.RemoveSessionAsync("gone", "Release notes");
        // A delete retried after a later step failed runs the cleanup again.
        await db.Bindings.RemoveSessionAsync("gone", "Release notes");

        Assert.Null(await db.Bindings.GetAsync("telegram", "gone"));
        Assert.Null(await db.Bindings.GetAsync("signal", "gone"));
        Assert.Null(await db.Bindings.GetActiveAsync("telegram", "chat-1"));
        Assert.Null(await db.Bindings.GetSessionByMessageAsync("telegram", "chat-1", "1"));
        Assert.Null(await db.Bindings.GetSessionByMessageAsync("signal", "+100", "2"));
        Assert.Equal("kept", await db.Bindings.GetSessionByMessageAsync("telegram", "chat-1", "3"));
        Assert.NotNull(await db.Bindings.GetAsync("telegram", "kept"));

        var active = await db.Bindings.GetDeletedActiveAsync("telegram", "chat-1");
        Assert.Equal(new DeletedChatSession("telegram", "gone", "alice", "chat-1", "77", "Release notes", true), active);
        Assert.Equal("gone", (await db.Bindings.GetDeletedByThreadAsync("telegram", "chat-1", "77"))?.SessionId);
        Assert.False((await db.Bindings.GetDeletedAsync("signal", "gone"))!.WasActive);
    }

    [PostgreSqlFact]
    public async Task ChoosingAnotherSession_RetiresTheDeletedAnswer()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        await AddSession(db, "gone");
        await AddSession(db, "next");
        await db.Bindings.UpsertAsync(new("telegram", "gone", "alice", "chat-1", null, null, false));
        await db.Bindings.UpsertAsync(new("telegram", "next", "alice", "chat-1", null, null, false));
        await db.Bindings.SetActiveAsync("telegram", "chat-1", "gone");
        await db.Bindings.RemoveSessionAsync("gone", null);
        Assert.NotNull(await db.Bindings.GetDeletedActiveAsync("telegram", "chat-1"));

        await db.Bindings.SetActiveAsync("telegram", "chat-1", "next");

        Assert.Null(await db.Bindings.GetDeletedActiveAsync("telegram", "chat-1"));
        Assert.NotNull(await db.Bindings.GetDeletedAsync("telegram", "gone"));
    }

    [PostgreSqlFact]
    public async Task Prune_RemovesBindingsOfSessionsThatNoLongerExist()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        await AddSession(db, "live");
        await db.Bindings.UpsertAsync(new("telegram", "live", "alice", "chat-1", null, null, false));
        // What deletes before #365 left behind, one of them the chat's active session.
        await db.Bindings.UpsertAsync(new("telegram", "e8d5", "alice", "chat-1", null, null, false));
        await db.Bindings.UpsertAsync(new("signal", "f00d", "alice", "+100", null, null, false));
        await db.Bindings.SetActiveAsync("telegram", "chat-1", "e8d5");
        await db.Bindings.RecordMessageAsync("telegram", "chat-1", "1", "e8d5");
        await db.Bindings.RecordMessageAsync("telegram", "chat-1", "2", "live");

        Assert.Equal(2, await db.Bindings.PruneAsync());
        Assert.Equal(0, await db.Bindings.PruneAsync());

        Assert.Equal(new[] { "live" }, (await db.Bindings.ListByChatAsync("telegram", "chat-1")).Select(b => b.SessionId));
        Assert.Null(await db.Bindings.GetAsync("signal", "f00d"));
        Assert.Null(await db.Bindings.GetSessionByMessageAsync("telegram", "chat-1", "1"));
        Assert.Equal("live", await db.Bindings.GetSessionByMessageAsync("telegram", "chat-1", "2"));
        Assert.Equal("e8d5", (await db.Bindings.GetDeletedActiveAsync("telegram", "chat-1"))?.SessionId);
    }

    [PostgreSqlFact]
    public async Task Prune_ForgetsMarkersAndReplyRoutingAfterThirtyDays()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        await AddSession(db, "live");
        await db.Bindings.UpsertAsync(new("telegram", "old", "alice", "chat-1", null, null, false));
        await db.Bindings.UpsertAsync(new("telegram", "new", "alice", "chat-1", null, null, false));
        await db.Bindings.RemoveSessionAsync("old", null);
        await db.Bindings.RemoveSessionAsync("new", null);
        await db.Bindings.RecordMessageAsync("telegram", "chat-1", "1", "live");
        await db.ExecAsync("""
            UPDATE chat_deleted_sessions SET deleted_at = now() - interval '31 days' WHERE session_id = 'old';
            UPDATE chat_messages SET created_at = now() - interval '31 days';
            """);

        await db.Bindings.PruneAsync();

        Assert.Null(await db.Bindings.GetDeletedAsync("telegram", "old"));
        Assert.NotNull(await db.Bindings.GetDeletedAsync("telegram", "new"));
        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM chat_messages"));
    }

    [PostgreSqlFact]
    public async Task AccountPurge_RemovesTheMarkersAndBindings()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        await db.Bindings.UpsertAsync(new("signal", "live", "alice", "+100", null, null, true));
        await db.Bindings.UpsertAsync(new("telegram", "gone", "alice", "chat-1", null, null, true));
        await db.Bindings.UpsertAsync(new("telegram", "other", "bob", "chat-2", null, null, true));
        await db.Bindings.RemoveSessionAsync("gone", "secret title");
        await db.Bindings.RemoveSessionAsync("other", null);

        await db.CreatePurgeStore().PurgeAsync("alice", ["gone", "live"]);

        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM chat_deleted_sessions WHERE owner = 'alice'"));
        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM chat_session_bindings WHERE owner = 'alice'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM chat_deleted_sessions WHERE owner = 'bob'"));
    }

    // ---------------------------------------------------------------------- Signal

    [PostgreSqlFact]
    public async Task Signal_SessionsListsOnlyExistingSessions_AndAnswersForTheDeletedActiveOne()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        var signal = await SignalRig.CreateAsync(db);
        await AddSession(db, "aaaa1111", minutesOld: 60);
        await AddSession(db, "bbbb2222", minutesOld: 1);
        foreach (var id in new[] { "aaaa1111", "bbbb2222", "dead3333" })
            await db.Bindings.UpsertAsync(new("signal", id, "alice", SignalRig.Number, null, null, false));
        await db.Bindings.SetActiveAsync("signal", SignalRig.Number, "aaaa1111");

        await signal.SendAsync("!sessions");
        Assert.Equal("Title bbbb2222 (#bbbb) · Pending\nTitle aaaa1111 (#aaaa) · Pending · active", signal.Sent.Last());

        await db.Bindings.RemoveSessionAsync("aaaa1111", "Title aaaa1111");
        await db.Sessions.DeleteAsync("aaaa1111");
        await signal.SendAsync("please continue");
        Assert.Equal("🗑 The active session Title aaaa1111 (#aaaa) was deleted. !sessions lists the remaining ones, !use <tag> picks one.",
            signal.Sent.Last());
        await signal.SendAsync("!use dead");
        Assert.Equal("No session matches that tag.", signal.Sent.Last());
        await signal.SendAsync("!sessions");
        Assert.Equal("Title bbbb2222 (#bbbb) · Pending", signal.Sent.Last());
    }

    [PostgreSqlFact]
    public async Task Signal_ShowsThePreparedTitleEverywhere()
    {
        const string raw = "example-value-0123456789";
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        var signal = await SignalRig.CreateAsync(db);
        await AddSession(db, "aaaa1111");
        var session = (await db.Sessions.GetByIdAsync("aaaa1111"))!;
        session.Title = $"Deploy {raw}";
        await db.Sessions.UpsertAsync(session);
        await signal.Notifier.NotifyAsync(session, "question", "Hello");
        await signal.SendAsync("!sessions");
        await signal.SendAsync("!use aaaa");
        await db.Bindings.RemoveSessionAsync("aaaa1111", session.Title);
        await db.Sessions.DeleteAsync("aaaa1111");
        await signal.SendAsync("please continue");
        // The header, the message, the list, the choice, and the answer for the deleted session.
        Assert.Equal(5, signal.Sent.Count);
        Assert.All(signal.Sent, text => { Assert.Contains("Deploy [secret:TOKEN]", text); Assert.DoesNotContain(raw, text); });
    }

    [PostgreSqlFact]
    public async Task Signal_ExpiryNoticeAfterTheDeleteStillReachesTheChat()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        var signal = await SignalRig.CreateAsync(db);
        await AddSession(db, "exp1");
        await db.Bindings.UpsertAsync(new("signal", "exp1", "alice", SignalRig.Number, null, null, false));
        await db.Bindings.RemoveSessionAsync("exp1", "Nightly");

        await signal.Notifier.NotifyAsync(new SessionRecord { Id = "exp1", Owner = "alice", Title = "Nightly", CallbackToken = "x" },
            SessionExpirySweepService.NotifierEvent, "deleted automatically");

        Assert.Equal("🏁 session-expired — deleted automatically", signal.Sent.Single());
        // No reply-routing row for a session that no longer exists.
        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM chat_messages"));
    }

    [PostgreSqlFact]
    public async Task Signal_UseAcceptsDisplayedTagsAndRejectsEmptyTags()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        var signal = await SignalRig.CreateAsync(db);
        await AddSession(db, "ab121111");
        await AddSession(db, "bbbb2222");
        foreach (var id in new[] { "ab121111", "bbbb2222" })
            await db.Bindings.UpsertAsync(new("signal", id, "alice", SignalRig.Number, null, null, false));
        foreach (var tag in new[] { "ab12", "#ab12", "  #AB12  " })
        {
            await db.Bindings.SetActiveAsync("signal", SignalRig.Number, "bbbb2222");
            await signal.SendAsync("!use " + tag);
            Assert.Equal("ab121111", (await db.Bindings.GetActiveAsync("signal", SignalRig.Number))?.SessionId);
            Assert.StartsWith("✅ Plain replies now go to Title ab121111 (#ab12) until you choose another.", signal.Sent.Last());
        }
        foreach (var tag in new[] { "", "#", " #  " })
        {
            await db.Bindings.SetActiveAsync("signal", SignalRig.Number, "bbbb2222");
            await signal.SendAsync("!use " + tag);
            Assert.Equal("Usage: !use #ab12 or !use ab12. !use auto (or !unpin) follows the newest session.", signal.Sent.Last());
            Assert.Equal("bbbb2222", (await db.Bindings.GetActiveAsync("signal", SignalRig.Number))?.SessionId);
        }
    }

    // #398: !use pins the chat; a question from another session is posted but takes nothing over.
    [PostgreSqlFact]
    public async Task Signal_UsePinsTheChat_UntilUnpin_AndADeletedPinIsAnErrorNotAFallback()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        var signal = await SignalRig.CreateAsync(db);
        var a = new SessionRecord { Id = "aaaa1111", Owner = "alice", Title = "Release notes", CallbackToken = "cb-a" };
        var b = new SessionRecord { Id = "bbbb2222", Owner = "alice", Title = "Nightly", CallbackToken = "cb-b" };
        await db.Sessions.UpsertAsync(a);
        await db.Sessions.UpsertAsync(b);
        async Task<string?> Active() => (await db.Bindings.GetActiveAsync("signal", SignalRig.Number))?.SessionId;

        await signal.Notifier.NotifyAsync(a, "question", "first?");
        await signal.Notifier.NotifyAsync(b, "question", "second?");
        Assert.Equal("bbbb2222", await Active()); // no pin: the newest session to speak

        await signal.SendAsync("!use aaaa");
        Assert.Equal("aaaa1111", (await db.Bindings.GetPinAsync("signal", SignalRig.Number))?.SessionId);
        await signal.Notifier.NotifyAsync(b, "question", "still there?");
        Assert.Contains("still there?", signal.Sent.Last());
        Assert.Equal("aaaa1111", await Active());

        await db.Bindings.RemoveSessionAsync("aaaa1111", "Release notes");
        await db.Sessions.DeleteAsync("aaaa1111");
        await signal.Notifier.NotifyAsync(b, "question", "anyone?");
        Assert.Null(await Active());
        await signal.SendAsync("please continue");
        Assert.Equal("🗑 The session you selected with !use, Release notes (#aaaa), was deleted. !sessions lists the remaining ones,"
            + " !use <tag> picks one, !unpin follows the newest session again.", signal.Sent.Last());

        await signal.SendAsync("!use auto");
        Assert.StartsWith("✅ Plain replies follow the newest session again", signal.Sent.Last());
        Assert.Null(await db.Bindings.GetPinAsync("signal", SignalRig.Number));
        await signal.Notifier.NotifyAsync(b, "question", "now?");
        Assert.Equal("bbbb2222", await Active());
        await signal.SendAsync("!unpin");
        Assert.Equal("Plain replies already follow the newest session.", signal.Sent.Last());
    }

    // A pin made under an account the chat is no longer linked to must not freeze the new owner's chat.
    [PostgreSqlFact]
    public async Task Follow_DropsAPinOfAnotherOwner()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        await db.Bindings.UpsertAsync(new("telegram", "old1", "mallory", "chat-1", null, null, false));
        await db.Bindings.UpsertAsync(new("telegram", "new1", "alice", "chat-1", null, null, false));
        await db.Bindings.PinAsync("telegram", "chat-1", "old1", "mallory");

        await db.Bindings.FollowAsync("telegram", "chat-1", "new1", "alice");

        Assert.Null(await db.Bindings.GetPinAsync("telegram", "chat-1"));
        Assert.Equal("new1", (await db.Bindings.GetActiveAsync("telegram", "chat-1"))?.SessionId);
    }

    // A notification whose update waits on a /use still in flight must not overwrite that /use.
    [PostgreSqlFact]
    public async Task Follow_WaitingOnAConcurrentPin_DoesNotOverwriteIt()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        foreach (var id in new[] { "pinned", "other" })
            await db.Bindings.UpsertAsync(new("telegram", id, "alice", "chat-1", null, null, false));

        // The /use, held open mid-transaction: PinAsync's statements, uncommitted.
        await using var source = Npgsql.NpgsqlDataSource.Create(db.Config["ConnectionStrings:Postgres"]!);
        await using var conn = await source.OpenConnectionAsync();
        await using var tx = await conn.BeginTransactionAsync();
        await using (var cmd = new Npgsql.NpgsqlCommand("""
            SELECT pg_advisory_xact_lock(hashtext('chat-active:telegram:chat-1'));
            UPDATE chat_session_bindings SET active = (session_id = 'pinned') WHERE platform = 'telegram' AND chat_id = 'chat-1';
            INSERT INTO chat_pins (platform, chat_id, session_id, owner) VALUES ('telegram', 'chat-1', 'pinned', 'alice');
            """, conn, tx))
            await cmd.ExecuteNonQueryAsync();

        var follow = db.Bindings.FollowAsync("telegram", "chat-1", "other", "alice");
        await Task.Delay(500);
        Assert.False(follow.IsCompleted); // it waits for the /use
        await tx.CommitAsync();
        await follow;

        Assert.Equal("pinned", (await db.Bindings.GetActiveAsync("telegram", "chat-1"))?.SessionId);
    }

    // /new moves an existing pin to the session it started; it does not create one.
    [PostgreSqlFact]
    public async Task Choose_MovesAPin_ButDoesNotCreateOne()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        foreach (var id in new[] { "s1", "s2", "s3" })
            await db.Bindings.UpsertAsync(new("telegram", id, "alice", "chat-1", null, null, false));

        await db.Bindings.ChooseAsync("telegram", "chat-1", "s1");
        Assert.Null(await db.Bindings.GetPinAsync("telegram", "chat-1"));
        await db.Bindings.PinAsync("telegram", "chat-1", "s2", "alice");
        await db.Bindings.ChooseAsync("telegram", "chat-1", "s3");

        Assert.Equal("s3", (await db.Bindings.GetPinAsync("telegram", "chat-1"))?.SessionId);
        Assert.Equal("s3", (await db.Bindings.GetActiveAsync("telegram", "chat-1"))?.SessionId);
        await db.Bindings.FollowAsync("telegram", "chat-1", "s1", "alice");
        Assert.Equal("s3", (await db.Bindings.GetActiveAsync("telegram", "chat-1"))?.SessionId);
    }

    // #1120: in the conversation there is, never a new one, and nothing about a switch that worked.
    [PostgreSqlFact]
    public async Task Signal_TellsAboutAnAccount_OnlyInAnExistingConversation()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        var signal = await SignalRig.CreateAsync(db);
        var session = new SessionRecord { Id = "aaaa1111", Owner = "alice", Title = "Nightly", CallbackToken = "cb-a" };
        await db.Sessions.UpsertAsync(session);

        Assert.False(await signal.Notifier.HasConversationAsync(session, default));
        await signal.Notifier.NotifyAsync(session, "account-exhausted", "at its limit");
        Assert.Empty(signal.Sent);

        await db.Bindings.UpsertAsync(new("signal", "aaaa1111", "alice", SignalRig.Number, null, null, false));
        Assert.True(await signal.Notifier.HasConversationAsync(session, default));
        await signal.Notifier.NotifyAsync(session, "account-switched", "moved");
        await signal.Notifier.NotifyAsync(session, "account-exhausted", "at its limit");
        Assert.Equal("🤖 Nightly (#aaaa)\n⚠️ at its limit", Assert.Single(signal.Sent));
        // Quoting it reaches the session, as with its other messages.
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM chat_messages WHERE session_id = 'aaaa1111'"));
    }

    [PostgreSqlFact]
    public async Task Signal_TheQuestionFollowsTheHeader_AndAnswersFindTheirMessage()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        var signal = await SignalRig.CreateAsync(db);
        var session = new SessionRecord { Id = "aaaa1111", Owner = "alice", Title = "Nightly", CallbackToken = "cb-a" };
        await db.Sessions.UpsertAsync(session);

        await signal.Notifier.NotifyAsync(session, "question", "Which colour?");
        await signal.Notifier.NotifyAsync(session, "question", "And which size?");
        Assert.Collection(signal.Sent,
            header => Assert.Contains("Quote a message of this session", header),
            first => Assert.Contains("Which colour?", first),
            second => Assert.Contains("And which size?", second));
        Assert.Equal(SignalRig.Number, (await db.Bindings.GetAsync("signal", "aaaa1111"))?.ChatId);
        Assert.Equal("aaaa1111", await db.Bindings.GetSessionByMessageAsync("signal", SignalRig.Number, "1002"));

        Assert.True(await signal.Permissions.CreateAsync(new() { Id = "p1", SessionId = "aaaa1111", Owner = "alice", Tool = "Bash" }));
        Assert.True(await signal.Prompts.PostAsync((await signal.Permissions.GetAsync("p1"))!));
        Assert.StartsWith("🔒 The agent wants to use Bash", signal.Sent.Last());
        await signal.DispatchAsync(new { reaction = new { emoji = "👍", targetSentTimestamp = 1004 } });
        Assert.Equal("allow", await signal.Permissions.GetDecisionAsync("p1"));
        Assert.Equal("✅ Allowed — Bash", signal.Sent.Last());
    }

    internal sealed class SignalRig
    {
        public const string Number = "+15550100";
        /// <summary>Every message text the client sent, in order.</summary>
        public required List<string> Sent { get; init; }
        public required SignalReceiveService Receiver { get; init; }
        public required SignalNotifier Notifier { get; init; }
        public required PermissionStore Permissions { get; init; }
        public required SignalPermissionNotifier Prompts { get; init; }

        public static async Task<SignalRig> CreateAsync(PostgresPurgeDatabase db, ApprovalSharingPolicy? sharing = null)
        {
            await db.Users.RecordLoginAsync("alice", null, null);
            await db.Users.SetSignalNumberAsync("alice", Number);
            await db.Users.SetSignalVerifiedAsync("alice", true);
            await db.Users.SetSignalEnabledAsync("alice", true);
            var permissions = new PermissionStore(db.Config, sharing);
            await permissions.InitializeAsync();
            var opts = new SignalOptions { Enabled = true, ApiUrl = "http://signal.example.com", Number = "+15550000" };
            var sent = new List<string>();
            var client = new SignalClient(new RecordingFactory(sent), opts, NullLogger<SignalClient>.Instance);
            var sessions = DispatchProxy.Create<ISessionService, StoredSessions>();
            ((StoredSessions)sessions).Store = db.Sessions;
            var indicator = new WorkingIndicator();
            var receiver = new SignalReceiveService(opts, client, db.Bindings, db.Users, permissions, sessions,
                new ChatRepoService(null!, NullLogger<ChatRepoService>.Instance), indicator, null!, db.Config,
                NullLogger<SignalReceiveService>.Instance);
            var notifier = new SignalNotifier(opts, client, db.Bindings, db.Users, indicator, db.Config, NullLogger<SignalNotifier>.Instance, new ChatTitles(() => sessions));
            return new SignalRig { Sent = sent, Receiver = receiver, Notifier = notifier, Permissions = permissions,
                Prompts = new(opts, client, db.Bindings, db.Users, permissions) };
        }

        public Task SendAsync(string text) => DispatchAsync(new { message = text });

        public async Task DispatchAsync(object dataMessage)
        {
            var json = JsonSerializer.Serialize(new { envelope = new { sourceNumber = Number, timestamp = 1, dataMessage } });
            await (Task)typeof(SignalReceiveService).GetMethod("DispatchAsync", BindingFlags.NonPublic | BindingFlags.Instance)!
                .Invoke(Receiver, [SignalEnvelope.Parse(json)!, CancellationToken.None])!;
        }
    }

    /// <summary>Session lookups answered from the real session table: a deleted row is a deleted session.</summary>
    public class StoredSessions : DispatchProxy
    {
        public PostgresSessionStore Store = null!;
        protected override object? Invoke(MethodInfo? method, object?[]? args) => method!.Name switch
        {
            nameof(ISessionService.ListSessionsAsync) => ListAsync((string)args![0]!),
            nameof(ISessionService.OwnerMaskAsync) => Task.FromResult<Func<string, string>>(text => text.Replace("example-value-0123456789", "[secret:TOKEN]")),
            nameof(ISessionService.GetSessionAsync) => GetAsync((string)args![0]!, (string)args[1]!),
            _ => throw new NotSupportedException(method.Name)
        };

        private async Task<IReadOnlyList<SessionInfo>> ListAsync(string owner)
            => (await Store.ListAsync(owner)).Select(Info).ToList();

        private async Task<SessionInfo?> GetAsync(string owner, string id)
            => await Store.GetAsync(owner, id) is { } r ? Info(r) : null;

        private static SessionInfo Info(SessionRecord r) => new()
        {
            Id = r.Id, Owner = r.Owner, Title = r.Title, Mode = r.Mode, Phase = "Pending", LastActivityAt = r.LastActivityAt
        };
    }

    private sealed class RecordingFactory(List<string> sent) : IHttpClientFactory
    {
        private readonly Recorder _recorder = new(sent);
        public HttpClient CreateClient(string name) => new(_recorder, disposeHandler: false);

        private sealed class Recorder(List<string> sent) : HttpMessageHandler
        {
            private long _timestamp = 1000;
            protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
            {
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
                lock (sent) sent.Add(body.RootElement.GetProperty("message").GetString()!);
                return new HttpResponseMessage(HttpStatusCode.OK)
                { Content = new StringContent($"{{\"timestamp\":\"{Interlocked.Increment(ref _timestamp)}\"}}") }; // a string, as the real service
            }
        }
    }
}
