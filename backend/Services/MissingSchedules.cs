using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using k8s;

namespace AgentHub.Api.Services;

/// <summary>What the cluster says about a routine whose schedule (CronJob) was not seen (docs/missing-schedules.md).</summary>
/// <param name="Sources">Whether the API sources that came with the task were all stored: null when they were.</param>
public sealed record ScheduleCheck(string State, string? Sources)
{
    /// <summary>A successful answer, not from a cache, does not have it.</summary>
    public const string Missing = "missing";
    /// <summary>The cluster did not answer. Never shown as a fault.</summary>
    public const string Unknown = "unknown";

    /// <summary>The routine was stored before the hub noted this.</summary>
    public const string SourcesUnknown = "unknown";
    /// <summary>There were some, and the hub ended before it stored them.</summary>
    public const string SourcesLost = "lost";
}

public sealed partial class KubernetesSessionService
{
    // As many ids as fit in the address of one request.
    private const int ScheduleIdsPerRequest = 50;
    // The list of sessions must not wait for a second answer much longer than for the first.
    private static readonly TimeSpan ScheduleCheckLimit = TimeSpan.FromSeconds(5);

    public async Task<IReadOnlyDictionary<string, ScheduleCheck>> CheckSchedulesAsync(IReadOnlyCollection<string> ids, CancellationToken ct = default)
    {
        if (ids.Count == 0 || _startMarker is null) return new Dictionary<string, ScheduleCheck>();
        var routines = (await _startMarker.RoutinesAsync(ids, ct)).Keys.ToList();
        var present = new HashSet<string>();
        // From the API server's cache, like the owner's own list: what is there needs no second look.
        foreach (var chunk in routines.Chunk(ScheduleIdsPerRequest))
        {
            // No second look at a cluster that does not answer: this list must not wait for it again and again.
            if (await SchedulesOfAsync(chunk, cached: true, ct) is not { } found)
                return routines.Where(id => !present.Contains(id)).ToDictionary(id => id, _ => new ScheduleCheck(ScheduleCheck.Unknown, null));
            present.UnionWith(found);
        }
        return await ConfirmMissingAsync(routines.Where(id => !present.Contains(id)).ToList(), ct);
    }

    /// <summary>
    /// For routines whose schedule was not in the first answer. That one comes from a cache and, in the owner's list,
    /// is filtered by the owner's label. Only what a second, direct answer does not have either is missing.
    /// </summary>
    private async Task<IReadOnlyDictionary<string, ScheduleCheck>> ConfirmMissingAsync(IReadOnlyCollection<string> suspects, CancellationToken ct)
    {
        var result = new Dictionary<string, ScheduleCheck>();
        if (suspects.Count == 0 || _startMarker is null) return result;
        var before = await _startMarker.RoutinesAsync(suspects, ct);
        var open = before.Where(r => !r.Value.Busy).Select(r => r.Key).ToList();
        var answers = true;
        foreach (var chunk in open.Chunk(ScheduleIdsPerRequest))
        {
            // After one request without an answer the others are not sent.
            var there = answers ? await SchedulesOfAsync(chunk, cached: false, ct) : null;
            answers = there is not null;
            foreach (var id in chunk.Where(id => there?.Contains(id) != true))
                result[id] = new(there is null ? ScheduleCheck.Unknown : ScheduleCheck.Missing, null);
        }
        if (result.Count == 0) return result;
        // Asked again: a handover or a start may have begun meanwhile, and it takes the schedule away for a moment.
        var after = await _startMarker.RoutinesAsync(result.Keys, ct);
        foreach (var (id, check) in result.ToList())
        {
            if (!after.TryGetValue(id, out var routine) || routine.Busy) { result.Remove(id); continue; }
            if (check.State == ScheduleCheck.Missing) result[id] = check with { Sources = SourcesOf(routine) };
        }
        return result;
    }

    // Only the note says that all are there: a hub can also end between two of several.
    private static string? SourcesOf(RoutineStart routine) => routine.SourcesPending switch
    {
        true => ScheduleCheck.SourcesLost, false => null, null => ScheduleCheck.SourcesUnknown
    };

