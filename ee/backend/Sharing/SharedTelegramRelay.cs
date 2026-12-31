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
    ILogger<SharedTelegramRelay> log, IAgentPodRequests? pods = null, IConfiguration? configuration = null) : ICompletionObserver, IDecisionObserver
{
    public const string Prefix = "📨 Shared by ";
    public const string Action = "shared:";
    public string Platform => "shared-telegram";
    public bool Enabled => options.CanRun && license.Enabled;

    public Task CompleteAsync(SessionRecord session, string message, CancellationToken ct) =>
        DeliverAsync(session, message, null, ct);

    public Task NotifyAsync(SessionRecord session, string eventType, string message, CancellationToken ct = default) =>
        eventType is "finished" or "failed" ? CompleteAsync(session, message, ct) : Task.CompletedTask;

    public Task ApprovalAsync(SessionRecord session, CancellationToken ct) =>
        DeliverAsync(session, $"An approval is waiting for {session.Owner}.", null, ct);

    public Task OpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct = default) =>
        DeliverAsync(session, TelegramDecisionRelay.Body(request), request, ct);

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
            // Mask before splitting. Button labels use numbers so an option cannot bypass masking.
            var header = Prefix + await sessions.MaskSessionSecretsAsync(session.Id,
                session.Owner + "\n" + ChatFormatting.Header(session.Id, session.Title) + "\n", ct);
            var intro = targets.All(t => t.Introduced) ? "" : await sessions.MaskSessionSecretsAsync(session.Id,
                $"{session.Owner} shared this session with you. Turn off messages below or in Shared with you.\n", ct);
            var body = await sessions.MaskSessionSecretsAsync(session.Id, message, ct);
            var chunks = ChatFormatting.Split(body, 4000 - header.Length - intro.Length);
            foreach (var target in targets)
            {
                for (int i = 0; i < chunks.Count; i++)
                {
                    if (i > 0) await Task.Delay(1100, ct);
                    var opening = i == 0 && !target.Introduced ? intro : "";
                    var mid = await telegram.SendMessageAsync(target.Chat, header + opening + chunks[i], null,
                        Keyboard(question), ct, async () => await store.CurrentAsync(target, ct) &&
                            (ordinary is null || await store.OpenAsync(ordinary.Value, ct)));
                    if (mid is null) break;
                    await store.RecordAsync(target, mid, question?.Id, ct, ordinary);
                    if (ordinary is { } key && !await store.OpenAsync(key, ct))
                    {
                        await UpdateCopyAsync(new(target, mid, null, key), ct);
                        break;
                    }
                    // The closing observer on a different replica may already have read the receipts.
                    if (question is not null && await requests.GetAsync(question.Id, ct) is { } latest &&
                        latest.Status != DecisionRequest.Pending)
                    {
                        await CloseAsync(new(target, mid, question.Id), latest, ct);
                        break;
                    }
                }
            }
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            log.LogWarning(ex, "Shared chat delivery failed for session {Id}", session.Id);
        }
    }

    public async Task ResolvedAsync(DecisionRequest request, CancellationToken ct = default)
    {
        if (!Enabled) return;
        foreach (var receipt in await store.ReceiptsAsync(request.Id, null, null, ct))
            await CloseAsync(receipt, request, ct);
    }

    private async Task CloseAsync(SharedReceipt receipt, DecisionRequest request, CancellationToken ct)
    {
        var target = receipt.Target;
        if (request.SessionId != target.Session || request.Owner != target.Owner) return;
        var text = Prefix + await sessions.MaskSessionSecretsAsync(target.Session,
            $"{target.Owner}\n{request.Question}\n{DecisionRelayText.Closed(request)}", ct);
        await telegram.EditMessageTextAsync(target.Chat, receipt.Message, text, null, ct,
            () => store.CurrentAsync(target, ct));
    }

    public async Task HandleAsync(TelegramUpdate update, DecisionRequestService decisions, CancellationToken ct)
    {
        var message = update.Kind == TelegramUpdateKind.Callback ? update.MessageId : update.ReplyToMessageId;
        if (!Enabled || update.PrivateSender != update.ChatId || message is null || update.File is not null) return;
        var delivery = (await store.ReceiptsAsync(null, update.ChatId, message, ct)).SingleOrDefault();
        if (delivery is null || !await store.CurrentAsync(delivery.Target, ct)) return;
        var target = delivery.Target;
        if (update.CallbackData == Action + "off")
        {
            if (await store.SetAsync(target.Recipient, target.Session, false, ct, target))
                await telegram.AnswerCallbackAsync(update.CallbackId!, "Messages turned off.", ct);
            return;
        }
        if (delivery.Question is { } question)
        {
            if (update.SharedReply && !string.IsNullOrWhiteSpace(update.Text))
                await AnswerCopyAsync(delivery, question, update.Text, ct);
            return;
        }
        if (delivery.Decision is not { } id) return;
        DecisionAnswerBody answer;
        if (update.Kind == TelegramUpdateKind.Callback)
        {
            if (update.CallbackData is not { } data || !data.StartsWith(Action, StringComparison.Ordinal) ||
                !int.TryParse(data.AsSpan(Action.Length), out var index)) return;
            answer = new(index, null);
        }
        else answer = new(null, update.Text);

        if (await sessions.GetSessionAsync(target.Owner, target.Session, ct) is null ||
            !await store.CurrentAsync(target, ct)) return;
        try
        {
            await decisions.AnswerAsync(target.Recipient, id, answer, "telegram", ct, delivery);
        }
        catch (DecisionRefusedException)
        {
            // The winning replica edits all delivered copies, including this one.
        }
    }
}
