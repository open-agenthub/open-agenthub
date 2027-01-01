using System.Security.Claims;
using AgentHub.Api.Admin;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController, Authorize, Route("api/session-defaults")]
public sealed class SessionDefaultsController(SessionDefaultsStore defaults, AdminAccess access) : ControllerBase
{
    [HttpGet, ResponseCache(NoStore = true)]
    public Task<SessionDefaults> Read(CancellationToken ct) => defaults.ReadAsync(ct);

    private string? Account => User.FindFirstValue("preferred_username") ?? User.FindFirstValue(ClaimTypes.NameIdentifier);

    [HttpGet("trailer"), ResponseCache(NoStore = true)]
    public async Task<IActionResult> Trailer(CancellationToken ct) =>
        Account is string user ? Ok(await defaults.TrailerAsync(user, ct)) : Forbid();

    public sealed record TrailerUpdate(bool Enabled, bool Instance);

    [HttpPut("trailer")]
    public async Task<IActionResult> SaveTrailer(TrailerUpdate request, CancellationToken ct)
    {
        if (Account is not string user || (request.Instance && !await access.IsAdminAsync(user, ct)))
            return Forbid();
        if (!request.Instance && (await defaults.TrailerAsync(user, ct)).Enterprise) return Forbid();
        await defaults.SetTrailerAsync(request.Instance ? null : user, request.Enabled, ct);
        return Ok(await defaults.TrailerAsync(user, ct));
    }

    public sealed record Update { public required bool? AutoApprove { get; init; } }

    [HttpPut]
    public async Task<IActionResult> Save(Update request, CancellationToken ct)
    {
        var user = User.FindFirstValue("preferred_username") ?? User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (user is null || !await access.IsAdminAsync(user, ct)) return Forbid();
        await defaults.SetAsync(request.AutoApprove, ct);
        return Ok(await defaults.ReadAsync(ct));
    }

    public sealed record RepositorySettingsUpdate { public required RepositorySettingsDefault Value { get; init; } }

    [HttpPut("repository-settings")]
    public async Task<IActionResult> SaveRepositorySettings(RepositorySettingsUpdate request, CancellationToken ct)
    {
        if (Account is not string user || !await access.IsAdminAsync(user, ct)) return Forbid();
        // The converter also takes a number, whatever it is.
        if (!Enum.IsDefined(request.Value)) return BadRequest("Unknown value.");
        await defaults.SetRepositorySettingsAsync(request.Value, ct);
        return Ok(await defaults.ReadAsync(ct));
    }
}
