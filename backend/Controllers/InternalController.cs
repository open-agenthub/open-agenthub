using System.Text;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Library;
using AgentHub.Api.Files;
using AgentHub.Api.Models;
using AgentHub.Api.Browser;
using AgentHub.Api.Notifications;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Usage;
using AgentHub.Api.Ee.Sharing;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

/// <summary>
/// Endpoints called ONLY by the agent pod. No user auth; instead a per-session
/// callback token (header X-Agent-Token) is used.
/// Not routed externally via the ingress; reachable only inside the cluster.
/// </summary>
[ApiController]
[AllowAnonymous]
[Route("internal/sessions/{id}")]
public sealed class InternalController : AgentResponseController
{
    private readonly IProviderSwitchStore? _providerSwitches;
    private readonly ISessionExecutionStore? _executions;
    private readonly ISessionStore _store;
    private readonly ISessionInterruptionStore? _interruptions;
    private readonly IEnumerable<INotifier> _notifiers;
    private readonly ISessionService _svc;
    private readonly PermissionStore _permissions;
    private readonly IEnumerable<IPermissionNotifier> _permNotifiers;
    private readonly IEnumerable<IPermissionPromptEditor> _promptEditors;
    private readonly ISessionMcpPolicyReader _shares;
    private readonly IBrowserService? _browsers;
    private readonly bool _spawnMcpEnabled;
    private readonly ILibraryAccess _library;
    private readonly IAgentCallbackAuthorizer _callbackAuthorizer;
    private readonly IUsageStore? _usage;
    private readonly ISessionMessageStore? _messages;
    private readonly ISessionMessageDelivery? _delivery;
    private readonly IAccountFailover? _accountFailover;
    private readonly IClaudeLoginSync? _loginSync;
    private readonly ISecretRequestStore? _secretRequests;
    private readonly string? _frontendOrigin;
    private readonly ISessionContextClear? _contextClear;
    private readonly ISessionAccessService? _access;
    private readonly ISessionSharingService? _sharing;
    private readonly ISessionModelCatalogs? _modelCatalogs;
    private readonly ChatCompletions? _completions;
    private readonly ICompletionObserver[] _observers;
    private readonly DecisionRequestService? _decisions;
    private readonly RunReports? _runs;
    private readonly RunStops? _stops;
    private readonly RunBlocks? _blocks;
    private readonly AccountNotices? _accountNotices;

    public InternalController(ISessionStore store, IEnumerable<INotifier> notifiers, ISessionService svc,
        PermissionStore permissions, IEnumerable<IPermissionNotifier> permNotifiers,
        IEnumerable<IPermissionPromptEditor> promptEditors, ISessionMcpPolicyReader shares,
        ILibraryAccess library, IBrowserService? browsers = null, bool? spawnMcpEnabled = null,
        IConfiguration? configuration = null, IAgentCallbackAuthorizer? callbackAuthorizer = null,
        IUsageStore? usage = null, ISessionMessageStore? messages = null,
        ISessionMessageDelivery? delivery = null, IAccountFailover? accountFailover = null,
        IClaudeLoginSync? loginSync = null, ISecretRequestStore? secretRequests = null,
        ISessionContextClear? contextClear = null, ISessionAccessService? access = null, ISessionSharingService? sharing = null,
        ISessionModelCatalogs? modelCatalogs = null, ISessionExecutionStore? executions = null, IProviderSwitchStore? providerSwitches = null,
        ISessionInterruptionStore? interruptions = null,
        DecisionRequestService? decisions = null, ChatCompletions? completions = null, RunReports? runs = null,
        AccountNotices? accountNotices = null, ChatDeliveries? deliveries = null, RunBlocks? blocks = null, RunStops? stops = null)
    {
        _accountNotices = accountNotices;
        _deliveries = deliveries;
        _runs = runs;
        _stops = stops;
        _blocks = blocks;
        _interruptions = interruptions;
        _observers = notifiers.OfType<ICompletionObserver>().Where(o => o.Enabled).OrderBy(o => o is SharedChatRelay).ToArray();
        _completions = _observers.Length > 0 ? completions : null;
        _decisions = decisions;
        _providerSwitches = providerSwitches;
        _executions = executions;
        _modelCatalogs = modelCatalogs;
        _contextClear = contextClear;
        _access = access;
        _sharing = sharing;
        _loginSync = loginSync;
        _secretRequests = secretRequests;
        _frontendOrigin = configuration?["FrontendOrigin"]?.TrimEnd('/');
        _store = store; _notifiers = notifiers; _svc = svc;
        _permissions = permissions; _permNotifiers = permNotifiers; _promptEditors = promptEditors; _shares = shares;
        _library = library;
        _browsers = browsers;
        _usage = usage;
        _messages = messages;
        _delivery = delivery;
        _accountFailover = accountFailover;
        _callbackAuthorizer = callbackAuthorizer ?? new AgentCallbackAuthorizer(store);
        _spawnMcpEnabled = spawnMcpEnabled
            ?? configuration?.GetValue("AgentHub:SpawnMcpEnabled", true)
            ?? true;
    }

    private readonly ChatDeliveries? _deliveries;

    private SharedChatRelay? SharedQuestions => _notifiers.OfType<SharedChatRelay>().FirstOrDefault();

    private async Task NotifyAllAsync(SessionRecord rec, string ev, string message, CancellationToken ct, bool skipChat = false, Guid? ordinary = null, AgentDialog.Identity? dialog = null, Guid? signalQuestion = null)
    {
        var question = ordinary is { } id ? new SharedChatRelay.Prompt(id, dialog) : null;
        // Now, not at the delivery: a prompt that comes in between is not answered by this.
        var prompts = _completions is null ? null : await _completions.PromptsAsync(rec.Id, ct);
        // Each chat on its own: one slow platform (e.g. Telegram's ~1 msg/s chunk pacing) must not delay the others
        // or the agent hook's POST. Every notifier catches its own failures internally.
        async Task NotifyAsync(INotifier notifier, CancellationToken token)
        {
            if (question is not null && notifier is AgentHub.Api.Chat.Telegram.TelegramNotifier telegram)
            {
                await telegram.NotifyAsync(rec, ev, message, token, question.RecordAsync, prompts);
                await SharedQuestions!.AskAsync(rec, message, question);
            }
            else if (signalQuestion is not null && notifier is AgentHub.Api.Chat.Signal.SignalNotifier signal)
                await signal.NotifyAsync(rec, ev, message, token, null, signalQuestion);
            else if (prompts is not null && notifier is ICompletionObserver chat) await chat.NotifyAsync(rec, ev, message, prompts, token);
            else await notifier.NotifyAsync(rec, ev, message, token);
        }
        var notifiers = _notifiers.Where(n => n is not SharedChatRelay && (!skipChat || n is not ICompletionObserver)).ToList();
        await Task.WhenAll(notifiers.Select(n =>
            _deliveries?.Enqueue(rec.Id, n.GetType().Name, token => NotifyAsync(n, token)) == true ? Task.CompletedTask : NotifyAsync(n, ct)));
        // The copies name the owner's Telegram messages, so they follow those.
        if (question is not null && !notifiers.Any(n => n is AgentHub.Api.Chat.Telegram.TelegramNotifier))
            await SharedQuestions!.AskAsync(rec, message, question);
        if (!skipChat && SharedQuestions is { } relay)
            await relay.NotifyAsync(rec, ev, message, ct);
    }


    [HttpPost("context-clear")]
    public async Task<ActionResult<ContextClearOutcome>> ClearContext(string id,
        [FromBody] ContextClearRequest request, CancellationToken ct)
    {
        var record = await AuthAsync(id, ct);
        if (record is null) return Unauthorized();
        var session = await _svc.GetSessionAsync(record.Owner, record.Id, ct);
        if (session is null) return NotFound();
        if (_contextClear is null) return StatusCode(StatusCodes.Status503ServiceUnavailable);
        try { return Accepted(await _contextClear.ScheduleAsync(session, request, ct)); }
        catch (ArgumentException error) { return BadRequest(error.Message); }
        catch (InvalidOperationException error) { return Conflict(error.Message); }
        catch (Exception error) when (error is HttpRequestException or TaskCanceledException)
        { return StatusCode(StatusCodes.Status502BadGateway, "context_clear_unavailable"); }
    }

    private async Task CompleteAsync(SessionRecord session, string outcome, string? summary, string? reason, CancellationToken ct, ChatCompletions.Report report = default)
    {
        if (_completions is null) return;
        foreach (var (platform, text) in await CompletionNoticesAsync(session, outcome, summary, reason, ct))
            await _completions.QueueAsync(session, platform, text, ct, report);
    }

    private async Task<IReadOnlyList<(string Platform, string Text)>> CompletionNoticesAsync(SessionRecord session, string outcome, string? summary, string? reason, CancellationToken ct)
    {
        // Mask before taking a line or clipping. Otherwise a truncated secret no longer matches.
        string title;
        try
        {
            title = await _svc.MaskSessionSecretsAsync(session.Id, session.Title, ct);
            if (reason is not null) reason = await _svc.MaskSessionSecretsAsync(session.Id, reason, ct);
            if (summary is not null) summary = await _svc.MaskSessionSecretsAsync(session.Id, summary, ct);
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            // A missing secret store must not turn a failed run into silence or publish unmasked text.
            title = "";
            reason = summary = null;
        }
        var link = string.IsNullOrEmpty(_frontendOrigin) ? null : $"{_frontendOrigin}/s/{session.Id}";
        var text = string.Join("\n", new[]
        {
            $"{ChatFormatting.SessionLabel(session.Id, ChatTitle.Prepared(title))} — {outcome}",
            ChatCompletions.Line(reason), ChatCompletions.Line(summary), link
        }.Where(line => !string.IsNullOrWhiteSpace(line)));
        return _observers.Select(observer => (observer.Platform, text)).ToList();
    }

    /// <summary>The session agent's report that a run starts or has ended.</summary>
    /// <param name="Summary">What an unattended run answered, when its transcript ends with the skill reminder's
    /// turn and its last text is no longer that (#1090). Older runtimes do not send it.</param>
    public record StatusBody(string Status, string? Reason = null, bool? HasTranscript = null, string? Summary = null, string? StopId = null);
    /// <summary>A hook's "the agent waits" notification, relayed to the chat bridges.</summary>
    /// <param name="Message">What the relays post.</param>
    /// <param name="Event">The relay event, "question" for every hook today.</param>
    /// <param name="Idle">The turn ended without a question of its own (Claude Code's
    /// <c>idle_prompt</c>, the Codex and OpenCode turn ends), so it does not mark the session pending.</param>
    /// <param name="Earlier">The answer the same turn gave before <paramref name="Message"/>, not yet relayed (#1090).</param>
    /// <param name="Continued">The turn already reported an answer, and <paramref name="Message"/> comes on top of it (#1105).</param>
    /// <param name="Turn">Names the turn, the same in every report of it. Runtimes without it have no additions.</param>
    /// <param name="Waiting">The prompts that had not started when the turn ended (<see cref="ChatPromptKey"/>, #1121).</param>
    /// <param name="Started">Of the prompts whose text the agent does not show while they wait, those that have started.</param>
    /// <param name="Failed"><paramref name="Message"/> is the CLI's report of a failed model call.</param>
    public record NotifyBody(string Message, string? Event, bool? Idle = null, bool SingleReply = false, int? QuestionNumber = null, string? Earlier = null,
        bool Continued = false, bool Failed = false, string? Turn = null, string[]? Waiting = null,
        string[]? Started = null);

