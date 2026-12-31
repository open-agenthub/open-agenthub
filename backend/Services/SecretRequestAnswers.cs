using AgentHub.Api.Models;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>
/// Delivers the answer to a secret request (docs/session-secrets.md). A value written into a session
/// cannot be unread, so the order matters: the request is claimed first, and only the holder of the
/// claim writes. Before #827 the value was stored and delivered first and the request closed last;
/// somebody could refuse it, or the agent give up, while the value was already there.
/// </summary>
public sealed class SecretRequestAnswers(ISecretRequestStore requests, ISessionService sessions, ISessionStore records, ILogger? log = null)
{
    /// <summary>After this an answer starts no further step. It is no limit on how long one takes: a write to the
    /// session's copies that was sent is waited for, since giving up on it would not stop it. So a very slow
    /// holder can still be at work when its claim is taken over after <see cref="Abandoned"/>. Nothing relies on
    /// the times: a grant is only written while the claim is held, which the database checks in the same
    /// transaction; an answer takes back only what carries its own name; and only the holder of the claim
    /// closes or reopens the request.</summary>
    public static readonly TimeSpan WriteLimit = TimeSpan.FromSeconds(60);
    public static readonly TimeSpan UndoLimit = TimeSpan.FromSeconds(30);
    public static readonly TimeSpan Abandoned = TimeSpan.FromMinutes(3);

    public enum Result { Provided, Closed, NotFound, Refused, Failed }
    /// <summary>What became of the grant and the new secret of an answer that did not stand.
    /// <c>None</c>: it had written neither. <c>Pending</c>: the session can still have the value, and the sweep goes on.</summary>
    public enum Cleanup { None, Done, Pending }
    /// <summary><c>Error</c> is the hub's reason for <see cref="Result.Refused"/>; <c>Replaced</c>:
    /// the stored secret has, or may have, the new value although the answer did not stand.</summary>
    public sealed record Outcome(Result Result, SessionSecretGrant? Grant = null, Exception? Error = null, bool Replaced = false,
        Cleanup Cleanup = Cleanup.None);

