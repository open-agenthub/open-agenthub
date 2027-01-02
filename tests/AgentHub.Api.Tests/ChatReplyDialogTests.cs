using System.Reflection;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Persistence;
using Microsoft.Extensions.Logging.Abstractions;
using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Xunit;
using static AgentHub.Api.Services.AgentDialogOpenException;

namespace AgentHub.Api.Tests;

/// <summary>#1032: a chat reply is typed only where it is read as that reply.</summary>
public class ChatReplyDialogTests
{
    private const string Idle = """ "state":"idle" """;
    private const string Working = """ "state":"working" """;
    private const string Approval = """ "state":"waiting","reason":"approval" """;
    private const string Colours = """ "state":"waiting","reason":"answer","questions":[{"header":"","question":"Which?","multiSelect":false,"options":[{"label":"Red","description":""},{"label":"Green","description":""}]}] """;
    private const string Several = """ "state":"waiting","reason":"answer","questions":[{"header":"","question":"Which?","multiSelect":true,"options":[{"label":"Red","description":""}]}] """;
    private const string Two = """ "state":"waiting","reason":"answer","questions":[{"question":"A?","multiSelect":false,"options":[{"label":"Red"}]},{"question":"B?","multiSelect":false,"options":[{"label":"Yes"}]}] """;
    private const string Unnamed = """ "state":"waiting","reason":"answer" """;
    private const string Swapped = """ "state":"waiting","reason":"answer","questions":[{"question":"Which?","multiSelect":false,"options":[{"label":"2"},{"label":"1"},{"label":"3"}]}] """;

    public static TheoryData<AgentKind, string, string, string> Typed => new()
    {
        // At the prompt, and while the agent works, everything goes in as before.
        { AgentKind.Claude, Idle, "later", "later|\r" }, { AgentKind.Codex, Working, "2", "2|\r" }, { AgentKind.Cursor, Idle, "go on", "go on|\r" },
        { AgentKind.OpenClaw, """ "state":"unknown","ready":true """, "go on", "go on|\r" },
        // Claude Code's question has a field for free text.
        { AgentKind.Claude, Colours, "Blue, please", "Blue, please|\r" }, { AgentKind.Claude, Colours, "2", "2|\r" },
        // The others submit on the digit alone.
        { AgentKind.Codex, Colours, " 2 ", "2" }, { AgentKind.Codex, Colours, "Green", "2" }, { AgentKind.OpenCode, Colours, "Red", "1" },
        { AgentKind.Codex, Swapped, "3", "3" },
    };

    [Theory, MemberData(nameof(Typed))]
    public async Task AReplyThatIsReadAsMeant_IsTyped(AgentKind agent, string state, string text, string expected)
    {
        foreach (var guards in new[] { true, false })
        {
            await using var pod = await Pod.StartAsync(guards, state);
            await pod.ReplyAsync(agent, text);
            Assert.Equal(expected, string.Join('|', pod.Written));
        }
    }

    // Whatever pod is on the other side: one from before the session agent did the same gets nothing else either.
    [Theory]
    [InlineData(AgentKind.Claude, "{0} {1}")]
    [InlineData(AgentKind.Codex, "{0} {1}")]
    [InlineData(AgentKind.Cursor, "{0} {1}")]
    [InlineData(AgentKind.OpenClaw, "{0} {1}")]
    [InlineData(AgentKind.OpenCode, "\e[200~{0}\t{1}\e[201~")]
    public async Task OfAReplyOnlyTheTextIsTyped(AgentKind agent, string expected)
    {
        var keys = string.Concat(Enumerable.Range(0, 0xa0).Select(code => (char)code).Where(c => char.IsControl(c) && c is not ('\t' or '\n' or '\v' or '\f' or '\r' or '\u0085')));
        foreach (var guards in new[] { true, false })
        {
            await using var pod = await Pod.StartAsync(guards, Idle);
            await pod.ReplyAsync(agent, $"Great! {keys}go{keys}\ton");
            Assert.Equal([string.Format(expected, "Great! go", "on"), "\r"], pod.Written);
            // Its Enter alone would submit what the person has in the prompt.
            await Assert.ThrowsAsync<AgentDialogOpenException>(() => pod.ReplyAsync(agent, keys));
            Assert.Equal(2, pod.Written.Count);
        }
    }

