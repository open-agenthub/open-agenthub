using System.Security.Claims;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

/// <summary>
/// People's side of a secret request (docs/session-secrets.md): what the agents asked for, and the
/// answer — a secret granted to that one session, or a refusal. Since #330 the answer sends the
/// value here, so that storing it and granting it succeed or fail together; it goes to the store
/// and never into a response or a log. People a session is shared with see its requests, and
/// collaborators can answer them with a new value (#827).
/// </summary>
[ApiController]
[Authorize]
[Route("api/secret-requests")]
public sealed class SecretRequestsController(ISecretRequestStore requests, ISessionService sessions, ISessionStore records,
    ILogger<SecretRequestsController>? log = null, ISessionAccessService? access = null)
    : ControllerBase
{
    private string Principal =>
        User.FindFirstValue("preferred_username")
        ?? User.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? throw new UnauthorizedAccessException();

    /// <summary><c>CanAnswer</c>: the caller may enter a value or refuse; a viewer only reads.</summary>
    public sealed record SecretRequestInfo(string Id, string SessionId, string? SessionTitle, string Name, string Delivery,
        string? Purpose, string Status, DateTime CreatedAt, string Owner, bool CanAnswer, string? AnsweredBy, DateTime? ResolvedAt);

    // The title from the stored record rather than the session service, whose lookup also asks
    // the API server for the pod — once per request in a list.
    private async Task<SecretRequestInfo> InfoAsync(SecretRequest r, SessionAccessLevel level, CancellationToken ct) =>
        new(r.Id, r.SessionId, (await records.GetAsync(r.Owner, r.SessionId, ct))?.Title, r.Name, r.Delivery,
            r.Purpose, r.Status, r.CreatedAt, r.Owner,
            level >= SessionAccessLevel.Collaborator && r.Status == SecretRequest.Pending, r.AnsweredBy, r.ResolvedAt);

    // The request's own owner comes first, so that owners do not depend on the sharing lookup.
    private async Task<SessionAccessLevel> LevelAsync(string owner, string sessionId, CancellationToken ct) =>
        owner == Principal ? SessionAccessLevel.Owner
            : access is null ? SessionAccessLevel.None
            : (await access.ResolveUserAsync(Principal, sessionId, ct))?.Level ?? SessionAccessLevel.None;

    /// <summary>
    /// Open requests of all the caller's own sessions, or of one session they can see. Shared
    /// sessions are left out of the first: it fills Settings → Secrets, whose form writes to the
    /// caller's own store.
    /// </summary>
    [HttpGet]
    public async Task<IReadOnlyList<SecretRequestInfo>> List([FromQuery] string? sessionId, CancellationToken ct)
    {
        var one = !string.IsNullOrWhiteSpace(sessionId);
        var owner = one ? (await records.GetByIdAsync(sessionId!, ct))?.Owner : Principal;
        var level = owner is null ? SessionAccessLevel.None : one ? await LevelAsync(owner, sessionId!, ct) : SessionAccessLevel.Owner;
        var list = new List<SecretRequestInfo>();
        if (level == SessionAccessLevel.None) return list;
        foreach (var request in await requests.ListPendingAsync(owner!, one ? sessionId : null, ct))
            list.Add(await InfoAsync(request, level, ct));
        return list;
    }

    /// <summary>One session's requests of every state, newest first: the record of who entered or
    /// refused what. It names the secret and the person, never a value.</summary>
    [HttpGet("history")]
    public async Task<ActionResult<IReadOnlyList<SecretRequestInfo>>> History([FromQuery] string sessionId, CancellationToken ct)
    {
        if (await records.GetByIdAsync(sessionId, ct) is not { } session) return NotFound();
        var level = await LevelAsync(session.Owner, sessionId, ct);
        if (level == SessionAccessLevel.None) return NotFound();
        var list = new List<SecretRequestInfo>();
        foreach (var request in await requests.ListBySessionAsync(sessionId, ct)) list.Add(await InfoAsync(request, level, ct));
        return list;
    }

    [HttpGet("{id}")]
    public async Task<ActionResult<SecretRequestInfo>> Get(string id, CancellationToken ct)
        => await requests.GetAsync(id, ct) is { } r && r.Owner == Principal ? Ok(await InfoAsync(r, SessionAccessLevel.Owner, ct)) : NotFound();

    /// <summary>
    /// Answers the request: grants a secret to the requesting session and closes the request, also
    /// for a session created by a restricted token or by another session (#330). With
    /// <c>secret</c> the value is stored in the same call. 400 when the hub refuses the grant, and
    /// then nothing the call stored stays stored; 409 when the request was closed in the meantime.
    /// A collaborator's value becomes a new secret in the session owner's store (#827).
    /// </summary>
    [HttpPost("{id}/provide")]
    public async Task<ActionResult<SessionSecretGrant>> Provide(string id, [FromBody] ProvideSecretRequestBody body, CancellationToken ct)
    {
        if (await requests.GetAsync(id, ct) is not { } request) return NotFound();
        var level = await LevelAsync(request.Owner, request.SessionId, ct);
        // Somebody who cannot see the session is told nothing about the request either.
        if (level == SessionAccessLevel.None) return NotFound();
        if (level < SessionAccessLevel.Collaborator) return StatusCode(StatusCodes.Status403Forbidden, new { error = "secret_not_allowed" });
        if (request.Status != SecretRequest.Pending) return Conflict(new { error = "request_closed", status = request.Status });
        var owner = request.Owner;
        var byOwner = owner == Principal;
        if (!byOwner)
        {
            // An id would give the session a secret its owner stored for something else, or replace
            // the value of one that other sessions use. The name and the delivery are the agent's
            // request, not the caller's choice, for the same reason.
            if (!string.IsNullOrWhiteSpace(body.SecretId) || !string.IsNullOrWhiteSpace(body.Secret?.Id))
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "stored_secret_is_the_owners" });
            if (string.IsNullOrEmpty(body.Secret?.Value)) return BadRequest("A value is required.");
            body = new ProvideSecretRequestBody(null, new UpsertSessionSecretRequest(request.Name, request.Delivery,
                body.Secret.Value, EnteredBy(Principal, request.Purpose)));
        }
        var existingId = (body.Secret?.Id ?? body.SecretId)?.Trim();
        if (body.Secret is null && string.IsNullOrWhiteSpace(existingId)) return BadRequest("secretId or secret is required.");
        SessionSecretGrant grant;
        string? created = null;
        try
        {
            // Store and grant used to be two calls from the page, and a refused grant left the
            // typed value stored with nothing pointing at it. A stored secret is granted first and
            // only then given the new value; a new one has to exist before it can be granted, so it
            // is removed again if the grant is refused.
            // A stored secret whose new name or value the store then refuses keeps the grant, the
            // same as answering with it unchanged, and the request stays open for another try.
            if (!string.IsNullOrWhiteSpace(existingId))
            {
                grant = await sessions.GrantSessionSecretAsync(owner, request.SessionId, existingId, ct);
                if (body.Secret is { } update) await sessions.UpsertSessionSecretAsync(owner, update with { Id = existingId }, ct);
            }
            else
            {
                created = (await sessions.UpsertSessionSecretAsync(owner, body.Secret!, ct)).Id;
                grant = await sessions.GrantSessionSecretAsync(owner, request.SessionId, created, ct);
            }
        }
        catch (Exception e) when (e is KeyNotFoundException or ArgumentException)
        {
            if (created is not null) await RemoveAsync(owner, created);
            if (e is KeyNotFoundException) return NotFound();
            // The conflict's own sentence names secret ids and other sessions of the owner.
            return BadRequest(e is SessionSecretConflictException && !byOwner
                ? $"The session cannot receive another secret as {request.Name}. Its owner can sort this out." : e.Message);
        }
        // The grant stands even when the tool gave up a moment ago: the owner meant to give the
        // session this secret, and the next request for it is then answered at once.
        // A collaborator's does not: the owner may have refused it in that moment, and it would
        // stay behind in a store the collaborator cannot see.
        if (!await requests.ResolveAsync(id, SecretRequest.Provided, grant.SecretId, Principal, ct))
        {
            if (!byOwner) await RemoveAsync(owner, grant.SecretId);
            return Conflict(new { error = "request_closed" });
        }
        await ClearQuestionIfAnsweredAsync(request, ct);
        return Ok(grant);
    }

    // What the owner finds next to the secret in Settings → Secrets, also after the session and its
    // requests are deleted.
    private static string EnteredBy(string person, string? purpose)
    {
        var text = $"Entered by {person}{(string.IsNullOrWhiteSpace(purpose) ? "" : $" — {purpose}")}";
        return text.Length > SessionSecretStore.MaxDescriptionLength ? text[..SessionSecretStore.MaxDescriptionLength] : text;
    }

    // The delete's strict sync can report some session's copy as unwritable (#303); the value is
    // out of the store by then, which is what this is for.
    private async Task RemoveAsync(string owner, string secretId)
    {
        try { await sessions.DeleteSessionSecretAsync(owner, secretId, CancellationToken.None); }
        catch (SessionSecretCopiesPendingException e)
        {
            // Nothing from the request goes into the line; the caller sees why it was not taken.
            log?.LogWarning("Removed a secret that was not taken, but {Sessions} session copies could not be rewritten", e.Sessions);
        }
    }

    [HttpPost("{id}/refuse")]
    public async Task<IActionResult> Refuse(string id, CancellationToken ct)
    {
        if (await requests.GetAsync(id, ct) is not { } request) return NotFound();
        var level = await LevelAsync(request.Owner, request.SessionId, ct);
        if (level == SessionAccessLevel.None) return NotFound();
        if (level < SessionAccessLevel.Collaborator) return StatusCode(StatusCodes.Status403Forbidden, new { error = "secret_not_allowed" });
        if (await requests.ResolveAsync(id, SecretRequest.Refused, null, Principal, ct))
            await ClearQuestionIfAnsweredAsync(request, ct);
        return NoContent();
    }

    // The session was flagged as waiting when it asked; once nothing it asked for is open, the
    // flag is the agent's own business again.
    private async Task ClearQuestionIfAnsweredAsync(SecretRequest request, CancellationToken ct)
    {
        if ((await requests.ListPendingAsync(request.Owner, request.SessionId, ct)).Count == 0)
            await sessions.ClearQuestionAsync(request.Owner, request.SessionId, ct);
    }
}
