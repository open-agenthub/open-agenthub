// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Slack integration.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Chat;
using AgentHub.Api.Licensing;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Ee.Slack;

/// <summary>
/// Notifier that mirrors a session into a Slack thread: on every "question" event
/// it posts the new terminal output since the last update plus the question, so the
/// whole conversation accumulates in one thread. Replies are handled by
/// <see cref="SlackSocketModeService"/>. Requires a valid enterprise license.
/// </summary>
public sealed class SlackNotifier : ICompletionObserver, ISessionExpiryNotifier, IAccountChat
{
    public bool Enabled => _opts.CanPost && _license.Enabled;
    public string Platform => "slack";
    private readonly ChatCompletions? _completions;
    private readonly UserDirectory? _users;
    private readonly SlackOptions _opts;
    private readonly IEnterpriseLicense _license;
    private readonly SlackClient _slack;
    private readonly SlackThreadStore _threads;
    private readonly ISlackTargetResolver _resolver;
    private readonly AgentHub.Api.Chat.WorkingIndicator _indicator;
    private readonly string _frontendOrigin;
    private readonly ILogger<SlackNotifier> _log;

    private readonly AgentHub.Api.Chat.ChatTitles _titles;

    public SlackNotifier(SlackOptions opts, IEnterpriseLicense license, SlackClient slack,
        SlackThreadStore threads, ISlackTargetResolver resolver, AgentHub.Api.Chat.WorkingIndicator indicator,
        IConfiguration cfg, ILogger<SlackNotifier> log, AgentHub.Api.Chat.ChatTitles titles, ChatCompletions? completions = null, UserDirectory? users = null)
    {
        _completions = completions;
        _titles = titles;
        _users = users;
        _opts = opts; _license = license; _slack = slack; _threads = threads; _resolver = resolver;
        _indicator = indicator;
        _frontendOrigin = (cfg["FrontendOrigin"] ?? "").TrimEnd('/');
        _log = log;
    }

    public async Task CompleteAsync(SessionRecord s, string message, CancellationToken ct)
    {
        if (!_opts.CanPost || !_license.Enabled || _users is null) return;
        var user = await _users.GetAsync(s.Owner, ct);
        if (user is not { SlackEnabled: true }) return;
        // A global fallback may include people with no access to the session.
        if (string.IsNullOrWhiteSpace(user.SlackChannelOverride) && string.IsNullOrWhiteSpace(user.Email)) return;
        var thread = await _threads.GetBySessionAsync(s.Id, ct);
        var channel = await _resolver.ForThreadAsync(s.Owner, thread, ct);
        if (channel is null) return;
        if (thread is null || thread.Owner != s.Owner || thread.Channel != channel) thread = null;
        _indicator.Stop(s.Id);
        if (thread?.StatusTs is { } status)
        {
            await _slack.DeleteMessageAsync(channel, status, ct);
            await _threads.SetStatusTsAsync(s.Id, null, ct);
        }
        var ts = await _slack.PostMessageAsync(channel, Escape(message), thread?.ThreadTs, ct);
        if (ts is not null && thread is null)
            await _threads.UpsertAsync(new SlackThread(s.Id, s.Owner, channel, ts), ct);
    }

    public async Task<INotifier> PrepareExpiryAsync(SessionRecord session, CancellationToken ct = default)
    {
        if (!_opts.CanPost || !_license.Enabled) return this;
        try
        {
            return new ExpirySnapshot(this, await _threads.GetBySessionAsync(session.Id, ct));
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Slack expiry destination lookup failed for session {Id}", session.Id);
            return new ExpirySnapshot(this, null);
        }
    }

    private sealed class ExpirySnapshot(SlackNotifier notifier, SlackThread? thread) : INotifier
    {
        public Task NotifyAsync(SessionRecord session, string eventType, string message, CancellationToken ct = default)
            => notifier.NotifyAsync(session, eventType, message, ct, thread, useSnapshot: true);
    }

    public async Task<bool> HasConversationAsync(SessionRecord s, CancellationToken ct)
    {
        if (!_opts.CanPost || !_license.Enabled || _users is null) return false;
        try
        {
            // The common fallback channel has readers who must not learn about a person's accounts.
            if (await _users.GetAsync(s.Owner, ct) is not { SlackEnabled: true } user
                || string.IsNullOrWhiteSpace(user.SlackChannelOverride) && string.IsNullOrWhiteSpace(user.Email)) return false;
            return await _threads.GetBySessionAsync(s.Id, ct) is { } thread && thread.Owner == s.Owner
                && await _resolver.ForThreadAsync(s.Owner, thread, ct) == thread.Channel;
        }
        catch (Exception ex) when (!ct.IsCancellationRequested) { _log.LogWarning(ex, "Slack lookup failed for session {Id}", s.Id); return false; }
    }

