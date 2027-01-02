using System.Collections.Concurrent;
using System.Reflection;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Signal;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Ee.Slack;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public partial class SharedTelegramTests
{
    [PostgreSqlFact]
    public async Task OwnerChatReceiversJoinTheSameClaimAsThePrivateCopy()
    {
        await using var db = await Setup();
        var input = new ConcurrentQueue<string>();
        await using var app = await Terminal(input);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        int port = new Uri(app.Urls.Single()).Port;
        var a = new Replica(db, bot, new LocalPod(), port);
        var b = new Replica(db, bot, new LocalPod(), port);
        using var chats = await OwnerChats.CreateAsync(db, b, bot, port);
        var indicator = chats.Indicator;

        foreach (var (label, reply) in new (string, Func<Task>)[] { ("Slack", () => chats.SlackAsync("Slack")), ("Signal", () => chats.SignalAsync("Signal")), ("Telegram", () => chats.TelegramAsync("Telegram")) })
        {
            await a.AskQuestion("Which?");
            var id = (await a.Store.ForOwnerAsync("s", "owner", null, Ct))!.Value;
            var copy = (await a.Store.ReceiptsAsync(null, null, null, Ct, id)).First();
            await reply();
            await Task.WhenAll(a.Drain(), b.Drain());
            indicator.Stop("s");
            Assert.Equal(new[] { label, "\r" }, input.ToArray());
            input.Clear();
            await a.Handle(copy, text: "Late");
            Assert.Empty(input);
            Assert.Contains("Answered by owner", bot.Calls.Last().Text);
            // The one-shot turn report never arrives. A new owner message still goes through.
            await reply();
            indicator.Stop("s");
            Assert.Equal(new[] { label, "\r" }, input.ToArray());
            input.Clear();
            await b.AskQuestion("Which again?");
            id = (await b.Store.ForOwnerAsync("s", "owner", null, Ct))!.Value;
            copy = (await b.Store.ReceiptsAsync(null, null, null, Ct, id)).First();
            await Task.WhenAll(reply(), a.Handle(copy, text: "/clear"));
            await Task.WhenAll(a.Drain(), b.Drain());
            indicator.Stop("s");
            Assert.Equal(2, input.Count);
            Assert.Contains(input.First(), new[] { label, $"[Reply from {copy.Target.Recipient}] /clear" });
            Assert.Equal("\r", input.Last());
            input.Clear();
        }
    }

    // #1210: an unsent draft in the terminal. The pod refuses, and every chat says why and shows no progress.
    [PostgreSqlTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ADraftInTheTerminal_IsAnsweredInEveryChat(bool openCopy)
    {
        await using var db = await Setup();
        var input = new ConcurrentQueue<string>();
        await using var app = await Terminal(input, idle: true, draft: true);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var port = new Uri(app.Urls.Single()).Port;
        var replica = new Replica(db, bot, new LocalPod(), port);
        using var chats = await OwnerChats.CreateAsync(db, replica, bot, port);

        foreach (var reply in new Func<string, Task>[] { chats.SlackAsync, chats.SignalAsync, chats.TelegramAsync })
        {
            // With a copy of a question out, the reply takes the way of the shared sessions.
            if (openCopy) await replica.AskQuestion("Which?");
            int before = bot.Calls.Count, posts = chats.SlackBot.Posts.Count;
            await reply("from the phone");
            await replica.Drain();
            var said = bot.Calls.Skip(before).Select(call => call.Body).Concat(chats.SlackBot.Posts.Skip(posts).Select(post => post.Body)).ToList();
            var answer = Assert.Single(said, text => text.Contains("was not delivered"));
            Assert.Contains("send or clear the draft", answer);
            Assert.Contains("https://example.com/s/s", answer);
            Assert.DoesNotContain(said, text => text.Contains("is working"));
        }
        Assert.Empty(input);
    }

    /// <summary>The services that receive the owner's messages, with stand-ins for the three platforms.</summary>
    private sealed class OwnerChats : IDisposable
    {
        private const string Number = "+15550001234";
        private readonly SlackSocketModeService _slack;
        private readonly SignalReceiveService _signal;
        private readonly TelegramUpdateService _telegram;
        private int _message = 50;
        public WorkingIndicator Indicator { get; } = new();
        public SlackThreadSenderPostgresTests.StandInSlack SlackBot { get; } = new(new Dictionary<string, string?> { ["U1"] = "owner@example.com" });

        private OwnerChats(PostgresSharingDatabase db, Replica replica, HttpMessageHandler bot, IConfiguration cfg,
            UserDirectory users, ChatBindingStore bindings, SlackThreadStore threads)
        {
            var pods = new LocalPod();
            var slackOptions = new SlackOptions { Enabled = true, BotToken = "stand-in", AppToken = "stand-in" };
            var slack = new SlackClient(new Factory(SlackBot), slackOptions, NullLogger<SlackClient>.Instance);
            var license = new FakeEnterpriseLicense(true);
            var gate = new SlackSenderGate(slack, users, new SessionAccessService(db.Shares, license));
            _slack = new SlackSocketModeService(slackOptions, license, slack, threads, null!, replica.Cluster,
                users, null!, Indicator, pods, gate, cfg, NullLogger<SlackSocketModeService>.Instance, sharedQuestions: replica.Relay);
            var signalOptions = new SignalOptions { Enabled = true, ApiUrl = "https://example.com", Number = "+15550001235" };
            var signal = new SignalClient(new Factory(bot), signalOptions, NullLogger<SignalClient>.Instance);
            _signal = new SignalReceiveService(signalOptions, signal, bindings, users, null!, replica.Cluster,
                null!, Indicator, pods, cfg, NullLogger<SignalReceiveService>.Instance, replica.Relay);
            var options = new TelegramOptions { Enabled = true, BotToken = "stand-in" };
            var telegram = new TelegramClient(new Factory(bot), options, NullLogger<TelegramClient>.Instance);
            _telegram = new TelegramUpdateService(options, telegram, bindings, null!, users, null!, replica.Cluster, null!, null!,
                Indicator, pods, cfg, NullLogger<TelegramUpdateService>.Instance, replica.Decisions, replica.Requests, shared: replica.Relay);
        }

        public static async Task<OwnerChats> CreateAsync(PostgresSharingDatabase db, Replica replica, HttpMessageHandler bot, int port)
        {
            var cfg = db.Configuration;
            cfg["AgentHub:AgentPort"] = port.ToString();
            cfg["FrontendOrigin"] = "https://example.com";
            var users = new UserDirectory(cfg);
            await users.RecordLoginAsync("owner", "owner@example.com", "Owner");
            await users.SetSignalNumberAsync("owner", Number);
            await users.SetSignalVerifiedAsync("owner", true);
            await users.SetSignalEnabledAsync("owner", true);
            await users.SetTelegramLinkAsync("owner", "10", false);
            var bindings = new ChatBindingStore(cfg);
            await bindings.InitializeAsync();
            foreach (var (platform, chat) in new[] { ("telegram", "10"), ("signal", Number) })
            {
                await bindings.UpsertAsync(new(platform, "s", "owner", chat, null, null, false));
                await bindings.FollowAsync(platform, chat, "s", "owner", Ct);
            }
            var threads = new SlackThreadStore(cfg);
            await threads.InitializeAsync();
            await threads.UpsertAsync(new SlackThread("s", "owner", "C1", "123.45"));
            return new(db, replica, bot, cfg, users, bindings, threads);
        }

        public Task SlackAsync(string text) => _slack.HandleEnvelopeAsync(JsonSerializer.SerializeToElement(new
        {
            type = "events_api", envelope_id = "e" + Interlocked.Increment(ref _message),
            payload = new { @event = new { type = "message", user = "U1", text, channel = "C1", thread_ts = "123.45" } }
        }), Ct);

        public Task SignalAsync(string text) => Dispatch(_signal, new SignalEnvelope(Number, "1234", text, null, null, null));

        public Task TelegramAsync(string text) => Dispatch(_telegram, TelegramUpdate.Parse(JsonSerializer.Serialize(new
        {
            message = new { message_id = Interlocked.Increment(ref _message), from = new { id = 10 }, chat = new { id = 10, type = "private" }, text }
        }))!);

        private static Task Dispatch(object service, object envelope) => (Task)service.GetType()
            .GetMethod("DispatchAsync", BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(service, [envelope, Ct])!;

        public void Dispose() => Indicator.Stop("s");
    }
}
