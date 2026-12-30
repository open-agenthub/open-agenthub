using AgentHub.Api.Services;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// Rewrites failure reasons stored by earlier versions in today's wording
/// (<see cref="SessionStartupFailure.Stored"/>). At every start and not as part of a schema script:
/// during a rolling update a replica of the earlier version can still store one after the first
/// new replica started. Until then the stores convert them when reading.
/// </summary>
internal static class StoredFailureReasons
{
    public static Task RewriteSessionsAsync(NpgsqlDataSource database, CancellationToken ct) => RewriteAsync(database,
        "SELECT id, failure_reason FROM sessions WHERE failure_reason LIKE ANY(@legacy)",
        // Skips a row somebody is writing: starting must not wait for it, and the next start sees it.
        "UPDATE sessions SET failure_reason = @new WHERE id IN (SELECT id FROM sessions WHERE id = @id AND failure_reason = @old FOR UPDATE SKIP LOCKED)", ct);

    public static Task RewriteInterruptionsAsync(NpgsqlDataSource database, CancellationToken ct) => RewriteAsync(database,
        "SELECT session_id, reason FROM session_interruptions WHERE reason LIKE ANY(@legacy)",
        "UPDATE session_interruptions SET reason = @new WHERE session_id IN (SELECT session_id FROM session_interruptions WHERE session_id = @id AND reason = @old FOR UPDATE SKIP LOCKED)", ct);

    private static async Task RewriteAsync(NpgsqlDataSource database, string select, string update, CancellationToken ct)
    {
        var rows = new List<(string Id, string Reason)>();
        await using (var command = database.CreateCommand(select))
        {
            command.Parameters.AddWithValue("legacy", SessionStartupFailure.LegacyPatterns);
            await using var reader = await command.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct)) rows.Add((reader.GetString(0), reader.GetString(1)));
        }
        foreach (var (id, reason) in rows)
        {
            await using var command = database.CreateCommand(update);
            command.Parameters.AddWithValue("id", id);
            command.Parameters.AddWithValue("old", reason);
            command.Parameters.AddWithValue("new", SessionStartupFailure.Stored(reason)!);
            await command.ExecuteNonQueryAsync(ct);
        }
    }
}
