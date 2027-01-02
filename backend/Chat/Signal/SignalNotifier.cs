using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Chat.Signal;

/// <summary>
/// Notifier that mirrors a session into the owner's Signal chat: on every "question"
/// event it sends the agent's question (split across messages when long), on
/// finished/failed a closing line. Replies are handled by <see cref="SignalReceiveService"/>.
/// Signal has no topics and no message edits — everything is a plain message in the
/// user's own conversation, addressed by their verified number. Community feature —
/// no license required. SECURITY: phone numbers are PII — logs carry owner/session
/// ids only, never the number.
/// </summary>
public sealed class SignalNotifier : IAccountChat
{
    private readonly SignalOptions _opts;
    private readonly SignalClient _signal;
    private readonly ChatBindingStore _bindings;
    private readonly UserDirectory _users;
    private readonly WorkingIndicator _indicator;
    private readonly string _frontendOrigin;
    private readonly ILogger<SignalNotifier> _log;

    private readonly ChatTitles _titles;
    private readonly SignalNotices? _notices;

    public SignalNotifier(SignalOptions opts, SignalClient signal, ChatBindingStore bindings,
        UserDirectory users, WorkingIndicator indicator, IConfiguration cfg, ILogger<SignalNotifier> log, ChatTitles titles, SignalNotices? notices = null)
    {
        _titles = titles;
        _notices = notices;
        _opts = opts; _signal = signal; _bindings = bindings; _users = users; _indicator = indicator;
        _frontendOrigin = (cfg["FrontendOrigin"] ?? "").TrimEnd('/');
        _log = log;
    }

    public async Task<bool> HasConversationAsync(SessionRecord s, CancellationToken ct)
    {
        if (!_opts.CanRun) return false;
        try
        {
            return await _bindings.GetAsync("signal", s.Id, ct) is { } binding && binding.Owner == s.Owner
                && await IsTargetCurrentAsync(binding.Owner, binding.ChatId, ct);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested) { _log.LogWarning(ex, "Signal lookup failed for session {Id}", s.Id); return false; }
    }

    internal bool Enabled => _opts.CanRun;

