using System.Security.Cryptography;
using System.Text.Json;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Permissions;

/// <summary>A pending (or resolved) tool-permission request raised by a session.</summary>
public sealed class PermissionRequest
{
    public required string Id { get; init; }
    public required string SessionId { get; init; }
    public required string Owner { get; init; }
    public required string Tool { get; init; }
    public string? Summary { get; init; }
    /// <summary>The MCP server an MCP resource tool names; null for every other tool, whose name
    /// carries its server.</summary>
    public string? McpServer { get; init; }
    /// <summary>SHA-256 of the call's whole input and the start of the pod it was made in. Only a request with
    /// both can be answered by a repeated call (<see cref="PermissionStore.TakeRepeatAsync"/>).</summary>
    public string? InputHash { get; init; }
    public string? Launch { get; init; }
    /// <summary>null = pending; otherwise "allow" | "allowAlways" | "deny" | "expired".</summary>
    public string? Decision { get; set; }
    // Where the chat prompt was posted (platform + conversation + message ref),
    // for updating it once decided/expired.
    public string? Platform { get; set; }
    public string? Channel { get; set; }
    public string? MessageTs { get; set; }

    // A click can arrive before the posting replica has saved the message reference.
    public bool MatchesPrompt(string platform, string? channel, string? message) =>
        !string.IsNullOrEmpty(channel) && !string.IsNullOrEmpty(message) &&
        (Platform is null || Platform == platform) && (MessageTs is null || MessageTs == message) &&
        (Channel is null || Channel == channel ||
            platform == "slack" && MessageTs == message && Ee.Slack.SlackTarget.IsAlias(Channel));

    /// <summary>
    /// The id of a request: random, or derived from the nonce of the hook run that sends it, so its
    /// own repetition is recognised. Session, tool, input and MCP server are part of it: a nonce used
    /// again for anything else must not reach a decision that was made about this request.
    /// </summary>
    public static string IdFor(string sessionId, string? nonce, string tool, string? input, string? server = null) => string.IsNullOrWhiteSpace(nonce)
        ? Guid.NewGuid().ToString("n")[..12]
        : Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(server is null ? new[] { sessionId, nonce, tool, input } : [sessionId, nonce, tool, input, server])))[..12];
}

/// <summary>
/// Cross-replica store for tool-permission requests. The agent's PreToolUse hook polls
/// for a decision here; the Slack interaction handler (possibly on another replica)
/// writes it — hence Postgres rather than in-memory.
/// </summary>
public sealed class PermissionStore
{
    private const string Columns = "id, session_id, owner, tool, summary, decision, channel, message_ts, platform, mcp_server";

    private readonly NpgsqlDataSource _db;
    private readonly ApprovalSharingPolicy? _sharing;

