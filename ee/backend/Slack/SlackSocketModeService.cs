// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Slack integration.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Licensing;
using AgentHub.Api.Models;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Usage;

namespace AgentHub.Api.Ee.Slack;

/// <summary>
/// Slack Socket Mode listener: keeps an outbound WebSocket to Slack (no public
/// endpoint needed) and turns thread replies into session input. Runs only when a
/// bot + app token are configured and the enterprise license is valid.
/// </summary>
public sealed class SlackSocketModeService : BackgroundService
{
    private readonly SlackOptions _opts;
    private readonly IEnterpriseLicense _license;
    private readonly SlackClient _slack;
    private readonly SlackThreadStore _threads;
    private readonly AgentHub.Api.Permissions.PermissionStore _permissions;
    private readonly ISessionService _sessions;
    private readonly UserDirectory _users;
    private readonly ChatRepoService _repos;
    private readonly WorkingIndicator _indicator;
    private readonly IAgentPodRequests _pods;
    private readonly AgentHub.Api.Ee.Sharing.SharedChatRelay? _shared;
    private readonly SlackSenderGate _senders;
    private readonly ISlackTargetResolver? _targets;
    private readonly int _agentPort;
    private readonly string _frontendOrigin;
    private readonly ILogger<SlackSocketModeService> _log;
    private readonly DecisionRequestService? _decisions;
    private readonly ChatFollowUps? _followUps;
    private readonly ChatCompletions? _completions;
    private readonly IDecisionRequestStore? _decisionRequests;

    private readonly AgentHub.Api.Chat.ChatTitles _titles;

