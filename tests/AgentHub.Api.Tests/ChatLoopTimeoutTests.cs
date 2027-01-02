using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Signal;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Ee.Slack;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using k8s;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A request that runs out of time does not end a chat connection for good (#930).</summary>
public class ChatLoopTimeoutTests
{
    /// <summary>A cluster that takes connections and never answers, asked through the real client.</summary>
    private sealed class SilentCluster : IDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly Kubernetes _client;
        public int Asked;
        public SilentCluster()
        {
            _listener.Start();
            _client = new(new KubernetesClientConfiguration { Host = "http://" + _listener.LocalEndpoint, HttpClientTimeout = TimeSpan.FromMilliseconds(300) });
        }
        public ISessionService Sessions => RuntimeProofProxy.Make<ISessionService>((method, args) =>
            method.Name == nameof(ISessionService.GetSessionAsync) ? Get((CancellationToken)args![2]!) : null);
        private async Task<SessionInfo?> Get(CancellationToken ct)
        {
            Interlocked.Increment(ref Asked);
            await _client.CoreV1.ReadNamespacedPodAsync("session-s1", "sessions", cancellationToken: ct);
            return null;
        }
        public void Dispose() { _client.Dispose(); _listener.Stop(); }
    }

    private sealed class Answers(Func<HttpRequestMessage, string> answer) : HttpMessageHandler, IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(answer(request), Encoding.UTF8, "application/json") });
    }

    private static async Task<(PostgresSharingDatabase Db, UserDirectory Users, ChatBindingStore Bindings)> Linked(string platform, string chat)
    {
        var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("owner", "s1");
        await db.AddUserAsync("owner");
        var bindings = new ChatBindingStore(db.Configuration);
        await bindings.InitializeAsync();
        await bindings.UpsertAsync(new(platform, "s1", "owner", chat, null, null, true));
        return (db, new UserDirectory(db.Configuration), bindings);
    }

    /// <summary>The second message is the proof: the first one's request ran out of time.</summary>
    private static async Task GoesOn(BackgroundService service, Func<bool> reached)
    {
        await service.StartAsync(CancellationToken.None);
        for (var end = DateTime.UtcNow.AddSeconds(30); !reached() && DateTime.UtcNow < end && !service.ExecuteTask!.IsCompleted;) await Task.Delay(20);
        Assert.False(service.ExecuteTask!.IsCompleted, "The connection ended for good.");
        Assert.True(reached());
        await service.StopAsync(CancellationToken.None);
        Assert.True(service.ExecuteTask.IsCompleted);
        service.Dispose();
    }

    [PostgreSqlFact]
    public async Task Telegram()
    {
        using var cluster = new SilentCluster();
        var (db, users, bindings) = await Linked("telegram", "10");
        await using var _ = db;
        await users.SetTelegramLinkAsync("owner", "10", false);
        var polls = 0;
        var bot = new Answers(request => request.RequestUri!.AbsolutePath.EndsWith("getUpdates") && Interlocked.Increment(ref polls) is var n && n <= 2
            ? $$$"""{"ok":true,"result":[{"update_id":{{{n}}},"message":{"message_id":{{{n}}},"from":{"id":10},"chat":{"id":10,"type":"private"},"text":"hello"}}]}"""
            : """{"ok":true,"result":[]}""");
        var options = new TelegramOptions { Enabled = true, BotToken = "stand-in" };
        await GoesOn(new TelegramUpdateService(options, new TelegramClient(bot, options, NullLogger<TelegramClient>.Instance), bindings, null!, users, null!,
            cluster.Sessions, null!, null!, null!, TestPods.Live(new HttpClient()), db.Configuration, NullLogger<TelegramUpdateService>.Instance), () => cluster.Asked >= 2);
    }

    [PostgreSqlFact]
    public async Task Signal()
    {
        using var cluster = new SilentCluster();
        var (db, users, bindings) = await Linked("signal", "+15550001111");
        await using var _ = db;
        await users.SetSignalNumberAsync("owner", "+15550001111");
        await users.SetSignalVerifiedAsync("owner", true);
        await users.SetSignalEnabledAsync("owner", true);
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        app.UseWebSockets();
        app.Run(async context =>
        {
            if (!context.WebSockets.IsWebSocketRequest) return;
            using var socket = await context.WebSockets.AcceptWebSocketAsync();
            for (var n = 1; n <= 2; n++)
                await socket.SendAsync(Encoding.UTF8.GetBytes($$$$"""{"envelope":{"sourceNumber":"+15550001111","timestamp":{{{{n}}}},"dataMessage":{"message":"hello"}}}"""),
                    WebSocketMessageType.Text, true, context.RequestAborted);
            try { await socket.ReceiveAsync(new byte[16], context.RequestAborted); } catch (Exception e) when (e is WebSocketException or OperationCanceledException) { }
        });
        await app.StartAsync();
        var options = new SignalOptions { Enabled = true, ApiUrl = app.Urls.Single(), Number = "+15550001235" };
        await GoesOn(new SignalReceiveService(options, new SignalClient(new Answers(_ => "{}"), options, NullLogger<SignalClient>.Instance), bindings, users, null!,
            cluster.Sessions, null!, null!, TestPods.Live(new HttpClient()), db.Configuration, NullLogger<SignalReceiveService>.Instance), () => cluster.Asked >= 2);
        await app.StopAsync();
    }

    /// <summary>Here the chat's own service is enough: asking it for a new connection has no catch of its own.</summary>
    [Fact]
    public async Task Slack()
    {
        var asked = 0;
        var api = new Answers(_ => Interlocked.Increment(ref asked) == 1 ? throw new TaskCanceledException("The request was canceled due to the configured HttpClient.Timeout.") : """{"ok":false}""");
        var options = new SlackOptions { Enabled = true, BotToken = "stand-in", AppToken = "stand-in" };
        await GoesOn(new SlackSocketModeService(options, new FakeEnterpriseLicense(true), new SlackClient(api, options, NullLogger<SlackClient>.Instance), null!, null!, null!, null!,
            null!, null!, null!, null!, new Microsoft.Extensions.Configuration.ConfigurationBuilder().Build(), NullLogger<SlackSocketModeService>.Instance), () => asked >= 2);
    }
}
