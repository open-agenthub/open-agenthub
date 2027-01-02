using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using AgentHub.Api.Services;

namespace AgentHub.Api.Models;

/// <summary>
/// Slim directory entry for the project agent fleet. Deliberately not a
/// <see cref="SessionInfo"/>: peers must never see each other's MCP configs,
/// repos, or runtime settings — only who exists and what they are for.
/// </summary>
public sealed record ProjectAgentInfo(
    string Id,
    string Title,
    string? Description,
    string Phase,
    SessionMode Mode,
    AgentKind Agent,
    bool QuestionPending,
    DateTime CreatedAt,
    bool Self,
    string? Owner = null,
    string? AccessRole = null,
    StartProblem? StartProblem = null);

/// <summary>
/// A delivered inbox message. <c>From</c> is null for messages sent from outside a session.
/// <c>DeliveredVia</c> says how it reached the agent (<see cref="MessageDeliveryVia"/>);
/// null while it is still waiting in the inbox.
/// </summary>
public sealed record AgentMessageInfo(
    string Id,
    string? From,
    string? FromTitle,
    string Body,
    DateTime CreatedAt,
    DateTime? DeliveredAt,
    bool Priority = false,
    bool Interrupt = false,
    string? DeliveredVia = null,
    string? FromOwner = null);

/// <summary>Body of the internal send endpoint: target session id + message text. A priority
/// message is pushed into the target's running agent instead of waiting in its inbox; interrupt
/// additionally stops the agent's current work first and implies priority.</summary>
public sealed record SendAgentMessageRequest(string? To, string? Body, bool? Priority = null, bool? Interrupt = null);

/// <summary>Body of the remote and owner send endpoints (target session id is in the path).</summary>
public sealed record RemoteAgentMessageRequest(string? Body, bool? Priority = null, bool? Interrupt = null);

/// <summary>Body of the owner's "Send now" for a message still waiting in the session's inbox.</summary>
public sealed record PushAgentMessageRequest(bool? Interrupt = null);

/// <summary>What the sender is told about where the message went, and in <c>Note</c> whether secret values were
/// replaced in it or the running agent could not take it.</summary>
public sealed record AgentMessageSendResult(string Id, string To, string DeliveredVia, string? Reason = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Note = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DeliveryNote = null);

/// <summary>The ways a message reaches its agent, as reported back to the sender and stored in
/// <c>session_messages.delivered_via</c>.</summary>
public static class MessageDeliveryVia
{
    /// <summary>Waiting in, or taken from, the pull inbox (<c>agent_inbox</c>).</summary>
    public const string Inbox = "inbox";
    /// <summary>Written into the agent's terminal or chat pipe by the session agent.</summary>
    public const string Injected = "injected";
    /// <summary>Handed to the Claude Code mod running inside the agent process.</summary>
    public const string Mod = "mod";
    /// <summary>Handed to the agent as its next turn: by the runtime's end-of-turn hook, or typed
    /// in by the session agent while the agent is idle (docs/priority-messages.md). As the answer
    /// to a send it means "waiting for the running turn to end" — the row stays undelivered until
    /// one of the two takes it, so <c>agent_inbox</c> can still get it first.</summary>
    public const string NextTurn = "next_turn";
}

public sealed class ChatInboxUnsupportedException() : InvalidOperationException(Detail)
{
    public const string Code = "chat_inbox_unsupported";
    public const string Detail = "This session runs in chat mode and cannot receive inbox messages. "
        + "Type into its conversation as the owner or a Collaborator instead.";
}

/// <summary>Shared limits and normalization for agent-to-agent messages.</summary>
public static class AgentMessaging
{
    // Legacy chat has no next-turn inbox drain. Owned priority sends use the live chat pipe.
    public static bool RequiresChatInbox(string uiMode, bool priority)
        => uiMode == SessionUiMode.Chat && !priority;

    public static void EnsureInboxSupported(string uiMode)
    {
        if (RequiresChatInbox(uiMode, priority: false))
            throw new ChatInboxUnsupportedException();
    }

    public const int MaxBodyChars = 4000;

    /// <summary>What a sending agent waits for its session's secrets at most.</summary>
    public static readonly TimeSpan SecretsLimit = TimeSpan.FromSeconds(10);

    public const string MessageLacks = "The receiver did not get the value.";
    public const string ChildLacks = "The new session did not get the value this way; secretIds gives it a secret of this session.";

    /// <summary>Tells an agent which secret values its text no longer has, or null. Otherwise it believes that the
    /// other agent got them.</summary>
    public static string? ReplacedNote(string written, string sent, string lacks = MessageLacks)
    {
        if (written == sent) return null;
        // The sender can have written such a name itself.
        static Dictionary<string, int> Names(string text) => SecretName.Matches(text).GroupBy(m => m.Groups[1].Value).ToDictionary(g => g.Key, g => g.Count());
        var before = Names(written);
        var names = Names(sent).Where(n => n.Value > before.GetValueOrDefault(n.Key)).Select(n => n.Key).ToList();
        // No kind of secret leaves a text without its name today; the agent must learn of it all the same.
        if (names.Count == 0) return "A secret value was replaced. " + lacks;
        return (names.Count == 1 ? "1 secret value was replaced by its name: " : $"{names.Count} secret values were replaced by their names: ")
            + string.Join(", ", names) + ". " + lacks;
    }

    private static readonly Regex SecretName = new(@"\[secret:([^\[\]]+)\]", RegexOptions.Compiled);

    /// <summary>Messages per inbox poll — keep delivery batches small even when the
    /// in-pod MCP client allows larger collection responses.</summary>
    public const int InboxBatchLimit = 4;

    public const int MaxWaitSeconds = 60;

    /// <summary>Trimmed body, or null when empty or over <see cref="MaxBodyChars"/>.</summary>
    public static string? NormalizeBody(string? body)
    {
        var trimmed = body is null ? null : TypedText.Clean(body).Trim();
        return string.IsNullOrEmpty(trimmed) || trimmed.Length > MaxBodyChars ? null : trimmed;
    }

    /// <summary>Resolves the two flags: interrupt implies priority, so a sender cannot ask for an
    /// interruption that then sits in the inbox.</summary>
    public static (bool Priority, bool Interrupt) ResolveFlags(bool? priority, bool? interrupt)
    {
        var stop = interrupt == true;
        return (stop || priority == true, stop);
    }
}
