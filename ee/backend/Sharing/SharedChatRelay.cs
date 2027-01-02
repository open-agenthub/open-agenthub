// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using System.Globalization;
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Licensing;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Ee.Sharing;

/// <summary>What one chat does for the copies. Who gets one, what it says and who may answer is the same for all of
/// them and stays in <see cref="SharedChatRelay"/>.</summary>
public interface ISharedChat
{
    /// <summary>Stored with every copy, and shown as the place where an answer came from.</summary>
    string Name { get; }
    bool Enabled { get; }
    int MaxLength { get; }
    /// <summary>The parts of a long message follow in the thread of the first one. Only that one is a copy then: it has
    /// the buttons, and a reply in its thread refers to it.</summary>
    bool OneThread { get; }
    /// <summary>Without buttons an option is chosen by its number.</summary>
    bool Buttons => true;
    /// <summary>Without edits, what became of a question follows as one line of its own.</summary>
    bool Edits => true;
    string ReplyHint { get; }
    /// <summary>How to answer a question of the terminal.</summary>
    string AnswerHint => "Reply to this message to answer.";
    string TurnOffHint => "Turn off messages below or in Shared with you.";
    /// <summary>The text as this chat wants it, after masking and before it is split.</summary>
    string Encode(string text);
    /// <summary>The person's own conversation, or null when they cannot be reached there.</summary>
    Task<string?> OpenAsync(SharedTarget target, CancellationToken ct);
    /// <summary>Whether the conversation is still this person's and, for an answer, whether the sender is them.</summary>
    Task<bool> ReachesAsync(SharedTarget target, string? sender, CancellationToken ct);
    Task<string?> SendAsync(SharedTarget target, string text, int? options, string? first, Func<Task<bool>> current, CancellationToken ct);
    /// <summary>Called only when <see cref="Edits"/>.</summary>
    Task EditAsync(SharedTarget target, string message, string text, Func<Task<bool>> current, CancellationToken ct) => throw new NotSupportedException();
    /// <summary>Why this person gets nothing here, as a code for the page. Null when they do.</summary>
    Task<string?> ProblemAsync(string person, CancellationToken ct);
}

/// <summary>A press or a reply that names one delivered message. Sender is null where the chat itself proves who it is.</summary>
public sealed record SharedReply(string Chat, string Message, string? Sender, string? Button, string? Text, bool File = false);

