using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Chat.Telegram;

/// <summary>
/// Notifier that mirrors a session into the owner's Telegram chat: on every
/// "question" event it sends the agent's question (split across messages when
/// long), on finished/failed a closing line. Replies are handled by the
/// Telegram poll service. Community feature — no license required.
/// </summary>
public sealed class TelegramNotifier : ICompletionObserver, IAccountChat
{
    public bool Enabled => _opts.CanRun;
    public string Platform => "telegram";
    private readonly ChatCompletions? _completions;
    private readonly ChatTitles _titles;
    private readonly TelegramOptions _opts;
    private readonly TelegramClient _tg;
    private readonly ChatBindingStore _bindings;
    private readonly UserDirectory _users;
    private readonly TelegramConversationFactory _conversations;
    private readonly WorkingIndicator _indicator;
    private readonly ILogger<TelegramNotifier> _log;

    public TelegramNotifier(TelegramOptions opts, TelegramClient tg, ChatBindingStore bindings,
        UserDirectory users, TelegramConversationFactory conversations, WorkingIndicator indicator,
        ILogger<TelegramNotifier> log, ChatTitles titles, ChatCompletions? completions = null)
    {
        _completions = completions;
        _titles = titles;
        _opts = opts; _tg = tg; _bindings = bindings; _users = users; _conversations = conversations;
        _indicator = indicator;
        _log = log;
    }

    public async Task CompleteAsync(SessionRecord s, string message, CancellationToken ct)
    {
        if (!_opts.CanRun) return;
        var user = await _users.GetAsync(s.Owner, ct);
        if (user is not { TelegramEnabled: true, TelegramChatId: { } chat }) return;
        var binding = await _bindings.GetAsync(Platform, s.Id, ct);
        if (binding is null || binding.Owner != s.Owner || binding.ChatId != chat) binding = null;
        _indicator.Stop(s.Id);
        if (binding?.StatusRef is { } status)
        {
            await _tg.DeleteMessageAsync(chat, status, ct);
            await _bindings.SetStatusRefAsync(Platform, s.Id, null, ct);
        }
        // The completion itself is the first message for a job that never asked a question.
        if (binding is null)
        {
            var topic = user.TelegramForum
                ? await _tg.CreateForumTopicAsync(chat, ChatFormatting.SessionLabel(s.Id, ChatTitle.Prepared(message.Split('\n')[0])), ct)
                : null;
            binding = new ChatBinding(Platform, s.Id, s.Owner, chat, topic, null, false);
            await _bindings.UpsertAsync(binding, ct);
        }
        var mid = await _tg.SendMessageAsync(chat, message, binding.ThreadId, null, ct);
        if (mid is not null)
            await _bindings.RecordMessageAsync(Platform, chat, mid, s.Id, ct);
    }

    public async Task<bool> HasConversationAsync(SessionRecord s, CancellationToken ct)
    {
        if (!_opts.CanRun) return false;
        try
        {
            return await _bindings.GetAsync(Platform, s.Id, ct) is { } binding && binding.Owner == s.Owner
                && await _users.IsTelegramTargetAsync(s.Owner, binding.ChatId, ct);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested) { _log.LogWarning(ex, "Telegram lookup failed for session {Id}", s.Id); return false; }
    }