    /// <summary>A store over the hub's database.</summary>
    /// <param name="sharing">Null only in fixtures that hold no sharing policies; the endpoints the
    /// agent reads a decision from check the policy on their own.</param>
    public PermissionStore(IConfiguration cfg, ApprovalSharingPolicy? sharing = null)
    {
        _db = PostgresDataSources.Shared(cfg);
        _sharing = sharing;
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS permission_requests (
                id          TEXT PRIMARY KEY,
                session_id  TEXT NOT NULL,
                owner       TEXT NOT NULL,
                tool        TEXT NOT NULL,
                summary     TEXT,
                decision    TEXT,
                channel     TEXT,
                message_ts  TEXT,
                created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
                decided_at  TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS idx_permreq_created ON permission_requests(created_at);
            ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS platform TEXT;
            ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS mcp_server TEXT;
            -- Who decided: a person, the chat it came from, "session" for an answer in the agent's own
            -- screen, or "interrupted" when the call was gone before anybody answered.
            ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS decided_by TEXT;
            -- A decision that came too late for its call and may answer the same call once more (#1089).
            ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS input_hash TEXT;
            ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS launch TEXT;
            ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS approval_start TEXT;
            ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS repeat_mode TEXT;
            ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS repeat_until TIMESTAMPTZ;
            ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS repeated_by TEXT;
            CREATE INDEX IF NOT EXISTS idx_permreq_repeat ON permission_requests(session_id, input_hash) WHERE repeat_until IS NOT NULL;
            -- Prompt-message lookup for reaction/quote-based deciders (Signal).
            CREATE INDEX IF NOT EXISTS idx_permreq_prompt ON permission_requests(platform, channel, message_ts);
            -- "Allow (don't ask again)" rules: once a tool is always-allowed for a
            -- session, later requests for it are answered without prompting anyone.
            CREATE TABLE IF NOT EXISTS permission_rules (
                session_id  TEXT NOT NULL,
                tool        TEXT NOT NULL,
                created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (session_id, tool)
            );
            """;
        await SchemaScript.ApplyAsync(_db, nameof(PermissionStore), ddl, ct);
        // Keep the table scan outside the ALTER transaction so existing hubs can still answer.
        await using var index = _db.CreateCommand(
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_permreq_pending ON permission_requests(session_id) WHERE decision IS NULL");
        await index.ExecuteNonQueryAsync(ct);
    }

    // Runtime launch headers are optional. The hub knows the start even for older gates.
    private const string CurrentStart = """
        CASE WHEN s.mode = 'Scheduled' THEN CASE WHEN NOT s.run_ended THEN s.run_uid END
             ELSE s.model_launch END
        """;

    /// <summary>Only the presence of a request belongs in a viewer's status.</summary>
    public async Task<HashSet<string>> PendingSessionIdsAsync(string[] ids, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT DISTINCT p.session_id FROM permission_requests p
            JOIN sessions s ON s.id = p.session_id AND s.owner = p.owner
            WHERE p.session_id = ANY($1) AND p.decision IS NULL AND s.status = 'Running'
              AND p.approval_start = NULLIF({CurrentStart}, '')
            """);
        cmd.Parameters.AddWithValue(ids);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var pending = new HashSet<string>();
        while (await reader.ReadAsync(ct)) pending.Add(reader.GetString(0));
        return pending;
    }

    /// <summary>Files the request; false when one with its id exists already.</summary>
    public async Task<bool> CreateAsync(PermissionRequest r, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            $"""
            INSERT INTO permission_requests (id, session_id, owner, tool, summary, mcp_server, input_hash, launch, approval_start)
            VALUES (@id,@s,@o,@t,@sum,@server,@hash,@launch,
                (SELECT {CurrentStart} FROM sessions s WHERE s.id = @s AND s.owner = @o))
            ON CONFLICT (id) DO NOTHING
            """);
        cmd.Parameters.AddWithValue("id", r.Id);
        cmd.Parameters.AddWithValue("s", r.SessionId);
        cmd.Parameters.AddWithValue("o", r.Owner);
        cmd.Parameters.AddWithValue("t", r.Tool);
        cmd.Parameters.AddWithValue("sum", (object?)r.Summary ?? DBNull.Value);
        cmd.Parameters.AddWithValue("server", (object?)r.McpServer ?? DBNull.Value);
        cmd.Parameters.AddWithValue("hash", (object?)r.InputHash ?? DBNull.Value);
        cmd.Parameters.AddWithValue("launch", (object?)r.Launch ?? DBNull.Value);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    /// <summary>Records where the chat prompt was posted (platform + conversation + message ref),
    /// so it can be updated once decided/expired.</summary>
    public async Task SetPromptMessageAsync(string id, string platform, string channel, string messageRef, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE permission_requests SET platform=@p, channel=@c, message_ts=@m WHERE id=@id");
        cmd.Parameters.AddWithValue("p", platform);
        cmd.Parameters.AddWithValue("c", channel);
        cmd.Parameters.AddWithValue("m", messageRef);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    // When a sessionId is given, the query additionally requires the request to belong to
    // that session — the internal endpoints pass it so one session's token cannot touch
    // another session's requests. The Slack click path only has the request id (null).
    public async Task<string?> GetDecisionAsync(string id, string? sessionId = null, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            $"SELECT decision FROM permission_requests WHERE id=@id{SessionFilter(sessionId)}");
        cmd.Parameters.AddWithValue("id", id);
        AddSessionParam(cmd, sessionId);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    /// <summary>Returns the full request row, or null if unknown (or not in the given session).</summary>
    public async Task<PermissionRequest?> GetAsync(string id, string? sessionId = null, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT {Columns}
            FROM permission_requests WHERE id=@id{SessionFilter(sessionId)}
            """);
        cmd.Parameters.AddWithValue("id", id);
        AddSessionParam(cmd, sessionId);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        if (!await r.ReadAsync(ct)) return null;
        return Map(r);
    }

    /// <summary>The request whose chat prompt is the given message (platform + conversation +
    /// message ref), or null. Used by reaction/quote-based deciders (Signal) that only know
    /// which message was reacted to, not the request id.</summary>
    public async Task<PermissionRequest?> GetByPromptMessageAsync(string platform, string channel, string messageRef, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT {Columns}
            FROM permission_requests WHERE platform=@p AND channel=@c AND message_ts=@m
            """);
        cmd.Parameters.AddWithValue("p", platform);
        cmd.Parameters.AddWithValue("c", channel);
        cmd.Parameters.AddWithValue("m", messageRef);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? Map(r) : null;
    }

    /// <summary>Sets the decision if still pending (and, when given, belonging to the session);
    /// returns the request (for updating the chat prompt) or null. An allow of a tool the session's
    /// MCP sharing policy blocks is stored as "deny", so show the returned request's decision,
    /// not the one passed in.</summary>
    public async Task<PermissionRequest?> ResolveAsync(string id, string decision, string? sessionId = null, CancellationToken ct = default,
        string? owner = null, string? by = null)
    {
        // Here and not at each surface: web app, chat buttons, reactions and switching auto-approve on
        // all decide through this method.
        if (decision is "allow" or "allowAlways" && _sharing is not null
            && await GetAsync(id, sessionId, ct) is { } pending && await _sharing.BlocksAsync(pending, ct))
            decision = "deny";
        await using var cmd = _db.CreateCommand($"""
            UPDATE permission_requests SET decision=@d, decided_at=now(), decided_by=@by
            WHERE id=@id AND decision IS NULL{SessionFilter(sessionId)} AND (@owner IS NULL OR owner=@owner)
            RETURNING {Columns}
            """);
        cmd.Parameters.AddWithValue("d", decision);
        cmd.Parameters.AddWithValue("id", id);
        AddSessionParam(cmd, sessionId);
        cmd.Parameters.AddWithValue("owner", NpgsqlTypes.NpgsqlDbType.Text, (object?)owner ?? DBNull.Value);
        cmd.Parameters.AddWithValue("by", NpgsqlTypes.NpgsqlDbType.Text, (object?)by ?? DBNull.Value);
        PermissionRequest? resolved;
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            if (!await r.ReadAsync(ct)) return null;
            resolved = Map(r);
        }
        // "Don't ask again" persists as a session-scoped rule, no matter which
        // surface (Slack, Telegram, Signal, web app) resolved the request.
        if (decision == "deny") await VoidRepeatsAsync(resolved.SessionId, ct);
        if (decision == "allowAlways")
            await AddAlwaysAllowRuleAsync(resolved.SessionId, resolved.Tool, ct);
        if (decision != "expired") await SessionActivity.TryTouchAsync(_db, resolved.SessionId, ct);
        return resolved;
    }

