using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using AgentHub.Api.Models;
using AgentHub.Api.Chat;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Events;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>
/// Told when a decision request opens and when it closes, whoever closed it. The chat relays
/// implement it so a request answered in one place stops looking open everywhere else; a new relay
/// (Teams, #99) plugs in by registering one more implementation, without touching the request
/// flow. Every implementation catches its own failures: a relay that is down must not fail the
/// agent's request or the person's answer.
/// </summary>
public interface IDecisionObserver
{
    Task OpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct = default);
    Task ResolvedAsync(DecisionRequest request, CancellationToken ct = default);
}

/// <summary>What one person sees of a request: the request, its session and whether they may answer it.</summary>
public sealed record DecisionView(string Id, string SessionId, string? SessionTitle, string Owner, string Question,
    IReadOnlyList<string> Options, bool AllowText, string? Context, string Urgency, DateTime? DeadlineAt, string Status,
    string? Answer, int? AnswerOption, string? AnsweredBy, string? AnsweredVia, DateTime CreatedAt, DateTime? ResolvedAt,
    bool CanAnswer);

/// <summary>The agent's request as the in-pod tool sends it.</summary>
public sealed record DecisionRequestBody(string? Question, IReadOnlyList<string>? Options, bool? AllowText,
    string? Context, string? Urgency, int? DeadlineMinutes);

/// <summary>An answer: one of the offered options by its index, or typed text.</summary>
public sealed record DecisionAnswerBody(int? Option, string? Text);

public sealed class DecisionRefusedException(int status, string code) : Exception(code)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
}

