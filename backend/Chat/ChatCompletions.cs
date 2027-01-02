using AgentHub.Api.Models;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Chat;

public interface ICompletionObserver : INotifier
{
    bool Enabled { get; }
    string Platform { get; }
    Task CompleteAsync(SessionRecord session, string message, CancellationToken ct);

    /// <param name="failed">The run or the turn ended with an error. Some people get only that, and no results.</param>
    Task CompleteAsync(SessionRecord session, string message, bool failed, CancellationToken ct) => CompleteAsync(session, message, ct);

    /// <summary>A report that is delivered after it was accepted, with the prompts from chat that were open then
    /// (<see cref="ChatCompletions.PromptsAsync"/>).</summary>
    Task NotifyAsync(SessionRecord session, string eventType, string message, IReadOnlyDictionary<string, Guid> prompts,
        CancellationToken ct) => NotifyAsync(session, eventType, message, ct);
}

// Input, Stop and the delayed idle hook can reach different replicas. Retain the claimed
// row until the next prompt so a late idle or retried exit cannot post a second time.
public sealed class ChatCompletions(IConfiguration cfg)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(cfg);

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        await SchemaScript.ApplyAsync(_db, nameof(ChatCompletions), """
            CREATE TABLE IF NOT EXISTS chat_schedule_copies (
                source text PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
                target text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                created_at timestamptz NOT NULL DEFAULT now()
            );
            CREATE TABLE IF NOT EXISTS chat_completions (
                session_id text REFERENCES sessions(id) ON DELETE CASCADE,
                platform text,
                owner text NOT NULL,
                answered boolean NOT NULL DEFAULT false,
                due timestamptz,
                notice text,
                PRIMARY KEY(session_id, platform)
            );
            ALTER TABLE chat_completions ADD COLUMN IF NOT EXISTS prompt uuid, ADD COLUMN IF NOT EXISTS turn text, ADD COLUMN IF NOT EXISTS reported text[], ADD COLUMN IF NOT EXISTS open text[], ADD COLUMN IF NOT EXISTS failed boolean;
            CREATE TABLE IF NOT EXISTS chat_earlier_results (
                id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                platform text NOT NULL,
                owner text NOT NULL,
                notice text NOT NULL,
                due timestamptz NOT NULL
            );
            ALTER TABLE chat_earlier_results ADD COLUMN IF NOT EXISTS failed boolean;
            CREATE INDEX IF NOT EXISTS chat_completions_due ON chat_completions(due) WHERE due IS NOT NULL;
            """, ct);
    }

    // A schedule can receive several replies before the new conversation is visible.
    // Reuse that copy only for the burst, leaving later runs independent.
    public async Task<string?> RecentCopyAsync(string source, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            SELECT target FROM chat_schedule_copies WHERE source=$1 AND created_at > now()-interval '3 minutes'
            """);
        cmd.Parameters.AddWithValue(source);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    public async Task RememberCopyAsync(string source, string target, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            INSERT INTO chat_schedule_copies(source,target) VALUES ($1,$2)
            ON CONFLICT(source) DO UPDATE SET target=$2,created_at=now()
            """);
        cmd.Parameters.AddWithValue(source);
        cmd.Parameters.AddWithValue(target);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <param name="text">What is typed into the terminal. A report can then say that this prompt has not started yet.</param>
    /// <param name="again">The same message is handed over once more, because the agent did not take it. It stays one prompt.</param>
    /// <returns>False, and nothing noted, when the session is not this owner's any more.</returns>
    public async Task<bool> BeginAsync(string id, string owner, string platform, CancellationToken ct, string? text = null, bool again = false)
    {
        string? token = null;
        if (text is not null)
        {
            await using var find = _db.CreateCommand("SELECT callback_token FROM sessions WHERE id=$1");
            find.Parameters.AddWithValue(id);
            token = await find.ExecuteScalarAsync(ct) as string;
        }
        // Only for the session's owner, with its row held: after a handover this would take the row of the new owner's chat,
        // and with it an answer that waits to be sent. A handover that is just switching is waited for and then seen.
        // The prompts nobody has answered yet stay beside the new one, the ten latest. An answer that waits to be sent
        // is the answer to an earlier prompt, and goes out: a person who writes again has not seen it yet.
        await using var cmd = _db.CreateCommand("""
            INSERT INTO chat_completions AS c (session_id, platform, owner, prompt, open)
                SELECT $1,$2,$3,gen_random_uuid(),ARRAY[$4] FROM sessions WHERE id=$1 AND owner=$3 FOR SHARE
            ON CONFLICT(session_id,platform) DO UPDATE SET owner=$3, prompt=excluded.prompt, answered=false,
                due=CASE WHEN c.owner=$3 THEN c.due END, notice=CASE WHEN c.owner=$3 THEN c.notice END,
                turn=CASE WHEN c.owner=$3 AND c.notice IS NOT NULL THEN c.turn END,
                reported=CASE WHEN c.owner=$3 AND c.notice IS NOT NULL THEN c.reported END,
                open=(SELECT (kept || excluded.open)[GREATEST(1, cardinality(kept) - 8):] FROM (SELECT CASE
                    WHEN c.answered OR c.owner<>$3 THEN '{}'
                    WHEN $5 AND c.open[cardinality(c.open)]=$4 THEN c.open[:cardinality(c.open) - 1]
                    ELSE COALESCE(c.open, '{}') END AS kept) AS earlier)
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(platform);
        cmd.Parameters.AddWithValue(owner);
        // Never among the waiting ones: then the next report answers it, as without a text.
        cmd.Parameters.AddWithValue(string.IsNullOrEmpty(token) ? "" : ChatPromptKey.Stored(text!, token));
        cmd.Parameters.AddWithValue(again);
        return await cmd.ExecuteNonQueryAsync(ct) > 0;
    }

    public async Task ResetAsync(string id, bool newRun, CancellationToken ct)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        await ResetAsync(conn, null, id, newRun, ct);
    }

    internal static async Task ResetAsync(NpgsqlConnection conn, NpgsqlTransaction? tx, string id, bool newRun, CancellationToken ct)
    {
        // A forwarded prompt arrives after BeginAsync. Preserve its unanswered channels, also while the answer to
        // an earlier message waits to be sent: a message with a file is reported as a prompt only when it starts.
        // What the previous run still has to say is sent all the same (#1150), but not from its row: once sent, that
        // would count as answered, and the message of the new run would be dropped as a repeat (#1146).
        await using var cmd = new NpgsqlCommand("""
            WITH gone AS (
                DELETE FROM chat_completions WHERE session_id=$1 AND ($2 OR (answered OR due IS NOT NULL) AND cardinality(COALESCE(open, '{}'))=0)
                RETURNING session_id, platform, owner, notice, due, failed
            )
            INSERT INTO chat_earlier_results (session_id, platform, owner, notice, due, failed)
            SELECT session_id, platform, owner, notice, due, failed FROM gone WHERE $2 AND due IS NOT NULL AND notice IS NOT NULL
            """, conn, tx);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(newRun);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>The prompts from chat this session has not finished with, by platform. Read when a report is accepted:
    /// it is delivered later, and may by then meet a newer prompt that it does not answer (#1116).</summary>
    public async Task<IReadOnlyDictionary<string, Guid>> PromptsAsync(string id, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"SELECT platform, COALESCE(prompt, {NoPrompt}) FROM chat_completions WHERE session_id=$1");
        cmd.Parameters.AddWithValue(id);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var prompts = new Dictionary<string, Guid>();
        while (await reader.ReadAsync(ct)) prompts[reader.GetString(0)] = reader.GetGuid(1);
        return prompts;
    }

    // A row written by a hub from before the column.
    private const string NoPrompt = "'00000000-0000-0000-0000-000000000000'::uuid";

    /// <summary>A message of the session has arrived in the chat. It answers <paramref name="prompt"/>, the one that was open
    /// when the message was reported, and no later one. Null when there was none.</summary>
    public async Task AnsweredAsync(SessionRecord session, string platform, Guid? prompt, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            INSERT INTO chat_completions AS c (session_id,platform,owner,answered)
            SELECT $1,$2,$3,true WHERE $4 OR $5 IS NOT NULL AND EXISTS(
                SELECT FROM chat_completions WHERE session_id=$1 AND platform=$2 AND owner=$3)
            ON CONFLICT(session_id,platform) DO UPDATE SET answered=true, due=NULL, notice=NULL, open=NULL
            WHERE COALESCE(c.prompt, {NoPrompt}) = COALESCE($5, {NoPrompt})
            """);
        cmd.Parameters.AddWithValue(session.Id);
        cmd.Parameters.AddWithValue(platform);
        cmd.Parameters.AddWithValue(session.Owner);
        cmd.Parameters.AddWithValue(session.Mode != SessionMode.Interactive);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Uuid, (object?)prompt ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> TrackedAsync(string id, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("SELECT EXISTS(SELECT FROM chat_completions WHERE session_id=$1)");
        cmd.Parameters.AddWithValue(id);
        return (bool)(await cmd.ExecuteScalarAsync(ct))!;
    }

    /// <summary>Which turn a notice reports, and whether it comes on top of what that turn already reported (#1105).</summary>
    public readonly record struct Report(string? Turn = null, bool Added = false, string[]? Waiting = null, string[]? Started = null, bool Failed = false);

    /// <param name="report">While a notice waits, every notice that names its turn joins it, so that neither the end of one
    /// turn nor the answer of the next is lost; the row then names the later turn. After it was sent, only an addition of
    /// the turn it names is sent as well. The same text of the same turn again changes nothing. When one side names no
    /// turn, an addition can only join a waiting notice, and every other notice replaces a waiting one and is dropped
    /// after it. The end of a turn is no answer to a prompt that had not started (#1121): with only such prompts open it
    /// changes nothing, and with an earlier one open too it is sent and the others stay open.</param>
    public async Task QueueAsync(SessionRecord session, string platform, string notice, CancellationToken ct, Report report = default)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        await QueueAsync(conn, null, session, platform, notice, ct, report);
    }

    // The open prompts that the end of this turn does not answer, by counting. $8 are the prompts that wait, '/' for one
    // without a text, and $9 those without a text that started in this turn.
    // - A prompt whose text the agent shows stays open as often as it waits.
    // - Of the marked ones (ChatPromptKey.Stored), which wait without a text, those that started are answered. Of the
    //   others the latest stay open, as many as wait.
    private const string StillOpen = """
        ARRAY(SELECT key FROM (
                SELECT key, place, hidden, same, row_number() OVER (PARTITION BY hidden AND same > begun ORDER BY place DESC) AS latest, begun
                FROM (SELECT key, place, key LIKE '/%' AS hidden, row_number() OVER (PARTITION BY key ORDER BY place) AS same,
                        (SELECT count(*) FROM unnest($9) AS started WHERE '/' || started=key) AS begun
                    FROM unnest(c.open) WITH ORDINALITY AS known(key, place)) AS counted) AS ranked
            WHERE CASE WHEN hidden THEN same > begun AND latest <= (SELECT count(*) FROM unnest($8) AS waiting WHERE waiting='/')
                ELSE same <= (SELECT count(*) FROM unnest($8) AS waiting WHERE waiting=key) END
            ORDER BY place)
        """;

    internal static async Task QueueAsync(NpgsqlConnection conn, NpgsqlTransaction? tx, SessionRecord session, string platform, string notice, CancellationToken ct, Report report = default)
    {
        await using var cmd = new NpgsqlCommand($$"""
            INSERT INTO chat_completions AS c (session_id,platform,owner,notice,due,turn,reported,failed)
            SELECT $1,$2,$3,$4,now()+interval '3 seconds',$6,ARRAY[md5(COALESCE($6,'') || ' ' || $4)],$10
            WHERE $5 OR EXISTS(SELECT FROM chat_completions WHERE session_id=$1 AND platform=$2 AND owner=$3)
            ON CONFLICT(session_id,platform) DO UPDATE SET due=excluded.due, answered=false, open={{StillOpen}}, turn=COALESCE(excluded.turn, CASE WHEN $7 THEN c.turn END),
                notice=CASE WHEN $7 OR c.turn IS NOT NULL AND $6 IS NOT NULL THEN COALESCE(c.notice || E'\n\n', '') ELSE '' END || $4,
                reported=CASE WHEN $7 OR c.turn IS NOT NULL AND $6 IS NOT NULL THEN COALESCE(c.reported, '{}') ELSE '{}' END || excluded.reported,
                failed=excluded.failed OR c.failed AND c.notice IS NOT NULL AND ($7 OR c.turn IS NOT NULL AND $6 IS NOT NULL)
            WHERE c.owner=$3 AND (NOT c.answered OR $7 AND COALESCE(c.turn=$6, false))
                AND NOT (($7 OR $6 IS NOT NULL) AND excluded.reported[1]=ANY(COALESCE(c.reported, '{}')))
                AND (cardinality(COALESCE(c.open, '{}'))=0 OR cardinality({{StillOpen}})<cardinality(c.open))
            """, conn, tx);
        cmd.Parameters.AddWithValue(session.Id);
        cmd.Parameters.AddWithValue(platform);
        cmd.Parameters.AddWithValue(session.Owner);
        cmd.Parameters.AddWithValue(notice);
        cmd.Parameters.AddWithValue(session.Mode != SessionMode.Interactive);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)report.Turn ?? DBNull.Value);
        cmd.Parameters.AddWithValue(report.Added);
        cmd.Parameters.AddWithValue(report.Waiting ?? []);
        cmd.Parameters.AddWithValue(report.Started ?? []);
        cmd.Parameters.AddWithValue(report.Failed);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    // A hub of the version before writes no mark and leaves one that is there. Without a mark it is a result; the mark goes
    // with its notice, or that hub's next result would pass as a failure.
    public async Task<(string Id, string Owner, string Platform, string Text, bool Failed)?> ClaimAsync(CancellationToken ct)
        // The earlier run is taken first. That is no promise for the order of arrival: another hub can pass a slow send.
        => await TakeAsync("""
            DELETE FROM chat_earlier_results WHERE id = (
                SELECT id FROM chat_earlier_results WHERE due <= now() ORDER BY due, id LIMIT 1 FOR UPDATE SKIP LOCKED)
            RETURNING session_id,owner,platform,notice,failed
            """, ct)
        ?? await TakeAsync("""
            WITH ready AS (
                SELECT session_id,platform,notice,failed FROM chat_completions
                WHERE due <= now() ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE chat_completions c SET answered=cardinality(COALESCE(c.open, '{}'))=0, due=NULL, notice=NULL, failed=NULL
            FROM ready r WHERE c.session_id=r.session_id AND c.platform=r.platform
            RETURNING c.session_id,c.owner,c.platform,r.notice,r.failed
            """, ct);

    private async Task<(string Id, string Owner, string Platform, string Text, bool Failed)?> TakeAsync(string sql, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand(sql);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct)
            ? (reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetString(3), !reader.IsDBNull(4) && reader.GetBoolean(4)) : null;
    }

    public static string Line(string? text)
    {
        var line = text?.Split('\n', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).LastOrDefault() ?? "";
        line = new string(line.Select(c => char.IsControl(c) ? ' ' : c).ToArray());
        return line.Length <= 200 ? line : line[..(char.IsHighSurrogate(line[198]) ? 198 : 199)] + "…";
    }
}

public sealed class ChatCompletionWorker(ChatCompletions store, ISessionStore sessions,
    IEnumerable<INotifier> notifiers, ILogger<ChatCompletionWorker> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var observers = notifiers.OfType<ICompletionObserver>().ToDictionary(o => o.Platform);
        if (observers.Count == 0) return;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (await store.ClaimAsync(stoppingToken) is { } item)
                {
                    if (observers.TryGetValue(item.Platform, out var observer)
                        && await sessions.GetByIdAsync(item.Id, stoppingToken) is { } session && session.Owner == item.Owner)
                        await observer.CompleteAsync(session, item.Text, item.Failed, stoppingToken);
                    continue;
                }
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                log.LogWarning(ex, "Chat completion delivery failed");
            }
            await Task.Delay(1000, stoppingToken);
        }
    }
}
