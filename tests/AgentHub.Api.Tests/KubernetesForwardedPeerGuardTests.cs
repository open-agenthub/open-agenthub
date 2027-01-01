using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using AgentHub.Api.Auth;
using k8s;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>The guard against a server that answers as the API server does, over real HTTP: what a watch without any
/// event looks like to the client is the point, and a fake client would not show it.</summary>
public sealed class KubernetesForwardedPeerGuardTests
{
    private static readonly IPAddress Proxy = IPAddress.Parse("10.0.0.9"), Workload = IPAddress.Parse("10.0.0.7");
    private const string Pod = """{"metadata":{"name":"p"},"status":{"podIP":"10.0.0.7"}}""";

    private sealed class Rig : ILogger<KubernetesForwardedPeerGuard>, IAsyncDisposable
    {
        private WebApplication _app = null!;
        public KubernetesForwardedPeerGuard Guard = null!;
        public readonly ConcurrentQueue<LogLevel> Notices = new();
        public volatile Func<HttpContext, Task> List = Pods, Watch = Quiet;
        public int Lists;

        public static Task Pods(HttpContext c)
        {
            c.Response.ContentType = "application/json";
            return c.Response.WriteAsync($$"""{"kind":"PodList","apiVersion":"v1","metadata":{"resourceVersion":"1"},"items":[{{Pod}}]}""");
        }
        /// <summary>No event: success, headers, and a body that ends without a line.</summary>
        public static Task Quiet(HttpContext c) => c.Response.StartAsync();

        public static async Task<Rig> StartAsync()
        {
            var rig = new Rig();
            var builder = WebApplication.CreateSlimBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            rig._app = builder.Build();
            rig._app.Run(c =>
            {
                var watch = c.Request.Query["watch"] == "true";
                if (!watch) Interlocked.Increment(ref rig.Lists);
                return watch ? rig.Watch(c) : rig.List(c);
            });
            await rig._app.StartAsync();
            var url = rig._app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
            rig.Guard = new KubernetesForwardedPeerGuard(new ConfigurationBuilder().Build(), rig, new KubernetesClientConfiguration { Host = url });
            await rig.Guard.StartAsync(default);
            return rig;
        }

        public Task<bool> TrustedAsync(IPAddress address) => Guard.CanForwardAsync(address, default);
        public async Task UntilAsync(Func<Task<bool>> met)
        {
            for (var clock = Stopwatch.StartNew(); clock.Elapsed < TimeSpan.FromSeconds(20); await Task.Delay(10)) if (await met()) return;
            Assert.Fail("Nothing happened in 20 seconds.");
        }
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? exception, Func<TState, Exception?, string> format) => Notices.Enqueue(level);
        public bool IsEnabled(LogLevel level) => true;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public async ValueTask DisposeAsync() { await Guard.StopAsync(default); Guard.Dispose(); await _app.DisposeAsync(); }
    }

    /// <summary>A proxy's error page with status 200, for example: not one of the exceptions the client names.</summary>
    [Fact]
    public async Task AnAnswerThatIsNotJson_EndsTheTrustUntilTheNextGoodOne()
    {
        await using var rig = await Rig.StartAsync();
        await rig.UntilAsync(() => rig.TrustedAsync(Proxy));
        rig.List = c => c.Response.WriteAsync("<html>");
        await rig.UntilAsync(async () => !await rig.TrustedAsync(Proxy));
        rig.List = Rig.Pods;
        await rig.UntilAsync(() => rig.TrustedAsync(Proxy));
        Assert.Null(rig.Guard.ExecuteTask!.Exception);
    }

    [Fact]
    public async Task AWatchWithoutEvents_KeepsTheInventory_AndSaysNothing()
    {
        await using var rig = await Rig.StartAsync();
        await rig.UntilAsync(async () => await rig.TrustedAsync(Proxy));
        // The question before the first list is the only one without an inventory.
        rig.Notices.Clear();
        var (from, clock) = (rig.Lists, Stopwatch.StartNew());
        while (rig.Lists < from + 5)
        {
            Assert.True(await rig.TrustedAsync(Proxy));
            Assert.False(await rig.TrustedAsync(Workload));
            await Task.Delay(5);
        }
        Assert.DoesNotContain(LogLevel.Warning, rig.Notices);
        // Ends that come at once do not turn into a loop without a pause.
        Assert.True(clock.Elapsed > TimeSpan.FromMilliseconds(900), clock.Elapsed.ToString());
    }

    public static TheoryData<string> Failures => ["error status with an empty body", "no answer", "cut answer"];

    [Theory]
    [MemberData(nameof(Failures))]
    public async Task AFailedWatch_DropsTheInventory_AndIsReportedOnce(string failure)
    {
        await using var rig = await Rig.StartAsync();
        await rig.UntilAsync(async () => await rig.TrustedAsync(Proxy));
        rig.Notices.Clear();
        var (held, failed) = (new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously), new Stopwatch());
        rig.Watch = async c =>
        {
            // The next list is held back, so that the watch alone is what drops the inventory. Then it fails too, so
            // that this is one outage and not one for each refresh.
            rig.List = async next => { await held.Task; await Unavailable(next); };
            failed.Start();
            if (failure.StartsWith("error")) { c.Response.StatusCode = 500; return; }
            if (failure == "cut answer") { await c.Response.StartAsync(); await c.Response.Body.FlushAsync(); }
            c.Abort();
        };
        await rig.UntilAsync(async () => failed.IsRunning && !await rig.TrustedAsync(Proxy));
        Assert.True(failed.Elapsed < TimeSpan.FromSeconds(3), failed.Elapsed.ToString());
        held.SetResult();
        var lists = rig.Lists;
        await rig.UntilAsync(() => Task.FromResult(rig.Lists > lists + 2));
        Assert.Equal([LogLevel.Warning], rig.Notices);

        (rig.Watch, rig.List) = (Rig.Quiet, Rig.Pods);
        await rig.UntilAsync(async () => await rig.TrustedAsync(Proxy));
        Assert.Equal([LogLevel.Warning, LogLevel.Information], rig.Notices);
        Assert.False(await rig.TrustedAsync(Workload));
    }

    private static Task Unavailable(HttpContext c) { c.Response.StatusCode = 503; return Task.CompletedTask; }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AServerThatHangs_IsNotTrustedForMoreThanFiveSecondsAfterTheLastList(bool watchHangs)
    {
        await using var rig = await Rig.StartAsync();
        await rig.UntilAsync(async () => await rig.TrustedAsync(Proxy));
        rig.Notices.Clear();
        var listed = Stopwatch.StartNew();
        rig.List = async c =>
        {
            if (!watchHangs) { await Task.Delay(Timeout.Infinite, c.RequestAborted); return; }
            listed.Restart();
            await Rig.Pods(c);
        };
        if (watchHangs) rig.Watch = async c => { await c.Response.StartAsync(); rig.List = Unavailable; await Task.Delay(Timeout.Infinite, c.RequestAborted); };
        await rig.UntilAsync(async () => !await rig.TrustedAsync(Proxy));
        Assert.InRange(listed.Elapsed, TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(5.5));
        Assert.Equal([LogLevel.Warning], rig.Notices);
    }
}
