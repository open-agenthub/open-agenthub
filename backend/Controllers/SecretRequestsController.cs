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
        string? Purpose, string Status, DateTime CreatedAt, string Owner, bool CanAnswer, string? AnsweredBy, DateTime? ResolvedAt,
        bool CleanupPending = false, string? Site = null);

    // The title from the stored record rather than the session service, whose lookup also asks
    // the API server for the pod — once per request in a list. Who is answering is told only once
    // the answer stands.
    private async Task<SecretRequestInfo> InfoAsync(SecretRequest r, SessionAccessLevel level, CancellationToken ct, SessionRecord? session = null) =>
        new(r.Id, r.SessionId, (session ?? await records.GetAsync(r.Owner, r.SessionId, ct))?.Title, r.Name, r.Delivery,
            r.Purpose, r.PublicStatus, r.CreatedAt, r.Owner,
            level >= SessionAccessLevel.Collaborator && r.Open, r.Open || r.CleanupPending ? null : r.AnsweredBy, r.ResolvedAt, r.CleanupPending, r.Site);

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
        foreach (var request in await requests.ListBySessionAsync(sessionId, ct)) list.Add(await InfoAsync(request, level, ct, session));
        return list;
    }

    [HttpGet("{id}")]
    public async Task<ActionResult<SecretRequestInfo>> Get(string id, CancellationToken ct)
        => await requests.GetAsync(id, ct) is { } r && r.Owner == Principal ? Ok(await InfoAsync(r, SessionAccessLevel.Owner, ct)) : NotFound();

    /// <summary>
    /// Answers the request: grants a secret to the requesting session and closes the request, also
    /// for a session created by a restricted token or by another session (#330). With
    /// <c>secret</c> the value is stored in the same call. 400 when the hub refuses the grant, and
    /// then nothing the call stored stays stored; 409 when somebody else was first, before this
    /// call has written anything.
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
        if (request.Status != SecretRequest.Pending) return await NotOpenAsync(id, ct);
        var owner = request.Owner;
        var byOwner = owner == Principal;
        if (!byOwner)
        {
            // The site too: confirming it is part of answering, choosing another one is not.
            // An id would give the session a secret its owner stored for something else, or replace
            // the value of one that other sessions use. The name and the delivery are the agent's
            // request, not the caller's choice, for the same reason.
            if (!string.IsNullOrWhiteSpace(body.SecretId) || !string.IsNullOrWhiteSpace(body.Secret?.Id))
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "stored_secret_is_the_owners" });
            if (string.IsNullOrEmpty(body.Secret?.Value)) return BadRequest("A value is required.");
            body = new ProvideSecretRequestBody(null, new UpsertSessionSecretRequest(request.Name, request.Delivery,
                body.Secret.Value, EnteredBy(Principal, request.Purpose),
                Sites: request.Site is null ? null : [request.Site]) { EnteredByCollaborator = true });
        }
        var existingId = (body.Secret?.Id ?? body.SecretId)?.Trim();
        if (string.IsNullOrEmpty(existingId)) existingId = null;
        if (body.Secret is null && existingId is null) return BadRequest("secretId or secret is required.");
        if (await SiteMissingAsync(request, existingId, body.Secret, ct)) return BadRequest(new { error = "site_not_allowed", site = request.Site });
        var outcome = await Answers.ProvideAsync(request, Principal, existingId, body.Secret, ct);
        return outcome.Result switch
        {
            SecretRequestAnswers.Result.Provided => Ok(outcome.Grant),
            SecretRequestAnswers.Result.NotFound => NotFound(),
            // The conflict's own sentence names secret ids and other sessions of the owner.
            SecretRequestAnswers.Result.Refused => Refused(outcome, outcome.Error is SessionSecretConflictException && !byOwner
                ? $"The session cannot receive another secret as {request.Name}. Its owner can sort this out." : outcome.Error!.Message),
            // Said apart from other errors: what the person typed may have been stored or delivered.
            SecretRequestAnswers.Result.Failed => StatusCode(StatusCodes.Status503ServiceUnavailable,
                new { error = "secret_not_delivered", replaced = outcome.Replaced, cleanup = Text(outcome.Cleanup) }),
            _ => await NotOpenAsync(id, ct, outcome)
        };
    }

    // The agent asked for one website. An answer that does not allow it there would only make it ask again, and
    // adding the site unasked would widen a stored secret, so the owner sends the sites along.
    private async Task<bool> SiteMissingAsync(SecretRequest request, string? existingId, UpsertSessionSecretRequest? secret, CancellationToken ct)
    {
        if (request.Site is null) return false;
        var stored = existingId is null ? null : (await sessions.ListSessionSecretsAsync(request.Owner, ct)).FirstOrDefault(s => s.Id == existingId);
        // An unknown id has an error of its own.
        if (existingId is not null && stored is null) return false;
        if ((secret?.Delivery?.Trim().ToLowerInvariant() ?? stored?.Delivery) != SessionSecretDelivery.Browser) return false;
        try { return !(secret?.Sites is { } sites ? BrowserSites.Normalize(sites) : stored?.Sites ?? []).Contains(request.Site); }
        catch (ArgumentException) { return false; }
    }

    // The session can change between the check and the grant; the stored secret has its new value then.
    private BadRequestObjectResult Refused(SecretRequestAnswers.Outcome outcome, string reason) =>
        outcome.Replaced || outcome.Cleanup == SecretRequestAnswers.Cleanup.Pending
            ? BadRequest(new { error = reason, replaced = outcome.Replaced, cleanup = Text(outcome.Cleanup) }) : BadRequest(reason);

    private static string Text(SecretRequestAnswers.Cleanup cleanup) => cleanup.ToString().ToLowerInvariant();

    private SecretRequestAnswers Answers => new(requests, sessions, records, log);

    // "request_busy": somebody's answer is being delivered. It can still fail and open the request
    // again, so the page keeps what was typed.
    private async Task<ConflictObjectResult> NotOpenAsync(string id, CancellationToken ct, SecretRequestAnswers.Outcome? answer = null)
    {
        var now = await requests.GetAsync(id, ct);
        return Conflict(new { error = now?.Open == true ? "request_busy" : "request_closed", status = now?.PublicStatus,
            answeredBy = now?.CleanupPending == true ? null : now?.AnsweredBy, replaced = answer?.Replaced ?? false, cleanup = Text(answer?.Cleanup ?? default) });
    }

    // What the owner finds next to the secret in Settings → Secrets, also after the session and its
    // requests are deleted.
    private static string EnteredBy(string person, string? purpose)
    {
        var text = $"Entered by {person}{(string.IsNullOrWhiteSpace(purpose) ? "" : $" — {purpose}")}";
        return text.Length > SessionSecretStore.MaxDescriptionLength ? text[..SessionSecretStore.MaxDescriptionLength] : text;
    }

    [HttpPost("{id}/refuse")]
    public async Task<IActionResult> Refuse(string id, CancellationToken ct)
    {
        if (await requests.GetAsync(id, ct) is not { } request) return NotFound();
        var level = await LevelAsync(request.Owner, request.SessionId, ct);
        if (level == SessionAccessLevel.None) return NotFound();
        if (level < SessionAccessLevel.Collaborator) return StatusCode(StatusCodes.Status403Forbidden, new { error = "secret_not_allowed" });
        if (await requests.ResolveAsync(id, SecretRequest.Refused, null, Principal, ct))
        {
            await sessions.ClearQuestionAsync(request.Owner, request.SessionId, ct);
            return NoContent();
        }
        // Said, not passed over: the person would believe that the agent did not get the value.
        return (await requests.GetAsync(id, ct))?.Status == SecretRequest.Refused ? NoContent() : await NotOpenAsync(id, ct);
    }
}