    public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default) =>
        NotifyAsync(s, eventType, message, ct, null);

    internal async Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct, string? decision, Guid? question = null)
    {
        if (!_opts.CanRun) return;
        async Task<string?> SendAsync(string number, string text, CancellationToken token)
        {
            var started = DateTime.UtcNow;
            var result = await _signal.DeliverAsync(number, text, token, () => IsTargetCurrentAsync(s.Owner, number, token));
            if (_notices is not null)
                await _notices.RecordAsync(s.Id, s.Owner, s.Owner, number, started, result, question, decision);
            return result.Timestamp;
        }
        // Signal has no buttons and no decision relay: a decision request is posted like a
        // question, with the link to answer it in the web app.
        if (eventType == AgentHub.Api.Services.DecisionRequestService.EventType) eventType = "question";
        try
        {
            var binding = await _bindings.GetAsync("signal", s.Id, ct);

            // The session produced an event — the working indicator (if any) is obsolete.
            // On Signal it is a static message (no edits), so remove it best-effort.
            _indicator.Stop(s.Id);

            // Numbers get recycled and users opt out or verify a new number: the stored
            // binding is only a hint — the user row decides where (and whether) to send.
            if (binding is not null && !await IsTargetCurrentAsync(binding.Owner, binding.ChatId, ct))
            {
                if (eventType != "question") return; // never send to a stale/opted-out target
                binding = null; // the create path re-validates and re-binds at the current number
            }

            if (binding?.StatusRef is { } statusRef)
            {
                await _signal.TryDeleteAsync(binding.ChatId, statusRef, ct);
                await _bindings.SetStatusRefAsync("signal", s.Id, null, ct);
            }

            // An expiry is terminal like the other two: the chat learns the session is gone.
            if (eventType is "finished" or "failed" or "session-expired")
            {
                if (binding is not null)
                {
                    var ts = await SendAsync(binding.ChatId, $"🏁 {eventType} — {message}", ct);
                    if (ts is not null)
                        await _bindings.RecordMessageAsync("signal", binding.ChatId, ts, s.Id, ct);
                }
                // The expiry sweep notifies after the delete, which already removed the binding.
                // No reply-routing row then: it would point at a session that no longer exists.
                else if (await _bindings.GetDeletedAsync("signal", s.Id, ct) is { } gone
                         && await IsTargetCurrentAsync(gone.Owner, gone.ChatId, ct))
                    await _signal.SendAsync(gone.ChatId, $"🏁 {eventType} — {message}", ct);
                return;
            }
            if (AccountEvents.NeedPerson(eventType))
            {
                if (binding is null) return; // never a reason to open a conversation
                var sent = await _signal.SendAsync(binding.ChatId,
                    ChatFormatting.SessionMessages(s.Id, await _titles.ForChatAsync(s.Owner, s.Title, ct), $"⚠️ {message}")[0], ct);
                if (sent is not null) await _bindings.RecordMessageAsync("signal", binding.ChatId, sent, s.Id, ct);
                return;
            }
            if (eventType != "question") return;

            if (binding is null)
            {
                binding = await CreateBindingAsync(s, SendAsync, ct);
                if (binding is null) return; // user not linked/verified or opted out
            }

            var messages = ChatFormatting.BuildAnswerMessages(s.Id, await _titles.ForChatAsync(s.Owner, s.Title, ct), message);
            if (!await ChatFormatting.SendPartsAsync(messages,
                async token => await _bindings.GetAsync("signal", s.Id, token) is { } current && await IsTargetCurrentAsync(s.Owner, current.ChatId, token)
                    && current.ChatId == binding.ChatId,
                async (i, text, fallback, token) =>
                {
                    if (fallback)
                        return await _signal.SendAsync(binding.ChatId, text, token) is not null;
                    if (await SendAsync(binding.ChatId, text, token) is not { } ts) return false;
                    // A question that never arrived must not take over plain replies.
                    if (i == 0) await _bindings.FollowAsync("signal", binding.ChatId, s.Id, s.Owner, token);
                    await _bindings.RecordMessageAsync("signal", binding.ChatId, ts, s.Id, token);
                    return true;
                }, ct))
                _log.LogWarning("Not every part of a message reached Signal for session {Id}", s.Id);
        }
        catch (Exception ex) { _log.LogWarning(ex, "Signal notify failed for session {Id}", s.Id); }
    }

    /// <summary>
    /// First contact: sends the session header (with the session link and reply
    /// instructions) to the owner's verified number and creates the binding. Null when
    /// the owner has no verified/enabled Signal number or the header could not be sent.
    /// </summary>
    private async Task<ChatBinding?> CreateBindingAsync(SessionRecord s,
        Func<string, string, CancellationToken, Task<string?>> send, CancellationToken ct)
    {
        var user = await _users.GetAsync(s.Owner, ct);
        if (user is not { SignalEnabled: true, SignalVerified: true, SignalNumber: not null }) return null;

        var header = ChatFormatting.Header(s.Id, await _titles.ForChatAsync(s.Owner, s.Title, ct)) + $" ({s.Mode})\n" +
                     (string.IsNullOrEmpty(_frontendOrigin) ? "" : $"{_frontendOrigin}/s/{s.Id}\n") +
                     "Quote a message of this session to answer it; plain replies go to the newest session unless you chose one with !use. !status shows progress.";

        var headerTs = await send(user.SignalNumber, header, ct);
        if (headerTs is null) return null;

        // Active=false per the store contract — FollowAsync flips it right after unless pinned.
        var binding = new ChatBinding("signal", s.Id, s.Owner, user.SignalNumber, null, null, false);
        await _bindings.UpsertAsync(binding, ct);
        await _bindings.RecordMessageAsync("signal", binding.ChatId, headerTs, s.Id, ct);
        return binding;
    }

    /// <summary>True when the binding's target still is the owner's current, verified and
    /// enabled Signal number — a stale target must never receive session content.</summary>
    private async Task<bool> IsTargetCurrentAsync(string owner, string chatId, CancellationToken ct)
    {
        var user = await _users.GetAsync(owner, ct);
        return user is { SignalEnabled: true, SignalVerified: true } && user.SignalNumber == chatId;
    }

    /// <summary>
    /// Builds the labeled Signal messages for one agent answer (pure — exposed for tests).
    /// Thin wrapper over the shared <see cref="ChatFormatting.BuildAnswerMessages"/>.
    /// </summary>
    public static IReadOnlyList<string> BuildAnswerMessages(string message)
        => ChatFormatting.BuildAnswerMessages(message);
}