    public static TheoryData<AgentKind, string, string, Reply> Refused => new()
    {
        { AgentKind.Codex, Colours, "Blue", Reply.Number }, { AgentKind.OpenCode, Colours, "Blue", Reply.Number },
        { AgentKind.Codex, Colours, "green", Reply.Number },
        { AgentKind.Codex, """ "state":"unknown" """, "go on", Reply.None },
        { AgentKind.OpenCode, """ "state":"unknown","ready":false """, "go on", Reply.None },
        { AgentKind.Codex, Colours, "3", Reply.Number }, { AgentKind.Codex, Colours, "0", Reply.Number }, { AgentKind.Codex, Colours, "2 please", Reply.Number },
        // "1" is the number of one option and the name of another.
        { AgentKind.Codex, Swapped, "1", Reply.Number },
        { AgentKind.Codex, Two, "1", Reply.None }, { AgentKind.OpenCode, Several, "1", Reply.None }, { AgentKind.Codex, Unnamed, "1", Reply.None },
        { AgentKind.Claude, Two, "Red", Reply.None }, { AgentKind.Claude, Several, "Red", Reply.None }, { AgentKind.Claude, Unnamed, "Red", Reply.None },
        { AgentKind.Claude, Approval, "no", Reply.None }, { AgentKind.Claude, Approval, "later", Reply.None }, { AgentKind.Claude, Approval, "1", Reply.None },
        { AgentKind.Codex, Approval, "stop", Reply.None }, { AgentKind.OpenCode, Approval, "stop", Reply.None },
        { AgentKind.Claude, """ "state":"waiting" """, "ok", Reply.None },
    };

    [Theory, MemberData(nameof(Refused))]
    public async Task AReplyThatWouldChooseSomethingElse_TypesNothing(AgentKind agent, string state, string text, Reply takes)
    {
        foreach (var guards in new[] { true, false })
        {
            await using var pod = await Pod.StartAsync(guards, state);
            var submitted = false;
            var refused = await Assert.ThrowsAsync<AgentDialogOpenException>(() => pod.ReplyAsync(agent, text, () => { submitted = true; return Task.CompletedTask; }));
            Assert.Equal((takes, false), (refused.Takes, submitted));
            Assert.Empty(pod.Written);
        }
    }

    [Fact]
    public async Task APodThatDoesNotSay_GetsNothing()
    {
        await using var pod = await Pod.StartAsync(false, null);
        Assert.Equal(Reply.Unknown, (await Assert.ThrowsAsync<AgentDialogOpenException>(() => pod.ReplyAsync(AgentKind.Claude, "go on"))).Takes);
        Assert.Empty(pod.Written);
    }

    [Theory, InlineData(true), InlineData(false)]
    public async Task ADialogThatOpensDuringDelivery_StopsTheWrite(bool guards)
    {
        await using var pod = await Pod.StartAsync(guards, Idle);
        pod.AfterText = Approval;
        await Assert.ThrowsAsync<AgentDialogOpenException>(() => pod.ReplyAsync(AgentKind.Claude, "later"));
        Assert.Equal(["later"], pod.Written);
    }

    [Fact]
    public async Task ThePodsRefusalCounts_AndTheAnswerNamesItsQuestion()
    {
        // The menu is on the screen only: no report says so.
        await using (var pod = await Pod.StartAsync(true, Idle))
        {
            pod.Accepts = false;
            await Assert.ThrowsAsync<AgentDialogOpenException>(() => pod.ReplyAsync(AgentKind.Cursor, "later"));
            Assert.Empty(pod.Written);
            Assert.Equal(["true"], pod.Guards);
        }
        await using var asking = await Pod.StartAsync(true, Colours);
        await asking.ReplyAsync(AgentKind.Claude, "Blue");
        Assert.Equal(["7", "7"], asking.Guards);
    }

    [Fact]
    public async Task WhatTheAgentPrints_IsNoReport()
    {
        await using var pod = await Pod.StartAsync(true, Idle);
        pod.Replay = new string('x', 3 * 1024 * 1024) + """{"type":"agenthub","subtype":"activity","state":"waiting","reason":"approval"}""";
        await pod.ReplyAsync(AgentKind.Claude, "go on");
        Assert.Equal(["go on", "\r"], pod.Written);
    }

    [Fact]
    public void TheChatSaysWhatIsPossible()
    {
        Assert.EndsWith("open the session: https://hub.example.com/s/s1", ChatFormatting.DialogAnswer(Reply.Number, "https://hub.example.com/s/s1"));
        Assert.Equal(ChatFollowUps.PersonTyped + " https://hub.example.com/s/s1", ChatFormatting.DialogAnswer(Reply.Draft, "https://hub.example.com/s/s1"));
        Assert.All(Enum.GetValues<Reply>().Except([Reply.Draft]), takes => Assert.StartsWith("Your reply was not sent", ChatFormatting.DialogAnswer(takes, null)));
        Assert.EndsWith("in the session.", ChatFormatting.DialogAnswer(Reply.None, null));
    }

