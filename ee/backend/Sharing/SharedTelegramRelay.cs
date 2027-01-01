// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Licensing;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Ee.Sharing;

/// <summary>Copies have their own route. They never pin a chat or change the owner's binding.</summary>
public sealed partial class SharedTelegramRelay(SharedChatStore store, TelegramOptions options, TelegramClient telegram,
    ISessionService sessions, IDecisionRequestStore requests, IEnterpriseLicense license,
    ILogger<SharedTelegramRelay> log, Func<DecisionRequestService> getDecisions, ChatTitles titles, IAgentPodRequests? pods = null,
    IConfiguration? configuration = null, IHostApplicationLifetime? lifetime = null) : ICompletionObserver, IDecisionObserver
{
    public const string Prefix = "📨 Shared by ";
    public const string Action = "shared:";
    public string Platform => "shared-telegram";
    public bool Enabled => options.CanRun && license.Enabled;

    // Bound the in-memory backlog. The hook must never wait for the bot or transfer
    // its short request deadline to copies. Restarting the hub can drop queued work.
    private readonly HashSet<Task> _pending = [];

    public Task DrainAsync()
    {
        lock (_pending) return Task.WhenAll(_pending);
    }

    private Task Queue(Func<CancellationToken, Task> work)
    {
        if (!Enabled) return Task.CompletedTask;
        lock (_pending)
        {
            if (_pending.Count >= 128)
            {
                log.LogWarning("Shared Telegram queue full");
                return Task.CompletedTask;
            }
            var task = Task.Run(async () =>
            {
                using var limit = CancellationTokenSource.CreateLinkedTokenSource(lifetime?.ApplicationStopping ?? default);
                limit.CancelAfter(TimeSpan.FromMinutes(2));
                try { await work(limit.Token); }
                catch (Exception ex) { log.LogWarning(ex, "Shared Telegram delivery failed"); }
            });
            _pending.Add(task);
            _ = task.ContinueWith(done => { lock (_pending) _pending.Remove(done); }, TaskScheduler.Default);
        }
        return Task.CompletedTask;
    }

    private async Task ForRecipientAsync(Func<CancellationToken, Task> send, CancellationToken ct)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(TimeSpan.FromSeconds(45));
        try { await send(limit.Token); }
        catch (Exception ex) { log.LogWarning(ex, "Shared Telegram recipient unavailable"); }
    }

    public Task CompleteAsync(SessionRecord session, string message, CancellationToken ct) =>
        Queue(token => DeliverAsync(session, message, null, token));

    public Task NotifyAsync(SessionRecord session, string eventType, string message, CancellationToken ct = default) =>
        eventType is "finished" or "failed" ? CompleteAsync(session, message, ct) : Task.CompletedTask;

    public Task ApprovalAsync(SessionRecord session, CancellationToken ct) =>
        Queue(token => DeliverAsync(session, $"An approval is waiting for {session.Owner}.", null, token));

    public Task OpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct = default) =>
        request.ResumeBinding is not null ? Task.CompletedTask : Queue(token => DeliverAsync(session, TelegramDecisionRelay.Body(request), request, token));

    private static object Keyboard(DecisionRequest? question)
    {
        var rows = new List<object[]>();
        if (question is not null)
            for (int i = 0; i < question.Options.Count; i++)
                rows.Add([new { text = $"Option {i + 1}", callback_data = Action + i }]);
        rows.Add([new { text = "Turn off messages", callback_data = Action + "off" }]);
        return new { inline_keyboard = rows };
    }

    private async Task DeliverAsync(SessionRecord session, string message, DecisionRequest? question, CancellationToken ct, Guid? ordinary = null)
    {
        if (!Enabled) return;
        try
        {
            var targets = await store.CandidatesAsync(session.Id, session.Owner, ct);
            if (targets.Count == 0) return;
            // As the owner's own messages name it: the title is the owner's, and so is the store it is prepared with.
            var title = await titles.ForChatAsync(session.Owner, session.Title, ct);
            // Mask before splitting. Button labels use numbers so an option cannot bypass masking.
            var header = Prefix + await sessions.MaskSessionSecretsAsync(session.Id,
                session.Owner + "\n" + ChatFormatting.Header(session.Id, title) + "\n", ct);
            var intro = targets.All(t => t.Introduced) ? "" : await sessions.MaskSessionSecretsAsync(session.Id,
                $"{session.Owner} shared this session with you. Turn off messages below or in Shared with you.\n", ct);
            var body = await sessions.MaskSessionSecretsAsync(session.Id, message, ct);
            var chunks = ChatFormatting.Split(body, 4000 - header.Length - intro.Length);
            await Task.WhenAll(targets.Select(target => ForRecipientAsync(async token =>
            {
                for (int i = 0; i < chunks.Count; i++)
                {
                    if (i > 0) await Task.Delay(1100, token);
                    var opening = i == 0 && !target.Introduced ? intro : "";
                    var mid = await telegram.SendMessageAsync(target.Chat, header + opening + chunks[i], null,
                        Keyboard(question), token, async () => await store.CurrentAsync(target, token) &&
                            (ordinary is null || await store.OpenAsync(ordinary.Value, token, includeNotice: true)));
                    if (mid is null) break;
                    await store.RecordAsync(target, mid, question?.Id, token, ordinary);
                    if (ordinary is { } key && !await store.OpenAsync(key, token, includeNotice: true))
                    {
                        await UpdateCopyAsync(new(target, mid, null, key), token);
                        break;
                    }
                    // The closing observer on a different replica may already have read the receipts.
                    if (question is not null && await requests.GetAsync(question.Id, token) is { } latest &&
                        latest.Status != DecisionRequest.Pending)
                    {
                        var shown = await getDecisions().ShownAsync(latest, token);
                        await CloseAsync(new(target, mid, question.Id), shown, token);
                        break;
                    }
                }
            }, ct)));
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            log.LogWarning(ex, "Shared chat delivery failed for session {Id}", session.Id);
        }
    }

    public Task ResolvedAsync(DecisionRequest request, CancellationToken ct = default) => Queue(async token =>
    {
        var copies = await store.ReceiptsAsync(request.Id, null, null, token);
        await Task.WhenAll(copies.Select(copy => ForRecipientAsync(t => CloseAsync(copy, request, t), token)));
    });

    private async Task CloseAsync(SharedReceipt receipt, DecisionRequest request, CancellationToken ct)
    {
        var target = receipt.Target;
        if (request.SessionId != target.Session || request.Owner != target.Owner) return;
        var text = Prefix + await sessions.MaskSessionSecretsAsync(target.Session,
            $"{target.Owner}\n{request.Question}\n{DecisionRelayText.Closed(request)}", ct);
        await telegram.EditMessageTextAsync(target.Chat, receipt.Message, text, null, ct,
            () => store.CurrentAsync(target, ct));
    }

    private const string Invalid = "This message is no longer valid.";
    private const string Retry = "Could not check this reply. Please try again.";

    public async Task HandleAsync(TelegramUpdate update, DecisionRequestService decisions, CancellationToken ct)
    {
        if (update.PrivateSender != update.ChatId) return;
        string notice;
        try { notice = await AnswerAsync(update, decisions, ct); }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            log.LogWarning(ex, "Shared Telegram reply check failed");
            notice = Retry;
        }
        if (update.CallbackId is { } callback)
            await telegram.AnswerCallbackAsync(callback, notice, ct);
        else
            await telegram.SendMessageAsync(update.ChatId, notice, null, null, ct);
    }

    private async Task<string> AnswerAsync(TelegramUpdate update, DecisionRequestService decisions, CancellationToken ct)
    {
        var message = update.Kind == TelegramUpdateKind.Callback ? update.MessageId : update.ReplyToMessageId;
        if (!Enabled || message is null || update.File is not null) return Invalid;
        var delivery = (await store.ReceiptsAsync(null, update.ChatId, message, ct)).SingleOrDefault();
        if (delivery is null || !await store.CurrentAsync(delivery.Target, ct)) return Invalid;
        var target = delivery.Target;
        if (update.CallbackData == Action + "off")
            return await store.SetAsync(target.Recipient, target.Session, false, ct, target)
                ? "Messages turned off." : Invalid;
        if (delivery.Question is { } question && update.SharedReply && !string.IsNullOrWhiteSpace(update.Text))
            return await AnswerCopyAsync(delivery, question, update.Text, ct);
        if (delivery.Decision is not { } id) return "This message does not accept replies.";
        DecisionAnswerBody answer;
        if (update.Kind == TelegramUpdateKind.Callback)
        {
            if (update.CallbackData is not { } data || !data.StartsWith(Action, StringComparison.Ordinal) ||
                !int.TryParse(data.AsSpan(Action.Length), out var index)) return Invalid;
            answer = new(index, null);
        }
        else answer = new(null, update.Text);

        if (await sessions.GetSessionAsync(target.Owner, target.Session, ct) is null ||
            !await store.CurrentAsync(target, ct)) return Invalid;
        try
        {
            await decisions.AnswerAsync(target.Recipient, id, answer, "telegram", ct, delivery);
            return "Answer accepted.";
        }
        catch (DecisionRefusedException e)
        {
            if (!await store.CurrentAsync(target, ct)) return Invalid;
            if (e.Code == "decision_closed" && await requests.GetAsync(id, ct) is { AnsweredBy: { } actor })
            {
                var name = await sessions.MaskSessionSecretsAsync(target.Session, actor, ct);
                return await store.CurrentAsync(target, ct) ? $"Already answered by {name}." : Invalid;
            }
            return DecisionRelayText.Refused(e.Code);
        }
    }
}
