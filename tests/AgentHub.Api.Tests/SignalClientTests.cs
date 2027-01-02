using System.Net;
using AgentHub.Api.Chat.Signal;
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
    [InlineData("""{"timestamp":"1752900000001"}""", "1752900000001")] // what signal-cli-rest-api 0.94 sends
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

    private sealed class Service(HttpStatusCode status, string answer, List<string> requests) : HttpMessageHandler, IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            requests.Add($"{request.Method} {request.RequestUri!.AbsolutePath} {await request.Content!.ReadAsStringAsync(ct)}");
            return new(status) { Content = new StringContent(answer) };
        }
    }
}
