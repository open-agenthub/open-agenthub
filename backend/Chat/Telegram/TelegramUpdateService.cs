using System.Collections.Concurrent;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Chat.Telegram;

/// <summary>
/// Telegram long-poll router: getUpdates in a loop, dispatching permission button
/// callbacks, link/new/sessions/use/status commands and plain replies (typed into the
/// bound session's terminal). Runs only when a bot token is configured. Community
/// feature — no license required.
/// </summary>
public sealed class TelegramUpdateService : BackgroundService
{
    private const int MaxLinkAttempts = 5;
    private static readonly TimeSpan LinkThrottleWindow = TimeSpan.FromMinutes(10);

    private readonly Ee.Sharing.SharedChatRelay? _shared;
    private readonly TelegramOptions _opts;
    private readonly TelegramClient _tg;
    private readonly ChatBindingStore _bindings;
    private readonly ChatLinkCodeStore _codes;
    private readonly UserDirectory _users;
    private readonly PermissionStore _permissions;
    private readonly ISessionService _sessions;
    private readonly TelegramConversationFactory _conversations;
    private readonly ChatRepoService _repos;
    private readonly WorkingIndicator _indicator;
    private readonly IAgentPodRequests _pods;
    private readonly int _agentPort;
    private readonly string _frontendOrigin;
    private readonly ILogger<TelegramUpdateService> _log;
    private readonly DecisionRequestService? _decisions;
    private readonly ChatFollowUps? _followUps;
    private readonly ChatCompletions? _completions;
    private readonly IDecisionRequestStore? _decisionRequests;

    // Failed /link attempts per chat: a guessed code would bind the attacker's chat
    // to a victim's account, so brute-forcing gets cut off after a few tries.
    private sealed record ThrottleBucket(int Count, DateTime WindowStart, bool Warned);
    private readonly ConcurrentDictionary<string, ThrottleBucket> _linkAttempts = new();

    private readonly ChatTitles _titles;

    public TelegramUpdateService(TelegramOptions opts, TelegramClient tg, ChatBindingStore bindings,
        ChatLinkCodeStore codes, UserDirectory users, PermissionStore permissions,
        ISessionService sessions, TelegramConversationFactory conversations, ChatRepoService repos,
        WorkingIndicator indicator, IAgentPodRequests pods, IConfiguration cfg, ILogger<TelegramUpdateService> log,
        DecisionRequestService? decisions = null, IDecisionRequestStore? decisionRequests = null, ChatCompletions? completions = null, ChatFollowUps? followUps = null,
        Ee.Sharing.SharedChatRelay? shared = null)
    {
        _shared = shared;
        _followUps = followUps;
        _titles = new(() => sessions);
        _completions = completions;
        _decisions = decisions; _decisionRequests = decisionRequests;
        _pods = pods;
        _opts = opts; _tg = tg; _bindings = bindings; _codes = codes; _users = users;
        _permissions = permissions; _sessions = sessions; _conversations = conversations;
        _repos = repos; _indicator = indicator;
        _agentPort = cfg.GetValue("AgentHub:AgentPort", 7681);
        _frontendOrigin = (cfg["FrontendOrigin"] ?? "").TrimEnd('/');
        _log = log;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!_opts.CanRun)
        {
            _log.LogInformation("Telegram long polling not started (no bot token / disabled).");
            return;
        }

        // Publish the command menu once so clients offer completion (best-effort;
        // never throws — failures are logged inside the client).
        await _tg.SetMyCommandsAsync(stoppingToken);

        long offset = 0;
        // The first pass prunes right away: an install upgraded past #365 still holds the
        // bindings of every session deleted before, and /sessions should not wait a day for it.
        var lastPrune = DateTime.MinValue;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var poll = System.Diagnostics.Stopwatch.StartNew();
                var (next, updates) = await _tg.GetUpdatesAsync(offset, stoppingToken);
                offset = next;

