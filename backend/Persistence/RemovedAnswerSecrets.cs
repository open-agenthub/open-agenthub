using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// Keeps saving a selection of secrets and removing the secret of an answer that did not stand from
/// passing each other (docs/session-secrets.md). A selection is checked against the stored secrets some time
/// before it is saved, and the removal looks at the saved selections: without this, a secret
/// selected in between was removed although a session or project had just been given it.
/// </summary>
/// <remarks>Rejected: holding the lock from the check to the save. An edit already holds a connection for the
/// session's lifecycle lock; enough of them waiting for a second one would block each other.</remarks>
internal static class RemovedAnswerSecrets
{
    /// <summary>Applied with the sessions, which every store that saves a selection already needs, but as a script of its
    /// own: a changed sessions script would run its ALTER TABLEs again on every installation.</summary>
    public const string Ddl = """
        CREATE TABLE IF NOT EXISTS removed_answer_secrets (
            secret_id  TEXT PRIMARY KEY,
            removed_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        """;

    // Key space 5: 4 is the session's secret copies.
    private const string Exclusive = "SELECT pg_advisory_xact_lock(hashtextextended(@secret, 5))";
    private const string Shared = "SELECT pg_advisory_xact_lock_shared(hashtextextended(@secret, 5))";

    /// <summary>Until the transaction ends nobody else saves a selection with this secret, answers with it or removes it.</summary>
    public static Task LockAsync(NpgsqlTransaction transaction, string secretId, CancellationToken ct) => LockAsync(transaction, Exclusive, secretId, ct);

    /// <summary>To be called in the transaction that saves the selection. Waits for a removal in progress and
    /// refuses a secret that is gone, like the check before it does.</summary>
    public static async Task EnsurePresentAsync(NpgsqlTransaction transaction, IEnumerable<string> secretIds, CancellationToken ct)
    {
        // In one order, so that two saves and a removal cannot wait for each other in a circle.
        var ids = secretIds.Distinct().Order(StringComparer.Ordinal).ToArray();
        if (ids.Length == 0) return;
        foreach (var id in ids) await LockAsync(transaction, Shared, id, ct);
        // A statement of its own: it has to see what the removal it waited for has committed.
        await using var removed = new NpgsqlCommand("SELECT secret_id FROM removed_answer_secrets WHERE secret_id = ANY(@ids) LIMIT 1", transaction.Connection, transaction);
        removed.Parameters.AddWithValue("ids", ids);
        if (await removed.ExecuteScalarAsync(ct) is string gone) throw new ArgumentException($"No stored secret with id '{gone}'.");
    }

    /// <summary>Ids are never given out again, so an entry only has to outlive the saves that were already checked.</summary>
    public static async Task RecordAsync(NpgsqlTransaction transaction, string secretId)
    {
        await using var record = new NpgsqlCommand("""
            DELETE FROM removed_answer_secrets WHERE removed_at < now() - interval '1 day';
            INSERT INTO removed_answer_secrets (secret_id) VALUES (@secret) ON CONFLICT (secret_id) DO NOTHING;
            """, transaction.Connection, transaction);
        record.Parameters.AddWithValue("secret", secretId);
        await record.ExecuteNonQueryAsync(CancellationToken.None);
    }

    private static async Task LockAsync(NpgsqlTransaction transaction, string sql, string secretId, CancellationToken ct)
    {
        await using var command = new NpgsqlCommand(sql, transaction.Connection, transaction);
        command.Parameters.AddWithValue("secret", secretId);
        await command.ExecuteNonQueryAsync(ct);
    }
}
