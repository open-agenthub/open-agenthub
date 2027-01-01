using AgentHub.Api.Models;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Notifications;

/// <summary>A chat that keeps one conversation per session.</summary>
public interface IAccountChat : INotifier
{
    /// <summary>True when the session has a conversation that its owner can still be reached in.</summary>
    Task<bool> HasConversationAsync(SessionRecord session, CancellationToken ct);
}

/// <summary>What happens to a provider account and needs a person. A switch that worked needs nobody and is not here.</summary>
public static class AccountEvents
{
    public const string Exhausted = "account-exhausted";
    public const string Refused = "account-refused";
    public const string Expiring = "account-expiring";

    public static bool NeedPerson(string eventType) => eventType is Exhausted or Refused or Expiring;

    /// <summary>
    /// Sends the event once to the webhook, as an event of the first session, and once to each chat, in the first
    /// conversation there is. The sessions are all on the account: without looking at each, the message would be lost
    /// whenever the first one never had a conversation. No chat opens one for this.
    /// </summary>
    public static async Task SendAccountEventAsync(this IEnumerable<INotifier> notifiers, IReadOnlyList<SessionRecord> sessions,
        string eventType, string message, CancellationToken ct, bool chats = true)
    {
        if (sessions.Count == 0) return;
        await Task.WhenAll(notifiers.Select(async notifier =>
        {
            if (notifier is not IAccountChat chat) { await notifier.NotifyAsync(sessions[0], eventType, message, ct); return; }
            if (!chats) return;
            foreach (var session in sessions)
            {
                if (!await chat.HasConversationAsync(session, ct)) continue;
                await chat.NotifyAsync(session, eventType, message, ct);
                return;
            }
        }));
    }
}
