using System.Net;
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
public sealed class RunReports(IConfiguration configuration, IScheduledRuns runs, ILogger<RunReports> log)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    // While no run was ever recorded, a report that names none, from an older image, is taken as it always was.
    private const string Current = "((@run::text IS NOT NULL AND run_uid = @run AND NOT run_ended) OR (@run::text IS NULL AND run_uid IS NULL))";

    /// <param name="Notices">The completion message per chat platform; null leaves the completions alone.</param>
    public sealed record Report(string Status, IReadOnlyList<(string Platform, string Text)>? Notices, bool EndsInterruption);

    /// <summary>Which run a report counts for. <see cref="Uid"/> is null for a session that never recorded one.</summary>
    public readonly record struct Entry(bool Counts, string? Uid);

    /// <summary>False when the report belongs to another run than the current one: nothing was changed. Throws when that
    /// cannot be told now; the pod then repeats the report.</summary>
    public async Task<bool> ApplyAsync(SessionRecord session, string? run, IPAddress? sender, Report report, CancellationToken ct)
    {
        // The common case asks the cluster nothing. A run started by hand is looked up every time, because a
        // scheduled one that begins meanwhile has priority.
        if (await WriteAsync(session, run, report, ct, "AND (run_uid IS NULL OR run_listed)")) return true;
        var entry = await EnterAsync(session.Id, run, sender, ct);
        if (!entry.Counts) return false;
        if (await WriteAsync(session, entry.Uid, report, ct)) return true;
        Drop(session.Id, "a newer run took over");
        return false;
    }

    private async Task<bool> WriteAsync(SessionRecord session, string? run, Report report, CancellationToken ct, string only = "")
    {
        var ends = report.Status is SessionStatus.Succeeded or SessionStatus.Failed;
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        await using (var claim = new NpgsqlCommand($"""
            UPDATE sessions SET status = @status, updated_at = now(), last_activity_at = now(),
                question_pending = question_pending AND NOT @ends, question_open = question_open AND NOT @ends,
                question_title = CASE WHEN @ends THEN NULL ELSE question_title END,
                run_ended = run_ended OR @ends
            WHERE id = @id AND {Current} {only}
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

    /// <summary>Whether a report counts, and for which run. A run the hub has not heard of becomes the session's current
    /// one here: one the CronJob lists always, another one if it is not older than the recorded run.</summary>
    /// <param name="sender">Where the report came from, for one that names no run.</param>
    public async Task<Entry> EnterAsync(string id, string? run, IPAddress? sender, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            var (recorded, created, ended, listed) = await RecordedAsync(id, ct);
            if (run is null && recorded is null) return new(true, null);
            if (run is not null && run == recorded && (ended || listed)) return ended ? Drop(id, "the run has already ended") : new(true, run);
            ScheduledRun? live;
            // That the recorded run is over says nothing about a report without a run: it can be a late one from before.
            try { live = await runs.FindAsync(id, run, sender, ct); }
            catch (RunUnsettledException) { Drop(id, "more than one run is live"); throw; }
            if (live is null) return Drop(id, run is null ? "it names no run and is not from the live one" : "its run is not live");
            if (live.Uid == recorded)
            {
                if (ended) return Drop(id, "the run has already ended");
                if (listed || !live.Listed) return new(true, recorded);
            }
            else if (!live.Listed && created > live.Created) return Drop(id, "a newer run is recorded");
            // Only if the recorded run is still the one read above: the cluster was asked after that. So a run that was
            // looked up earlier cannot replace one admitted since, also when both Jobs are from the same second.
            await using var admit = _db.CreateCommand("""
                UPDATE sessions SET run_uid = $2, run_created = $3, run_ended = false, run_listed = $5
                WHERE id = $1 AND run_uid IS NOT DISTINCT FROM $4 AND (run_uid IS DISTINCT FROM $2 OR NOT run_ended)
                """);
            admit.Parameters.AddWithValue(id);
            admit.Parameters.AddWithValue(live.Uid);
            admit.Parameters.AddWithValue(live.Created);
            admit.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlTypes.NpgsqlDbType.Text, Value = (object?)recorded ?? DBNull.Value });
            admit.Parameters.AddWithValue(live.Listed);
            if (await admit.ExecuteNonQueryAsync(ct) > 0) return new(true, live.Uid);
            if (attempt == 3) throw new RunUnsettledException();
        }
    }

    private async Task<(string? Uid, DateTime? Created, bool Ended, bool Listed)> RecordedAsync(string id, CancellationToken ct)
    {
        await using var read = _db.CreateCommand("SELECT run_uid, run_created, run_ended, run_listed FROM sessions WHERE id = $1");
        read.Parameters.AddWithValue(id);
        await using var row = await read.ExecuteReaderAsync(ct);
        if (!await row.ReadAsync(ct)) return default;
        return (row.IsDBNull(0) ? null : row.GetString(0), row.IsDBNull(1) ? null : row.GetDateTime(1), row.GetBoolean(2), row.GetBoolean(3));
    }

    private Entry Drop(string id, string reason)
    {
        log.LogInformation("Report of session {Session} not applied: {Reason}", Auth.ApiKeyFailureLimiter.LogSafe(id), reason);
        return new(false, null);
    }

    private static void Bind(NpgsqlCommand cmd, string id, string? run)
    {
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.Add(new NpgsqlParameter("run", NpgsqlTypes.NpgsqlDbType.Text) { Value = (object?)run ?? DBNull.Value });
    }
}
