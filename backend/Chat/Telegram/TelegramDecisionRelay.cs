using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Chat.Telegram;

/// <summary>
/// Posts a decision request (docs/decision-requests.md) to the session's Telegram conversation,
/// or the owner's linked DM, with one button per option; a reply to the message is a typed answer.
/// <see cref="TelegramUpdateService"/> takes the press or the reply to
/// <see cref="DecisionRequestService"/>, the same path as the web app. Once the request is closed
/// anywhere, the message is edited to say how and the buttons go. Community feature.
/// </summary>
public sealed class TelegramDecisionRelay(TelegramOptions opts, TelegramClient tg, ChatBindingStore bindings,
    UserDirectory users, IDecisionRequestStore requests, ISessionStore sessions, ILogger<TelegramDecisionRelay> log)
    : IDecisionObserver
{
    public const string Platform = "telegram";
    public const string ReplyHint = "↩️ Reply to this message to answer in your own words.";
    // Telegram cuts a button label at about 64 characters in most clients; the full option is in the text.
    private const int MaxButton = 60;

    public async Task OpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct = default)
    {
        if (!opts.CanRun) return;
        try
        {
            // The same target as a tool approval: the session's conversation when it still is the
            // owner's linked chat, else the owner's DM. A stale binding never gets the question.
            var user = await users.GetAsync(session.Owner, ct);
            if (user is not { TelegramEnabled: true, TelegramChatId: not null }) return;
            var binding = await bindings.GetAsync(Platform, session.Id, ct);
            var (chatId, threadId) = binding is not null && binding.Owner == session.Owner && binding.ChatId == user.TelegramChatId
                ? (binding.ChatId, binding.ThreadId)
                : (user.TelegramChatId, null);

            var mid = await tg.SendMessageAsync(chatId, Text(session.Id, session.Title, request), threadId, Keyboard(request), ct);
            if (mid is not null) await requests.AddPromptAsync(request.Id, new DecisionPrompt(Platform, chatId, mid), ct);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        { log.LogWarning(e, "Telegram decision prompt failed for session {Id}", session.Id); }
    }

    public async Task ResolvedAsync(DecisionRequest request, CancellationToken ct = default)
    {
        if (!opts.CanRun) return;
        var title = (await sessions.GetByIdAsync(request.SessionId, ct))?.Title;
        foreach (var prompt in request.Prompts.Where(p => p.Platform == Platform))
        {
            try
            {
                if (!await users.IsTelegramTargetAsync(request.Owner, prompt.Channel, ct)) continue;
                // markup null removes the inline keyboard: a closed request must not look answerable.
                await tg.EditMessageTextAsync(prompt.Channel, prompt.MessageRef,
                    $"{ChatFormatting.Header(request.SessionId, title)}\n❓ {request.Question}\n{DecisionRelayText.Closed(request)}", null, ct);
            }
            catch (Exception e) when (e is not OperationCanceledException)
            { log.LogWarning(e, "Could not close the Telegram decision prompt of {Id}", request.Id); }
        }
    }

    /// <summary>The prompt's text (plain, no parse_mode, so the agent's text goes out verbatim).</summary>
    public static string Text(string sessionId, string? title, DecisionRequest r) =>
        ChatFormatting.Header(sessionId, title) + "\n" + Body(r);

    internal static string Body(DecisionRequest r)
    {
        var lines = new List<string> { $"❓ {DecisionRelayText.Urgency(r)}Decision needed: {r.Question}" };
        if (DecisionRelayText.Context(r) is { } context) lines.Add(context);
        for (var i = 0; i < r.Options.Count; i++) lines.Add($"{i + 1}. {r.Options[i]}");
        if (DecisionRelayText.Hint(r, ReplyHint) is { } hint) lines.Add(hint);
        return string.Join("\n", lines);
    }

    public static object? Keyboard(DecisionRequest r) => r.Options.Count == 0 ? null : new
    {
        inline_keyboard = r.Options.Select((option, i) => new object[]
        {
            new { text = $"{i + 1}. {(option.Length <= MaxButton ? option : option[..MaxButton] + "…")}", callback_data = DecisionAction.Option(i, r.Id) }
        }).ToArray()
    };
}
