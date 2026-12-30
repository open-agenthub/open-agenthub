using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// When a session was last active, for its self-deletion (docs/session-expiry.md): the later of the last
/// use and the last report of a working agent. Once for the code and once for the sweep's query, next to
/// each other so that the countdown people see and the deletion cannot drift apart.
/// </summary>
public static class SessionActivity
{
    public static DateTime Last(SessionRecord record) =>
        record.AgentWorkingAt is { } working && working > record.LastActivityAt ? working : record.LastActivityAt;

    /// <summary>A row older than last_activity_at has never been touched, so its creation is the last thing known
    /// to have happened to it, as when it is read. GREATEST leaves out a null.</summary>
    public const string LastSql = "GREATEST(COALESCE(last_activity_at, created_at), agent_working_at)";

    /// <summary>How often a pod reports while its agent works. The pod has the same number in
    /// <c>common/work-report.js</c>; a test compares them.</summary>
    public static readonly TimeSpan ReportInterval = TimeSpan.FromSeconds(30);

    /// <summary>How long the hub has to have been reachable before the sweep deletes anything. After an outage the
    /// last report of a working agent is as old as the outage. Four intervals: two reports may be lost.</summary>
    public static readonly TimeSpan ReportGrace = 4 * ReportInterval;

    /// <summary>
    /// For something that happened to the session and is already stored: a message, an answer. Its own statement
    /// afterwards, because an owner handover locks the session's row before those tables. A failure
    /// must not turn a stored answer into an error; the agent that acts on it reports that it works.
    /// </summary>
    public static async Task TryTouchAsync(NpgsqlDataSource db, string sessionId, CancellationToken ct)
    {
        try
        {
            await using var cmd = db.CreateCommand("UPDATE sessions SET last_activity_at=now() WHERE id=@id");
            cmd.Parameters.AddWithValue("id", sessionId);
            await cmd.ExecuteNonQueryAsync(ct);
        }
        catch (Exception e) when (e is NpgsqlException or OperationCanceledException)
        {
            // Only the deadline misses this one use. The answer is stored and must not look failed.
        }
    }
}
