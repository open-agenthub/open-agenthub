using System.Collections.Concurrent;
using AgentHub.Api.Chat;
using AgentHub.Api.Models;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AgentHub.Api.Tests;

public class N8nNotifierTests
{
    // #1163: whoever knows the address can call the webhook.
    [Theory]
    [InlineData(200, null)]
    [InlineData(404, "The n8n webhook answered 404")]
    [InlineData(null, "n8n notification failed")]
    public async Task TheAddressOfTheWebhookIsNotLogged(int? status, string? expected)
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        var calls = 0;
        app.Run(context =>
        {
            calls++;
            context.Response.StatusCode = status ?? 500;
            return Task.CompletedTask;
        });
        await app.StartAsync();
        var address = app.Urls.Single() + "/webhook/the-address";
        // Nothing listens there any more.
        if (status is null) await app.StopAsync();

        var log = new Lines();
        var services = new ServiceCollection();
        services.AddLogging(logging => logging.SetMinimumLevel(LogLevel.Trace).AddProvider(log));
        services.AddSingleton<IConfiguration>(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["N8n:WebhookUrl"] = address }).Build());
        services.AddSingleton(new ChatTitles(() => new SecretRequestFlowTests.Sessions()));
        OutgoingRequestLog.Register(services);
        services.AddHttpClient<INotifier, N8nNotifier>();
        await using var provider = services.BuildServiceProvider();

        await provider.GetRequiredService<INotifier>().NotifyAsync(
            new SessionRecord { Id = "s1", Owner = "alice", Title = "Deploy", CallbackToken = "t", Mode = SessionMode.Interactive }, "finished", "Done");

        Assert.Equal(status is null ? 0 : 1, calls);
        Assert.DoesNotContain(log.Written, line => line.Contains("the-address"));
        if (expected is not null) Assert.Contains(log.Written, line => line.Contains(expected));
        else Assert.Empty(log.Written);

        // The control: a factory as it comes does write it.
        await using var plain = new ServiceCollection().AddLogging(logging => logging.AddProvider(log)).AddHttpClient().BuildServiceProvider();
        try { using var _ = await plain.GetRequiredService<IHttpClientFactory>().CreateClient().GetAsync(address); }
        catch (HttpRequestException) { }
        Assert.Contains(log.Written, line => line.Contains("the-address"));
    }

    internal sealed class Lines : ILoggerProvider, ILogger
    {
        public ConcurrentQueue<string> Written { get; } = new();
        public ILogger CreateLogger(string category) => this;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull { Written.Enqueue(state.ToString()!); return null; }
        public bool IsEnabled(LogLevel level) => true;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? error, Func<TState, Exception?, string> text) =>
            Written.Enqueue(text(state, error) + error);
        public void Dispose() { }
    }
}
