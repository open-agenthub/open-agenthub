using System.Net;
using AgentHub.Api.Browser;
using AgentHub.Api.Controllers;
using AgentHub.Api.Persistence;
using AgentHub.Api.Models;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

public sealed class BrowserControllerTests
{
    [Fact]
    public async Task Start_ReturnsUnauthorized_WhenOnlySessionIdIsKnown()
    {
        var controller = Controller(null, new RecordingBrowserService(Connection()));

        var result = await controller.Start("session-1", CancellationToken.None);

        Assert.IsType<UnauthorizedResult>(result);
    }

    [Fact]
    public async Task Start_UsesAuthorizedSessionAndReturnsOneConnection()
    {
        var browser = new RecordingBrowserService(Connection());
        var controller = Controller(Session(), browser);

        var result = Assert.IsType<OkObjectResult>(
            await controller.Start("session-1", CancellationToken.None));

        Assert.Same(browser.Connection, result.Value);
        Assert.Equal(1, browser.EnsureCalls);
        Assert.Equal(IPAddress.Parse("10.0.0.8"), browser.AgentPodIp);
    }

    [Fact]
    public async Task Stop_DoesNotTouchBrowser_WhenRequestIsUnauthorized()
    {
        var browser = new RecordingBrowserService(Connection());
        var controller = Controller(null, browser);

        Assert.IsType<UnauthorizedResult>(
            await controller.Stop("session-1", CancellationToken.None));
        Assert.Equal(0, browser.StopCalls);
    }

    public static TheoryData<Exception, int, string> Refusals => new()
    {
        { new BrowserStartException(BrowserStartException.LimitReached, "Too many browsers are running. Try again later."), 409, "browser_limit_reached" },
        { new BrowserStartException("image_pull", "x"), 409, "image_pull" },
        { new TimeoutException("x"), 409, "startup_timeout" },
        { new HttpRequestException("x"), 503, "browser_status_unknown" }
    };

    [Theory]
    [MemberData(nameof(Refusals))]
    public async Task Start_TellsTheAgentWhyThereIsNoBrowser(Exception error, int status, string code)
    {
        var result = Assert.IsType<ObjectResult>(await Controller(Session(), new RecordingBrowserService(Connection()) { Error = error })
            .Start("session-1", CancellationToken.None));

        Assert.Equal(status, result.StatusCode);
        Assert.Equal(code, result.Value!.GetType().GetProperty("code")!.GetValue(result.Value));
    }

    // A scheduled session has one browser record for all its runs.
    [Theory]
    [InlineData("job-1", "pod-1", true)]
    [InlineData("job-2", "pod-2", false)]
    [InlineData("job-1", "pod-2", false)]
    public async Task ARun_SeesAndStopsOnlyItsOwnBrowser(string job, string pod, bool own)
    {
        var browser = new RecordingBrowserService(Connection())
        { Lease = BrowserLease.Pending("session-1", "lease-1", [1]) with { RunUid = "job-1", AgentPodUid = "pod-1" } };
        var controller = Controller(Session(), browser, new(job, pod));

        var seen = (BrowserSummary)Assert.IsType<OkObjectResult>(await controller.Status("session-1", default)).Value!;
        Assert.Equal(own ? BrowserPhase.Running : BrowserPhase.Stopped, seen.Phase);
        if (!own) Assert.IsType<ConflictResult>(await controller.Dialog("session-1", new(null, null, null), null!, default));
        await controller.Stop("session-1", default);

        Assert.Equal(own ? ["lease-1"] : [], browser.Stopped);
        Assert.Equal(0, browser.StopCalls);
    }

    [Fact]
    public async Task LeaseState_RejectsOversizedTokenBeforeLookup()
    {
        var browser = new RecordingBrowserService(Connection());
        var controller = new BrowserLeaseController(browser)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        controller.Request.Headers["X-Browser-Token"] = new string('x', 513);

        Assert.IsType<UnauthorizedResult>(
            await controller.State("lease-1", CancellationToken.None));
        Assert.Equal(0, browser.MintCalls);
    }

    [Fact]
    public async Task LeaseState_ReturnsOnlyUrlsForMatchingToken()
    {
        var browser = new RecordingBrowserService(Connection())
        {
            StateUrls = new BrowserStateUrls("get", "put")
        };
        var controller = new BrowserLeaseController(browser)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        controller.Request.Headers["X-Browser-Token"] = "browser-token";

        var result = Assert.IsType<OkObjectResult>(
            await controller.State("lease-1", CancellationToken.None));
        Assert.Same(browser.StateUrls, result.Value);
        Assert.Equal(1, browser.MintCalls);
    }

    [Fact]
    public async Task TerminalAgentStatus_StopsBrowser()
    {
        var session = Session();
        var browser = new RecordingBrowserService(Connection());
        var controller = new InternalController(
            new CallbackStore(session), [], null!, null!, [], [], null!, null!, browser)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        controller.Request.Headers["X-Agent-Token"] = session.CallbackToken;

        Assert.IsType<NoContentResult>(await controller.Status(
            session.Id, new InternalController.StatusBody("Succeeded"), CancellationToken.None));
        Assert.Equal(1, browser.StopCalls);
    }

