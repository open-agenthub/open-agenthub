using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>Track the same problem across repeated reads, status callbacks and multiple hub replicas.</summary>
public sealed class StartProblemStore(IConfiguration configuration)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    internal static Task InitializeAsync(NpgsqlDataSource db, CancellationToken ct) =>
        SchemaScript.ApplyAsync(db, "StartProblems", """
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS start_problem_at timestamptz;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS capacity_wait_at timestamptz;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS start_notice text;
            CREATE INDEX IF NOT EXISTS idx_start_problem_parent ON sessions(start_problem_at)
                WHERE parent_session_id IS NOT NULL AND start_problem_at IS NOT NULL;
            -- Do not announce historical failures on upgrade. The first new observation starts the clock.
            CREATE OR REPLACE FUNCTION track_start_problem() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              -- Running comes from the runtime after its server starts. Pending includes automatic retries.
              IF NEW.status = 'Running' AND TG_OP = 'UPDATE' AND OLD.status <> 'Running'
                  AND NEW.failure_reason IS NOT DISTINCT FROM OLD.failure_reason THEN
                NEW.failure_reason := NULL;
              END IF;
              -- Time spent pulling an image does not count towards the capacity grace period.
              IF NEW.failure_reason LIKE 'No node for the session yet:%' THEN
                IF TG_OP = 'INSERT' OR OLD.capacity_wait_at IS NULL OR OLD.owner IS DISTINCT FROM NEW.owner
                    OR OLD.parent_session_id IS DISTINCT FROM NEW.parent_session_id THEN
                  NEW.capacity_wait_at := clock_timestamp();
                END IF;
              ELSE
                NEW.capacity_wait_at := NULL;
              END IF;
              IF NEW.mode = 'Scheduled' OR NEW.status IN ('Paused','Succeeded')
                  OR (NEW.status = 'Running' AND NEW.failure_reason IS NULL) THEN
                NEW.start_problem_at := NULL;
                NEW.start_notice := NULL;
              ELSIF NEW.status <> 'Failed' AND NEW.failure_reason IS NULL THEN
                RETURN NEW;
              ELSIF TG_OP = 'INSERT' OR OLD.owner IS DISTINCT FROM NEW.owner
                  OR OLD.parent_session_id IS DISTINCT FROM NEW.parent_session_id
                  OR OLD.start_problem_at IS NULL AND (OLD.status IS DISTINCT FROM NEW.status
                    OR OLD.failure_reason IS DISTINCT FROM NEW.failure_reason) THEN
                NEW.start_problem_at := clock_timestamp();
                NEW.start_notice := NULL;
              END IF;
              RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER track_start_problem
                BEFORE INSERT OR UPDATE OF status, failure_reason, owner, parent_session_id ON sessions
                FOR EACH ROW EXECUTE FUNCTION track_start_problem();
            """, ct);

    private sealed record Incident(string Id, string Parent, string Owner, string Phase, string? Reason, DateTime Since);

    public async Task<IReadOnlyList<SessionMessageRecord>> QueueAsync(CancellationToken ct, IReadOnlySet<string>? confirmedWaiting = null)
    {
        var incidents = new List<Incident>();
        await using (var query = _db.CreateCommand("""
            SELECT id, parent_session_id, owner, status, failure_reason, start_problem_at FROM sessions
            WHERE parent_session_id IS NOT NULL AND start_problem_at IS NOT NULL
              AND ((status = 'Failed' AND start_notice IS DISTINCT FROM 'failed')
                OR (status = 'Paused' AND start_notice = 'gave_up')
                OR (start_notice IS NULL AND failure_reason LIKE 'No node for the session yet:%'
                  AND capacity_wait_at <= now() - interval '2 minutes'))
            """))
        await using (var r = await query.ExecuteReaderAsync(ct))
            while (await r.ReadAsync(ct))
                incidents.Add(new(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                    r.IsDBNull(4) ? null : r.GetString(4), r.GetDateTime(5)));

        var queued = new List<SessionMessageRecord>();
        foreach (var item in incidents)
        {
            // A stored wait can outlive its pod. Only announce waits observed again in this pass.
            if (item.Phase is not (SessionStatus.Failed or SessionStatus.Paused) && confirmedWaiting is not null && !confirmedWaiting.Contains(item.Id)) continue;
            var problem = item.Phase == SessionStatus.Paused ? StartProblem.RecoveryStopped(item.Since)
                : StartProblem.Describe(item.Phase, item.Reason, item.Since);
            if (problem is null) continue;
            var notice = item.Phase is SessionStatus.Failed or SessionStatus.Paused ? "failed" : "waiting";
            var id = $"start-{item.Id}-{item.Since.Ticks}";
            var body = $"Session {item.Id} · {problem.Message} {problem.Action}";
            // Lock both ends in the same statement. Only the replica advancing the notice can enqueue.
            // Lock the wait against inbox delivery before choosing whether a failure needs a fresh entry.
            await using var send = _db.CreateCommand("""
                WITH claimed AS (
                    UPDATE sessions c SET start_notice = $1
                    WHERE c.id = $2 AND c.parent_session_id = $3 AND c.owner = $4 AND c.id <> $3
                      AND c.start_problem_at = $5 AND c.status = $6 AND c.failure_reason IS NOT DISTINCT FROM $7
                      AND ($1 <> 'waiting' OR c.capacity_wait_at <= now() - interval '2 minutes')
                      AND (c.start_notice IS NULL OR ($1 = 'failed' AND c.start_notice IN ('waiting','gave_up')))
                      AND EXISTS (SELECT 1 FROM sessions p WHERE p.id = $3 AND p.owner = $4 FOR SHARE)
                    RETURNING c.project_id
                ), prior AS (
                    SELECT delivered_at FROM session_messages
                    WHERE id = $8 AND owner = $4 AND to_session_id = $3 AND EXISTS (SELECT FROM claimed)
                    FOR UPDATE
                )
                INSERT INTO session_messages (id, project_id, from_session_id, to_session_id, owner, body, from_title)
                SELECT CASE WHEN EXISTS (SELECT FROM prior WHERE delivered_at IS NOT NULL)
                            THEN $8 || '-failed' ELSE $8 END, project_id, $2, $3, $4, $9, 'Session status' FROM claimed
                ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body
                    WHERE session_messages.delivered_at IS NULL AND session_messages.owner = $4 AND session_messages.to_session_id = $3
                RETURNING id
                """);
            send.Parameters.AddWithValue(notice);
            send.Parameters.AddWithValue(item.Id);
            send.Parameters.AddWithValue(item.Parent);
            send.Parameters.AddWithValue(item.Owner);
            send.Parameters.AddWithValue(item.Since);
            send.Parameters.AddWithValue(item.Phase);
            send.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)item.Reason ?? DBNull.Value);
            send.Parameters.AddWithValue(id);
            send.Parameters.AddWithValue(body);
            if (await send.ExecuteScalarAsync(ct) is string messageId)
                queued.Add(new() { Id = messageId, FromSessionId = item.Id, FromTitle = "Session status",
                    ToSessionId = item.Parent, Owner = item.Owner, Body = body });
        }
        return queued;
    }
}
