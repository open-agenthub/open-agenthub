using System.Net.WebSockets;
using System.Text;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Chat.Signal;

/// <summary>
/// Signal receive loop: keeps a WebSocket to signal-cli-rest-api's /v1/receive endpoint
/// and routes inbound events — 👍/👎 reactions on permission prompts, a quoted "always"
/// reply for allowAlways, !new/!repos/!sessions/!use/!status commands, and plain replies (typed
/// into the bound session's terminal). Only verified, opted-in senders are handled;
/// everything else is dropped. Community feature — no license required.
/// SECURITY: phone numbers are PII — logs carry owner/session ids only, never the number.
/// </summary>
public sealed class SignalReceiveService : BackgroundService
{
    /// <summary>A half-open TCP connection would hang ReceiveAsync forever (no keep-alive
    /// timeout on this runtime): no complete message within this window → reconnect.</summary>
    private static readonly TimeSpan ReceiveWatchdogTimeout = TimeSpan.FromMinutes(15);

    /// <summary>Anything bigger than this is not a chat event we care about — skip it.</summary>
    private const int MaxMessageBytes = 4 * 1024 * 1024;

    private readonly SignalOptions _opts;
    private readonly SignalClient _signal;
    private readonly ChatBindingStore _bindings;
    private readonly UserDirectory _users;
    private readonly PermissionStore _permissions;
    private readonly ISessionService _sessions;
    private readonly ChatRepoService _repos;
    private readonly WorkingIndicator _indicator;
    private readonly IAgentPodRequests _pods;
    private readonly AgentHub.Api.Ee.Sharing.SharedChatRelay? _shared;
    private readonly DecisionRequestService? _decisions;
    private readonly int _agentPort;
    private readonly string _frontendOrigin;
    private readonly ILogger<SignalReceiveService> _log;

    // MinValue: the first message prunes before it is handled, so an install upgraded past #365
    // drops the bindings of sessions deleted earlier before they could answer it.
    private DateTime _lastPrune = DateTime.MinValue;

    private readonly ChatTitles _titles;

