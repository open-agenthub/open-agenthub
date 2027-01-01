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
            ALTER TABLE chat_completions ADD COLUMN IF NOT EXISTS last_notice text;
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

    public async Task BeginAsync(string id, string owner, string platform, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            INSERT INTO chat_completions(session_id, platform, owner) VALUES ($1,$2,$3)
            ON CONFLICT(session_id,platform) DO UPDATE SET owner=$3, answered=false, due=NULL, notice=NULL, last_notice=NULL
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(platform);
        cmd.Parameters.AddWithValue(owner);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task ResetAsync(string id, bool newRun, CancellationToken ct)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        await ResetAsync(conn, null, id, newRun, ct);
    }

    internal static async Task ResetAsync(NpgsqlConnection conn, NpgsqlTransaction? tx, string id, bool newRun, CancellationToken ct)
    {
        // A forwarded prompt arrives after BeginAsync. Preserve its unanswered channels.
        await using var cmd = new NpgsqlCommand("""
            DELETE FROM chat_completions WHERE session_id=$1 AND ($2 OR answered OR due IS NOT NULL)
            """, conn, tx);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(newRun);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task AnsweredAsync(SessionRecord session, string platform, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            INSERT INTO chat_completions(session_id,platform,owner,answered)
            SELECT $1,$2,$3,true WHERE $4 OR EXISTS(
                SELECT FROM chat_completions WHERE session_id=$1 AND platform=$2 AND owner=$3)
            ON CONFLICT(session_id,platform) DO UPDATE SET answered=true, due=NULL, notice=NULL
            """);
        cmd.Parameters.AddWithValue(session.Id);
        cmd.Parameters.AddWithValue(platform);
        cmd.Parameters.AddWithValue(session.Owner);
        cmd.Parameters.AddWithValue(session.Mode != SessionMode.Interactive);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> TrackedAsync(string id, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("SELECT EXISTS(SELECT FROM chat_completions WHERE session_id=$1)");
        cmd.Parameters.AddWithValue(id);
        return (bool)(await cmd.ExecuteScalarAsync(ct))!;
    }

    /// <param name="added">The notice comes on top of one for the same message (#1105): it is sent although that one
    /// was, and joins it while it still waits. Without it a later notice replaces a waiting one and is dropped after it.
    /// The same text as the last one is a repeated report and adds nothing.</param>
    public async Task QueueAsync(SessionRecord session, string platform, string notice, CancellationToken ct, bool added = false)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        await QueueAsync(conn, null, session, platform, notice, ct, added);
    }

    internal static async Task QueueAsync(NpgsqlConnection conn, NpgsqlTransaction? tx, SessionRecord session, string platform, string notice, CancellationToken ct, bool added = false)
    {
        await using var cmd = new NpgsqlCommand("""
            INSERT INTO chat_completions(session_id,platform,owner,notice,due,last_notice)
            SELECT $1,$2,$3,$4,now()+interval '3 seconds',md5($4)
            WHERE $5 OR EXISTS(SELECT FROM chat_completions WHERE session_id=$1 AND platform=$2 AND owner=$3)
            ON CONFLICT(session_id,platform) DO UPDATE SET due=excluded.due, answered=false, last_notice=excluded.last_notice,
                notice=CASE WHEN $6 THEN COALESCE(chat_completions.notice || E'\n\n', '') ELSE '' END || $4
            WHERE (CASE WHEN $6 THEN chat_completions.last_notice IS DISTINCT FROM excluded.last_notice
                ELSE NOT chat_completions.answered END) AND chat_completions.owner=$3
            """, conn, tx);
        cmd.Parameters.AddWithValue(session.Id);
        cmd.Parameters.AddWithValue(platform);
        cmd.Parameters.AddWithValue(session.Owner);
        cmd.Parameters.AddWithValue(notice);
        cmd.Parameters.AddWithValue(session.Mode != SessionMode.Interactive);
        cmd.Parameters.AddWithValue(added);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<(string Id, string Owner, string Platform, string Text)?> ClaimAsync(CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            WITH ready AS (
                SELECT session_id,platform,notice FROM chat_completions
                WHERE due <= now() ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE chat_completions c SET answered=true, due=NULL, notice=NULL
            FROM ready r WHERE c.session_id=r.session_id AND c.platform=r.platform
            RETURNING c.session_id,c.owner,c.platform,r.notice
            """);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct)
            ? (reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetString(3)) : null;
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
                        await observer.CompleteAsync(session, item.Text, stoppingToken);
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
