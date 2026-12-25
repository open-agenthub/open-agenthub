using AgentHub.Api.Agents;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

/// <summary>
/// Public (authenticated) agent metadata for UI filtering — not the admin allowlist editor.
/// </summary>
[ApiController]
[Authorize]
[Route("api/agents")]
public sealed class AgentsController : ControllerBase
{
    private readonly IAllowedAgentsProvider _allowed;

    private readonly Services.PodmanRuntime? _local;

    public AgentsController(IAllowedAgentsProvider allowed, Services.PodmanRuntime? local = null)
    {
        _allowed = allowed;
        _local = local;
    }

    public sealed record AllowedAgentsResponse(IReadOnlyList<string> Agents);

    /// <summary>Current allowed agent kinds for session selectors.</summary>
    [HttpGet("allowed")]
    public async Task<IActionResult> GetAllowed(CancellationToken ct)
    {
        var agents = await _allowed.GetAllowedAsync(ct);
        var available = agents.Where(a => _local is null || _local.HasConfiguredImage(a));
        return Ok(new AllowedAgentsResponse(available.Select(a => a.ToString()).ToArray()));
    }
}
