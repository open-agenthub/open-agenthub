using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json;
using AgentHub.Api.Services;
using AgentHub.Api.Models;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Sharing;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Xunit;

namespace AgentHub.Api.Tests;

public partial class SharedTelegramTests
{
    private sealed class LocalPod : IAgentPodRequests
    {
        public Task ConfirmAsync(string sessionId, string? podIp, CancellationToken ct)
        {
            Assert.Equal("127.0.0.1", podIp);
            return Task.CompletedTask;
        }

        public Task<HttpResponseMessage> SendAsync(string sessionId, HttpRequestMessage request,
            HttpCompletionOption completion, TimeSpan timeout, CancellationToken ct) => throw new NotSupportedException();
    }

    private static async Task<WebApplication> Terminal(ConcurrentQueue<string> input, bool refuseFirst = false, bool otherDialog = false,
        string launch = "launch-a", int number = 1, bool idle = false, bool draft = false)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        var app = builder.Build();
        app.UseWebSockets();
        app.Map("/", async context =>
        {
            using var socket = await context.WebSockets.AcceptWebSocketAsync("tty");
            var buffer = new byte[4096];
            try
            {
                while (socket.State == WebSocketState.Open)
                {
                    var message = await socket.ReceiveAsync(buffer, context.RequestAborted);
                    if (message.MessageType == WebSocketMessageType.Close)
                    {
                        await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "", Ct);
                        break;
                    }
                    using var frame = JsonDocument.Parse(buffer.AsMemory(0, message.Count));
                    if (frame.RootElement.GetProperty("type").GetString() == "subscribe")
                    {
                        if (otherDialog)
                        {
                            await socket.SendAsync("""{"type":"agenthub","subtype":"activity","state":"waiting","reason":"unknown","guard":2}"""u8.ToArray(), WebSocketMessageType.Text, true, Ct);
                            continue;
                        }
                        var activity = JsonSerializer.SerializeToUtf8Bytes(new
                        {
                            type = "agenthub", subtype = "activity", state = idle ? "idle" : "waiting", reason = "answer",
                            questions = new[] { new { multiSelect = false, options = Array.Empty<string>() } }, guard = number, launch
                        });
                        await socket.SendAsync(activity, WebSocketMessageType.Text, true, Ct);
                        continue;
                    }
                    var guard = frame.RootElement.GetProperty("guard");
                    if (idle ? guard.ValueKind != JsonValueKind.True :
                        guard.GetInt32() != number || frame.RootElement.GetProperty("launch").GetString() != launch)
                        throw new InvalidOperationException("The terminal write did not identify its destination.");
                    if (draft)
                    {
                        await socket.SendAsync("""{"type":"agenthub","subtype":"input","accepted":false,"reason":"person_typed"}"""u8.ToArray(), WebSocketMessageType.Text, true, Ct);
                        continue;
                    }
                    if (refuseFirst)
                    {
                        refuseFirst = false;
                        await socket.SendAsync("""{"type":"agenthub","subtype":"input","accepted":false}"""u8.ToArray(), WebSocketMessageType.Text, true, Ct);
                        continue;
                    }
                    input.Enqueue(frame.RootElement.GetProperty("data").GetString()!);
                    await socket.SendAsync("""{"type":"agenthub","subtype":"input","accepted":true}"""u8.ToArray(), WebSocketMessageType.Text, true, Ct);
                }
            }
            catch (WebSocketException) { /* A replica that loses the claim disconnects before typing. */ }
        });
        await app.StartAsync();
        return app;
    }

    [PostgreSqlFact]
    public async Task OwnerDeliveryPrecedesCopiesAndWebActivityClosesThemOnEitherReplica()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var b = new Replica(db, bot);
        var owner = new SecretRequestFlowTests.Notifier();
        InternalController Controller(Replica replica)
        {
            var controller = new InternalController(db.Sessions, [replica.Relay, owner], replica.Cluster,
                null!, [], [], db.Shares, null!)
            {
                ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
            };
            controller.Request.Headers["X-Agent-Token"] = "callback-s";
            controller.Request.Headers["X-Agent-Launch"] = "launch-a";
            return controller;
        }

        foreach (var dialog in new[] { true, false })
        {
            using var hook = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            await Controller(a).Notify("s", new("Which?", "question", false, SingleReply: true, QuestionNumber: 1), hook.Token);
            Assert.Equal("Which?", Assert.Single(owner.Events).Message);
            owner.Events.Clear();
            hook.Cancel();
            await a.Drain();
            var id = (await b.Store.ForOwnerAsync("s", "owner", null, Ct))!.Value;
            var copies = await b.Store.ReceiptsAsync(null, null, null, Ct, id);
            Assert.Equal(2, copies.Count);
            if (dialog) await Controller(b).QuestionState("s", new(false, null), Ct);
            else await Controller(b).TurnStarted("s", Ct);
            await b.Drain();
            Assert.Equal("closed", (await a.Store.QuestionAsync(id, Ct))!.State);
            await a.Handle(copies[0], text: "Late");
            Assert.Contains("closed", bot.Calls.Last().Text);
        }
        Assert.Equal(4, bot.Calls.Count(c => c.Method == "editMessageText"));

        foreach (var agent in new[] { "Claude", "Codex", "OpenCode" })
        {
            await db.ExecuteAsync("UPDATE sessions SET agent=@agent WHERE id='s'", new Npgsql.NpgsqlParameter("agent", agent));
            await Controller(a).Notify("s", new("Choose", "question", false, SingleReply: agent != "Claude"), Ct);
            await a.Drain();
            Assert.Equal("Choose", Assert.Single(owner.Events).Message);
            owner.Events.Clear();
            var notice = bot.Calls.Last();
            Assert.Contains("Please answer this one in AgentHub", notice.Text);
            Assert.Contains("https://example.com/s/s", notice.Text);
            Assert.Null(await b.Store.ForOwnerAsync("s", "owner", null, Ct));
        }
    }

    [PostgreSqlFact]
    public async Task ASummaryWithALinkCannotBeAnsweredByReply()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var b = new Replica(db, bot);
        var prompt = new SharedChatRelay.Prompt(Guid.NewGuid(), dialog: null);
        await db.Sessions.AskAsync("s", prompt.Id, Ct);
        await a.Relay.AskAsync((await db.Sessions.GetByIdAsync("s"))!, "Choose several", prompt);
        await a.Drain();
        var copy = (await b.Store.ReceiptsAsync(null, null, null, Ct, prompt.Id)).First();
        await b.Handle(copy, text: "Blue");
        Assert.Contains("Please answer this one in AgentHub", bot.Calls.Last().Text);
        Assert.Equal("notice", (await a.Store.QuestionAsync(prompt.Id, Ct))!.State);
        Assert.Null(await b.Store.ForOwnerAsync("s", "owner", null, Ct));
    }

    [PostgreSqlFact]
    public async Task StoppedReplicaReopensOnlyBeforeWritingAndCannotResumeAnOldReservation()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var b = new Replica(db, bot);
        await a.AskQuestion("Choose", "99");
        var id = (await b.Store.ForOwnerAsync("s", "owner", null, Ct))!.Value;
        var abandoned = Guid.NewGuid();
        Assert.True(await a.Store.ClaimAsync(id, "owner", null, abandoned, Ct));
        Assert.False(await b.Store.OpenAsync(id, Ct));
        const string expire = "UPDATE shared_questions SET deadline=clock_timestamp()-interval '1 second'";
        await db.ExecuteAsync(expire);
        Assert.True(await b.Store.OpenAsync(id, Ct));
        var replacement = Guid.NewGuid();
        Assert.True(await b.Store.ClaimAsync(id, "owner", null, replacement, Ct));
        Assert.False(await a.Store.BeginWriteAsync(id, abandoned, Ct));
        Assert.True(await b.Store.BeginWriteAsync(id, replacement, Ct));
        await db.ExecuteAsync(expire);
        Assert.Null(await a.Store.ForOwnerAsync("s", "owner", null, Ct));
        Assert.Equal(id, await a.Store.ForOwnerAsync("s", "owner", "1/99", Ct));
        Assert.Equal("uncertain", (await a.Store.QuestionAsync(id, Ct))!.State);
        Assert.False(await a.Store.OpenAsync(id, Ct));
        Assert.False(await a.Store.ClaimAsync(id, "owner", null, Guid.NewGuid(), Ct));
    }

    [PostgreSqlFact]
    public async Task AnOwnerReplyWhileTheCopyIsQueuedKeepsTheOrdinaryPath()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var b = new Replica(db, bot);
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        var prompt = new SharedChatRelay.Prompt(Guid.NewGuid(), new("launch-a", 1));
        await db.Sessions.AskAsync("s", prompt.Id, Ct);
        await prompt.RecordAsync("1", "99");
        Assert.Null(await b.Relay.OwnerAnswerAsync(AgentKind.Claude, "s", "owner", "owner", "127.0.0.1", "Red",
            "1/99", null, _ => throw new InvalidOperationException(), Ct));
        await a.Relay.AskAsync(session, "Which?", prompt);
        await a.Drain();
        Assert.Empty(bot.Calls);

        var pending = Guid.NewGuid();
        await db.Sessions.AskAsync("s", pending, Ct);
        await a.Store.ReplaceAsync(session, pending, Ct, new("launch-a", 1));
        await a.Store.RecordOwnerAsync(pending, "1", "100", Ct);
        Assert.Null(await b.Store.ForOwnerAsync("s", "owner", "1/100", Ct));
        Assert.False(await a.Store.OpenAsync(pending, Ct));
    }

    [PostgreSqlFact]
    public async Task ACopyKeepsTheLaunchAndQuestionThatIssuedIt()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        await a.AskQuestion("Which?", "99");
        var id = (await a.Store.ForOwnerAsync("s", "owner", "1/99", Ct))!.Value;
        var copy = (await a.Store.ReceiptsAsync(null, null, null, Ct, id)).First();
        foreach (var (launch, number) in new[] { ("launch-a", 2), ("launch-b", 1) })
        {
            var input = new ConcurrentQueue<string>();
            await using var app = await Terminal(input, launch: launch, number: number);
            var b = new Replica(db, bot, new LocalPod(), new Uri(app.Urls.Single()).Port);
            await b.Handle(copy, text: "Blue");
            Assert.Empty(input);
            Assert.Equal("open", (await a.Store.QuestionAsync(id, Ct))!.State);
        }
    }

    [PostgreSqlTheory]
    [InlineData(null)]
    [InlineData("1/77")] // A reply to some other message of the chat.
    public async Task AnIdlePromptTakesAnOrdinaryOwnerMessageWhenBothCloseReportsAreLost(string? ordinary)
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        var input = new ConcurrentQueue<string>();
        await using var app = await Terminal(input, idle: true);
        var b = new Replica(db, bot, new LocalPod(), new Uri(app.Urls.Single()).Port);
        await a.AskQuestion("Which?", "99");
        var id = (await a.Store.ForOwnerAsync("s", "owner", "1/99", Ct))!.Value;
        Task<bool?> Send(string? reference) => b.Relay.OwnerAnswerAsync(AgentKind.Claude, "s", "owner", "owner",
            "127.0.0.1", "New task", reference, null, _ => Task.CompletedTask, Ct);
        Assert.False(await Send("1/99"));
        Assert.Empty(input);
        Assert.True(await Send(ordinary));
        await b.Drain();
        Assert.Equal(new[] { "New task", "\r" }, input.ToArray());
        Assert.Equal("closed", (await a.Store.QuestionAsync(id, Ct))!.State);
    }

    [PostgreSqlFact]
    public async Task TheOwnerReceivesThePreparedNameOnAnAnsweredCopy()
    {
        await using var db = await Setup();
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot);
        await a.AskQuestion("Which?", "99");
        var id = (await a.Store.ForOwnerAsync("s", "owner", "1/99", Ct))!.Value;
        var claim = Guid.NewGuid();
        Assert.True(await a.Store.ClaimAsync(id, "private-value", null, claim, Ct));
        Assert.True(await a.Store.BeginWriteAsync(id, claim, Ct));
        await a.Store.FinishAsync(id, claim, true, Ct);
        string? status = null;
        Assert.False(await a.Relay.OwnerAnswerAsync(AgentKind.Claude, "s", "owner", "owner", "127.0.0.1",
            "New task", "1/99", null, text => { status = text; return Task.CompletedTask; }, Ct));
        Assert.Equal("Answered by ***.", status);
    }

    [PostgreSqlFact]
    public async Task ADialogTheChatCannotAnswerLeavesTheQuestionUnclaimed()
    {
        await using var db = await Setup();
        var input = new ConcurrentQueue<string>();
        await using var app = await Terminal(input, otherDialog: true);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot, new LocalPod(), new Uri(app.Urls.Single()).Port);
        await a.AskQuestion("Which?", "99");
        var id = (await a.Store.ForOwnerAsync("s", "owner", "1/99", Ct))!.Value;
        var copies = await a.Store.ReceiptsAsync(null, null, null, Ct, id);
        await a.Handle(copies[0], text: "Blue");
        Assert.Empty(input);
        Assert.Contains("https://example.com/s/s", bot.Calls.Last().Text);
        Assert.Equal("open", (await a.Store.QuestionAsync(id, Ct))!.State);
    }

    [PostgreSqlFact]
    public async Task AnotherReplicaCanAnswerAfterTheFirstKeyIsRefused()
    {
        await using var db = await Setup();
        var input = new ConcurrentQueue<string>();
        await using var app = await Terminal(input, refuseFirst: true);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        int port = new Uri(app.Urls.Single()).Port;
        var a = new Replica(db, bot, new LocalPod(), port);
        var b = new Replica(db, bot, new LocalPod(), port);
        await a.AskQuestion("Which?", "99");
        var id = (await b.Store.ForOwnerAsync("s", "owner", "1/99", Ct))!.Value;
        var copies = await b.Store.ReceiptsAsync(null, null, null, Ct, id);
        await a.Handle(copies[0], text: "Blue");
        Assert.Empty(input);
        Assert.Contains("https://example.com/s/s", bot.Calls.Last().Text);
        Assert.Equal("open", (await b.Store.QuestionAsync(id, Ct))!.State);
        await b.Handle(copies[1], text: "Red");
        Assert.Equal(new[] { $"[Reply from {copies[1].Target.Recipient}] Red", "\r" }, input.ToArray());
    }

    [PostgreSqlFact]
    public async Task OneTelegramOrOwnerReplyReachesTheTerminal()
    {
        await using var db = await Setup();
        var input = new ConcurrentQueue<string>();
        await using var app = await Terminal(input);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        int port = new Uri(app.Urls.Single()).Port;
        var a = new Replica(db, bot, new LocalPod(), port);
        var b = new Replica(db, bot, new LocalPod(), port);
        await a.AskQuestion("Which private-value?", "99");
        var id = (await b.Store.ForOwnerAsync("s", "owner", "1/99", Ct))!.Value;
        var copies = await b.Store.ReceiptsAsync(null, null, null, Ct, id);
        Assert.Equal(2, copies.Count);
        Assert.All(bot.Calls, c => Assert.DoesNotContain("private-value", c.Text));
        var notices = new ConcurrentQueue<string>();
        Task Report(string text) { notices.Enqueue(text); return Task.CompletedTask; }
        await Task.WhenAll(a.Handle(copies[0], text: "Blue"),
            b.Relay.OwnerAnswerAsync(AgentKind.Claude, "s", "owner", "owner", "127.0.0.1", "Red", null, null, Report, Ct));
        var result = (await a.Store.QuestionAsync(id, Ct))!;
        Assert.Equal("sent", result.State);
        Assert.Equal(new[] { result.Actor == "owner" ? "Red" : $"[Reply from {result.Actor}] Blue", "\r" }, input.ToArray());
        await Task.WhenAll(a.Drain(), b.Drain());
        var edits = bot.Calls.Where(c => c.Method == "editMessageText").ToList();
        Assert.Equal(2, edits.Count);
        Assert.All(edits, c => Assert.Contains($"Answered by {result.Actor}", c.Text));
        await b.AskQuestion("New question");
        await a.Handle(copies[1], text: "Late");
        Assert.False(await b.Relay.OwnerAnswerAsync(AgentKind.Claude, "s", "owner", "owner", "127.0.0.1", "Late", "1/99", null, Report, Ct));
        Assert.Contains($"Answered by {result.Actor}", notices.Last());
        Assert.DoesNotContain("Blue", notices.Last());
        Assert.Equal(2, input.Count);
    }

    [PostgreSqlFact]
    public async Task APreWriteFailureCanBeRetriedButAnUncertainWriteCannot()
    {
        await using var db = await Setup();
        var input = new ConcurrentQueue<string>();
        await using var app = await Terminal(input);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = new Replica(db, bot, new SlackThreadSenderPostgresTests.RecordingPods());
        var b = new Replica(db, bot, new LocalPod(), new Uri(app.Urls.Single()).Port);
        await a.AskQuestion("Choose");
        var id = (await b.Store.ForOwnerAsync("s", "owner", null, Ct))!.Value;
        var copy = (await a.Store.ReceiptsAsync(null, null, null, Ct, id)).First();
        await a.Handle(copy, text: "Red");
        Assert.True(await b.Store.OpenAsync(id, Ct));
        Assert.Contains("did not reach", bot.Calls.Last().Text);
        var notices = new List<string>();
        Task Report(string text) { notices.Add(text); return Task.CompletedTask; }
        Assert.False(await b.Relay.OwnerAnswerAsync(AgentKind.Claude, "s", "owner", "owner", "127.0.0.1", "Blue", null,
            () => throw new IOException(), Report, Ct));
        Assert.Contains("closed", notices.Single());
        await b.Handle(copy, text: "Retry");
        Assert.Equal("Blue", Assert.Single(input));
        Assert.DoesNotContain(bot.Calls, c => c.Text.Contains("Answered by"));
        Assert.Equal("uncertain", (await a.Store.QuestionAsync(id, Ct))!.State);
    }
}
