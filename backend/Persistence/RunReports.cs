using AgentHub.Api.Chat;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// What a run of a scheduled session reports, applied only while that run is the session's current one (#974).
/// All runs share one record and one callback token, so a report handled late would otherwise change the next
/// run. Asking first and writing afterwards leaves room for that run to begin in between: every effect is
/// therefore in one transaction, and its first statement changes the session only if the recorded run is still
/// the one the decision was made for. docs/scheduled-run-reports.md has the rules and what was rejected.
/// </summary>
public sealed class RunReports(IConfiguration configuration, IScheduledRuns runs, ILogger<RunReports> log)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    // A run started by hand and one of an older image are not recorded once there is a recorded one. They write past
    // it, as long as that has not changed.
    private const string Unchanged = "run_uid IS NOT DISTINCT FROM @recorded AND (@unrecorded OR NOT run_ended)";

    /// <summary>What a run reports about itself.</summary>
    /// <param name="Blocked">Why the run was blocked (RunBlocks), as read when the notices were written.</param>
    /// <param name="Notices">The completion message per chat platform; null leaves the completions alone.</param>
    public sealed record Report(string Status, IReadOnlyList<(string Platform, string Text)>? Notices, bool EndsInterruption,
        string? Blocked = null);

    /// <summary>Whether a report counts, and for which recorded run that was decided; null when none is recorded.</summary>
    public readonly record struct Entry(bool Counts, string? Recorded = null, bool Unrecorded = false);

    /// <summary>False when the report belongs to another run than the current one: nothing was changed. Throws when that
    /// cannot be told now; the pod then repeats the report.</summary>
    public async Task<bool> ApplyAsync(SessionRecord session, string? run, Report report, CancellationToken ct)
    {
        // The recorded run needs no cluster.
        if (await WriteAsync(session, new(true, run), report, ct)) return true;
        var entry = await EnterAsync(session.Id, run, ct);
        if (!entry.Counts) return false;
        return await WriteAsync(session, entry, report, ct) || Drop(session.Id, "another run took over, or it is a repeat").Counts;
    }

    private async Task<bool> WriteAsync(SessionRecord session, Entry entry, Report report, CancellationToken ct)
    {
        var ends = report.Status is SessionStatus.Succeeded or SessionStatus.Failed;
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        // A repeat of the end changes nothing: the recorded run has ended then, and one started by hand finds its status.
        await using (var claim = new NpgsqlCommand($"""
            UPDATE sessions SET status = @status, updated_at = now(), last_activity_at = now(),
                question_pending = question_pending AND NOT @ends, question_open = question_open AND NOT @ends,
                question_title = CASE WHEN @ends THEN NULL ELSE question_title END,
                failure_reason = CASE WHEN NOT @ends THEN failure_reason WHEN @blocked IS NOT NULL THEN @blocked
                    WHEN failure_reason = run_blocked_reason THEN NULL ELSE failure_reason END,
                run_ended = run_ended OR (@ends AND NOT @unrecorded AND run_uid IS NOT NULL)
            WHERE id = @id AND {Unchanged} AND NOT (@unrecorded AND @ends AND status = @status)
            RETURNING CASE WHEN run_blocked_uid = run_uid AND NOT @unrecorded THEN run_blocked_reason ELSE '' END
            """, conn, tx))
        {
            Bind(claim, session.Id, entry);
            claim.Parameters.AddWithValue("status", report.Status);
            claim.Parameters.AddWithValue("ends", ends);
            claim.Parameters.Add(new NpgsqlParameter("blocked", NpgsqlTypes.NpgsqlDbType.Text) { Value = (object?)report.Blocked ?? DBNull.Value });
            if (await claim.ExecuteScalarAsync(ct) is not string blocked) return false;
            // Blocked while the notices were written: they and the status say another end. The pod repeats the report.
            if (ends && blocked != (report.Blocked ?? "")) throw new RunUnsettledException("the run was blocked meanwhile");
        }
        if (ends && report.EndsInterruption)
        {
            await using var interruption = new NpgsqlCommand("DELETE FROM session_interruptions WHERE session_id = $1", conn, tx);
            interruption.Parameters.AddWithValue(session.Id);
            await interruption.ExecuteNonQueryAsync(ct);
        }
        if (report.Notices is not null && report.Status == SessionStatus.Running)
            await ChatCompletions.ResetAsync(conn, tx, session.Id, true, ct);
        var uploads = ends && !entry.Unrecorded && entry.Recorded is { } run
            ? await UploadReportAsync(conn, tx, session, run, ct) : null;
        foreach (var (platform, text) in ends && report.Notices is not null ? report.Notices : [])
            await ChatCompletions.QueueAsync(conn, tx, session, platform, uploads is null ? text : $"{text}\n{uploads}", ct);
        await tx.CommitAsync(ct);
        return true;
    }

    // Use the same committed receipts for the conversation and every completion channel.
    // The run's own result remains independent of the number of refused selections.
    private static async Task<string?> UploadReportAsync(NpgsqlConnection conn, NpgsqlTransaction tx,
        SessionRecord session, string run, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("""
            WITH totals AS (
                SELECT CASE WHEN state='uploaded' THEN site END AS destination,
                    sum(jsonb_array_length(items)) FILTER (WHERE state='uploaded') AS files,
                    count(*) FILTER (WHERE state IN ('sending','unconfirmed')) AS uncertain,
                    count(*) FILTER (WHERE state NOT IN ('sending','uploaded','unconfirmed')) AS refused
                FROM browser_uploads WHERE session_id=$1 AND owner=$2 AND run_uid=$3 GROUP BY 1
            )
            UPDATE browser_uploads SET run_summary=(
                SELECT 'Uploads at run end · ' || concat_ws(' · ',
                    string_agg(files || CASE WHEN files=1 THEN ' file to ' ELSE ' files to ' END || destination,
                        ' · ' ORDER BY destination),
                    CASE WHEN sum(refused)>0 THEN sum(refused) || ' refused' END,
                    CASE WHEN sum(uncertain)>0 THEN sum(uncertain) || ' unconfirmed' END)
                FROM totals)
            WHERE id=(SELECT id FROM browser_uploads WHERE session_id=$1 AND owner=$2 AND run_uid=$3
                ORDER BY created_at DESC,id DESC LIMIT 1)
            RETURNING run_summary
            """, conn, tx);
        cmd.Parameters.AddWithValue(session.Id);
        cmd.Parameters.AddWithValue(session.Owner);
        cmd.Parameters.AddWithValue(run);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    /// <summary>Marks the session as waiting for its owner. False when another run took over.</summary>
    public async Task<bool> AskAsync(string id, Entry entry, CancellationToken ct, Guid? question = null)
    {
        await using var cmd = _db.CreateCommand($"UPDATE sessions SET question_pending = true, chat_question=@question, updated_at = now() WHERE id = @id AND {Unchanged}");
        cmd.Parameters.AddWithValue("question", NpgsqlTypes.NpgsqlDbType.Uuid, (object?)question ?? DBNull.Value);
        Bind(cmd, id, entry);
        return await cmd.ExecuteNonQueryAsync(ct) > 0;
    }

    /// <summary>Whether a report of <paramref name="run"/> counts. The run the CronJob lists becomes the recorded one here.</summary>
    public async Task<Entry> EnterAsync(string id, string? run, CancellationToken ct)
    {
        string? recorded = null;
        var ended = false;
        await using (var read = _db.CreateCommand("SELECT run_uid, run_ended FROM sessions WHERE id = $1"))
        {
            read.Parameters.AddWithValue(id);
            await using var row = await read.ExecuteReaderAsync(ct);
            if (await row.ReadAsync(ct)) (recorded, ended) = (row.IsDBNull(0) ? null : row.GetString(0), row.GetBoolean(1));
        }
        if (run == recorded) return ended ? Drop(id, "the run has already ended") : new(true, recorded);
        try
        {
            if (run is null)
            {
                // From an older image, which the routine may have gone back to. It must not touch a run that is going.
                if (!ended && await runs.PlaceAsync(id, recorded!, ct) == RunPlace.Current) return Drop(id, "it names no run, and the recorded one is live");
                return new(true, recorded, Unrecorded: true);
            }
            else if (await runs.PlaceAsync(id, run, ct) is var place && place != RunPlace.Current)
                return place == RunPlace.Manual ? new(true, recorded, Unrecorded: true) : Drop(id, "its run is not the current one");
        }
        catch (RunUnsettledException e) { Drop(id, e.Message); throw; }
        // Only in place of the run read above, because the cluster was asked after that: a run looked up earlier must
        // not replace one recorded since.
        await using var record = _db.CreateCommand(
            "UPDATE sessions SET run_uid = $2, run_ended = false WHERE id = $1 AND run_uid IS NOT DISTINCT FROM $3");
        record.Parameters.AddWithValue(id);
        record.Parameters.Add(Text(run));
        record.Parameters.Add(Text(recorded));
        return await record.ExecuteNonQueryAsync(ct) > 0 ? new(true, run) : throw new RunUnsettledException("another run was recorded meanwhile");
    }

    private Entry Drop(string id, string reason)
    {
        log.LogInformation("Report of session {Session} not applied: {Reason}", Auth.ApiKeyFailureLimiter.LogSafe(id), reason);
        return new(false);
    }

    private static NpgsqlParameter Text(string? value) => new() { NpgsqlDbType = NpgsqlTypes.NpgsqlDbType.Text, Value = (object?)value ?? DBNull.Value };

    private static void Bind(NpgsqlCommand cmd, string id, Entry entry)
    {
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.Add(new NpgsqlParameter("recorded", NpgsqlTypes.NpgsqlDbType.Text) { Value = (object?)entry.Recorded ?? DBNull.Value });
        cmd.Parameters.AddWithValue("unrecorded", entry.Unrecorded);
    }
}
