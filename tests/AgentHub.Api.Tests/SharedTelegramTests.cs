using System.Reflection;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Controllers;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using AgentHub.Api.Chat.Signal;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Ee.Slack;
using AgentHub.Api.Models;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public partial class SharedTelegramTests
{
    private static readonly CancellationToken Ct = CancellationToken.None;

    [PostgreSqlFact]
    public async Task PrivateDeliveryAndFirstAnswerAcrossReplicas()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var b = new Replica(db, bot);
        var request = await a.Ask();
        var copies = await a.Store.ReceiptsAsync(request.Id, null, null, Ct);
        Assert.Equal(2, copies.Count);
        Assert.Equal(2, bot.Calls.Count);
        Assert.All(bot.Calls, c =>
        {
            Assert.Contains("owner shared this session with you", c.Text);
            Assert.Contains("Turn off messages", c.Text);
            Assert.DoesNotContain("private-value", c.Text);
        });
        await Task.WhenAll(a.Handle(copies[0]), b.Handle(copies[1], text: "Other"));
        var result = (await a.Requests.GetAsync(request.Id))!;
        Assert.Equal(DecisionRequest.Answered, result.Status);
        Assert.Equal(result.AnsweredBy == copies[0].Target.Recipient ? "Yes" : "Other", result.Answer);
        Assert.Contains(result.AnsweredBy, copies.Select(c => c.Target.Recipient));
        Assert.Equal("telegram", result.AnsweredVia);
        await Task.WhenAll(a.Drain(), b.Drain());
        var edits = bot.Calls.Where(c => c.Method == "editMessageText").ToList();
        Assert.Equal(2, edits.Count);
        Assert.All(edits, c =>
        {
            Assert.Contains("by " + result.AnsweredBy, c.Text);
            Assert.DoesNotContain("reply_markup", c.Body);
            Assert.DoesNotContain("private-value", c.Text);
        });
        await b.Handle(copies[1], text: "Late");
        Assert.Equal(result.Answer, (await b.Requests.GetAsync(request.Id))!.Answer);
    }

    [PostgreSqlFact]
    public async Task ReceiptFollowsTheGrantAndLinkedChat()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var request = await a.Ask();
        var copies = await a.Store.ReceiptsAsync(request.Id, null, null, Ct);
        var first = copies.Single(c => c.Target.Recipient == "one");
        var second = copies.Single(c => c.Target.Recipient == "two");
        await a.Handle(first, sender: 99);
        await a.Handle(first with { Message = "999" }, text: "Different");
        await db.Shares.DeleteDirectAsync("owner", "s", "one");
        await a.Handle(first);
        await db.Shares.UpsertDirectAsync("owner", "s", "one", ShareRole.Collaborator);
        await a.Handle(first, text: "Old");
        await a.Handle(first, button: "off");
        Assert.Equal(SharedMessages.All, Assert.Single(await db.Shares.ListSharedWithAsync("one")).Messages);
        var users = new UserDirectory(db.Configuration);
        await users.SetTelegramLinkAsync("one", second.Target.Chat, false);
        await a.Handle(second);
        Assert.Equal(DecisionRequest.Pending, (await a.Requests.GetAsync(request.Id))!.Status);
        await a.Decisions.AnswerAsync("owner", request.Id, new(0, null), "web");
        await a.Drain();
        Assert.DoesNotContain(bot.Calls, c => c.Method == "editMessageText");
        await new AccountPurgeStore(db.Configuration, NullLogger<AccountPurgeStore>.Instance).PurgeAsync("two", []);
        Assert.Empty(await a.Store.ReceiptsAsync(request.Id, null, null, Ct));
    }

    [PostgreSqlFact]
    public async Task ACopyShowsTheTitlePreparedForItsOwner()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        // The label is cut at 80 characters, in the middle of the value.
        await db.ExecuteAsync("UPDATE sessions SET title = 'Rotate the key of the shop and tell the team when it is done value-of-another-session' WHERE id = 's'");
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        await a.Relay.CompleteAsync(session, "Done", Ct);
        await a.Relay.ApprovalAsync(session, Ct);
        await a.Ask();
        await a.Drain();
        Assert.Equal(6, bot.Calls.Count);
        Assert.All(bot.Calls, c =>
        {
            Assert.Contains("when it is done [secret:OTHER] (#s)", c.Text);
            Assert.DoesNotContain("value-of", c.Text);
        });
        // Never with the store of the person who gets the copy.
        Assert.Equal(["owner"], ((Sessions)a.Cluster).MaskedFor.Distinct());

        ((Sessions)a.Cluster).StoreOffline = true;
        await a.Relay.CompleteAsync(session, "Later", Ct);
        await a.Drain();
        Assert.All(bot.Calls.Skip(6), c => { Assert.Contains("owner\n🤖 #s\n", c.Text); Assert.Contains("Later", c.Text); });
        Assert.Equal(8, bot.Calls.Count);
    }

    [PostgreSqlFact]
    public async Task ResultsPreferencesAndWebAnswer()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var request = await a.Ask();
        var copies = await a.Store.ReceiptsAsync(request.Id, null, null, Ct);
        await a.Handle(copies[0], button: "off");
        await a.Decisions.AnswerAsync("owner", request.Id, new(0, null), "web");
        await a.Drain();
        Assert.Contains("by owner", Assert.Single(bot.Calls, c => c.Method == "editMessageText").Text);
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        await a.Relay.ApprovalAsync(session, Ct);
        await a.Drain();
        Assert.Contains("An approval is waiting for owner.", bot.Calls.Last().Text);
        Assert.DoesNotContain("perm:", bot.Calls.Last().Body);
        await a.Relay.NotifyAsync(session, "failed", "Result private-value");
        await a.Drain();
        Assert.Contains("Result", bot.Calls.Last().Text);
        Assert.DoesNotContain("private-value", bot.Calls.Last().Text);
        Assert.DoesNotContain("shared this session", bot.Calls.Last().Text);
        Assert.Equal(4, bot.Calls.Count(c => c.Method == "sendMessage"));
    }

    [PostgreSqlFact]
    public async Task RechecksTheShareBeforeRetryingDelivery()
    {
        await using var db = await Setup();
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        var bot = new RateLimit(async () => await db.Shares.DeleteDirectAsync("owner", "s", "one"));
        var a = new Replica(db, bot);
        var request = await a.Ask();
        Assert.Equal(1, bot.Attempts);
        Assert.Empty(await a.Store.ReceiptsAsync(request.Id, null, null, Ct));
    }

    [PostgreSqlFact]
    public async Task AnUnavailableClusterStopsDeliveryAndAnswers()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var request = await a.Ask();
        var copy = (await a.Store.ReceiptsAsync(request.Id, null, null, Ct)).First();
        ((Sessions)a.Cluster).Offline = true;
        await a.Relay.CompleteAsync((await db.Sessions.GetByIdAsync("s"))!, "Result", Ct);
        await a.Drain();
        await a.Handle(copy);
        Assert.Contains("try again", bot.Calls.Last().Text);
        Assert.Equal(DecisionRequest.Pending, (await a.Requests.GetAsync(request.Id))!.Status);
        Assert.Equal(2, bot.Calls.Count(c => c.Method == "sendMessage"));
    }

    [PostgreSqlFact]
    public async Task OwnerAndOtherRecipientsNeverWaitForASlowChat()
    {
        await using var db = await Setup();
        var owner = new SecretRequestFlowTests.Notifier();
        var bot = new SlowChat();
        var a = new Replica(db, bot);
        var controller = new InternalController(db.Sessions, [a.Relay, owner], a.Cluster, null!, [], [], db.Shares, null!)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        controller.Request.Headers["X-Agent-Token"] = "callback-s";
        foreach (var agent in new[] { AgentKind.Codex, AgentKind.Cursor })
        {
            var session = (await db.Sessions.GetByIdAsync("s"))!;
            session.Agent = agent;
            await db.Sessions.UpsertAsync(session);
            using var hook = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            var text = new string('a', agent == AgentKind.Cursor ? 300 : 12000);
            bot.Reset();
            await controller.Notify("s", new(text, "question", agent != AgentKind.Cursor), hook.Token);
            Assert.Equal(text, Assert.Single(owner.Events).Message);
            owner.Events.Clear();
            await hook.CancelAsync();
            try
            {
                await bot.Other.Task.WaitAsync(TimeSpan.FromSeconds(8));
                Assert.False(bot.Slow.Task.IsCompleted);
            }
            finally { bot.Slow.TrySetResult(); }
            await a.Drain();
            Assert.Equal(agent == AgentKind.Cursor ? 1 : 4, bot.Count);
        }
    }

    [PostgreSqlFact]
    public async Task AReceiptRecordedAfterAnotherReplicaAnsweredUsesThePreparedText()
    {
        await using var db = await Setup();
        var bot = new SlowChat();
        var first = new Replica(db, bot);
        var second = new Replica(db, bot);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        try
        {
            var session = (await db.Sessions.GetByIdAsync("s"))!;
            var request = await first.Decisions.CreateAsync(session, new("Continue?", null, true, null, null, null), deadline.Token);
            await bot.Other.Task.WaitAsync(deadline.Token);
            await second.Requests.ResolveAsync(request.Id,
                new(DecisionRequest.Answered, "original", null, "owner", "web", "display"), deadline.Token);
        }
        finally { bot.Slow.TrySetResult(); }
        await first.Drain().WaitAsync(deadline.Token);
        Assert.Contains("display", bot.LateEdit);
        Assert.DoesNotContain("original", bot.LateEdit);
    }

    [PostgreSqlFact]
    public async Task OwnerDecisionAndApprovalDoNotWaitForCopies()
    {
        await using var db = await Setup();
        var bot = new SlowChat();
        var replica = new Replica(db, bot);
        var owner = new OwnerObserver();
        var access = new SessionAccessService(db.Shares, new FakeEnterpriseLicense(true));
        var decisions = new DecisionRequestService(replica.Requests, db.Sessions, access, replica.Cluster, [], [replica.Relay, owner]);
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        try
        {
            var request = await decisions.CreateAsync(session, new("Continue?", ["Yes"], false, null, null, null), deadline.Token);
            Assert.True(owner.Opened);
            await bot.Other.Task.WaitAsync(deadline.Token);
            await decisions.AnswerAsync("owner", request.Id, new(0, null), "web", deadline.Token);
            Assert.True(owner.Closed);
            await replica.Relay.ApprovalAsync(session, deadline.Token);
            deadline.Token.ThrowIfCancellationRequested();
        }
        finally { bot.Slow.TrySetResult(); }
        await replica.Drain();
    }

    private sealed class OwnerObserver : IDecisionObserver
    {
        public bool Opened, Closed;
        public Task OpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct = default)
        {
            Opened = true;
            return Task.CompletedTask;
        }
        public Task ResolvedAsync(DecisionRequest request, CancellationToken ct = default)
        {
            Closed = true;
            return Task.CompletedTask;
        }
    }

    private sealed class SlowChat : HttpMessageHandler
    {
        public string? LateEdit;
        public TaskCompletionSource Slow = new();
        public TaskCompletionSource Other = new();
        public int Count;
        public void Reset() { Count = 0; Slow = new(); Other = new(); }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            using var json = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            if (json.RootElement.GetProperty("chat_id").GetInt64() == 21)
            {
                await Slow.Task.WaitAsync(ct);
                if (request.RequestUri!.AbsolutePath.EndsWith("/editMessageText", StringComparison.Ordinal))
                    LateEdit = json.RootElement.GetProperty("text").GetString();
            }
            else { Interlocked.Increment(ref Count); Other.TrySetResult(); }
            return new(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent(JsonSerializer.Serialize(new { ok = true, result = new { message_id = Count } }))
            };
        }
    }

    [PostgreSqlFact]
    public async Task RepliesAndButtonsAlwaysGetFeedback()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var request = await a.Ask(allowText: false);
        var copy = (await a.Store.ReceiptsAsync(request.Id, null, null, Ct)).First();
        await a.Handle(copy, text: "Other");
        Assert.Contains("buttons", bot.Calls.Last().Text);
        await a.Handle(copy);
        await a.Drain();
        await a.Handle(copy);
        await db.Shares.DeleteDirectAsync("owner", "s", copy.Target.Recipient);
        await a.Handle(copy);
        var feedback = bot.Calls.Where(c => c.Method == "answerCallbackQuery").Select(c => c.Text).ToArray();
        Assert.Equal(new[] { "Answer accepted.", $"Already answered by {copy.Target.Recipient}.", "This message is no longer valid." }, feedback);
        var next = await a.Ask();
        var other = Assert.Single(await a.Store.ReceiptsAsync(next.Id, null, null, Ct));
        await a.Handle(other, text: new string('x', 4001));
        Assert.Contains("too long", bot.Calls.Last().Text);
    }

    private sealed class RateLimit(Func<Task> revoke) : HttpMessageHandler
    {
        public int Attempts { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Attempts++;
            await revoke();
            return new(System.Net.HttpStatusCode.TooManyRequests)
            {
                Content = new StringContent("""{"ok":false,"parameters":{"retry_after":0}}""")
            };
        }
    }

    [PostgreSqlFact]
    public async Task ARemovedGrantCannotClaimAnAnswerAfterTheAccessCheck()
    {
        await using var db = await Setup();
        var a = new Replica(db, new DecisionRelayPostgresTests.RecordingTelegram());
        var request = await a.Ask();
        var copy = (await a.Store.ReceiptsAsync(request.Id, null, null, Ct)).First();
        var user = copy.Target.Recipient;
        Assert.True(await a.Store.CurrentAsync(copy.Target, Ct));
        Assert.True(await a.Store.SetAsync(user, "s", false, Ct));
        Assert.True(await a.Store.SetAsync(user, "s", true, Ct));
        await Assert.ThrowsAsync<DecisionRefusedException>(() =>
            a.Decisions.AnswerAsync(user, request.Id, new(0, null), "telegram", Ct, copy));
        Assert.Equal(DecisionRequest.Pending, (await a.Requests.GetAsync(request.Id))!.Status);
    }

    private static async Task<PostgresSharingDatabase> Setup()
    {
        var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("owner", "s");
        await db.Sessions.BeginModelLaunchAsync("s", "callback-s", "launch-a");
        var users = new UserDirectory(db.Configuration);
        foreach (var (name, chat) in new[] { ("one", "21"), ("two", "22"), ("reader", "23") })
        {
            await db.AddUserAsync(name);
            await db.Shares.UpsertDirectAsync("owner", "s", name, name == "reader" ? ShareRole.Viewer : ShareRole.Collaborator);
            await users.SetTelegramLinkAsync(name, chat, false);
        }
        await new PostgresDecisionRequestStore(db.Configuration).InitializeAsync();
        return db;
    }

    private sealed class Replica
    {
        public readonly SharedChatRelay Relay;
        public readonly Func<Task> Drain;
        public readonly SharedChatStore Store;
        public readonly DecisionRequestService Decisions;
        public readonly PostgresDecisionRequestStore Requests;
        private readonly PostgresSharingDatabase _db;
        private readonly TelegramUpdateService _updates;
        public readonly ISessionService Cluster = DispatchProxy.Create<ISessionService, Sessions>();

        public readonly TelegramClient Telegram;
        public readonly SharedSlackChat Slack;
        private readonly SlackSocketModeService _socket;
        private readonly SignalReceiveService _signal;

        public Replica(PostgresSharingDatabase db, HttpMessageHandler bot, IAgentPodRequests? pods = null, int port = 7681, HttpMessageHandler? slack = null, bool managed = false, HttpMessageHandler? signal = null, TimeSpan pause = default)
        {
            var configuration = db.Configuration;
            configuration["Oidc:EmailsManaged"] = managed.ToString();
            _db = db;
            var options = new TelegramOptions { Enabled = true, BotToken = "stand-in" };
            var license = new FakeEnterpriseLicense(true);
            var access = new SessionAccessService(db.Shares, license);
            Requests = new(configuration);
            Store = new(configuration, access);
            var telegram = Telegram = new TelegramClient(new Factory(bot), options, NullLogger<TelegramClient>.Instance);
            var users = new UserDirectory(db.Configuration);
            var slackOptions = new SlackOptions { Enabled = slack is not null, BotToken = "stand-in", AppToken = "stand-in" };
            var client = new SlackClient(new Factory(slack ?? bot), slackOptions, NullLogger<SlackClient>.Instance);
            Slack = new(slackOptions, client, users, configuration) { Remember = TimeSpan.Zero };
            var deliveries = new ChatDeliveries(NullLogger<ChatDeliveries>.Instance) { SharedPause = pause };
            var signalOptions = new SignalOptions { Enabled = signal is not null, ApiUrl = "http://signal.example.com", Number = "+15550000000" };
            var signalClient = new SignalClient(new Factory(signal ?? bot), signalOptions, NullLogger<SignalClient>.Instance);
            Relay = new(Store, [new SharedTelegramChat(options, telegram, users), Slack, new SharedSignalChat(signalOptions, signalClient, users, signal is null ? null : Notices(db))], Cluster,
                Requests, license, NullLogger<SharedChatRelay>.Instance, () => Decisions!, new ChatTitles(() => Cluster), deliveries, pods,
                new Microsoft.Extensions.Configuration.ConfigurationManager { ["AgentHub:AgentPort"] = port.ToString(), ["FrontendOrigin"] = "https://example.com" });
            Decisions = new(Requests, db.Sessions, access, Cluster, [], [Relay]);
            Drain = deliveries.DrainAsync;
            db.BeforeDrop.Add(Drain);
            _socket = new(slackOptions, license, client, new SlackThreadStore(db.Configuration), null!, Cluster, users, null!, new WorkingIndicator(),
                pods!, new SlackSenderGate(client, users, access), db.Configuration, NullLogger<SlackSocketModeService>.Instance,
                Decisions, Requests, sharedQuestions: Relay);
            _signal = new(signalOptions, signalClient, new ChatBindingStore(db.Configuration), users, new PermissionStore(db.Configuration), Cluster, null!, new WorkingIndicator(),
                pods!, db.Configuration, NullLogger<SignalReceiveService>.Instance, Relay, Decisions);
            _updates = new(options, telegram, null!, null!, new UserDirectory(db.Configuration), null!, Cluster,
                null!, null!, null!, null!, db.Configuration, NullLogger<TelegramUpdateService>.Instance,
                Decisions, Requests, shared: Relay);
        }

        public async Task AskQuestion(string message, string? ownerMessage = null)
        {
            var prompt = new SharedChatRelay.Prompt(Guid.NewGuid(), new("launch-a", 1));
            await _db.Sessions.AskAsync("s", prompt.Id, Ct);
            if (ownerMessage is not null) await prompt.RecordAsync("1", ownerMessage);
            await Relay.AskAsync((await _db.Sessions.GetByIdAsync("s"))!, message, prompt);
            await Drain();
        }

        public async Task<DecisionRequest> Ask(bool allowText = true)
        {
            var request = await Decisions.CreateAsync((await _db.Sessions.GetByIdAsync("s"))!,
                new("Continue private-value?", ["Yes", "No"], allowText, null, null, null));
            await Drain();
            return request;
        }

        /// <summary>A message from a number in Signal. With <paramref name="quoted"/> it quotes that message.</summary>
        public Task HandleSignal(string number, string text, string? quoted, object? attachments = null)
        {
            var json = JsonSerializer.Serialize(new { envelope = new { sourceNumber = number, timestamp = 1, dataMessage = new
                { message = text, attachments, quote = quoted is null ? null : new { id = long.Parse(quoted) } } } },
                new JsonSerializerOptions { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull });
            return (Task)typeof(SignalReceiveService).GetMethod("DispatchAsync", BindingFlags.NonPublic | BindingFlags.Instance)!
                .Invoke(_signal, [SignalEnvelope.Parse(json)!, Ct])!;
        }

        public Task ReactInSignal(string number, string emoji, string message) =>
            (Task)typeof(SignalReceiveService).GetMethod("DispatchAsync", BindingFlags.NonPublic | BindingFlags.Instance)!
                .Invoke(_signal, [SignalEnvelope.Parse(JsonSerializer.Serialize(new { envelope = new { sourceNumber = number, timestamp = 1,
                    dataMessage = new { reaction = new { emoji, targetSentTimestamp = long.Parse(message) } } } }))!, Ct])!;

        /// <summary>A press in Slack, or with text a reply in the thread of the copy.</summary>
        public Task HandleSlack(SharedReceipt receipt, string sender, string? text = null, string button = "0", string? thread = null)
        {
            var channel = receipt.Target.Chat;
            return _socket.HandleEnvelopeAsync(text is null
                ? JsonSerializer.SerializeToElement(new { type = "interactive", payload = new { type = "block_actions", user = new { id = sender },
                    container = new { channel_id = channel, message_ts = receipt.Message }, actions = new[] { new { action_id = "shared:" + button } } } })
                : JsonSerializer.SerializeToElement(new { type = "events_api", payload = new { @event = new { type = "message", user = sender, text,
                    channel, thread_ts = thread ?? receipt.Message, parent_user_id = "UBOT" } } }), Ct);
        }

        public Task Handle(SharedReceipt receipt, string? text = null, string button = "0", long? sender = null)
        {
            var chat = new { id = long.Parse(receipt.Target.Chat), type = "private" };
            var from = new { id = sender ?? chat.id };
            var original = new { chat, message_id = long.Parse(receipt.Message), text = SharedChatRelay.Prefix + "owner" };
            string raw = text is null
                ? JsonSerializer.Serialize(new { callback_query = new { id = "cb", from, message = original, data = "shared:" + button } })
                : JsonSerializer.Serialize(new { message = new { chat, from, text, reply_to_message = original } });
            var update = TelegramUpdate.Parse(raw)!;
            if (text is not null) Assert.True(update.SharedReply);
            return (Task)typeof(TelegramUpdateService).GetMethod("DispatchAsync", BindingFlags.NonPublic | BindingFlags.Instance)!
                .Invoke(_updates, [update, Ct])!;
        }
    }

    private sealed class Factory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    public class Sessions : DispatchProxy
    {
        public bool Offline { get; set; }
        public AgentKind Agent { get; set; } = AgentKind.Claude;
        public bool StoreOffline { get; set; }
        public System.Collections.Concurrent.ConcurrentBag<string> MaskedFor { get; } = [];
        private Func<string, string> OwnerMask(string owner)
        {
            MaskedFor.Add(owner);
            // In the owner's store, but not given to this session.
            return text => text.Replace("value-of-another-session", "[secret:OTHER]");
        }
        protected override object? Invoke(MethodInfo? method, object?[]? args) =>
            Offline ? throw new HttpRequestException() : method?.Name switch
        {
            nameof(ISessionService.OwnerMaskAsync) => StoreOffline ? Task.FromException<Func<string, string>>(new HttpRequestException())
                : Task.FromResult(OwnerMask((string)args![0]!)),
            nameof(ISessionService.ListSessionSecretsAsync) => Task.FromResult<IReadOnlyList<SessionSecretInfo>>([]),
            nameof(ISessionService.MaskSessionTextsAsync) => Task.FromResult<IReadOnlyList<string>>(
                ((IReadOnlyList<string>)args![1]!).Select(t => t.Replace("private-value", "***")).ToArray()),
            nameof(ISessionService.MaskSessionSecretsAsync) => Task.FromResult(((string)args![1]!).Replace("private-value", "***")),
            nameof(ISessionService.TouchActivityAsync) or nameof(ISessionService.ClearQuestionAsync) => Task.CompletedTask,
            nameof(ISessionService.GetSessionAsync) => Task.FromResult(new SessionInfo { Id = "s", Agent = Agent, PodIp = "127.0.0.1", Owner = "owner", Title = "Session", Phase = "Running", Mode = SessionMode.Interactive }),
            _ => throw new InvalidOperationException(method?.Name)
        };
    }
}