    [HttpGet("commit-trailer"), ResponseCache(NoStore = true)]
    public async Task<IActionResult> CommitTrailer(string id, [FromServices] SessionDefaultsStore defaults, CancellationToken ct)
    {
        var session = await AuthAsync(id, ct);
        if (session is null) return Unauthorized();
        var policy = await defaults.TrailerAsync(session.Owner, ct);
        return Content(policy.Resolve(session.CommitTrailer) ? "1" : "0");
    }

    private async Task<SessionRecord?> AuthAsync(string id, CancellationToken ct)
    {
        return await _callbackAuthorizer.AuthorizeAsync(Request, id, ct);
    }

    private async Task<string?> ReadProviderCredentialBodyAsync(CancellationToken ct)
    {
        if (Request.ContentLength is > ProviderCredentialValidator.MaxBytes)
            return null;

        var buffer = new byte[ProviderCredentialValidator.MaxBytes + 1];
        var total = 0;
        while (total < buffer.Length)
        {
            var read = await Request.Body.ReadAsync(buffer.AsMemory(total, buffer.Length - total), ct);
            if (read == 0) break;
            total += read;
        }
        return total > ProviderCredentialValidator.MaxBytes ? null : Encoding.UTF8.GetString(buffer, 0, total);
    }

    [HttpPost("status")]
    public async Task<IActionResult> Status(string id, [FromBody] StatusBody body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (rec.Mode == SessionMode.Scheduled && _runs is not null) return await RunStatusAsync(rec, body, _runs, ct);

        if (body.StopId is not null)
        {
            if (_stops is null || body.Status != SessionStatus.Succeeded || Uid("X-Agent-Launch") is not { } launch)
                return NoContent();
            var stop = rec.RunStop is { } pending && pending.Id == body.StopId && pending.Launch == launch ? pending : null;
            var confirmed = await _stops.FinishAsync(rec, launch, stop, ct);
            if (confirmed is null) return NoContent();
            if (!confirmed.Value) body = body with { StopId = null };
        }
        else await _store.UpdateStatusAsync(id, body.Status, ct);
        if (body.Status == "Running" && _completions is not null)
            await _completions.ResetAsync(id, true, ct);
        if (body.Status is "Succeeded" or "Failed")
        {
            // The agent ended on its own, which is the one end the interruption recovery must
            // never undo (docs/session-interruption-recovery.md).
            if (_interruptions is not null) await _interruptions.DeleteAsync(id, ct);
            await _store.SetQuestionPendingAsync(id, false, ct);
            await _store.SetQuestionDialogAsync(id, false, null, ct);
            if (_browsers is not null) await _browsers.StopAsync(id, ct);
            var unattended = _completions is not null && rec.Mode != SessionMode.Interactive;
            if (unattended)
            {
                foreach (var (platform, text) in await FinalNoticesAsync(rec, body, ct))
                    await _completions!.QueueAsync(rec, platform, text, ct, new(Failed: body.Status == "Failed"));
            }
            await NotifyAllAsync(rec, body.Status == "Succeeded" ? "finished" : "failed",
                body.StopId is not null ? $"Stopped by {rec.RunStop!.Person}" :
                body.Status == "Succeeded" ? "Task completed." : "Session failed.", ct, skipChat: unattended);
        }
        return NoContent();
    }

    /// <summary>A scheduled session's report changes only the run it comes from (#974).</summary>
    private async Task<IActionResult> RunStatusAsync(SessionRecord rec, StatusBody body, RunReports runs, CancellationToken ct)
    {
        var ends = body.Status is "Succeeded" or "Failed";
        if (body.StopId is not null && (body.Status != SessionStatus.Succeeded ||
            rec.RunStop is not { } stop || stop.Id != body.StopId || stop.Launch != Run || stop.Pod != PodUid))
            body = body with { StopId = null };
        // Whatever the agent's exit code says: its task was not done.
        var blocked = body.StopId is null && ends && Run is { } reporting && _blocks is not null ? await _blocks.GetAsync(rec.Id, reporting, ct) : null;
        if (blocked is not null) body = body with { Status = "Failed", Reason = blocked };
        // The runtime then ends with an error code, so that the Job counts as failed as well.
        IActionResult Answer() => blocked is null ? NoContent() : Ok(new { status = "Failed" });
        var notices = _completions is null ? null : ends ? await FinalNoticesAsync(rec, body, ct) : [];
        bool applied;
        try { applied = await runs.ApplyAsync(rec, Run, new(body.Status, notices, _interruptions is not null, blocked, body.StopId), ct); }
        catch (Exception e) when (ClusterSilent(e, ct)) { return StatusCode(StatusCodes.Status503ServiceUnavailable); }
        if (!applied || !ends) return Answer();
        // The end is stored, and a repeated report changes nothing. A pod that stops waiting for the answer
        // must therefore not take these with it.
        // Only this pod's own browser. By now the next run, or another pod of this one, can have started another; without
        // both IDs it is left to the reconciler.
        if (_browsers is not null && Run is { } job && PodUid is { } pod
            && await _browsers.RunLeaseAsync(rec.Id, new(job, pod), CancellationToken.None) is { } lease)
            await _browsers.StopLeaseAsync(rec.Id, lease.LeaseId, CancellationToken.None);
        await NotifyAllAsync(rec, body.Status == "Succeeded" ? "finished" : "failed",
            body.StopId is not null ? $"Stopped by {rec.RunStop!.Person}" :
            body.Status == "Succeeded" ? "Task completed." : blocked ?? "Session failed.", CancellationToken.None, skipChat: _completions is not null);
        return Answer();
    }

    private async Task<IReadOnlyList<(string Platform, string Text)>> FinalNoticesAsync(SessionRecord rec, StatusBody body, CancellationToken ct)
    {
        if (body.StopId is not null && rec.RunStop is { } stop)
            return await CompletionNoticesAsync(rec, $"Stopped by {stop.Person}", null, null, ct);
        if (body.Status == "Succeeded" && !string.IsNullOrWhiteSpace(body.Summary))
            return await CompletionNoticesAsync(rec, "done", body.Summary, null, ct);
        // Only a blocked run fails with an answer of its own.
        if (body.Reason?.StartsWith(RunBlocks.Prefix, StringComparison.Ordinal) == true && !string.IsNullOrWhiteSpace(body.Summary))
            return await CompletionNoticesAsync(rec, "failed", body.Summary, body.Reason, ct);
        var transcript = body.HasTranscript == false ? null
            : rec.ExecutionGeneration > 0 && _executions is not null
                ? (await _executions.SnapshotAsync(rec.Owner, rec.Id, rec.ExecutionGeneration, ct))?.Transcript
                : await _store.GetTranscriptAsync(rec.Id, ct);
        var last = NativeTranscript.Parse(transcript).Select(entry => entry.ForWorkspace())
            .LastOrDefault(e => e.Role is "assistant" or "user" or "boundary");
        return await CompletionNoticesAsync(rec, body.Status == "Succeeded" ? "done" : "failed",
            last?.Role == "assistant" ? last.Text : null,
            body.Status == "Failed" ? body.Reason ?? rec.FailureReason ?? "Agent exited unsuccessfully." : null, ct);
    }

    // Which run the pod says it is. No credential: the token is, and it is the same for every run.
    private string? Run => Uid("X-Agent-Run");
    private string? PodUid => Uid("X-Agent-Pod");
    private string? Uid(string header) => Request.Headers.TryGetValue(header, out var value) && value.ToString() is { Length: > 0 and <= 64 } uid ? uid : null;

    // What OtherRunAsync decided for this request.
    private RunReports.Entry _run;

    private static bool ClusterSilent(Exception e, CancellationToken ct) =>
        e is RunUnsettledException or k8s.Autorest.HttpOperationException or HttpRequestException || e is OperationCanceledException && !ct.IsCancellationRequested;

    /// <summary>For what a run reports besides its status: null when it may go on, else the answer.</summary>
    private async Task<IActionResult?> OtherRunAsync(SessionRecord rec, CancellationToken ct)
    {
        if (rec.Mode != SessionMode.Scheduled || _runs is null) return null;
        try
        {
            _run = await _runs.EnterAsync(rec.Id, Run, _completions is not null, ct);
            return _run.Counts ? null : NoContent();
        }
        catch (Exception e) when (ClusterSilent(e, ct)) { return StatusCode(StatusCodes.Status503ServiceUnavailable); }
    }

    [HttpPost("turn-started")]
    public async Task<IActionResult> TurnStarted(string id, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (await OtherRunAsync(rec, ct) is { } other) return other;
        if (_completions is not null) await _completions.ResetAsync(id, false, ct);
        await _store.RecordTurnAsync(id, ct);
        // A reply can start another turn without reattaching the terminal. The old question
        // would otherwise keep overriding live activity until the next socket connection. What
        // the agent still waits for, a secret or a decision, stays (SessionQuestionFlag).
        if (SharedQuestions is { } relay) await relay.RetireAsync(rec, ct);
        await _svc.ClearQuestionAsync(rec.Owner, id, ct);
        return NoContent();
    }

    /// <summary>Called by the Claude Code notification hook when the agent is waiting or asks a question.</summary>
    [HttpPost("notify")]
    public async Task<IActionResult> Notify(string id, [FromBody] NotifyBody body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (await OtherRunAsync(rec, ct) is { } other) return other;

        var stop = body.Event == "turn-ended";
        if (stop) await _store.RecordTurnAsync(id, ct);
        // The end of a turn for the CLIs that report it only here, or a question. Sent once for each.
        else await _store.TouchActivityAsync(id, ct);
        var completion = rec.Mode == SessionMode.Interactive && _completions is not null && (stop || body.Idle == true || rec.Agent == AgentKind.Cursor)
            && await _completions.TrackedAsync(id, ct);
        if (completion)
            await CompleteAsync(rec, body.Failed ? "stopped with an error" : body.Message.TrimEnd() is [.., '?' or '？'] ? "waiting for you" : "done",
                body.Message, null, ct, new(body.Turn is { Length: > 0 and <= 64 } turn ? turn : null, body.Continued,
                    ChatPromptKey.Clean(body.Waiting), ChatPromptKey.Clean(body.Started), body.Failed));
        // Claude Stop is an early signal for chat input only. Its later idle notification
        // still reaches the other integrations and opens threads for ordinary web turns.
        if (stop) return NoContent();

        // An idle notification still opens the chat thread (the relays create one only on a
        // "question"), but it asks nothing: pending, it put "waiting on you" on every idle Claude
        // session in agents_list, the sidebar and the Workspace until the next prompt (#343).
        Guid? ordinary = null, signalQuestion = null;
        if (body.Idle != true)
        {
            if (rec.Agent != AgentKind.Cursor && (body.Event ?? "question") == "question" && SharedQuestions?.Enabled == true)
                ordinary = Guid.NewGuid();
            // The owner can get questions on Signal even when there are no shared copies.
            if ((body.Event ?? "question") == "question" && _notifiers.OfType<AgentHub.Api.Chat.Signal.SignalNotifier>().Any(n => n.Enabled))
                signalQuestion = ordinary ?? Guid.NewGuid();
            if (rec.Mode == SessionMode.Scheduled && _runs is not null)
            {
                if (!await _runs.AskAsync(id, _run, ct, ordinary ?? signalQuestion)) return NoContent();
            }
            else if ((ordinary ?? signalQuestion) is { } key) await _store.AskAsync(id, key, ct);
            else await _store.SetQuestionPendingAsync(id, true, ct);
        }
        // Codex's and Cursor's turn hooks send the agent's last message, which may quote a secret
        // the agent just read; the relays post it to a chat that outlives the session.
        var message = string.IsNullOrWhiteSpace(body.Message)
            ? "The agent is waiting for your reply."
            : ChatFormatting.ShortenAnswer(await _svc.MaskSessionSecretsAsync(id, body.Message, ct));
        if (!string.IsNullOrWhiteSpace(body.Earlier))
            message = ChatFormatting.WithEarlier(await _svc.MaskSessionSecretsAsync(id, body.Earlier, ct), message);
        await NotifyAllAsync(rec, body.Event ?? "question", message, ct, skipChat: completion,
                ordinary: ordinary, signalQuestion: signalQuestion, dialog: rec.Agent == AgentKind.Claude && body.SingleReply &&
                    body.QuestionNumber is > 0 && Request.Headers["X-Agent-Launch"].ToString() is { Length: > 0 and <= 128 } launch
                    ? new(launch, body.QuestionNumber.Value) : null);
        // Cursor reports a turn end without the idle flag. Let the owner's hook finish
        // first, since it only waits three seconds for all of its notifications.
        if ((body.Idle == true || rec.Agent == AgentKind.Cursor) && rec.Mode == SessionMode.Interactive &&
            !string.IsNullOrWhiteSpace(body.Message))
            foreach (var relay in _notifiers.OfType<SharedChatRelay>())
                await relay.CompleteAsync(rec, message, ct);
        return NoContent();
    }

