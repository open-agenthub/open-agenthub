using System.Text.Json;
using AgentHub.Api.Models;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>Serialize only the short decisions about a start. File I/O happens outside the row lock.</summary>
public sealed class StartFileStore(IConfiguration configuration)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    public async Task<StartFiles?> ChangeAsync(string owner, string id, Func<StartFiles, DateTime, StartFiles?> change,
        CancellationToken ct, string? token = null, string? launch = null)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var read = new NpgsqlCommand("""
            SELECT start_files FROM sessions WHERE id = $1 AND owner = $2
                AND ($3 = '' OR (callback_token = $3 AND model_launch = $4))
                FOR UPDATE
            """, connection, transaction);
        read.Parameters.AddWithValue(id);
        read.Parameters.AddWithValue(owner);
        read.Parameters.AddWithValue(token ?? "");
        read.Parameters.AddWithValue(launch ?? "");
        if (await read.ExecuteScalarAsync(ct) is not string json) return null;
        var before = JsonSerializer.Deserialize<StartFiles>(json)!;
        await using var clock = new NpgsqlCommand("SELECT clock_timestamp()", connection, transaction);
        var now = (DateTime)(await clock.ExecuteScalarAsync(ct))!;
        var after = change(before, now);
        if (after is null || ReferenceEquals(before, after)) return after;

        await using var write = new NpgsqlCommand("""
            UPDATE sessions SET start_files = $2::jsonb,
                status = CASE WHEN $3 THEN 'Failed' ELSE status END,
                failure_reason = CASE WHEN $3 THEN $4 ELSE failure_reason END
            WHERE id = $1
            """, connection, transaction);
        write.Parameters.AddWithValue(id);
        write.Parameters.AddWithValue(JsonSerializer.Serialize(after));
        write.Parameters.AddWithValue(after.Expired);
        write.Parameters.AddWithValue(StartFiles.TimeoutReason);
        await write.ExecuteNonQueryAsync(ct);
        await transaction.CommitAsync(ct);
        return after;
    }

    public async Task<List<(string Owner, string Id)>> DueAsync(CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            SELECT owner, id FROM sessions WHERE start_files IS NOT NULL
              AND (start_files->>'Released' IS NULL OR start_files->>'StartedLaunch' IS DISTINCT FROM start_files->>'Released')
              AND start_files->>'Collected' IS DISTINCT FROM 'true'
              AND (start_files->>'Deadline')::timestamptz <= now()
            """);
        await using var rows = await cmd.ExecuteReaderAsync(ct);
        List<(string, string)> result = [];
        while (await rows.ReadAsync(ct)) result.Add((rows.GetString(0), rows.GetString(1)));
        return result;
    }
}
