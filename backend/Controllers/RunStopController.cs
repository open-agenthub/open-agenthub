using System.Net;
using System.Security.Claims;
using System.Text.Json;
using AgentHub.Api.Browser;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController, Authorize, Route("api/sessions/{id}/stop-run")]
public sealed class RunStopController(ISessionAccessService access, IAgentPodIdentityResolver resolver,
    IAgentPodRequests pods, RunStops stops, IConfiguration configuration) : ControllerBase
{
    public sealed record Target(string Launch, string Pod);
    private sealed record Answer(bool CanStop, string? StopId);

    [HttpGet, ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> Check(string id, CancellationToken ct) => SendAsync(id, null, ct);

    [HttpPost]
    public Task<IActionResult> Stop(string id, [FromBody] Target target, CancellationToken ct) => SendAsync(id, target, ct);

    private async Task<IActionResult> SendAsync(string id, Target? expected, CancellationToken ct)
    {
        var person = User.FindFirstValue("preferred_username") ?? User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (person is null) return Unauthorized();
        var grant = await access.ResolveUserAsync(person, id, ct);
        if (grant is not { Level: SessionAccessLevel.Owner or SessionAccessLevel.Collaborator }) return NotFound();
        var session = grant.Session;
        if (session.Mode == SessionMode.Interactive || session.Status != SessionStatus.Running) return Conflict("run_changed");
        try
        {
            var current = await resolver.StopTargetAsync(session, ct);
            if (current is null) return Conflict("run_changed");
            var target = new Target(current.Launch, current.Pod);
            if (expected is not null && expected != target) return Conflict("run_changed");
            var uri = new UriBuilder("http", current.Address.ToString(),
                configuration.GetValue("AgentHub:AgentPort", 7681), "agenthub/stop-run").Uri;
            using var request = new HttpRequestMessage(expected is null ? HttpMethod.Get : HttpMethod.Post, uri);
            request.Headers.Add("X-Agent-Token", session.CallbackToken);
            RunStop? stop = null;
            if (expected is not null)
            {
                stop = await stops.ReserveAsync(session, person, target.Launch, target.Pod, ct);
                if (stop is null) return Conflict("run_changed");
                request.Headers.Add("X-Agent-Launch", target.Launch);
                request.Headers.Add("X-Agent-Pod", target.Pod);
                request.Headers.Add("X-Stop-Id", stop.Id);
            }
            using var response = await pods.SendAsync(id, request, HttpCompletionOption.ResponseContentRead, TimeSpan.FromSeconds(5), ct);
            if (response.StatusCode is HttpStatusCode.NotFound or HttpStatusCode.MethodNotAllowed)
                return Ok(new { updateRuntime = true, target.Launch, target.Pod });
            if (response.StatusCode == HttpStatusCode.Conflict) return Conflict("run_changed");
            response.EnsureSuccessStatusCode();
            var answer = await response.Content.ReadFromJsonAsync<Answer>(ct);
            if (stop is null) return answer?.CanStop == true ? Ok(target) : Conflict("run_changed");
            return answer?.StopId == stop.Id ? NoContent() : StatusCode(502);
        }
        catch (Exception error) when (!ct.IsCancellationRequested &&
            error is HttpRequestException or k8s.Autorest.HttpOperationException or OperationCanceledException or JsonException)
        {
            return StatusCode(503, "stop_unavailable");
        }
    }
}