    private static BrowserController Controller(SessionRecord? authorized, RecordingBrowserService browser, ScheduledRun? run = null)
    {
        var controller = new BrowserController(new FixedAuthorizer(authorized, run), browser)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        controller.HttpContext.Connection.RemoteIpAddress = IPAddress.Parse("10.0.0.8");
        controller.Request.Headers["X-Agent-Token"] = "agent-token";
        return controller;
    }

    private static SessionRecord Session() => new()
    {
        Id = "session-1", Owner = "owner", CallbackToken = "agent-token",
        AgentSessionId = "thread", Mode = SessionMode.Interactive
    };

    private static BrowserConnection Connection() => new(
        new BrowserSummary(BrowserPhase.Running), "http://10.0.0.9:9222", new("10.0.0.9", [1]), "lease-1");

    private sealed class CallbackStore(SessionRecord session) : ISessionStore
    {
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task UpsertAsync(SessionRecord r, CancellationToken ct = default) => Task.CompletedTask;
        public Task<SessionRecord?> GetAsync(string owner, string id, CancellationToken ct = default) =>
            Task.FromResult<SessionRecord?>(session.Owner == owner && session.Id == id ? session : null);
        public Task<SessionRecord?> GetByIdAsync(string id, CancellationToken ct = default) =>
            Task.FromResult<SessionRecord?>(session.Id == id ? session : null);
        public Task<SessionRecord?> GetByCallbackTokenAsync(string token, CancellationToken ct = default) =>
            Task.FromResult<SessionRecord?>(session.CallbackToken == token ? session : null);
        public Task<IReadOnlyList<SessionRecord>> ListAsync(string owner, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<SessionRecord>>([session]);
        public Task UpdateStatusAsync(string id, string status, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetQuestionPendingAsync(string id, bool pending, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetScrollbackAsync(string id, string text, CancellationToken ct = default) => Task.CompletedTask;
        public Task<string?> GetScrollbackAsync(string id, CancellationToken ct = default) => Task.FromResult<string?>(null);
        public Task DeleteAsync(string id, CancellationToken ct = default) => Task.CompletedTask;
    }

    private sealed class FixedAuthorizer(SessionRecord? session, ScheduledRun? run = null) : IBrowserRequestAuthorizer
    {
        public Task<BrowserCaller?> AuthorizeAsync(string sessionId, string? token,
            IPAddress sourceIp, ScheduledRun? claimed = null, CancellationToken ct = default) =>
            Task.FromResult(session?.Id == sessionId ? new BrowserCaller(session, run) : null);
    }

    private sealed class RecordingBrowserService(BrowserConnection connection) : IBrowserService
    {
        public BrowserConnection Connection { get; } = connection;
        public int EnsureCalls { get; private set; }
        public int StopCalls { get; private set; }
        public IPAddress? AgentPodIp { get; private set; }
        public int MintCalls { get; private set; }
        public BrowserStateUrls? StateUrls { get; init; }
        public Task<BrowserConnection> EnsureAsync(BrowserCaller caller, IPAddress agentPodIp, CancellationToken ct = default)
        { EnsureCalls++; AgentPodIp = agentPodIp; return Error is null ? Task.FromResult(Connection) : Task.FromException<BrowserConnection>(Error); }
        public Task<BrowserSummary> GetSummaryAsync(string sessionId, CancellationToken ct = default) =>
            Task.FromResult(Connection.Browser);
        public Task<IReadOnlyDictionary<string, BrowserSummary>> GetSummariesAsync(
            IReadOnlyCollection<string> sessionIds, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyDictionary<string, BrowserSummary>>(new Dictionary<string, BrowserSummary>());
        public Task<BrowserConnection?> GetConnectionAsync(string sessionId, CancellationToken ct = default) =>
            Task.FromResult<BrowserConnection?>(Connection);
        public Task ResizeAsync(string sessionId, BrowserViewport viewport, CancellationToken ct = default) => Task.CompletedTask;
        public Task StopAsync(string sessionId, CancellationToken ct = default)
        { StopCalls++; return Task.CompletedTask; }
        public BrowserLease? Lease { get; init; }
        public Exception? Error { get; init; }
        public List<string> Stopped { get; } = [];
        public Task<BrowserSummary> GetSummaryAsync(BrowserLease? lease, CancellationToken ct = default) =>
            Task.FromResult(lease is null ? BrowserSummary.Stopped : new BrowserSummary(BrowserPhase.Running));
        public Task<BrowserLease?> RunLeaseAsync(string sessionId, ScheduledRun run, CancellationToken ct = default) =>
            Task.FromResult(Lease is { } lease && run.Owns(lease) ? lease : null);
        public Task StopLeaseAsync(string sessionId, string leaseId, CancellationToken ct = default)
        { Stopped.Add(leaseId); return Task.CompletedTask; }
        public Task<BrowserStateUrls?> MintStateUrlsAsync(string leaseId, string token,
            CancellationToken ct = default)
        { MintCalls++; return Task.FromResult(StateUrls); }
        public Task DeleteStateAsync(SessionRecord session, CancellationToken ct = default) => Task.CompletedTask;
    }
}