    public SlackSocketModeService(SlackOptions opts, IEnterpriseLicense license, SlackClient slack,
        SlackThreadStore threads, AgentHub.Api.Permissions.PermissionStore permissions,
        ISessionService sessions, UserDirectory users, ChatRepoService repos, WorkingIndicator indicator,
        IAgentPodRequests pods, SlackSenderGate senders, IConfiguration cfg, ILogger<SlackSocketModeService> log,
        DecisionRequestService? decisions = null, IDecisionRequestStore? decisionRequests = null, ChatCompletions? completions = null, ISlackTargetResolver? targets = null,
        ChatFollowUps? followUps = null,
        AgentHub.Api.Ee.Sharing.SharedChatRelay? sharedQuestions = null)
    {
        _targets = targets;
        _titles = new(() => sessions);
        _followUps = followUps;
        _completions = completions;
        _decisions = decisions; _decisionRequests = decisionRequests;
        _shared = sharedQuestions;
        _pods = pods; _senders = senders;
        _opts = opts; _license = license; _slack = slack; _threads = threads; _permissions = permissions;
        _sessions = sessions; _users = users; _repos = repos; _indicator = indicator;
        _agentPort = cfg.GetValue("AgentHub:AgentPort", 7681);
        _frontendOrigin = (cfg["FrontendOrigin"] ?? "").TrimEnd('/');
        _log = log;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!_opts.CanReceive)
        {
            _log.LogInformation("Slack Socket Mode not started (no app token / disabled).");
            return;
        }
        if (!_license.Enabled)
        {
            _log.LogWarning("Slack Socket Mode not started: no valid enterprise license.");
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            try { await RunOnceAsync(stoppingToken); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex) when (BackgroundPass.GoesOn(ex, stoppingToken)) { _log.LogWarning(ex, "Slack Socket Mode connection dropped; reconnecting in 5s"); }
            try { await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken); } catch { break; }
        }
    }

    private async Task RunOnceAsync(CancellationToken ct)
    {
        var url = await _slack.OpenSocketAsync(ct);
        if (url is null) { await Task.Delay(TimeSpan.FromSeconds(10), ct); return; }

        using var ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri(url), ct);
        _log.LogInformation("Slack Socket Mode connected.");

        var buf = new byte[64 * 1024];
        while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
        {
            var (text, closed) = await ReceiveFullAsync(ws, buf, ct);
            if (closed) break;
            if (text.Length == 0) continue;

            using var doc = JsonDocument.Parse(text);
            var root = doc.RootElement;
            var type = root.TryGetProperty("type", out var t) ? t.GetString() : null;

            // Ack every envelope that carries one, so Slack does not retry.
            if (root.TryGetProperty("envelope_id", out var env) && env.GetString() is { } envelopeId)
                await SendAsync(ws, JsonSerializer.Serialize(new { envelope_id = envelopeId }), ct);

            if (type == "disconnect") break;               // Slack asks us to reconnect
            await HandleEnvelopeAsync(root, ct);
        }
    }

    /// <summary>Acts on one Socket Mode envelope after it was acknowledged.</summary>
    public Task HandleEnvelopeAsync(JsonElement root, CancellationToken ct)
    {
        var type = root.TryGetProperty("type", out var t) ? t.GetString() : null;
        return type switch
        {
            "interactive" => HandleInteractiveAsync(root, ct),
            "events_api" => HandleEventAsync(root, ct),
            _ => Task.CompletedTask
        };
    }

    // A failure while handling one event (Postgres/k8s hiccup, Slack API error) must not
    // tear down the socket loop — the envelope was already acked, so just log and move on.
    private async Task HandleEventAsync(JsonElement root, CancellationToken ct)
    {
        try { await HandleEventCoreAsync(root, ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex) { _log.LogWarning(ex, "Handling a Slack event failed; continuing"); }
    }

    private async Task HandleEventCoreAsync(JsonElement root, CancellationToken ct)
    {
        if (!root.TryGetProperty("payload", out var payload) ||
            !payload.TryGetProperty("event", out var ev)) return;
        // The channel-wide file_shared notification normally lacks thread_ts.
        // Its matching file_share message carries both the thread and caption.
        var shared = ev.TryGetProperty("type", out var et) && et.GetString() == "file_shared";
        if (!shared && et.ValueKind != JsonValueKind.Undefined && et.GetString() != "message") return;
        // Ignore edits/deletes and anything the bot itself posted (avoid loops).
        if (ev.TryGetProperty("subtype", out var subtype) && subtype.GetString() != "file_share") return;
        if (ev.TryGetProperty("bot_id", out _)) return;
        var textReply = ev.TryGetProperty("text", out var txt) ? txt.GetString() ?? "" : "";
        var ids = shared ? new[] { ev.GetProperty("file_id").GetString()! }
            : ev.TryGetProperty("files", out var items) ? items.EnumerateArray()
                .Select(item => item.GetProperty("id").GetString()!).ToArray() : [];
        if (ids.Length == 0 && (string.IsNullOrWhiteSpace(textReply) || subtype.ValueKind != JsonValueKind.Undefined)) return;
        if (!ev.TryGetProperty("thread_ts", out var tts) || tts.GetString() is not { } threadTs)
        {
            if (ids.Length > 0) return;
            // Outside a session thread only "!new <prompt>" (starts a session and opens
            // its thread right here) and "!repos [query]" are understood.
            if (ChatFormatting.TryParseNewCommand(textReply, out var prompt))
                await HandleNewSessionAsync(ev, prompt, ct);
            else if (ChatFormatting.TryParseReposCommand(textReply, out var query))
                await HandleListReposAsync(ev, query, ct);
            return;
        }

        var thread = await _threads.GetByThreadTsAsync(threadTs, ct);
        if (thread is null)
        {
            if (_decisions is not null && _shared?.Chat<AgentHub.Api.Ee.Sharing.SharedSlackChat>() is { Enabled: true } copies &&
                await copies.HandleReplyAsync(_shared, ev, threadTs, Unescape(textReply), ids.Length > 0, _decisions, ct)) return;
            if (await HandlePromptReplyAsync(ev, threadTs, textReply, ids.Length > 0, ct)) return;
            if (ev.TryGetProperty("channel", out var channelValue) && channelValue.GetString() is { } channel &&
                await _threads.IsDeletedThreadAsync(channel, threadTs, ct))
                await _slack.PostMessageAsync(channel, DeletedThreadAnswer, threadTs, ct);
            // A copy whose share ended has no receipt any more. In the direct conversation the message above is then
            // the bot's own, and silence would look like an accepted answer.
            else if (channelValue.ValueKind == JsonValueKind.String && channelValue.GetString() is ['D', ..] dm &&
                ev.TryGetProperty("user", out var writing) && writing.GetString() is { } person &&
                ev.TryGetProperty("parent_user_id", out var parent) && parent.GetString() != person)
                await _slack.PostEphemeralAsync(dm, person, $":information_source: {AgentHub.Api.Ee.Sharing.SharedChatRelay.Invalid}", threadTs, ct);
            return;
        }

        async Task<bool> CurrentAsync(CancellationToken token) => _targets is null ||
            await _targets.ForThreadAsync(thread.Owner, thread, token) == thread.Channel;
        var info = await _sessions.GetSessionAsync(thread.Owner, thread.SessionId, ct);
        if (info is null)
        {
            // Deletion can race the lookup above; the captured thread still deserves a clear answer.
            await _slack.PostMessageAsync(thread.Channel, DeletedThreadAnswer, threadTs, ct);
            return;
        }

        // Everything below drives the session or reports on it, so the sender has to be
        // someone who may write to it — before "!status" too, which shows the pending tool.
        var sender = ev.TryGetProperty(shared ? "user_id" : "user", out var su) ? su.GetString() : null;
        var writer = await AllowedPrincipalAsync(sender, thread.Owner, thread.SessionId, thread.Channel, threadTs, ct);
        if (writer is null) return;

        // "!status" is answered by the hub itself instead of being typed into the session.
        if (ids.Length == 0 && textReply.Trim().Equals("!status", StringComparison.OrdinalIgnoreCase))
        {
            if (await CurrentAsync(ct)) await PostStatusAsync(thread, threadTs, info, ct);
            return;
        }

        if (info.WaitingForFiles is not null)
        {
            if (sender is not null && await CurrentAsync(ct))
                await _slack.PostEphemeralAsync(thread.Channel, sender, "Reply not sent. Wait for the task files to finish uploading, then send it again.", threadTs, ct);
            return;
        }
        if (_followUps is not null && (ids.Length > 0 || ChatFollowUps.Qualifies(info)))
        {
            if (!ev.TryGetProperty(shared ? "channel_id" : "channel", out var origin) || origin.GetString() != thread.Channel) return;
            ChatAttachments? attachments = null;
            if (ids.Length > 0)
            {
                attachments = new ChatAttachments(writer,
                    ids.Select<string, Func<CancellationToken, Task<ChatFile>>>(id => token => _slack.ResolveFileAsync(id, token)).ToArray());
            }
            await _followUps.EnqueueAsync(info, "slack", textReply,
                async token => _license.Enabled &&
                    await _senders.CheckAsync(sender, thread.Owner, thread.SessionId, token) is { Allowed: true } check &&
                    (attachments is null || attachments.Principal == check.Principal),
                async (message, token) =>
                {
                    if (sender is not null && await CurrentAsync(token))
                        await _slack.PostEphemeralAsync(thread.Channel, sender, message, threadTs, token);
                }, ct, attachments, sender);
            return;
        }
        if (ids.Length > 0 || info.PodIp is not { Length: > 0 } podIp || info.Phase != "Running")
        {
            if (await CurrentAsync(ct)) await _slack.PostMessageAsync(thread.Channel, ":warning: Session is not running — cannot deliver the reply.", threadTs, ct);
            return;
        }

        try
        {
            Func<Task>? begin = _completions is null ? null : () => _completions.BeginAsync(thread.SessionId, thread.Owner, "slack", ct, textReply);
            var handled = _shared is null ? (bool?)null :
                await _shared.OwnerAnswerAsync(info.Agent, thread.SessionId, thread.Owner, writer, podIp, textReply,
                    null, begin, async message =>
                    {
                        if (sender is not null && await CurrentAsync(ct))
                            await _slack.PostEphemeralAsync(thread.Channel, sender, message, threadTs, ct);
                    }, ct, async () => _license.Enabled &&
                        await _senders.CheckAsync(sender, thread.Owner, thread.SessionId, ct) is { Allowed: true } check &&
                        check.Principal == writer);
            if (handled == false) return;
            if (handled is null)
                await AgentTerminal.SendInputAsync(_pods, thread.SessionId, podIp, _agentPort, info.Agent, textReply, ct, begin);
        }
        catch (AgentPodNotConfirmedException)
        {
            // The stored address is no longer this session's pod (#229); the reply goes nowhere.
            if (await CurrentAsync(ct)) await _slack.PostMessageAsync(thread.Channel, ":warning: Session is not running — cannot deliver the reply.", threadTs, ct);
            return;
        }
        catch (AgentDialogOpenException e)
        {
            if (await CurrentAsync(ct)) await _slack.PostMessageAsync(thread.Channel, ChatFormatting.DialogAnswer(e.Takes, SessionLink(thread.SessionId)), threadTs, ct);
            return;
        }
        await _sessions.TouchActivityAsync(thread.Owner, thread.SessionId, ct);
        _log.LogInformation("Delivered Slack reply to session {Id}", thread.SessionId);

        if (!await CurrentAsync(ct)) return;
        // A previous status message may still be up (second reply while working) — remove it first.
        if (thread.StatusTs is { } oldTs) await _slack.DeleteMessageAsync(thread.Channel, oldTs, ct);

        // Show a lightweight "working…" indicator until the session's next event.
        var frames = WorkingIndicator.FramesFor(info.Agent);
        var statusTs = await _slack.PostMessageAsync(thread.Channel, frames[0], threadTs, ct);
        if (statusTs is not null)
        {
            await _threads.SetStatusTsAsync(thread.SessionId, statusTs, ct);
            var channel = thread.Channel;
            _indicator.Start(thread.SessionId, async (text, c) => await CurrentAsync(c) && await _slack.UpdateMessageAsync(channel, statusTs, text, null, c), frames);
        }
    }

    /// <summary>
    /// Starts a new autonomous session from Slack: "!new &lt;prompt&gt;" anywhere the bot
    /// can read. The sender is mapped to their AgentHub account via their
    /// workspace-verified Slack email — the same identity the notifier trusts in the
    /// opposite direction (email → DM). The session's thread is opened in the same
    /// conversation, so replies and permission prompts continue there.
    /// </summary>
    private async Task HandleNewSessionAsync(JsonElement ev, string prompt, CancellationToken ct)
    {
        var channel = ev.TryGetProperty("channel", out var ch) ? ch.GetString() : null;
        var slackUser = ev.TryGetProperty("user", out var us) ? us.GetString() : null;
        if (channel is null || slackUser is null) return;

        var (repoTokens, rest) = ChatFormatting.SplitRepoTokens(prompt);
        if (rest.Length == 0)
        {
            await _slack.PostMessageAsync(channel, "Send `!new <prompt>` — starts an autonomous session that works on the prompt. Add repos with leading `+name` tokens (`!repos` lists them).", null, ct);
            return;
        }

        var email = await _slack.GetUserEmailAsync(slackUser, ct);
        var user = email is null ? null : await _users.GetUniqueByEmailAsync(email, ct);
        if (user is null || !user.SlackEnabled)
        {
            await _slack.PostMessageAsync(channel,
                ":warning: I can't map your Slack account to an AgentHub user (matching, unambiguous email required).", null, ct);
            return;
        }

        var resolution = await _repos.ResolveAsync(user.Owner, repoTokens, ct);
        if (resolution.Error is not null)
        {
            await _slack.PostMessageAsync(channel, $":warning: {Escape(resolution.Error)}", null, ct);
            return;
        }

        SessionInfo info;
        try
        {
            info = await _sessions.CreateSessionAsync(user.Owner, new CreateSessionRequest
            {
                Title = ChatFormatting.TitleFromPrompt(await _titles.ForChatAsync(user.Owner, rest, ct)),
                Mode = SessionMode.Autonomous,
                Prompt = rest,
                Repos = resolution.Repos.ToList()
            }, ct);
        }
        catch (Exception e) when (e is ArgumentException or SessionLimitExceededException or UsageLimitExceededException)
        {
            await _slack.PostMessageAsync(channel, $":warning: Could not start the session: {Escape(e.Message)}", null, ct);
            return;
        }

        if (SessionStatus.NotStarted(info) is { } reason)
        {
            await _slack.PostMessageAsync(channel, $":warning: {Escape(reason)} The session is kept; you can resume it in the web app.", null, ct);
            return;
        }

        // Open the session's thread right here (same header as the notifier's first
        // contact) so replies in it drive the session from the start.
        var header = $":robot_face: *Open AgentHub* · *{Escape((await _titles.ForChatAsync(user.Owner, info.Title, ct)).Or(info.Id))}* (`{info.Mode}`)\n" +
                     $"Session `{info.Id}` — owner `{user.Owner}`\n" +
                     (string.IsNullOrEmpty(_frontendOrigin) ? "" : $"<{_frontendOrigin}/s/{info.Id}|Open the session ↗>\n") +
                     "_Reply in this thread to talk to the agent. !status shows progress._";
        var ts = await _slack.PostMessageAsync(channel, header, null, ct);
        if (ts is null)
        {
            _log.LogWarning("Slack header for session {Id} failed — the session runs without a thread", info.Id);
            return;
        }
        await _threads.UpsertAsync(new SlackThread(info.Id, user.Owner, channel, ts, CommandOverride: user.SlackChannelOverride ?? ""), ct);
    }

    /// <summary>Answers "!repos [query]" with the sender's git projects — the same
    /// email-based account mapping as !new.</summary>
    private async Task HandleListReposAsync(JsonElement ev, string query, CancellationToken ct)
    {
        var channel = ev.TryGetProperty("channel", out var ch) ? ch.GetString() : null;
        var slackUser = ev.TryGetProperty("user", out var us) ? us.GetString() : null;
        if (channel is null || slackUser is null) return;

        var email = await _slack.GetUserEmailAsync(slackUser, ct);
        var user = email is null ? null : await _users.GetUniqueByEmailAsync(email, ct);
        if (user is null || !user.SlackEnabled)
        {
            await _slack.PostMessageAsync(channel,
                ":warning: I can't map your Slack account to an AgentHub user (matching, unambiguous email required).", null, ct);
            return;
        }

        var text = await _repos.ListProjectsTextAsync(user.Owner, query.Length == 0 ? null : query, ct);
        await _slack.PostMessageAsync(channel, Escape(text), null, ct);
    }

    private string? SessionLink(string sessionId) => _frontendOrigin.Length == 0 ? null : $"{_frontendOrigin}/s/{sessionId}";

    /// <summary>Answers a "!status" thread reply with the session's current state.</summary>
    private async Task PostStatusAsync(SlackThread thread, string threadTs, SessionInfo live, CancellationToken ct)
    {
        var pendingTool = await _permissions.GetPendingBySessionAsync(thread.SessionId, ct);
        var link = SessionLink(thread.SessionId);
        var text = AgentHub.Api.Chat.ChatFormatting.StatusText(
            live?.Phase ?? "Unknown", live?.QuestionPending ?? false,
            pendingTool is null ? null : Escape(pendingTool), link, live?.Agent);
        await _slack.PostMessageAsync(thread.Channel, text, threadTs, ct);
    }

    // Handles a Block Kit button click on a permission prompt (perm:<decision>:<id>). Like an
    // event, a failed click must not drop the socket: the envelope is acked already.
    private async Task HandleInteractiveAsync(JsonElement root, CancellationToken ct)
    {
        try { await HandleInteractiveCoreAsync(root, ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex) { _log.LogWarning(ex, "Handling a Slack interaction failed; continuing"); }
    }

    private async Task HandleInteractiveCoreAsync(JsonElement root, CancellationToken ct)
    {
        if (!root.TryGetProperty("payload", out var p)) return;
        var payloadType = p.TryGetProperty("type", out var pt) ? pt.GetString() : null;
        if (payloadType == "view_submission")
        {
            await HandleDecisionModalAsync(p, ct);
            return;
        }
        if (payloadType != "block_actions") return;
        if (!p.TryGetProperty("actions", out var actions) || actions.GetArrayLength() == 0) return;

        var actionId = actions[0].TryGetProperty("action_id", out var a) ? a.GetString() ?? "" : "";
        if (actionId.StartsWith(AgentHub.Api.Ee.Sharing.SharedChatRelay.Action, StringComparison.Ordinal))
        {
            var (from, thread) = Container(p);
            var message = p.TryGetProperty("container", out var c) && c.TryGetProperty("message_ts", out var ts0) ? ts0.GetString() : null;
            if (_decisions is not null && _shared?.Chat<AgentHub.Api.Ee.Sharing.SharedSlackChat>() is { } copies)
                await copies.HandleButtonAsync(_shared, actionId, from, message, thread, SlackUserId(p), _decisions, ct);
            return;
        }
        if (DecisionAction.TryParse(actionId, out var option, out var decisionId))
        {
            await HandleDecisionClickAsync(p, decisionId, option, ct);
            return;
        }
        if (!PermissionAction.TryParse(actionId, out var decision, out var reqId)) return;

        var u = p.TryGetProperty("user", out var userValue) && userValue.ValueKind == JsonValueKind.Object ? userValue : default;
        var hasUser = u.ValueKind == JsonValueKind.Object;
        var user = hasUser && u.TryGetProperty("username", out var un) ? un.GetString()
            : hasUser && u.TryGetProperty("name", out var nm) ? nm.GetString() : null;
        var slackUserId = hasUser && u.TryGetProperty("id", out var uid) ? uid.GetString() : null;
        var container = p.TryGetProperty("container", out var cont) ? cont : default;
        var channel = container.ValueKind == JsonValueKind.Object && container.TryGetProperty("channel_id", out var ch)
            ? ch.GetString() : null;
        var ts = container.ValueKind == JsonValueKind.Object && container.TryGetProperty("message_ts", out var mts)
            ? mts.GetString() : null;

        // A refusal must leave the owner's buttons intact, including on a late click.
        var threadTs = container.ValueKind == JsonValueKind.Object && container.TryGetProperty("thread_ts", out var tts)
            ? tts.GetString() : null;
        PermissionRequest? request;
        try
        {
            request = await _permissions.GetAsync(reqId, ct: ct);
            if (request is null || !request.MatchesPrompt("slack", channel, ts)) return;
            var principal = await AllowedPrincipalAsync(slackUserId, request.Owner, request.SessionId, channel, threadTs, ct);
            if (principal is null) return;
            if (principal != request.Owner)
            {
                await NotifyDecisionAsync(channel, slackUserId, threadTs,
                    "Only the session owner can allow or deny this request.", ct);
                return;
            }
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _log.LogWarning(ex, "Slack button check failed");
            await NotifyDecisionAsync(channel, slackUserId, threadTs, RetryButton, ct);
            return;
        }

        // Notification preferences govern updates to the channel, not the sender's identity.
        var resolved = await _permissions.ResolveAsync(reqId, decision, request.SessionId, ct, request.Owner, "slack");
        if (_targets is not null && await _targets.ForThreadAsync(request.Owner,
            await _threads.GetBySessionAsync(request.SessionId, ct), ct) != (channel ?? request.Channel)) return;
        if (resolved is null)
        {
            // Already decided or expired (or unknown) — reflect the final state instead
            // of leaving the click apparently dead.
            var existing = await _permissions.GetAsync(reqId, ct: ct);
            if (existing is { Channel: not null, MessageTs: not null } && existing.Owner == request.Owner &&
                existing.MatchesPrompt("slack", channel, ts))
                await _slack.UpdateMessageAsync(existing.Channel, existing.MessageTs,
                    existing.Decision == "expired"
                        ? SlackPermissionNotifier.ExpiredMessage(existing.Tool)
                        : $":information_source: Already decided ({DecisionVerb(existing.Decision)}) — *{Escape(existing.Tool)}*.", null, ct);
            return;
        }

        // Update the original message to reflect the decision and drop the buttons.
        channel ??= resolved.Channel;
        ts ??= resolved.MessageTs;
        var verb = resolved.Decision == "deny" ? ":no_entry: *Denied*" : ":white_check_mark: *Allowed*";
        var suffix = resolved.Decision == "allowAlways" ? " (won't ask again this run)" : "";
        if (channel is not null && ts is not null)
            await _slack.UpdateMessageAsync(channel, ts,
                $"{verb} — *{Escape(resolved.Tool)}*{suffix}" + (user is null ? "" : $" · by {user}"), null, ct);
    }

    /// <summary>
    /// A decision prompt's option button, or its "own words" button, which opens the modal.
    /// The clicker must be allowed to write to the session (owner or Collaborator) and answers as
    /// the AgentHub account their Slack identity maps to; <see cref="DecisionRequestService"/> then
    /// applies the same rule as the web app, and <see cref="SlackDecisionRelay"/> closes every copy.
    /// </summary>
    private async Task HandleDecisionClickAsync(JsonElement p, string id, int? option, CancellationToken ct)
    {
        if (_decisions is null || _decisionRequests is null) return;
        var slackUser = SlackUserId(p);
        var (channel, threadTs) = Container(p);
        DecisionRequest? request;
        string? principal;
        try
        {
            request = await _decisionRequests.GetAsync(id, ct);
            if (request is null || channel is null || !p.TryGetProperty("container", out var container) ||
                !container.TryGetProperty("message_ts", out var ts) || ts.GetString() is not { } message ||
                !request.MatchesPrompt(SlackDecisionRelay.Platform, channel, message)) return;
            principal = await DecisionSenderAsync(slackUser, request, channel, threadTs, ct);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _log.LogWarning(ex, "Slack decision check failed");
            await NotifyDecisionAsync(channel, slackUser, threadTs, RetryButton, ct);
            return;
        }
        if (principal is null) return;

        if (option is null)
        {
            var trigger = p.TryGetProperty("trigger_id", out var t) ? t.GetString() : null;
            if (trigger is null) return;
            if (request.Status != DecisionRequest.Pending)
            {
                await NotifyDecisionAsync(channel, slackUser, threadTs, "This request was already answered, withdrawn or expired.", ct);
                return;
            }
            await _slack.OpenViewAsync(trigger, SlackDecisionRelay.TextModal(await _decisions.ShownAsync(request, ct)), ct);
            return;
        }
        await AnswerDecisionAsync(principal, request, new DecisionAnswerBody(option, null), channel, slackUser, threadTs, ct);
    }

    /// <summary>The "own words" modal was submitted.</summary>
    private async Task HandleDecisionModalAsync(JsonElement p, CancellationToken ct)
    {
        if (_decisions is null || _decisionRequests is null) return;
        if (!p.TryGetProperty("view", out var view)) return;
        if (!view.TryGetProperty("callback_id", out var cb) || cb.GetString() != SlackDecisionRelay.TextModalCallback) return;
        var id = view.TryGetProperty("private_metadata", out var meta) ? meta.GetString() : null;
        if (id is null || await _decisionRequests.GetAsync(id, ct) is not { } request) return;
        var text = view.TryGetProperty("state", out var state) && state.TryGetProperty("values", out var values)
            && values.TryGetProperty("answer", out var block) && block.TryGetProperty("text", out var input)
            && input.TryGetProperty("value", out var value) ? value.GetString() : null;
        var slackUser = SlackUserId(p);
        // A modal has no channel of its own; refusals and results go to the request's prompt.
        var prompt = request.Prompts.FirstOrDefault(x => x.Platform == SlackDecisionRelay.Platform);
        var principal = await DecisionSenderAsync(slackUser, request, prompt?.Channel, null, ct);
        if (principal is null) return;
        await AnswerDecisionAsync(principal, request, new DecisionAnswerBody(null, text), prompt?.Channel, slackUser, null, ct);
    }

    /// <summary>
    /// A reply in the thread under a prompt that stands on its own (the session had no thread when
    /// it asked, so the prompt was posted as its own message): that thread belongs to nothing else, so
    /// the reply answers that prompt, whatever else is open. A late one is told so and goes nowhere. False
    /// when the thread is not a prompt's: a reply in the session's thread is input for the agent.
    /// </summary>
    private async Task<bool> HandlePromptReplyAsync(JsonElement ev, string threadTs, string text, bool files, CancellationToken ct)
    {
        if (_decisions is null || _decisionRequests is null) return false;
        // A file's own notification has no "channel"; its file_share message follows and is handled.
        if (!ev.TryGetProperty("channel", out var ch) || ch.GetString() is not { } channel) return false;
        if (await _decisionRequests.FindByPromptAsync(SlackDecisionRelay.Platform, channel, threadTs, ct) is not { } request) return false;
        var slackUser = ev.TryGetProperty("user", out var u) ? u.GetString() : null;
        if (await DecisionSenderAsync(slackUser, request, channel, threadTs, ct) is not { } principal) return true;
        if (files)
            await NotifyDecisionAsync(channel, slackUser, threadTs, "Please answer the decision with text and send files separately.", ct);
        else
            await AnswerDecisionAsync(principal, request, new DecisionAnswerBody(null, Unescape(text)), channel, slackUser, threadTs, ct);
        return true;
    }

    private async Task<string?> DecisionSenderAsync(string? slackUser, DecisionRequest request, string? channel, string? threadTs,
        CancellationToken ct)
    {
        var decision = await _senders.CheckAsync(slackUser, request.Owner, request.SessionId, ct);
        if (decision.Allowed) return decision.Principal;
        if (decision.Notice is not null || channel is null)
            await NotifyDecisionAsync(channel, slackUser, threadTs, decision.Notice ?? "This answer was not accepted.", ct);
        return null;
    }

    private async Task AnswerDecisionAsync(string principal, DecisionRequest request, DecisionAnswerBody answer, string? channel,
        string? slackUser, string? threadTs, CancellationToken ct)
    {
        try { await _decisions!.AnswerAsync(principal, request.Id, answer, SlackDecisionRelay.Platform, ct); }
        catch (DecisionRefusedException refused)
        {
            await NotifyDecisionAsync(channel, slackUser, threadTs, DecisionRelayText.Refused(refused.Code), ct);
        }
    }

    private const string RetryButton = "Could not check this button. Please try again.";

    private Task NotifyDecisionAsync(string? channel, string? slackUser, string? threadTs, string text, CancellationToken ct)
        // A modal can arrive before its prompt reference. Address the sender directly then.
        => slackUser is null ? Task.CompletedTask
            : channel is null ? _slack.PostMessageAsync(slackUser, text, null, ct)
            : _slack.PostEphemeralAsync(channel, slackUser, $":information_source: {text}", threadTs, ct);

    private static string? SlackUserId(JsonElement p) =>
        p.TryGetProperty("user", out var u) && u.ValueKind == JsonValueKind.Object && u.TryGetProperty("id", out var id) ? id.GetString() : null;

    private static (string? Channel, string? ThreadTs) Container(JsonElement p)
    {
        if (!p.TryGetProperty("container", out var c) || c.ValueKind != JsonValueKind.Object) return (null, null);
        return (c.TryGetProperty("channel_id", out var ch) ? ch.GetString() : null,
            c.TryGetProperty("thread_ts", out var t) ? t.GetString() : null);
    }

    // Refusals go to the sender alone and never repeat what they sent: the thread belongs to
    // the owner, and quoting a refused message would publish it a second time.
    private async Task<string?> AllowedPrincipalAsync(string? slackUser, string owner, string sessionId, string? channel,
        string? threadTs, CancellationToken ct)
    {
        var decision = await _senders.CheckAsync(slackUser, owner, sessionId, ct);
        if (decision.Allowed) return decision.Principal;
        _log.LogInformation("Ignoring Slack input for session {Id} from Slack user {User}: {Verdict}",
            sessionId, slackUser ?? "(none)", decision.Verdict);
        if (decision.Notice is { } notice && channel is not null && slackUser is not null)
            await _slack.PostEphemeralAsync(channel, slackUser, notice, threadTs, ct);
        return null;
    }

    private const string DeletedThreadAnswer = ":wastebasket: This session was deleted. This thread remains as its history.";

    internal static string Escape(string s) => s.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;");

    // Message text arrives with these three encoded, unlike a modal's value; the answer is kept as typed.
    private static string Unescape(string s) => s.Replace("&lt;", "<").Replace("&gt;", ">").Replace("&amp;", "&");

    private static string DecisionVerb(string? decision)
        => decision == "deny" ? "Denied" : "Allowed";

    private static async Task<(string text, bool closed)> ReceiveFullAsync(ClientWebSocket ws, byte[] buf, CancellationToken ct)
    {
        using var ms = new MemoryStream();
        WebSocketReceiveResult msg;
        do
        {
            msg = await ws.ReceiveAsync(buf, ct);
            if (msg.MessageType == WebSocketMessageType.Close) return ("", true);
            ms.Write(buf, 0, msg.Count);
        } while (!msg.EndOfMessage);
        return (Encoding.UTF8.GetString(ms.ToArray()), false);
    }

    private static Task SendAsync(ClientWebSocket ws, string json, CancellationToken ct)
        => ws.SendAsync(Encoding.UTF8.GetBytes(json), WebSocketMessageType.Text, true, ct);
}
