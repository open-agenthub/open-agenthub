using Npgsql;

namespace AgentHub.Api.Persistence;

// Only these fixed instructions can be returned to a tool when a check fails.
public sealed class ControlRefusedException(string message) : InvalidOperationException(message);

public sealed record ControlState(Guid Epoch, DateTime? PausedAt, string? Actor, bool AgentPaused, string? FirstLaunch = null, bool NeverStarted = false);
public sealed record ControlAttempt(Guid Id, string Operation, string Actor, string Reason, DateTime At, string Outcome);

/// <summary>Separate history so a session edit cannot restore a permission or a previous attempt count.</summary>
public sealed class AgentControlStore(IConfiguration configuration)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    internal static Task InitializeAsync(NpgsqlDataSource db, CancellationToken ct) =>
        SchemaScript.ApplyAsync(db, "AgentControls", """
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS control_epoch uuid NOT NULL DEFAULT gen_random_uuid();
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS control_paused_at timestamptz;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS control_first_launch text;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS control_never_started boolean NOT NULL DEFAULT false;
            CREATE TABLE IF NOT EXISTS session_controls (
                id uuid PRIMARY KEY,
                session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                owner text NOT NULL,
                source_id text,
                actor text NOT NULL,
                operation text NOT NULL,
                reason text NOT NULL,
                created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                outcome text NOT NULL DEFAULT 'pending',
                result_epoch uuid,
                permission text UNIQUE
            );
            CREATE INDEX IF NOT EXISTS session_controls_recent ON session_controls(session_id,created_at);
            -- A project or owner can change away and back. Equality of the current values would
            -- incorrectly allow a decision from before that change. Old replicas also fire this.
            CREATE OR REPLACE FUNCTION rotate_control_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF OLD.owner IS DISTINCT FROM NEW.owner OR OLD.project_id IS DISTINCT FROM NEW.project_id
                OR OLD.callback_token IS DISTINCT FROM NEW.callback_token OR OLD.model_launch IS DISTINCT FROM NEW.model_launch
                OR OLD.status IS DISTINCT FROM NEW.status OR NEW.status = 'Paused' THEN
                NEW.control_epoch := gen_random_uuid();
              END IF;
              IF NEW.status = 'Running' OR NEW.model_launch IS DISTINCT FROM NEW.control_first_launch
                 OR OLD.owner IS DISTINCT FROM NEW.owner THEN
                NEW.control_first_launch := NULL;
                NEW.control_never_started := false;
              END IF;
              IF OLD.status IS DISTINCT FROM NEW.status OR NEW.status = 'Paused' THEN
                NEW.control_paused_at := CASE WHEN NEW.status = 'Paused' THEN clock_timestamp() END;
              END IF;
              IF OLD.owner IS DISTINCT FROM NEW.owner THEN
                DELETE FROM session_controls WHERE session_id = NEW.id;
              END IF;
              RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER rotate_control_epoch
                BEFORE UPDATE OF status, owner, project_id, callback_token, model_launch ON sessions
                FOR EACH ROW EXECUTE FUNCTION rotate_control_epoch();
            """, ct);

    public async Task<ControlState> ReadAsync(string owner, string id, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            SELECT s.control_epoch,s.control_paused_at,c.actor,c.operation = 'pause',s.control_first_launch,s.control_never_started
            FROM sessions s LEFT JOIN session_controls c ON c.session_id = s.id AND c.owner = s.owner
                AND c.result_epoch = s.control_epoch AND c.outcome = 'paused'
            WHERE s.id = $1 AND s.owner = $2
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(owner);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        if (!await r.ReadAsync(ct)) throw new KeyNotFoundException();
        return new(r.GetGuid(0), r.IsDBNull(1) ? null : r.GetDateTime(1), r.IsDBNull(2) ? null : r.GetString(2),
            !r.IsDBNull(3) && r.GetBoolean(3), r.IsDBNull(4) ? null : r.GetString(4), r.GetBoolean(5));
    }

    public async Task<string?> OutcomeAsync(Guid id, string owner, string? source, string target,
        string operation, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            SELECT outcome FROM session_controls WHERE id = $1 AND owner = $2
                AND session_id = $3 AND operation = $4 AND source_id IS NOT DISTINCT FROM $5
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(owner);
        cmd.Parameters.AddWithValue(target);
        cmd.Parameters.AddWithValue(operation);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)source ?? DBNull.Value);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    public async Task<IReadOnlyList<ControlAttempt>> HistoryAsync(string owner, string id, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            SELECT id,operation,actor,reason,created_at,outcome FROM session_controls
            WHERE session_id = $1 AND owner = $2 ORDER BY created_at DESC LIMIT 20
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(owner);
        var rows = new List<ControlAttempt>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct))
            rows.Add(new(r.GetGuid(0), r.GetString(1), r.GetString(2), r.GetString(3), r.GetDateTime(4), r.GetString(5)));
        return rows;
    }

    public static string Binding(string target, Guid epoch, Guid sourceEpoch) => $"{target}/{epoch:N}/{sourceEpoch:N}";

    // The target lock serialises the count across replicas. Committing before the operation
    // also counts an attempt that failed or was interrupted by a hub restart.
    public async Task ReserveAsync(Guid id, string owner, string? source, Guid? sourceEpoch, string target,
        ControlState state, string operation, string actor, string reason, string? permission, CancellationToken ct)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var tx = await connection.BeginTransactionAsync(ct);
        await using var check = new NpgsqlCommand("""
            SELECT status FROM sessions WHERE id = $1 AND owner = $2 AND control_epoch = $3 FOR UPDATE
            """, connection, tx);
        check.Parameters.AddWithValue(target);
        check.Parameters.AddWithValue(owner);
        check.Parameters.AddWithValue(state.Epoch);
        var phase = await check.ExecuteScalarAsync(ct) as string ?? throw new ControlRefusedException("The session changed. Check session_get before trying again.");
        if (source is not null)
        {
            await using var caller = new NpgsqlCommand("""
                SELECT 1 FROM sessions WHERE id = $1 AND owner = $2 AND control_epoch = $3 FOR SHARE NOWAIT
                """, connection, tx);
            caller.Parameters.AddWithValue(source);
            caller.Parameters.AddWithValue(owner);
            caller.Parameters.AddWithValue(sourceEpoch ?? throw new ControlRefusedException("The calling session changed. Check session_get before trying again."));
            if (await caller.ExecuteScalarAsync(ct) is null) throw new ControlRefusedException("The calling session changed. Check session_get before trying again.");
        }
        var consent = operation == "resume" && phase == "Paused" && !state.AgentPaused;
        if (consent)
        {
            if (source is null || permission is null) throw new ControlRefusedException("Ask the owner to resume this session in AgentHub.");
            await using var grant = new NpgsqlCommand("""
                SELECT 1 FROM decision_requests WHERE id = $1 AND owner = $2 AND session_id = $3
                    AND resume_binding = $4 AND answered_by = owner AND answer_option = 1 AND status = 'answered'
                    AND resolved_at > clock_timestamp() - interval '10 minutes' FOR SHARE
                """, connection, tx);
            grant.Parameters.AddWithValue(permission);
            grant.Parameters.AddWithValue(owner);
            grant.Parameters.AddWithValue(source);
            grant.Parameters.AddWithValue(Binding(target, state.Epoch, sourceEpoch!.Value));
            if (await grant.ExecuteScalarAsync(ct) is null) throw new ControlRefusedException("There is no current approval for this pause. Ask the owner to resume in AgentHub.");
        }
        if (operation == "resume")
        {
            await using var count = new NpgsqlCommand("""
                SELECT count(*) FROM session_controls WHERE session_id = $1 AND operation = 'resume'
                    AND created_at > clock_timestamp() - interval '1 hour'
                """, connection, tx);
            count.Parameters.AddWithValue(target);
            if ((long)(await count.ExecuteScalarAsync(ct))! >= 3)
                throw new ControlRefusedException("Three resume attempts in the last hour. Ask the owner to check the session.");
        }
        await using var insert = new NpgsqlCommand("""
            INSERT INTO session_controls(id,session_id,owner,source_id,operation,actor,reason,permission)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING
            """, connection, tx);
        insert.Parameters.AddWithValue(id);
        insert.Parameters.AddWithValue(target);
        insert.Parameters.AddWithValue(owner);
        insert.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)source ?? DBNull.Value);
        insert.Parameters.AddWithValue(operation);
        insert.Parameters.AddWithValue(actor);
        insert.Parameters.AddWithValue(reason);
        insert.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, consent ? permission! : DBNull.Value);
        if (await insert.ExecuteNonQueryAsync(ct) != 1)
            throw new ControlRefusedException("This request or approval was already used. Check the session.");
        await tx.CommitAsync(ct);
    }

    public async Task RecordScriptAsync(string owner, string id, string actor, bool pause, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            INSERT INTO session_controls (id, session_id, owner, actor, operation, reason, outcome, result_epoch)
            SELECT gen_random_uuid(), id, owner, $3, $4, 'Requested through the API', $5, control_epoch
              FROM sessions WHERE id = $1 AND owner = $2 AND (NOT $6 OR status = 'Paused')
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(owner);
        cmd.Parameters.AddWithValue(actor);
        cmd.Parameters.AddWithValue(pause ? "api-pause" : "api-resume");
        cmd.Parameters.AddWithValue(pause ? "paused" : "resumed");
        cmd.Parameters.AddWithValue(pause);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task FinishAsync(Guid id, string outcome, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE session_controls c SET outcome = $2, result_epoch = s.control_epoch
            FROM sessions s WHERE c.id = $1 AND c.session_id = s.id AND c.owner = s.owner AND c.outcome = 'pending'
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(outcome);
        await cmd.ExecuteNonQueryAsync(ct);
    }
}
