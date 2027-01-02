// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Npgsql;

namespace AgentHub.Api.Ee.Sharing;

public sealed record SharedQuestion(Guid Id, string State, string? Actor, AgentDialog.Identity? Dialog);

public sealed partial class SharedChatStore
{
    // Serialise replacements on the session, even when there was no previous question to lock.
    public async Task<(Guid? Previous, Guid? Next)> ReplaceAsync(SessionRecord session, Guid? question, CancellationToken ct, AgentDialog.Identity? dialog = null)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        await using var locked = new NpgsqlCommand(
            "SELECT id FROM sessions WHERE id=$1 AND owner=$2 AND execution_generation=$3 AND ($4 IS NULL OR chat_question=$4) AND ($5 IS NULL OR model_launch=$5) FOR UPDATE", conn, tx);
        locked.Parameters.AddWithValue(session.Id);
        locked.Parameters.AddWithValue(session.Owner);
        locked.Parameters.AddWithValue(session.ExecutionGeneration);
        locked.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Uuid, (object?)question ?? DBNull.Value);
        locked.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)dialog?.Launch ?? DBNull.Value);
        if (await locked.ExecuteScalarAsync(ct) is null) return default;
        await using var retire = new NpgsqlCommand("""
            UPDATE shared_questions SET current_question=false,
                state=CASE WHEN state IN ('open','notice','reserved') THEN 'closed' ELSE state END
            WHERE session_id=$1 AND current_question RETURNING id
            """, conn, tx);
        retire.Parameters.AddWithValue(session.Id);
        var previous = await retire.ExecuteScalarAsync(ct) as Guid?;
        Guid? next = null;
        if (question is not null)
        {
            await using var create = new NpgsqlCommand("""
                INSERT INTO shared_questions(id,session_id,owner,generation,launch,run_id,state,dialog_number)
                SELECT chat_question,id,owner,execution_generation,model_launch,run_uid,$2,$3 FROM sessions WHERE id=$1
                  AND EXISTS(SELECT FROM session_shares WHERE session_id=$1 AND role='Collaborator' AND send_messages)
                ON CONFLICT DO NOTHING RETURNING id
                """, conn, tx);
            create.Parameters.AddWithValue(session.Id);
            create.Parameters.AddWithValue(dialog is null ? "notice" : "open");
            create.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Integer, (object?)dialog?.Number ?? DBNull.Value);
            next = await create.ExecuteScalarAsync(ct) as Guid?;
        }
        else
        {
            await using var clear = new NpgsqlCommand(
                "UPDATE sessions SET chat_question=NULL WHERE id=$1 AND chat_question IS NOT NULL", conn, tx);
            clear.Parameters.AddWithValue(session.Id);
            await clear.ExecuteNonQueryAsync(ct);
        }
        await tx.CommitAsync(ct);
        return (previous, next);
    }

    private const string SameRun = """
        s.id=q.session_id AND s.chat_question=q.id AND s.owner=q.owner AND s.execution_generation=q.generation
        AND s.model_launch IS NOT DISTINCT FROM q.launch AND s.run_uid IS NOT DISTINCT FROM q.run_id
        """;

    // A stopped replica cannot release its reservation. Before the write boundary
    // a new attempt is safe. Beyond it a retry could deliver the same answer twice.
    private async Task ExpireAsync(Guid id, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE shared_questions SET state=CASE WHEN state='reserved' THEN 'open' ELSE 'uncertain' END,
                claim=NULL, deadline=NULL
            WHERE id=$1 AND state IN ('reserved','sending') AND (deadline IS NULL OR deadline<=clock_timestamp())
            """);
        cmd.Parameters.AddWithValue(id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> OpenAsync(Guid id, CancellationToken ct, bool includeNotice = false)
    {
        await ExpireAsync(id, ct);
        await using var cmd = _db.CreateCommand($"""
            SELECT 1 FROM shared_questions q JOIN sessions s ON {SameRun}
            WHERE q.id=$1 AND q.current_question AND (q.state='open' OR ($2 AND q.state='notice'))
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(includeNotice);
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

    /// <summary>Whether the owner replied to a message of this question, and not to another one in the chat.</summary>
    public async Task<bool> IsReplyToAsync(Guid id, string reference, CancellationToken ct)
    {
        await using var read = _db.CreateCommand("SELECT $2=ANY(owner_messages) FROM shared_questions WHERE id=$1");
        read.Parameters.AddWithValue(id);
        read.Parameters.AddWithValue(reference);
        return await read.ExecuteScalarAsync(ct) is true;
    }

    public async Task<Guid?> ForOwnerAsync(string session, string owner, string? reference, CancellationToken ct)
    {
        // A reply to a retired prompt must never become input to its successor.
        // Lock in the same order as replacement. The first receipt marks the question
        // copied in its own transaction, so it cannot race the owner's ordinary path.
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        if (reference is not null)
        {
            await using var prior = new NpgsqlCommand("""
                SELECT id FROM shared_questions
                WHERE session_id=$1 AND owner=$2 AND copied AND $3=ANY(owner_messages)
                """, conn, tx);
            prior.Parameters.AddWithValue(session);
            prior.Parameters.AddWithValue(owner);
            prior.Parameters.AddWithValue(reference);
            if (await prior.ExecuteScalarAsync(ct) is Guid exact) return exact;
        }
        await using var read = new NpgsqlCommand("""
            SELECT chat_question FROM sessions
            WHERE id=$1 AND owner=$2 AND chat_question IS NOT NULL FOR UPDATE
            """, conn, tx);
        read.Parameters.AddWithValue(session);
        read.Parameters.AddWithValue(owner);
        if (await read.ExecuteScalarAsync(ct) is not Guid current) return null;
        // An ordinary message after delivery belongs to the owner even if the
        // terminal's turn-start report never arrived. Only exact replies above
        // remain associated with the answered question.
        await using var check = new NpgsqlCommand($"""
            SELECT CASE WHEN q.state IN ('sent','uncertain','notice','closed')
                     OR (q.state='sending' AND (q.deadline IS NULL OR q.deadline<=clock_timestamp())) THEN 'ordinary'
                   WHEN q.copied AND q.dialog_number IS NOT NULL AND q.launch IS NOT NULL THEN 'claim' END
            FROM shared_questions q JOIN sessions s ON {SameRun} WHERE q.id=$1 FOR UPDATE OF q
            """, conn, tx);
        check.Parameters.AddWithValue(current);
        var route = await check.ExecuteScalarAsync(ct);
        if (route is "ordinary") return null;
        if (route is "claim") return current;

        // The owner answered before even the first copy. Leave the existing input
        // path alone and prevent the queued hook from asking again.
        await using var cancel = new NpgsqlCommand(
            "UPDATE sessions SET chat_question=NULL WHERE id=$1", conn, tx);
        cancel.Parameters.AddWithValue(session);
        await cancel.ExecuteNonQueryAsync(ct);
        await tx.CommitAsync(ct);
        return null;
    }

    // The socket is connected before the claim. Failure up to this point leaves the
    // question open. Beyond this point a write may have happened, so never retry.
    public async Task<bool> ClaimAsync(Guid id, string actor, SharedReceipt? receipt, Guid claim, CancellationToken ct)
    {
        if (receipt is not null && (receipt.Question != id || receipt.Target.Recipient != actor ||
            !await CurrentAsync(receipt.Target, ct))) return false;
        await using var cmd = _db.CreateCommand($"""
            UPDATE shared_questions q SET state='reserved', actor=@actor, claim=@claim,
                deadline=clock_timestamp()+interval '60 seconds'
            FROM sessions s WHERE q.id=@id AND q.current_question AND q.copied AND q.state='open' AND {SameRun}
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
        cmd.Parameters.AddWithValue("claim", claim);
        cmd.Parameters.AddWithValue("chat", NpgsqlTypes.NpgsqlDbType.Text, (object?)receipt?.Target.Chat ?? DBNull.Value);
        cmd.Parameters.AddWithValue("message", NpgsqlTypes.NpgsqlDbType.Text, (object?)receipt?.Message ?? DBNull.Value);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    public async Task<bool> BeginWriteAsync(Guid id, Guid claim, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            UPDATE shared_questions q SET state='sending', deadline=clock_timestamp()+interval '60 seconds'
            FROM sessions s WHERE q.id=$1 AND q.claim=$2 AND q.state='reserved' AND q.current_question
              AND q.deadline>clock_timestamp() AND {SameRun}
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(claim);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    // A missed close report leaves the old receipt in place. Never retire
    // the next question if its hook arrived after the terminal reported idle.
    public async Task<bool> RetireIdleAsync(Guid id, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            UPDATE shared_questions q SET state='closed',current_question=false,claim=NULL,deadline=NULL
            FROM sessions s WHERE q.id=$1 AND q.current_question AND q.state IN ('open','reserved') AND {SameRun}
            """);
        cmd.Parameters.AddWithValue(id);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    // Only an explicit refusal of the first write proves the terminal received no input.
    public async Task ReopenAsync(Guid id, Guid claim, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE shared_questions SET state=CASE WHEN current_question THEN 'open' ELSE 'closed' END,
                actor=NULL, deadline=NULL, claim=NULL WHERE id=$1 AND claim=$2 AND state='sending'
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(claim);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task FinishAsync(Guid id, Guid claim, bool sent, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE shared_questions SET state=$2,deadline=NULL,claim=NULL WHERE id=$1 AND claim=$3 AND state='sending'");
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(sent ? "sent" : "uncertain");
        cmd.Parameters.AddWithValue(claim);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<SharedQuestion?> QuestionAsync(Guid id, CancellationToken ct)
    {
        await ExpireAsync(id, ct);
        await using var cmd = _db.CreateCommand("SELECT state,actor,launch,dialog_number FROM shared_questions WHERE id=$1");
        cmd.Parameters.AddWithValue(id);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? new(id, reader.GetString(0), reader[1] as string,
            reader[2] is string launch && reader[3] is int number ? new(launch, number) : null) : null;
    }
}
