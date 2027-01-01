using AgentHub.Api.Agents;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;

namespace AgentHub.Api.Controllers;

/// <summary>
/// Remote session API authenticated by a personal API token (see
/// <see cref="ApiTokensController"/>) rather than an interactive login.
/// Auth is handled manually here via the Authorization: Bearer header, so the
/// global authentication pipeline is left untouched.
/// </summary>
[ApiController]
[AllowAnonymous]
[Route("api/remote")]
public sealed class RemoteController : AgentResponseController
{
    private readonly Func<string, CancellationToken, Task<RemoteCaller?>> _findCaller;
    private readonly ISessionService _svc;
    private readonly ISessionMessageStore? _messages;
    private readonly ISessionMessageDelivery? _delivery;
    private readonly ISessionContextClear? _contextClear;
    private readonly ExternalSessionAccess _external;
    private readonly AgentControlStore? _controls;

    /// <remarks>
    /// Marked as the one to construct from the container. MVC builds a controller through
    /// <see cref="ActivatorUtilities"/> with no explicit arguments, and the test seam below is
    /// just as good a match: without the attribute the choice is ambiguous and activation throws
    /// before any action runs, so every route on this controller answers 500 — including an
    /// unauthenticated one, which makes it look like an auth problem rather than a wiring one.
    /// </remarks>
    [ActivatorUtilitiesConstructor]
    public RemoteController(ApiTokenStore tokens, ISessionService svc, ISessionMessageStore? messages = null,
        ISessionMessageDelivery? delivery = null, ISessionContextClear? contextClear = null,
        ISessionAccessService? access = null, ISessionSharingService? sharing = null, AgentControlStore? controls = null)
        : this(tokens.FindCallerByTokenAsync, svc, messages, delivery, contextClear, access, sharing) { _controls = controls; }

    /// <summary>Test seam: resolve the caller (owner and scope) from a plaintext token without Postgres.</summary>
    public RemoteController(Func<string, CancellationToken, Task<RemoteCaller?>> findCallerByToken, ISessionService svc,
        ISessionMessageStore? messages = null, ISessionMessageDelivery? delivery = null, ISessionContextClear? contextClear = null,
        ISessionAccessService? access = null, ISessionSharingService? sharing = null)
    {
        _external = new(svc, access, sharing);
        _findCaller = findCallerByToken;
        _svc = svc;
        _messages = messages;
        _delivery = delivery;
        _contextClear = contextClear;
    }

    /// <summary>Resolves the bearer token to its owner and scope, or null if missing/invalid.</summary>
    private async Task<RemoteCaller?> ResolveCallerAsync(CancellationToken ct)
        => RemoteBearerToken.Read(Request) is { } token ? await _findCaller(token, ct) : null;

    /// <summary>The owner alone, for the endpoints that act on existing sessions. Secret grants, session
    /// creation and the credential listing consult the scope: a session belongs to its owner,
    /// not to the token that created it (docs/credential-scopes.md).</summary>
    private async Task<string?> ResolveOwnerAsync(CancellationToken ct) => (await ResolveCallerAsync(ct))?.Owner;


    [HttpPost("sessions/{id}/control/{operation}")]
    public async Task<IActionResult> Control(string id, string operation, ControlRequest request,
        [FromServices] AgentControls controls, CancellationToken ct)
    {
        if (await ResolveCallerAsync(ct) is not { } caller) return Unauthorized();
        if (operation is not ("resume" or "pause")) return NotFound();
        return Ok(await controls.ActAsync(new(caller.Owner, $"via API token {caller.TokenName}"), id,
            operation == "resume", request, ct));
    }

