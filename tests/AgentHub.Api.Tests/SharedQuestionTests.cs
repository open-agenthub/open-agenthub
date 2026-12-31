using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json;
using AgentHub.Api.Services;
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

    private static async Task<WebApplication> Terminal(ConcurrentQueue<string> input)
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
                    input.Enqueue(frame.RootElement.GetProperty("data").GetString()!);
                }
            }
            catch (WebSocketException) { /* A replica that loses the claim disconnects before typing. */ }
        });
        await app.StartAsync();
        return app;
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
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        var record = await a.Relay.AskAsync(session, "Which private-value?", Ct);
        await record!("1", "99");
        var id = (await b.Store.ForOwnerAsync("s", "owner", "1/99", Ct))!.Value;
        var copies = await b.Store.ReceiptsAsync(null, null, null, Ct, id);
        Assert.Equal(2, copies.Count);
        Assert.All(bot.Calls, c => Assert.DoesNotContain("private-value", c.Text));
        var notices = new ConcurrentQueue<string>();
        Task Report(string text) { notices.Enqueue(text); return Task.CompletedTask; }
        await Task.WhenAll(a.Handle(copies[0], text: "Blue"),
            b.Relay.OwnerAnswerAsync("s", "owner", "owner", "127.0.0.1", "Red", null, null, Report, Ct));
        var result = (await a.Store.QuestionAsync(id, Ct))!;
        Assert.Equal("sent", result.State);
        Assert.Equal(new[] { result.Actor == "owner" ? "Red" : $"[Reply from {result.Actor}] Blue", "\r" }, input.ToArray());
        var edits = bot.Calls.Where(c => c.Method == "editMessageText").ToList();
        Assert.Equal(2, edits.Count);
        Assert.All(edits, c => Assert.Contains($"Answered by {result.Actor}", c.Text));
        await b.Relay.AskAsync(session, "New question", Ct);
        await a.Handle(copies[1], text: "Late");
        Assert.False(await b.Relay.OwnerAnswerAsync("s", "owner", "owner", "127.0.0.1", "Late", "1/99", null, Report, Ct));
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
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        await a.Relay.AskAsync(session, "Choose", Ct);
        var id = (await b.Store.ForOwnerAsync("s", "owner", null, Ct))!.Value;
        var copy = (await a.Store.ReceiptsAsync(null, null, null, Ct, id)).First();
        await a.Handle(copy, text: "Red");
        Assert.True(await b.Store.OpenAsync(id, Ct));
        Assert.Contains("did not reach", bot.Calls.Last().Text);
        var notices = new List<string>();
        Task Report(string text) { notices.Add(text); return Task.CompletedTask; }
        Assert.False(await b.Relay.OwnerAnswerAsync("s", "owner", "owner", "127.0.0.1", "Blue", null,
            () => throw new IOException(), Report, Ct));
        Assert.Contains("closed", notices.Single());
        await b.Handle(copy, text: "Retry");
        Assert.Equal("Blue", Assert.Single(input));
        Assert.DoesNotContain(bot.Calls, c => c.Text.Contains("Answered by"));
        Assert.Equal("uncertain", (await a.Store.QuestionAsync(id, Ct))!.State);
    }
}