    public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default)
        => NotifyAsync(s, eventType, message, ct, null, useSnapshot: false);

    public Task NotifyAsync(SessionRecord s, string eventType, string message, IReadOnlyDictionary<string, Guid> prompts, CancellationToken ct)
        => NotifyAsync(s, eventType, message, ct, null, useSnapshot: false, prompts);

    private async Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct,
        SlackThread? snapshot, bool useSnapshot, IReadOnlyDictionary<string, Guid>? prompts = null)
    {
        if (!_opts.CanPost || !_license.Enabled) return;

        try
        {
            var thread = useSnapshot ? snapshot : await _threads.GetBySessionAsync(s.Id, ct);

            // What was open when this was reported, and whether a newer prompt came since. The working indicator
            // then belongs to that prompt, and so does the "done" notice that answers it.
            var now = _completions is null ? null : await _completions.PromptsAsync(s.Id, ct);
            Guid? prompt = (prompts ?? now) is { } open && open.TryGetValue(Platform, out var id) ? id : null;
            var late = prompts is not null && now is not null && now.TryGetValue(Platform, out var latest) && latest != prompt;

            // The session progressed — stop the "working…" animation and remove the
            // status message (cross-replica via the persisted ts).
            if (!late) _indicator.Stop(s.Id);
            var channel = await _resolver.ForThreadAsync(s.Owner, thread, ct);
            if (channel is null) return;
            var moved = thread is not null && (thread.Owner != s.Owner || thread.Channel != channel);
            if (moved) thread = null;
            if (!late && thread?.StatusTs is { } statusTs)
            {
                await _slack.DeleteMessageAsync(thread.Channel, statusTs, ct);
                if (!useSnapshot) await _threads.SetStatusTsAsync(s.Id, null, ct);
            }

            // An expiry is terminal like the other two: the thread learns the session is gone.
            if (eventType is "finished" or "failed" or "session-expired")
            {
                if (thread is not null || moved)
                {
                    var ts = await _slack.PostMessageAsync(channel, $":checkered_flag: *{eventType}* — {message}", thread?.ThreadTs, ct);
                    if (moved && ts is not null && !useSnapshot)
                        await _threads.UpsertAsync(new SlackThread(s.Id, s.Owner, channel, ts), ct);
                }
                return;
            }
            if (AccountEvents.NeedPerson(eventType))
            {
                // Without a thread in the owner's current conversation nothing is posted: this never opens one.
                if (thread is not null) await _slack.PostMessageAsync(channel, $":warning: {Escape(message)}", thread.ThreadTs, ct);
                return;
            }
            if (eventType != "question") return;

            // Create the thread on first contact — in the session owner's resolved
            // conversation (their Slack DM, an override, or the fallback channel).
            if (thread is null)
            {
                var header = $":robot_face: *Open AgentHub* · *{Escape((await _titles.ForChatAsync(s.Owner, s.Title, ct)).Or(s.Id))}* (`{s.Mode}`)\n" +
                             $"Session `{s.Id}` — owner `{s.Owner}`\n" +
                             (string.IsNullOrEmpty(_frontendOrigin) ? "" : $"<{_frontendOrigin}/s/{s.Id}|Open the session ↗>\n") +
                             "_Your coding agent needs you. Reply in this thread to answer it._";
                var ts = await _slack.PostMessageAsync(channel, header, null, ct);
                if (ts is null) return;
                thread = new SlackThread(s.Id, s.Owner, channel, ts);
                await _threads.UpsertAsync(thread, ct);
            }

            // Post the question itself as a clean Slack quote, split across follow-up
            // messages if it exceeds Slack's comfortable size. We deliberately do NOT
            // dump the terminal scrollback: Claude's full-screen TUI is a mess of ANSI
            // redraws once stripped. The web terminal (linked in the thread header) has
            // the full context; here we keep it readable and answerable.
            var messages = BuildAnswerMessages(message);
            if (!await ChatFormatting.SendPartsAsync(messages,
                async token => await _threads.GetBySessionAsync(s.Id, token) is { } current && current.ThreadTs == thread.ThreadTs
                    && await _resolver.ForThreadAsync(s.Owner, thread, token) == thread.Channel,
                async (i, text, token) =>
                {
                    // The first part too: resolving the conversation and sending are two steps.
                    if (i == 0 && await _resolver.ForThreadAsync(s.Owner, thread, token) != thread.Channel) return false;
                    if (await _slack.PostMessageAsync(thread.Channel, text, thread.ThreadTs, token) is null) return false;
                    if (i == 0 && _completions is not null) await _completions.AnsweredAsync(s, Platform, prompt, token);
                    return true;
                }, ct))
                _log.LogWarning("Not every part of a message reached Slack for session {Id}", s.Id);
        }
        catch (Exception ex) { _log.LogWarning(ex, "Slack notify failed for session {Id}", s.Id); }
    }

    /// <summary>
    /// Builds the labeled, blockquoted Slack messages for one agent answer (pure — exposed
    /// for tests). Splits the raw text first and escapes each chunk afterwards, so a hard
    /// split can never cut through an escaped entity and escaping never inflates a chunk
    /// past the split point. Each line must START with "&gt; " for Slack to render it as
    /// a blockquote.
    /// </summary>
    public static IReadOnlyList<string> BuildAnswerMessages(string message)
    {
        var chunks = AgentHub.Api.Chat.ChatFormatting.Split(message.Trim(), 3800);
        return chunks.Select((c, i) =>
        {
            var quoted = string.Join("\n", Escape(c).Split('\n').Select(l => "> " + l));
            var label = i == 0 ? ":speech_balloon: *The agent says:*" : $"_… ({i + 1}/{chunks.Count})_";
            return label + "\n" + quoted;
        }).ToList();
    }

    private static string Escape(string s) => s.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;");
}
