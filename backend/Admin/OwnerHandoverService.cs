using System.Text.Json;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Storage;
using Microsoft.AspNetCore.DataProtection;

namespace AgentHub.Api.Admin;

/// <summary>Object-storage data of the sessions that move.</summary>
public sealed record HandoverStorage(bool Configured, long Objects, long Bytes,
    int BrowserSignIns = 0, int ScheduledSignIns = 0);

/// <summary>What a handover would do, for the admin to confirm. <see cref="Token"/> fixes the counts;
/// it is absent while <see cref="LiveSessions"/> blocks the handover.</summary>
public sealed record HandoverPreview(
    string From, string To, bool IncludeCredentials,
    IReadOnlyDictionary<string, long> Moves, IReadOnlyDictionary<string, long> Stays,
    IReadOnlyList<HandoverRename> Renames, IReadOnlyList<CredentialKindPreview> Credentials,
    HandoverStorage Storage, long ScheduledSessions, IReadOnlyList<string> LiveSessions, string? Token,
    bool BrowsersOnly = false);

/// <summary>The outcome of an apply. <see cref="CleanupPending"/>: the data is the target's, but removing
/// the source's copies or rebuilding a schedule failed; it is finished regularly and by the next preview or apply.</summary>
public sealed record HandoverResult(HandoverAuditEntry Audit, bool CleanupPending);

/// <summary>A request the handover refuses, with the HTTP status the controller answers.</summary>
public sealed class HandoverRefusedException(int status, string code, string message, IReadOnlyList<string>? sessions = null)
    : Exception(message)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
    public IReadOnlyList<string> Sessions { get; } = sessions ?? [];
}

