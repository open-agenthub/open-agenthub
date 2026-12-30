using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// A message/task one project agent sent to another. <see cref="FromSessionId"/> is null
/// for messages sent from outside a session (remote API token, the owner in the web app).
/// <see cref="DeliveredAt"/> is set when the message reached the agent — taken from the inbox,
/// written into its terminal or chat, or handed to its Claude Code mod — and
/// <see cref="DeliveredVia"/> says which (<see cref="MessageDeliveryVia"/>).
/// </summary>
public sealed class SessionMessageRecord
{
    public required string Id { get; init; }
    public string? ProjectId { get; init; }
    public string? FromSessionId { get; init; }
    public required string ToSessionId { get; init; }
    /// <summary>Recipient owner, so owner-bound history includes shared-session messages.</summary>
    public required string Owner { get; init; }
    public string? FromOwner { get; init; }
    public string? FromTitle { get; init; }
    public required string Body { get; init; }
    /// <summary>Pushed straight into the running agent instead of waiting for its inbox poll.</summary>
    public bool Priority { get; init; }
    /// <summary>Stops the agent's current work before the message is delivered. Implies priority.</summary>
    public bool Interrupt { get; init; }
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    public DateTime? DeliveredAt { get; set; }
    public string? DeliveredVia { get; set; }
}

public interface ISessionMessageStore
{
    Task InitializeAsync(CancellationToken ct = default);
    Task AddAsync(SessionMessageRecord message, CancellationToken ct = default);
    /// <summary>Atomically marks up to <paramref name="limit"/> undelivered messages of the
    /// session as delivered and returns them (oldest first). <paramref name="via"/> is
    /// <see cref="MessageDeliveryVia.Inbox"/> for <c>agent_inbox</c> and
    /// <see cref="MessageDeliveryVia.NextTurn"/> when the pod takes them to hand over as a turn.</summary>
    Task<IReadOnlyList<SessionMessageRecord>> TakeUndeliveredAsync(string toSessionId, int limit, string via,
        CancellationToken ct = default);
    // Shared senders and refused priority pushes remain explicit inbox reads on Claude.
    Task<IReadOnlyList<SessionMessageRecord>> TakePlainAsync(string toSessionId, int limit, CancellationToken ct)
        => throw new NotSupportedException();
    /// <summary>Read-only pending snapshot; release uses the acknowledged push path before marking delivery.</summary>
    Task<IReadOnlyList<SessionMessageRecord>> ReadUndeliveredAsync(string toSessionId, int limit, CancellationToken ct = default)
        => throw new NotSupportedException();
    /// <summary>Recent messages of the session (newest first), delivered or not — read-only view for the UI.</summary>
    Task<IReadOnlyList<SessionMessageRecord>> ListRecentAsync(string toSessionId, int limit, CancellationToken ct = default);
    const int QueuePageSize = 200;
    Task<(IReadOnlyList<SessionMessageRecord> Rows, long Total)> ListWaitingAsync(
        string owner, string id, int offset, CancellationToken ct) => throw new NotSupportedException();
    async Task<SessionMessageRecord?> FindMessageAsync(string owner, string id, string messageId, CancellationToken ct)
        => (await ListRecentAsync(id, int.MaxValue, ct)).FirstOrDefault(m => m.Owner == owner && m.Id == messageId);

    async Task<MessageDelivery> DeliverPendingAsync(SessionMessageRecord message,
        Func<CancellationToken, Task<MessageDelivery>> send, CancellationToken ct)
    {
        var result = await send(ct);
        if (result.Via is MessageDeliveryVia.Injected or MessageDeliveryVia.Mod)
            await MarkDeliveredAsync(message.Id, result.Via, ct);
        return result;
    }

    /// <summary>Owner-bound history uses a timestamp/id keyset so new arrivals do not shift later pages.</summary>
    Task<IReadOnlyList<SessionMessageRecord>> ListPageAsync(string owner, string toSessionId,
        MessagePageCursor? before, int limit, CancellationToken ct = default)
        => throw new NotSupportedException();
    /// <summary>Marks one message delivered by a push (<see cref="MessageDeliveryVia.Injected"/> or
    /// <see cref="MessageDeliveryVia.Mod"/>), so the inbox never hands it out a second time.
    /// A message the inbox already took keeps its first delivery.</summary>
    Task MarkDeliveredAsync(string id, string via, CancellationToken ct = default);
}

