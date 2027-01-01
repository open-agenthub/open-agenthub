using System.Globalization;
using AgentHub.Api.Models;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>
/// One message before a setup token ends, through a session that runs on it: messages to a person always belong to a
/// session here, and an account nobody uses has nothing that would stop. It is looked at on the pass that renews
/// sign-ins and not at a session's start, because a session can run longer than the warning time without a new start.
/// </summary>
public sealed class ClaudeSetupTokenExpiry(IProviderLoginRepository logins, ISessionStore sessions, IEnumerable<INotifier> notifiers)
{
    public const int WarnDays = 7;
    private const int MaxWriteAttempts = 5;

    public static bool IsDue(ProviderAccount account, byte[] file, DateTimeOffset now) =>
        account.LoginRejectedAt is null && ClaudeSetupToken.Read(file)?.ExpiresAt is { } end
        && account.ExpiryToldFor != end && DateOnly.FromDateTime(now.UtcDateTime).AddDays(WarnDays) >= end;

    public async Task TellAsync(ProviderLoginSnapshot seen, DateTimeOffset now, CancellationToken ct)
    {
        foreach (var id in seen.Accounts.Accounts.Where(a => seen.Accounts.Files.TryGetValue(a.Id, out var file) && IsDue(a, file, now)).Select(a => a.Id).ToList())
        {
            SessionRecord? session = null;
            foreach (var running in await logins.ListRunningSessionsAsync(seen.SecretName, AgentKind.Claude, id, ct))
                if ((session = await sessions.GetByIdAsync(running.SessionId, ct)) is not null) break;
            if (session is null || await MarkAsync(seen.SecretName, id, now, ct) is not var (label, end)) continue;
            var ended = end < DateOnly.FromDateTime(now.UtcDateTime);
            var message = $"The Claude setup token \"{label}\" {(ended ? "ended" : "ends")} on {end.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)}. Replace it in the settings so that its sessions can go on.";
            await Task.WhenAll(notifiers.Select(n => n.NotifyAsync(session, "account-expiring", message, ct)));
        }
    }

    /// <summary>Marked before it is sent, with the secret's conditional write: of two replicas one sends it.</summary>
    private async Task<(string Label, DateOnly End)?> MarkAsync(string secret, string id, DateTimeOffset now, CancellationToken ct)
    {
        for (var attempt = 0; attempt < MaxWriteAttempts; attempt++)
        {
            if (await logins.ReadAsync(secret, AgentKind.Claude, ct) is not { } snapshot || snapshot.Accounts.Find(id) is not { } account
                || !snapshot.Accounts.Files.TryGetValue(id, out var file) || !IsDue(account, file, now)) return null;
            var end = ClaudeSetupToken.Read(file)!.ExpiresAt!.Value;
            account.ExpiryToldFor = end;
            snapshot.Accounts.Dirty = true;
            if (await logins.TryWriteAsync(snapshot, AgentKind.Claude, ct)) return (account.Label, end);
        }
        return null;
    }
}