    /// <summary>The ids that have a CronJob, whoever it is labelled for. Null when the cluster did not answer.</summary>
    private async Task<HashSet<string>?> SchedulesOfAsync(IReadOnlyCollection<string> ids, bool cached, CancellationToken ct)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(ScheduleCheckLimit);
        try
        {
            var found = await _k8s.BatchV1.ListNamespacedCronJobAsync(_opts.Namespace,
                labelSelector: $"{ComponentLabel}=cronjob,{SessionLabel} in ({string.Join(",", ids)})",
                resourceVersion: cached ? "0" : null, cancellationToken: limit.Token);
            return found.Items.Select(cron => cron.Metadata.Labels?.TryGetValue(SessionLabel, out var id) == true ? id : "").ToHashSet();
        }
        catch (Exception e) when (ClusterFailed(e) && !ct.IsCancellationRequested)
        {
            _log.LogDebug("Could not look for schedules ({Failure})", FailureKind(e));
            return null;
        }
    }

    /// <summary>A routine without a schedule has no next run, and the note about an unconfirmed one says the same less clearly.</summary>
    private static SessionInfo WithSchedule(SessionInfo info, ScheduleCheck? check, bool present)
    {
        if (info.Mode != SessionMode.Scheduled) return info;
        if (info.FailureReason == UnconfirmedSchedule && (present || check?.State == ScheduleCheck.Missing)) info = info with { FailureReason = null };
        if (check is null) return info;
        return info with { ScheduleState = check.State, ScheduleSources = check.Sources, NextRunAt = check.State == ScheduleCheck.Missing ? null : info.NextRunAt };
    }

    /// <summary>
    /// Creates the schedule of a routine that has none, because its owner asked for it. It is built from the stored
    /// routine with today's rights, and checked like a first start. Two requests, on two hubs as well, give one: the
    /// second finds the lock held or the schedule there, and the cluster keeps one of this name in any case.
    /// </summary>
    public async Task<SessionInfo> CreateScheduleAgainAsync(string owner, string id, CancellationToken ct = default)
    {
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null)
            throw new InvalidOperationException("The hub is already working on this routine. Look again in a moment.");
        var rec = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException($"Session {id} not found.");
        if (rec.Mode != SessionMode.Scheduled) throw new ArgumentException("Only routines have a schedule.");
        if (rec.Status != "Scheduled") throw new InvalidOperationException("This routine has failed or is being deleted. Create a new one.");
        if (!await HasScheduleAsync(id, ct))
        {
            if (await _store.IsBeingWithdrawnAsync(id, ct))
                throw new InvalidOperationException("This routine was not saved and is being removed. Create it again.");
            if (_startMarker is not null && (await _startMarker.RoutinesAsync([id], ct)).TryGetValue(id, out var start) && start.SourcesPending == true)
                throw new InvalidOperationException("The API sources that came with this routine were not all stored. Create the routine again.");
            await EnsureMayStartAsync(owner, rec, ct);
            using var unattended = new CancellationTokenSource(UnattendedStart);
            await using var stopping = _lifetime?.ApplicationStopping.Register(() => unattended.CancelAfter(StoppingStart)) ?? default;
            // From here on it does not end with the page's connection, like a first start.
            try { await SpawnAsync(owner, rec, RequestFromRecord(rec), resume: false, unattended.Token, refuseWithoutLogin: true); }
            catch (Exception e) when (ClusterFailed(e)) { await SettleScheduleAsync(rec, e); }
            _log.LogInformation("Created the schedule of session {Id} again", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id));
        }
        await _store.ConfirmCreationOfAsync(id, UnconfirmedSchedule, CancellationToken.None);
        using var answer = new CancellationTokenSource(SettleLimit);
        return await GetSessionAsync(owner, id, answer.Token) ?? throw new KeyNotFoundException($"Session {id} not found.");
    }

    /// <summary>Returns when the schedule is there after all. The routine stays as it is in any case.</summary>
    private async Task SettleScheduleAsync(SessionRecord rec, Exception error)
    {
        _log.LogWarning("The schedule of session {Id} was not created ({Failure})", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(rec.Id), FailureKind(error));
        using var limit = new CancellationTokenSource(SettleLimit);
        var known = false;
        try
        {
            if (await HasScheduleAsync(rec.Id, limit.Token)) return;
            known = _startMarker is not null && await _startMarker.OutcomeAsync(rec.Id, limit.Token) != SessionStartOutcome.Open;
        }
        catch (Exception e) when (ClusterFailed(e)) { _log.LogDebug("Could not look for the schedule ({Failure})", FailureKind(e)); }
        throw known ? new SessionCreationRefusedException(422, "schedule_refused", "The schedule was not created: " + ClusterReason(error))
            : new SessionCreationRefusedException(503, "schedule_unsettled", "It is not known yet whether the schedule was created. The list shows it in a few minutes.");
    }

    /// <summary>
    /// What a first start checks, for a stored session: its rights may have changed since. Refused rather than started
    /// with less, because a routine runs without anybody who would notice.
    /// </summary>
    private async Task EnsureMayStartAsync(string owner, SessionRecord rec, CancellationToken ct)
    {
        if (rec.Image is not null && !_opts.AllowCustomImage) throw new ArgumentException("Custom images are disabled on this instance.");
        if (rec.RunAsRoot && !_opts.AllowRootSessions) throw new ArgumentException("Root sessions are disabled on this instance.");
        await ValidateProjectAsync(owner, rec.ProjectId, ct);
        await EnsureAgentAllowedAsync(rec.Agent, ct);
        await EnforceUsageLimitAsync(owner, rec.Agent, rec.AuthMode, rec.Mode, ct);
        await ValidateCredentialIdAsync(owner, rec.Agent, rec.AuthMode, rec.CredentialId, ct, unchanged: true);
        await ValidateGitPatIdsAsync(owner, GitPatSelection.Parse(rec.GitPatIdsJson), ct);
        await ValidateSecretIdsAsync(owner, rec.ProjectId, SessionSecretSelection.Parse(rec.SecretIdsJson), ct);
        var grants = SessionSecretGrants.Parse(rec.SecretGrantIdsJson);
        await ValidateSecretGrantsAsync(owner, grants.Select(g => new SessionSecretAccess(g.SecretId, g.InheritToChildren)).ToList(),
            SessionSecretSelection.Parse(rec.SecretCeilingJson), grants, ct);
        var repos = ParseRepos(rec);
        SessionRepos.Validate(repos);
        await ValidateRepoCredentialsAsync(owner, repos, ct);
        await SessionMcpConfig.ResolveAndAssembleAsync(_library, owner, rec.McpConfigJson, ParseMcpServerIds(rec), strict: true, ct);
        await EnsureNoSecretConflictAsync(owner, rec, ct);
    }
}