    public SignalReceiveService(SignalOptions opts, SignalClient signal, ChatBindingStore bindings,
        UserDirectory users, PermissionStore permissions, ISessionService sessions,
        ChatRepoService repos, WorkingIndicator indicator, IAgentPodRequests pods, IConfiguration cfg, ILogger<SignalReceiveService> log,
        AgentHub.Api.Ee.Sharing.SharedChatRelay? sharedQuestions = null, DecisionRequestService? decisions = null)
    {
        _decisions = decisions;
        _shared = sharedQuestions;
        _pods = pods;
        _titles = new(() => sessions);
        _opts = opts; _signal = signal; _bindings = bindings; _users = users;
        _permissions = permissions; _sessions = sessions; _repos = repos; _indicator = indicator;
        _agentPort = cfg.GetValue("AgentHub:AgentPort", 7681);
        _frontendOrigin = (cfg["FrontendOrigin"] ?? "").TrimEnd('/');
        _log = log;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!_opts.CanRun)
        {
            _log.LogInformation("Signal receive loop not started (not configured / disabled).");
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            try { await RunOnceAsync(stoppingToken); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex) when (BackgroundPass.GoesOn(ex, stoppingToken)) { _log.LogWarning(ex, "Signal receive connection dropped; reconnecting in 5s"); }
            try { await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken); } catch { break; }
        }
    }

    private async Task RunOnceAsync(CancellationToken ct)
    {
        using var ws = new ClientWebSocket();
        await ws.ConnectAsync(_signal.GetReceiveUri(), ct);
        _log.LogInformation("Signal receive WebSocket connected.");

        // signal-cli keeps the socket open and pushes frames. A watchdog caps the wait
        // per message (deadline reset after every received one): when it fires we treat
        // it as a normal reconnect, not an error — idle chats reconnecting every 15 min
        // are harmless, dead sockets recover.
        var buf = new byte[64 * 1024];
        while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
        {
            string text;
            bool closed;
            using (var watchdog = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                watchdog.CancelAfter(ReceiveWatchdogTimeout);
                try { (text, closed) = await ReceiveFullAsync(ws, buf, watchdog.Token); }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    _log.LogDebug("Signal receive socket idle for {Timeout} — reconnecting", ReceiveWatchdogTimeout);
                    break;
                }
            }
            if (closed) break;
            if (text.Length == 0) continue;

            // Daily cleanup of reply routing and deleted sessions' bindings (idempotent —
            // harmless if Telegram prunes too).
            if (DateTime.UtcNow - _lastPrune > TimeSpan.FromHours(24))
            {
                var stale = await _bindings.PruneAsync(ct);
                if (stale > 0) _log.LogInformation("Removed {Count} chat bindings of deleted sessions", stale);
                _lastPrune = DateTime.UtcNow;
            }

            var envelope = SignalEnvelope.Parse(text);
            if (envelope is not null)
            {
                try { await DispatchAsync(envelope, ct); }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                catch (Exception ex) { _log.LogWarning(ex, "Handling a Signal message failed; continuing"); }
            }
        }
    }

    private Ee.Sharing.SharedSignalChat? Copies => _shared is { Enabled: true } ? _shared.Chat<Ee.Sharing.SharedSignalChat>() : null;

    private async Task DispatchAsync(SignalEnvelope e, CancellationToken ct)
    {
        // The sender's number IS the identity: only verified, opted-in users may
        // interact — every other sender is ignored entirely (no reply, no log with PII).
        var user = await _users.GetBySignalNumberAsync(e.Sender, ct);
        if (user is not { SignalVerified: true, SignalEnabled: true }) return;

        if (e is { ReactionEmoji: not null, ReactionTargetTimestamp: not null })
        {
            await HandleReactionAsync(e, user, ct);
            return;
        }

        // Before the commands: whatever quotes a copy is meant for that copy, never for the sender's own sessions.
        if (_decisions is not null && Copies is { } copies && await copies.HandleAsync(_shared!, e, _decisions, ct)) return;

        var text = e.Text?.Trim() ?? "";
        if (text.Length == 0) return;

        // Quoting a permission prompt with "always" grants allowAlways. Quotes of
        // anything else fall through to normal routing (plain input "always").
        if (text.Equals("always", StringComparison.OrdinalIgnoreCase) && e.QuotedTimestamp is not null)
        {
            var req = await _permissions.GetByPromptMessageAsync("signal", e.Sender, e.QuotedTimestamp, ct);
            if (req is not null && req.Owner == user.Owner)
            {
                var resolved = await _permissions.ResolveAsync(req.Id, "allowAlways", req.SessionId, ct, user.Owner, "signal");
                // A typed message deserves feedback either way (reactions stay silent).
                await _signal.SendAsync(e.Sender, resolved switch
                {
                    null => "Already decided/expired — see the web terminal.",
                    { Decision: "deny" } => $"⛔ Denied — {resolved.Tool}",
                    _ => $"✅ Allowed — {resolved.Tool} (won't ask again this run)"
                }, ct);
                return;
            }
        }

        var parts = text.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        switch (parts[0].ToLowerInvariant())
        {
            case "!sessions":
                await HandleSessionsAsync(e, user, ct);
                return;
            case "!use":
                await HandleUseAsync(e, user, parts.Length > 1 ? parts[1] : "", ct);
                return;
            case "!unpin":
                await _signal.SendAsync(e.Sender, ChatFormatting.UnpinnedAnswer(await _bindings.UnpinAsync("signal", e.Sender, ct)), ct);
                return;
            case Ee.Sharing.SharedSignalChat.OffCommand when Copies is not null:
                await _signal.SendAsync(e.Sender, e.QuotedTimestamp is null ? Ee.Sharing.SharedSignalChat.OffHint : Ee.Sharing.SharedChatRelay.Invalid, ct);
                return;
            case "!status":
                await HandleStatusAsync(e, user, ct);
                return;
            case "!new":
                await HandleNewAsync(e, user, parts.Length > 1 ? parts[1] : "", ct);
                return;
            case "!repos" or "!projects":
                await _signal.SendAsync(e.Sender,
                    await _repos.ListProjectsTextAsync(user.Owner, parts.Length > 1 ? parts[1] : null, ct), ct);
                return;
            default:
                await HandlePlainAsync(e, user, text, ct);
                return;
        }
    }

    // ------------------------------------------------------------------ reactions

    /// <summary>👍/👎 on a permission prompt resolves it; other emoji (and reactions on
    /// non-prompt messages) are ignored. Already-decided/expired prompts stay silent —
    /// reaction spam must not produce message spam.</summary>
    private async Task HandleReactionAsync(SignalEnvelope e, AppUser user, CancellationToken ct)
    {
        var req = await _permissions.GetByPromptMessageAsync("signal", e.Sender, e.ReactionTargetTimestamp!, ct);
        if (req is null) return;
        if (req.Owner != user.Owner) return; // never decide another account's request

        var decision = ReactionDecision(e.ReactionEmoji!);
        if (decision is null) return;

        var resolved = await _permissions.ResolveAsync(req.Id, decision, req.SessionId, ct, user.Owner, "signal");
        if (resolved is null) return;

        var verb = resolved.Decision == "deny" ? "⛔ Denied" : "✅ Allowed";
        await _signal.SendAsync(e.Sender, $"{verb} — {resolved.Tool}", ct);
    }

    /// <summary>Maps a reaction emoji to a permission decision: 👍 → "allow", 👎 → "deny",
    /// anything else → null. StartsWith tolerates skin-tone variants (👍🏽) — still the
    /// same gesture. Pure — exposed for tests.</summary>
    public static string? ReactionDecision(string emoji)
        => emoji.StartsWith("👍", StringComparison.Ordinal) ? "allow"
         : emoji.StartsWith("👎", StringComparison.Ordinal) ? "deny"
         : null;

    // ------------------------------------------------------------------- commands

    /// <summary>Lists this number's sessions with their live phase. Defensive owner
    /// filter: bindings must belong to the sender's account.</summary>
    private async Task HandleSessionsAsync(SignalEnvelope e, AppUser user, CancellationToken ct)
    {
        var bindings = (await _bindings.ListByChatAsync("signal", e.Sender, ct))
            .Where(b => b.Owner == user.Owner).ToList();
        if (bindings.Count == 0)
        {
            await _signal.SendAsync(e.Sender, "No sessions here yet.", ct);
            return;
        }

        // One listing instead of a lookup per binding; a session missing from it was deleted
        // and is left out rather than shown as "Unknown".
        var live = (await _sessions.ListSessionsAsync(user.Owner, ct)).ToDictionary(s => s.Id);
        var title = await _titles.ForOwnerAsync(user.Owner, ct);
        var rows = bindings.Where(b => live.ContainsKey(b.SessionId))
            .Select(b => new ChatSessionRow(b.SessionId, title(live[b.SessionId].Title), live[b.SessionId].Phase,
                live[b.SessionId].LastActivityAt, b.Active))
            .ToList();
        if (rows.Count == 0)
        {
            await _signal.SendAsync(e.Sender, "No sessions here yet.", ct);
            return;
        }
        await _signal.SendAsync(e.Sender, ChatFormatting.SessionList(rows, "!"), ct);
    }

    /// <summary>Points the chat's plain replies at the session matching the tag.</summary>
    private async Task HandleUseAsync(SignalEnvelope e, AppUser user, string tag, CancellationToken ct)
    {
        if (ChatFormatting.IsUnpinArgument(tag))
        {
            await _signal.SendAsync(e.Sender, ChatFormatting.UnpinnedAnswer(await _bindings.UnpinAsync("signal", e.Sender, ct)), ct);
            return;
        }
        if (ChatFormatting.NormalizeTag(tag).Length == 0)
        {
            await _signal.SendAsync(e.Sender, "Usage: !use #ab12 or !use ab12. !use auto (or !unpin) follows the newest session.", ct);
            return;
        }
        var (match, count) = ChatFormatting.FindByTag(tag,
            (await _bindings.ListByChatAsync("signal", e.Sender, ct)).Where(b => b.Owner == user.Owner),
            b => b.SessionId);
        if (count > 1)
        {
            await _signal.SendAsync(e.Sender, "Ambiguous — be more specific.", ct);
            return;
        }
        // A binding the prune has not reached yet must not become the active session again.
        var live = match is null ? null : await _sessions.GetSessionAsync(match.Owner, match.SessionId, ct);
        if (live is null)
        {
            await _signal.SendAsync(e.Sender, "No session matches that tag.", ct);
            return;
        }

        await _bindings.PinAsync("signal", e.Sender, match!.SessionId, user.Owner, ct);
        await _signal.SendAsync(e.Sender, ChatFormatting.PinnedAnswer(match.SessionId, await _titles.ForChatAsync(user.Owner, live.Title, ct), "!"), ct);
    }

    /// <summary>
    /// Starts a new autonomous session from Signal: "!new [+repo …] &lt;prompt&gt;". The
    /// sender's verified number IS the identity (checked in DispatchAsync), so the session
    /// runs under their account — same authority as a reply into a running session.
    /// Leading "+repo" tokens attach repositories (see ChatRepoService). The session's
    /// conversation opens here immediately and becomes the active session.
    /// </summary>
    private async Task HandleNewAsync(SignalEnvelope e, AppUser user, string prompt, CancellationToken ct)
    {
        var (repoTokens, rest) = ChatFormatting.SplitRepoTokens(prompt);
        if (string.IsNullOrWhiteSpace(rest))
        {
            await _signal.SendAsync(e.Sender, "Send !new <prompt> — starts an autonomous session that works on the prompt. Add repos with leading +name tokens (!repos lists them).", ct);
            return;
        }
        var resolution = await _repos.ResolveAsync(user.Owner, repoTokens, ct);
        if (resolution.Error is not null)
        {
            await _signal.SendAsync(e.Sender, $"⚠️ {resolution.Error}", ct);
            return;
        }

        Models.SessionInfo info;
        try
        {
            info = await _sessions.CreateSessionAsync(user.Owner, new Models.CreateSessionRequest
            {
                Title = ChatFormatting.TitleFromPrompt(await _titles.ForChatAsync(user.Owner, rest, ct)),
                Mode = Models.SessionMode.Autonomous,
                Prompt = rest,
                Repos = resolution.Repos.ToList()
            }, ct);
        }
        catch (Exception ex) when (ex is ArgumentException or SessionLimitExceededException
                                     or Usage.UsageLimitExceededException)
        {
            await _signal.SendAsync(e.Sender, $"⚠️ Could not start the session: {ex.Message}", ct);
            return;
        }

        if (SessionStatus.NotStarted(info) is { } reason)
        {
            await _signal.SendAsync(e.Sender, $"⚠️ {reason} The session is kept; you can resume it in the web app.", ct);
            return;
        }

        // Open the session's conversation right away (header mirrors the notifier's
        // first contact) and point plain replies at it.
        var header = ChatFormatting.Header(info.Id, await _titles.ForChatAsync(user.Owner, info.Title, ct)) + $" ({info.Mode})\n" +
                     (string.IsNullOrEmpty(_frontendOrigin) ? "" : $"{_frontendOrigin}/s/{info.Id}\n") +
                     "Quote a message of this session to answer it; plain replies go to the newest session unless you chose one with !use. !status shows progress.";
        var headerTs = await _signal.SendAsync(e.Sender, header, ct);
        var binding = new ChatBinding("signal", info.Id, user.Owner, e.Sender, null, null, false);
        await _bindings.UpsertAsync(binding, ct);
        if (headerTs is not null) await _bindings.RecordMessageAsync("signal", e.Sender, headerTs, info.Id, ct);
        await _bindings.ChooseAsync("signal", e.Sender, info.Id, ct);
    }

    /// <summary>Answers with the target session's current state.</summary>
    private async Task HandleStatusAsync(SignalEnvelope e, AppUser user, CancellationToken ct)
    {
        var binding = await ResolveBindingAsync(e, ct);
        if (binding is null || binding.Owner != user.Owner)
        {
            await _signal.SendAsync(e.Sender, await DeletedAnswerAsync(e, user, ct) ?? "No active session. !sessions lists them.", ct);
            return;
        }

        var live = await _sessions.GetSessionAsync(binding.Owner, binding.SessionId, ct);
        var pendingTool = await _permissions.GetPendingBySessionAsync(binding.SessionId, ct);
        var link = SessionLink(binding.SessionId);
        await _signal.SendAsync(e.Sender, ChatFormatting.StatusText(
            live?.Phase ?? "Unknown", live?.QuestionPending ?? false, pendingTool, link, live?.Agent), ct);
    }

    // ---------------------------------------------------------------- plain input

    private string? SessionLink(string sessionId) => _frontendOrigin.Length == 0 ? null : $"{_frontendOrigin}/s/{sessionId}";

    /// <summary>Plain reply: routed to a session and typed into its terminal.</summary>
    private async Task HandlePlainAsync(SignalEnvelope e, AppUser user, string text, CancellationToken ct)
    {
        var binding = await ResolveBindingAsync(e, ct);
        if (binding is null)
        {
            await _signal.SendAsync(e.Sender, await DeletedAnswerAsync(e, user, ct) ?? "No active session. !sessions lists them.", ct);
            return;
        }

        // Ownership guard: bindings are created from the owner's own number, but a
        // stale row must never let one account drive another account's session.
        if (binding.Owner != user.Owner)
        {
            _log.LogWarning("Ignoring Signal reply for session {Id}: sender is not the session owner", binding.SessionId);
            return;
        }

        var info = await _sessions.GetSessionAsync(binding.Owner, binding.SessionId, ct);
        if (info?.WaitingForFiles is not null)
        {
            await _signal.SendAsync(e.Sender, "Reply not sent. Wait for the task files to finish uploading, then send it again.", ct);
            return;
        }
        if (info?.PodIp is not { Length: > 0 } podIp || info.Phase != "Running")
        {
            await _signal.SendAsync(e.Sender, "⚠️ Session is not running — cannot deliver the reply.", ct);
            return;
        }

        try
        {
            async Task<bool> CurrentAsync() =>
                await _users.GetBySignalNumberAsync(e.Sender, ct) is { SignalVerified: true, SignalEnabled: true } current &&
                current.Owner == binding.Owner;
            var handled = _shared is null ? (bool?)null :
                await _shared.OwnerAnswerAsync(info.Agent, binding.SessionId, binding.Owner, binding.Owner, podIp, text,
                    null, null, async message =>
                    {
                        if (await CurrentAsync()) await _signal.SendAsync(e.Sender, message, ct);
                    }, ct, CurrentAsync);
            if (handled == false) return;
            if (handled is null)
                await AgentTerminal.SendInputAsync(_pods, binding.SessionId, podIp, _agentPort, info.Agent, text, ct);
        }
        catch (AgentPodNotConfirmedException)
        {
            // The stored address is no longer this session's pod (#229); the reply goes nowhere.
            await _signal.SendAsync(e.Sender, "⚠️ Session is not running — cannot deliver the reply.", ct);
            return;
        }
        catch (AgentDialogOpenException ex)
        {
            await _signal.SendAsync(e.Sender, ChatFormatting.DialogAnswer(ex.Takes, SessionLink(binding.SessionId)), ct);
            return;
        }
        await _sessions.TouchActivityAsync(binding.Owner, binding.SessionId, ct);
        _log.LogInformation("Delivered Signal reply to session {Id}", binding.SessionId);

        // Signal cannot edit messages, so the "working…" indicator is a static message:
        // delete the previous one (best-effort) and send a fresh frame — no animation
        // loop. Stop() is a cheap no-op here, just cross-platform defense.
        _indicator.Stop(binding.SessionId);
        if (binding.StatusRef is { } oldRef) await _signal.TryDeleteAsync(binding.ChatId, oldRef, ct);
        var ts = await _signal.SendAsync(e.Sender, WorkingIndicator.FramesFor(info.Agent)[0], ct);
        if (ts is not null) await _bindings.SetStatusRefAsync("signal", binding.SessionId, ts, ct);
    }

    /// <summary>
    /// The session a message is meant for: (1) the quoted message's session, else
    /// (2) the session pinned with !use, else (3) the chat's active session. A pinned session
    /// that was deleted resolves to nothing, so the message gets an error, not another session. A quote of an unknown message resolves to
    /// nothing on purpose — silently redirecting it to the active session would
    /// deliver the reply somewhere the user did not aim at.
    /// </summary>
    private async Task<ChatBinding?> ResolveBindingAsync(SignalEnvelope e, CancellationToken ct)
    {
        if (e.QuotedTimestamp is not null)
        {
            var sessionId = await _bindings.GetSessionByMessageAsync("signal", e.Sender, e.QuotedTimestamp, ct);
            return sessionId is null ? null : await _bindings.GetAsync("signal", sessionId, ct);
        }
        if (await _bindings.GetPinAsync("signal", e.Sender, ct) is { } pin)
            return await _bindings.GetAsync("signal", pin.SessionId, ct);
        return await _bindings.GetActiveAsync("signal", e.Sender, ct);
    }

    /// <summary>
    /// The answer when the chat's active session was deleted. A quote is not recognised: the
    /// delete removed the session's reply-routing rows. Null when nothing was deleted or the
    /// marker belongs to another account.
    /// </summary>
    private async Task<string?> DeletedAnswerAsync(SignalEnvelope e, AppUser user, CancellationToken ct)
    {
        // It can also be a copy of a shared session whose share ended.
        if (e.QuotedTimestamp is not null) return Copies is null ? null : Ee.Sharing.SharedChatRelay.Invalid;
        if (await _bindings.GetPinAsync("signal", e.Sender, ct) is { } pin && pin.Owner == user.Owner)
            return ChatFormatting.PinnedSessionGoneAnswer(pin.SessionId,
                await _titles.ForChatAsync(user.Owner, (await _bindings.GetDeletedAsync("signal", pin.SessionId, ct))?.Title, ct), "!");
        var gone = await _bindings.GetDeletedActiveAsync("signal", e.Sender, ct);
        return gone is null || gone.Owner != user.Owner ? null
            : ChatFormatting.DeletedSessionAnswer(gone.SessionId, await _titles.ForChatAsync(user.Owner, gone.Title, ct), topic: false, "!");
    }

    private async Task<(string text, bool closed)> ReceiveFullAsync(ClientWebSocket ws, byte[] buf, CancellationToken ct)
    {
        using var ms = new MemoryStream();
        WebSocketReceiveResult msg;
        var oversized = false;
        do
        {
            msg = await ws.ReceiveAsync(buf, ct);
            if (msg.MessageType == WebSocketMessageType.Close) return ("", true);
            if (!oversized && ms.Length + msg.Count > MaxMessageBytes)
            {
                oversized = true; // drain the rest of the message, then drop it
                _log.LogWarning("Signal receive message exceeds {Max} bytes — skipping it", MaxMessageBytes);
            }
            if (!oversized) ms.Write(buf, 0, msg.Count);
        } while (!msg.EndOfMessage);
        return (oversized ? "" : Encoding.UTF8.GetString(ms.ToArray()), false);
    }
}
