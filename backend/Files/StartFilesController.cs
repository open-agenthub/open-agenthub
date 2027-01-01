using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using System.Security.Claims;

namespace AgentHub.Api.Files;

public sealed record FileStartDecision(Guid Revision, string? FailedId = null, bool StillWaiting = false);

[ApiController, Authorize, Route("api/sessions/{id}/start-files")]
public sealed class StartFilesController(ISessionAccessService access, ISessionStore sessions,
    StartFileStore starts, ISessionFileService files, SessionFileOptions limits) : ControllerBase
{
    private async Task<SessionFileActor?> Owner(string id, CancellationToken ct)
    {
        var principal = User.FindFirstValue("preferred_username") ?? User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (principal is null) return null;
        var resolved = await access.ResolveUserAsync(principal, id, ct);
        if (resolved is null) return null;
        var actor = SessionFileApi.Actor(resolved, principal);
        return actor.CanManage && actor.CanWrite ? actor : null;
    }

    [HttpGet]
    public async Task<IActionResult> Status(string id, CancellationToken ct)
    {
        var actor = await Owner(id, ct);
        if (actor is null) return NotFound();
        var session = await sessions.GetAsync(actor.Owner, id, ct);
        return session?.StartFiles is { } state ? Ok(state) : NotFound();
    }

    [HttpPost("retry")]
    public async Task<IActionResult> Retry(string id, FileStartDecision decision, CancellationToken ct)
    {
        var actor = await Owner(id, ct);
        if (actor is null) return NotFound();
        var state = await starts.ChangeAsync(actor.Owner, id, (s, now) => s.Retry(decision.Revision, now), ct);
        return state is null ? Conflict() : Ok(state);
    }

    [HttpPost("without-missing")]
    public async Task<IActionResult> WithoutMissing(string id, FileStartDecision decision, CancellationToken ct)
    {
        var actor = await Owner(id, ct);
        if (actor is null) return NotFound();
        var state = await starts.ChangeAsync(actor.Owner, id, (s, now) => s.Confirm(decision.Revision, now), ct);
        return state is null ? Conflict() : Ok(state);
    }

    [HttpPut("{index:int}"), DisableRequestSizeLimit]
    public async Task<IActionResult> Upload(string id, int index, CancellationToken ct)
    {
        if (SessionFileApi.LimitUploadBody(this, limits) is { } tooLarge) return tooLarge;
        var actor = await Owner(id, ct);
        if (actor is null) return NotFound();
        var upload = Guid.NewGuid();
        var state = await starts.ChangeAsync(actor.Owner, id, (s, now) => s.Begin(index, upload, now), ct);
        if (state is null) return Conflict();
        var spec = state.Files[index].Spec;
        string? reserved = null;
        var completed = false;
        try
        {
            if (Request.ContentLength != spec.Size) return BadRequest("Choose the original file.");
            var slot = await files.ReserveAsync(actor, new(spec.Name, spec.MimeType, spec.Size, null, "start"), ct);
            reserved = slot.File.Id;
            var renewal = System.Diagnostics.Stopwatch.StartNew();
            async Task Progress(CancellationToken token)
            {
                if (renewal.Elapsed < TimeSpan.FromSeconds(15)) return;
                if (await starts.ChangeAsync(actor.Owner, id, (s, now) => s.Renew(index, upload, now), token) is null)
                    throw new SessionFileException("file_state_conflict");
                renewal.Restart();
            }
            await using var stream = new SessionFileService.SizeLimitedReadStream(Request.Body, spec.Size, Progress);
            await files.PutPodContentAsync(actor, reserved, stream, spec.Size, ct);
            var ready = await files.CompleteAsync(actor, reserved, ct);
            completed = true;
            // A disconnected page must find the completed slot again without a second upload.
            var result = await starts.ChangeAsync(actor.Owner, id, (s, now) => s.Finish(index, upload, ready.Id, now), CancellationToken.None);
            if (result is not null) return Ok(result);
            // Only a definitive refusal proves another upload owns the slot.
            // If the commit reply was lost, its file might be the winning one.
            await files.DeleteAsync(actor, ready.Id, CancellationToken.None);
            return Conflict();
        }
        catch (SessionFileException error) { return SessionFileApi.Error(this, error); }
        finally
        {
            if (!completed)
            {
                try { await starts.ChangeAsync(actor.Owner, id, (s, now) => s.Finish(index, upload, null, now), CancellationToken.None); }
                finally
                {
                    if (reserved is not null) await files.CancelUploadAsync(actor, reserved, CancellationToken.None);
                }
            }
        }
    }
}

[ApiController, AllowAnonymous, Route("internal/sessions/{id}/start-files")]
public sealed class StartFileCallbacks(IAgentCallbackAuthorizer authorizer, StartFileStore starts) : ControllerBase
{
    [HttpGet]
    public async Task<IActionResult> Read(string id, CancellationToken ct)
    {
        var session = await authorizer.AuthorizeAsync(Request, id, ct);
        var launch = Request.Headers["X-Agent-Launch"].ToString();
        if (session is null || launch.Length == 0) return Unauthorized();
        if (session.StartFiles is not { Confirmed: true, Expired: false } state
            || state.Released is not null && state.Released != launch) return NoContent();
        if (state.Due(DateTime.UtcNow)) return Ok(new { state.Revision, timedOut = true });
        return Ok(new { state.Revision, files = state.Files.Select(file => new { file.Id, file.Spec.Name, file.Spec.Size }) });
    }

    [HttpPost]
    public async Task<IActionResult> Received(string id, FileStartDecision decision, CancellationToken ct)
    {
        var session = await authorizer.AuthorizeAsync(Request, id, ct);
        var launch = Request.Headers["X-Agent-Launch"].ToString();
        if (session is null || launch.Length == 0) return Unauthorized();
        var state = await starts.ChangeAsync(session.Owner, id,
            (s, now) => decision.StillWaiting ? s.GiveUp(decision.Revision, launch, now)
                : s.Acknowledge(decision.Revision, launch, decision.FailedId, now), ct, session.CallbackToken, launch);
        return state is null ? Conflict() : NoContent();
    }
}
