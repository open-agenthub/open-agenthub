using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>
/// The one place that says a session no longer waits for a person. Opening it, a new turn, an
/// answer and an expired request each used to clear the flag on their own terms, and a session
/// whose agent still waited in a call for a secret showed as running (#827).
/// </summary>
public static class SessionQuestionFlag
{
    public static async Task ClearAsync(ISessionStore sessions, ISecretRequestStore? secrets, IDecisionRequestStore? decisions,
        string owner, string sessionId, CancellationToken ct = default)
    {
        if (await WaitsAsync(secrets, decisions, owner, sessionId, ct)) return;
        await sessions.SetQuestionPendingAsync(sessionId, false, ct);
        // A request opened between the two lines above has set the flag before it was cleared here.
        // A request is stored first and flagged second, so this look finds it.
        if (await WaitsAsync(secrets, decisions, owner, sessionId, ct))
            await sessions.SetQuestionPendingAsync(sessionId, true, ct);
    }

    private static async Task<bool> WaitsAsync(ISecretRequestStore? secrets, IDecisionRequestStore? decisions,
        string owner, string sessionId, CancellationToken ct) =>
        secrets is not null && (await secrets.ListPendingAsync(owner, sessionId, ct)).Count > 0
        || decisions is not null && (await decisions.ListBySessionAsync(sessionId, 500, ct)).Any(r => r.Status == DecisionRequest.Pending);
}