/// <summary>Copies have their own route. They never pin a chat or change the owner's binding.</summary>
public sealed partial class SharedChatRelay(SharedChatStore store, IEnumerable<ISharedChat> chats,
    ISessionService sessions, IDecisionRequestStore requests, IEnterpriseLicense license,
    ILogger<SharedChatRelay> log, Func<DecisionRequestService> getDecisions, ChatTitles titles,
    [FromKeyedServices(SharedChatRelay.Deliveries)] ChatDeliveries deliveries, IAgentPodRequests? pods = null,
    IConfiguration? configuration = null) : ICompletionObserver, IDecisionObserver
{
    /// <summary>The copies have a queue of their own: a session with many people must not use up the room that the
    /// owner's messages need.</summary>
    public const string Deliveries = "shared-copies";
    public const string Prefix = "📨 Shared by ";
    public const string Action = "shared:";
    public const string Off = "off";
    private readonly ISharedChat[] _chats = chats.ToArray();

    // Stored with a waiting completion (chat_completions). A hub of the version before delivers it under this name.
    public string Platform => "shared-telegram";
    public bool Enabled => license.Enabled && _chats.Any(c => c.Enabled);

    public T? Chat<T>() where T : class, ISharedChat => _chats.OfType<T>().FirstOrDefault();

    private ISharedChat? ChatOf(SharedTarget target) =>
        license.Enabled ? _chats.FirstOrDefault(c => c.Enabled && c.Name == target.Platform) : null;

    // First one queue for the session, which keeps the order of its events, then one for each person and chat, so that
    // nobody waits for somebody else's slow chat. The agent's hook waits for none of it.
    private Task Queue(string session, Func<CancellationToken, Task> work)
    {
        if (Enabled && !deliveries.Enqueue(session, "copies", work)) log.LogWarning("The copies of session {Id} were not sent: the hub shuts down", session);
        return Task.CompletedTask;
    }

    // One queue for the person in this chat, not one for each session: somebody with many sessions switched on would get
    // the copies of all of them at once. The chats take about one message a second from us there, and the person's own
    // sessions write to the same place.
    private void ForRecipient(SharedTarget target, Func<CancellationToken, Task> work)
    {
        if (!deliveries.Enqueue(target.Session, $"copies to {target.Platform}, {target.Recipient}", work, shared: true))
            log.LogWarning("A copy of session {Id} was not sent: the hub shuts down", target.Session);
    }

    /// <summary>Asked before every part, retry, edit and answer: access, share, switch, and the person's own chat.</summary>
    private async Task<bool> CurrentAsync(SharedTarget target, CancellationToken ct, string? sender = null)
    {
        if (ChatOf(target) is not { } chat || await store.FindAsync(target, ct) is not { } now) return false;
        var reaches = chat.ReachesAsync(now with { Chat = target.Chat }, sender, ct);
        var atOnce = reaches.IsCompleted;
        // The chat may have been asked, and that can take long. The share may have ended meanwhile.
        return await reaches && (atOnce || await store.FindAsync(target, ct) is not null);
    }

    public Task CompleteAsync(SessionRecord session, string message, CancellationToken ct) => CompleteAsync(session, message, false, ct);

    public Task CompleteAsync(SessionRecord session, string message, bool failed, CancellationToken ct) =>
        Queue(session.Id, token => DeliverAsync(session, _ => message, null, token, everything: !failed));

    public Task NotifyAsync(SessionRecord session, string eventType, string message, CancellationToken ct = default) =>
        eventType is "finished" or "failed" ? CompleteAsync(session, message, eventType == "failed", ct) : Task.CompletedTask;

    // Not for a project: only the owner can answer it, and an agent can ask for many.
    public Task ApprovalAsync(SessionRecord session, CancellationToken ct) =>
        CompleteAsync(session, $"An approval is waiting for {session.Owner}.", ct);

    public Task OpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct = default) =>
        request.ResumeBinding is not null ? Task.CompletedTask
            : Queue(session.Id, token => DeliverAsync(session, chat => Body(chat, request), request, token));

    private static string Body(ISharedChat chat, DecisionRequest request) => TelegramDecisionRelay.Body(request, chat.ReplyHint) +
        (chat.Buttons || request.Options.Count == 0 ? "" : "\n🔢 Quote this message with the number of an option to choose it.");

    /// <summary>For each chat of this hub: null when the person gets copies there, otherwise why not.</summary>
    public async Task<IReadOnlyList<SharedChatState>> StatesAsync(string person, CancellationToken ct)
    {
        var states = new List<SharedChatState>();
        if (license.Enabled)
            foreach (var chat in _chats.Where(c => c.Enabled)) states.Add(new(chat.Name, await chat.ProblemAsync(person, ct)));
        return states;
    }

    private async Task DeliverAsync(SessionRecord session, Func<ISharedChat, string> message, DecisionRequest? question, CancellationToken ct, Guid? ordinary = null, bool everything = false)
    {
        var targets = (await store.CandidatesAsync(session.Id, session.Owner, ct, everything)).Where(t => ChatOf(t) is not null).ToList();
        if (targets.Count == 0) return;
        // As the owner's own messages name it: the title is the owner's, and so is the store it is prepared with.
        var title = await titles.ForChatAsync(session.Owner, session.Title, ct);
        // Mask before splitting. Button labels use numbers so an option cannot bypass masking.
        Task<string> MaskAsync(string text) => sessions.MaskSessionSecretsAsync(session.Id, text, ct);
        var header = Prefix + await MaskAsync(session.Owner + "\n" + ChatFormatting.Header(session.Id, title) + "\n");
        foreach (var group in targets.GroupBy(t => t.Platform))
        {
            var chat = ChatOf(group.First())!;
            var body = await MaskAsync(message(chat));
            foreach (var reason in group.GroupBy(t => (t.Introduced, t.Source, t.Project)))
            {
                var intro = reason.Key.Introduced ? "" : await MaskAsync(Why(session, reason.First(), chat) + "\n");
                foreach (var target in reason)
                    ForRecipient(target, token => SendAsync(chat, target, header, intro, body, question, ordinary, token));
            }
        }
    }

    // Why the message comes, and where it is switched off.
    private string Why(SessionRecord session, SharedTarget target, ISharedChat chat) => target.Source switch
    {
        SharedChatStore.FromSession => $"You switched on messages for this session of {session.Owner}. {chat.TurnOffHint}",
        SharedChatStore.FromProject => $"You switched on questions and failures from all sessions in {target.Project}. {chat.TurnOffHint} "
            + $"That is for this session only. The project is switched in Shared with you{(configuration?["FrontendOrigin"]?.TrimEnd('/') is { Length: > 0 } page ? $": {page}" : ".")}",
        _ => $"{session.Owner} shared this session with you. {chat.TurnOffHint}"
    };

    private async Task SendAsync(ISharedChat chat, SharedTarget candidate, string header, string intro, string body,
        DecisionRequest? question, Guid? ordinary, CancellationToken ct)
    {
        if (await chat.OpenAsync(candidate, ct) is not { } conversation) return;
        var target = candidate with { Chat = conversation };
        string? first = null;
        var closed = false;
        async Task<bool> AllowedAsync(CancellationToken token) => !closed && await CurrentAsync(target, token) &&
            (ordinary is null || await store.OpenAsync(ordinary.Value, token, includeNotice: true));
        var room = chat.MaxLength - chat.Encode(header + intro).Length;
        await ChatFormatting.SendPartsAsync(Encoded(chat, body, room), AllowedAsync, async (i, part, fallback, token) =>
        {
            var copy = i == 0 || !chat.OneThread;
            var mid = await chat.SendAsync(target with { QuestionId = ordinary, DecisionId = question?.Id, Fallback = fallback },
                chat.Encode(header + (i == 0 ? intro : "")) + part,
                copy ? question?.Options.Count ?? 0 : null, first, () => AllowedAsync(token), token);
            if (mid is null) return false;
            first ??= mid;
            if (!copy) return true;
            await store.RecordAsync(target, mid, question?.Id, token, ordinary);
            if (ordinary is { } key && !await store.OpenAsync(key, token, includeNotice: true))
            {
                closed = true;
                await UpdateCopyAsync(new(target, mid, null, key), token);
            }
            // The closing observer on a different replica may already have read the receipts.
            else if (question is not null && await requests.GetAsync(question.Id, token) is { } latest &&
                latest.Status != DecisionRequest.Pending)
            {
                closed = true;
                await CloseAsync(new(target, mid, question.Id), await getDecisions().ShownAsync(latest, token), token);
            }
            return true;
        }, ct);
    }

    // Encoding makes some characters longer, and a cut through an encoded one would show its rest.
    private static IReadOnlyList<string> Encoded(ISharedChat chat, string text, int room) =>
        ChatFormatting.Split(text, room).SelectMany(part => chat.Encode(part) is { } encoded && encoded.Length <= room
            ? [encoded] : ChatFormatting.Split(part, room / 5).Select(chat.Encode)).ToList();

    public Task ResolvedAsync(DecisionRequest request, CancellationToken ct = default) => Queue(request.SessionId, async token =>
    {
        foreach (var copy in await store.ReceiptsAsync(request.Id, null, null, token))
            ForRecipient(copy.Target, t => CloseAsync(copy, request, t));
    });

    private async Task CloseAsync(SharedReceipt receipt, DecisionRequest request, CancellationToken ct)
    {
        var target = receipt.Target;
        if (request.SessionId != target.Session || request.Owner != target.Owner) return;
        // A line of its own only has to say which question it was. Mask before shortening: half a secret is not found.
        var question = ChatOf(target) is { Edits: false }
            ? ChatFormatting.ShortenAnswer(await sessions.MaskSessionSecretsAsync(target.Session, request.Question, ct), 200) : request.Question;
        // Whoever answered here was told so already.
        await EditAsync(receipt, $"{target.Owner}\n{question}\n{DecisionRelayText.Closed(request)}", ct,
            request.AnsweredBy == target.Recipient && request.AnsweredVia == target.Platform);
    }

    private async Task EditAsync(SharedReceipt receipt, string text, CancellationToken ct, bool known)
    {
        if (ChatOf(receipt.Target) is not { } chat) return;
        // A line that repeats is noise where an edit would have changed nothing: once for all parts and hubs.
        if (!chat.Edits && (known || !await CurrentAsync(receipt.Target, ct) || !await store.TellAsync(receipt, ct))) return;
        var shown = Prefix + await sessions.MaskSessionSecretsAsync(receipt.Target.Session, text, ct);
        if (chat.Edits) await chat.EditAsync(receipt.Target, receipt.Message, chat.Encode(shown), () => CurrentAsync(receipt.Target, ct), ct);
        // Recorded without its question: it can be quoted to turn messages off, but not to answer, and is never closed itself.
        else if (await chat.SendAsync(receipt.Target, chat.Encode(shown), null, null, () => CurrentAsync(receipt.Target, ct), ct) is { } line)
            await store.RecordAsync(receipt.Target, line, null, ct);
    }

    public const string Invalid = "This message is no longer valid.";
    private const string Retry = "Could not check this reply. Please try again.";

    /// <summary>What to tell the sender, or null when the message is not a copy.</summary>
    public async Task<string?> HandleAsync(ISharedChat chat, SharedReply reply, DecisionRequestService decisions, CancellationToken ct)
    {
        try { return await AnswerAsync(chat, reply, decisions, ct); }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            log.LogWarning(ex, "The check of a reply to a shared {Chat} copy failed", chat.Name);
            return Retry;
        }
    }

    private async Task<string?> AnswerAsync(ISharedChat chat, SharedReply reply, DecisionRequestService decisions, CancellationToken ct)
    {
        var delivery = (await store.ReceiptsAsync(null, reply.Chat, reply.Message, ct)).SingleOrDefault(r => r.Target.Platform == chat.Name);
        if (delivery is null) return null;
        var target = delivery.Target;
        if (!await CurrentAsync(target, ct, reply.Sender)) return Invalid;
        if (reply.File) return "Please answer with text. Files are not accepted here.";
        if (reply.Button == Off)
            return await store.SetAsync(target.Recipient, target.Session, false, ct, target)
                ? "Messages turned off." : Invalid;
        if (delivery.Question is { } question && reply.Button is null && !string.IsNullOrWhiteSpace(reply.Text))
            return await AnswerCopyAsync(delivery, question, reply.Text, ct);
        if (delivery.Decision is not { } id) return "This message does not accept replies.";
        DecisionAnswerBody answer;
        if (reply.Button is { } button)
        {
            if (!int.TryParse(button, out var index)) return Invalid;
            answer = new(index, null);
        }
        else if (!chat.Buttons && int.TryParse(reply.Text?.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var number) &&
            await requests.GetAsync(id, ct) is { } asked && number >= 1 && number <= asked.Options.Count) answer = new(number - 1, null);
        else answer = new(null, reply.Text);

        if (await sessions.GetSessionAsync(target.Owner, target.Session, ct) is null ||
            !await CurrentAsync(target, ct)) return Invalid;
        try
        {
            await decisions.AnswerAsync(target.Recipient, id, answer, chat.Name, ct, delivery);
            return "Answer accepted.";
        }
        catch (DecisionRefusedException e)
        {
            if (!await CurrentAsync(target, ct)) return Invalid;
            if (e.Code == "decision_closed" && await requests.GetAsync(id, ct) is { AnsweredBy: { } actor })
            {
                var name = await sessions.MaskSessionSecretsAsync(target.Session, actor, ct);
                return await CurrentAsync(target, ct) ? $"Already answered by {name}." : Invalid;
            }
            return e.Code == "option_required" && !chat.Buttons
                ? "The agent accepts only the listed options here. Please quote the message with the number of one." : DecisionRelayText.Refused(e.Code);
        }
    }
}

public sealed record SharedChatState(string Chat, string? Problem);
