// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Chat;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Ee.Sharing;

public sealed partial class SharedChatRelay
{
    private const string Failed = "Your answer did not reach the session.";
    private const string Uncertain = "It is not certain that the answer arrived. Please look in AgentHub. The question is closed to avoid sending twice.";
    private const string Closed = "This question is closed.";
    private sealed class ClaimLost : Exception;

    // Collect owner message references in memory. Do not put database work or a
    // Collaborator's message in front of the owner's notification.
    public sealed class Prompt(Guid id, AgentDialog.Identity? dialog = null)
    {
        public Guid Id => id;
        public AgentDialog.Identity? Dialog => dialog;
        public List<(string Chat, string Message)> Messages { get; } = [];
        public Task RecordAsync(string chat, string message)
        {
            Messages.Add((chat, message));
            return Task.CompletedTask;
        }
    }

    public Task AskAsync(SessionRecord session, string message, Prompt prompt) => Queue(session.Id, async ct =>
    {
        var (previous, next) = await store.ReplaceAsync(session, prompt.Id, ct, prompt.Dialog);
        if (previous is { } old) await UpdateCopiesAsync(session.Id, old, ct);
        if (next is not { } id) return;
        if (prompt.Dialog is null)
        {
            var link = SessionUrl.For(configuration?["FrontendOrigin"], session.Id);
            await DeliverAsync(session, _ => $"{message}\nPlease answer this one in AgentHub. {link}", null, ct, id);
            return;
        }
        foreach (var (chat, mid) in prompt.Messages) await store.RecordOwnerAsync(id, chat, mid, ct);
        await DeliverAsync(session, chat => $"{message}\n{chat.AnswerHint}", null, ct, id);
    });

    public async Task RetireAsync(SessionRecord session, CancellationToken ct)
    {
        if (!Enabled) return;
        var (previous, _) = await store.ReplaceAsync(session, null, ct);
        if (previous is { } id) await Queue(session.Id, token => UpdateCopiesAsync(session.Id, id, token));
    }

    private static string Name(string account) => new(account.Where(c =>
        !char.IsControl(c) && !char.IsSurrogate(c) && c is not ('[' or ']' or '\u2028' or '\u2029')).Take(64).ToArray());

    private static string Status(SharedQuestion? question) => question?.State switch
    {
        "sent" => $"Answered by {Name(question.Actor!)}.",
        "uncertain" => Uncertain,
        "notice" => "Please answer this one in AgentHub.",
        "reserved" or "sending" => $"An answer from {Name(question.Actor!)} is being sent.",
        _ => Closed
    };

    private async Task UpdateCopiesAsync(string session, Guid id, CancellationToken ct)
    {
        foreach (var copy in (await store.ReceiptsAsync(null, null, null, ct, id)).Where(c => c.Target.Session == session))
            ForRecipient(copy.Target, token => UpdateCopyAsync(copy, token));
    }

    private async Task UpdateCopyAsync(SharedReceipt copy, CancellationToken ct)
    {
        var question = await store.QuestionAsync(copy.Question!.Value, ct);
        // A fast turn-start can arrive between Enter and the end of SendInputAsync.
        if (question?.State is "reserved" or "sending") return;
        // Whoever answered from a copy was told so. A copy that only pointed to AgentHub asked for nothing in the chat.
        await EditAsync(copy, $"{copy.Target.Owner}\n{Status(question)}", ct,
            question is null or { Dialog: null } || question.State == "sent" && question.Actor == copy.Target.Recipient);
    }

    private async Task<string> AnswerCopyAsync(SharedReceipt copy, Guid id, string text, CancellationToken ct)
    {
        var t = copy.Target;
        var info = await sessions.GetSessionAsync(t.Owner, t.Session, ct);
        if (info is not { Phase: "Running", PodIp.Length: > 0 }) return Failed;
        var input = $"[Reply from {Name(t.Recipient)}] {text}";
        string result = "Answer accepted.";
        Task Report(string message) { result = message; return Task.CompletedTask; }
        if (await SendAsync(info.Agent, id, t.Session, t.Recipient, info.PodIp, input, copy, null, Report, ct))
            await sessions.TouchActivityAsync(t.Owner, t.Session, ct);
        if (!await CurrentAsync(t, ct)) return Invalid;
        return await sessions.MaskSessionSecretsAsync(t.Session, result, ct);
    }

    // Null leaves ordinary chat input, including a session with no copies, on its existing path.
    public async Task<bool?> OwnerAnswerAsync(AgentKind? agent, string session, string owner, string actor, string ip, string text,
        string? reference, Func<Task>? beforeSubmit, Func<string, Task> report, CancellationToken ct, Func<Task<bool>>? current = null)
    {
        if (await store.ForOwnerAsync(session, owner, reference, ct) is not { } id) return null;
        // A reply to another message is not an answer to this question. Treated as one, it was refused
        // at an idle prompt whenever the reports that close the question were lost (#1037).
        var ordinary = reference is null || !await store.IsReplyToAsync(id, reference, ct);
        return await SendAsync(agent, id, session, actor, ip, text, null, beforeSubmit, report, ct, current, ordinary);
    }

    private async Task<bool> SendAsync(AgentKind? agent, Guid id, string session, string actor, string ip, string input,
        SharedReceipt? copy, Func<Task>? beforeSubmit, Func<string, Task> report, CancellationToken ct, Func<Task<bool>>? current = null,
        bool ordinary = false)
    {
        var claim = Guid.NewGuid();
        var claimed = false;
        async Task Claim()
        {
            if (current is not null && !await current()) throw new ClaimLost();
            if (!await store.ClaimAsync(id, actor, copy, claim, ct)) throw new ClaimLost();
            claimed = await store.BeginWriteAsync(id, claim, ct);
            if (!claimed) throw new ClaimLost();
        }
        async Task Idle()
        {
            if (current is not null && !await current()) throw new ClaimLost();
            if (await store.RetireIdleAsync(id, ct)) await Queue(session, token => UpdateCopiesAsync(session, id, token));
        }
        try
        {
            if (!await store.OpenAsync(id, ct) || (await store.QuestionAsync(id, ct))?.Dialog is not { } expected)
                throw new ClaimLost();
            await AgentTerminal.SendInputAsync(pods!, session, ip, configuration?.GetValue("AgentHub:AgentPort", 7681) ?? 7681,
                agent, input, ct, beforeSubmit, Claim, expected, ordinary ? Idle : null);
        }
        catch (AgentDialogOpenException e) when (!claimed || e.FirstWriteRefused)
        {
            if (claimed) await store.ReopenAsync(id, claim, CancellationToken.None);
            await report(ChatFormatting.DialogAnswer(e.Takes, SessionUrl.For(configuration?["FrontendOrigin"], session)));
            return false;
        }
        catch (ClaimLost)
        {
            var question = await store.QuestionAsync(id, ct);
            if (current is null || await current())
                await report(await sessions.MaskSessionSecretsAsync(session,
                    question?.State is "closed" or "open" ? Failed + " " + Closed : Status(question), ct));
            return false;
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Question delivery did not complete for {Session}", session);
            if (claimed)
            {
                await store.FinishAsync(id, claim, false, CancellationToken.None);
                await Queue(session, token => UpdateCopiesAsync(session, id, token));
            }
            await report(claimed ? Uncertain : Failed);
            return false;
        }

        if (!claimed) return true;
        await store.FinishAsync(id, claim, true, CancellationToken.None);
        await Queue(session, token => UpdateCopiesAsync(session, id, token));
        return true;
    }
}