/// <summary>
/// The decision-request flow (docs/decision-requests.md), shared by the agent's callback, the web
/// API and the chat relays so that each enforces the same rules: who may answer, what an answer
/// must look like, and that the first answer wins.
/// </summary>
public sealed class DecisionRequestService(
    IDecisionRequestStore store,
    ISessionStore sessions,
    ISessionAccessService access,
    ISessionService sessionTexts,
    IEnumerable<INotifier> notifiers,
    IEnumerable<IDecisionObserver> observers,
    ISessionEventBus? events = null,
    ISessionSharingService? sharing = null,
    ISecretRequestStore? secretRequests = null,
    IConfiguration? configuration = null,
    ILogger<DecisionRequestService>? log = null,
    TimeProvider? time = null)
{
    /// <summary>
    /// Bounds a session's open requests. Each one is posted to every chat relay; an agent in a
    /// loop must not be able to flood the owner's phone.
    /// </summary>
    public const int MaxOpen = 5;
    public const int MaxQuestion = 500;
    public const int MaxContext = 4000;
    public const int MaxOptions = 10;
    public const int MaxOption = 100;
    public const int MaxText = 4000;
    /// <summary>A week: longer than any agent's turn could usefully wait, short enough that a
    /// forgotten request does not sit in the inbox for good.</summary>
    public const int MaxDeadlineMinutes = 7 * 24 * 60;
    public const string EventKind = "decisions";
    /// <summary>The notifier event of a new request.</summary>
    public const string EventType = "decision";

    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private readonly string? _origin = configuration?["FrontendOrigin"]?.TrimEnd('/');

    // ------------------------------------------------------------------ agent side

    internal async Task<bool> UseIndicesAsync(string owner, CancellationToken ct) =>
        (await sessionTexts.ListSessionSecretsAsync(owner, ct)).Any(s => s.Delivery == SessionSecretDelivery.Browser);

    public Task<DecisionRequest> CreateAsync(SessionRecord session, DecisionRequestBody body, CancellationToken ct = default)
        => CreateCoreAsync(session, body, null, ct);

    internal Task<DecisionRequest> AskResumeAsync(SessionRecord session, string question, string reason, string binding, CancellationToken ct)
        => CreateCoreAsync(session, new(question, ["Keep paused", "Allow one resume"], false, reason, null, 10), binding, ct);

    private async Task<DecisionRequest> CreateCoreAsync(SessionRecord session, DecisionRequestBody body, string? binding, CancellationToken ct)
    {
        if (OneLine(body.Question, MaxQuestion) is null) throw new DecisionRefusedException(400, "question_required");
        // Told apart as the agent wrote them: the index of the answer is a place in this list.
        var offered = (body.Options ?? []).Where(o => OneLine(o, MaxOption) is not null)
            .DistinctBy(o => OneLine(o, MaxOption), StringComparer.Ordinal).ToList();
        if (offered.Count > MaxOptions) throw new DecisionRefusedException(400, "too_many_options");
        var urgency = string.IsNullOrWhiteSpace(body.Urgency) ? DecisionUrgency.Normal : body.Urgency.Trim().ToLowerInvariant();
        if (!DecisionUrgency.IsValid(urgency)) throw new DecisionRefusedException(400, "invalid_urgency");
        if (body.DeadlineMinutes is < 1 or > MaxDeadlineMinutes) throw new DecisionRefusedException(400, "invalid_deadline");
        var now = _time.GetUtcNow().UtcDateTime;

        // Once, before the first copy exists: the inbox, the chats, the history and people the session is
        // shared with then all read the same text. Before the cut as well, which could split a value.
        IReadOnlyList<string> texts;
        bool indices;
        try
        {
            indices = await UseIndicesAsync(session.Owner, ct);
            texts = await sessionTexts.MaskSessionTextsAsync(session.Id, [session.Title, body.Question!, body.Context ?? "", .. offered], ct);
        }
        catch (Exception e) when (!ct.IsCancellationRequested)
        {
            log?.LogWarning(e, "The texts of a decision request of session {Id} could not be prepared", session.Id);
            throw new DecisionRefusedException(503, "temporarily_unavailable_try_again");
        }
        var question = OneLine(texts[1], MaxQuestion) ?? throw new DecisionRefusedException(400, "question_required");
        var options = texts.Skip(3).Select(o => OneLine(o, MaxOption) ?? "").ToList();

        var open = (await store.ListBySessionAsync(session.Id, 500, ct)).Where(r => r.Status == DecisionRequest.Pending).ToList();
        // An agent that asks the same question again — a retried tool call, a resumed turn — waits
        // on the open request instead of posting it twice.
        // Tie retries to the original question even when several labels have the same display text.
        var key = Convert.ToHexString(HMACSHA256.HashData(Encoding.UTF8.GetBytes(session.CallbackToken),
            JsonSerializer.SerializeToUtf8Bytes(new { body.Question, Options = offered })));
        if (open.Where(r => r.ResumeBinding == binding).FirstOrDefault(r => r.RequestKey is not null ? r.RequestKey == key :
            !indices && r.Question == question && r.Options.SequenceEqual(options)) is { } same) return same;
        if (open.Count >= MaxOpen) throw new DecisionRefusedException(429, "too_many_open_decisions");

        var request = new DecisionRequest
        {
            Id = Guid.NewGuid().ToString("n")[..12],
            SessionId = session.Id,
            Owner = session.Owner,
            RequestKey = key, ResumeBinding = binding,
            IndexOnly = indices,
            Question = question,
            Options = options,
            // On unless the agent turned it off: options cover what the agent thought of, and a person
            // whose answer is not among them could otherwise only pick a wrong one or not answer (#795).
            // Without options a typed answer is the only possible one.
            AllowText = options.Count == 0 || body.AllowText != false,
            Context = Paragraphs(texts[2], MaxContext),
            Urgency = urgency,
            DeadlineAt = body.DeadlineMinutes is { } minutes ? now.AddMinutes(minutes) : null,
            CreatedAt = now,
            SessionTitle = texts[0],
            Prepared = true
        };
        await store.CreateAsync(request, ct);
        await sessions.SetQuestionPendingAsync(session.Id, true, ct);
        await PublishAsync(session.Id, ct);
        await NotifyOpenedAsync(session.Titled(texts[0]), request, ct);
        return request;
    }

    /// <summary>The agent's view of its own request; null when it is not this session's.</summary>
    public async Task<DecisionRequest?> GetForSessionAsync(SessionRecord session, string id, CancellationToken ct = default)
    {
        await ExpireDueAsync(ct);
        return await store.GetAsync(id, ct) is { } r && r.SessionId == session.Id ? r : null;
    }

    /// <summary>The agent withdraws its request. Returns the final state, which is "answered" when
    /// an answer won the race.</summary>
    public async Task<DecisionRequest?> CancelAsync(SessionRecord session, string id, CancellationToken ct = default)
    {
        if (await store.GetAsync(id, ct) is not { } r || r.SessionId != session.Id) return null;
        if (await store.ResolveAsync(id, new DecisionResolution(DecisionRequest.Cancelled), ct) is { } closed)
        {
            await AfterResolvedAsync(closed, ct);
            return closed;
        }
        return await store.GetAsync(id, ct);
    }

    // ------------------------------------------------------------------ people's side

    /// <summary>
    /// Answers a request as <paramref name="principal"/>. Only the owner and the session's
    /// collaborators may: they can already type into its terminal, where they could answer the
    /// same question in the conversation. A viewer reads it and cannot answer.
    /// </summary>
    public async Task<DecisionRequest> AnswerAsync(string principal, string id, DecisionAnswerBody answer, string via,
        CancellationToken ct = default, SharedReceipt? receipt = null)
    {
        await ExpireDueAsync(ct);
        if (await store.GetAsync(id, ct) is not { } request) throw new DecisionRefusedException(404, "not_found");
        var level = await LevelAsync(principal, request.SessionId, ct);
        // Somebody who cannot see the session is told nothing about the request either.
        if (level == SessionAccessLevel.None) throw new DecisionRefusedException(404, "not_found");
        if (level < SessionAccessLevel.Collaborator || request.ResumeBinding is not null && request.Owner != principal) throw new DecisionRefusedException(403, "decision_not_allowed");
        if (request.Status != DecisionRequest.Pending) throw new DecisionRefusedException(409, "decision_closed");

        DecisionResolution resolution;
        if (answer.Option is { } index)
        {
            if (index < 0 || index >= request.Options.Count) throw new DecisionRefusedException(400, "invalid_option");
            // The agent gets the option as the request offers it to people, except from a row that cannot be
            // completed right now.
            var shown = await ShownAsync(request, ct);
            resolution = new DecisionResolution(DecisionRequest.Answered, shown.Prepared ? shown.Options[index] : request.Options[index], index,
                principal, via, shown.Options[index]);
        }
        else
        {
            if (!request.AllowText) throw new DecisionRefusedException(400, "option_required");
            // Refused rather than cut: the agent would act on half of what the person wrote, and
            // nobody would notice.
            var text = Paragraphs(answer.Text, int.MaxValue) ?? throw new DecisionRefusedException(400, "answer_required");
            if (text.Length > MaxText) throw new DecisionRefusedException(400, "answer_too_long");
            resolution = new DecisionResolution(DecisionRequest.Answered, text, null, principal, via, await AnswerTextAsync(request.SessionId, text, ct));
        }

        if (receipt is not null) resolution = resolution with { Receipt = receipt };
        var closed = await store.ResolveAsync(id, resolution, ct) ?? throw new DecisionRefusedException(409, "decision_closed");
        return await AfterResolvedAsync(closed, ct);
    }

    /// <summary>
    /// Open requests the principal can see: of their own sessions and of sessions shared with
    /// them, each marked with whether they may answer it.
    /// </summary>
    public async Task<IReadOnlyList<DecisionView>> ListPendingAsync(string principal, CancellationToken ct = default)
    {
        await ExpireDueAsync(ct);
        var shared = await SharedAsync(principal, ct);
        var pending = await ShownAsync(await store.ListPendingAsync(principal, shared.Keys.ToList(), ct), ct);
        var list = new List<DecisionView>(pending.Count);
        foreach (var r in pending)
        {
            var level = r.Owner == principal ? SessionAccessLevel.Owner : shared.GetValueOrDefault(r.SessionId, SessionAccessLevel.None);
            if (level == SessionAccessLevel.None) continue;
            list.Add(View(r, level));
        }
        return list;
    }

    /// <summary>One request, for anybody who can see its session; null otherwise.</summary>
    public async Task<DecisionView?> GetAsync(string principal, string id, CancellationToken ct = default)
    {
        await ExpireDueAsync(ct);
        if (await store.GetAsync(id, ct) is not { } r) return null;
        var level = await LevelAsync(principal, r.SessionId, ct);
        return level == SessionAccessLevel.None ? null : View(await ShownAsync(r, ct), level);
    }

    /// <summary>A session's requests of every state — who answered what, when and where.</summary>
    public async Task<IReadOnlyList<DecisionView>?> HistoryAsync(string principal, string sessionId, CancellationToken ct = default)
    {
        var level = await LevelAsync(principal, sessionId, ct);
        if (level == SessionAccessLevel.None) return null;
        await ExpireDueAsync(ct);
        var list = new List<DecisionView>();
        foreach (var r in await ShownAsync(await store.ListBySessionAsync(sessionId, 200, ct), ct)) list.Add(View(r, level));
        return list;
    }

    /// <summary>Closes the requests whose deadline passed. Called on every read instead of from a
    /// timer: the agent polls its request every few seconds while it waits, so it sees the expiry
    /// as promptly as a sweeper would make it, and there is no background job to coordinate
    /// across replicas.</summary>
    public async Task ExpireDueAsync(CancellationToken ct = default)
    {
        foreach (var closed in await store.ExpireDueAsync(_time.GetUtcNow().UtcDateTime, ct))
            await AfterResolvedAsync(closed, ct);
    }

    // ------------------------------------------------------------------ internals

    public const string NotShown = "(This text cannot be shown right now.)";

    // Stored with the answer, so that the history keeps saying the same.
    private async Task<string> AnswerTextAsync(string sessionId, string text, CancellationToken ct)
    {
        try { return await sessionTexts.MaskSessionSecretsAsync(sessionId, text, ct).WaitAsync(CompletionLimit, ct); }
        catch (Exception e) when (!ct.IsCancellationRequested)
        {
            log?.LogWarning(e, "The text of an answer in session {Id} could not be prepared", sessionId);
            return NotShown;
        }
    }

    // What a reader, or somebody who answers, waits for the cluster at most. Slack's window has to open within three seconds.
    private static readonly TimeSpan CompletionLimit = TimeSpan.FromSeconds(2);
    // The inbox is polled. While the cluster does not answer, one reader in this time asks it, not all.
    private static readonly TimeSpan CompletionPause = TimeSpan.FromSeconds(30);
    private long _completeAfter;

    /// <summary>A request as people read it; see the list below.</summary>
    public async Task<DecisionRequest> ShownAsync(DecisionRequest request, CancellationToken ct = default) =>
        (await ShownAsync([request], ct))[0];

    /// <summary>Requests as people read them: with the answer's text for people in place of the agent's. A row
    /// without its texts gets them here, once, so later readers need no cluster call. Until that works its
    /// texts are placeholders.</summary>
    private async Task<IReadOnlyList<DecisionRequest>> ShownAsync(IReadOnlyList<DecisionRequest> requests, CancellationToken ct)
    {
        var completed = new Dictionary<string, DecisionRequest>(StringComparer.Ordinal);
        foreach (var session in requests.Where(r => !r.Complete).GroupBy(r => r.SessionId))
        {
            if (_time.GetUtcNow().UtcTicks < Volatile.Read(ref _completeAfter)) break;
            try
            {
                using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
                limit.CancelAfter(CompletionLimit);
                var title = (await sessions.GetByIdAsync(session.Key, limit.Token))?.Title;
                var texts = await sessionTexts.MaskSessionTextsAsync(session.Key,
                    [title ?? "", .. session.SelectMany(r => (string[])[r.Question, r.Context ?? "", r.Answer ?? "", .. r.Options])], limit.Token)
                    .WaitAsync(limit.Token);
                var at = 1;
                foreach (var r in session)
                {
                    string question = texts[at++], context = texts[at++], answer = texts[at++];
                    var shown = r with
                    {
                        Prepared = true,
                        SessionTitle = r.SessionTitle ?? (title is null ? null : texts[0]),
                        Question = r.Prepared ? r.Question : question,
                        Context = r.Prepared || r.Context is null ? r.Context : context,
                        Options = r.Options.Select(option => { var text = texts[at++]; return r.Prepared ? option : text; }).ToList(),
                        AnswerShown = r.AnswerShown ?? (r.Answer is null ? null : answer)
                    };
                    await store.CompleteAsync(shown, limit.Token);
                    completed[r.Id] = shown;
                }
            }
            catch (Exception e) when (!ct.IsCancellationRequested)
            {
                Volatile.Write(ref _completeAfter, (_time.GetUtcNow() + CompletionPause).UtcTicks);
                log?.LogWarning(e, "The texts of the decision requests of session {Id} could not be completed", session.Key);
            }
        }
        return requests.Select(r => completed.TryGetValue(r.Id, out var shown) || r.Complete
            ? (shown ?? r) with { Answer = (shown ?? r).AnswerShown }
            : r with
            {
                Question = r.Prepared ? r.Question : NotShown,
                Context = r.Prepared || r.Context is null ? r.Context : NotShown,
                Options = r.Prepared ? r.Options : r.Options.Select(_ => NotShown).ToList(),
                Answer = r.Answer is null ? null : r.AnswerShown ?? NotShown
            }).ToList();
    }

    private async Task<SessionAccessLevel> LevelAsync(string principal, string sessionId, CancellationToken ct)
        => (await access.ResolveUserAsync(principal, sessionId, ct))?.Level ?? SessionAccessLevel.None;

    private async Task<Dictionary<string, SessionAccessLevel>> SharedAsync(string principal, CancellationToken ct)
    {
        if (sharing is null) return new();
        try
        {
            return (await sharing.ListSharedWithAsync(principal, ct)).ToDictionary(
                s => s.Id,
                s => Enum.TryParse<SessionAccessLevel>(s.AccessRole, true, out var level) ? level : SessionAccessLevel.Viewer,
                StringComparer.Ordinal);
        }
        // Community edition: nothing is shared, and the owner's own requests are still listed.
        catch (LicenseRequiredException) { return new(); }
    }

    // The title of the prepared request, never the session's own.
    private static DecisionView View(DecisionRequest r, SessionAccessLevel level)
    {
        var title = r.SessionTitle ?? $"#{ChatFormatting.Tag(r.SessionId)}";
        return new DecisionView(r.Id, r.SessionId, title, r.Owner, r.Question, r.Options, r.AllowText, r.Context,
            r.Urgency, r.DeadlineAt, r.Status, r.Answer, r.AnswerOption, r.AnsweredBy, r.AnsweredVia, r.CreatedAt,
            r.ResolvedAt, level >= SessionAccessLevel.Collaborator && (r.ResumeBinding is null || level == SessionAccessLevel.Owner) && r.Status == DecisionRequest.Pending);
    }

    private async Task<DecisionRequest> AfterResolvedAsync(DecisionRequest closed, CancellationToken ct)
    {
        await ClearQuestionIfAnsweredAsync(closed.SessionId, closed.Owner, ct);
        await PublishAsync(closed.SessionId, ct);
        var shown = await ShownAsync(closed, ct);
        foreach (var observer in observers.OrderBy(o => o is SharedChatRelay))
        {
            try { await observer.ResolvedAsync(shown, ct); }
            catch (Exception e) when (e is not OperationCanceledException)
            { log?.LogWarning(e, "A decision observer failed on a closed request"); }
        }
        return shown;
    }

    // The session was flagged as waiting for its owner when it asked; once nothing it asked for
    // is open — no decision, no secret — the flag is the agent's own business again.
    private async Task ClearQuestionIfAnsweredAsync(string sessionId, string owner, CancellationToken ct)
    {
        await SessionQuestionFlag.ClearAsync(sessions, secretRequests, store, owner, sessionId, ct);
    }

    private async Task PublishAsync(string sessionId, CancellationToken ct)
    {
        if (events is null) return;
        try { await events.PublishAsync(sessionId, EventKind, ct); }
        catch (Exception e) when (e is not OperationCanceledException)
        { log?.LogWarning(e, "Could not publish a decision event"); }
    }

    private async Task NotifyOpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct)
    {
        foreach (var observer in observers.Where(o => o is not SharedChatRelay))
        {
            try { await observer.OpenedAsync(session, request, ct); }
            catch (Exception e) when (e is not OperationCanceledException)
            { log?.LogWarning(e, "A decision observer failed on a new request"); }
        }
        // Telegram and Slack post the request themselves, with buttons, as observers above. The
        // event has a type of its own so that their notifiers, which open a conversation and route
        // its plain replies into the terminal on "question", stay out of it; the notifiers without
        // an observer (Signal, the n8n webhook) still tell the owner, with a link to answer.
        var link = _origin is null ? "the web app" : $"{_origin}/s/{Uri.EscapeDataString(session.Id)}?decision={request.Id}";
        var options = request.Options.Count == 0 ? ""
            : $" Options: {string.Join(" | ", request.Options)}{(request.AllowText ? ", or your own words" : "")}.";
        var message = $"The agent asks for a decision: {request.Question}{options} Answer in {link}";
        await Task.WhenAll(notifiers.Select(n => n is Chat.Signal.SignalNotifier signal
            ? signal.NotifyAsync(session, EventType, message, ct, request.Id)
            : n.NotifyAsync(session, EventType, message, ct)));
        foreach (var relay in observers.OfType<SharedChatRelay>())
            await relay.OpenedAsync(session, request, ct);
    }

    // The agent's text goes into every chat relay; one line, bounded, so a question cannot fake
    // further lines of the message around it.
    internal static string? OneLine(string? value, int max)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var line = new string(value.Select(c => char.IsControl(c) ? ' ' : c).ToArray()).Trim();
        return line.Length == 0 ? null : line.Length > max ? line[..max] : line;
    }

    // Context and typed answers keep their line breaks, which carry meaning in a list of trade-offs;
    // every other control character goes.
    internal static string? Paragraphs(string? value, int max)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var text = new string(value.Replace("\r\n", "\n").Select(c => c == '\n' || !char.IsControl(c) ? c : ' ').ToArray()).Trim();
        return text.Length == 0 ? null : text.Length > max ? text[..max] : text;
    }
}
