using System.Security.Claims;
using AgentHub.Api.Browser;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/browser-uploads")]
public sealed class BrowserUploadsController(BrowserUploadStore uploads) : ControllerBase
{
    private string? Owner => User.FindFirstValue("preferred_username") ?? User.FindFirstValue(ClaimTypes.NameIdentifier);

    [HttpGet]
    public async Task<IActionResult> List([FromQuery] string sessionId, CancellationToken ct, bool includeSites = false)
    {
        Response.Headers.CacheControl = "no-store";
        if (Owner is not { } owner) return Unauthorized();
        var rows = await uploads.ListAsync(owner, sessionId, ct);
        return includeSites ? Ok(new { uploads = rows, sites = await uploads.SitesAsync(owner, sessionId, ct) }) : Ok(rows);
    }

    [HttpPost("{id}/site")]
    public async Task<IActionResult> AllowSite(string id, CancellationToken ct)
    {
        if (Owner is not { } owner) return Unauthorized();
        return await uploads.AllowSiteAsync(owner, id, ct) ? NoContent() : Conflict();
    }

    [HttpDelete("sites/{id}")]
    public async Task<IActionResult> Revoke(string id, CancellationToken ct)
    {
        if (Owner is not { } owner) return Unauthorized();
        return await uploads.RevokeAsync(owner, id, ct) ? NoContent() : NotFound();
    }

    public sealed record Decision(bool Allow);

    [HttpPost("{id}")]
    public async Task<IActionResult> Decide(string id, [FromBody] Decision decision, CancellationToken ct)
    {
        if (Owner is not { } owner) return Unauthorized();
        return await uploads.DecideAsync(owner, id, decision.Allow, ct) ? NoContent() : Conflict();
    }
}
