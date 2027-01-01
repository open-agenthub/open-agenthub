using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// A session whose pod the platform lost while its agent was running (docs/session-interruption-recovery.md).
/// <see cref="State"/> is <c>restarting</c> while the hub brings it back, <c>gave_up</c> once it left the
/// session paused instead.
/// </summary>
public sealed record SessionInterruption(
    string SessionId, string State, int Attempts, DateTime InterruptedAt,
    DateTime? LastAttemptAt, DateTime? NextAttemptAt, string? Reason)
{
    public const string Restarting = "restarting";
    public const string GaveUp = "gave_up";
    /// <summary>Its owner is pausing or deleting it. Only seen by others when that ended before it was done;
    /// <see cref="LastAttemptAt"/> is then when the recovery first saw it.</summary>
    public const string Pausing = "pausing", Deleting = "deleting";
}

public interface ISessionInterruptionStore
{
    Task InitializeAsync(CancellationToken ct = default);
    Task<SessionInterruption?> GetAsync(string sessionId, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, SessionInterruption>> GetManyAsync(IReadOnlyCollection<string> sessionIds,
        CancellationToken ct = default);
    Task UpsertAsync(SessionInterruption interruption, CancellationToken ct = default);
    /// <summary>Forgets the interruption: the session recovered, ended on its own, or its owner acted.</summary>
    Task DeleteAsync(string sessionId, CancellationToken ct = default);
    /// <summary>
    /// Sessions the recovery pass looks at: those whose agent last said it was running, and those
    /// the hub is restarting. Ids only — the pass reads the pods once and loads just the records
    /// whose pod is not healthy, instead of every running session on every pass.
    /// </summary>
    Task<IReadOnlyList<string>> ListCandidateIdsAsync(CancellationToken ct = default);
    /// <summary>
    /// Sessions that have been "starting" for a while with no request for their pod on its way. Most of them
    /// have a pod that pulls its image; the caller looks. With <paramref name="only"/>, that session if it is one.
    /// </summary>
    Task<IReadOnlyList<string>> ListOldStartsAsync(string? only = null, CancellationToken ct = default)
        => Task.FromResult<IReadOnlyList<string>>([]);
}

public sealed class PostgresSessionInterruptionStore(IConfiguration configuration) : ISessionInterruptionStore
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        // A table of its own rather than columns on sessions: the session row is written back whole
        // by every edit (UpsertAsync), and a recovery counter carried along in a stale copy would
        // reset the backoff or resurrect a finished interruption.
        await SchemaScript.ApplyAsync(_db, nameof(PostgresSessionInterruptionStore), """
            CREATE TABLE IF NOT EXISTS session_interruptions (
                session_id      TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
                state           TEXT NOT NULL,
                attempts        INT NOT NULL DEFAULT 0,
                interrupted_at  TIMESTAMPTZ NOT NULL,
                last_attempt_at TIMESTAMPTZ,
                next_attempt_at TIMESTAMPTZ,
                reason          TEXT
            );
            -- A normal pause has no start problem. Mark only a recovery that ended in a pause,
            -- in the same transaction as the interruption, including writes from an older hub.
            CREATE OR REPLACE FUNCTION mark_abandoned_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF NEW.state = 'gave_up' THEN
                UPDATE sessions SET start_problem_at = NEW.interrupted_at, start_notice = 'gave_up'
                  WHERE id = NEW.session_id AND status = 'Paused'
                    AND start_problem_at IS DISTINCT FROM NEW.interrupted_at;
              END IF;
              RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER mark_abandoned_recovery
                AFTER INSERT OR UPDATE OF state ON session_interruptions
                FOR EACH ROW EXECUTE FUNCTION mark_abandoned_recovery();
            CREATE INDEX IF NOT EXISTS idx_sessions_running ON sessions(status) WHERE status = 'Running';
            CREATE INDEX IF NOT EXISTS idx_sessions_pending ON sessions(status) WHERE status = 'Pending';
            """, ct);
        await StoredFailureReasons.RewriteInterruptionsAsync(_db, ct);
    }

    private const string Columns = "session_id, state, attempts, interrupted_at, last_attempt_at, next_attempt_at, reason";

    public async Task<SessionInterruption?> GetAsync(string sessionId, CancellationToken ct = default)
        => (await GetManyAsync([sessionId], ct)).GetValueOrDefault(sessionId);

    public async Task<IReadOnlyDictionary<string, SessionInterruption>> GetManyAsync(
        IReadOnlyCollection<string> sessionIds, CancellationToken ct = default)
    {
        var result = new Dictionary<string, SessionInterruption>();
        if (sessionIds.Count == 0) return result;
        await using var command = _db.CreateCommand($"SELECT {Columns} FROM session_interruptions WHERE session_id = ANY(@ids)");
        command.Parameters.AddWithValue("ids", sessionIds.ToArray());
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            var row = new SessionInterruption(reader.GetString(0), reader.GetString(1), reader.GetInt32(2),
                DateTime.SpecifyKind(reader.GetDateTime(3), DateTimeKind.Utc),
                reader.IsDBNull(4) ? null : DateTime.SpecifyKind(reader.GetDateTime(4), DateTimeKind.Utc),
                reader.IsDBNull(5) ? null : DateTime.SpecifyKind(reader.GetDateTime(5), DateTimeKind.Utc),
                reader.IsDBNull(6) ? null : AgentHub.Api.Services.SessionStartupFailure.Stored(reader.GetString(6)));
            result[row.SessionId] = row;
        }
        return result;
    }

    public async Task UpsertAsync(SessionInterruption row, CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand($"""
            INSERT INTO session_interruptions ({Columns})
            VALUES (@id, @state, @attempts, @interrupted, @last, @next, @reason)
            ON CONFLICT (session_id) DO UPDATE SET state = EXCLUDED.state, attempts = EXCLUDED.attempts,
                interrupted_at = EXCLUDED.interrupted_at, last_attempt_at = EXCLUDED.last_attempt_at,
                next_attempt_at = EXCLUDED.next_attempt_at, reason = EXCLUDED.reason
            """);
        command.Parameters.AddWithValue("id", row.SessionId);
        command.Parameters.AddWithValue("state", row.State);
        command.Parameters.AddWithValue("attempts", row.Attempts);
        command.Parameters.AddWithValue("interrupted", row.InterruptedAt);
        command.Parameters.AddWithValue("last", (object?)row.LastAttemptAt ?? DBNull.Value);
        command.Parameters.AddWithValue("next", (object?)row.NextAttemptAt ?? DBNull.Value);
        command.Parameters.AddWithValue("reason", (object?)row.Reason ?? DBNull.Value);
        await command.ExecuteNonQueryAsync(ct);
    }

    public async Task DeleteAsync(string sessionId, CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand("DELETE FROM session_interruptions WHERE session_id = @id");
        command.Parameters.AddWithValue("id", sessionId);
        await command.ExecuteNonQueryAsync(ct);
    }

    public async Task<IReadOnlyList<string>> ListOldStartsAsync(string? only = null, CancellationToken ct = default)
    {
        // Setting up a start, before its request is noted, takes far less than these five minutes.
        await using var command = _db.CreateCommand($"""
            SELECT id FROM sessions s WHERE status = 'Pending' AND mode <> 'Scheduled' AND NOT provider_switch_pending
              AND updated_at < now() - interval '5 minutes' AND NOT coalesce({PostgresSessionStartMarker.Unsettled}, false)
              AND (@only::text IS NULL OR id = @only)
              AND NOT EXISTS (SELECT 1 FROM session_interruptions i WHERE i.session_id = s.id AND i.state <> 'gave_up')
            """);
        command.Parameters.AddWithValue("only", (object?)only ?? DBNull.Value);
        var ids = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) ids.Add(reader.GetString(0));
        return ids;
    }

    public async Task<IReadOnlyList<string>> ListCandidateIdsAsync(CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand("""
            SELECT id FROM sessions WHERE status = 'Running' AND mode <> 'Scheduled'
            UNION
            SELECT session_id FROM session_interruptions WHERE state IN ('restarting', 'pausing', 'deleting')
            """);
        var ids = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) ids.Add(reader.GetString(0));
        return ids;
    }
}
