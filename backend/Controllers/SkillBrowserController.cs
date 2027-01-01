using System.Security.Claims;
using AgentHub.Api.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

/// <summary>Looking around in the skill libraries; see <see cref="SkillBrowser"/>. Saving, sharing and deleting
/// stay with <see cref="SkillsController"/>.</summary>
[ApiController]
[Authorize]
[Route("api/skills")]
public sealed class SkillBrowserController(SkillBrowser browser) : ControllerBase
{
    private string Reader =>
        User.FindFirstValue("preferred_username")
        ?? User.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? throw new UnauthorizedAccessException();

    [HttpGet("libraries")]
    public Task<SkillLibraries> Libraries(CancellationToken ct) => browser.LibrariesAsync(Reader, ct);

    [HttpGet("browse")]
    public async Task<IActionResult> Browse(
        [FromQuery] string? library, [FromQuery] string? q, [FromQuery] string? session, [FromQuery] bool saved = false,
        [FromQuery] string sort = "recent", [FromQuery] int offset = 0, [FromQuery] int limit = SkillBrowser.DefaultLimit,
        CancellationToken ct = default)
    {
        try
        {
            var page = await browser.BrowseAsync(Reader, new(library, q, session, saved, sort, offset, limit), ct);
            return page is null ? NotFound() : Ok(page);
        }
        catch (ArgumentException exception)
        {
            return BadRequest(new { error = exception.Message });
        }
    }
}