/// <summary>
/// Hands the data of an owner from API-key mode to a chosen OIDC user (#501,
/// docs/apikey-handover.md). Preview, then apply with the preview's token.
///
/// The order is what makes a failure safe: preparing the target before the database switch updates only its copies
/// (credentials into the target's secrets, objects under the target's prefixes) and leaves the
/// source untouched; the switch itself is one Postgres transaction; only after it commits are the
/// source's copies removed. A failure before the commit therefore changes no ownership, and one after
/// it leaves a <c>committed</c> audit row whose remaining steps the next call finishes.
/// </summary>
public sealed class OwnerHandoverService(
    OwnerHandoverStore store, ISingleUserOwnerStore singleUserOwners, UserDirectory users,
    IArtifactStore artifacts, IDataProtectionProvider protection, Auth.HubAuthOptions? hubAuth,
    ILogger<OwnerHandoverService> log, IOwnerHandoverRuntime? runtime = null,
    Services.ISessionExpiryLock? locks = null)
{
    public static readonly TimeSpan TokenLifetime = TimeSpan.FromMinutes(15);
    private sealed record Plan(string From, string To, bool Credentials, Dictionary<string, long> Moves, DateTime CreatedAt,
        int? BrowserSignIns, int? ScheduledSignIns);

    /// <summary>Only an OIDC install has users to hand data to.</summary>
    public bool Available => hubAuth?.Mode == Auth.HubAuthMode.Oidc;

    private IDataProtector Protector(string admin) => protection.CreateProtector("owner-handover-v1", admin);

    /// <summary>The names data can come from, and the users it can go to.</summary>
    public async Task<(IReadOnlyList<SingleUserOwnerData> Sources, IReadOnlyList<AdminUser> Targets)> CandidatesAsync(CancellationToken ct)
    {
        var reserved = await singleUserOwners.ListOwnersAsync(ct);
        var targets = (await users.ListAsync(ct)).Where(u => !reserved.Contains(u.Owner, StringComparer.OrdinalIgnoreCase)).ToList();
        return (await singleUserOwners.ListWithDataAsync(ct), targets);
    }

    public async Task<HandoverPreview> PreviewAsync(string admin, string from, string to, bool includeCredentials, CancellationToken ct)
    {
        await FinishPendingAsync(ct);
        (from, to) = await ValidateAsync(from, to, ct);
        var inventory = await store.InventoryAsync(from, to, ct);
        var activity = runtime is null ? new HandoverActivity([], false) : await runtime.HandoverActivityAsync(from, ct);
        var credentials = runtime is null ? [] : await runtime.CredentialPreviewAsync(from, to, ct);
        var storage = await ProcessObjectsAsync(from, inventory.Sessions, ct);
        var token = activity.SessionIds.Count > 0 ? null : Protector(admin).Protect(JsonSerializer.Serialize(
            new Plan(from, to, includeCredentials, new Dictionary<string, long>(inventory.Moves), DateTime.UtcNow,
                storage.BrowserSignIns, storage.ScheduledSignIns)));
        return new HandoverPreview(from, to, includeCredentials, inventory.Moves, inventory.Stays, inventory.Renames,
            credentials, storage, inventory.Sessions.Count(s => s.Mode == "Scheduled"), activity.SessionIds, token, activity.BrowsersOnly);
    }

    public async Task<HandoverResult> ApplyAsync(string admin, string token, CancellationToken ct)
    {
        Plan plan;
        try { plan = JsonSerializer.Deserialize<Plan>(Protector(admin).Unprotect(token)) ?? throw new FormatException(); }
        catch (Exception e) when (e is System.Security.Cryptography.CryptographicException or FormatException or JsonException)
        {
            // Bound to the admin who previewed: another admin's token, or a forged one, is not a plan.
            throw new HandoverRefusedException(400, "invalid_token", "The preview token is not valid. Preview again.");
        }
        if (DateTime.UtcNow - plan.CreatedAt > TokenLifetime || plan.CreatedAt > DateTime.UtcNow.AddMinutes(1))
            throw new HandoverRefusedException(409, "preview_expired", "The preview expired. Preview again.");

        if (plan.BrowserSignIns is null || plan.ScheduledSignIns is null)
            throw new HandoverRefusedException(409, "preview_stale", new HandoverStaleException().Message);

        await FinishPendingAsync(ct);
        var (from, to) = await ValidateAsync(plan.From, plan.To, ct);
        // Two previews can choose different credential options for the same destination.
        // Serialize preparation too, before either attempt writes the target's objects.
        var applyKey = ApplyKey(from);
        await using var applying = locks is null ? null : await locks.TryAcquireWithoutReacquireAsync(applyKey, ct);
        if (locks is not null && applying is null)
            throw new HandoverRefusedException(409, "handover_busy", "A handover is already in progress. Try again shortly.");
        await RefuseLiveAsync(from, ct);
        var inventory = await store.InventoryAsync(from, to, ct);
        if (inventory.Moves.Count != plan.Moves.Count || inventory.Moves.Any(kv => plan.Moves.GetValueOrDefault(kv.Key, -1) != kv.Value))
            throw new HandoverRefusedException(409, "preview_stale", new HandoverStaleException().Message);
        if (inventory.Moves.Values.All(v => v == 0) && !plan.Credentials)
            throw new HandoverRefusedException(409, "nothing_to_move", $"{from} owns nothing to hand over.");

        var scheduled = inventory.Sessions.Where(s => s.Mode == "Scheduled").Select(s => s.Id).ToList();
        // Usernames come from identity-provider claims; a line break in one must not forge a log entry.
        log.LogInformation("Owner handover {From} -> {To} started by {Admin}: {Sessions} sessions, credentials {Credentials}",
            Safe(from), Safe(to), Safe(admin), inventory.Sessions.Count, plan.Credentials);
        // Suspended for the whole move: a run starting in between would mount the source's secrets
        // and write to the source's prefix after its objects were copied.
        if (runtime is not null && scheduled.Count > 0) await runtime.SuspendSchedulesAsync(scheduled, true, ct);
        HandoverAuditEntry entry;
        var prepared = new List<string>();
        var commitStarted = false;
        var committed = false;
        try
        {
            // Check browser leases before preparing any copies and recheck under the gate at the switch.
            var observed = await store.ObserveAsync(from, ct);
            if (plan.Credentials && runtime is not null) await runtime.CopyCredentialsAsync(from, to, ct);
            await ProcessObjectsAsync(from, inventory.Sessions, ct, plan, prepared);
            await RefuseLiveAsync(from, ct);
            if (locks is not null) await locks.EnsureKeptAsync(applyKey, ct);
            entry = await store.ApplyAsync(admin, from, to, plan.Credentials, plan.Moves, ct, observed,
                beforeCommit: () => commitStarted = true);
            committed = true;
        }
        catch (Exception e) when (!commitStarted && e is SessionLockLostException or DatabaseBusyException)
        {
            throw new HandoverRefusedException(409, "handover_busy", "Nothing was changed for the sessions. Preview again.");
        }
        catch (HandoverBusyException e)
        {
            throw new HandoverRefusedException(409, "sessions_busy", e.Message, e.Sessions.Select(s => s.Id).ToList());
        }
        catch (Npgsql.PostgresException e) when (e.SqlState == Npgsql.PostgresErrorCodes.LockNotAvailable)
        {
            throw new HandoverRefusedException(409, "data_busy", "The data is being changed right now. Nothing was handed over. Try again in a moment.");
        }
        catch (HandoverAnswersInProgressException e)
        {
            throw new HandoverRefusedException(409, "answers_in_progress", e.Message);
        }
        catch (HandoverStaleException e)
        {
            throw new HandoverRefusedException(409, "preview_stale", e.Message);
        }
        finally
        {
            // A missing commit acknowledgement does not tell us whether the switch went through.
            if (!commitStarted) await RemovePreparedAsync(applyKey, prepared);
            if (!committed) await RestoreSchedulesAsync(scheduled);
        }
        log.LogInformation("Owner handover {Id} committed: {From} -> {To}, {Counts}", entry.Id, Safe(from), Safe(to),
            string.Join(", ", entry.Counts.Where(kv => kv.Value > 0).Select(kv => $"{kv.Key}={kv.Value}")));
        var done = await FinishAsync(entry, ct);
        return new HandoverResult(entry, !done);
    }

    public Task<IReadOnlyList<HandoverAuditEntry>> HistoryAsync(CancellationToken ct) => store.ListAsync(20, ct: ct);

    /// <summary>Finishes handovers whose database switch committed but whose cleanup did not. Called by
    /// the next preview or apply and regularly by every backend. Returns how many are still open.</summary>
    public async Task<int> FinishPendingAsync(CancellationToken ct)
    {
        var open = 0;
        foreach (var entry in await store.ListAsync(20, pendingOnly: true, ct))
            if (!await FinishAsync(entry, ct)) open++;
        return open;
    }

    private async Task<bool> FinishAsync(HandoverAuditEntry entry, CancellationToken ct)
    {
        // One backend at a time: the steps can be repeated, but two rebuilding one schedule at once
        // would delete each other's. The prefix keeps the key apart from every session id.
        await using var held = locks is null ? null : await locks.TryAcquireAsync($"handover:{entry.Id}", ct);
        if (locks is not null && held is null) return false;
        // Another backend may have finished it while this one waited with its older list.
        if (!await store.IsPendingAsync(entry.Id, ct)) return true;
        try
        {
            if (runtime is not null)
                foreach (var id in entry.ScheduledIds)
                {
                    try { await runtime.RebuildScheduleAsync(entry.To, id, ct); }
                    catch (KeyNotFoundException)
                    {
                        // Deleted by its new owner since the switch: nothing left to rebuild.
                        log.LogInformation("Owner handover {Id}: scheduled session {Session} is gone; no schedule to rebuild", entry.Id, id);
                    }
                }
            // Scheduled ones too: without a login of its own the new owner's schedule is not rebuilt, and
            // the rebuild is what would have written their copies.
            if (runtime is not null)
                foreach (var id in entry.SessionIds)
                    await runtime.UpdateSecretCopiesAsync(id, ct);
            if (artifacts.IsConfigured)
                foreach (var id in entry.SessionIds)
                    foreach (var (source, _) in Prefixes(entry.From, entry.To, id))
                        await artifacts.DeleteByPrefixAsync(source, ct);
            if (entry.Credentials && runtime is not null) await runtime.DeleteCredentialsAsync(entry.From, ct);
            await store.CompleteAsync(entry.Id, ct);
            log.LogInformation("Owner handover {Id} completed", entry.Id);
            return true;
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            log.LogWarning(e, "Owner handover {Id} committed, but its cleanup failed; it is retried regularly", entry.Id);
            return false;
        }
    }

    private static string Safe(string value) => Auth.ApiKeyFailureLimiter.LogSafe(value);

    private async Task RestoreSchedulesAsync(IReadOnlyCollection<string> scheduled)
    {
        if (runtime is null || scheduled.Count == 0) return;
        // Not the request's token: a cancelled request must not leave the source's schedules off.
        try { await runtime.SuspendSchedulesAsync(scheduled, false, CancellationToken.None); }
        catch (Exception e) { log.LogError(e, "Restoring schedules after a failed owner handover failed; they stay suspended"); }
    }

    private async Task<(string From, string To)> ValidateAsync(string from, string to, CancellationToken ct)
    {
        if (hubAuth?.Mode != Auth.HubAuthMode.Oidc)
            throw new HandoverRefusedException(409, "oidc_required",
                "Data is handed over to a team-login user; this install does not use OIDC sign-in.");
        from = from?.Trim() ?? ""; to = to?.Trim() ?? "";
        var reserved = await singleUserOwners.ListOwnersAsync(ct);
        var source = reserved.FirstOrDefault(o => string.Equals(o, from, StringComparison.OrdinalIgnoreCase))
            ?? throw new HandoverRefusedException(400, "invalid_source",
                "Only data from API-key or development mode can be handed over this way.");
        if (reserved.Contains(to, StringComparer.OrdinalIgnoreCase))
            throw new HandoverRefusedException(400, "invalid_target",
                "The target must be a team-login user, not a name from API-key or development mode.");
        // Ownership is by exact name, so the target is the directory's spelling of it.
        var target = (await users.ListAsync(ct)).FirstOrDefault(u => u.Owner == to)
            ?? throw new HandoverRefusedException(400, "unknown_target",
                "The target user has not signed in yet. They sign in once, then the data can be handed over.");
        return (source, target.Owner);
    }

    private async Task RefuseLiveAsync(string from, CancellationToken ct)
    {
        if (runtime is null) return;
        var (live, browsersOnly) = await runtime.HandoverActivityAsync(from, ct);
        if (browsersOnly)
            throw new HandoverRefusedException(409, "sessions_running",
                "The session browser is still stopping. Try again in a few minutes.", live);
        if (live.Count > 0)
            throw new HandoverRefusedException(409, "sessions_running",
                "Pause these sessions first; a running session keeps writing to the old owner's storage.", live);
    }

    /// <summary>The two object prefixes of a session: the owner-hash one (state, transcripts) and the
    /// escaped-name one (session files), each paired with the target's.</summary>
    private static IEnumerable<(string Source, string Target)> Prefixes(string from, string to, string id)
    {
        yield return ($"sessions/{KubernetesSessionService.OwnerKey(from)}/{id}/", $"sessions/{KubernetesSessionService.OwnerKey(to)}/{id}/");
        yield return ($"sessions/{Uri.EscapeDataString(from)}/{Uri.EscapeDataString(id)}/", $"sessions/{Uri.EscapeDataString(to)}/{Uri.EscapeDataString(id)}/");
    }

    private static string ApplyKey(string from) => $"handover:apply:{from}";

    // Confirm the lock directly before each change: another handover may have taken over. A request already sent cannot be recalled.
    private Task ConfirmAsync(string key, CancellationToken ct) =>
        locks?.EnsureKeptAsync(key, ct) ?? Task.CompletedTask;

    private async Task RemovePreparedAsync(string key, List<string> prepared)
    {
        if (prepared.Count == 0 || locks is null) return;
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        try
        {
            foreach (var destination in prepared)
            {
                await ConfirmAsync(key, limit.Token);
                await artifacts.DeleteAsync(destination, limit.Token);
            }
        }
        catch (Exception)
        {
            // The next apply reconciles the destination. Preserve the original refusal.
            log.LogWarning("Owner handover preparation could not be fully cleared");
        }
    }

    private static string SignInKey(string owner, string id) =>
        IArtifactStore.BrowserCookiesKey(KubernetesSessionService.OwnerKey(owner), id);

    // Preview and apply classify the same objects. Website sign-ins are counted separately
    // because their destination depends on both the choice and the session mode.
    private async Task<HandoverStorage> ProcessObjectsAsync(string from, IReadOnlyList<HandoverSession> sessions,
        CancellationToken ct, Plan? plan = null, List<string>? prepared = null)
    {
        if (!artifacts.IsConfigured) return new HandoverStorage(false, 0, 0);
        var signIns = new Dictionary<string, long>();
        int scheduled = 0;
        long objects = 0, totalBytes = 0;
        long copied = 0, skipped = 0, bytes = 0;
        var lastLog = DateTime.UtcNow;
        foreach (var session in sessions)
            foreach (var (source, target) in Prefixes(from, plan?.To ?? from, session.Id))
                await foreach (var o in artifacts.ListObjectsAsync(source, ct))
                {
                    if (o.Key == SignInKey(from, session.Id))
                    {
                        if (session.Mode == "Scheduled") scheduled++;
                        else signIns[session.Id] = o.Size;
                        continue;
                    }
                    objects++;
                    totalBytes += o.Size;
                    if (plan is null) continue;
                    var destination = target + o.Key[source.Length..];
                    // An object already copied by an earlier attempt is not copied again, so a
                    // rerun after a failure part-way costs only what is left.
                    if ((await artifacts.HeadAsync(destination, ct))?.Size == o.Size) skipped++;
                    else { await artifacts.CopyObjectAsync(o.Key, destination, o.Size, ct); copied++; bytes += o.Size; }
                    if (DateTime.UtcNow - lastLog > TimeSpan.FromSeconds(10))
                    {
                        log.LogInformation("Owner handover copy: {Copied} objects ({Bytes} bytes) copied, {Skipped} already there",
                            copied, bytes, skipped);
                        lastLog = DateTime.UtcNow;
                    }
                }
        var storage = new HandoverStorage(true, objects, totalBytes, signIns.Count, scheduled);
        if (plan is null) return storage;
        if (plan.BrowserSignIns != signIns.Count || plan.ScheduledSignIns != scheduled)
            throw new HandoverStaleException();

        // Reconcile even an absent source. An interrupted attempt can have prepared a
        // different choice, and equal lengths do not mean the same sign-in.
        foreach (var session in sessions)
        {
            var destination = SignInKey(plan.To, session.Id);
            if (plan.Credentials && signIns.TryGetValue(session.Id, out var size))
            {
                await ConfirmAsync(ApplyKey(from), ct);
                prepared!.Add(destination);
                await artifacts.CopyObjectAsync(SignInKey(from, session.Id), destination, size, ct);
            }
            else if (await artifacts.HeadAsync(destination, ct) is not null)
            {
                await ConfirmAsync(ApplyKey(from), ct);
                await artifacts.DeleteAsync(destination, ct);
            }
        }
        log.LogInformation("Owner handover copy done: {Copied} objects ({Bytes} bytes) copied, {Skipped} already there",
            copied, bytes, skipped);
        return storage;
    }
}