    /// <summary>Claims the request, stores and grants the answer, and takes everything back if it does not stand.</summary>
    /// <param name="existingId">A stored secret of the owner; null stores <paramref name="secret"/> as a new one.</param>
    public async Task<Outcome> ProvideAsync(SecretRequest request, string principal, string? existingId, UpsertSessionSecretRequest? secret,
        CancellationToken ct)
    {
        if (await records.GetAsync(request.Owner, request.SessionId, ct) is null) return new(Result.NotFound);
        var id = existingId ?? SessionSecretStore.NewId();
        var claim = Guid.NewGuid().ToString("N");
        // Not from what the session has now: that can change before the grant is written.
        var undo = new SecretAnswerUndo(existingId is null, claim);
        ct.ThrowIfCancellationRequested();
        // From here on the caller's connection has no say: a closed tab must not leave a value
        // delivered with the request still open.
        if (!await requests.ClaimAsync(request.Id, request.Owner, claim, principal, id, undo, CancellationToken.None)) return new(Result.Closed);
        SessionSecretGrant grant;
        var replaced = false;
        using (var limit = new CancellationTokenSource(WriteLimit))
        {
            try
            {
                // The grant comes last and writes the session's copies: they get only the value this
                // answer is about, and it counts as delivered only once they have it. Whether a stored
                // secret can be granted is asked before it changes, so that a refusal leaves it as it was.
                if (existingId is null)
                    await sessions.UpsertSessionSecretAsync(request.Owner, secret! with { Id = null, NewId = id }, limit.Token);
                else if (secret is not null)
                {
                    var change = secret with { Id = id, NewId = null };
                    await sessions.EnsureSecretGrantFitsAsync(request.Owner, request.SessionId, id, change, limit.Token);
                    // Set before the write: when that fails, nobody knows whether it was stored.
                    replaced = secret.Value is not null;
                    try { await sessions.UpsertSessionSecretAsync(request.Owner, change, limit.Token); }
                    catch (ArgumentException) { replaced = false; throw; }
                }
                grant = await sessions.GrantSessionSecretAsync(request.Owner, request.SessionId, id, new(request.Id, claim), limit.Token);
            }
            // Whatever went wrong, the answer is taken back. Without memory for that, the sweep does it.
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                var cleanup = await TakeBackAsync(request, claim, id, undo);
                // The type only: an API server's message can repeat what it was sent.
                if (e is not (KeyNotFoundException or ArgumentException or SecretAnswerClaimLostException))
                    log?.LogWarning("An answer to a secret request of session {Id} could not be delivered ({Error})", request.SessionId, e.GetType().Name);
                return new(e switch { KeyNotFoundException => Result.NotFound, ArgumentException => Result.Refused,
                        SecretAnswerClaimLostException => Result.Closed, _ => Result.Failed },
                    Error: e, Replaced: replaced, Cleanup: cleanup);
            }
        }
        // If this one fails nobody knows whether it was written: the sweep finds the claim if not.
        if (!await requests.CompleteAsync(request.Id, request.Owner, claim, CancellationToken.None))
        {
            return new(Result.Closed, Replaced: replaced, Cleanup: await TakeBackAsync(request, claim, id, undo));
        }
        await sessions.ClearQuestionAsync(request.Owner, request.SessionId, CancellationToken.None);
        return new(Result.Provided, grant);
    }

    /// <summary>The agent gave up. Waits a moment for an answer in progress, whose value it can still
    /// use; after that the answer no longer stands and is taken back by whoever is delivering it.</summary>
    public async Task ExpireAsync(SecretRequest request, TimeSpan patience, CancellationToken ct)
    {
        for (var until = DateTime.UtcNow + patience; ; await Task.Delay(250, ct))
        {
            if (await requests.ResolveAsync(request.Id, SecretRequest.Expired, null, null, ct)) break;
            if ((await requests.GetAsync(request.Id, ct))?.Status != SecretRequest.Providing) return;
            if (DateTime.UtcNow >= until && await requests.GiveUpAsync(request.Id, ct)) return;
        }
        await sessions.ClearQuestionAsync(request.Owner, request.SessionId, ct);
    }

    /// <summary>Takes back what a hub had written that died while delivering. Returns how many.</summary>
    public async Task<int> RecoverAsync(DateTime before, CancellationToken ct)
    {
        var claim = Guid.NewGuid().ToString("N");
        var taken = await requests.TakeOverAsync(claim, before, ct);
        foreach (var request in taken)
            await TakeBackAsync(request, claim, request.SecretId!, SecretAnswerUndo.Parse(request.Undo));
        return taken.Count;
    }

    // Reopens the request only once nothing of the answer is left. Until then it stays claimed,
    // nobody can refuse a value that is still in the session, and the sweep tries again.
    // Whoever lost the claim runs this too, for a secret it stored after the new holder had looked. It
    // cannot touch another answer.
    // Everything here is for the owner the request was read with. An owner handover waits until no answer is
    // in progress (OwnerHandoverStore). Should the session have moved nonetheless, the withdrawal says so and
    // the request stays claimed; the sweep reads it with its new owner and finishes.
    private async Task<Cleanup> TakeBackAsync(SecretRequest request, string claim, string secretId, SecretAnswerUndo undo)
    {
        using var limit = new CancellationTokenSource(UndoLimit);
        try
        {
            // First of all: a grant whose write is still on its way would otherwise arrive after the look below.
            var own = Guid.NewGuid().ToString("N");
            await requests.RenewAsync(request.Id, claim, own, limit.Token);
            var withdrew = false;
            SessionOwnerChangedException? moved = null;
            try { withdrew = await sessions.WithdrawAnsweredSecretAsync(request.Owner, request.SessionId, secretId, undo.Answer, limit.Token); }
            // Only this run still knows the previous owner, whose store has the new secret.
            catch (SessionOwnerChangedException e) { moved = e; }
            if (undo.Delete)
            {
                await requests.RemoveSecretAsync(secretId, undo.Answer, () => sessions.RemoveUnusedSecretAsync(request.Owner, secretId), limit.Token);
                await sessions.SyncSessionSecretsAsync(request.Owner, limit.Token);
            }
            // Stays claimed: the sweep withdraws the grant for the owner the request has by then.
            if (moved is not null) throw moved;
            var released = await requests.ReleaseAsync(request.Id, request.Owner, own, limit.Token);
            await sessions.ClearQuestionAsync(request.Owner, request.SessionId, limit.Token);
            // Without the claim, the new holder may have taken it back before.
            return withdrew || undo.Delete || !released ? Cleanup.Done : Cleanup.None;
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            // The type only: an API server's message can repeat what it was sent.
            log?.LogWarning("An answer to a secret request of session {Id} could not be taken back yet ({Error}); it is tried again",
                request.SessionId, e.GetType().Name);
            return Cleanup.Pending;
        }
    }
}

/// <summary>Finishes what a hub left half done. Every replica runs it; a claim is taken over by one.</summary>
public sealed class SecretRequestRecoveryService(ISecretRequestStore requests, ISessionService sessions, ISessionStore records,
    ILogger<SecretRequestRecoveryService> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var answers = new SecretRequestAnswers(requests, sessions, records, log);
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
            {
                try { await answers.RecoverAsync(DateTime.UtcNow - SecretRequestAnswers.Abandoned, stoppingToken); }
                catch (Exception e) when (!stoppingToken.IsCancellationRequested) { log.LogWarning(e, "Could not look for abandoned secret answers"); }
            }
        }
        catch (OperationCanceledException) { /* shutting down */ }
    }
}
