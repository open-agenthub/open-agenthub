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
    Task<DateTime?> SetAsync(string owner, string sessionId, CancellationToken ct = default);

    /// <summary>The outcome of the attempt that set <paramref name="marker"/> is known. A newer attempt's
    /// marker stays.</summary>
    Task ClearAsync(string sessionId, DateTime marker, CancellationToken ct = default);
}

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

    public async Task<DateTime?> SetAsync(string owner, string sessionId, CancellationToken ct = default)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        // One round trip and one transaction: a handover that has closed the gate is waited for, and the
        // owner read after that. clock_timestamp(), because now() is from before the wait.
        await using var batch = new NpgsqlBatch(connection);
        batch.BatchCommands.Add(new NpgsqlBatchCommand($"SELECT pg_advisory_xact_lock_shared({PostgresSessionExpiryLock.HandoverGateKey})"));
        var set = new NpgsqlBatchCommand("UPDATE sessions SET starting_since = clock_timestamp() WHERE id = $1 AND owner = $2 RETURNING starting_since");
        set.Parameters.Add(new NpgsqlParameter { Value = sessionId });
        set.Parameters.Add(new NpgsqlParameter { Value = owner });
        batch.BatchCommands.Add(set);
        await using var reader = await batch.ExecuteReaderAsync(ct);
        await reader.NextResultAsync(ct);
        return await reader.ReadAsync(ct) ? reader.GetDateTime(0) : null;
    }

    public async Task ClearAsync(string sessionId, DateTime marker, CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand("UPDATE sessions SET starting_since = NULL WHERE id = @id AND starting_since = @marker");
        command.Parameters.AddWithValue("id", sessionId);
        command.Parameters.AddWithValue("marker", marker);
        await command.ExecuteNonQueryAsync(ct);
    }
}
