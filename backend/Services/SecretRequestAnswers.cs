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
    /// <summary>Longer than a slow API server needs, and well inside <see cref="Abandoned"/>, so
    /// that a claim is never taken over while its holder still writes.</summary>
    public static readonly TimeSpan WriteLimit = TimeSpan.FromSeconds(60);
    public static readonly TimeSpan UndoLimit = TimeSpan.FromSeconds(30);
    public static readonly TimeSpan Abandoned = TimeSpan.FromMinutes(3);

    public enum Result { Provided, Closed, NotFound, Refused }
    /// <summary><c>Error</c> is the hub's reason for <see cref="Result.Refused"/>; <c>Replaced</c>:
    /// the stored secret keeps the new value although the answer did not stand.</summary>
    public sealed record Outcome(Result Result, SessionSecretGrant? Grant = null, Exception? Error = null, bool Replaced = false);

    /// <param name="existingId">A stored secret of the owner; null stores <paramref name="secret"/> as a new one.</param>
    public async Task<Outcome> ProvideAsync(SecretRequest request, string principal, string? existingId, UpsertSessionSecretRequest? secret,
        CancellationToken ct)
    {
        if (await records.GetAsync(request.Owner, request.SessionId, ct) is not { } session) return new(Result.NotFound);
        var id = existingId ?? SessionSecretStore.NewId();
        var undo = new SecretAnswerUndo(existingId is null,
            SessionSecretGrants.Parse(session.SecretGrantIdsJson).All(g => g.SecretId != id),
            SessionSecretSelection.Parse(session.SecretCeilingJson) is { } ceiling && !ceiling.Contains(id));
        var claim = Guid.NewGuid().ToString("N");
        ct.ThrowIfCancellationRequested();
        // From here on the caller's connection has no say: a closed tab must not leave a value
        // delivered with the request still open.
        if (!await requests.ClaimAsync(request.Id, claim, principal, id, undo, CancellationToken.None)) return new(Result.Closed);
        SessionSecretGrant grant;
        var replaced = false;
        using (var limit = new CancellationTokenSource(WriteLimit))
        {
            try
            {
                // A new secret has to exist before it can be granted. A stored one is granted first
                // and only then given its new value, so that a refused grant leaves it as it was.
                if (existingId is null)
                    await sessions.UpsertSessionSecretAsync(request.Owner, secret! with { Id = null, NewId = id }, limit.Token);
                grant = await sessions.GrantSessionSecretAsync(request.Owner, request.SessionId, id, limit.Token);
                if (existingId is not null && secret is not null)
                {
                    await sessions.UpsertSessionSecretAsync(request.Owner, secret with { Id = id }, limit.Token);
                    replaced = true;
                }
            }
            catch (Exception e)
            {
                await TakeBackAsync(request, claim, id, undo);
                return e switch
                {
                    KeyNotFoundException => new(Result.NotFound),
                    ArgumentException => new(Result.Refused, Error: e),
                    _ => throw new InvalidOperationException("The secret could not be delivered; nothing was kept.", e)
                };
            }
        }
        // If this one fails nobody knows whether it was written: the sweep finds the claim if not.
        if (!await requests.CompleteAsync(request.Id, claim, CancellationToken.None))
        {
            await TakeBackAsync(request, claim, id, undo);
            return new(Result.Closed, Replaced: replaced);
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
    private async Task TakeBackAsync(SecretRequest request, string claim, string secretId, SecretAnswerUndo undo)
    {
        using var limit = new CancellationTokenSource(UndoLimit);
        try
        {
            if (undo.Grant) await sessions.WithdrawAnsweredSecretAsync(request.Owner, request.SessionId, secretId, undo.Ceiling, limit.Token);
            if (undo.Delete) await sessions.DeleteSessionSecretAsync(request.Owner, secretId, limit.Token);
            await requests.ReleaseAsync(request.Id, claim, limit.Token);
            await sessions.ClearQuestionAsync(request.Owner, request.SessionId, limit.Token);
        }
        catch (Exception e)
        {
            // The type only: an API server's message can repeat what it was sent.
            log?.LogWarning("An answer to a secret request of session {Id} could not be taken back yet ({Error}); it is tried again",
                request.SessionId, e.GetType().Name);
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
