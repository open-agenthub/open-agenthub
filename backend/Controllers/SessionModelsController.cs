using System.Security.Claims;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

/// <summary>
/// The models of a session's account (#461, docs/design/model-discovery.md). Owners and
/// collaborators may refresh: that starts a probe process in the pod under the owner's login.
/// Viewers read the stored list only — the same list the CLI's own /model menu shows in the
/// terminal they can already watch — without any account identity in it.
/// </summary>
[ApiController]
[Authorize]
[Route("api/sessions/{id}/models")]
public sealed class SessionModelsController(ISessionAccessService access, ISessionStore sessions, ISessionModelCatalogs catalogs,
    IModelCatalogStore store, ISessionModelSwitch? switcher = null, TimeProvider? time = null) : ControllerBase
{
    private readonly TimeProvider _time = time ?? TimeProvider.System;

    [HttpGet]
    public async Task<IActionResult> Read(string id, [FromQuery] bool refresh, CancellationToken ct)
    {
        Response.Headers.CacheControl = "no-store";
        var principal = User.FindFirstValue("preferred_username") ?? User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (principal is null) return Unauthorized();
        var resolved = await access.ResolveUserAsync(principal, id, ct);
        if (resolved is null || resolved.Level == SessionAccessLevel.None) return NotFound();
        // The access check carries only the columns sharing needs; agent, auth mode, model and
        // the mounted account come from the full row. Without it every shared session would be
        // read as the default agent on no account.
        var session = await sessions.GetByIdAsync(resolved.Session.Id, ct);
        if (session is null) return NotFound();
        var canProbe = resolved.Level >= SessionAccessLevel.Collaborator;
        if (refresh && !canProbe) return StatusCode(403, new { error = "refresh_not_allowed" });

        var key = ModelCatalogKey.ForSession(session);
        var stored = await store.GetAsync(key, ct);
        if (canProbe && (refresh || stored is null) && session.Mode != SessionMode.Scheduled)
        {
            await catalogs.ProbeAsync(session, refresh, ct);
            stored = await store.GetAsync(key, ct);
        }
        return Ok(ModelCatalogSanitizer.View(stored, _time.GetUtcNow(), session.ModelName) with
        {
            SwitchMode = ModelSwitchPolicy.ModeFor(session),
            CanSwitch = canProbe,
            CanSwitchEffort = canProbe && ModelSwitchPolicy.SupportsEffort(session, "high")
        });
    }

    /// <summary>
    /// Switches the session's model (#478, docs/design/live-model-switch.md): in the running
    /// conversation where the CLI can, confirmed by the CLI before this answers; otherwise stored
    /// for the next start. Owners and collaborators only — collaborators already type into the
    /// terminal, where the CLI's own /model does the same. Viewers read the current model.
    /// </summary>
    [HttpPost("~/api/sessions/{id}/model/effort")]
    public Task<IActionResult> SwitchEffort(string id, [FromBody] ModelSwitchRequest request, CancellationToken ct) =>
        string.IsNullOrWhiteSpace(request?.Effort)
            ? Task.FromResult<IActionResult>(BadRequest(new { error = "invalid_effort" }))
            : Switch(id, request, ct);

    [HttpPost("~/api/sessions/{id}/model")]
    public async Task<IActionResult> Switch(string id, [FromBody] ModelSwitchRequest request, CancellationToken ct)
    {
        Response.Headers.CacheControl = "no-store";
        var principal = User.FindFirstValue("preferred_username") ?? User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (principal is null) return Unauthorized();
        var resolved = await access.ResolveUserAsync(principal, id, ct);
        if (resolved is null || resolved.Level == SessionAccessLevel.None) return NotFound();
        if (resolved.Level < SessionAccessLevel.Collaborator) return StatusCode(403, new { error = "model_switch_not_allowed" });
        var session = await sessions.GetByIdAsync(resolved.Session.Id, ct);
        if (session is null) return NotFound();
        if (switcher is null) return StatusCode(503, new { error = "model_switch_unavailable" });
        try
        {
            return Ok(await switcher.SwitchAsync(session, request?.Model, ct, request?.Effort));
        }
        catch (ModelSwitchRefusedException refused)
        {
            return StatusCode(refused.Status, refused.Detail is null
                ? new { error = refused.Code } : (object)new { error = refused.Code, detail = refused.Detail });
        }
    }
}
