using System.Security.Claims;
using AgentHub.Api.Chat.Signal;
using AgentHub.Api.Agents;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Browser;
using AgentHub.Api.Models;
using AgentHub.Api.Files;
using AgentHub.Api.Storage;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/sessions")]
public sealed class SessionsController : ControllerBase
{
    private readonly SignalNotices? _signal;
    private readonly ISessionService _svc;
    private readonly ISessionAccessService? _access;
    private readonly IBrowserService? _browsers;
    private readonly PermissionStore _permissions;
    private readonly IEnumerable<IPermissionPromptEditor> _promptEditors;
    private readonly ISessionMessageStore? _messages;
    private readonly ISessionMessageDelivery? _delivery;
    private readonly ILiveTranscriptReader? _liveTranscripts;
    private readonly ISessionContextClear? _contextClear;
    private readonly ISharedSessionHistory _sharedHistory;

    public SessionsController(ISessionService svc, PermissionStore permissions,
        IEnumerable<IPermissionPromptEditor> promptEditors, ISessionMessageStore? messages = null,
        ISessionMessageDelivery? delivery = null, ILiveTranscriptReader? liveTranscripts = null,
        ISessionContextClear? contextClear = null, ISessionAccessService? access = null,
        IBrowserService? browsers = null, ISharedSessionHistory? sharedHistory = null, SignalNotices? signal = null)
    {
        _signal = signal;
        _sharedHistory = sharedHistory ?? new SharedSessionHistory(svc, liveTranscripts);
        _svc = svc; _permissions = permissions; _promptEditors = promptEditors; _messages = messages; _delivery = delivery;
        _liveTranscripts = liveTranscripts;
        _contextClear = contextClear;
        _access = access;
        _browsers = browsers;
    }

    private string Owner =>
        User.FindFirstValue("preferred_username")
        ?? User.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? throw new UnauthorizedAccessException();

    private ObjectResult ForbiddenAgent(AgentNotAllowedException e)
        => StatusCode(StatusCodes.Status403Forbidden, e.Message);


    [HttpPost("{id}/context-clear")]
    public async Task<ActionResult<ContextClearOutcome>> ClearContext(string id,
        [FromBody] ContextClearRequest request, CancellationToken ct)
    {
        var session = await _svc.GetSessionAsync(Owner, id, ct);
        if (session is null) return NotFound();
        if (session.Owner != Owner) return Forbid();
        if (_contextClear is null) return StatusCode(StatusCodes.Status503ServiceUnavailable);
        try { return Accepted(await _contextClear.ScheduleAsync(session, request, ct)); }
        catch (ArgumentException error) { return BadRequest(error.Message); }
        catch (InvalidOperationException error) { return Conflict(error.Message); }
        catch (Exception error) when (error is HttpRequestException or TaskCanceledException)
        { return StatusCode(StatusCodes.Status502BadGateway, "context_clear_unavailable"); }
    }