    public record ModelReport(string? Model);

    public record McpReport(RuntimeMcpProblem[] Servers);

    [HttpPost("mcp-report")]
    [RequestSizeLimit(32768)]
    public async Task<IActionResult> ReportMcp(string id, [FromBody] McpReport body, CancellationToken ct)
    {
        if (await AuthAsync(id, ct) is not { } session) return Unauthorized();
        if (body.Servers is not { Length: > 0 and <= 50 } || body.Servers.Any(p =>
            string.IsNullOrEmpty(p?.Name) || p.Name.EnumerateRunes().Count() > 64 ||
            p.Name.Any(Unprintable) ||
            p.Reason is not ("name" or "shape" or "fields" or "both" or "transport" or "empty" or "variable" or
                "header" or "token" or "url" or "input" or "other" or "approval" or "renamed" or "beside") ||
            new[] { p.As, p.Other }.Any(name => p.Reason == "renamed"
                ? string.IsNullOrEmpty(name) || name.EnumerateRunes().Count() > 64 || name.Any(Unprintable)
                : name is not null))) return BadRequest();
        if (session.Mode == SessionMode.Scheduled)
        {
            if (_runs is null || Run is null) return NoContent();
            if (await OtherRunAsync(session, ct) is { } other) return other;
            if (_run.Unrecorded) return NoContent();
        }
        var launch = Request.Headers["X-Agent-Launch"].ToString();
        if (session.Mode != SessionMode.Scheduled && !Guid.TryParseExact(launch, "N", out _)) return NoContent();
        await _store.SetRuntimeMcpProblemsAsync(id, session.CallbackToken, _run.Recorded, launch, body.Servers, ct);
        return NoContent();
    }

    public record RuntimeNoticeReport(string[]? Notices);

    /// <summary>What a person should know about this start, as words the web app has a sentence for. Each report replaces the one before.</summary>
    [HttpPost("runtime-notices")]
    [RequestSizeLimit(1024)]
    public async Task<IActionResult> ReportNotices(string id, [FromBody] RuntimeNoticeReport body, CancellationToken ct)
    {
        if (await AuthAsync(id, ct) is not { } session) return Unauthorized();
        if (body.Notices is not { Length: <= 5 } || body.Notices.Any(n => n is not ("extension-missing" or "setup-token-refused"))) return BadRequest();
        if (session.Mode == SessionMode.Scheduled)
        {
            if (_runs is null || Run is null) return NoContent();
            if (await OtherRunAsync(session, ct) is { } other) return other;
            if (_run.Unrecorded) return NoContent();
        }
        var launch = Request.Headers["X-Agent-Launch"].ToString();
        if (session.Mode != SessionMode.Scheduled && !Guid.TryParseExact(launch, "N", out _)) return NoContent();
        await _store.SetRuntimeNoticesAsync(id, session.CallbackToken, _run.Recorded, launch, body.Notices, ct);
        return NoContent();
    }

    /// <summary>Whether and how the runtime left the repository's agent settings out (docs/project-agent-settings.md).
    /// Names of files only. An empty report says that there was nothing to leave out.</summary>
    [HttpPost("repository-settings-report")]
    [RequestSizeLimit(65536)]
    public async Task<IActionResult> ReportRepositorySettings(string id, [FromBody] RepositorySettingsReport body, CancellationToken ct)
    {
        if (await AuthAsync(id, ct) is not { } session) return Unauthorized();
        if (new[] { body.LeftOut, body.Present, body.Own, body.NotAllowed ?? [], body.SetAside ?? [] }.Any(files => files is not { Length: <= 50 } || files.Any(file =>
            string.IsNullOrEmpty(file) || file.EnumerateRunes().Count() > 200 || file.Any(Unprintable)))) return BadRequest();
        if (session.Mode == SessionMode.Scheduled)
        {
            if (_runs is null || Run is null) return NoContent();
            if (await OtherRunAsync(session, ct) is { } other) return other;
            if (_run.Unrecorded) return NoContent();
        }
        var launch = Request.Headers["X-Agent-Launch"].ToString();
        if (session.Mode != SessionMode.Scheduled && !Guid.TryParseExact(launch, "N", out _)) return NoContent();
        await _store.SetRepositorySettingsReportAsync(id, session.CallbackToken, _run.Recorded, launch, body, ct);
        return NoContent();
    }

    private static bool Unprintable(char c) => char.IsControl(c) || c is '\u061c' or '\u200e' or '\u200f' or
        >= '\u2028' and <= '\u202e' or >= '\u2066' and <= '\u2069';

    [HttpPost("reported-model")]
    [RequestSizeLimit(1024)]
    public async Task<IActionResult> ReportModel(string id, [FromBody] ModelReport body, CancellationToken ct)
    {
        if (await AuthAsync(id, ct) is not { } session) return Unauthorized();
        if (body.Model is { } model && !ModelCatalogSanitizer.IsModelId(model)) return BadRequest();
        if (session.Mode == SessionMode.Scheduled)
        {
            if (_runs is null || Run is null) return NoContent();
            if (await OtherRunAsync(session, ct) is { } other) return other;
            if (_run.Unrecorded) return NoContent();
        }
        var launch = Request.Headers["X-Agent-Launch"].ToString();
        if (session.Mode != SessionMode.Scheduled && !Guid.TryParseExact(launch, "N", out _)) return NoContent();
        await _store.SetReportedModelAsync(id, session.CallbackToken, _run.Recorded, launch, body.Model, ct);
        return NoContent();
    }

    public record AgentStateBody(string? State, JsonElement? Memory = null, bool FirstTurn = false);

    // Activity prevents deletion during a turn. An optional counter must never invalidate that signal.
    private static AgentMemory? ReadMemory(JsonElement? element)
    {
        if (element is not { ValueKind: JsonValueKind.Object } data) return null;
        foreach (var field in data.EnumerateObject())
            if (field.Value.ValueKind != JsonValueKind.Number || !field.Value.TryGetInt64(out var value) || value < 0)
                return null;
        var sample = data.Deserialize<AgentMemory>(JsonSerializerOptions.Web);
        return sample?.Current is null ? null : sample;
    }

    /// <summary>
    /// What the agent is doing, as the Workspace shows it (docs/session-expiry.md). The pod sends <c>working</c>
    /// every <see cref="SessionActivity.ReportInterval"/> for as long as it does, and <c>waiting</c> or
    /// <c>idle</c> once when that ends. Each counts as activity at the time it arrives.
    /// </summary>
    [HttpPost("agent-state")]
    [RequestSizeLimit(1024)]
    public async Task<IActionResult> AgentState(string id, [FromBody] AgentStateBody body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (body.State is not ("working" or "waiting" or "idle")) return BadRequest();
        await _store.SetAgentWorkingAsync(id, rec.CallbackToken, ct, ReadMemory(body.Memory), Request.Headers["X-Agent-Launch"].ToString(), body.FirstTurn);
        return NoContent();
    }

    public record TerminalApprovalBody(Guid WaitId, bool Open);

    // All the hub needs is that someone must return to the terminal. The command stays there.
    [HttpPost("terminal-approval")]
    [RequestSizeLimit(1024)]
    public async Task<IActionResult> TerminalApproval(string id, [FromBody] TerminalApprovalBody body, CancellationToken ct)
    {
        if (await AuthAsync(id, ct) is not { } session) return Unauthorized();
        if (body.WaitId == Guid.Empty) return BadRequest();
        await _store.SetTerminalApprovalAsync(id, session.Owner, body.WaitId, body.Open, ct);
        return NoContent();
    }

    /// <summary>Whether a question dialog is open in the agent CLI, and its question (#361).</summary>
    public record QuestionStateBody(bool Open, string? Title);

    /// <summary>The longest question the session list carries for the sidebar's tooltip.</summary>
    public const int MaxQuestionTitle = 200;

