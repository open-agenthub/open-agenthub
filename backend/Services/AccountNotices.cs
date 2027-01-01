using System.Globalization;
using AgentHub.Api.Chat;
using AgentHub.Api.Models;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>
/// Tells a person about one of their provider accounts through the sessions that run on it: messages to a person always
/// belong to a session here, and an account nobody uses has nothing that would stop. One message per event, however many
/// sessions are on the account.
/// </summary>
public sealed class AccountNotices(IProviderLoginRepository logins, ISessionStore sessions, IEnumerable<INotifier> notifiers,
    ChatDeliveries? deliveries = null)
{
    public const int WarnDays = 7;
    private const int MaxWriteAttempts = 5;

    public static bool IsDue(ProviderAccount account, byte[] file, DateTimeOffset now) =>
        account.LoginRejectedAt is null && ClaudeSetupToken.Read(file)?.ExpiresAt is { } end
        && account.ExpiryToldFor != end && DateOnly.FromDateTime(now.UtcDateTime).AddDays(WarnDays) >= end;

    /// <summary>One message before a setup token ends. It is looked at on the pass that renews sign-ins and not at a
    /// session's start, because a session can run longer than the warning time without a new start.</summary>
    public async Task TellExpiringAsync(ProviderLoginSnapshot seen, DateTimeOffset now, CancellationToken ct)
    {
        foreach (var id in seen.Accounts.Accounts.Where(a => seen.Accounts.Files.TryGetValue(a.Id, out var file) && IsDue(a, file, now)).Select(a => a.Id).ToList())
        {
            var running = await RunningAsync(seen.SecretName, AgentKind.Claude, id, ct);
            if (running.Count == 0 || await MarkAsync(seen.SecretName, id, now, ct) is not var (label, end)) continue;
            var ended = end < DateOnly.FromDateTime(now.UtcDateTime);
            var message = $"The Claude setup token \"{label}\" {(ended ? "ended" : "ends")} on {end.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)}. Replace it in the settings so that its sessions can go on.";
            await notifiers.SendAccountEventAsync(running, AccountEvents.Expiring, message, ct, deliveries: deliveries);
        }
    }

    /// <summary>A sign-in or token was refused. The caller has just marked the account, which happens once.</summary>
    /// <param name="reporter">The session that reported it, when one did. It comes first.</param>
    public async Task TellRefusedAsync(string secret, string accountId, string message, CancellationToken ct, SessionRecord? reporter = null) =>
        await notifiers.SendAccountEventAsync(await RunningAsync(secret, AgentKind.Claude, accountId, ct, reporter), AccountEvents.Refused, message, ct, deliveries: deliveries);

    /// <summary>An account is at its limit and its session stays there. The webhook hears every report, as it always did.</summary>
    public async Task TellLimitAsync(SessionRecord reporter, string accountId, string message, CancellationToken ct)
    {
        var secret = KubernetesSessionService.ProviderSecretName(reporter.Owner, reporter.Agent);
        var first = await ChangeAsync(secret, reporter.Agent, accountId, (account, _) => !account.LimitTold && (account.LimitTold = true), ct) is not null;
        var onAccount = first ? await RunningAsync(secret, reporter.Agent, accountId, ct, reporter) : [reporter];
        await notifiers.SendAccountEventAsync(onAccount, AccountEvents.Exhausted, message, ct, chats: first, deliveries);
    }

    private async Task<List<SessionRecord>> RunningAsync(string secret, AgentKind agent, string accountId, CancellationToken ct, SessionRecord? first = null)
    {
        var found = new List<SessionRecord>();
        if (first is not null) found.Add(first);
        foreach (var running in (await logins.ListRunningSessionsAsync(secret, agent, accountId, ct)).Where(r => r.SessionId != first?.Id))
            if (await sessions.GetByIdAsync(running.SessionId, ct) is { } session) found.Add(session);
        return found;
    }

    private async Task<(string Label, DateOnly End)?> MarkAsync(string secret, string id, DateTimeOffset now, CancellationToken ct)
    {
        DateOnly end = default;
        var account = await ChangeAsync(secret, AgentKind.Claude, id, (found, file) =>
        {
            if (file is null || !IsDue(found, file, now)) return false;
            found.ExpiryToldFor = end = ClaudeSetupToken.Read(file)!.ExpiresAt!.Value;
            return true;
        }, ct);
        return account is null ? null : (account.Label, end);
    }

    /// <summary>Marked before it is sent, with the secret's conditional write: of two replicas one sends it.</summary>
    private async Task<ProviderAccount?> ChangeAsync(string secret, AgentKind agent, string id, Func<ProviderAccount, byte[]?, bool> change, CancellationToken ct)
    {
        for (var attempt = 0; attempt < MaxWriteAttempts; attempt++)
        {
            if (await logins.ReadAsync(secret, agent, ct) is not { } snapshot || snapshot.Accounts.Find(id) is not { } account
                || !change(account, snapshot.Accounts.Files.GetValueOrDefault(id))) return null;
            snapshot.Accounts.Dirty = true;
            if (await logins.TryWriteAsync(snapshot, agent, ct)) return account;
        }
        return null;
    }
}
