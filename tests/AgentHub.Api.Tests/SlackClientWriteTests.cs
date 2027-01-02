using System.Net;
using System.Net.Http.Headers;
using AgentHub.Api.Ee.Slack;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public class SlackClientWriteTests
{
    [Theory]
    [InlineData("no")]
    [InlineData("throws")]
    [InlineData("cancelled")]
    public async Task ARefusedCopyIsReleasedHoweverTheWaitEnds(string end)
    {
        using var cancel = new CancellationTokenSource();
        var slack = new Refusing(end == "cancelled" ? 90 : 0);
        var client = new SlackClient(slack, new SlackOptions { BotToken = "made-up" }, NullLogger<SlackClient>.Instance);
        var sending = client.PostMessageAsync("D1", "hi", null, cancel.Token,
            () => end == "throws" ? throw new InvalidOperationException() : Task.FromResult(false));
        if (end == "cancelled")
        {
            // The whole time Slack asked for: a copy does not come early, its delivery ends the wait.
            Assert.NotSame(sending, await Task.WhenAny(sending, Task.Delay(300)));
            cancel.Cancel();
        }
        Assert.Null(await sending);
        Assert.True(Assert.Single(slack.Answers).Disposed);
    }

    private sealed class Refusing(int after) : HttpMessageHandler, IHttpClientFactory
    {
        public readonly List<Body> Answers = [];
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Answers.Add(new());
            var refused = new HttpResponseMessage(HttpStatusCode.TooManyRequests) { Content = Answers[^1] };
            refused.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(after));
            return Task.FromResult(refused);
        }
    }

    private sealed class Body() : StringContent("""{"ok":false,"error":"ratelimited"}""")
    {
        public bool Disposed { get; private set; }
        protected override void Dispose(bool disposing) { Disposed = true; base.Dispose(disposing); }
    }
}
