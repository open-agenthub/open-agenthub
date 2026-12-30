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
}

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
        // Locks the row, so of two attempts the later one sees the earlier one's marker.
        var earlier = new NpgsqlBatchCommand($"SELECT coalesce({Unsettled}, false) FROM sessions WHERE id = $1 AND owner = $2 FOR UPDATE");
        earlier.Parameters.Add(new NpgsqlParameter { Value = sessionId });
        earlier.Parameters.Add(new NpgsqlParameter { Value = owner });
        batch.BatchCommands.Add(earlier);
        var set = new NpgsqlBatchCommand("UPDATE sessions SET starting_since = clock_timestamp() WHERE id = $1 AND owner = $2 RETURNING starting_since");
        set.Parameters.Add(new NpgsqlParameter { Value = sessionId });
        set.Parameters.Add(new NpgsqlParameter { Value = owner });
        batch.BatchCommands.Add(set);
        await using var reader = await batch.ExecuteReaderAsync(ct);
        await reader.NextResultAsync(ct);
        if (!await reader.ReadAsync(ct)) return null;
        var alone = !reader.GetBoolean(0);
        await reader.NextResultAsync(ct);
        return await reader.ReadAsync(ct) ? new(reader.GetDateTime(0), alone) : null;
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