    [PostgreSqlFact]
    public async Task TelegramLinksToADialogTheChatCannotAnswer()
    {
        await using var pod = await Pod.StartAsync(true, Idle);
        pod.Accepts = false;
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("owner", "s1");
        await db.AddUserAsync("owner");
        var cfg = db.Configuration;
        cfg["AgentHub:AgentPort"] = pod.Port.ToString();
        cfg["FrontendOrigin"] = "https://hub.example.com";
        var users = new UserDirectory(cfg);
        await users.SetTelegramLinkAsync("owner", "10", false);
        var bindings = new ChatBindingStore(cfg);
        await bindings.InitializeAsync();
        await bindings.UpsertAsync(new("telegram", "s1", "owner", "10", null, null, false));
        await bindings.FollowAsync("telegram", "10", "s1", "owner", default);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var options = new TelegramOptions { Enabled = true, BotToken = "stand-in" };
        var client = new TelegramClient(new Factory(bot), options, NullLogger<TelegramClient>.Instance);
        var sessions = RuntimeProofProxy.Make<ISessionService>((method, _) => method.Name switch
        {
            nameof(ISessionService.GetSessionAsync) => Task.FromResult(new SessionInfo { Id = "s1", Owner = "owner",
                Title = "Session", Mode = SessionMode.Interactive, Agent = AgentKind.Claude, Phase = "Running", PodIp = "127.0.0.1" }),
            _ => throw new NotSupportedException(method.Name)
        });
        var service = new TelegramUpdateService(options, client, bindings, null!, users, null!, sessions,
            null!, null!, null!, TestPods.Live(new HttpClient()), cfg, NullLogger<TelegramUpdateService>.Instance);
        var update = TelegramUpdate.Parse("""{"message":{"message_id":50,"from":{"id":10},"chat":{"id":10,"type":"private"},"text":"later"}}""")!;
        await (Task)typeof(TelegramUpdateService).GetMethod("DispatchAsync", BindingFlags.NonPublic | BindingFlags.Instance)!
            .Invoke(service, [update, CancellationToken.None])!;
        var notice = Assert.Single(bot.Calls).Text;
        Assert.Contains("Your reply was not sent", notice);
        Assert.Contains("https://hub.example.com/s/s1", notice);
        Assert.Empty(pod.Written);
        Assert.Equal(["true"], pod.Guards);
    }

    private sealed class Factory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    /// <summary>The session agent's side of the connection, with the guard or as before it had one.</summary>
    private sealed class Pod(WebApplication app, bool guards, string? state) : IAsyncDisposable
    {
        public int Port => new Uri(app.Urls.Single()).Port;
        public ConcurrentQueue<string> Written { get; } = new();
        public ConcurrentQueue<string> Guards { get; } = new();
        public string? AfterText { get; set; }
        public string Replay { get; set; } = "terminal output";
        public bool Accepts { get; set; } = true;

        public static async Task<Pod> StartAsync(bool guards, string? state)
        {
            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Logging.ClearProviders();
            var app = builder.Build();
            app.UseWebSockets();
            var pod = new Pod(app, guards, state);
            app.Map("/", pod.ServeAsync);
            await app.StartAsync();
            return pod;
        }

        public Task ReplyAsync(AgentKind agent, string text, Func<Task>? beforeSubmit = null) => AgentTerminal.SendInputAsync(
            TestPods.Live(new HttpClient()), "s1", "127.0.0.1", new Uri(app.Urls.Single()).Port, agent, text, new CancellationTokenSource(TimeSpan.FromSeconds(30)).Token, beforeSubmit);

        private async Task ServeAsync(HttpContext context)
        {
            using var socket = await context.WebSockets.AcceptWebSocketAsync("tty");
            Task Send(string text) => socket.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, default);
            Task Report(string now) => Send($$"""{"type":"agenthub","subtype":"activity",{{(guards ? "\"guard\":7," : "")}}{{now}}}""");
            var buffer = new byte[16 * 1024];
            try
            {
                await Send(Replay);
                while (await socket.ReceiveAsync(buffer, default) is { MessageType: not WebSocketMessageType.Close } part)
                {
                    using var message = JsonDocument.Parse(buffer.AsMemory(0, part.Count));
                    if (message.RootElement.GetProperty("type").GetString() == "subscribe")
                    {
                        if (state is not null) await Report(state);
                        continue;
                    }
                    var guarded = message.RootElement.TryGetProperty("guard", out var guard);
                    if (guarded) Guards.Enqueue(guard.GetRawText());
                    var accepted = Accepts && !(guarded && AfterText is not null && !Written.IsEmpty);
                    if (accepted) Written.Enqueue(message.RootElement.GetProperty("data").GetString()!);
                    if (AfterText is not null) await Report(AfterText);
                    if (guarded) await Send($$"""{"type":"agenthub","subtype":"input","accepted":{{(accepted ? "true" : "false")}}}""" + "\n");
                }
                await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, default);
            }
            catch (WebSocketException) { /* The hub hung up first. */ }
        }

        public async ValueTask DisposeAsync() => await app.DisposeAsync();
    }
}