    /// <summary>
    /// Called by the session agent when a question dialog opens or closes (#361). Apart from
    /// <c>notify</c>, which sets questionPending: that one also means "your turn", and a terminal
    /// that attaches clears it while the dialog is still open.
    /// </summary>
    [HttpPost("question-state")]
    public async Task<IActionResult> QuestionState(string id, [FromBody] QuestionStateBody body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (await OtherRunAsync(rec, ct) is { } other) return other;

        string? title = null;
        if (body.Open)
        {
            // The pod already masks it; the hub does not rely on that for a text every viewer of
            // the session list reads, and bounds it so a pod cannot grow every list response.
            // Masked before it is cut to length: a secret cut in half no longer matches the mask.
            // The generous first cut only bounds the masking work; whatever it splits lies far
            // past the length kept.
            var raw = body.Title ?? "";
            if (raw.Length > MaxQuestionTitle * 20) raw = raw[..(MaxQuestionTitle * 20)];
            // One line of plain text: an escape sequence or a tab from the CLI's input has no
            // place in a tooltip, and a terminal that renders the session list would execute it.
            raw = string.Join(' ', raw.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)
                .Select(word => new string(word.Where(character => !char.IsControl(character)).ToArray()))
                .Where(word => word.Length > 0));
            title = await _svc.MaskSessionSecretsAsync(id, raw, ct);
            if (title.Length > MaxQuestionTitle)
            {
                title = title[..(MaxQuestionTitle - 1)];
                if (char.IsHighSurrogate(title[^1])) title = title[..^1];
                title = title.TrimEnd() + "…";
            }
        }
        await _store.SetQuestionDialogAsync(id, body.Open, title, ct);
        if (!body.Open && SharedQuestions is { } relay) await relay.RetireAsync(rec, ct);
        return NoContent();
    }

    public record ResourcesBody(double CpuSeconds, long MemoryBytes, long RxBytes, long TxBytes);

    /// <summary>
    /// Periodic pod resource snapshot (cgroup CPU/memory, /proc/net/dev counters), posted by
    /// the session agent alongside its persistence heartbeat. Feeds the Usage dashboard.
    /// </summary>
    [HttpPost("resources")]
    public async Task<IActionResult> Resources(string id, [FromBody] ResourcesBody body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (_usage is null) return NoContent();

        var sample = new SessionResourceSample(body.CpuSeconds, body.MemoryBytes, body.RxBytes, body.TxBytes);
        if (!sample.IsValid) return BadRequest();
        await _usage.AddResourceSampleAsync(id, rec.Owner, sample, ct);
        return NoContent();
    }

    /// <summary>
    /// The models the pod's CLI listed for the session's account, pushed once after start (#461,
    /// docs/design/model-discovery.md). Filed under the account the session record says the pod
    /// runs on, never one the pod names, and rebuilt from known fields before it is stored.
    /// </summary>
    [HttpPost("models")]
    public async Task<IActionResult> ReportModels(string id, [FromBody] ModelCatalog body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (_modelCatalogs is null) return NoContent();
        await _modelCatalogs.RecordAsync(rec, ModelCatalogSanitizer.Clean(body), ct);
        return NoContent();
    }

    /// <summary>
    /// Cumulative token usage the session agent read from the CLI's own files — Codex's rollouts,
    /// OpenCode's database, OpenClaw's session files (docs/usage-tracking.md). Who pays is taken
    /// from the session record, never from the pod, so a report cannot move API spend out of the
    /// budget. Claude reports through OpenTelemetry instead (<see cref="OtelController"/>).
    /// </summary>
    [HttpPost("usage")]
    public async Task<IActionResult> Usage(string id, [FromBody] AgentUsageReport body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (_usage is null) return NoContent();
        if (!body.IsValid) return BadRequest();
        // Claude's tokens already arrive over OTLP; a second source would count them twice.
        if (rec.Agent == AgentKind.Claude) return NoContent();

        if (_usage is IExecutionUsageStore executions)
            await executions.AddReportedExecutionUsageAsync(id, rec.Owner, rec.ExecutionGeneration,
                rec.Agent.ToString().ToLowerInvariant(), UsageBilling.Classify(rec.AuthMode.ToString(), null), body, ct);
        else await _usage.AddReportedUsageAsync(id, rec.Owner, rec.Agent.ToString().ToLowerInvariant(),
            UsageBilling.Classify(rec.AuthMode.ToString(), null), body, ct);
        return NoContent();
    }

    /// <summary>
    /// The pod reports that its provider account hit a usage limit — Claude's mod read the
    /// rate-limit windows, or the session agent matched the CLI's own notice. The hub marks the
    /// account and, where it can, moves the session to another one (docs/account-limits.md).
    /// The answer says what happened so the pod can log it; nothing in it is acted on there.
    /// </summary>
    [HttpPost("account-exhausted")]
    public async Task<IActionResult> AccountExhausted(string id, [FromBody] AccountExhaustedReport body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (body.Source is not ("mod" or "output")) return BadRequest("source must be mod or output");
        if (_accountFailover is null) return Ok(new AccountFailoverOutcome(null, null, AccountFailoverOutcome.Ignored));
        // The line is only an explanation. Without it the limit itself is still handled.
        string? detail;
        try { detail = string.IsNullOrWhiteSpace(body.Detail) ? null : await _svc.MaskSessionSecretsAsync(id, body.Detail, ct); }
        catch (Exception) when (!ct.IsCancellationRequested) { detail = null; }
        return Ok(await _accountFailover.HandleAsync(rec, body with { Detail = detail }, ct));
    }

    /// <summary>Claude refused the setup token this session runs on. The account is marked and nobody is moved: a broken
    /// account must stay visible (docs/claude-setup-token.md).</summary>
    [HttpPost("setup-token-refused")]
    [RequestSizeLimit(1024)]
    public async Task<IActionResult> SetupTokenRefused(string id, [FromBody] SetupTokenRefusedReport body, CancellationToken ct)
    {
        if (await AuthAsync(id, ct) is not { } rec) return Unauthorized();
        if (body.Fingerprint is not { Length: 64 }) return BadRequest();
        if (await _svc.MarkSetupTokenRefusedAsync(rec, body.Fingerprint, ct) is { } label && _accountNotices is not null)
            await _accountNotices.TellRefusedAsync(KubernetesSessionService.ProviderSecretName(rec.Owner, AgentKind.Claude),
                (rec.CredentialId ?? rec.ResolvedCredentialId)!,
                $"Claude no longer accepts the setup token \"{label}\". Replace it in the settings, or switch the session to another account.", ct, rec);
        return NoContent();
    }

    /// <summary>Persists a subscription credential file uploaded by the matching provider agent.</summary>
    [HttpPut("{agent}-credentials")]
    public async Task<IActionResult> ProviderCredentials(string id, string agent, CancellationToken ct)
    {
        if (!Enum.TryParse<AgentKind>(agent, ignoreCase: true, out var parsedAgent) ||
            parsedAgent is not AgentKind.Claude and not AgentKind.Codex and not AgentKind.Cursor
                and not AgentKind.OpenClaw and not AgentKind.OpenCode)
            return BadRequest();

        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (rec.Agent != parsedAgent || rec.AuthMode != AgentAuthMode.Subscription) return Conflict();

        var json = await ReadProviderCredentialBodyAsync(ct);
        if (json is null || !ProviderCredentialValidator.Validate(parsedAgent, json)) return BadRequest();

        // The Claude watcher sends who the login belongs to in a header, since its file does not
        // say; the other providers' files carry it themselves. Display only, never authorised on.
        var identity = ProviderAccountIdentityReader.FromHeader(Request.Headers[ProviderAccountIdentityReader.HeaderName])
            ?? ProviderAccountIdentityReader.FromFile(parsedAgent, json);
        var accountId = await _svc.StoreProviderLoginAsync(rec.Owner, parsedAgent, json, identity, rec.CredentialId, ct);
        // A login that turned out to be a different account than the one mounted, or the first
        // login of a session that had none, re-points the session so later rotations land there.
        if (accountId is not null && accountId != rec.CredentialId)
            await _store.SetCredentialIdAsync(rec.Id, accountId, ct);
        // Not awaited: the pod's watcher is waiting on this answer, and handing a login to the
        // account's other pods can take each of them up to the push timeout.
        if (accountId is not null && _loginSync is not null)
            _ = _loginSync.SyncAfterWritebackAsync(rec, accountId, System.Text.Encoding.UTF8.GetBytes(json), CancellationToken.None);
        return NoContent();
    }

    /// <summary>
    /// Receives the terminal scrollback and stores it in Postgres so transcripts
    /// are available even without S3 (uploaded periodically and on exit).
    /// </summary>
    [HttpPut("scrollback")]
    public async Task<IActionResult> Scrollback(string id, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();

        using var reader = new StreamReader(Request.Body);
        var text = await reader.ReadToEndAsync(ct);
        if (text.Length > ScrollbackLimits.MaxChars) text = text[^ScrollbackLimits.MaxChars..];
        if (rec.ExecutionGeneration > 0 && _executions is { } executions)
            await executions.SaveScrollbackAsync(rec.Owner, id, rec.ExecutionGeneration, text, ct);
        else await _store.SetScrollbackAsync(id, text, ct);
        return NoContent();
    }

    /// <summary>
    /// Receives the provider's own transcript file (JSONL) and keeps its capped tail in
    /// Postgres; the whole file goes to S3 through a presigned URL. The role-based conversation
    /// the web app, the remote API and the MCP tools show is read from this, not from the
    /// scrollback — see docs/transcripts.md.
    /// </summary>
    [HttpPut("transcript")]
    public async Task<IActionResult> Transcript(string id, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();

        using var reader = new StreamReader(Request.Body);
        var text = await reader.ReadToEndAsync(ct);
        var bounded = NativeTranscript.TrimToLineCap(text, Math.Min(ScrollbackLimits.MaxChars, PostgresSessionExecutionStore.MaxHistoryChars));
        if (rec.ExecutionGeneration > 0 && _executions is { } executions)
            await executions.SaveTranscriptAsync(rec.Owner, id, rec.ExecutionGeneration, bounded, ct);
        else await _store.SetTranscriptAsync(id, bounded, ct);
        return NoContent();
    }

    /// <summary>
    /// Hands the stored scrollback back to a restarting agent. A resumed session runs in a
    /// fresh pod with an empty buffer, so without this everything said before the resume is
    /// missing from the replay every client gets on connect. Raw on purpose: the agent replays
    /// these bytes into a terminal and persists them again as its own scrollback, so anything
    /// stripped here is stripped from the history for good.
    /// </summary>
    [HttpGet("scrollback")]
    public async Task<IActionResult> GetScrollback(string id, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        return Content(await _svc.GetScrollbackAsync(rec.Owner, id, ct) ?? "", "text/plain");
    }

    /// <summary>
    /// Hands the stored provider transcript back to a resuming agent. Its state archive is written
    /// less often than the transcript is uploaded, so the file it restores can miss the last
    /// turns; the agent appends them from this copy before the CLI resumes (#146). Empty when
    /// nothing was stored.
    /// </summary>
    [HttpGet("transcript")]
    public async Task<IActionResult> GetTranscript(string id, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        var file = await _svc.OpenTranscriptFileAsync(rec.Owner, id, ct);
        return file is null ? Content("", "application/x-ndjson") : File(file, "application/x-ndjson");
    }

    public record PermissionBody(string Tool, string? Input, string? Kind = null, string? Server = null, string? Nonce = null, string? InputHash = null);
    public record AgentPolicyBody(string Tool, JsonElement Input);

    /// <summary>
    /// The agent's PreToolUse hook asks whether a tool may run. An earlier
    /// "allow (don't ask again)" answers immediately; otherwise the request is
    /// created and relayed to the messengers (best effort) — it stays pending
    /// either way so the web app can answer it, and the hook polls by id.
    /// </summary>
    [HttpPost("permission")]
    public async Task<IActionResult> RequestPermission(string id, [FromBody] PermissionBody body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();

        var tool = string.IsNullOrWhiteSpace(body.Tool) ? "a tool" : body.Tool.Trim();
        // From the plain name: the account-email suffix below is no part of the tool.
        var resourceServer = McpPolicyMatcher.IsResourceTool(rec.Agent, tool) ? body.Server : null;
        // Before every shortcut below: neither auto-approve nor an earlier "always" lifts what the
        // owner blocked for the session.
        if (await ApprovalSharingPolicy.BlocksAsync(_shares, rec, tool, body.Server, ct))
            return Ok(new { decision = "deny" });
        var accountEmail = body.Kind == "account-email";
        if (accountEmail)
        {
            // Account-email disclosure is never covered by unattended tool approval. Reading the
            // live flag keeps this guard effective when auto-approve changes during a session.
            if (rec.AutoApprove || rec.Mode != SessionMode.Interactive) return Ok(new { decision = "deny" });
            // Its own rule key: an earlier "always allow" for Bash must not cover sending the
            // address, and "always" on this request must not allow every later Bash command.
            tool += ApprovalSharingPolicy.AccountEmailSuffix;
        }
        // Auto-approve is read off the session record on every request, so switching it on
        // (or off) applies to the running session without a restart. No request row is
        // created — there is nothing for anyone to decide.
        if (rec.AutoApprove) return Ok(new { decision = "allow" });
        // An unattended Claude session reaches here for every MCP tool its --allowedTools does not
        // cover; nobody would answer the request for a self-service built-in (#504), which Codex
        // and OpenCode allow through AgentPolicyMatcher. The sharing block was applied above.
        if (rec.Mode != SessionMode.Interactive && BuiltInSessionTools.IsSelfService(body.Tool?.Trim()))
            return Ok(new { decision = "allow" });
        if (await _permissions.IsAlwaysAllowedAsync(id, tool, ct))
            return Ok(new { decision = "allow" });

        var req = new PermissionRequest
        {
            Id = PermissionRequest.IdFor(id, body.Nonce, tool, body.Input, resourceServer),
            SessionId = id, Owner = rec.Owner,
            Tool = tool,
            McpServer = resourceServer,
            InputHash = body.InputHash is { Length: 64 } hash ? hash : null,
            Launch = Uid("X-Agent-Launch"),
            Summary = accountEmail ? "Sends the signed-in account's email address" : PermissionRequestDescriptor.ForTool(body.Tool)
        };
        // A person allowed exactly this call a moment ago, and its question was closed so that it is made again.
        if (!accountEmail && await _permissions.TakeRepeatAsync(req, rec.Mode, ct)) return Ok(new { decision = "allow" });
        // The hook repeats a request whose answer it lost. The first one may have been filed all the
        // same; a second row would be asked twice, and one of the two would answer nothing.
        if (!await _permissions.CreateAsync(req, ct)) return Ok(new { id = req.Id });
        await PermissionRelay.TryPostAsync(_permNotifiers, req, ct);
        foreach (var relay in _notifiers.OfType<SharedChatRelay>())
            await relay.ApprovalAsync(rec, ct);
        return Ok(new { id = req.Id });
    }

    /// <summary>Polled by the hook: returns "allow" | "allowAlways" | "deny" | "expired" | "pending".</summary>
    [HttpGet("permission/{reqId}")]
    public async Task<IActionResult> PermissionStatus(string id, string reqId, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        return Ok(new { decision = await DecisionForAgentAsync(rec, reqId, ct) ?? "pending" });
    }

    /// <summary>The stored decision, with the sharing policy as it is now: the owner can change it
    /// between a person's answer and the agent reading it.</summary>
    private async Task<string?> DecisionForAgentAsync(SessionRecord rec, string reqId, CancellationToken ct)
    {
        var request = await _permissions.GetAsync(reqId, rec.Id, ct);
        return request?.Decision is "allow" or "allowAlways"
            && await ApprovalSharingPolicy.BlocksAsync(_shares, rec, request.Tool, request.McpServer, ct)
                ? "deny" : request?.Decision;
    }

    /// <summary>
    /// The hook is about to close the question this request belongs to, so that the call is made again. Answers
    /// whether the person's "allow" will count for that call; if not, the question stays with the person.
    /// </summary>
    [HttpPost("permission/{reqId}/repeat")]
    public async Task<IActionResult> OfferRepeat(string id, string reqId, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        return Ok(new { repeat = await _permissions.OfferRepeatAsync(reqId, rec, Uid("X-Agent-Launch"), ct) });
    }

    /// <summary>
    /// The hook gave up waiting: mark the request expired and defuse the chat prompt.
    /// Returns the final decision — if a click won the race against this expire, the
    /// hook gets that decision back and can still honor it.
    /// </summary>
    [HttpPost("permission/{reqId}/expire")]
    public async Task<IActionResult> ExpirePermission(string id, string reqId, CancellationToken ct,
        [FromQuery] bool answeredInSession = false, [FromQuery] bool interrupted = false)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        var resolved = await _permissions.ResolveAsync(reqId, "expired", id, ct, by: answeredInSession ? "session" : interrupted ? "interrupted" : null);
        if (resolved is null)
        {
            // Decided already. If it was kept for a repeated call, that call will not come from this hook any more.
            await _permissions.VoidRepeatsAsync(id, ct, reqId);
            return Ok(new { decision = await DecisionForAgentAsync(rec, reqId, ct) ?? "expired" });
        }
        if (resolved.Platform is { } platform)
            foreach (var e in _promptEditors.Where(e => e.Platform == platform))
                await e.MarkExpiredAsync(resolved, ct);
        return Ok(new { decision = "expired" });
    }

    /// <summary>
    /// Evaluates the live MCP restriction policy for this session. The Claude runtime's
    /// mcp-policy-hook.sh reads both fields: <c>decision</c> decides this call, and
    /// <c>restricted</c> is remembered in the pod so that a later call made while this endpoint
    /// is unreachable is denied instead of handed to an approval a participant could grant.
    /// <c>server</c> in the body names the server of an MCP resource tool, which carries no
    /// <c>mcp__</c> name to match.
    /// </summary>
    [HttpPost("mcp-policy")]
    public async Task<IActionResult> McpPolicy(string id, [FromBody] PermissionBody body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        var policy = await _shares.GetMcpPolicyAsync(id, ct);
        var blocked = McpPolicyMatcher.IsBlocked(rec.Agent, body.Tool ?? string.Empty, body.Server, policy);
        return Ok(new { restricted = McpPolicyMatcher.Restricts(policy), decision = blocked ? "deny" : "allow" });
    }

    /// <summary>Evaluates persisted Codex policy after the authoritative live sharing policy.</summary>
    [HttpPost("agent-policy")]
    public async Task<IActionResult> AgentPolicy(string id, [FromBody] AgentPolicyBody body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();

        if ((body.Tool ?? string.Empty).StartsWith("mcp__", StringComparison.Ordinal)
            || McpPolicyMatcher.IsResourceTool(rec.Agent, body.Tool ?? string.Empty))
        {
            var sharing = await _shares.GetMcpPolicyAsync(id, ct);
            var server = body.Input.ValueKind == JsonValueKind.Object
                && body.Input.TryGetProperty("server", out var argument)
                && argument.ValueKind == JsonValueKind.String ? argument.GetString() : null;
            if (McpPolicyMatcher.IsBlocked(rec.Agent, body.Tool ?? string.Empty, server, sharing))
                return Ok(new { decision = "deny", reason = "Blocked by the session MCP sharing policy." });
        }

        if (rec.Mode == SessionMode.Interactive)
            return Ok(new { decision = "ask", reason = "Interactive approval required." });

        AgentPolicy policy;
        try
        {
            policy = string.IsNullOrWhiteSpace(rec.AgentPolicyJson)
                ? new AgentPolicy()
                : JsonSerializer.Deserialize<AgentPolicy>(rec.AgentPolicyJson,
                    new JsonSerializerOptions(JsonSerializerDefaults.Web)) ?? new AgentPolicy();
        }
        catch (JsonException)
        {
            policy = new AgentPolicy();
        }

        // Read off the record on every request, like the permission endpoint does, so toggling
        // auto-approve reaches a running session without a restart.
        var result = AgentPolicyMatcher.Decide(policy, body.Tool ?? string.Empty, body.Input,
            rec.AutoApprove);
        return Ok(new { decision = result.Decision, reason = result.Reason });
    }

    /// <summary>
    /// Skills accessible to the session owner (own + shared while licensed),
    /// fetched by the entrypoint and materialized under ~/.claude/skills, then polled by the
    /// session agent while the session runs.
    /// </summary>
    [HttpGet("skills")]
    public async Task<IActionResult> Skills(string id, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        // Every running session polls this. Without the validator each poll would read every
        // SKILL.md and every helper file from the store and ship them all, to find nothing new.
        var etag = $"\"{await _library.SkillPayloadsVersionAsync(rec.Owner, rec.ProjectId, ct)}\"";
        Response.Headers.ETag = etag;
        if (Request.Headers.IfNoneMatch.Any(v => v == etag))
            return StatusCode(StatusCodes.Status304NotModified);
        var skills = await _library.ListSkillPayloadsAsync(rec.Owner, rec.ProjectId, ct);
        return Ok(new { skills });
    }

    /// <summary>
    /// Re-mints the pod's upload urls for its state archive, scrollback and transcript. The ones
    /// in its environment expire after twelve hours; the session agent asks for new ones well
    /// before that. Empty strings when no object storage is configured, as at pod start.
    /// </summary>
    [HttpPost("artifact-urls")]
    public async Task<IActionResult> ArtifactUrls(string id, CancellationToken ct)
    {
        if (!Request.Headers.TryGetValue("X-Agent-Token", out var tok)) return Unauthorized();
        var urls = await _svc.RefreshArtifactUrlsAsync(id, tok!, ct);
        return urls is null ? Unauthorized() : Ok(new
        {
            statePutUrl = urls.StatePutUrl,
            scrollbackPutUrl = urls.ScrollbackPutUrl,
            transcriptPutUrl = urls.TranscriptPutUrl
        });
    }

    /// <summary>Mints a presigned PUT URL so the agent can upload an artifact to S3.</summary>
    [HttpPost("artifact-url")]
    public async Task<IActionResult> ArtifactUrl(string id, [FromQuery] string name, CancellationToken ct)
    {
        if (!Request.Headers.TryGetValue("X-Agent-Token", out var tok)) return Unauthorized();
        var url = await _svc.MintArtifactUploadUrlAsync(id, tok!, name, ct);
        return url is null ? Unauthorized() : Ok(new { url });
    }

    /// <summary>
    /// Spawns a child session owned by the parent session's owner. Always sets
    /// <see cref="CreateSessionRequest.ParentSessionId"/> to this session id
    /// (client overrides that escape the parent are ignored).
    /// </summary>
    [HttpPost("spawn")]
    public async Task<IActionResult> Spawn(string id, [FromBody] CreateSessionRequest req, CancellationToken ct)
    {
        if (!_spawnMcpEnabled) return NotFound();

        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (req.ScheduledBrowser || req.RoutineUploadSites is not null) return BadRequest(CreateSessionRequest.BrowserIsForTheOwner);

        // As in a message to another agent, and before anything is created. The child gets secrets by selection, not by text.
        // mcpConfigJson and the repositories' addresses stay: their credentials are meant for the child, which masks them itself.
        string?[] written = [req.Title, req.Prompt, req.Description, req.SystemPrompt];
        IReadOnlyList<string> named;
        try { named = await NamedAsync(id, written.Select(t => t ?? "").ToList(), ct); }
        catch (Exception) when (!ct.IsCancellationRequested) { return TryAgain("No session was created. Ask again in about half a minute."); }
        var replaced = AgentMessaging.ReplacedNote(string.Join("\n", written.Select(t => t ?? "")), string.Join("\n", named), AgentMessaging.ChildLacks);
        string? Named(int at) => written[at] is null ? null : named[at];
        req = req with { Title = named[0], Prompt = Named(1), Description = Named(2), SystemPrompt = Named(3) };

        // A child joins its parent's project and MCP servers unless the request names its own. The
        // agent does not know its project id, so without this every spawned session landed outside
        // the fleet: absent from agents_list, unreachable for agent_send, and without the MCP tools
        // the parent works with.
        var inheritMcp = string.IsNullOrWhiteSpace(req.McpConfigJson) && req.McpServerIds is null or { Count: 0 };
        var forced = req with
        {
            ParentSessionId = id,
            Repos = InheritRepoProviders(req.Repos, rec.ReposJson),
            ProjectId = req.ProjectId ?? rec.ProjectId,
            McpConfigJson = inheritMcp ? rec.McpConfigJson : req.McpConfigJson,
            McpServerIds = inheritMcp ? await AccessibleParentServerIdsAsync(rec, ct) : req.McpServerIds
        };
        // A child carries at most the secrets its parent has (docs/session-secrets.md). Asking for
        // more is refused, not quietly narrowed: the agent asked for a secret by id, and a child
        // started without it would fail later on a missing variable with nothing pointing here.
        var parentSecrets = await _svc.SessionSecretIdsAsync(rec.Owner, rec, ct);
        var parentGrants = SessionSecretGrants.Parse(rec.SecretGrantIdsJson);
        // Resolve the selection separately so a non-inheritable grant does not hide an id that
        // the project independently gives the parent. Revocation is evaluated at spawn time.
        var selected = await _svc.ResolveSessionSecretIdsAsync(rec.Owner, rec.ProjectId,
            SessionSecretSelection.Parse(rec.SecretIdsJson)?.ToList(), ct);
        var eligible = parentSecrets.Where(s => selected.Contains(s)
            || parentGrants.Any(g => g.SecretId == s && g.InheritToChildren)).ToList();
        var requestedSecrets = req.SecretIds?.Select(s => s?.Trim() ?? "").Where(s => s.Length > 0).ToList();
        // Public owner-grant fields are not an agent's route around inheritance policy.
        if (req.SecretGrants is { Count: > 0 })
            return StatusCode(StatusCodes.Status403Forbidden, CredentialScopeException.SecretNotAllowed);
        if (requestedSecrets is null || requestedSecrets.Contains(SessionSecretSelection.FollowProject))
            requestedSecrets = eligible;
        if (requestedSecrets.Any(s => !eligible.Contains(s)))
            return StatusCode(StatusCodes.Status403Forbidden, CredentialScopeException.SecretNotAllowed);
        var projectSecrets = forced.ProjectId is null ? null
            : await _svc.ResolveSessionSecretIdsAsync(rec.Owner, forced.ProjectId, null, ct);
        if (req.SecretIds is { } explicitIds && !explicitIds.Contains(SessionSecretSelection.FollowProject)
            && projectSecrets is not null && requestedSecrets.Any(s => !projectSecrets.Contains(s)
                && !parentGrants.Any(g => g.SecretId == s && g.InheritToChildren)))
            return BadRequest("The requested secret is not selected for the child project.");
        var inheritedGrants = parentGrants.Where(g => g.InheritToChildren && requestedSecrets.Contains(g.SecretId))
            .Select(g => new StoredSessionSecretGrant(g.SecretId, g.InheritToChildren, "inherited", rec.Id)).ToList();
        forced = forced with
        {
            SecretIds = requestedSecrets.Where(s => projectSecrets is null || projectSecrets.Contains(s)).ToList(),
            SecretGrants = null,
            InheritedSecretGrants = inheritedGrants,
            SecretCeiling = eligible
        };
        try
        {
            forced = await _svc.LimitChildMcpAsync(rec, forced, ct);
            var child = await _svc.CreateSessionAsync(rec.Owner, forced, ct);
            return Ok(replaced is null ? child : new SpawnedSessionInfo(child) { Note = replaced });
        }
        catch (CredentialScopeException e) { return StatusCode(StatusCodes.Status403Forbidden, e.Code); }
        catch (ArgumentException e)
        {
            return BadRequest(e.Message);
        }
        catch (SessionLimitExceededException e)
        {
            return StatusCode(StatusCodes.Status429TooManyRequests, e.Message);
        }
        catch (ProjectDeletingException e) { return Conflict(e.Message); }
    }

    // ---------------------------------------------------------------- Secret requests (docs/session-secrets.md)

    /// <summary>
    /// Bounds the open requests of one session. The owner sees each as a question in every chat
    /// relay; an agent in a loop must not be able to flood them.
    /// </summary>
    public const int MaxOpenSecretRequests = 5;
    private const int MaxPurposeLength = 500;

    /// <summary>The secrets this session receives, by name and delivery — what `secrets_list` shows.
    /// Never a value: the agent reads those from its environment and ~/.secrets itself.</summary>
    [HttpGet("secrets")]
    public async Task<IActionResult> Secrets(string id, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        var ids = await _svc.SessionSecretIdsAsync(rec.Owner, rec, ct);
        var secrets = (await _svc.ListSessionSecretsAsync(rec.Owner, ct)).Where(s => ids.Contains(s.Id)).ToList();
        var changed = secrets.Any(s => s.Delivery == SessionSecretDelivery.Env)
            && await _svc.SecretEnvironmentChangedAsync(rec.Id, ct);
        var selected = await _svc.ResolveSessionSecretIdsAsync(rec.Owner, rec.ProjectId,
            SessionSecretSelection.Parse(rec.SecretIdsJson), ct);
        return Ok(new { secrets = secrets.Select(s => new { id = s.Id, name = s.Name, delivery = s.Delivery, description = s.Description, notice = s.Notice,
            sites = s.Sites, anyField = s.Delivery == SessionSecretDelivery.Browser ? s.AnyField : (bool?)null,
            restartRequired = changed && s.Delivery == SessionSecretDelivery.Env && !SessionSecretStore.IsWithheld(s.Name, s.Delivery),
            provenance = SessionSecretGrants.Parse(rec.SecretGrantIdsJson).FirstOrDefault(g => g.SecretId == s.Id)?.Source ?? "project",
            inheritToChildren = selected.Contains(s.Id) || SessionSecretGrants.Parse(rec.SecretGrantIdsJson).FirstOrDefault(g => g.SecretId == s.Id)?.InheritToChildren == true }) });
    }

    /// <summary>
    /// The agent asks for a secret. Answered at once when the session already has one of that
    /// name; otherwise a request is opened, the session shows as waiting for its owner, and the
    /// relays post it as a question with a link to the pre-filled form. The value is never part
    /// of any of this — the owner types it into the web app.
    /// </summary>
    [HttpPost("secret-requests")]
    public async Task<IActionResult> CreateSecretRequest(string id, [FromBody] SecretRequestBody body, CancellationToken ct)
    {
        if (_secretRequests is null) return NotFound();
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();

        var delivery = string.IsNullOrWhiteSpace(body.Delivery) ? SessionSecretDelivery.Env : body.Delivery.Trim().ToLowerInvariant();
        if (!SessionSecretDelivery.IsValid(delivery)) return BadRequest(new { error = "delivery must be 'env', 'file' or 'browser'" });
        string? site = null;
        if (delivery == SessionSecretDelivery.Browser)
        {
            try { site = BrowserSites.Normalize([body.Site]) is [var only] ? only : null; }
            catch (ArgumentException e) { return BadRequest(new { error = e.Message }); }
            if (site is null) return BadRequest(new { error = "a browser secret needs the site you want to sign in to" });
        }
        var name = body.Name?.Trim() ?? "";
        if (SessionSecretStore.NameError(name, delivery) is { } nameError) return BadRequest(new { error = nameError });

        var open = await _secretRequests.ListPendingAsync(rec.Owner, rec.Id, ct);
        // An answer in progress is already in the session but may still be taken back, so it is
        // looked for before what the session holds. In every request, not the open ones: a late answer
        // still being taken back is closed for people, and the session can hold its value until then.
        if ((await _secretRequests.ListBySessionAsync(rec.Id, ct)).FirstOrDefault(r => r.Status == SecretRequest.Providing && string.Equals(r.Name, name, StringComparison.OrdinalIgnoreCase)) is { } arriving)
            return Ok(new { id = arriving.Id, status = arriving.PublicStatus });

        var held = await _svc.SessionSecretIdsAsync(rec.Owner, rec, ct);
        var existing = (await _svc.ListSessionSecretsAsync(rec.Owner, ct))
            .FirstOrDefault(s => held.Contains(s.Id) && string.Equals(s.Name, name, StringComparison.OrdinalIgnoreCase)
                // Selected, but it does not arrive: the owner is asked for one that does.
                && !SessionSecretStore.IsWithheld(s.Name, s.Delivery)
                // A variable or file of that name is no answer to a request for the browser, nor the other way round.
                && (s.Delivery == SessionSecretDelivery.Browser) == (site is not null));
        // One the session has, but not for this website, is asked for again: its owner may add the site.
        if (existing is not null && (site is null || existing.Sites?.Contains(site) == true))
            return Ok(new { status = SecretRequest.Provided, name = existing.Name, delivery = existing.Delivery,
                restartRequired = existing.Delivery == SessionSecretDelivery.Env && await _svc.SecretEnvironmentChangedAsync(rec.Id, ct) });

        // Asking again for the same name waits on the request already open instead of posting a
        // second question for it.
        if (open.FirstOrDefault(r => string.Equals(r.Name, name, StringComparison.OrdinalIgnoreCase) && r.Site == site) is { } same)
            return Ok(new { id = same.Id, status = same.PublicStatus });
        if (open.Count >= MaxOpenSecretRequests)
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "too many open secret requests" });

        // Before the cut, and before the first copy exists: the web app and the chats show the same text.
        string? purpose;
        try { purpose = CleanPurpose(string.IsNullOrWhiteSpace(body.Purpose) ? null : await _svc.MaskSessionSecretsAsync(id, body.Purpose, ct)); }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = TextUnavailableException.Code });
        }

        var request = new SecretRequest
        {
            Id = Guid.NewGuid().ToString("n")[..12], SessionId = rec.Id, Owner = rec.Owner,
            Name = name, Delivery = delivery, Purpose = purpose, Site = site
        };
        await _secretRequests.CreateAsync(request, ct);
        await _store.SetQuestionPendingAsync(id, true, ct);
        var link = _frontendOrigin is null ? "Settings → Secrets" : $"{_frontendOrigin}/settings/secrets?request={request.Id}";
        var kind = delivery switch
        {
            SessionSecretDelivery.File => "file",
            SessionSecretDelivery.Browser => $"to sign in to {site}",
            _ => "environment variable"
        };
        await NotifyAllAsync(rec, "question",
            $"The agent asks for a secret: {name} ({kind}){(purpose is null ? "" : $" — {purpose}")}. Add it in the web app: {link}", ct);
        return Ok(new { id = request.Id, status = request.Status });
    }

    /// <summary>Polled by `secret_request`: the state of one of this session's requests, and once
    /// provided the name and delivery of the secret the owner answered with.</summary>
    [HttpGet("secret-requests/{reqId}")]
    public async Task<IActionResult> GetSecretRequest(string id, string reqId, CancellationToken ct)
    {
        if (_secretRequests is null) return NotFound();
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        return await SecretRequestAnswerAsync(rec, reqId, ct);
    }

    // An answer usually takes well under a second to deliver; the tool's own call waits five minutes.
    private static readonly TimeSpan ExpiryPatience = TimeSpan.FromSeconds(20);

    /// <summary>The tool gave up waiting. Returns the final state, which is "provided" when the
    /// owner's answer won the race against the expiry.</summary>
    [HttpPost("secret-requests/{reqId}/expire")]
    public async Task<IActionResult> ExpireSecretRequest(string id, string reqId, CancellationToken ct)
    {
        if (_secretRequests is null) return NotFound();
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (await _secretRequests.GetAsync(reqId, ct) is { } r && r.SessionId == rec.Id)
            await new SecretRequestAnswers(_secretRequests, _svc, _store).ExpireAsync(r, ExpiryPatience, ct);
        return await SecretRequestAnswerAsync(rec, reqId, ct);
    }

    private async Task<IActionResult> SecretRequestAnswerAsync(SessionRecord rec, string reqId, CancellationToken ct)
    {
        var request = await _secretRequests!.GetAsync(reqId, ct);
        if (request is null || request.SessionId != rec.Id) return NotFound();
        if (request.Status != SecretRequest.Provided || request.SecretId is null)
            // Given up on: the answer being delivered is taken back, so it never was one.
            return Ok(new { id = request.Id, status = request.PublicStatus });
        var secret = (await _svc.ListSessionSecretsAsync(rec.Owner, ct)).FirstOrDefault(s => s.Id == request.SecretId);
        return secret is null || SessionSecretStore.IsWithheld(secret.Name, secret.Delivery)
            ? Ok(new { id = request.Id, status = SecretRequest.Refused })
            : Ok(new { id = request.Id, status = request.Status, name = secret.Name, delivery = secret.Delivery,
                restartRequired = secret.Delivery == SessionSecretDelivery.Env && await _svc.SecretEnvironmentChangedAsync(rec.Id, ct) });
    }

    // The purpose is the agent's text and goes into every chat relay; one line, bounded, so it
    // cannot fake further lines of the message around it.
    private static string? CleanPurpose(string? purpose)
    {
        if (string.IsNullOrWhiteSpace(purpose)) return null;
        var line = new string(purpose.Select(c => char.IsControl(c) ? ' ' : c).ToArray()).Trim();
        return line.Length > MaxPurposeLength ? line[..MaxPurposeLength] : line;
    }

    // ---------------------------------------------------------------- Decision requests (docs/decision-requests.md)

    /// <summary>
    /// The agent asks a person to decide (<c>decision_request</c>). The session shows as waiting
    /// for its owner, the request appears in the web app's inbox and the relays, and the tool polls
    /// <see cref="GetDecision"/> for the answer. Asking the same question again returns the open
    /// request instead of a second one.
    /// </summary>
    [HttpPost("decisions")]
    public async Task<IActionResult> CreateDecision(string id, [FromBody] DecisionRequestBody body, CancellationToken ct)
    {
        if (_decisions is null) return NotFound();
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        try { return Ok(await AgentDecisionAsync(await _decisions.CreateAsync(rec, body, ct), ct)); }
        catch (DecisionRefusedException refused) { return StatusCode(refused.Status, new { error = refused.Code }); }
    }

    /// <summary>Polled by <c>decision_request</c> and <c>decision_wait</c>.</summary>
    [HttpGet("decisions/{reqId}")]
    public async Task<IActionResult> GetDecision(string id, string reqId, CancellationToken ct)
    {
        if (_decisions is null) return NotFound();
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        return await _decisions.GetForSessionAsync(rec, reqId, ct) is { } r ? Ok(await AgentDecisionAsync(r, ct)) : NotFound();
    }

    /// <summary>The agent withdraws its request; the final state may be "answered" when an answer won the race.</summary>
    [HttpPost("decisions/{reqId}/cancel")]
    public async Task<IActionResult> CancelDecision(string id, string reqId, CancellationToken ct)
    {
        if (_decisions is null) return NotFound();
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        return await _decisions.CancelAsync(rec, reqId, ct) is { } r ? Ok(await AgentDecisionAsync(r, ct)) : NotFound();
    }

    // The runtime has the original labels. Keep the answer format stable across edits to the owner’s settings.
    private async Task<object> AgentDecisionAsync(DecisionRequest r, CancellationToken ct)
    {
        if (r.IndexOnly || await _decisions!.UseIndicesAsync(r.Owner, ct))
            return new
            {
                id = r.Id, status = r.Status, answer = r.AnswerOption is null ? r.Answer : null, option = r.AnswerOption,
                answeredBy = r.AnsweredBy, answeredVia = r.AnsweredVia, resolvedAt = r.ResolvedAt, deadlineAt = r.DeadlineAt
            };
        return new
        {
            id = r.Id, status = r.Status, question = r.Question, answer = r.Answer, option = r.AnswerOption,
            answeredBy = r.AnsweredBy, answeredVia = r.AnsweredVia, resolvedAt = r.ResolvedAt, deadlineAt = r.DeadlineAt
        };
    }

    /// <summary>Lists direct children of this session (same owner, ParentSessionId == id).</summary>
    [HttpGet("children")]
    public async Task<ActionResult<IReadOnlyList<SessionInfo>>> Children(string id, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();

        var all = await _svc.ListSessionsAsync(rec.Owner, ct);
        var indices = (await _svc.ListSessionSecretsAsync(rec.Owner, ct)).Any(s => s.Delivery == SessionSecretDelivery.Browser);
        return Ok(all.Where(s => s.ParentSessionId == id).Select(s => indices ? s with { QuestionTitle = null } : s).ToList());
    }

    [HttpPost("peer/{childId}/control/{operation}")]
    public async Task<IActionResult> Control(string id, string childId, string operation, ControlRequest request,
        [FromServices] AgentControls controls, CancellationToken ct)
    {
        if (await AuthAsync(id, ct) is not { } caller) return Unauthorized();
        if (operation is not ("resume" or "pause")) return NotFound();
        return Ok(await controls.ActAsync(new(caller.Owner, $"Session {caller.Id}", caller), childId,
            operation == "resume", request, ct));
    }

    /// <summary>Reads owned fleet status or sanitized status granted by named sharing.</summary>
    [HttpGet("peer/{childId}")]
    public async Task<IActionResult> GetPeer(string id, string childId, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        var fleet = await OwnedFleetAsync(rec, ct);
        if (fleet.Any(s => s.Id == childId))
        {
            var info = await _svc.GetSessionAsync(rec.Owner, childId, ct);
            if (info is null) return NotFound();
            return Ok(info.QuestionTitle is not null && (await _svc.ListSessionSecretsAsync(rec.Owner, ct))
                .Any(s => s.Delivery == SessionSecretDelivery.Browser) ? info with { QuestionTitle = null } : info);
        }
        if (await _store.GetAsync(rec.Owner, childId, ct) is not null) return NotFound();
        var shared = _access is null ? null : await _access.ResolveUserAsync(rec.Owner, childId, ct);
        return shared is not null && shared.Session.Owner != rec.Owner
            ? Ok(SharedSessionSanitizer.Sanitize(shared)) : NotFound();
    }

    /// <summary>Deletes a peer session if it is a descendant of this session (same owner).</summary>
    [HttpDelete("peer/{childId}")]
    public async Task<IActionResult> DeletePeer(string id, string childId, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (!await IsDescendantPeerAsync(rec, childId, ct)) return NotFound();

        try
        {
            await _svc.DeleteSessionAsync(rec.Owner, childId, ct);
            return NoContent();
        }
        catch (KeyNotFoundException)
        {
            return NotFound();
        }
    }

    /// <summary>
    /// Converts a descendant's finished autonomous run into an interactive session — an
    /// orchestrator handing one of its children to a person. Same descendant rule as GetPeer, so
    /// nothing about a session outside the caller's line leaks through the status code.
    /// </summary>
    [HttpPost("peer/{childId}/convert")]
    public async Task<IActionResult> ConvertPeer(string id, string childId, [FromBody] ConvertSessionRequest req,
        CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (!await IsDescendantPeerAsync(rec, childId, ct)) return NotFound();

        try { return Ok(await _svc.ConvertSessionAsync(rec.Owner, childId, req, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (ArgumentException e) { return BadRequest(new { error = e.Message }); }
        catch (InvalidOperationException e) { return Conflict(new { error = e.Message }); }
    }

    /// <summary>
    /// The account this session runs on and the alternatives (docs/account-limits.md), for the
    /// in-pod <c>account_status</c> tool; <c>peer/{childId}/account-status</c> answers the same
    /// for a descendant.
    /// </summary>
    [HttpGet("account-status")]
    public Task<IActionResult> AccountStatus(string id, CancellationToken ct) => AccountStatusOfAsync(id, null, ct);

    [HttpGet("peer/{childId}/account-status")]
    public Task<IActionResult> PeerAccountStatus(string id, string childId, CancellationToken ct) => AccountStatusOfAsync(id, childId, ct);

    private async Task<IActionResult> AccountStatusOfAsync(string id, string? childId, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (childId is not null && !await IsDescendantPeerAsync(rec, childId, ct)) return NotFound();
        var session = await _svc.GetSessionAsync(rec.Owner, childId ?? id, ct);
        if (session is null) return NotFound();
        return Ok(Models.AccountStatus.From(session, await _svc.ListProviderAccountsAsync(rec.Owner, ct)));
    }

    /// <summary>
    /// Moves this session — or a descendant — to another of the owner's accounts, the same
    /// switch the in-app header offers. A session switching itself is allowed on purpose: an
    /// agent that reads "usage limit" in its own output can save itself (docs/account-limits.md).
    /// </summary>
    [HttpPatch("credential")]
    public Task<IActionResult> SwitchCredential(string id, [FromBody] SwitchSessionCredentialRequest body, CancellationToken ct)
        => SwitchCredentialOfAsync(id, null, body, ct);

    [HttpPatch("peer/{childId}/credential")]
    public Task<IActionResult> SwitchPeerCredential(string id, string childId, [FromBody] SwitchSessionCredentialRequest body,
        CancellationToken ct) => SwitchCredentialOfAsync(id, childId, body, ct);

    private async Task<IActionResult> SwitchCredentialOfAsync(string id, string? childId, SwitchSessionCredentialRequest body,
        CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (childId is not null && !await IsDescendantPeerAsync(rec, childId, ct)) return NotFound();
        try { return Ok(await _svc.SwitchSessionCredentialAsync(rec.Owner, childId ?? id, body.CredentialId, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (ArgumentException e) { return BadRequest(new { error = e.Message }); }
        catch (InvalidOperationException e) { return Conflict(new { error = e.Message }); }
        catch (HttpRequestException e) { return StatusCode(StatusCodes.Status502BadGateway, new { error = e.Message }); }
    }

    private async Task<bool> IsDescendantPeerAsync(SessionRecord parent, string childId, CancellationToken ct)
    {
        var all = await _svc.ListSessionsAsync(parent.Owner, ct);
        var byId = all.ToDictionary(s => s.Id, s => s.ParentSessionId);
        // Ensure the authenticated parent itself is present for chain walks.
        byId.TryAdd(parent.Id, parent.ParentSessionId);
        return SessionDescent.IsDescendant(childId, parent.Id, id => byId.GetValueOrDefault(id));
    }

    // ------------------------------------------------------------- project agent fleet

    /// <summary>
    /// Directory of the session's project fleet: every session of the same owner in the
    /// same project, as slim <see cref="ProjectAgentInfo"/> records (no MCP configs, no
    /// runtime settings), plus the session's own ancestors and descendants whatever their project.
    /// </summary>
    [HttpGet("project-agents")]
    public async Task<IActionResult> ProjectAgents(string id, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();

        IReadOnlyList<SessionInfo> scope;
        try { scope = await OwnedFleetAsync(rec, ct); }
        catch (Exception e) when (ClusterSilent(e, ct)) { return TryAgain("The list is not available right now. Ask again in about half a minute."); }
        var result = scope.Select(s => new ProjectAgentInfo(s.Id, s.Title, s.Description, s.Phase, s.Mode,
            s.Agent, s.QuestionPending, s.CreatedAt, Self: s.Id == rec.Id, Owner: rec.Owner, StartProblem: s.StartProblem)).ToList();
        if (_sharing is not null && _access is not null)
        {
            IReadOnlyList<SharedSessionInfo> candidates;
            try { candidates = await _sharing.ListSharedWithAsync(rec.Owner, ct); }
            catch (LicenseRequiredException) { candidates = []; }
            foreach (var candidate in candidates)
            {
                // Resolve again so a revoked grant cannot survive a stale directory snapshot.
                var shared = await _access.ResolveUserAsync(rec.Owner, candidate.Id, ct);
                if (shared is null || shared.Session.Owner == rec.Owner) continue;
                var session = shared.Session;
                result.Add(new ProjectAgentInfo(session.Id, session.Title, null, session.Status, session.Mode,
                    session.Agent, session.NeedsAnswer, session.CreatedAt, Self: false,
                    Owner: session.Owner, AccessRole: shared.Level.ToString()));
            }
        }
        return Ok(result);
    }

    // Read, send and discovery must use the same owned records: the sharing projection omits
    // ProjectId, which made a listed project peer fail authorization while children still worked.
    private async Task<IReadOnlyList<SessionInfo>> OwnedFleetAsync(SessionRecord self, CancellationToken ct)
    {
        var all = await _svc.ListSessionsAsync(self.Owner, ct);
        var parentOf = ParentLookup(self, all);
        return all.Where(s => s.Id == self.Id || IsFleetPeer(self, s.Id, s.ProjectId, parentOf)).ToList();
    }

    // As a plain 500 an agent does not learn that the same request helps later, and gives up or writes something else.
    private const string NotSent = "The message was not sent. Send it again in about half a minute.";

    /// <summary>The texts of an agent with the names of its session's secrets. The limit ends the lookup too, not only the wait for it.</summary>
    private async Task<IReadOnlyList<string>> NamedAsync(string id, IReadOnlyList<string> texts, CancellationToken ct)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(AgentMessaging.SecretsLimit);
        return await _svc.MaskSessionTextsAsync(id, texts, limit.Token).WaitAsync(limit.Token);
    }

    private ObjectResult TryAgain(string message) =>
        StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = TextUnavailableException.Code, message });

    // Peers are the sessions of the same project plus the session's own line: its ancestors and
    // descendants. The line is what session_create builds, and a child started outside any
    // project — or before children inherited the project — had no way back to its parent.
    private static bool IsFleetPeer(SessionRecord self, string otherId, string? otherProjectId,
        Func<string, string?> parentOf) =>
        otherId != self.Id &&
        ((self.ProjectId is not null && otherProjectId == self.ProjectId) ||
         SessionDescent.IsDescendant(otherId, self.Id, parentOf) ||
         SessionDescent.IsDescendant(self.Id, otherId, parentOf));

    private static Func<string, string?> ParentLookup(SessionRecord self, IEnumerable<SessionInfo> all)
    {
        var byId = all.ToDictionary(s => s.Id, s => s.ParentSessionId);
        byId.TryAdd(self.Id, self.ParentSessionId);
        return id => byId.GetValueOrDefault(id);
    }

    // Create resolves library servers strictly, so a server deleted or unshared since the parent
    // started would fail every spawn that inherits it. The child gets what the parent still has.
    private async Task<List<string>> AccessibleParentServerIdsAsync(SessionRecord parent, CancellationToken ct)
    {
        var ids = ParseServerIds(parent.McpServerIdsJson);
        if (ids.Count == 0) return ids;
        var accessible = (await _library.ResolveMcpServersAsync(parent.Owner, ids, strict: false, ct))
            .Select(s => s.Id).ToHashSet(StringComparer.Ordinal);
        return ids.Where(accessible.Contains).ToList();
    }

    /// <summary>
    /// Gives a child's repositories the Git provider their parent already uses for the same host.
    ///
    /// A connected provider's token only reaches a pod for a repository that names the provider,
    /// and the agent creating the child does not know that id — it sees a clone url. Without this
    /// a child cloned a public repository anonymously, did its work, and then could not push:
    /// "could not read Username", with nothing in the session saying why. A repository that names
    /// its own provider keeps it, and a host the parent has no provider for stays anonymous.
    /// </summary>
    private static List<RepoRef> InheritRepoProviders(List<RepoRef> repos, string? parentReposJson)
    {
        if (repos.Count == 0 || repos.All(r => !string.IsNullOrWhiteSpace(r.ProviderId))) return repos;

        var byHost = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var parentProviders = ParseRepos(parentReposJson)
            .Where(r => !string.IsNullOrWhiteSpace(r.ProviderId))
            .Select(r => (Host: HttpsHost(r.Url), ProviderId: r.ProviderId!))
            .Where(p => p.Host is not null);
        foreach (var (host, providerId) in parentProviders)
            byHost.TryAdd(host!, providerId);
        if (byHost.Count == 0) return repos;

        return repos.Select(repo =>
            string.IsNullOrWhiteSpace(repo.ProviderId) && HttpsHost(repo.Url) is { } host
                && byHost.TryGetValue(host, out var providerId)
                ? repo with { ProviderId = providerId }
                : repo).ToList();
    }

    // Only https remotes: a provider token is an https credential, and an SSH remote is
    // authenticated by the stored key instead.
    private static string? HttpsHost(string? url) =>
        Uri.TryCreate(url?.Trim(), UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps
            ? uri.Host : null;

    private static List<RepoRef> ParseRepos(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return new();
        try { return JsonSerializer.Deserialize<List<RepoRef>>(json) ?? new(); }
        catch (JsonException) { return new(); }
    }

    private static List<string> ParseServerIds(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return new();
        try { return JsonSerializer.Deserialize<List<string>>(json) ?? new(); }
        catch (JsonException) { return new(); }
    }

    /// <summary>
    /// Sends to the owned fleet or a named collaborator target. Denied targets answer 404 so
    /// a session cannot distinguish an inaccessible target from a missing one.
    /// </summary>
    [HttpPost("messages")]
    public async Task<IActionResult> SendMessage(string id, [FromBody] SendAgentMessageRequest body, CancellationToken ct)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (_messages is null) return NotFound();

        var text = AgentMessaging.NormalizeBody(body.Body);
        if (text is null)
            return BadRequest($"A message body of 1..{AgentMessaging.MaxBodyChars} characters is required.");
        var to = body.To?.Trim();
        if (string.IsNullOrEmpty(to)) return BadRequest("A target session id is required.");
        if (to == id) return BadRequest("A session cannot message itself.");
        var owned = await _store.GetAsync(rec.Owner, to, ct);
        var access = owned is null && _access is not null
            ? await _access.ResolveUserAsync(rec.Owner, to, ct) : null;
        var target = owned ?? access?.Session;
        if (target is null) return NotFound();
        var crossOwner = target.Owner != rec.Owner;
        if (crossOwner && (access is null || !SessionAccessRules.CanWriteTerminal(access.Level)))
            return NotFound();
        // A collaborator may queue work, but must not interrupt another owner's running turn.
        if (crossOwner && (body.Priority == true || body.Interrupt == true))
            return BadRequest("Shared sessions accept normal-priority messages only.");
        IReadOnlyList<SessionInfo> all = [];
        if (!crossOwner)
        {
            try { all = await OwnedFleetAsync(rec, ct); }
            catch (Exception e) when (ClusterSilent(e, ct)) { return TryAgain(NotSent); }
            if (!all.Any(s => s.Id == target.Id)) return NotFound();
        }

        var (priority, interrupt) = AgentMessaging.ResolveFlags(body.Priority, body.Interrupt);
        if (AgentMessaging.RequiresChatInbox(target.UiMode, priority))
            return Conflict(new { code = ChatInboxUnsupportedException.Code, message = ChatInboxUnsupportedException.Detail });
        // Before it is stored, so that every way the message takes from here has the same text. Without an answer
        // nothing is stored: the agent sends it again, and a message that is kept as it was could not be taken back.
        string? replaced;
        try
        {
            var named = (await NamedAsync(id, [text], ct))[0];
            replaced = AgentMessaging.ReplacedNote(text, named);
            text = named;
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            return TryAgain(NotSent);
        }
        var message = new SessionMessageRecord
        {
            Id = Guid.NewGuid().ToString("n")[..12],
            ProjectId = crossOwner ? target.ProjectId : rec.ProjectId,
            FromSessionId = rec.Id,
            ToSessionId = target.Id,
            Owner = target.Owner,
            FromOwner = crossOwner ? rec.Owner : null,
            FromTitle = crossOwner ? $"{rec.Title} (owner: {rec.Owner})" : null,
            Body = text,
            Priority = priority,
            Interrupt = interrupt
        };
        await _messages.AddAsync(message, ct);
        // Best-effort visibility beyond the pull inbox: the same fan-out that carries
        // question/finished events to Slack/Telegram/n8n. The web app reads the message
        // itself from the public messages endpoint.
        await NotifyAllAsync(target, "agent-message", await AgentMessageNoticeAsync(rec, message, target, text, ct), ct);
        var delivery = await AgentMessageDispatch.PushAsync(_delivery,
            crossOwner ? null : all.FirstOrDefault(s => s.Id == target.Id), message, rec.Title, ct);
        return Ok(new AgentMessageSendResult(message.Id, target.Id, delivery.Via, delivery.Reason, replaced,
            AgentMessageDispatch.DeliveryNote(message, delivery)));
    }

    /// <summary>
    /// The session's inbox: takes undelivered messages (marking them delivered), long-polling
    /// up to <paramref name="wait"/> seconds. Batches are capped so a full response stays
    /// under the in-pod MCP client's response limit — callers poll again for the rest.
    /// <paramref name="via"/> <c>next_turn</c> is the pod's end-of-turn delivery taking them
    /// (docs/priority-messages.md); anything else records the pull as <c>agent_inbox</c>.
    /// </summary>
    [HttpGet("messages")]
    public async Task<IActionResult> InboxMessages(string id, CancellationToken ct, [FromQuery] int wait = 0,
        [FromQuery] string? via = null)
    {
        var rec = await AuthAsync(id, ct);
        if (rec is null) return Unauthorized();
        if (_messages is null) return Ok(new { messages = Array.Empty<AgentMessageInfo>() });
        var takenVia = via == MessageDeliveryVia.NextTurn ? MessageDeliveryVia.NextTurn : MessageDeliveryVia.Inbox;

        var deadline = DateTime.UtcNow.AddSeconds(Math.Clamp(wait, 0, AgentMessaging.MaxWaitSeconds));
        IReadOnlyList<SessionMessageRecord> taken;
        while (true)
        {
            var current = await _store.GetByIdAsync(id, ct);
            if (current?.ProviderSwitchPending == true && (_providerSwitches is null ||
                !await _providerSwitches.CanConsumeInboxAsync(current.Owner, id, current.ExecutionGeneration, ct)))
                return Ok(new { messages = Array.Empty<AgentMessageInfo>() });
            taken = await _messages.TakeUndeliveredAsync(id, AgentMessaging.InboxBatchLimit, takenVia, ct);
            if (taken.Count > 0 || DateTime.UtcNow >= deadline) break;
            await Task.Delay(TimeSpan.FromSeconds(1), ct);
        }

        var titles = taken.Any(m => m.FromSessionId is not null)
            ? (await _svc.ListSessionsAsync(rec.Owner, ct)).ToDictionary(s => s.Id, s => s.Title)
            : new Dictionary<string, string>();
        var messages = taken.Select(m => new AgentMessageInfo(
            m.Id, m.FromSessionId,
            TypedText.Name(m.FromTitle ?? (m.FromSessionId is null ? null : titles.GetValueOrDefault(m.FromSessionId))),
            TypedText.Body(m.Body), m.CreatedAt, m.DeliveredAt, m.Priority, m.Interrupt, m.DeliveredVia, m.FromOwner)).ToList();
        return Ok(new { messages });
    }

    // The message itself is stored already, so a store that does not answer costs its text here and nothing else.
    private async Task<string> AgentMessageNoticeAsync(SessionRecord from, SessionMessageRecord message, SessionRecord target, string text, CancellationToken ct)
    {
        try
        {
            var sender = await _svc.OwnerMaskAsync(from.Owner, ct);
            var receiver = target.Owner == from.Owner ? sender : await _svc.OwnerMaskAsync(target.Owner, ct);
            string Prepared(string? value) => receiver(sender(value ?? ""));
            return $"Agent \"{Prepared(message.FromTitle ?? from.Title)}\" sent a message to \"{Prepared(target.Title)}\": " +
                Truncate(Prepared(text), 300);
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            return $"Agent #{ChatFormatting.Tag(from.Id)} sent a message to #{ChatFormatting.Tag(target.Id)}.";
        }
    }

    private static string Truncate(string text, int max) =>
        text.Length <= max ? text : text[..max] + "…";
}
