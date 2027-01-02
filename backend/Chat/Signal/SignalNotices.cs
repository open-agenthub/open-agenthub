using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Chat.Signal;

/// <summary>One recent notification outcome per recipient and session, shared across hub replicas.
/// A delivery notice must not contain a phone number, a message or the service's response.</summary>
public sealed class SignalNotices(IConfiguration configuration, SignalOptions options, ILogger<SignalNotices> log)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    public Task InitializeAsync(CancellationToken ct = default) =>
        SchemaScript.ApplyAsync(_db, nameof(SignalNotices), """
            CREATE TABLE IF NOT EXISTS signal_notices (
                recipient text NOT NULL REFERENCES app_users(owner) ON DELETE CASCADE,
                session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                owner text NOT NULL,
                outcome text NOT NULL,
                sent_at timestamptz NOT NULL,
                PRIMARY KEY (recipient, session_id)
            );
            CREATE INDEX IF NOT EXISTS signal_notices_session ON signal_notices(session_id);
            """, ct);

    // Keep an old send finishing late from replacing the outcome of a newer message.
    public async Task RecordAsync(string session, string owner, string person, string number, DateTime started,
        SignalClient.Delivery result, bool question)
    {
        var outcome = result.Timestamp is not null ? "sent" : result.Failure is null ? "unknown" : "failed";
        // The delivery budget may have just elapsed. Give an uncertain outcome its own short write.
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        try
        {
            await using var cmd = _db.CreateCommand("""
                INSERT INTO signal_notices (recipient,session_id,owner,outcome,sent_at)
                SELECT u.owner,s.id,s.owner,
                    CASE WHEN $7 AND s.question_pending AND $5 <> 'sent' THEN $5 || '-question' ELSE $5 END,$6
                FROM app_users u CROSS JOIN sessions s
                WHERE s.id=$1 AND s.owner=$2 AND u.owner=$3 AND u.signal_number=$4 AND u.signal_enabled AND u.signal_verified
                ON CONFLICT (recipient,session_id) DO UPDATE SET owner=excluded.owner,outcome=excluded.outcome,sent_at=excluded.sent_at
                WHERE signal_notices.sent_at <= excluded.sent_at
                """);
            cmd.Parameters.AddWithValue(session);
            cmd.Parameters.AddWithValue(owner);
            cmd.Parameters.AddWithValue(person);
            cmd.Parameters.AddWithValue(number);
            cmd.Parameters.AddWithValue(outcome);
            cmd.Parameters.AddWithValue(started);
            cmd.Parameters.AddWithValue(question);
            await cmd.ExecuteNonQueryAsync(limit.Token);
        }
        catch (Exception ex) when (ex is NpgsqlException or TimeoutException or OperationCanceledException)
        {
            // A problem displaying the hint cannot turn a successful send into a failed one.
            log.LogWarning("Signal delivery notice unavailable ({Error})", ex.GetType().Name);
        }
    }

    public async Task<Dictionary<string, string>> ReadAsync(string person, string[] ids, CancellationToken ct)
    {
        var notices = new Dictionary<string, string>();
        if (!options.CanRun || ids.Length == 0) return notices;
        await using var cmd = _db.CreateCommand("""
            SELECT n.session_id,n.outcome FROM signal_notices n
            JOIN sessions s ON s.id=n.session_id AND s.owner=n.owner
            JOIN app_users u ON u.owner=n.recipient AND u.signal_enabled AND u.signal_verified
            WHERE n.recipient=$1 AND n.session_id=ANY($2) AND n.sent_at > now()-interval '1 hour'
              AND n.outcome IN ('failed','unknown','failed-question','unknown-question')
              AND (n.outcome NOT LIKE '%-question' OR s.question_pending)
            """);
        cmd.Parameters.AddWithValue(person);
        cmd.Parameters.AddWithValue(ids);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) notices.Add(reader.GetString(0), reader.GetString(1));
        return notices;
    }
}
