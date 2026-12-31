using AgentHub.Api.Services;
using AgentHub.Api.Browser;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController]
[AllowAnonymous]
[Route("internal/browser-leases/{leaseId}/state")]
public sealed class BrowserLeaseController(IBrowserService browsers) : ControllerBase
{
    [HttpGet("values")]
    public async Task<IActionResult> Values(string leaseId, [FromServices] ISessionService sessions, CancellationToken ct)
    {
        Response.Headers.CacheControl = "no-store";
        if (!Request.Headers.TryGetValue("X-Browser-Token", out var token) || token.Count != 1 ||
            token[0] is not { Length: > 0 and <= 512 } value ||
            await browsers.LeaseSessionAsync(leaseId, value, ct, prepare: true) is not { } session) return Unauthorized();
        var (restricted, used) = await sessions.PrepareBrowserAsync(session, ct);
        var entries = used.Select(secret => new { secret.Name, secret.Sites, text = System.Text.Encoding.UTF8.GetString(secret.Value) });
        return Ok(new { restricted, entries });
    }

    [HttpGet]
    public async Task<IActionResult> State(string leaseId, CancellationToken ct)
    {
        if (!Request.Headers.TryGetValue("X-Browser-Token", out var token) ||
            token.Count != 1 || token[0] is null || token[0]!.Length > 512)
            return Unauthorized();
        var urls = await browsers.MintStateUrlsAsync(leaseId, token[0]!, ct);
        return urls is null ? Unauthorized() : Ok(urls);
    }
}