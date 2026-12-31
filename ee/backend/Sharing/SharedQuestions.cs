// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Ee.Sharing;

public sealed record SharedQuestion(Guid Id, string State, string? Actor);

public sealed partial class SharedChatStore
{
    // Serialise replacements on the session, even when there was no previous question to lock.
    public async Task<(Guid? Previous, Guid? Next)> ReplaceAsync(SessionRecord session, bool open, CancellationToken ct)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        await using var locked = new NpgsqlCommand(
            "SELECT id FROM sessions WHERE id=$1 AND owner=$2 AND execution_generation=$3 FOR UPDATE", conn, tx);
        locked.Parameters.AddWithValue(session.Id);
        locked.Parameters.AddWithValue(session.Owner);
        locked.Parameters.AddWithValue(session.ExecutionGeneration);
        if (await locked.ExecuteScalarAsync(ct) is null) return default;
        await using var retire = new NpgsqlCommand("""
            UPDATE shared_questions SET current_question=false,
                state=CASE WHEN state='open' THEN 'closed' ELSE state END
            WHERE session_id=$1 AND current_question RETURNING id
            """, conn, tx);
        retire.Parameters.AddWithValue(session.Id);
        var previous = await retire.ExecuteScalarAsync(ct) as Guid?;
        Guid? next = null;
        if (open)
        {
            await using var create = new NpgsqlCommand("""
                INSERT INTO shared_questions(session_id,owner,generation,launch,run_id)
                SELECT id,owner,execution_generation,model_launch,run_uid FROM sessions WHERE id=$1 RETURNING id
                """, conn, tx);
            create.Parameters.AddWithValue(session.Id);
            next = await create.ExecuteScalarAsync(ct) as Guid?;
        }
        await tx.CommitAsync(ct);
        return (previous, next);
    }

    private const string SameRun = """
        s.id=q.session_id AND s.owner=q.owner AND s.execution_generation=q.generation
        AND s.model_launch IS NOT DISTINCT FROM q.launch AND s.run_uid IS NOT DISTINCT FROM q.run_id
        """;

    public async Task<bool> OpenAsync(Guid id, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT 1 FROM shared_questions q JOIN sessions s ON {SameRun}
            WHERE q.id=$1 AND q.current_question AND q.state='open'
            """);
        cmd.Parameters.AddWithValue(id);
        return await cmd.ExecuteScalarAsync(ct) is not null;
    }

    public async Task RecordOwnerAsync(Guid id, string chat, string message, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE shared_questions SET owner_messages=array_append(owner_messages,$2) WHERE id=$1");
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(chat + "/" + message);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<Guid?> ForOwnerAsync(string session, string owner, string? reference, CancellationToken ct)
    {
        // A reply to a retired prompt must never become input to its successor.
        await using var cmd = _db.CreateCommand("""
            SELECT q.id FROM shared_questions q WHERE q.session_id=$1 AND q.owner=$2
              AND (($3 IS NOT NULL AND $3=ANY(q.owner_messages)) OR
                   (q.current_question AND EXISTS (SELECT FROM shared_chat_receipts WHERE question_id=q.id)))
            ORDER BY ($3=ANY(q.owner_messages)) DESC LIMIT 1
            """);
        cmd.Parameters.AddWithValue(session);
        cmd.Parameters.AddWithValue(owner);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)reference ?? DBNull.Value);
        return await cmd.ExecuteScalarAsync(ct) as Guid?;
    }

    // The socket is connected before the claim. Failure up to this point leaves the
    // question open. Beyond this point a write may have happened, so never retry.
    public async Task<bool> ClaimAsync(Guid id, string actor, SharedReceipt? receipt, CancellationToken ct)
    {
        if (receipt is not null && (receipt.Question != id || receipt.Target.Recipient != actor ||
            !await CurrentAsync(receipt.Target, ct))) return false;
        await using var cmd = _db.CreateCommand($"""
            UPDATE shared_questions q SET state='sending', actor=@actor
            FROM sessions s WHERE q.id=@id AND q.current_question AND q.state='open' AND {SameRun}
              AND (@chat IS NULL OR EXISTS (
                SELECT FROM shared_chat_receipts r JOIN session_shares d USING(session_id,recipient_owner,message_grant)
                JOIN app_users u ON u.owner=d.recipient_owner AND u.telegram_link_id=r.link_id
                WHERE r.question_id=q.id AND r.session_id=q.session_id AND r.session_owner=q.owner
                  AND r.recipient_owner=@actor AND r.chat_id=@chat AND r.message_id=@message
                  AND u.telegram_chat_id=r.chat_id AND u.telegram_enabled AND NOT u.telegram_forum
                  AND d.role='Collaborator' AND d.send_messages))
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("actor", actor);
        cmd.Parameters.AddWithValue("chat", NpgsqlTypes.NpgsqlDbType.Text, (object?)receipt?.Target.Chat ?? DBNull.Value);
        cmd.Parameters.AddWithValue("message", NpgsqlTypes.NpgsqlDbType.Text, (object?)receipt?.Message ?? DBNull.Value);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    public async Task FinishAsync(Guid id, bool sent, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE shared_questions SET state=$2 WHERE id=$1 AND state='sending'");
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(sent ? "sent" : "uncertain");
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<SharedQuestion?> QuestionAsync(Guid id, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("SELECT state,actor FROM shared_questions WHERE id=$1");
        cmd.Parameters.AddWithValue(id);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? new(id, reader.GetString(0), reader[1] as string) : null;
    }
}
