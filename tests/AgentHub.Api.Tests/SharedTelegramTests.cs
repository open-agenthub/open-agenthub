using System.Reflection;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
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
        Assert.True(Assert.Single(await db.Shares.ListSharedWithAsync("one")).SendMessages);
        var users = new UserDirectory(db.Configuration);
        await users.SetTelegramLinkAsync("one", second.Target.Chat, false);
        await a.Handle(second);
        Assert.Equal(DecisionRequest.Pending, (await a.Requests.GetAsync(request.Id))!.Status);
        await a.Decisions.AnswerAsync("owner", request.Id, new(0, null), "web");
        Assert.DoesNotContain(bot.Calls, c => c.Method == "editMessageText");
        await new AccountPurgeStore(db.Configuration, NullLogger<AccountPurgeStore>.Instance).PurgeAsync("two", []);
        Assert.Empty(await a.Store.ReceiptsAsync(request.Id, null, null, Ct));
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
        Assert.Contains("by owner", Assert.Single(bot.Calls, c => c.Method == "editMessageText").Text);
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        await a.Relay.ApprovalAsync(session, Ct);
        Assert.Contains("An approval is waiting for owner.", bot.Calls.Last().Text);
        Assert.DoesNotContain("perm:", bot.Calls.Last().Body);
        await a.Relay.NotifyAsync(session, "failed", "Result private-value");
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
        await Assert.ThrowsAsync<HttpRequestException>(() => a.Handle(copy));
        Assert.Equal(DecisionRequest.Pending, (await a.Requests.GetAsync(request.Id))!.Status);
        Assert.Equal(2, bot.Calls.Count);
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
        public readonly SharedTelegramRelay Relay;
        public readonly SharedChatStore Store;
        public readonly DecisionRequestService Decisions;
        public readonly PostgresDecisionRequestStore Requests;
        private readonly PostgresSharingDatabase _db;
        private readonly TelegramUpdateService _updates;
        public readonly ISessionService Cluster = DispatchProxy.Create<ISessionService, Sessions>();

        public Replica(PostgresSharingDatabase db, HttpMessageHandler bot, IAgentPodRequests? pods = null, int port = 7681)
        {
            _db = db;
            var options = new TelegramOptions { Enabled = true, BotToken = "stand-in" };
            var license = new FakeEnterpriseLicense(true);
            var access = new SessionAccessService(db.Shares, license);
            Requests = new(db.Configuration);
            Store = new(db.Configuration, access);
            var telegram = new TelegramClient(new Factory(bot), options, NullLogger<TelegramClient>.Instance);
            Relay = new(Store, options, telegram, Cluster,
                Requests, license, NullLogger<SharedTelegramRelay>.Instance, pods,
                new Microsoft.Extensions.Configuration.ConfigurationManager { ["AgentHub:AgentPort"] = port.ToString() });
            Decisions = new(Requests, db.Sessions, access, [], [Relay]);
            _updates = new(options, telegram, null!, null!, new UserDirectory(db.Configuration), null!, Cluster,
                null!, null!, null!, null!, db.Configuration, NullLogger<TelegramUpdateService>.Instance,
                Decisions, Requests, shared: Relay);
        }

        public async Task<DecisionRequest> Ask() => await Decisions.CreateAsync((await _db.Sessions.GetByIdAsync("s"))!,
            new("Continue private-value?", ["Yes", "No"], true, null, null, null));

        public Task Handle(SharedReceipt receipt, string? text = null, string button = "0", long? sender = null)
        {
            var chat = new { id = long.Parse(receipt.Target.Chat), type = "private" };
            var from = new { id = sender ?? chat.id };
            var original = new { chat, message_id = long.Parse(receipt.Message), text = SharedTelegramRelay.Prefix + "owner" };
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
        protected override object? Invoke(MethodInfo? method, object?[]? args) =>
            Offline ? throw new HttpRequestException() : method?.Name switch
        {
            nameof(ISessionService.MaskSessionSecretsAsync) => Task.FromResult(((string)args![1]!).Replace("private-value", "***")),
            nameof(ISessionService.TouchActivityAsync) => Task.CompletedTask,
            nameof(ISessionService.GetSessionAsync) => Task.FromResult(new SessionInfo { Id = "s", PodIp = "127.0.0.1", Owner = "owner", Title = "Session", Phase = "Running", Mode = SessionMode.Interactive }),
            _ => throw new InvalidOperationException(method?.Name)
        };
    }
}
