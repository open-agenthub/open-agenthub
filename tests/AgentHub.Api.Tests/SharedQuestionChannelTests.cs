using System.Collections.Concurrent;
using System.Reflection;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Signal;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Ee.Slack;
using AgentHub.Api.Persistence;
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
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        var cfg = db.Configuration;
        cfg["AgentHub:AgentPort"] = port.ToString();
        var users = new UserDirectory(cfg);
        await users.RecordLoginAsync("owner", "owner@example.com", "Owner");
        const string number = "+15550001234";
        await users.SetSignalNumberAsync("owner", number);
        await users.SetSignalVerifiedAsync("owner", true);
        await users.SetSignalEnabledAsync("owner", true);
        await users.SetTelegramLinkAsync("owner", "10", false);
        var bindings = new ChatBindingStore(cfg);
        await bindings.InitializeAsync();
        foreach (var (platform, chat) in new[] { ("telegram", "10"), ("signal", number) })
        {
            await bindings.UpsertAsync(new(platform, "s", "owner", chat, null, null, false));
            await bindings.FollowAsync(platform, chat, "s", "owner", Ct);
        }
        var threads = new SlackThreadStore(cfg);
        await threads.InitializeAsync();
        await threads.UpsertAsync(new SlackThread("s", "owner", "C1", "123.45"));
        var slackOptions = new SlackOptions { Enabled = true, BotToken = "stand-in", AppToken = "stand-in" };
        var slackBot = new SlackThreadSenderPostgresTests.StandInSlack(new Dictionary<string, string?> { ["U1"] = "owner@example.com" });
        var slack = new SlackClient(new Factory(slackBot), slackOptions, NullLogger<SlackClient>.Instance);
        var license = new FakeEnterpriseLicense(true);
        var gate = new SlackSenderGate(slack, users, new SessionAccessService(db.Shares, license));
        var indicator = new WorkingIndicator();
        var pods = new LocalPod();
        var slackService = new SlackSocketModeService(slackOptions, license, slack, threads, null!, b.Cluster,
            users, null!, indicator, pods, gate, cfg, NullLogger<SlackSocketModeService>.Instance, sharedQuestions: b.Relay);
        var signalOptions = new SignalOptions { Enabled = true, ApiUrl = "https://example.com", Number = "+15550001235" };
        var signal = new SignalClient(new Factory(bot), signalOptions, NullLogger<SignalClient>.Instance);
        var signalService = new SignalReceiveService(signalOptions, signal, bindings, users, null!, b.Cluster,
            null!, indicator, pods, cfg, NullLogger<SignalReceiveService>.Instance, b.Relay);
        var options = new TelegramOptions { Enabled = true, BotToken = "stand-in" };
        var telegram = new TelegramClient(new Factory(bot), options, NullLogger<TelegramClient>.Instance);
        var tg = new TelegramUpdateService(options, telegram, bindings, null!, users, null!, b.Cluster, null!, null!,
            indicator, pods, cfg, NullLogger<TelegramUpdateService>.Instance, b.Decisions, b.Requests, shared: b.Relay);

        Task Dispatch(object service, object envelope) => (Task)service.GetType()
            .GetMethod("DispatchAsync", BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(service, [envelope, Ct])!;
        Task Slack() => slackService.HandleEnvelopeAsync(JsonSerializer.SerializeToElement(new
        {
            type = "events_api", envelope_id = "e1",
            payload = new { @event = new { type = "message", user = "U1", text = "Slack", channel = "C1", thread_ts = "123.45" } }
        }), Ct);
        Task Signal() => Dispatch(signalService, new SignalEnvelope(number, "1234", "Signal", null, null, null));
        Task Telegram() => Dispatch(tg, TelegramUpdate.Parse("""{"message":{"message_id":50,"from":{"id":10},"chat":{"id":10,"type":"private"},"text":"Telegram"}}""")!);

        foreach (var (label, reply) in new (string, Func<Task>)[] { ("Slack", Slack), ("Signal", Signal), ("Telegram", Telegram) })
        {
            await a.AskQuestion("Which?");
            var id = (await a.Store.ForOwnerAsync("s", "owner", null, Ct))!.Value;
            var copy = (await a.Store.ReceiptsAsync(null, null, null, Ct, id)).First();
            await reply();
            await Task.WhenAll(a.Relay.DrainAsync(), b.Relay.DrainAsync());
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
            await Task.WhenAll(a.Relay.DrainAsync(), b.Relay.DrainAsync());
            indicator.Stop("s");
            Assert.Equal(2, input.Count);
            Assert.Contains(input.First(), new[] { label, $"[Reply from {copy.Target.Recipient}] /clear" });
            Assert.Equal("\r", input.Last());
            input.Clear();
        }
    }
}