    [HttpPost("sessions/{id}/context-clear")]
    public async Task<ActionResult<ContextClearOutcome>> ClearContext(string id,
        [FromBody] ContextClearRequest request, CancellationToken ct)
    {
        var owner = await ResolveOwnerAsync(ct);
        if (owner is null) return Unauthorized();
        var session = await _svc.GetSessionAsync(owner, id, ct);
        if (session is null) return NotFound();
        if (session.Owner != owner) return Forbid();
        if (_contextClear is null) return StatusCode(StatusCodes.Status503ServiceUnavailable);
        try { return Accepted(await _contextClear.ScheduleAsync(session, request, ct)); }
        catch (ArgumentException error) { return BadRequest(error.Message); }
        catch (InvalidOperationException error) { return Conflict(error.Message); }
        catch (Exception error) when (error is HttpRequestException or TaskCanceledException)
        { return StatusCode(StatusCodes.Status502BadGateway, "context_clear_unavailable"); }
    }

    [HttpPost("sessions")]
    public async Task<ActionResult<SessionInfo>> Create([FromBody] CreateSessionRequest req, CancellationToken ct)
    {
        var caller = await ResolveCallerAsync(ct);
        if (caller is null) return Unauthorized();
        if (req.ScheduledBrowser || req.RoutineUploadSites is not null) return BadRequest(CreateSessionRequest.BrowserIsForTheOwner);
        try
        {
            if (caller.Scope is { } scope)
            {
                // Narrowed before the service sees it; the service still validates the ids.
                req = CredentialScope.ApplyToCreate(req, scope,
                    await _svc.ListProviderAccountsAsync(caller.Owner, ct),
                    (await _svc.GetCredentialStatusAsync(caller.Owner, ct)).GitPats);
                // Only a request that leaves its secrets to the project needs to know what the
                // project selects; one that names them is judged by the names alone, before any id
                // is looked up, so a restricted token learns nothing about ids it may not use.
                var followsProject = req.SecretIds is null || req.SecretIds.Contains(SessionSecretSelection.FollowProject);
                req = CredentialScope.ApplySecrets(req, scope, followsProject && !scope.AllowsAllSecrets
                    ? await _svc.ResolveSessionSecretIdsAsync(caller.Owner, req.ProjectId, null, ct)
                    : Array.Empty<string>());
                // What the session may later ask for is held to the token's secrets as well.
                if (!scope.AllowsAllSecrets) req = req with { SecretCeiling = scope.Secrets?.ToList() ?? [] };
            }
            return Ok(await _svc.CreateSessionAsync(caller.Owner, req, ct));
        }
        catch (CredentialScopeException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Code); }
        catch (AgentNotAllowedException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Message); }
        catch (SessionSecretConflictException e) { return BadRequest(e.Body); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (SessionLimitExceededException e) { return StatusCode(StatusCodes.Status429TooManyRequests, e.Message); }
        catch (ProjectDeletingException e) { return Conflict(e.Message); }
    }

    [HttpGet("sessions/{id}")]
    public async Task<ActionResult<SessionInfo>> Get(string id, CancellationToken ct)
    {
        var owner = await ResolveOwnerAsync(ct);
        if (owner is null) return Unauthorized();
        return await _external.GetAsync(owner, id, ct) is { } s ? Ok(s) : NotFound();
    }

    /// <summary>
    /// One page of the session transcript, for a caller following a session it created without
    /// holding a websocket open.
    ///
    /// <paramref name="offset"/> is a cursor: pass back the <c>nextOffset</c> of the previous page
    /// and only new output comes over the wire. Re-fetching from zero each time would mean
    /// downloading a transcript that grows into the megabytes to read the few lines that changed.
    /// <c>running</c> says whether to poll again.
    /// </summary>
    [HttpGet("sessions/{id}/transcript")]
    public async Task<ActionResult<TranscriptPage>> Transcript(
        string id, [FromQuery] int? offset, [FromQuery] int? maxChars, CancellationToken ct)
    {
        var owner = await ResolveOwnerAsync(ct);
        if (owner is null) return Unauthorized();
        // The phase is read first: a session that finishes between the two reads is then reported
        // as still running with the final output already included, so the caller polls once more
        // and sees the terminal phase. The other order could report "finished" with output missing.
        var session = await _svc.GetSessionAsync(owner, id, ct);
        if (session is null) return NotFound();
        var transcript = await SessionTranscripts.ReadableAsync(_svc, owner, id, ct);
        if (transcript is null) return NotFound();
        return Ok(TranscriptPage.From(session.Id, session.Phase, transcript, offset, maxChars));
    }

    /// <summary>
    /// Changes the title, description, schedule or self-deletion deadline of a session
    /// (docs/session-expiry.md). Only those fields: everything else on the in-app PATCH is
    /// runtime configuration a token should not be able to rewrite.
    /// </summary>
    [HttpPatch("sessions/{id}")]
    public async Task<ActionResult<SessionInfo>> Update(string id, [FromBody] RemoteUpdateSessionRequest req, CancellationToken ct)
    {
        var caller = await ResolveCallerAsync(ct);
        if (caller is null) return Unauthorized();
        if (caller.Scope is { } scope && req.SecretGrants?.Any(g => g is null || !scope.AllowsSecret(g.SecretId)) == true)
            return StatusCode(StatusCodes.Status403Forbidden, CredentialScopeException.SecretNotAllowed);
        try { return Ok(await _svc.UpdateSessionAsync(caller.Owner, id, req.ToUpdate(), ct)); }
        catch (CredentialScopeException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Code); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (SessionSecretConflictException e) { return BadRequest(e.Body); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
    }

    [HttpGet("sessions")]
    public async Task<ActionResult<IReadOnlyList<SessionInfo>>> List(CancellationToken ct)
    {
        var owner = await ResolveOwnerAsync(ct);
        if (owner is null) return Unauthorized();
        return Ok(await _external.ListAsync(owner, ct));
    }

    /// <summary>
    /// The provider accounts, git PATs and API keys a session created with this token may use —
    /// ids, labels and hosts, never a secret. The in-app listing sits behind the interactive login,
    /// which a token cannot pass, and without this a caller had to guess a <c>credentialId</c>.
    /// </summary>
    [HttpGet("credentials")]
    public async Task<ActionResult<RemoteCredentialListing>> Credentials(CancellationToken ct)
    {
        var caller = await ResolveCallerAsync(ct);
        if (caller is null) return Unauthorized();
        var listing = RemoteCredentialListing.From(
            await _svc.ListProviderAccountsAsync(caller.Owner, ct),
            await _svc.GetCredentialStatusAsync(caller.Owner, ct),
            await _svc.ListSessionSecretsAsync(caller.Owner, ct));
        return Ok(CredentialScope.FilterListing(listing, caller.Scope));
    }

    /// <summary>
    /// The account a session runs on, whether it is at its usage limit, and the alternatives —
    /// what the stdio MCP's <c>account_status</c> reads (docs/account-limits.md). The accounts
    /// are narrowed to the token's scope like the credential listing is.
    /// </summary>
    [HttpGet("sessions/{id}/account")]
    public async Task<ActionResult<AccountStatus>> AccountStatus(string id, CancellationToken ct)
    {
        var caller = await ResolveCallerAsync(ct);
        if (caller is null) return Unauthorized();
        var session = await _svc.GetSessionAsync(caller.Owner, id, ct);
        if (session is null) return NotFound();
        var listing = CredentialScope.FilterListing(RemoteCredentialListing.From(
            await _svc.ListProviderAccountsAsync(caller.Owner, ct), new CredentialStatus()), caller.Scope);
        return Ok(Models.AccountStatus.From(session, listing.Accounts));
    }

    /// <summary>
    /// Moves a running Subscription session to another stored account, as the in-app header
    /// dropdown does. A restricted token may only switch to an account it is allowed to use
    /// (403 <c>credential_not_allowed</c>); the session's own rules answer 400 and 409, and 502
    /// when the pod refused the file.
    /// </summary>
    [HttpPatch("sessions/{id}/credential")]
    public async Task<ActionResult<SessionInfo>> SwitchCredential(string id, [FromBody] SwitchSessionCredentialRequest body,
        CancellationToken ct)
    {
        var caller = await ResolveCallerAsync(ct);
        if (caller is null) return Unauthorized();
        var session = await _svc.GetSessionAsync(caller.Owner, id, ct);
        if (session is null) return NotFound();
        if (caller.Scope is { } scope && !scope.AllowsAccount(session.Agent, body.CredentialId ?? ""))
            return StatusCode(StatusCodes.Status403Forbidden, CredentialScopeException.CredentialNotAllowed);
        try { return Ok(await _svc.SwitchSessionCredentialAsync(caller.Owner, id, body.CredentialId, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
        catch (HttpRequestException e) { return StatusCode(StatusCodes.Status502BadGateway, e.Message); }
    }

    /// <summary>
    /// Sends a message/task to one of the token owner's sessions. Stored with a null
    /// sender session — the receiving agent sees it as an external message from its owner.
    /// A priority message is pushed into the running agent; the answer's <c>deliveredVia</c>
    /// says whether that worked or the message waits in the inbox.
    /// </summary>
    [HttpPost("sessions/{id}/messages")]
    public async Task<IActionResult> SendMessage(string id, [FromBody] RemoteAgentMessageRequest req, CancellationToken ct)
    {
        var owner = await ResolveOwnerAsync(ct);
        if (owner is null) return Unauthorized();
        if (_messages is null) return NotFound();

        var text = AgentMessaging.NormalizeBody(req.Body);
        if (text is null)
            return BadRequest($"A message body of 1..{AgentMessaging.MaxBodyChars} characters is required.");
        var target = await _svc.GetSessionAsync(owner, id, ct);
        if (target is null)
        {
            try
            {
                var shared = await _external.QueueSharedAsync(owner, id, text,
                    req.Priority == true, req.Interrupt == true, _messages, ct);
                return Ok(new AgentMessageSendResult(shared.Id, id, MessageDeliveryVia.Inbox, null));
            }
            catch (KeyNotFoundException) { return NotFound(); }
            catch (ArgumentException error) { return BadRequest(error.Message); }
            catch (ChatInboxUnsupportedException error) { return Conflict(new { code = ChatInboxUnsupportedException.Code, message = error.Message }); }
        }

        var (priority, interrupt) = AgentMessaging.ResolveFlags(req.Priority, req.Interrupt);
        if (AgentMessaging.RequiresChatInbox(target.UiMode, priority))
            return Conflict(new { code = ChatInboxUnsupportedException.Code, message = ChatInboxUnsupportedException.Detail });
        var message = new SessionMessageRecord
        {
            Id = Guid.NewGuid().ToString("n")[..12],
            ProjectId = target.ProjectId,
            FromSessionId = null,
            ToSessionId = target.Id,
            Owner = owner,
            Body = text,
            Priority = priority,
            Interrupt = interrupt
        };
        await _messages.AddAsync(message, ct);
        // A task handed to the session is the owner using it (docs/session-expiry.md).
        await _svc.TouchActivityAsync(owner, target.Id, ct);
        var delivery = await AgentMessageDispatch.PushAsync(_delivery, target, message, null, ct);
        return Ok(new AgentMessageSendResult(message.Id, target.Id, delivery.Via, delivery.Reason));
    }

    private async Task RecordScriptAsync(RemoteCaller caller, string id, bool pause)
    {
        if (_controls is null) return;
        // A completed script operation must not look retryable because its audit write was interrupted.
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        try
        {
            await _controls.RecordScriptAsync(caller.Owner, id, AgentControls.Label($"via API token {caller.TokenName}", 96), pause, limit.Token);
        }
        catch (Exception error) when (error is Npgsql.NpgsqlException or TimeoutException or OperationCanceledException)
        {
            HttpContext.RequestServices.GetRequiredService<ILogger<RemoteController>>()
                .LogWarning("Could not record the API action on session {SessionId}", id);
        }
    }

    /// <summary>
    /// Pauses a session: the pod is removed after uploading its state, and the session stays
    /// resumable. Needed on this surface because a client that takes a conversation off the
    /// cluster has to stop the pod first — otherwise the agent keeps working on the same
    /// conversation and keeps overwriting the archive, and one of the two branches is lost at
    /// the next upload.
    /// </summary>
    [HttpPost("sessions/{id}/pause")]
    public async Task<ActionResult<SessionInfo>> Pause(string id, CancellationToken ct)
    {
        if (await ResolveCallerAsync(ct) is not { } caller) return Unauthorized();
        try
        {
            var session = await _svc.PauseSessionAsync(caller.Owner, id, ct);
            await RecordScriptAsync(caller, id, true);
            return Ok(session);
        }
        catch (InvalidOperationException e) { return Conflict(new { error = e.Message }); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
    }

    /// <summary>Starts a paused or finished session again from its saved state — the step that
    /// hands a conversation back after it continued elsewhere.</summary>
    [HttpPost("sessions/{id}/resume")]
    public async Task<ActionResult<SessionInfo>> Resume(string id, CancellationToken ct)
    {
        if (await ResolveCallerAsync(ct) is not { } caller) return Unauthorized();
        try
        {
            var session = await _svc.ResumeSessionAsync(caller.Owner, id, ct);
            await RecordScriptAsync(caller, id, false);
            return Ok(session);
        }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (AgentNotAllowedException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Message); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    /// <summary>
    /// Continues a finished or paused autonomous session interactively — the step a caller takes
    /// when an unattended run needs a person's follow-up in the same conversation. Same rules and
    /// status codes as the in-app endpoint (docs/session-mode-conversion.md).
    /// </summary>
    [HttpPost("sessions/{id}/convert")]
    public async Task<ActionResult<SessionInfo>> Convert(string id, [FromBody] ConvertSessionRequest req, CancellationToken ct)
    {
        var owner = await ResolveOwnerAsync(ct);
        if (owner is null) return Unauthorized();
        try { return Ok(await _svc.ConvertSessionAsync(owner, id, req, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (AgentNotAllowedException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Message); }
        catch (ArgumentException e) { return BadRequest(new { error = e.Message }); }
        catch (InvalidOperationException e) { return Conflict(new { error = e.Message }); }
    }

    /// <summary>
    /// The session's provider state archive, so a client outside the cluster can continue the
    /// conversation in its own agent CLI. Same archive the resume path unpacks into the pod.
    /// </summary>
    [HttpGet("sessions/{id}/state")]
    public async Task<IActionResult> DownloadState(string id, CancellationToken ct)
    {
        var owner = await ResolveOwnerAsync(ct);
        if (owner is null) return Unauthorized();
        if (await _svc.OpenStateArchiveAsync(owner, id, ct) is not { } archive) return NotFound();
        return File(archive, "application/gzip", $"{id}-state.tgz");
    }

    /// <summary>Hands a conversation that continued elsewhere back to the session: the next
    /// resume unpacks this archive instead of the one the pod left behind.</summary>
    [HttpPut("sessions/{id}/state")]
    [RequestSizeLimit(SessionStateTransfer.MaxArchiveBytes)]
    public async Task<IActionResult> UploadState(string id, CancellationToken ct)
    {
        var owner = await ResolveOwnerAsync(ct);
        if (owner is null) return Unauthorized();
        try
        {
            return await _svc.ReplaceStateArchiveAsync(owner, id, Request.Body, Request.ContentLength, ct)
                ? NoContent()
                : StatusCode(StatusCodes.Status503ServiceUnavailable,
                    "Object storage is not configured, so session state cannot be stored.");
        }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    [HttpDelete("sessions/{id}")]
    public async Task<IActionResult> Delete(string id, CancellationToken ct)
    {
        var owner = await ResolveOwnerAsync(ct);
        if (owner is null) return Unauthorized();
        try
        {
            await _svc.DeleteSessionAsync(owner, id, ct);
            return NoContent();
        }
        catch (KeyNotFoundException) { return NotFound(); }
    }
}
