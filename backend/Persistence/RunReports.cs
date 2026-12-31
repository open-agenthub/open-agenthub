using AgentHub.Api.Chat;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// What a run of a scheduled session reports, applied only while that run is the session's current one (#974).
/// All runs share one record and one callback token, so a report handled late would otherwise change the next
/// run. Asking first and writing afterwards leaves room for that run to begin in between: every effect is
/// therefore in one transaction, and its first statement changes the session only if it is still this run's.
/// docs/scheduled-run-reports.md has the rules and what was rejected.
/// </summary>
public sealed class RunReports(IConfiguration configuration, IScheduledRuns runs)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    // A report without a run comes from an older image. It counts while no newer run can be harmed by it.
    private const string Current = "((@run::text IS NOT NULL AND run_uid = @run AND NOT run_ended) OR (@run::text IS NULL AND (run_uid IS NULL OR run_ended)))";

    /// <param name="Notices">The completion message per chat platform; null leaves the completions alone.</param>
    public sealed record Report(string Status, IReadOnlyList<(string Platform, string Text)>? Notices, bool EndsInterruption);

    /// <summary>False when the report belongs to another run than the current one: nothing was changed. Throws when a run
    /// the hub does not know yet cannot be looked up; the pod then repeats the report.</summary>
    public async Task<bool> ApplyAsync(SessionRecord session, string? run, Report report, CancellationToken ct) =>
        await WriteAsync(session, run, report, ct) || await EnterAsync(session.Id, run, ct) && await WriteAsync(session, run, report, ct);

    private async Task<bool> WriteAsync(SessionRecord session, string? run, Report report, CancellationToken ct)
    {
        var ends = report.Status is SessionStatus.Succeeded or SessionStatus.Failed;
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        await using (var claim = new NpgsqlCommand($"""
            UPDATE sessions SET status = @status, updated_at = now(), last_activity_at = now(),
                question_pending = question_pending AND NOT @ends, question_open = question_open AND NOT @ends,
                question_title = CASE WHEN @ends THEN NULL ELSE question_title END,
                run_ended = run_ended OR @ends
            WHERE id = @id AND {Current}
            """, conn, tx))
        {
            Bind(claim, session.Id, run);
            claim.Parameters.AddWithValue("status", report.Status);
            claim.Parameters.AddWithValue("ends", ends);
            if (await claim.ExecuteNonQueryAsync(ct) == 0) return false;
        }
        if (ends && report.EndsInterruption)
        {
            await using var interruption = new NpgsqlCommand("DELETE FROM session_interruptions WHERE session_id = $1", conn, tx);
            interruption.Parameters.AddWithValue(session.Id);
            await interruption.ExecuteNonQueryAsync(ct);
        }
        if (report.Notices is not null && report.Status == SessionStatus.Running)
            await ChatCompletions.ResetAsync(conn, tx, session.Id, true, ct);
        foreach (var (platform, text) in ends && report.Notices is not null ? report.Notices : [])
            await ChatCompletions.QueueAsync(conn, tx, session, platform, text, ct);
        await tx.CommitAsync(ct);
        return true;
    }

    /// <summary>Marks the session as waiting for its owner. False when another run is the current one.</summary>
    public async Task<bool> AskAsync(string id, string? run, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"UPDATE sessions SET question_pending = true, updated_at = now() WHERE id = @id AND {Current}");
        Bind(cmd, id, run);
        return await cmd.ExecuteNonQueryAsync(ct) > 0;
    }

    /// <summary>Whether <paramref name="run"/> is the session's current run, which a run the hub has not heard of yet
    /// becomes here, if it is live and newer than the recorded one.</summary>
    public async Task<bool> EnterAsync(string id, string? run, CancellationToken ct)
    {
        string? recorded = null;
        var ended = false;
        await using (var read = _db.CreateCommand("SELECT run_uid, run_ended FROM sessions WHERE id = $1"))
        {
            read.Parameters.AddWithValue(id);
            await using var row = await read.ExecuteReaderAsync(ct);
            if (!await row.ReadAsync(ct)) return false;
            if (!row.IsDBNull(0)) recorded = row.GetString(0);
            ended = row.GetBoolean(1);
        }
        if (run is null)
        {
            if (recorded is null || ended) return true;
            // The recorded run may have been killed before it could report its end. Then the image was set back
            // since, and without this no report of the older image would count again.
            if (await runs.LiveSinceAsync(id, recorded, ct) is not null) return false;
            await using var end = _db.CreateCommand("UPDATE sessions SET run_ended = true WHERE id = $1 AND run_uid = $2");
            end.Parameters.AddWithValue(id);
            end.Parameters.AddWithValue(recorded);
            await end.ExecuteNonQueryAsync(ct);
            return true;
        }
        if (recorded == run) return !ended;
        if (await runs.LiveSinceAsync(id, run, ct) is not { } since) return false;
        await using var admit = _db.CreateCommand("""
            UPDATE sessions SET run_uid = $2, run_created = $3, run_ended = false
            WHERE id = $1 AND (run_created IS NULL OR run_created < $3 OR run_uid = $2 AND NOT run_ended)
            """);
        admit.Parameters.AddWithValue(id);
        admit.Parameters.AddWithValue(run);
        admit.Parameters.AddWithValue(since);
        return await admit.ExecuteNonQueryAsync(ct) > 0;
    }

    private static void Bind(NpgsqlCommand cmd, string id, string? run)
    {
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.Add(new NpgsqlParameter("run", NpgsqlTypes.NpgsqlDbType.Text) { Value = (object?)run ?? DBNull.Value });
    }
}