    // The page takes the hub's time from this answer (docs/session-expiry.md), so nothing may keep it.
    [HttpGet, ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IReadOnlyList<SessionInfo>> List(CancellationToken ct)
    {
        var sessions = await _svc.ListSessionsAsync(Owner, ct);
        if (_signal is null) return sessions;
        var notices = await _signal.ReadAsync(Owner, sessions.Select(s => s.Id).ToArray(), ct);
        return notices.Count == 0 ? sessions : sessions.Select(s => notices.TryGetValue(s.Id, out var notice)
            ? s with { SignalNotice = notice } : s).ToArray();
    }

    [HttpGet("schedule/preview")]
    public IActionResult PreviewSchedule([FromQuery] string schedule, [FromQuery] string timeZone)
    {
        try
        {
            var cron = SessionSchedule.Normalize(SessionMode.Scheduled, schedule);
            var zone = SessionSchedule.ValidateZone(SessionMode.Scheduled, timeZone);
            return Ok(new { nextRunAt = SessionSchedule.NextRun(cron, DateTimeOffset.UtcNow, zone) });
        }
        catch (ArgumentException error) { return BadRequest(error.Message); }
    }

    [HttpGet("{id}/control-history")]
    public async Task<IActionResult> ControlHistory(string id, [FromServices] AgentControlStore store, CancellationToken ct)
        => Ok(await store.HistoryAsync(Owner, id, ct));

    [HttpGet("{id}")]
    public async Task<ActionResult<SessionInfo>> Get(string id, CancellationToken ct)
    {
        if (await _svc.GetSessionAsync(Owner, id, ct) is { } owned)
        {
            if (_signal is not null && (await _signal.ReadAsync(Owner, [id], ct)).TryGetValue(id, out var notice))
                return Ok(owned with { SignalNotice = notice });
            return Ok(owned);
        }
        var shared = _access is null ? null : await _access.ResolveUserAsync(Owner, id, ct);
        if (shared is null) return NotFound();
        var browser = _browsers is null ? BrowserSummary.Stopped : await _browsers.GetSummaryAsync(id, ct);
        var schedule = (await _svc.CheckSchedulesAsync([id], ct)).GetValueOrDefault(id);
        var view = SharedSessionSanitizer.Sanitize(shared, browser).WithDeadline(shared.Session).WithSchedule(schedule)
            with { ReportedModel = shared.Session.ReportedModel };
        if (shared.Level == SessionAccessLevel.Collaborator && _signal is not null)
            view = view with { SignalNotice = (await _signal.ReadAsync(Owner, [id], ct)).GetValueOrDefault(id) };
        return Ok(await view.WithApprovalAsync(_permissions, ct));
    }

    // A hub without this route must refuse the start rather than ignore an unknown field.
    [HttpPost("with-files")]
    public Task<ActionResult<SessionInfo>> CreateWithFiles([FromBody] CreateWithFiles body,
        [FromServices] SessionFileOptions limits, [FromServices] IArtifactStore storage, CancellationToken ct,
        [FromHeader(Name = CreationKeyHeader)] string? creationKey = null)
    {
        if (creationKey is null || body.Session.Mode == SessionMode.Scheduled)
            return Task.FromResult<ActionResult<SessionInfo>>(BadRequest("Starting with files requires a single task and a start key."));
        var error = StartFiles.Validate(body.Files, limits, storage.IsConfigured ? SessionFileStorageKind.S3 : SessionFileStorageKind.Pod);
        if (error is not null) return Task.FromResult<ActionResult<SessionInfo>>(BadRequest(error));
        return Create(body.Session with { InitialFiles = body.Files }, ct, creationKey);
    }

    [HttpPost]
    public async Task<ActionResult<SessionInfo>> Create([FromBody] CreateSessionRequest req, CancellationToken ct,
        [FromHeader(Name = CreationKeyHeader)] string? creationKey = null)
    {
        if (creationKey is not null && !Guid.TryParseExact(creationKey, "D", out _)) return BadRequest($"{CreationKeyHeader} must be a UUID.");
        try
        {
            req = req with { OwnerSetsUploads = true };
            return Ok(creationKey is null ? await _svc.CreateSessionAsync(Owner, req, ct)
                : await _svc.CreateSessionOnceAsync(Owner, req, Guid.ParseExact(creationKey, "D"), ct));
        }
        catch (SessionCreationRefusedException e) { return StatusCode(e.Status, new { code = e.Code, error = e.Message }); }
        catch (AgentNotAllowedException e) { return ForbiddenAgent(e); }
        catch (CredentialScopeException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Code); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (SessionLimitExceededException e) { return StatusCode(StatusCodes.Status429TooManyRequests, e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    /// <summary>Names a request to create a session, so that it can be repeated (docs/session-creation.md).</summary>
    public const string CreationKeyHeader = "Idempotency-Key";

    /// <summary>For a page that got no answer to its request: the session it created. 404 when there is none (yet),
    /// 410 when it has been deleted, 503 while a routine's schedule is not confirmed.</summary>
    [HttpGet("created/{key:guid}"), ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<ActionResult<SessionInfo>> Created(Guid key, CancellationToken ct)
    {
        try { return await _svc.FindCreatedAsync(Owner, key, ct) is { } session ? Ok(session) : NotFound(); }
        catch (SessionCreationRefusedException e) { return StatusCode(e.Status, new { code = e.Code, error = e.Message }); }
    }

    /// <summary>After that 503, for a page that has only its key left: completes the routine.</summary>
    [HttpPost("created/{key:guid}")]
    public async Task<ActionResult<SessionInfo>> Complete(Guid key, CancellationToken ct)
    {
        try { return await _svc.CompleteCreatedAsync(Owner, key, ct) is { } session ? Ok(session) : NotFound(); }
        catch (SessionCreationRefusedException e) { return StatusCode(e.Status, new { code = e.Code, error = e.Message }); }
    }

    [HttpPatch("{id}")]
    public async Task<ActionResult<SessionInfo>> Update(string id, [FromBody] UpdateSessionRequest req, CancellationToken ct)
    {
        try
        {
            var info = await _svc.UpdateSessionAsync(Owner, id, req with { OwnerMoves = true }, ct);
            // Auto-approve only short-circuits *new* requests. Requests raised before the
            // switch was flipped would keep the agent waiting until they expire, so clear
            // them out here — whoever turned it on has already said yes to all of them.
            if (req.AutoApprove == true) await AllowPendingAsync(id, ct);
            // Switching it off takes back what was allowed but not used yet.
            else if (req.AutoApprove == false) await _permissions.VoidRepeatsAsync(id, ct);
            return Ok(info);
        }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (AgentNotAllowedException e) { return ForbiddenAgent(e); }
        catch (CredentialScopeException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Code); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (UploadSitesChangedException e) { return Conflict(new { code = "upload_sites_changed", error = e.Message, sites = e.Sites }); }
        catch (TaskChangedException e) { return Conflict(new { code = "task_changed", error = e.Message }); }
        catch (SessionSecretCopiesPendingException e) { return CopiesPending(e); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    /// <summary>Resolves every still-pending request of the session as "allow" and defuses
    /// the chat prompts that were posted for them.</summary>
    private async Task AllowPendingAsync(string id, CancellationToken ct)
    {
        foreach (var pending in await _permissions.GetPendingRequestsAsync(id, ct))
        {
            if (await _permissions.ResolveAsync(pending.Id, "allow", id, ct, by: Owner) is not { } resolved) continue;
            if (resolved.Platform is { } platform)
                foreach (var e in _promptEditors.Where(e => e.Platform == platform))
                    await e.MarkDecidedAsync(resolved, resolved.Decision!, ct);
        }
    }

    /// <summary>
    /// Moves a running Subscription session to another stored provider account; the pod swaps
    /// the file and restarts its agent with resume. 409 when the session is not running (the
    /// account then applies at the next start, via PATCH), 502 when the pod refused the file.
    /// </summary>
    [HttpPatch("{id}/credential")]
    public async Task<ActionResult<SessionInfo>> SwitchCredential(string id,
        [FromBody] SwitchSessionCredentialRequest body, CancellationToken ct)
    {
        try { return Ok(await _svc.SwitchSessionCredentialAsync(Owner, id, body.CredentialId, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
        catch (HttpRequestException e) { return StatusCode(StatusCodes.Status502BadGateway, e.Message); }
    }

    /// <summary>
    /// Chooses which stored git tokens a session uses (at most one per host) and installs them in
    /// its pod at once when it is running; <c>appliedNow</c> false means at the next start. What the
    /// share dialog offers before a session is handed to someone else (docs/git-credentials.md).
    /// </summary>
    [HttpPatch("{id}/git-pats")]
    public async Task<ActionResult<GitPatSwitchResult>> SwitchGitPats(string id,
        [FromBody] SwitchSessionGitPatsRequest body, CancellationToken ct)
    {
        try { return Ok(await _svc.SwitchSessionGitPatsAsync(Owner, id, body.GitPatIds, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    [HttpPost("{id}/duplicate")]
    public async Task<ActionResult<SessionInfo>> Duplicate(string id, [FromBody] DuplicateSessionRequest request, CancellationToken ct)
    {
        try { return Ok(await _svc.DuplicateSessionAsync(Owner, id, request, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (AgentNotAllowedException e) { return ForbiddenAgent(e); }
        catch (CredentialScopeException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Code); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (SessionLimitExceededException e) { return StatusCode(StatusCodes.Status429TooManyRequests, e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    [HttpPost("{id}/update-runtime")]
    public async Task<ActionResult<SessionInfo>> UpdateRuntime(string id, CancellationToken ct)
    {
        try { return Ok(await _svc.UpdateRuntimeImageAsync(Owner, id, ct)); }
        catch (RuntimeUpdateConfirmationRequiredException e)
        { return Conflict(new { code = "runtime_update_confirmation_required", error = e.Message }); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (SessionLimitExceededException e) { return StatusCode(StatusCodes.Status429TooManyRequests, e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
        catch (AgentNotAllowedException e) { return ForbiddenAgent(e); }
        catch (HttpRequestException) { return Conflict(new { code = "runtime_update_confirmation_required",
            error = "The hub cannot reach this runtime to confirm that it is idle." }); }
    }

    [HttpPost("{id}/pause-and-resume-runtime")]
    public async Task<ActionResult<SessionInfo>> PauseAndResumeRuntime(string id, CancellationToken ct)
    {
        try
        {
            if (Request.Query["acceptSave"].ToString() is { Length: > 0 } version)
                return Ok(await _svc.AcceptSavedStateAsync(Owner, id, version, true, ct));
            return Ok(await _svc.PauseAndResumeRuntimeImageAsync(Owner, id, ct));
        }
        catch (SaveConfirmationRequiredException e)
        { return Conflict(new { code = "save_confirmation_required", error = e.Message, version = e.Version, saved = e.Saved, reason = e.Reason, legacy = e.Legacy }); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (SessionLimitExceededException e) { return StatusCode(StatusCodes.Status429TooManyRequests, e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
        catch (AgentNotAllowedException e) { return ForbiddenAgent(e); }
    }

    /// <summary>
    /// Restarts a running interactive session so its pod gets the CPU/memory saved for it, with
    /// the conversation resumed (docs/session-resources.md). 409 when it cannot be restarted (not
    /// running or not interactive, no state storage, maintenance in progress) or the cluster
    /// would refuse the new pod; the session then keeps running and gets them at its next start.
    /// </summary>
    [HttpPost("{id}/apply-resources")]
    public async Task<ActionResult<SessionInfo>> ApplyResources(string id, CancellationToken ct)
    {
        try
        {
            if (Request.Query["acceptSave"].ToString() is { Length: > 0 } version)
                return Ok(await _svc.ApplyResourcesWithSaveAsync(Owner, id, version, ct));
            return Ok(await _svc.ApplyResourcesAsync(Owner, id, ct));
        }
        catch (SaveConfirmationRequiredException e)
        { return Conflict(new { code = "save_confirmation_required", error = e.Message, version = e.Version, saved = e.Saved, reason = e.Reason, legacy = e.Legacy }); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (SessionLimitExceededException e) { return StatusCode(StatusCodes.Status429TooManyRequests, e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
        catch (AgentNotAllowedException e) { return ForbiddenAgent(e); }
    }

    /// <summary>Writes the session's secret copies again after they were withdrawn (#303).</summary>
    [HttpPost("{id}/resync-secrets")]
    public async Task<ActionResult<SessionInfo>> ResyncSecrets(string id, CancellationToken ct)
    {
        try { return Ok(await _svc.ResyncSessionSecretsAsync(Owner, id, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (SessionSecretCopiesPendingException e) { return CopiesPending(e); }
    }

    private ObjectResult CopiesPending(SessionSecretCopiesPendingException e) =>
        StatusCode(StatusCodes.Status503ServiceUnavailable, new { code = "secret_copies_pending", error = e.Message, sessions = e.Sessions });

    /// <summary>For a routine whose schedule is missing in the cluster (docs/missing-schedules.md). The owner only.</summary>
    [HttpPost("{id}/schedule")]
    public async Task<ActionResult<SessionInfo>> CreateScheduleAgain(string id, CancellationToken ct)
    {
        try { return Ok(await _svc.CreateScheduleAgainAsync(Owner, id, ct)); }
        catch (SessionCreationRefusedException e) { return StatusCode(e.Status, new { code = e.Code, error = e.Message }); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (AgentNotAllowedException e) { return ForbiddenAgent(e); }
        catch (CredentialScopeException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Code); }
        catch (ArgumentException e) { return BadRequest(new { error = e.Message }); }
        catch (InvalidOperationException e) { return Conflict(new { error = e.Message }); }
    }

    [HttpPost("{id}/resume")]
    public async Task<ActionResult<SessionInfo>> Resume(string id, CancellationToken ct)
    {
        try { return Ok(await _svc.ResumeSessionAsync(Owner, id, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (AgentNotAllowedException e) { return ForbiddenAgent(e); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    /// <summary>
    /// Continues a finished or paused autonomous session interactively, in the same conversation
    /// where the runtime can (docs/session-mode-conversion.md). 409 when the session is not
    /// autonomous or still running, 400 for a UI mode the agent does not support.
    /// </summary>
    [HttpPost("{id}/convert")]
    public async Task<ActionResult<SessionInfo>> Convert(string id, [FromBody] ConvertSessionRequest req, CancellationToken ct)
    {
        try { return Ok(await _svc.ConvertSessionAsync(Owner, id, req, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (AgentNotAllowedException e) { return ForbiddenAgent(e); }
        catch (ArgumentException e) { return BadRequest(new { error = e.Message }); }
        catch (InvalidOperationException e) { return Conflict(new { error = e.Message }); }
    }

    [HttpPost("{id}/pause")]
    public async Task<ActionResult<SessionInfo>> Pause(string id, CancellationToken ct)
    {
        try
        {
            if (Request.Query["acceptSave"].ToString() is { Length: > 0 } version)
                return Ok(await _svc.AcceptSavedStateAsync(Owner, id, version, false, ct));
            return Ok(await _svc.PauseSessionAsync(Owner, id, ct));
        }
        catch (SaveConfirmationRequiredException e)
        { return Conflict(new { code = "save_confirmation_required", error = e.Message, version = e.Version, saved = e.Saved, reason = e.Reason, legacy = e.Legacy }); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    /// <summary>
    /// The cleaned terminal scrollback. The ended-terminal replay and the chat pane's history
    /// read this; the Workspace reads <see cref="Conversation"/>.
    /// </summary>
    [HttpGet("{id}/transcript")]
    public async Task<IActionResult> Transcript(string id, CancellationToken ct)
    {
        var resolved = _access is null ? null : await _access.ResolveUserAsync(Owner, id, ct);
        if (_access is not null && resolved is null) return NotFound();
        var text = await _svc.GetTranscriptAsync(resolved?.Session.Owner ?? Owner, id, ct);
        if (text is null) return NotFound();
        return Content(resolved is { Level: not SessionAccessLevel.Owner }
            ? SharedSessionHistory.SanitizeText(text, resolved.Session) : text, "text/plain");
    }

    /// <summary>
    /// The conversation for the Workspace, paged by an opaque cursor so the view can follow a
    /// running session without re-downloading what it already shows. See <see cref="ConversationPage"/>.
    /// </summary>
    [HttpGet("{id}/conversation")]
    public async Task<ActionResult<ConversationPage>> Conversation(
        string id, [FromQuery] int? offset, [FromQuery] int? max, CancellationToken ct)
    {
        // Phase before text, as the remote API does: a session that finishes between the two
        // reads is reported as still running with its final output present, so the tab polls
        // once more and then stops — rather than stopping with output missing.
        var resolved = _access is null ? null : await _access.ResolveUserAsync(Owner, id, ct);
        if (_access is not null && resolved is null) return NotFound();
        // Everyone but the owner reads through the one shared-history service, so a named
        // Viewer here gets exactly what a link holder or the MCP tools get (#427).
        if (resolved is { Level: not SessionAccessLevel.Owner })
            return Ok(await _sharedHistory.ReadAsync(resolved, offset, max, ct));
        var sessionOwner = resolved?.Session.Owner ?? Owner;
        var session = await _svc.GetSessionAsync(sessionOwner, id, ct);
        if (session is null) return NotFound();
        // A running session is read from its pod, so the Workspace follows the agent within its
        // one-second poll rather than the pod's 30-second upload (#111).
        var live = _liveTranscripts is null ? null
            : (Func<CancellationToken, Task<IReadOnlyList<TranscriptEntry>?>>)(token => _liveTranscripts.ReadAsync(session, token));
        var page = await SessionTranscripts.PageAsync(_svc, sessionOwner, id, session.Phase, offset, max, ct, live);
        return Ok(page);
    }

    /// <summary>
    /// The session's provider state archive: the agent CLI's own history files, so a session
    /// can be continued on a workstation. Deliberately the raw archive rather than a curated
    /// export — the resume path already defines this format, and a second one would drift.
    /// </summary>
    [HttpGet("{id}/state")]
    public async Task<IActionResult> DownloadState(string id, CancellationToken ct)
    {
        if (await _svc.OpenStateArchiveAsync(Owner, id, ct) is not { } archive) return NotFound();
        return File(archive, "application/gzip", $"{id}-state.tgz");
    }

    [HttpPut("{id}/state")]
    [RequestSizeLimit(SessionStateTransfer.MaxArchiveBytes)]
    public async Task<IActionResult> UploadState(string id, CancellationToken ct)
    {
        try
        {
            return await _svc.ReplaceStateArchiveAsync(Owner, id, Request.Body, Request.ContentLength, ct)
                ? NoContent()
                : StatusCode(StatusCodes.Status503ServiceUnavailable,
                    "Object storage is not configured, so session state cannot be stored.");
        }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    [HttpDelete("{id}")]
    public async Task<IActionResult> Delete(string id, CancellationToken ct)
    {
        try { await _svc.DeleteSessionAsync(Owner, id, ct); return NoContent(); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (SessionSecretCopiesPendingException e) { return CopiesPending(e); }
        catch (InvalidOperationException e) { return Conflict(e.Message); }
    }

    // The history cap must not hide waiting messages behind newer, delivered ones.
    private const int RecentMessages = 20;

    /// <summary>Recent agent messages sent to this session — a read-only view for the web
    /// app; it never marks messages delivered (that flag belongs to the agent's inbox).</summary>
    [HttpGet("{id}/messages")]
    public async Task<IActionResult> Messages(string id, CancellationToken ct, [FromQuery] bool waiting = false, [FromQuery] int offset = 0)
    {
        if (await _svc.GetSessionAsync(Owner, id, ct) is null) return NotFound();
        if (_messages is null) return Ok(Array.Empty<AgentMessageInfo>());

        if (offset < 0) return BadRequest();
        IReadOnlyList<SessionMessageRecord> recent;
        long total = 0;
        if (waiting) (recent, total) = await _messages.ListWaitingAsync(Owner, id, offset, ct);
        else recent = (await _messages.ListRecentAsync(id, RecentMessages, ct)).Where(m => m.Owner == Owner).ToList();
        var titles = recent.Any(m => m.FromSessionId is not null)
            ? (await _svc.ListSessionsAsync(Owner, ct)).ToDictionary(s => s.Id, s => s.Title)
            : new Dictionary<string, string>();
        var items = recent.Select(m => new AgentMessageInfo(
            m.Id, m.FromSessionId,
            m.FromTitle ?? (m.FromSessionId is null ? null : titles.GetValueOrDefault(m.FromSessionId)),
            m.Body, m.CreatedAt, m.DeliveredAt, m.Priority, m.Interrupt, m.DeliveredVia, m.FromOwner)).ToList();
        return waiting ? Ok(new { items, total, pageSize = ISessionMessageStore.QueuePageSize }) : Ok(items);
    }

    /// <summary>
    /// The owner messages their own session from the web app. Stored like a remote-API message
    /// (no sender session) and, when priority, pushed into the running agent — this is how a
    /// person reaches a chat-mode or autonomous session that has no terminal to type into.
    /// </summary>
    [HttpPost("{id}/messages")]
    public async Task<IActionResult> SendMessage(string id, [FromBody] RemoteAgentMessageRequest req, CancellationToken ct)
    {
        var target = await _svc.GetSessionAsync(Owner, id, ct);
        if (target is null) return NotFound();
        if (_messages is null) return NotFound();

        var text = AgentMessaging.NormalizeBody(req.Body);
        if (text is null)
            return BadRequest($"A message body of 1..{AgentMessaging.MaxBodyChars} characters is required.");

        var (priority, interrupt) = AgentMessaging.ResolveFlags(req.Priority, req.Interrupt);
        var message = new SessionMessageRecord
        {
            Id = Guid.NewGuid().ToString("n")[..12],
            ProjectId = target.ProjectId,
            FromSessionId = null,
            FromTitle = "session owner",
            ToSessionId = target.Id,
            Owner = Owner,
            Body = text,
            Priority = priority,
            Interrupt = interrupt
        };
        await _messages.AddAsync(message, ct);
        var delivery = await AgentMessageDispatch.PushAsync(_delivery, target, message, null, ct);
        return Ok(AgentMessageDispatch.AnswerToPerson(message, delivery));
    }

    /// <summary>
    /// "Send now" for a message still waiting for the agent (#261): pushes the stored row into
    /// the running agent as a priority message, interrupting its turn when asked. Without it a
    /// waiting message could only wait for the turn to end or for the agent's next inbox poll.
    /// The row is pushed as it is stored — same id, so the pod, which leaves the ids it typed
    /// out of its end-of-turn take, cannot hand it over a second time.
    /// </summary>
    [HttpPost("{id}/messages/{messageId}/push")]
    public async Task<IActionResult> PushMessage(string id, string messageId, [FromBody] PushAgentMessageRequest? req,
        CancellationToken ct)
    {
        var target = await _svc.GetSessionAsync(Owner, id, ct);
        if (target is null || _messages is null) return NotFound();
        var stored = await _messages.FindMessageAsync(Owner, id, messageId, ct);
        if (stored is null) return NotFound();
        if (stored.DeliveredAt is not null) return Conflict(new { deliveredVia = stored.DeliveredVia });

        var message = new SessionMessageRecord
        {
            Id = stored.Id, ProjectId = stored.ProjectId, FromSessionId = stored.FromSessionId,
            ToSessionId = stored.ToSessionId, Owner = stored.Owner, Body = stored.Body, CreatedAt = stored.CreatedAt,
            Priority = true,
            Interrupt = req?.Interrupt == true
        };
        var fromTitle = stored.FromTitle ?? (stored.FromSessionId is null ? null
            : (await _svc.GetSessionAsync(Owner, stored.FromSessionId, ct))?.Title);
        var delivery = await AgentMessageDispatch.PushAsync(_delivery, target, message, fromTitle, ct);
        if (delivery.Reason == "delivery_changed") return Conflict(new { code = delivery.Reason });
        return Ok(AgentMessageDispatch.AnswerToPerson(message, delivery));
    }

    public record PermissionDecisionBody(string Decision);

    /// <summary>Pending tool-permission requests of the session — polled by the web
    /// terminal so approvals also work in the app, not only via the messengers.</summary>
    [HttpGet("{id}/permissions")]
    public async Task<IActionResult> PendingPermissions(string id, CancellationToken ct)
    {
        if (await _svc.GetSessionAsync(Owner, id, ct) is null) return NotFound();
        var pending = await _permissions.GetPendingRequestsAsync(id, ct);
        return Ok(pending.Select(p => new { id = p.Id, tool = p.Tool, summary = p.Summary }));
    }

    /// <summary>Resolves a pending permission request from the web app. Mirrors the
    /// messenger buttons: allow | allowAlways | deny.</summary>
    [HttpPost("{id}/permissions/{reqId}")]
    public async Task<IActionResult> DecidePermission(string id, string reqId,
        [FromBody] PermissionDecisionBody body, CancellationToken ct)
    {
        if (await _svc.GetSessionAsync(Owner, id, ct) is null) return NotFound();
        if (body.Decision is not ("allow" or "allowAlways" or "deny")) return BadRequest("invalid decision");

        var resolved = await _permissions.ResolveAsync(reqId, body.Decision, id, ct, by: Owner);
        if (resolved is null)
        {
            var existing = await _permissions.GetAsync(reqId, id, ct);
            return existing is null
                ? NotFound()
                : Conflict(new { decision = existing.Decision });
        }
        // Defuse the messenger prompt (if one was posted) so it doesn't look alive.
        if (resolved.Platform is { } platform)
            foreach (var e in _promptEditors.Where(e => e.Platform == platform))
                await e.MarkDecidedAsync(resolved, resolved.Decision!, ct);
        return Ok(new { decision = resolved.Decision });
    }
}
