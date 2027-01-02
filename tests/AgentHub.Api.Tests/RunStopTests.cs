using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using AgentHub.Api.Browser;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

public class RunStopTests
{
    private sealed class Scene(SessionRecord session) : ISessionAccessService, IAgentPodIdentityResolver, IAgentPodRequests
    {
        public SessionAccessLevel Level = SessionAccessLevel.Owner;
        public bool Old;
        public bool TimeOut;
        public readonly List<string> Requests = [];
        public int Sent;
        public Task<SessionAccessResult?> ResolveUserAsync(string principal, string id, CancellationToken ct = default)
            => Task.FromResult<SessionAccessResult?>(new(session, Level, null));
        public Task<SessionAccessResult?> ResolveTokenAsync(string token, CancellationToken ct = default)
            => throw new NotSupportedException();
        public Task<SessionAccessResult?> ResolveTokenReadOnlyAsync(string token, CancellationToken ct = default)
            => throw new NotSupportedException();
        public Task<bool> IsLiveSessionPodAsync(string sessionId, IPAddress sourceIp, CancellationToken ct)
            => throw new NotSupportedException();
        public Task<RunTarget?> StopTargetAsync(SessionRecord record, CancellationToken ct)
            => Task.FromResult<RunTarget?>(new(IPAddress.Loopback, "launch", "pod"));
        public Task ConfirmAsync(string sessionId, string? podIp, CancellationToken ct) => throw new NotSupportedException();
        public Task<HttpResponseMessage> SendAsync(string sessionId, HttpRequestMessage request,
            HttpCompletionOption completion, TimeSpan timeout, CancellationToken ct)
        {
            Assert.Equal(session.CallbackToken, request.Headers.GetValues("X-Agent-Token").Single());
            if (Old) return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
            if (request.Method == HttpMethod.Get)
                return Task.FromResult(new HttpResponseMessage { Content = JsonContent.Create(new { canStop = true }) });
            Sent++;
            Assert.Equal("launch", request.Headers.GetValues("X-Agent-Launch").Single());
            Assert.Equal("pod", request.Headers.GetValues("X-Agent-Pod").Single());
            var stopId = request.Headers.GetValues("X-Stop-Id").Single();
            Requests.Add(stopId);
            if (TimeOut) throw new TaskCanceledException();
            return Task.FromResult(new HttpResponseMessage { Content = JsonContent.Create(new { stopId }) });
        }
    }

    [PostgreSqlFact]
    public async Task RechecksAccessAndTargetAfterOpeningTheDialog()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await db.AddSessionAsync("alice", "s1");
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        session.Mode = SessionMode.Autonomous;
        session.Status = SessionStatus.Running;
        await db.Sessions.UpsertAsync(session);
        await db.Sessions.BeginModelLaunchAsync("s1", session.CallbackToken, "launch");
        var scene = new Scene(session) { Old = true };
        var controller = new RunStopController(scene, scene, scene, new RunStops(db.Configuration), db.Configuration)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext
            {
                User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "alice")], "test"))
            } }
        };
        var hint = Assert.IsType<OkObjectResult>(await controller.Check("s1", default));
        Assert.Contains("updateRuntime", hint.Value!.ToString());
        scene.Old = false;
        var target = Assert.IsType<RunStopController.Target>(
            Assert.IsType<OkObjectResult>(await controller.Check("s1", default)).Value);
        scene.Level = SessionAccessLevel.Viewer;
        Assert.IsType<NotFoundResult>(await controller.Stop("s1", target, default));
        scene.Level = SessionAccessLevel.Collaborator;
        Assert.IsType<ConflictObjectResult>(await controller.Stop("s1", target with { Pod = "earlier" }, default));
        Assert.Equal(0, scene.Sent);
        controller.HttpContext.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "bob")], "test"));
        scene.TimeOut = true;
        Assert.Equal(503, Assert.IsType<ObjectResult>(await controller.Stop("s1", target, default)).StatusCode);
        scene.TimeOut = false;
        scene.Level = SessionAccessLevel.Owner;
        controller.HttpContext.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "alice")], "test"));
        Assert.IsType<NoContentResult>(await controller.Stop("s1", target, default));
        Assert.Equal(2, scene.Sent);
        Assert.Equal(scene.Requests[0], scene.Requests[1]);
        var pending = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.True(await new RunStops(db.Configuration).FinishAsync(pending, "launch", pending.RunStop, default));
        Assert.Equal("bob", (await db.Sessions.GetByIdAsync("s1"))!.RunStop!.StoppedBy);
    }
}