                // A healthy empty poll takes ~50s (the server holds the request). Coming
                // back almost instantly with nothing means getUpdates did NOT long-poll:
                // transport error, immediate ok:false, or Telegram's 409 because a second
                // consumer is polling the same bot — only ONE backend replica may run
                // this service. Back off instead of hammering the API in a tight loop.
                if (updates.Count == 0 && poll.Elapsed < TimeSpan.FromSeconds(5))
                    await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken);
                foreach (var raw in updates)
                {
                    var u = TelegramUpdate.Parse(raw);
                    if (u is null) continue;
                    try { await DispatchAsync(u, stoppingToken); }
                    catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { throw; }
                    catch (Exception ex) { _log.LogWarning(ex, "Handling a Telegram update failed; continuing"); }
                }

                if (DateTime.UtcNow - lastPrune > TimeSpan.FromHours(24))
                {
                    var stale = await _bindings.PruneAsync(stoppingToken);
                    if (stale > 0) _log.LogInformation("Removed {Count} chat bindings of deleted sessions", stale);
                    foreach (var (chat, bucket) in _linkAttempts)
                        if (DateTime.UtcNow - bucket.WindowStart >= LinkThrottleWindow)
                            _linkAttempts.TryRemove(new KeyValuePair<string, ThrottleBucket>(chat, bucket));
                    lastPrune = DateTime.UtcNow;
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex) when (BackgroundPass.GoesOn(ex, stoppingToken))
            {
                _log.LogWarning(ex, "Telegram poll loop failed; retrying in 5s");
                try { await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken); } catch { break; }
            }
        }
    }

    private Task DispatchAsync(TelegramUpdate u, CancellationToken ct)
    {
        if (u.SharedReply || u.CallbackData?.StartsWith(Ee.Sharing.SharedChatRelay.Action, StringComparison.Ordinal) == true)
            return _decisions is not null && _shared?.Chat<Ee.Sharing.SharedTelegramChat>() is { } chat ? chat.HandleAsync(_shared, u, _decisions, ct) : Task.CompletedTask;
        return u.Kind == TelegramUpdateKind.Callback ? HandleCallbackAsync(u, ct) : HandleMessageAsync(u, ct);
    }

    // ------------------------------------------------------------------ callbacks

    private const string InvalidButton = "This button is no longer valid";
    private const string RetryButton = "Could not check this button. Please try again.";

    /// <summary>Permission button press (perm:&lt;decision&gt;:&lt;id&gt;).</summary>
    private async Task HandleCallbackAsync(TelegramUpdate u, CancellationToken ct)
    {
        if (DecisionAction.TryParse(u.CallbackData, out var option, out var decisionId) && option is { } index)
        {
            await _tg.AnswerCallbackAsync(u.CallbackId!, await AnswerDecisionAsync(u, decisionId, new DecisionAnswerBody(index, null), ct), ct);
            return;
        }
        if (!PermissionAction.TryParse(u.CallbackData, out var decision, out var reqId))
        {
            await _tg.AnswerCallbackAsync(u.CallbackId!, null, ct);
            return;
        }

        async Task<bool> CurrentAsync(PermissionRequest? request) =>
            request is not null && request.MatchesPrompt("telegram", u.ChatId, u.MessageId) &&
            await _users.IsTelegramTargetAsync(request.Owner, u.ChatId, ct);

        PermissionRequest? request;
        try
        {
            request = await _permissions.GetAsync(reqId, ct: ct);
            if (request is null || !await CurrentAsync(request))
            {
                await _tg.AnswerCallbackAsync(u.CallbackId!, InvalidButton, ct);
                return;
            }
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _log.LogWarning(ex, "Telegram button check failed");
            await _tg.AnswerCallbackAsync(u.CallbackId!, RetryButton, ct);
            return;
        }

        var resolved = await _permissions.ResolveAsync(reqId, decision, request.SessionId, ct, request.Owner, "telegram");
        var existing = resolved ?? await _permissions.GetAsync(reqId, request.SessionId, ct);
        if (existing is null || existing.Owner != request.Owner || !await CurrentAsync(existing))
        {
            await _tg.AnswerCallbackAsync(u.CallbackId!, InvalidButton, ct);
            return;
        }
        if (resolved is null)
        {
            var origin = ChatFormatting.SessionLabel(existing.SessionId,
                await _titles.ForChatAsync(existing.Owner, (await _sessions.GetSessionAsync(existing.Owner, existing.SessionId, ct))?.Title, ct)) + "\n";
            await _tg.AnswerCallbackAsync(u.CallbackId!, origin + (
                existing.Decision == "expired"
                    ? "Expired — answer in the web terminal"
                    : $"Already decided ({existing.Decision ?? "unknown"})"), ct);
            return;
        }

        // Update the prompt message to reflect the decision and drop the buttons.
        if (u.MessageId is not null && await _users.IsTelegramTargetAsync(resolved.Owner, u.ChatId, ct))
        {
            var origin = ChatFormatting.Header(resolved.SessionId,
                await _titles.ForChatAsync(resolved.Owner, (await _sessions.GetSessionAsync(resolved.Owner, resolved.SessionId, ct))?.Title, ct));
            var verb = resolved.Decision == "deny" ? "⛔ Denied" : "✅ Allowed";
            var suffix = resolved.Decision == "allowAlways" ? " (won't ask again this run)" : "";
            var by = u.FromUsername is not null ? $" · by @{u.FromUsername}" : "";
            await _tg.EditMessageTextAsync(u.ChatId, u.MessageId, $"{origin}\n{verb} — {resolved.Tool}{suffix}{by}", null, ct);
        }
        await _tg.AnswerCallbackAsync(u.CallbackId!,
            ChatFormatting.SessionLabel(resolved.SessionId, await _titles.ForChatAsync(resolved.Owner, (await _sessions.GetSessionAsync(resolved.Owner, resolved.SessionId, ct))?.Title, ct)) + "\nDone", ct);
    }

    // ------------------------------------------------------------------- messages

    private async Task HandleMessageAsync(TelegramUpdate u, CancellationToken ct)
    {
        var text = u.Text!.Trim();
        // A caption is part of the turn, even when it starts with a bot command.
        if (u.File is not null)
        {
            await HandlePlainAsync(u, text, ct);
            return;
        }
        if (text.Length == 0) return;
        var parts = text.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var cmd = parts[0].ToLowerInvariant();
        var arg = parts.Length > 1 ? parts[1] : null;
        // Group chats address commands as "/cmd@BotName" — strip the mention.
        if (cmd.StartsWith('/') && cmd.IndexOf('@') is var at && at > 0) cmd = cmd[..at];

        switch (cmd)
        {
            case "/start" or "/link":
                await HandleLinkAsync(u, arg, ct);
                return;
            case "/sessions" or "!sessions":
                await HandleSessionsAsync(u, ct);
                return;
            case "/use" or "!use":
                await HandleUseAsync(u, arg ?? "", ct);
                return;
            case "/unpin" or "!unpin":
                await HandleUnpinAsync(u, ct);
                return;
            case "/status" or "!status":
                await HandleStatusAsync(u, ct);
                return;
            case "/new" or "!new":
                await HandleNewAsync(u, arg, ct);
                return;
            case "/repos" or "!repos" or "/projects" or "!projects":
                await HandleReposAsync(u, arg, ct);
                return;
            default:
                await HandlePlainAsync(u, text, ct);
                return;
        }
    }

    /// <summary>Consumes a one-shot link code and binds this chat to the code's owner.</summary>
    private async Task HandleLinkAsync(TelegramUpdate u, string? code, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(code))
        {
            await ReplyAsync(u, "Send /link <code> — get the code from your AgentHub settings.", ct);
            return;
        }

        var now = DateTime.UtcNow;
        // Drop an expired bucket instead of just ignoring it, so the dictionary
        // doesn't accumulate one entry per chat that ever mistyped a code.
        _linkAttempts.TryGetValue(u.ChatId, out var existing);
        if (existing is not null && now - existing.WindowStart >= LinkThrottleWindow)
        {
            _linkAttempts.TryRemove(new KeyValuePair<string, ThrottleBucket>(u.ChatId, existing));
            existing = null;
        }
        var bucket = existing ?? new ThrottleBucket(0, now, false);
        if (bucket.Count >= MaxLinkAttempts)
        {
            if (!bucket.Warned)
            {
                _linkAttempts[u.ChatId] = bucket with { Warned = true };
                await ReplyAsync(u, "Too many attempts — try again later.", ct);
            }
            return;
        }

        var consumed = await _codes.ConsumeAsync(code, "telegram", ct: ct);
        if (consumed is null)
        {
            _linkAttempts[u.ChatId] = bucket with { Count = bucket.Count + 1 };
            await ReplyAsync(u, "⚠️ Invalid or expired code.", ct);
            return;
        }

        _linkAttempts.TryRemove(u.ChatId, out _);
        var stolen = await _users.SetTelegramLinkAsync(consumed.Value.Owner, u.ChatId, u.IsForumChat, ct);
        await ReplyAsync(u, "✅ Linked! Session updates will arrive here."
            + (stolen ? " (This chat was previously linked to another account — that link was replaced.)" : ""), ct);
    }

    /// <summary>Lists this chat's sessions with their live phase.</summary>
    private async Task HandleSessionsAsync(TelegramUpdate u, CancellationToken ct)
    {
        var linked = await _users.GetByTelegramChatAsync(u.ChatId, ct);
        if (linked is null)
        {
            await ReplyAsync(u, "This chat is not linked.", ct);
            return;
        }

        // Bindings left behind by a previous link of this chat (link steal) must not
        // leak another account's session metadata.
        var bindings = (await _bindings.ListByChatAsync("telegram", u.ChatId, ct))
            .Where(b => b.Owner == linked.Owner).ToList();
        if (bindings.Count == 0)
        {
            await ReplyAsync(u, "No sessions in this chat yet.", ct);
            return;
        }

        // One listing instead of a lookup per binding; a session missing from it was deleted
        // and is left out rather than shown as "Unknown".
        var live = (await _sessions.ListSessionsAsync(linked.Owner, ct)).ToDictionary(s => s.Id);
        var title = await _titles.ForOwnerAsync(linked.Owner, ct);
        var rows = bindings.Where(b => live.ContainsKey(b.SessionId))
            .Select(b => new ChatSessionRow(b.SessionId, title(live[b.SessionId].Title), live[b.SessionId].Phase,
                live[b.SessionId].LastActivityAt, b.Active))
            .ToList();
        if (rows.Count == 0)
        {
            await ReplyAsync(u, "No sessions in this chat yet.", ct);
            return;
        }
        await ReplyAsync(u, ChatFormatting.SessionList(rows, "/"), ct);
    }

    /// <summary>Points the chat's plain replies at the session matching the tag.</summary>
    private async Task HandleUseAsync(TelegramUpdate u, string tag, CancellationToken ct)
    {
        var linked = await _users.GetByTelegramChatAsync(u.ChatId, ct);
        if (linked is null)
        {
            await ReplyAsync(u, "This chat is not linked.", ct);
            return;
        }
        if (ChatFormatting.IsUnpinArgument(tag))
        {
            await HandleUnpinAsync(u, ct);
            return;
        }
        if (ChatFormatting.NormalizeTag(tag).Length == 0)
        {
            await ReplyAsync(u, "Usage: /use #ab12 or /use ab12. /use auto (or /unpin) follows the newest session.", ct);
            return;
        }
        var (match, count) = ChatFormatting.FindByTag(tag,
            (await _bindings.ListByChatAsync("telegram", u.ChatId, ct)).Where(b => b.Owner == linked.Owner), b => b.SessionId);
        if (count > 1)
        {
            await ReplyAsync(u, "Ambiguous — be more specific.", ct);
            return;
        }
        // A binding the prune has not reached yet must not become the active session again.
        var live = match is null ? null : await _sessions.GetSessionAsync(match.Owner, match.SessionId, ct);
        if (live is null)
        {
            await ReplyAsync(u, "No session matches that tag.", ct);
            return;
        }

        await _bindings.PinAsync("telegram", u.ChatId, match!.SessionId, linked.Owner, ct);
        await ReplyAsync(u, ChatFormatting.PinnedAnswer(match.SessionId, await _titles.ForChatAsync(linked.Owner, live.Title, ct), "/"), ct);
    }

    /// <summary>"/unpin" or "/use auto": plain replies follow the newest session again.</summary>
    private async Task HandleUnpinAsync(TelegramUpdate u, CancellationToken ct)
    {
        if (await _users.GetByTelegramChatAsync(u.ChatId, ct) is null)
        {
            await ReplyAsync(u, "This chat is not linked.", ct);
            return;
        }
        await ReplyAsync(u, ChatFormatting.UnpinnedAnswer(await _bindings.UnpinAsync("telegram", u.ChatId, ct)), ct);
    }

    /// <summary>Lists the linked account's git projects: "/repos [query]".</summary>
    private async Task HandleReposAsync(TelegramUpdate u, string? query, CancellationToken ct)
    {
        var linked = await _users.GetByTelegramChatAsync(u.ChatId, ct);
        if (linked is null)
        {
            await ReplyAsync(u, "This chat is not linked. Send /link <code> first.", ct);
            return;
        }
        await ReplyAsync(u, await _repos.ListProjectsTextAsync(linked.Owner, query, ct), ct);
    }

    /// <summary>
    /// Starts a new autonomous session from chat: "/new [+repo …] &lt;prompt&gt;". Only the
    /// account this chat is linked to can start sessions, and they run under that account —
    /// same authority as a reply into a running session. Leading "+repo" tokens attach
    /// repositories (see ChatRepoService). The session's conversation is opened here
    /// immediately (header + topic) and made the chat's active session.
    /// </summary>
    private async Task HandleNewAsync(TelegramUpdate u, string? prompt, CancellationToken ct)
    {
        var linked = await _users.GetByTelegramChatAsync(u.ChatId, ct);
        if (linked is null)
        {
            await ReplyAsync(u, "This chat is not linked. Send /link <code> first.", ct);
            return;
        }
        var (repoTokens, rest) = ChatFormatting.SplitRepoTokens(prompt ?? "");
        if (string.IsNullOrWhiteSpace(rest))
        {
            await ReplyAsync(u, "Send /new <prompt> — starts an autonomous session that works on the prompt. Add repos with leading +name tokens (/repos lists them).", ct);
            return;
        }
        var resolution = await _repos.ResolveAsync(linked.Owner, repoTokens, ct);
        if (resolution.Error is not null)
        {
            await ReplyAsync(u, $"⚠️ {resolution.Error}", ct);
            return;
        }

        Models.SessionInfo info;
        try
        {
            info = await _sessions.CreateSessionAsync(linked.Owner, new Models.CreateSessionRequest
            {
                Title = ChatFormatting.TitleFromPrompt(await _titles.ForChatAsync(linked.Owner, rest, ct)),
                Mode = Models.SessionMode.Autonomous,
                Prompt = rest,
                Repos = resolution.Repos.ToList()
            }, ct);
        }
        catch (Exception e) when (e is ArgumentException or Services.SessionLimitExceededException
                                    or Usage.UsageLimitExceededException)
        {
            await ReplyAsync(u, $"⚠️ Could not start the session: {e.Message}", ct);
            return;
        }

        if (Services.SessionStatus.NotStarted(info) is { } reason)
        {
            await ReplyAsync(u, $"⚠️ {reason} The session is kept; you can resume it in the web app.", ct);
            return;
        }

        // Open the session's conversation right away (instead of waiting for its first
        // question) and point the chat's plain replies at it.
        var binding = await _conversations.CreateBindingAsync(info.Id, await _titles.ForChatAsync(linked.Owner, info.Title, ct), linked.Owner, info.Mode, ct);
        if (binding is not null)
        {
            await _bindings.ChooseAsync("telegram", binding.ChatId, info.Id, ct);
        }
        else
        {
            var link = _frontendOrigin.Length == 0 ? "" : $"\n{_frontendOrigin}/s/{info.Id}";
            await ReplyAsync(u, $"✅ Session {ChatFormatting.SessionLabel(info.Id, await _titles.ForChatAsync(linked.Owner, info.Title, ct))} started.{link}", ct);
        }
    }

    /// <summary>Answers with the target session's current state.</summary>
    private async Task HandleStatusAsync(TelegramUpdate u, CancellationToken ct)
    {
        var linked = await _users.GetByTelegramChatAsync(u.ChatId, ct);
        if (linked is null)
        {
            await ReplyAsync(u, "This chat is not linked.", ct);
            return;
        }

        var binding = await ResolveBindingAsync(u, ct);
        // A binding from a previous link of this chat (link steal) must not leak
        // another account's session state — treat it as absent.
        if (binding is null || binding.Owner != linked.Owner)
        {
            await ReplyAsync(u, await DeletedAnswerAsync(u, linked.Owner, ct) ?? "No active session in this chat.", ct);
            return;
        }

        var live = await _sessions.GetSessionAsync(binding.Owner, binding.SessionId, ct);
        var title = await _titles.ForChatAsync(binding.Owner, live?.Title, ct);
        var pendingTool = await _permissions.GetPendingBySessionAsync(binding.SessionId, ct);
        var link = SessionLink(binding.SessionId);
        await ReplySessionAsync(u, binding.SessionId, title, ChatFormatting.StatusText(
            live?.Phase ?? "Unknown", live?.QuestionPending ?? false, pendingTool, link, live?.Agent), ct);
    }

    private string? SessionLink(string sessionId) => _frontendOrigin.Length == 0 ? null : $"{_frontendOrigin}/s/{sessionId}";

    /// <summary>Plain reply: routed to a session and typed into its terminal.</summary>
    private async Task HandlePlainAsync(TelegramUpdate u, string text, CancellationToken ct)
    {
        // A reply to a decision prompt is the typed answer to that request, not input for the
        // agent's terminal: the agent is waiting in its tool call, not at its prompt.
        if (u.ReplyToMessageId is not null && _decisionRequests is not null
            && await _decisionRequests.FindByPromptAsync(TelegramDecisionRelay.Platform, u.ChatId, u.ReplyToMessageId, ct) is { } asked)
        {
            if (u.File is not null)
            {
                await ReplyAsync(u, "Please answer the decision with text and send files separately.", ct);
                return;
            }
            await ReplyAsync(u, await AnswerDecisionAsync(u, asked.Id, new DecisionAnswerBody(null, text), ct), ct);
            return;
        }

        var binding = await ResolveBindingAsync(u, ct);
        if (binding is null)
        {
            var owner = (await _users.GetByTelegramChatAsync(u.ChatId, ct))?.Owner;
            await ReplyAsync(u, (owner is null ? null : await DeletedAnswerAsync(u, owner, ct))
                ?? "No active session in this chat. Use /sessions to list.", ct);
            return;
        }

        // Ownership guard: only the account this chat is linked to may drive the
        // session — inherent for DMs, but a group binding must not deliver into a
        // session that stopped belonging to the linked account.
        var linked = await _users.GetByTelegramChatAsync(u.ChatId, ct);
        if (linked is null || linked.Owner != binding.Owner)
        {
            _log.LogWarning("Ignoring Telegram reply for session {Id}: chat is not linked to the session owner", binding.SessionId);
            return;
        }

        var info = await _sessions.GetSessionAsync(binding.Owner, binding.SessionId, ct);
        var title = await _titles.ForChatAsync(binding.Owner, info?.Title, ct);
        if (info?.WaitingForFiles is not null)
        {
            await ReplySessionAsync(u, binding.SessionId, title, "Reply not sent. Wait for the task files to finish uploading, then send it again.", ct);
            return;
        }
        if (info is not null && _followUps is not null && (u.File is not null || ChatFollowUps.Qualifies(info)))
        {
            // A group link identifies the conversation. Only the private sender id
            // identifies the account that can authorise a new process.
            if (u.PrivateSender != binding.ChatId)
            {
                await ReplySessionAsync(u, binding.SessionId, title,
                    "Please use a private chat with the bot or the web app.", ct);
                return;
            }
            await _followUps.EnqueueAsync(info, "telegram", text,
                async token => (await _users.GetByTelegramChatAsync(u.ChatId, token))?.Owner == binding.Owner,
                (message, token) => ReplySessionAsync(u, binding.SessionId, title, message, token), ct,
                u.File is { } file ? new ChatAttachments(binding.Owner, [token => _tg.ResolveFileAsync(file, token)]) : null);
            return;
        }
        if (u.File is not null || info?.PodIp is not { Length: > 0 } podIp || info.Phase != "Running")
        {
            await ReplySessionAsync(u, binding.SessionId, title, "⚠️ Session is not running — cannot deliver the reply.", ct);
            return;
        }

        try
        {
            Func<Task>? begin = _completions is null ? null : () => _completions.BeginAsync(binding.SessionId, binding.Owner, "telegram", ct, text);
            var handled = _shared is null ? (bool?)null :
                await _shared.OwnerAnswerAsync(info.Agent, binding.SessionId, binding.Owner, binding.Owner, podIp, text,
                    u.ReplyToMessageId is { } mid ? u.ChatId + "/" + mid : null, begin, async message =>
                    {
                        if (await _users.IsTelegramTargetAsync(binding.Owner, u.ChatId, ct))
                            await ReplySessionAsync(u, binding.SessionId, title, message, ct);
                    }, ct, () => _users.IsTelegramTargetAsync(binding.Owner, u.ChatId, ct));
            if (handled == false) return;
            if (handled is null)
                await AgentTerminal.SendInputAsync(_pods, binding.SessionId, podIp, _agentPort, info.Agent, text, ct, begin);
        }
        catch (AgentPodNotConfirmedException)
        {
            // The stored address is no longer this session's pod (#229); the reply goes nowhere.
            await ReplySessionAsync(u, binding.SessionId, title, "⚠️ Session is not running — cannot deliver the reply.", ct);
            return;
        }
        catch (AgentDialogOpenException e)
        {
            await ReplySessionAsync(u, binding.SessionId, title, ChatFormatting.DialogAnswer(e.Takes, SessionLink(binding.SessionId)), ct);
            return;
        }
        await _sessions.TouchActivityAsync(binding.Owner, binding.SessionId, ct);
        _log.LogInformation("Delivered Telegram reply to session {Id}", binding.SessionId);

        if (!await _users.IsTelegramTargetAsync(binding.Owner, binding.ChatId, ct)) return;
        // A previous status message may still be up (second reply while working) — remove it first.
        if (binding.StatusRef is { } oldRef) await _tg.DeleteMessageAsync(binding.ChatId, oldRef, ct);

        // Show a lightweight "working…" indicator until the session's next event.
        var frames = WorkingIndicator.FramesFor(info.Agent)
            .Select(frame => ChatFormatting.Header(binding.SessionId, title) + "\n" + frame).ToArray();
        var statusId = await _tg.SendMessageAsync(binding.ChatId, frames[0], binding.ThreadId, null, ct);
        if (statusId is not null)
        {
            await _bindings.SetStatusRefAsync("telegram", binding.SessionId, statusId, ct);
            var chatId = binding.ChatId;
            _indicator.Start(binding.SessionId, async (t, c) => await _users.IsTelegramTargetAsync(binding.Owner, chatId, c)
                && await _tg.EditMessageTextAsync(chatId, statusId, t, null, c), frames);
        }
    }

    /// <summary>
    /// Answers a decision request as the account this chat is linked to. Whether that account may
    /// decide for the session is <see cref="DecisionRequestService"/>'s call, the same as in the web
    /// app; the closed prompt is edited by <see cref="TelegramDecisionRelay"/> wherever it was posted.
    /// Returns the line to show the person.
    /// </summary>
    private async Task<string> AnswerDecisionAsync(TelegramUpdate u, string id, DecisionAnswerBody answer, CancellationToken ct)
    {
        if (_decisions is null) return "Decisions are not available on this instance.";
        bool submitted = false;
        try
        {
            if (_decisionRequests is null || await _decisionRequests.GetAsync(id, ct) is not { } request ||
                !await _users.IsTelegramTargetAsync(request.Owner, u.ChatId, ct)) return InvalidButton;
            var message = u.Kind == TelegramUpdateKind.Callback ? u.MessageId : u.ReplyToMessageId;
            if (message is null || !request.MatchesPrompt(TelegramDecisionRelay.Platform, u.ChatId, message))
                return InvalidButton;
            submitted = true;
            var closed = await _decisions.AnswerAsync(request.Owner, id, answer, TelegramDecisionRelay.Platform, ct);
            // A typed reply gets a message of its own, which is read apart from the prompt; a button's toast is
            // shown on it and has room for the answer only.
            return answer.Text is null ? $"✅ Sent: {closed.Answer}" : $"✅ Sent: {closed.Answer}\n❓ {closed.Question}";
        }
        catch (DecisionRefusedException refused)
        {
            return DecisionRelayText.Refused(refused.Code);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _log.LogWarning(ex, "Telegram decision check failed");
            return submitted ? "Check the session for the result." : RetryButton;
        }
    }

    /// <summary>
    /// The session a message is meant for: (1) its forum topic, else (2) the message
    /// it replies to, else (3) the session pinned with /use, else (4) the chat's active session.
    /// A pinned session that was deleted resolves to nothing rather than to the active
    /// flag, so the message is answered with an error instead of going elsewhere.
    /// </summary>
    private async Task<ChatBinding?> ResolveBindingAsync(TelegramUpdate u, CancellationToken ct)
    {
        if (u.ThreadId is not null)
            return await _bindings.GetByThreadAsync("telegram", u.ChatId, u.ThreadId, ct);
        if (u.ReplyToMessageId is not null)
        {
            var sessionId = await _bindings.GetSessionByMessageAsync("telegram", u.ChatId, u.ReplyToMessageId, ct);
            return sessionId is null ? null : await _bindings.GetAsync("telegram", sessionId, ct);
        }
        if (await _bindings.GetPinAsync("telegram", u.ChatId, ct) is { } pin)
            return await _bindings.GetAsync("telegram", pin.SessionId, ct);
        return await _bindings.GetActiveAsync("telegram", u.ChatId, ct);
    }

    /// <summary>
    /// The answer when the message was meant for a deleted session: its forum topic, or the
    /// chat's active session. A reply to one of its messages is not recognised — the delete
    /// removed those reply-routing rows. Null when nothing points at a deleted session, or when
    /// the marker belongs to another account than the one this chat is linked to now.
    /// </summary>
    private async Task<string?> DeletedAnswerAsync(TelegramUpdate u, string owner, CancellationToken ct)
    {
        if (u.ReplyToMessageId is not null && u.ThreadId is null) return null;
        if (u.ThreadId is null && await _bindings.GetPinAsync("telegram", u.ChatId, ct) is { } pin && pin.Owner == owner)
            return ChatFormatting.PinnedSessionGoneAnswer(pin.SessionId,
                await _titles.ForChatAsync(owner, (await _bindings.GetDeletedAsync("telegram", pin.SessionId, ct))?.Title, ct), "/");
        var gone = u.ThreadId is not null
            ? await _bindings.GetDeletedByThreadAsync("telegram", u.ChatId, u.ThreadId, ct)
            : await _bindings.GetDeletedActiveAsync("telegram", u.ChatId, ct);
        return gone is null || gone.Owner != owner ? null
            : ChatFormatting.DeletedSessionAnswer(gone.SessionId, await _titles.ForChatAsync(owner, gone.Title, ct), u.ThreadId is not null, "/");
    }

    private async Task ReplySessionAsync(TelegramUpdate u, string sessionId, ChatTitle title, string text, CancellationToken ct)
    {
        foreach (var chunk in ChatFormatting.SessionMessages(sessionId, title, text))
            await _tg.SendMessageAsync(u.ChatId, chunk, u.ThreadId, null, ct);
    }

    private async Task ReplyAsync(TelegramUpdate u, string text, CancellationToken ct)
    {
        foreach (var chunk in ChatFormatting.Split(text, 4000))
            await _tg.SendMessageAsync(u.ChatId, chunk, u.ThreadId, null, ct);
    }
}
