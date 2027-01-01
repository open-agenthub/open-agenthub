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
    public async Task<IActionResult> List([FromQuery] string sessionId, CancellationToken ct)
    {
        Response.Headers.CacheControl = "no-store";
        return Owner is { } owner ? Ok(await uploads.ListAsync(owner, sessionId, ct)) : Unauthorized();
    }

    public sealed record Decision(bool Allow);

    [HttpPost("{id}")]
    public async Task<IActionResult> Decide(string id, [FromBody] Decision decision, CancellationToken ct)
    {
        if (Owner is not { } owner) return Unauthorized();
        return await uploads.DecideAsync(owner, id, decision.Allow, ct) ? NoContent() : Conflict();
    }
}
