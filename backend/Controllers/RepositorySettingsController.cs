using System.Security.Claims;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

/// <summary>What the signed-in person last chose per repository. The page reads it for the box in New task and writes
/// it after a session was created or edited; a session started over the API does not change it.</summary>
[ApiController, Authorize, Route("api/repository-settings")]
public sealed class RepositorySettingsController(RepositorySettingsChoices choices) : ControllerBase
{
    private const int MaxRepositories = 50;

    private string? Account => User.FindFirstValue("preferred_username") ?? User.FindFirstValue(ClaimTypes.NameIdentifier);

    [HttpGet, ResponseCache(NoStore = true)]
    public async Task<IActionResult> List(CancellationToken ct) =>
        Account is { } owner ? Ok(await choices.ListAsync(owner, ct)) : Forbid();

    public sealed record Choice(List<string> Repositories, bool Used);

    [HttpPut]
    public async Task<IActionResult> Remember(Choice choice, CancellationToken ct)
    {
        if (Account is not { } owner) return Forbid();
        if (choice.Repositories.Count > MaxRepositories) return BadRequest($"At most {MaxRepositories} repositories.");
        await choices.RememberAsync(owner, choice.Repositories, choice.Used, ct);
        return NoContent();
    }
}
