// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Slack integration.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Licensing;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Ee.Slack;

/// <summary>
/// Posts a decision request (docs/decision-requests.md) into the session's Slack thread, or the
/// owner's DM, with one button per option and, when typed answers are allowed, a button that
/// opens a modal for one. A prompt outside a session thread has a thread of its own, where a reply is
/// a typed answer too.
/// <see cref="SlackSocketModeService"/> takes clicks, the modal and replies to
/// <see cref="DecisionRequestService"/>, the same path as the web app. Once the request is closed
/// anywhere, the message says how and its buttons go.
/// </summary>
public sealed class SlackDecisionRelay(SlackOptions opts, IEnterpriseLicense license, SlackClient slack,
    ISlackTargetResolver resolver, SlackThreadStore threads, IDecisionRequestStore requests,
    ILogger<SlackDecisionRelay> log) : IDecisionObserver
{
    public const string Platform = "slack";
    public const string TextModalCallback = "decision_text";
    public const string TextButton = "Answer in your own words…";
    /// <summary>For a prompt with a thread of its own.</summary>
    public const string ReplyHint = "_Reply to this message in its thread to answer in your own words._";
    /// <summary>For a prompt in the session's thread, where Slack cannot tell what a reply refers to.</summary>
    public const string ButtonHint = "_To answer in your own words, use the button. Replies in this thread go to the agent._";

    public async Task OpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct = default)
    {
        if (!opts.CanPost || !license.Enabled) return;
        try
        {
            // The same target as a tool approval: the session's thread, else the owner's DM.
            var thread = await threads.GetBySessionAsync(session.Id, ct);
            var channel = await resolver.ForThreadAsync(session.Owner, thread, ct);
            if (thread is null || thread.Owner != session.Owner || thread.Channel != channel) thread = null;
            if (channel is null) return;
            var ts = await slack.PostBlocksAsync(channel, $"Decision needed: {request.Question}", Blocks(AgentHub.Api.Chat.ChatTitle.Prepared(request.SessionTitle).Or(request.SessionId), request, thread is not null),
                thread?.ThreadTs, ct);
            if (ts is not null) await requests.AddPromptAsync(request.Id, new DecisionPrompt(Platform, channel, ts), ct);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        { log.LogWarning(e, "Slack decision prompt failed for session {Id}", session.Id); }
    }

    public async Task ResolvedAsync(DecisionRequest request, CancellationToken ct = default)
    {
        if (!opts.CanPost) return;
        foreach (var prompt in request.Prompts.Where(p => p.Platform == Platform))
        {
            if (await resolver.ForThreadAsync(request.Owner, await threads.GetBySessionAsync(request.SessionId, ct), ct) != prompt.Channel) continue;
            try { await slack.UpdateMessageAsync(prompt.Channel, prompt.MessageRef, ClosedText(request), null, ct); }
            catch (Exception e) when (e is not OperationCanceledException)
            { log.LogWarning(e, "Could not close the Slack decision prompt of {Id}", request.Id); }
        }
    }

    public static string ClosedText(DecisionRequest r) =>
        $":grey_question: {Escape(r.Question)}\n{Escape(DecisionRelayText.Closed(r))}";

    public static object[] Blocks(string? title, DecisionRequest r, bool inSessionThread)
    {
        var text = $":grey_question: *{(DecisionRelayText.Urgency(r) == "" ? "" : "Urgent — ")}Decision needed* "
            + $"{(string.IsNullOrWhiteSpace(title) ? "" : $"· _{Escape(title)}_")}\n*{Escape(r.Question)}*";
        if (DecisionRelayText.Context(r) is { } context) text += "\n" + Escape(context);
        if (DecisionRelayText.Hint(r, inSessionThread ? ButtonHint : ReplyHint) is { } hint) text += "\n" + hint;
        var buttons = r.Options.Select((option, i) => (object)new
        {
            type = "button", text = new { type = "plain_text", text = Label(option) },
            action_id = DecisionAction.Option(i, r.Id), value = r.Id
        }).ToList();
        if (r.AllowText)
            buttons.Add(new
            {
                type = "button", text = new { type = "plain_text", text = TextButton },
                action_id = DecisionAction.Text(r.Id), value = r.Id
            });
        return
        [
            new { type = "section", text = new { type = "mrkdwn", text } },
            new { type = "actions", block_id = $"dec:{r.Id}", elements = buttons }
        ];
    }

    /// <summary>The modal the "own words" button opens; the request id travels as private_metadata.</summary>
    public static object TextModal(DecisionRequest r) => new
    {
        type = "modal",
        callback_id = TextModalCallback,
        private_metadata = r.Id,
        title = new { type = "plain_text", text = "Answer the agent" },
        submit = new { type = "plain_text", text = "Send" },
        close = new { type = "plain_text", text = "Cancel" },
        blocks = new object[]
        {
            new { type = "section", text = new { type = "mrkdwn", text = $"*{Escape(r.Question)}*" } },
            new
            {
                type = "input", block_id = "answer",
                label = new { type = "plain_text", text = "Your answer" },
                element = new { type = "plain_text_input", action_id = "text", multiline = true, max_length = DecisionRequestService.MaxText }
            }
        }
    };

    // Slack refuses a button label over 75 characters; the full option is in the request.
    private static string Label(string option) => option.Length <= 75 ? option : option[..74] + "…";

    private static string Escape(string s) => s.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;");
}