    public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default) =>
        NotifyAsync(s, eventType, message, ct, null);

    internal async Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct,
        Func<string, string, Task>? recordQuestion)
    {
        if (!_opts.CanRun) return;
        try
        {
            var binding = await _bindings.GetAsync("telegram", s.Id, ct);

            // The session produced an event — the working indicator (if any) is obsolete.
            _indicator.Stop(s.Id);

            // Chats get re-linked and users opt out: the stored binding is only a hint —
            // the user row decides where (and whether) to send.
            if (binding is not null && (binding.Owner != s.Owner || !await _users.IsTelegramTargetAsync(s.Owner, binding.ChatId, ct)))
            {
                if (eventType != "question") return; // never send to a stale/opted-out target
                binding = null; // the create path re-validates and re-binds at the current chat
            }

            if (binding?.StatusRef is { } statusRef)
            {
                await _tg.DeleteMessageAsync(binding.ChatId, statusRef, ct);
                await _bindings.SetStatusRefAsync("telegram", s.Id, null, ct);
            }

            // An expiry is terminal like the other two: the thread learns the session is gone.
            if (eventType is "finished" or "failed" or "session-expired")
            {
                var (chatId, threadId) = (binding?.ChatId, binding?.ThreadId);
                // The expiry sweep notifies after the delete, which already removed the binding.
                if (binding is null && await _bindings.GetDeletedAsync("telegram", s.Id, ct) is { } gone
                    && gone.Owner == s.Owner && await _users.IsTelegramTargetAsync(s.Owner, gone.ChatId, ct))
                    (chatId, threadId) = (gone.ChatId, gone.ThreadId);
                if (chatId is not null)
                    foreach (var chunk in ChatFormatting.SessionMessages(s.Id, await _titles.ForChatAsync(s.Owner, s.Title, ct), $"🏁 {eventType} — {message}"))
                        await _tg.SendMessageAsync(chatId, chunk, threadId, null, ct);
                return;
            }
            if (AccountEvents.NeedPerson(eventType))
            {
                if (binding is null) return; // never a reason to open a conversation
                var sent = await _tg.SendMessageAsync(binding.ChatId,
                    ChatFormatting.SessionMessages(s.Id, await _titles.ForChatAsync(s.Owner, s.Title, ct), $"⚠️ {message}")[0], binding.ThreadId, null, ct);
                if (sent is not null) await _bindings.RecordMessageAsync("telegram", binding.ChatId, sent, s.Id, ct);
                return;
            }
            if (eventType != "question") return;

            if (binding is null)
            {
                binding = await _conversations.CreateBindingAsync(s.Id, await _titles.ForChatAsync(s.Owner, s.Title, ct), s.Owner, s.Mode, ct);
                if (binding is null) return; // user not linked / opted out
            }

            // The most recent question owns the chat's plain replies (DM reply-routing mode) —
            // unless the user chose a session with /use: then a notification from another
            // session must not take over, or the next plain message lands somewhere unchosen.
            await _bindings.FollowAsync("telegram", binding.ChatId, s.Id, s.Owner, ct);

            var messages = ChatFormatting.BuildAnswerMessages(s.Id, await _titles.ForChatAsync(s.Owner, s.Title, ct), message);
            for (var i = 0; i < messages.Count; i++)
            {
                if (i > 0) await Task.Delay(1100, ct); // Telegram tolerates ~1 msg/s per chat
                if (i > 0 && !await _users.IsTelegramTargetAsync(s.Owner, binding.ChatId, ct)) return;
                var mid = await _tg.SendMessageAsync(binding.ChatId, messages[i], binding.ThreadId, null, ct);
                if (mid is null)
                {
                    _log.LogWarning("Telegram chunk {Index}/{Count} failed for session {Id} — stopping to avoid silent gaps", i + 1, messages.Count, s.Id);
                    break;
                }
                if (i == 0 && _completions is not null) await _completions.AnsweredAsync(s, Platform, ct);
                if (recordQuestion is not null) await recordQuestion(binding.ChatId, mid);
                await _bindings.RecordMessageAsync("telegram", binding.ChatId, mid, s.Id, ct);
            }
        }
        catch (Exception ex) { _log.LogWarning(ex, "Telegram notify failed for session {Id}", s.Id); }
    }

    /// <summary>
    /// Builds the labeled Telegram messages for one agent answer (pure — exposed for
    /// tests). Telegram messages go out without parse_mode, so the text stays verbatim.
    /// Thin wrapper over the shared <see cref="ChatFormatting.BuildAnswerMessages"/>.
    /// </summary>
    public static IReadOnlyList<string> BuildAnswerMessages(string message)
        => ChatFormatting.BuildAnswerMessages(message);
}
