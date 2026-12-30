using System.Security.Claims;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/me/onboarding")]
public sealed class OnboardingController(OnboardingStore store) : ControllerBase
{
    private string Owner => User.FindFirstValue("preferred_username")
        ?? User.FindFirstValue(ClaimTypes.NameIdentifier) ?? throw new UnauthorizedAccessException();

    /// <summary>204 for a user who was never shown the guide: the frontend tells "new" from
    /// "dismissed" by that, and an empty default object would erase the difference.</summary>
    [HttpGet]
    public async Task<IActionResult> Get(CancellationToken ct) =>
        await store.GetAsync(Owner, ct) is { } state ? Ok(state) : NoContent();

    [HttpPut]
    public async Task<IActionResult> Put(OnboardingState state, CancellationToken ct)
    {
        if (state.Validate() is { } problem) return BadRequest(problem);
        await store.SetAsync(Owner, state, ct);
        return NoContent();
    }
}