public sealed class PostgresSessionMessageStore : ISessionMessageStore
{
    private readonly NpgsqlDataSource _db;

    public PostgresSessionMessageStore(IConfiguration cfg)
    {
        _db = PostgresDataSources.Shared(cfg);
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS session_messages (
                id              TEXT PRIMARY KEY,
                project_id      TEXT,
                from_session_id TEXT,
                to_session_id   TEXT NOT NULL,
                owner           TEXT NOT NULL,
                body            TEXT NOT NULL,
                created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
                delivered_at    TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS idx_session_messages_inbox
                ON session_messages(to_session_id, delivered_at);
            CREATE INDEX IF NOT EXISTS idx_session_messages_history
                ON session_messages(owner, to_session_id, created_at DESC, id COLLATE "C" DESC);
            ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS push_claim UUID;
            ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS claimed_until TIMESTAMPTZ;
            ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS priority BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS interrupt BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS delivered_via TEXT;
            ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS from_owner TEXT;
            ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS from_title TEXT;
            CREATE TABLE IF NOT EXISTS cross_owner_message_audit (
                message_id TEXT PRIMARY KEY,
                sender_owner TEXT NOT NULL,
                sender_session_id TEXT,
                recipient_owner TEXT NOT NULL,
                recipient_session_id TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL
            );
            """;
        await SchemaScript.ApplyAsync(_db, nameof(PostgresSessionMessageStore),
            ddl + "ALTER TABLE cross_owner_message_audit ALTER COLUMN sender_session_id DROP NOT NULL;", ct);
    }

    public async Task AddAsync(SessionMessageRecord m, CancellationToken ct = default)
    {
        // One statement makes an audit failure roll back the message instead of delivering unaudited work.
        const string sql = """
            WITH inserted AS (
                INSERT INTO session_messages (id, project_id, from_session_id, to_session_id, owner, body, created_at, delivered_at, priority, interrupt, delivered_via, from_owner, from_title)
                VALUES (@id, @project, @from, @to, @owner, @body, @created, @delivered, @priority, @interrupt, @via, @from_owner, @from_title)
                RETURNING *
            )
            INSERT INTO cross_owner_message_audit
                (message_id, sender_owner, sender_session_id, recipient_owner, recipient_session_id, created_at)
            SELECT id, from_owner, from_session_id, owner, to_session_id, created_at
            FROM inserted WHERE from_owner IS NOT NULL;
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("id", m.Id);
        cmd.Parameters.AddWithValue("project", (object?)m.ProjectId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("from", (object?)m.FromSessionId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("to", m.ToSessionId);
        cmd.Parameters.AddWithValue("owner", m.Owner);
        cmd.Parameters.AddWithValue("body", m.Body);
        cmd.Parameters.AddWithValue("from_owner", (object?)m.FromOwner ?? DBNull.Value);
        cmd.Parameters.AddWithValue("from_title", (object?)m.FromTitle ?? DBNull.Value);
        cmd.Parameters.AddWithValue("created", m.CreatedAt);
        cmd.Parameters.AddWithValue("delivered", (object?)m.DeliveredAt ?? DBNull.Value);
        cmd.Parameters.AddWithValue("priority", m.Priority);
        cmd.Parameters.AddWithValue("interrupt", m.Interrupt);
        cmd.Parameters.AddWithValue("via", (object?)m.DeliveredVia ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public Task<IReadOnlyList<SessionMessageRecord>> TakeUndeliveredAsync(string toSessionId, int limit, string via,
        CancellationToken ct = default) => TakeAsync(toSessionId, limit, via, false, ct);

    public Task<IReadOnlyList<SessionMessageRecord>> TakePlainAsync(string toSessionId, int limit, CancellationToken ct)
        => TakeAsync(toSessionId, limit, MessageDeliveryVia.NextTurn, true, ct);

    private async Task<IReadOnlyList<SessionMessageRecord>> TakeAsync(string toSessionId, int limit, string via,
        bool plainOnly, CancellationToken ct)
    {
        const string sql = $"""
            UPDATE session_messages SET delivered_at = now(), delivered_via = @via
            WHERE id IN (
                SELECT id FROM session_messages
                WHERE to_session_id = @to AND delivered_at IS NULL
                  AND (NOT @plain OR (NOT priority AND from_owner IS NULL))
                  AND (claimed_until IS NULL OR claimed_until <= now())
                ORDER BY created_at, id
                LIMIT @limit
                FOR UPDATE SKIP LOCKED
            )
            RETURNING {Columns};
            """;
        for (var attempt = 0; ; attempt++)
        {
            await using (var cmd = _db.CreateCommand(sql))
            {
                cmd.Parameters.AddWithValue("to", toSessionId);
                cmd.Parameters.AddWithValue("limit", limit);
                cmd.Parameters.AddWithValue("via", via);
                cmd.Parameters.AddWithValue("plain", plainOnly);
                var taken = await ReadAllAsync(cmd, ct);
                if (taken.Count > 0 || via != MessageDeliveryVia.NextTurn || attempt >= 10)
                    return taken.OrderBy(m => m.CreatedAt).ToList();
            }

            // An idle runtime can make its only take before the next-turn reply releases
            // the claim. Include rows just released between queries. Never hold a pooled
            // connection during the wait or delay an empty inbox with no pending rows.
            await using (var pending = _db.CreateCommand(
                "SELECT EXISTS(SELECT 1 FROM session_messages WHERE to_session_id=@to AND delivered_at IS NULL " +
                "AND (NOT @plain OR (NOT priority AND from_owner IS NULL)))"))
            {
                pending.Parameters.AddWithValue("to", toSessionId);
                pending.Parameters.AddWithValue("plain", plainOnly);
                if (await pending.ExecuteScalarAsync(ct) is not true) return [];
            }
            await Task.Delay(100, ct);
        }
    }

    public async Task<IReadOnlyList<SessionMessageRecord>> ReadUndeliveredAsync(string toSessionId, int limit, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"SELECT {Columns} FROM session_messages WHERE to_session_id=@to AND delivered_at IS NULL ORDER BY created_at,id LIMIT @limit");
        cmd.Parameters.AddWithValue("to", toSessionId);
        cmd.Parameters.AddWithValue("limit", Math.Clamp(limit, 1, AgentMessaging.InboxBatchLimit));
        return await ReadAllAsync(cmd, ct);
    }

    public async Task<IReadOnlyList<SessionMessageRecord>> ListRecentAsync(string toSessionId, int limit, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            $"SELECT {Columns} FROM session_messages WHERE to_session_id = @to ORDER BY created_at DESC LIMIT @limit");
        cmd.Parameters.AddWithValue("to", toSessionId);
        cmd.Parameters.AddWithValue("limit", limit);
        return await ReadAllAsync(cmd, ct);
    }

    public async Task<(IReadOnlyList<SessionMessageRecord> Rows, long Total)> ListWaitingAsync(
        string owner, string id, int offset, CancellationToken ct)
    {
        // Count only the keys. A window over full message bodies can spool the entire backlog.
        await using var cmd = _db.CreateCommand($"""
            SELECT count(*) FROM session_messages
            WHERE owner=@owner AND to_session_id=@to AND delivered_at IS NULL;
            SELECT {Columns} FROM session_messages
            WHERE owner=@owner AND to_session_id=@to AND delivered_at IS NULL
            ORDER BY created_at,id LIMIT @limit OFFSET @offset
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("to", id);
        cmd.Parameters.AddWithValue("limit", ISessionMessageStore.QueuePageSize);
        cmd.Parameters.AddWithValue("offset", offset);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        await reader.ReadAsync(ct);
        var total = reader.GetInt64(0);
        await reader.NextResultAsync(ct);
        return (await ReadRowsAsync(reader, ct), total);
    }

    public async Task<SessionMessageRecord?> FindMessageAsync(string owner, string id, string messageId, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT {Columns} FROM session_messages WHERE owner=@owner AND to_session_id=@to AND id=@id
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("to", id);
        cmd.Parameters.AddWithValue("id", messageId);
        return (await ReadAllAsync(cmd, ct)).SingleOrDefault();
    }

    public async Task<MessageDelivery> DeliverPendingAsync(SessionMessageRecord message,
        Func<CancellationToken, Task<MessageDelivery>> send, CancellationToken ct)
    {
        // A competing tab, turn hook or replica must see the claim before we contact the pod.
        // Return the connection immediately so busy agents cannot starve their own callbacks.
        var claimId = Guid.NewGuid();
        await using (var claim = _db.CreateCommand("""
            UPDATE session_messages SET push_claim=@claim, claimed_until=now()+interval '60 seconds'
            WHERE id=@id AND owner=@owner AND to_session_id=@to AND delivered_at IS NULL
              AND (claimed_until IS NULL OR claimed_until <= now())
            """))
        {
            claim.Parameters.AddWithValue("id", message.Id);
            claim.Parameters.AddWithValue("owner", message.Owner);
            claim.Parameters.AddWithValue("to", message.ToSessionId);
            claim.Parameters.AddWithValue("claim", claimId);
            if (await claim.ExecuteNonQueryAsync(ct) == 0)
                return new MessageDelivery(MessageDeliveryVia.Inbox, "delivery_changed");
        }

        // A disconnected tab must not discard an acknowledgement. Start the completion
        // deadline after the pod answers. A crashed replica's claim expires independently.
        using var request = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var result = await send(request.Token);
        var accepted = result.Via is MessageDeliveryVia.Injected or MessageDeliveryVia.Mod;
        using var completion = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await using var finish = _db.CreateCommand("""
            UPDATE session_messages SET push_claim=NULL, claimed_until=NULL,
                delivered_at=CASE WHEN @accepted THEN now() END,
                delivered_via=CASE WHEN @accepted THEN @via END
            WHERE id=@id AND push_claim=@claim AND delivered_at IS NULL
            """);
        finish.Parameters.AddWithValue("id", message.Id);
        finish.Parameters.AddWithValue("claim", claimId);
        finish.Parameters.AddWithValue("accepted", accepted);
        finish.Parameters.AddWithValue("via", result.Via);
        if (await finish.ExecuteNonQueryAsync(completion.Token) == 0)
            return new MessageDelivery(MessageDeliveryVia.Inbox, "delivery_changed");
        return result;
    }

    public async Task<IReadOnlyList<SessionMessageRecord>> ListPageAsync(
        string owner, string toSessionId, MessagePageCursor? before, int limit, CancellationToken ct = default)
    {
        // A timestamp alone loses messages created together; the id breaks ties, and keyset
        // paging keeps newly arriving messages from shifting the next page underneath a reader.
        await using var cmd = _db.CreateCommand($"""
            SELECT {Columns} FROM session_messages
            WHERE owner = @owner AND to_session_id = @to
              {(before is null ? "" : "AND (created_at, id COLLATE \"C\") < (@created, @id COLLATE \"C\")")}
            ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT @limit
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("to", toSessionId);
        cmd.Parameters.AddWithValue("limit", limit);
        if (before is not null)
        {
            cmd.Parameters.AddWithValue("created", before.CreatedAt);
            cmd.Parameters.AddWithValue("id", before.Id);
        }
        return await ReadAllAsync(cmd, ct);
    }

    public async Task MarkDeliveredAsync(string id, string via, CancellationToken ct = default)
    {
        // The inbox poll and a push can race for the same row; whoever wins keeps the row, so
        // the sender is told about the delivery that actually happened rather than the last writer.
        await using var cmd = _db.CreateCommand(
            "UPDATE session_messages SET delivered_at = now(), delivered_via = @via WHERE id = @id AND delivered_at IS NULL");
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("via", via);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    // ---- helpers ----
    private const string Columns = "id, project_id, from_session_id, to_session_id, owner, body, created_at, delivered_at, priority, interrupt, delivered_via, from_owner, from_title";

    private static async Task<List<SessionMessageRecord>> ReadAllAsync(NpgsqlCommand cmd, CancellationToken ct)
    {
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await ReadRowsAsync(r, ct);
    }

    private static async Task<List<SessionMessageRecord>> ReadRowsAsync(NpgsqlDataReader r, CancellationToken ct)
    {
        var list = new List<SessionMessageRecord>();
        while (await r.ReadAsync(ct))
        {
            list.Add(new SessionMessageRecord
            {
                Id = r.GetString(0),
                ProjectId = r.IsDBNull(1) ? null : r.GetString(1),
                FromSessionId = r.IsDBNull(2) ? null : r.GetString(2),
                ToSessionId = r.GetString(3),
                Owner = r.GetString(4),
                Body = r.GetString(5),
                CreatedAt = r.GetDateTime(6),
                DeliveredAt = r.IsDBNull(7) ? null : r.GetDateTime(7),
                Priority = r.GetBoolean(8),
                Interrupt = r.GetBoolean(9),
                DeliveredVia = r.IsDBNull(10) ? null : r.GetString(10),
                FromOwner = r.IsDBNull(11) ? null : r.GetString(11),
                FromTitle = r.IsDBNull(12) ? null : r.GetString(12)
            });
        }
        return list;
    }
}
