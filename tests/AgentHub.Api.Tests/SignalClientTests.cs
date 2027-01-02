using System.Net;
using AgentHub.Api.Chat.Signal;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public class SignalClientTests
{
    private static (SignalClient Client, List<string> Requests) Create(HttpStatusCode status, string answer)
    {
        var requests = new List<string>();
        var options = new SignalOptions { Enabled = true, ApiUrl = "http://signal.example.com/", Number = "+15550000" };
        return (new(new Service(status, answer, requests), options, NullLogger<SignalClient>.Instance), requests);
    }

    [Theory]
    [InlineData("""{"timestamp":"1752900000001"}""", "1752900000001")] // what signal-cli-rest-api sends up to 0.100
    [InlineData("""[{"timestamp":"1752900000001"}]""", "1752900000001")] // from 0.101
    [InlineData("""[{"timestamp":"1752900000001"},{"timestamp":"1752900000002"}]""", null)] // one recipient has one message
    [InlineData("""[{"timestamp":"123","errors":{"recipients":[{"reason":"UNREGISTERED_FAILURE"}]}}]""", null)]
    [InlineData("""[{"timestamp":"123","errors":{"recipients":[{"reason":"UNKNOWN"}]}}]""", null)]
    [InlineData("""[{"timestamp":"123","errors":{"recipients":[]}}]""", "123")]
    [InlineData("[1]", null)]
    [InlineData("""{"timestamp":1752900000001}""", "1752900000001")]
    [InlineData("""{"timestamp":"soon"}""", null)]
    [InlineData("""{"timestamp":null}""", null)]
    [InlineData("""{"timestamp":1.5}""", null)]
    [InlineData("{}", null)]
    [InlineData("[]", null)]
    [InlineData("", null)]
    public async Task SendReturnsTheIdOfTheMessage(string answer, string? id)
    {
        var (client, requests) = Create(HttpStatusCode.Created, answer);
        Assert.Equal(id, await client.SendAsync("+15550100", "hello", default));
        Assert.StartsWith("POST /v2/send ", Assert.Single(requests));
    }

    [Theory]
    [InlineData("NETWORK_FAILURE", "+15550100", true, 2)]
    [InlineData("NETWORK_FAILURE", "+15550100", false, 1)]
    [InlineData("NETWORK_FAILURE", "+15550101", true, 1)]
    [InlineData("IDENTITY_FAILURE", "+15550100", true, 1)]
    [InlineData("RATE_LIMIT_FAILURE", "+15550100", true, 1)]
    [InlineData("INVALID_PRE_KEY_FAILURE", "+15550100", true, 1)]
    [InlineData("UNREGISTERED_FAILURE", "+15550100", true, 1)]
    public async Task RetryRequiresTheCurrentPrivateRecipient(string reason, string number, bool current, int sends)
    {
        var answer = System.Text.Json.JsonSerializer.Serialize(new[] {
            new { timestamp = "1", errors = new { recipients = new[] { new { reason, number } } } }
        });
        var (client, requests) = Create(HttpStatusCode.Created, answer);
        var delivery = await client.DeliverAsync("+15550100", "hello", default, () => Task.FromResult(current));
        Assert.Null(delivery.Timestamp);
        Assert.NotNull(delivery.Failure);
        Assert.Equal(sends, requests.Count);
    }

    [Fact]
    public async Task UnconfirmedSendIsNeverRepeated()
    {
        var (client, requests) = Create(HttpStatusCode.GatewayTimeout, "");
        var delivery = await client.DeliverAsync("+15550100", "hello", default, () => Task.FromResult(true));
        Assert.Null(delivery.Timestamp);
        Assert.Null(delivery.Failure);
        Assert.Single(requests);
    }

    [Fact]
    public async Task TimeoutAfterPostingDoesNotClaimSuccessOrFailure()
    {
        var requests = new List<string>();
        var service = new Service(HttpStatusCode.Created, null, requests);
        var client = new SignalClient(service, new SignalOptions { ApiUrl = "http://signal.example.com" }, NullLogger<SignalClient>.Instance);
        var delivery = await client.DeliverAsync("+15550100", "hello", default, () => Task.FromResult(true));
        Assert.Null(delivery.Timestamp);
        Assert.Null(delivery.Failure);
        Assert.Single(requests);
    }

    // 0.94 has no route for it. The message stays then, and nothing else is sent instead.
    [Theory]
    [InlineData(HttpStatusCode.Created, true)]
    [InlineData(HttpStatusCode.NotFound, false)]
    public async Task DeleteUsesItsOwnRoute(HttpStatusCode status, bool deleted)
    {
        var (client, requests) = Create(status, """{"timestamp":"1752900000002"}""");
        Assert.Equal(deleted, await client.TryDeleteAsync("+15550100", "1752900000001", default));
        Assert.Equal("""DELETE /v1/remote-delete/%2B15550000 {"recipient":"\u002B15550100","timestamp":1752900000001}""", Assert.Single(requests));
    }

    // With the registration of Program.cs and a real request, because the factory writes these lines and not the client.
    [Theory]
    [InlineData(201)]
    [InlineData(400)]
    [InlineData(404)]
    public async Task NoPhoneNumberReachesTheLog(int status)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        app.Run(async context =>
        {
            context.Response.StatusCode = status;
            await context.Response.WriteAsync("""{"timestamp":"1","error":"+15550100 is not registered"}""");
        });
        await app.StartAsync();

        var log = new Lines();
        var services = new ServiceCollection();
        services.AddLogging(b => b.SetMinimumLevel(LogLevel.Trace).AddProvider(log));
        AgentHub.Api.Services.OutgoingRequestLog.Register(services);
        SignalClient.AddHttpClient(services);
        await using var provider = services.BuildServiceProvider();
        var http = provider.GetRequiredService<IHttpClientFactory>();
        var client = new SignalClient(http, new SignalOptions { Enabled = true, ApiUrl = app.Urls.Single(), Number = "+15550000" },
            provider.GetRequiredService<ILogger<SignalClient>>());
        await client.SendAsync("+15550100", "hello", default);
        await client.TryDeleteAsync("+15550100", "1752900000001", default);
        Assert.DoesNotContain(log.Written, line => line.Contains("1555"));
        // What the hub writes for every client, so that a failed request to the service leaves a trace.
        foreach (var method in new[] { "POST", "DELETE" })
            Assert.Equal(status >= 400 ? 1 : 0, log.Written.Count(line => line == $"{method} request to 127.0.0.1 was answered with {status}"));

        // The control: a client without the hub's log does write the address.
        await using var plain = new ServiceCollection().AddLogging(b => b.SetMinimumLevel(LogLevel.Trace).AddProvider(log)).AddHttpClient().BuildServiceProvider();
        using var _ = await plain.GetRequiredService<IHttpClientFactory>().CreateClient().GetAsync(app.Urls.Single() + "/v1/remote-delete/%2B15550000");
        Assert.Contains(log.Written, line => line.Contains("15550000"));
    }

    private sealed class Lines : ILoggerProvider, ILogger
    {
        public System.Collections.Concurrent.ConcurrentQueue<string> Written { get; } = new();
        public ILogger CreateLogger(string category) => this;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull { Written.Enqueue(state.ToString()!); return null; }
        public bool IsEnabled(LogLevel level) => true;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? error, Func<TState, Exception?, string> text) =>
            Written.Enqueue(text(state, error) + error);
        public void Dispose() { }
    }

    private sealed class Service(HttpStatusCode status, string? answer, List<string> requests) : HttpMessageHandler, IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            requests.Add($"{request.Method} {request.RequestUri!.AbsolutePath} {await request.Content!.ReadAsStringAsync(ct)}");
            if (answer is null) throw new TaskCanceledException();
            return new(status) { Content = new StringContent(answer) };
        }
    }
}