    /// <summary>How long a repeated call may use a decision that came too late for the first one.</summary>
    public static readonly TimeSpan RepeatWindow = TimeSpan.FromMinutes(10);

    /// <summary>
    /// Lets a person's "allow" answer the same call once more (#1089, docs/agent-workspace.md). The question was
    /// open in the agent's own screen because the hub had been away, and the hook closes it so that the call goes
    /// through every check of the project again. Without this the person would be asked a second time.
    /// </summary>
    public async Task<bool> OfferRepeatAsync(string id, SessionRecord session, string? launch, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE permission_requests SET repeat_until=decided_at + @window, repeat_mode=@mode
            WHERE id=@id AND session_id=@s AND owner=@o AND decision='allow' AND input_hash IS NOT NULL
                AND launch=@launch AND repeat_until IS NULL AND decided_at > now() - @window
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("s", session.Id);
        cmd.Parameters.AddWithValue("o", session.Owner);
        cmd.Parameters.AddWithValue("mode", session.Mode.ToString());
        cmd.Parameters.AddWithValue("launch", NpgsqlTypes.NpgsqlDbType.Text, (object?)launch ?? DBNull.Value);
        cmd.Parameters.AddWithValue("window", RepeatWindow);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    /// <summary>
    /// Uses up such a decision for <paramref name="call"/>; false when there is none. One statement, so that two
    /// replicas cannot both use it. The same call may ask again under its own id, because its first answer can be lost.
    /// Who decided and which call used it stay in the row.
    /// </summary>
    public async Task<bool> TakeRepeatAsync(PermissionRequest call, SessionMode mode, CancellationToken ct = default)
    {
        if (call.InputHash is null || call.Launch is null) return false;
        await using var cmd = _db.CreateCommand("""
            UPDATE permission_requests SET repeated_by=@call
            WHERE id = (
                SELECT id FROM permission_requests
                WHERE session_id=@s AND owner=@o AND input_hash=@hash AND launch=@launch AND tool=@tool
                    AND mcp_server IS NOT DISTINCT FROM @server AND repeat_mode=@mode AND decision='allow'
                    AND repeat_until > now() AND (repeated_by IS NULL OR repeated_by=@call)
                ORDER BY repeated_by NULLS LAST, decided_at LIMIT 1 FOR UPDATE SKIP LOCKED)
            """);
        cmd.Parameters.AddWithValue("call", call.Id);
        cmd.Parameters.AddWithValue("s", call.SessionId);
        cmd.Parameters.AddWithValue("o", call.Owner);
        cmd.Parameters.AddWithValue("hash", call.InputHash);
        cmd.Parameters.AddWithValue("launch", call.Launch);
        cmd.Parameters.AddWithValue("tool", call.Tool);
        cmd.Parameters.AddWithValue("server", NpgsqlTypes.NpgsqlDbType.Text, (object?)call.McpServer ?? DBNull.Value);
        cmd.Parameters.AddWithValue("mode", mode.ToString());
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    /// <summary>A later "no" counts more than an earlier "yes": none that is unused, offered or not, is left after it.</summary>
    public async Task VoidRepeatsAsync(string sessionId, CancellationToken ct = default, string? id = null)
    {
        await using var cmd = _db.CreateCommand(
            """
            UPDATE permission_requests SET repeat_until=now()
            WHERE session_id=@s AND decision='allow' AND repeated_by IS NULL AND decided_at > now() - @window
                AND (@id IS NULL OR id=@id)
            """);
        cmd.Parameters.AddWithValue("id", NpgsqlTypes.NpgsqlDbType.Text, (object?)id ?? DBNull.Value);
        cmd.Parameters.AddWithValue("window", RepeatWindow);
        cmd.Parameters.AddWithValue("s", sessionId);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>Always-allow the tool for the rest of the session's lifetime.</summary>
    public async Task AddAlwaysAllowRuleAsync(string sessionId, string tool, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "INSERT INTO permission_rules (session_id, tool) VALUES (@s,@t) ON CONFLICT DO NOTHING");
        cmd.Parameters.AddWithValue("s", sessionId);
        cmd.Parameters.AddWithValue("t", tool);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>True when an "allow always" rule exists for this session + tool.</summary>
    public async Task<bool> IsAlwaysAllowedAsync(string sessionId, string tool, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "SELECT 1 FROM permission_rules WHERE session_id=@s AND tool=@t");
        cmd.Parameters.AddWithValue("s", sessionId);
        cmd.Parameters.AddWithValue("t", tool);
        return await cmd.ExecuteScalarAsync(ct) is not null;
    }

    /// <summary>All still-undecided requests of a session, oldest first — the in-app
    /// approval UI polls this.</summary>
    public async Task<IReadOnlyList<PermissionRequest>> GetPendingRequestsAsync(string sessionId, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT {Columns}
            FROM permission_requests WHERE session_id=@s AND decision IS NULL ORDER BY created_at
            """);
        cmd.Parameters.AddWithValue("s", sessionId);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        var list = new List<PermissionRequest>();
        while (await r.ReadAsync(ct)) list.Add(Map(r));
        return list;
    }

    /// <summary>
    /// Every still-undecided request of the owner's sessions, oldest first, with when it was
    /// asked. The "Needs you" inbox lists them across sessions (#613); the per-session poll above
    /// only reached the session the owner happened to have open.
    /// </summary>
    public async Task<IReadOnlyList<(PermissionRequest Request, DateTime CreatedAt)>> ListPendingForOwnerAsync(string owner,
        CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT {Columns}, created_at
            FROM permission_requests WHERE owner=@o AND decision IS NULL ORDER BY created_at LIMIT 200
            """);
        cmd.Parameters.AddWithValue("o", owner);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        var list = new List<(PermissionRequest, DateTime)>();
        while (await r.ReadAsync(ct)) list.Add((Map(r), r.GetDateTime(10)));
        return list;
    }

    /// <summary>Tool name of the newest still-undecided request of a session, or null.</summary>
    public async Task<string?> GetPendingBySessionAsync(string sessionId, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "SELECT tool FROM permission_requests WHERE session_id=@s AND decision IS NULL ORDER BY created_at DESC LIMIT 1");
        cmd.Parameters.AddWithValue("s", sessionId);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    /// <summary>
    /// Expires all still-pending requests older than <paramref name="olderThan"/> and
    /// returns them (full rows, so the sweeper can defuse their chat prompts). Safety
    /// net for hooks that died without calling the /expire endpoint.
    /// </summary>
    public async Task<IReadOnlyList<PermissionRequest>> ExpireStaleAsync(TimeSpan olderThan, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            UPDATE permission_requests SET decision='expired', decided_at=now()
            WHERE decision IS NULL AND created_at < now() - @age
            RETURNING {Columns}
            """);
        cmd.Parameters.Add(new NpgsqlParameter("age", NpgsqlTypes.NpgsqlDbType.Interval) { Value = olderThan });
        await using var r = await cmd.ExecuteReaderAsync(ct);
        var list = new List<PermissionRequest>();
        while (await r.ReadAsync(ct)) list.Add(Map(r));
        return list;
    }

    private static string SessionFilter(string? sessionId) => sessionId is null ? "" : " AND session_id=@sid";

    private static void AddSessionParam(NpgsqlCommand cmd, string? sessionId)
    {
        if (sessionId is not null) cmd.Parameters.AddWithValue("sid", sessionId);
    }

    private static PermissionRequest Map(NpgsqlDataReader r) => new()
    {
        Id = r.GetString(0), SessionId = r.GetString(1), Owner = r.GetString(2),
        Tool = r.GetString(3), Summary = r.IsDBNull(4) ? null : r.GetString(4),
        Decision = r.IsDBNull(5) ? null : r.GetString(5),
        Channel = r.IsDBNull(6) ? null : r.GetString(6),
        MessageTs = r.IsDBNull(7) ? null : r.GetString(7),
        Platform = r.IsDBNull(8) ? null : r.GetString(8),
        McpServer = r.IsDBNull(9) ? null : r.GetString(9)
    };

    public async Task DeleteAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("DELETE FROM permission_requests WHERE id=@id");
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }
}

/// <summary>
/// Relays a permission request to an out-of-band approver (Slack). Implemented in the
/// enterprise Slack module; returns true if a prompt was actually posted (i.e. the user
/// has a Slack target), false otherwise so the caller falls back to the normal flow.
/// </summary>
public interface IPermissionNotifier
{
    Task<bool> PostAsync(PermissionRequest request, CancellationToken ct = default);
}
