using AgentHub.Api.Services;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// Notes on the session's row that its pod or CronJob is about to be asked for, until the answer is known
/// (docs/apikey-handover.md). The lifecycle lock says the same, but ends with its connection or its
/// process while the request may still be on its way.
/// </summary>
public interface ISessionStartMarker
{
    /// <summary>Sets the marker for this attempt. Null when the session does not belong to
    /// <paramref name="owner"/> any more: nothing may be asked for then.</summary>
    Task<SessionStart?> SetAsync(string owner, string sessionId, CancellationToken ct = default);

    /// <summary>The outcome of <paramref name="start"/> is known. Leaves the marker when it also stands for
    /// another attempt: an earlier one without an outcome, or a newer one.</summary>
    Task ClearAsync(string sessionId, SessionStart start, CancellationToken ct = default);

    /// <summary>What is known about the requests made for the session so far.</summary>
    Task<SessionStartOutcome> OutcomeAsync(string sessionId, CancellationToken ct = default) => throw new NotSupportedException();

    /// <summary>Of these sessions, the routines that should have a schedule.</summary>
    Task<IReadOnlyDictionary<string, RoutineStart>> RoutinesAsync(IReadOnlyCollection<string> sessionIds, CancellationToken ct = default) => throw new NotSupportedException();
}

/// <param name="Busy">A hub holds the session's lock, or its last request for a CronJob may still be carried out.</param>
/// <param name="SourcesPending">API sources came with the task and are not stored yet. Null: from before this was noted.</param>
public sealed record RoutineStart(bool Busy, bool? SourcesPending);

public enum SessionStartOutcome
{
    /// <summary>Nothing was asked for, or every answer arrived.</summary>
    Known,
    /// <summary>A request without an answer may still be carried out.</summary>
    Open,
    /// <summary>A request never got its answer, and is too old to be carried out now.</summary>
    RanOut
}

/// <summary>One attempt to start a session, as noted on its row.</summary>
/// <param name="Since">The time the attempt set; it identifies the attempt when the marker is cleared.</param>
/// <param name="Alone">False when an earlier attempt was still without an outcome. The row has room for one
/// time, so the marker then stands for both and only runs out.</param>
public sealed record SessionStart(DateTime Since, bool Alone);

public sealed class PostgresSessionStartMarker(IConfiguration configuration) : ISessionStartMarker
{
    /// <summary>
    /// When a marker nobody cleared stops counting. The API server ends a request after its
    /// --request-timeout, 60 s by default, and admits nothing for it afterwards; this is five times that.
    /// </summary>
    public static readonly TimeSpan Settled = TimeSpan.FromMinutes(5);

    /// <summary>True for a row whose start is not settled yet.</summary>
    internal static readonly string Unsettled = $"starting_since > clock_timestamp() - interval '{(int)Settled.TotalSeconds} seconds'";

    /// <summary>Applied with the sessions, but as a script of its own: a changed sessions script would run its
    /// ALTER TABLEs again on every installation.</summary>
    internal const string Ddl = "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS starting_since TIMESTAMPTZ;";

    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    public async Task<SessionStart?> SetAsync(string owner, string sessionId, CancellationToken ct = default)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        // One round trip and one transaction: a handover that has closed the gate is waited for, and the
        // owner read after that. clock_timestamp(), because now() is from before the wait.
        await using var batch = new NpgsqlBatch(connection);
        batch.BatchCommands.Add(new NpgsqlBatchCommand($"SELECT pg_advisory_xact_lock_shared({PostgresSessionExpiryLock.HandoverGateKey})"));
        // The earlier marker is read under the row's lock, so of two attempts the later one sees it. The new one
        // is later in any case: with the same time, or after the clock was set back, the earlier attempt could
        // clear it as its own.
        var set = new NpgsqlBatchCommand($"""
            UPDATE sessions s SET starting_since = greatest(clock_timestamp(), e.starting_since + interval '1 microsecond')
            FROM (SELECT id, starting_since, coalesce({Unsettled}, false) AS unsettled FROM sessions
                  WHERE id = $1 AND owner = $2 FOR UPDATE) e
            WHERE s.id = e.id RETURNING s.starting_since, e.unsettled
            """);
        set.Parameters.Add(new NpgsqlParameter { Value = sessionId });
        set.Parameters.Add(new NpgsqlParameter { Value = owner });
        batch.BatchCommands.Add(set);
        await using var reader = await batch.ExecuteReaderAsync(ct);
        await reader.NextResultAsync(ct);
        return await reader.ReadAsync(ct) ? new(reader.GetDateTime(0), Alone: !reader.GetBoolean(1)) : null;
    }

    public async Task<SessionStartOutcome> OutcomeAsync(string sessionId, CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand($"SELECT {Unsettled} FROM sessions WHERE id = @id");
        command.Parameters.AddWithValue("id", sessionId);
        return await command.ExecuteScalarAsync(ct) switch { true => SessionStartOutcome.Open, false => SessionStartOutcome.RanOut, _ => SessionStartOutcome.Known };
    }

    public async Task<IReadOnlyDictionary<string, RoutineStart>> RoutinesAsync(IReadOnlyCollection<string> sessionIds, CancellationToken ct = default)
    {
        // The lock is looked at, not taken: taking it would turn away whoever wants to work on the session.
        await using var command = _db.CreateCommand($"""
            SELECT id, coalesce({Unsettled}, false) OR EXISTS (
                SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND granted
                    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                    AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(id, {PostgresSessionExpiryLock.KeySpace})), api_sources_pending
            FROM sessions WHERE id = ANY(@ids) AND mode = 'Scheduled' AND status = 'Scheduled'
            """);
        command.Parameters.AddWithValue("ids", sessionIds.ToArray());
        var routines = new Dictionary<string, RoutineStart>();
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) routines[reader.GetString(0)] = new(reader.GetBoolean(1), reader.IsDBNull(2) ? null : reader.GetBoolean(2));
        return routines;
    }

    public async Task ClearAsync(string sessionId, SessionStart start, CancellationToken ct = default)
    {
        if (!start.Alone) return;
        await using var command = _db.CreateCommand("UPDATE sessions SET starting_since = NULL WHERE id = @id AND starting_since = @marker");
        command.Parameters.AddWithValue("id", sessionId);
        command.Parameters.AddWithValue("marker", start.Since);
        await command.ExecuteNonQueryAsync(ct);
    }
}
