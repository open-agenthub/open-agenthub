using System.Text.Json;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Npgsql;

namespace AgentHub.Api.Admin;

/// <summary>A name the moved item had to take because the target already used its name.</summary>
/// <remarks><see cref="Scope"/> is the project id for a skill (unique per project scope), else empty.</remarks>
public sealed record HandoverRename(string Kind, string Name, string NewName, string Scope = "");

/// <summary>A session of the source owner, as far as the handover needs to know it.</summary>
public sealed record HandoverSession(string Id, string Mode);

/// <summary>
/// What a handover would do in the database right now. <see cref="Moves"/> is what the plan token
/// fixes: an apply whose recount differs was previewed on other data and is refused.
/// </summary>
public sealed record HandoverInventory(
    IReadOnlyDictionary<string, long> Moves,
    IReadOnlyDictionary<string, long> Stays,
    IReadOnlyList<HandoverRename> Renames,
    IReadOnlyList<HandoverSession> Sessions);

/// <summary>One handover as the audit records it. <see cref="State"/> is <c>committed</c> while the
/// cleanup after the database switch (source copies, rebuilt schedules) is outstanding.</summary>
public sealed record HandoverAuditEntry(
    long Id, string Admin, string From, string To, bool Credentials,
    IReadOnlyDictionary<string, long> Counts, IReadOnlyList<string> SessionIds,
    IReadOnlyList<string> ScheduledIds, string State, DateTime CreatedAt, DateTime? CompletedAt);

public sealed record BusySession(string Id, string Title);

/// <summary>Somebody holds the lifecycle lock of these sessions.</summary>
public sealed class HandoverBusyException(IReadOnlyList<BusySession> sessions) : Exception(Describe(sessions))
{
    private const int Named = 3, TitleLength = 60;
    public IReadOnlyList<BusySession> Sessions { get; } = sessions;

    /// <summary>The count and the first few by title: a long list tells nobody more.</summary>
    private static string Describe(IReadOnlyList<BusySession> sessions)
    {
        var names = string.Join(", ", sessions.Take(Named).Select(s => $"“{Short(s)}”"));
        var more = sessions.Count > Named ? $" and {sessions.Count - Named} more" : "";
        return $"{sessions.Count} {(sessions.Count == 1 ? "session is" : "sessions are")} being started, paused or changed right now: {names}{more}. Try again in a moment; if a start was interrupted, this clears by itself within {(int)PostgresSessionStartMarker.Settled.TotalMinutes} minutes.";
    }

    private static string Short(BusySession session)
    {
        var title = string.Join(' ', session.Title.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return title.Length == 0 ? session.Id : title.Length <= TitleLength ? title : title[..TitleLength].TrimEnd() + "…";
    }
}

/// <summary>Answers to the source owner's secret requests are in progress.</summary>
public sealed class HandoverAnswersInProgressException(int answers) : Exception(
    $"{(answers == 1 ? "An answer to a secret request is" : $"{answers} answers to secret requests are")} being delivered or taken back right now. This normally clears within a few minutes; then try again. Nothing was handed over.");

/// <summary>The counts changed between preview and apply.</summary>
public sealed class HandoverStaleException() : Exception("The data changed since the preview. Preview again.");

/// <summary>
/// The database half of handing the API-key owner's data to an OIDC user (docs/apikey-handover.md):
/// counts for the preview, and the switch of every owner column in one transaction together with
/// the audit row. Kubernetes secrets and object storage cannot join a Postgres transaction; the
/// service copies those before and removes the source copies after (OwnerHandoverService).
///
/// The table inventory follows <see cref="AccountPurgeStore"/>: a new per-user table belongs in
/// both. Tables an edition or an older release never created are skipped, because a reference to
/// a missing table fails the whole statement and with it the transaction.
/// </summary>
public sealed class OwnerHandoverStore
{
    public const string ProjectSuffix = " (API key)";
    public const string LibrarySuffix = "-api-key";

    // Inventory keys. The frontend labels them; the docs list what each covers.
    public const string Sessions = "sessions";
    public const string Projects = "projects";
    public const string Skills = "skills";
    public const string McpServers = "mcpServers";
    public const string Webhooks = "webhooks";
    public const string Files = "sessionFiles";
    public const string Usage = "usageRecords";
    public const string Messages = "sessionMessages";
    public const string Requests = "openRequests";
    public const string Shares = "shares";
    public const string ApiTokens = "apiTokens";
    public const string ChatThreads = "chatThreads";
    public const string UsageLimits = "usageLimits";

    private static readonly string[] KnownTables =
    [
        "sessions", "browser_leases", "projects", "project_shares", "skills", "mcp_servers", "webhook_triggers",
        "session_files", "session_executions", "session_usage", "usage_monthly", "session_messages",
        "secret_requests", "decision_requests", "permission_requests", "session_sidebar_order", "ephemeral_api_mcp",
        "session_transfer_tickets", "session_shares", "session_message_choices", "project_message_choices", "shared_chat_receipts", "library_shares", "api_tokens",
        "chat_session_bindings", "chat_messages", "chat_pins", "slack_threads", "usage_limits", "session_interruptions",
    ];

    private readonly NpgsqlDataSource _db;
    private readonly Func<string, CancellationToken, Task>? _beforeStep;

    /// <summary>Creates the store on the shared Postgres pool.</summary>
    /// <param name="beforeStep">Called with the table name before each write of the switch; tests
    /// throw from it to prove that a failure part-way leaves nothing changed.</param>
    public OwnerHandoverStore(IConfiguration cfg, Func<string, CancellationToken, Task>? beforeStep = null)
    {
        _db = PostgresDataSources.Shared(cfg);
        _beforeStep = beforeStep;
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        await SchemaScript.ApplyAsync(_db, nameof(OwnerHandoverStore), """
            CREATE TABLE IF NOT EXISTS owner_handovers (
                id            BIGSERIAL PRIMARY KEY,
                admin         TEXT NOT NULL,
                from_owner    TEXT NOT NULL,
                to_owner      TEXT NOT NULL,
                credentials   BOOLEAN NOT NULL,
                counts        JSONB NOT NULL,
                session_ids   TEXT[] NOT NULL,
                scheduled_ids TEXT[] NOT NULL,
                state         TEXT NOT NULL CHECK (state IN ('committed', 'completed')),
                created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
                completed_at  TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS idx_owner_handovers_pending ON owner_handovers (id) WHERE state = 'committed';
            """, ct);
    }

    public async Task<HandoverInventory> InventoryAsync(string from, string to, CancellationToken ct = default)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        return await InventoryAsync(conn, null, from, to, ct);
    }

    /// <summary>
    /// Closes the gate (<see cref="Services.PostgresSessionExpiryLock.HandoverGateKey"/>) for the rest of the
    /// transaction, so no session is started, paused, edited or deleted until the owner has changed, and
    /// returns the owner's sessions somebody was already doing that with. Those are named, never
    /// waited for; the gate itself is only ever held by others for one statement. In the transaction and
    /// not on a connection of its own: it then lasts exactly as long as the switch can still commit.
    /// </summary>
    private static async Task<IReadOnlyList<BusySession>> CloseGateAsync(NpgsqlConnection conn, NpgsqlTransaction tx, string owner, CancellationToken ct)
    {
        await using (var gate = new NpgsqlCommand($"SELECT pg_advisory_xact_lock({Services.PostgresSessionExpiryLock.HandoverGateKey})", conn, tx))
            await gate.ExecuteNonQueryAsync(ct);
        // Everybody waits at the gate now, up to ten seconds: do not wait longer for a row than that.
        await using (var limit = new NpgsqlCommand("SET LOCAL lock_timeout = '5s'", conn, tx)) await limit.ExecuteNonQueryAsync(ct);
        return await BusyAsync(conn, tx, owner, ct);
    }

    private static async Task<IReadOnlyList<BusySession>> BusyAsync(NpgsqlConnection conn, NpgsqlTransaction? tx, string owner, CancellationToken ct)
    {
        // A browser that is starting or running has its lease in the table; a paused session has none.
        var browsers = (await ExistingTablesAsync(conn, tx, ct, ["browser_leases"])).Count == 0 ? ""
            : " OR EXISTS (SELECT 1 FROM browser_leases b WHERE b.session_id = s.id AND b.phase <> 'Failed')";
        await using var cmd = new NpgsqlCommand("""
            SELECT s.id, s.title FROM sessions s WHERE s.owner = @f AND (hashtextextended(s.id, 1) IN (
                SELECT (l.classid::bigint << 32) | l.objid::bigint FROM pg_locks l
                WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted
                  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()))
              OR s.
            """ + PostgresSessionStartMarker.Unsettled + browsers + """
            ) ORDER BY s.title, s.id
            """, conn, tx);
        cmd.Parameters.AddWithValue("f", owner);
        var busy = new List<BusySession>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) busy.Add(new BusySession(reader.GetString(0), reader.GetString(1)));
        return busy;
    }

    /// <summary>
    /// The state of the owner's sessions, to be passed to <see cref="ApplyAsync"/>. The caller asks the
    /// cluster afterwards whether anything runs, which is too slow to do behind the closed gate. No
    /// start gets past the three together: one that wrote its row after this shows in the row, one
    /// still at work now is found here, and one still at work at the switch is found there.
    /// </summary>
    public async Task<string> ObserveAsync(string from, CancellationToken ct = default)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        var state = await FingerprintAsync(conn, null, from, ct);
        // After the rows, not before: see above.
        var busy = await BusyAsync(conn, null, from, ct);
        return busy.Count == 0 ? state : throw new HandoverBusyException(busy);
    }

    private static async Task<string> FingerprintAsync(NpgsqlConnection conn, NpgsqlTransaction? tx, string owner, CancellationToken ct)
    {
        // updated_at changes with every write of the row, which each start does before its pod.
        await using var cmd = new NpgsqlCommand(
            "SELECT count(*) || ':' || coalesce(md5(string_agg(id || '|' || status || '|' || extract(epoch FROM updated_at) || '|' || coalesce(extract(epoch FROM starting_since)::text, ''), ',' ORDER BY id)), '') FROM sessions WHERE owner = @f", conn, tx);
        cmd.Parameters.AddWithValue("f", owner);
        return (string)(await cmd.ExecuteScalarAsync(ct))!;
    }

    /// <summary>
    /// Refuses, which undoes the switch, while an answer to one of the owner's secret requests is being
    /// delivered or taken back: it works with the owner it began with. Called once the sessions have moved: a
    /// request stored before is seen here, a later one waits for its session's row and gets the new owner. The
    /// rows stay locked, so an answer that then begins finds the new owner on the request and gets no claim.
    /// </summary>
    /// <remarks>Never waits for a request's row. An answer locks it first and then writes the session, which this
    /// transaction holds: they would block each other. A row somebody holds counts as an answer in progress.</remarks>
    private static async Task RefuseAnswersInProgressAsync(NpgsqlConnection conn, NpgsqlTransaction tx, string owner, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("""
            WITH idle AS (SELECT 1 FROM secret_requests WHERE owner = @f AND status = 'pending' FOR UPDATE SKIP LOCKED)
            SELECT (SELECT count(*) FROM secret_requests WHERE owner = @f AND status IN ('pending', 'providing')) - (SELECT count(*) FROM idle)
            """, conn, tx);
        cmd.Parameters.AddWithValue("f", owner);
        var busy = (int)(long)(await cmd.ExecuteScalarAsync(ct))!;
        if (busy > 0) throw new HandoverAnswersInProgressException(busy);
    }

    /// <summary>
    /// Switches every owner column from <paramref name="from"/> to <paramref name="to"/> and records
    /// the audit row, all in one transaction, after checking that the counts are still
    /// <paramref name="expected"/>. Returns the audit entry.
    /// </summary>
    /// <param name="observed">What <see cref="ObserveAsync"/> returned before the caller checked that
    /// nothing runs. Refused when a session was started or changed since.</param>
    /// <param name="beforeCommit">Stops rollback cleanup once the commit outcome could be unknown.</param>
    public async Task<HandoverAuditEntry> ApplyAsync(string admin, string from, string to, bool credentials,
        IReadOnlyDictionary<string, long> expected, CancellationToken ct = default, string? observed = null,
        Action? beforeCommit = null)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        // One handover at a time per instance: two concurrent ones on the same source would each
        // count the full set, and the second would then "move" nothing yet audit the counts.
        await using (var lockCmd = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtext('owner-handover'))", conn, tx))
            await lockCmd.ExecuteNonQueryAsync(ct);

        var inventory = await InventoryAsync(conn, tx, from, to, ct);
        if (!SameCounts(inventory.Moves, expected)) throw new HandoverStaleException();
        var fenced = inventory.Sessions.Select(s => s.Id).ToArray();
        var busy = await CloseGateAsync(conn, tx, from, ct);
        if (busy.Count > 0) throw new HandoverBusyException(busy);
        if (observed is not null && observed != await FingerprintAsync(conn, tx, from, ct)) throw new HandoverStaleException();
        // Counted again: a session may have been created or deleted before its lock was taken.
        inventory = await InventoryAsync(conn, tx, from, to, ct);
        if (!SameCounts(inventory.Moves, expected) || !inventory.Sessions.Select(s => s.Id).ToHashSet().SetEquals(fenced))
            throw new HandoverStaleException();

        var tables = await ExistingTablesAsync(conn, tx, ct);
        var ids = inventory.Sessions.Select(s => s.Id).ToArray();
        var step = new Step(conn, tx, tables, from, to, ids, _beforeStep);

        foreach (var rename in inventory.Renames)
        {
            var (table, scoped) = rename.Kind switch
            {
                Projects => ("projects", ""),
                Skills => ("skills", " AND COALESCE(project_id, '') = @scope"),
                _ => ("mcp_servers", ""),
            };
            await step.RunAsync(table, $"UPDATE {table} SET name = @n WHERE owner = @f AND name = @old{scoped}", c =>
            {
                c.Parameters.AddWithValue("n", rename.NewName);
                c.Parameters.AddWithValue("old", rename.Name);
                c.Parameters.AddWithValue("scope", rename.Scope);
            }, ct);
        }

        await step.RunAsync("browser_leases", "DELETE FROM browser_leases WHERE session_id = ANY(@ids)", ct: ct);

        // Shares that would point the target at its own data now, removed before the owners change.
        await step.RunAsync("project_shares", """
            DELETE FROM project_shares WHERE subject_type = 'user' AND subject = @t
              AND project_id IN (SELECT id FROM projects WHERE owner = @f)
            """, ct: ct);
        await step.RunAsync("session_shares", "DELETE FROM session_shares WHERE recipient_owner = @t AND session_id = ANY(@ids)", ct: ct);
        // Which messages somebody wants is their own choice: the target decides for itself. The copies went to the chats of
        // the source and can no longer be answered.
        await step.RunAsync("session_message_choices", "DELETE FROM session_message_choices WHERE recipient_owner = @f OR (recipient_owner = @t AND session_id = ANY(@ids))", ct: ct);
        await step.RunAsync("project_message_choices", """
            DELETE FROM project_message_choices WHERE recipient_owner = @f
              OR (recipient_owner = @t AND project_id IN (SELECT id FROM projects WHERE owner = @f))
            """, ct: ct);
        await step.RunAsync("shared_chat_receipts", "DELETE FROM shared_chat_receipts WHERE recipient_owner = @f OR (recipient_owner = @t AND session_id = ANY(@ids))", ct: ct);
        await step.RunAsync("library_shares", """
            DELETE FROM library_shares WHERE subject_type = 'user' AND subject = @t AND (
                (item_type = 'skill' AND item_id IN (SELECT id FROM skills WHERE owner = @f)) OR
                (item_type = 'mcp' AND item_id IN (SELECT id FROM mcp_servers WHERE owner = @f)))
            """, ct: ct);
        // Somebody else's data shared with both names: the target keeps its own grant.
        await step.RunAsync("project_shares", """
            DELETE FROM project_shares s WHERE subject_type = 'user' AND subject = @f AND EXISTS (
                SELECT 1 FROM project_shares o WHERE o.project_id = s.project_id AND o.subject_type = 'user' AND o.subject = @t)
            """, ct: ct);
        await step.RunAsync("session_shares", """
            DELETE FROM session_shares s WHERE recipient_owner = @f AND EXISTS (
                SELECT 1 FROM session_shares o WHERE o.session_id = s.session_id AND o.recipient_owner = @t)
            """, ct: ct);
        await step.RunAsync("library_shares", """
            DELETE FROM library_shares s WHERE subject_type = 'user' AND subject = @f AND EXISTS (
                SELECT 1 FROM library_shares o WHERE o.item_type = s.item_type AND o.item_id = s.item_id
                  AND o.subject_type = 'user' AND o.subject = @t)
            """, ct: ct);

        // Each of these has to move exactly what was counted. A row somebody added since would go along
        // unseen, a session even without its schedule being set up again.
        // With a new callback token: a pod of the previous owner that should still turn up can then neither
        // report to the session nor save into it. Every start reads the token from the row.
        // None of them has a pod, or the handover would have been refused. One that says "running" or "starting" all
        // the same has lost it, and the recovery would start it for its new owner, who has not asked for that.
        await step.MoveAsync("sessions", """
            UPDATE sessions SET owner = @t, starting_since = NULL,
                status = CASE WHEN status IN ('Pending', 'Running') AND mode <> 'Scheduled' AND NOT provider_switch_pending THEN 'Paused' ELSE status END,
                callback_token = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
            WHERE owner = @f
            """, inventory.Moves[Sessions], ct: ct);
        await step.RunAsync("session_interruptions", "DELETE FROM session_interruptions WHERE session_id = ANY(@ids) AND state <> 'gave_up'", ct: ct);
        if (tables.Contains("secret_requests"))
        {
            await step.BeforeAsync("answers", ct);
            await RefuseAnswersInProgressAsync(conn, tx, from, ct);
        }
        await step.MoveAsync("projects", "UPDATE projects SET owner = @t WHERE owner = @f", inventory.Moves[Projects], ct: ct);
        await step.RunAsync("project_shares", "UPDATE project_shares SET subject = @t WHERE subject_type = 'user' AND subject = @f", ct: ct);
        await step.MoveAsync("skills", "UPDATE skills SET owner = @t WHERE owner = @f", inventory.Moves[Skills], ct: ct);
        await step.MoveAsync("mcp_servers", "UPDATE mcp_servers SET owner = @t WHERE owner = @f", inventory.Moves[McpServers], ct: ct);
        await step.RunAsync("library_shares", "UPDATE library_shares SET created_by = @t WHERE created_by = @f", ct: ct);
        await step.RunAsync("library_shares", "UPDATE library_shares SET subject = @t WHERE subject_type = 'user' AND subject = @f", ct: ct);
        await step.RunAsync("session_shares", "UPDATE session_shares SET recipient_owner = @t WHERE recipient_owner = @f", ct: ct);
        await step.MoveAsync("webhook_triggers", "UPDATE webhook_triggers SET owner = @t WHERE owner = @f", inventory.Moves[Webhooks], ct: ct);
        await step.RunAsync("secret_requests", "UPDATE secret_requests SET owner = @t WHERE owner = @f", ct: ct);
        await step.RunAsync("decision_requests", "UPDATE decision_requests SET owner = @t WHERE owner = @f", ct: ct);
        await step.RunAsync("permission_requests", "UPDATE permission_requests SET owner = @t WHERE owner = @f", ct: ct);
        await step.RunAsync("session_messages", "UPDATE session_messages SET owner = @t WHERE owner = @f", ct: ct);
        await step.RunAsync("session_messages", "UPDATE session_messages SET from_owner = @t WHERE from_owner = @f", ct: ct);
        await step.RunAsync("session_sidebar_order", "UPDATE session_sidebar_order SET owner = @t WHERE owner = @f", ct: ct);
        await step.RunAsync("ephemeral_api_mcp", "UPDATE ephemeral_api_mcp SET owner = @t WHERE owner = @f", ct: ct);
        await step.RunAsync("session_usage", "UPDATE session_usage SET owner = @t WHERE owner = @f", ct: ct);
        // The month is the key, so the target's own months add up instead of colliding; the
        // monthly budget gate reads this table, and dropping the source's spend would reset it.
        await step.RunAsync("usage_monthly", """
            INSERT INTO usage_monthly (owner, month, cost_usd, estimated_cost_usd, updated_at)
            SELECT @t, month, cost_usd, estimated_cost_usd, now() FROM usage_monthly WHERE owner = @f
            ON CONFLICT (owner, month) DO UPDATE SET
                cost_usd = usage_monthly.cost_usd + EXCLUDED.cost_usd,
                estimated_cost_usd = usage_monthly.estimated_cost_usd + EXCLUDED.estimated_cost_usd,
                updated_at = now()
            """, ct: ct);
        await step.RunAsync("usage_monthly", "DELETE FROM usage_monthly WHERE owner = @f", ct: ct);

        // Object keys that carry the owner. The service copied the objects to the target's
        // prefixes before this transaction; the rows follow here so they never point at a prefix
        // that the cleanup afterwards removes.
        var fromFiles = $"sessions/{Uri.EscapeDataString(from)}/";
        var toFiles = $"sessions/{Uri.EscapeDataString(to)}/";
        await step.MoveAsync("session_files", """
            UPDATE session_files SET owner = @t,
                storage_locator = CASE WHEN starts_with(storage_locator, @pf)
                    THEN @pt || substr(storage_locator, length(@pf) + 1) ELSE storage_locator END
            WHERE owner = @f
            """, inventory.Moves[Files], c => { c.Parameters.AddWithValue("pf", fromFiles); c.Parameters.AddWithValue("pt", toFiles); }, ct);
        var fromKey = $"sessions/{KubernetesSessionService.OwnerKey(from)}/";
        var toKey = $"sessions/{KubernetesSessionService.OwnerKey(to)}/";
        await step.RunAsync("session_executions", """
            UPDATE session_executions SET
                transcript_key = CASE WHEN starts_with(transcript_key, @pf)
                    THEN @pt || substr(transcript_key, length(@pf) + 1) ELSE transcript_key END,
                state_key = CASE WHEN starts_with(state_key, @pf)
                    THEN @pt || substr(state_key, length(@pf) + 1) ELSE state_key END
            WHERE session_id = ANY(@ids)
            """, c => { c.Parameters.AddWithValue("pf", fromKey); c.Parameters.AddWithValue("pt", toKey); }, ct);

        // A take-local ticket is a bearer secret issued to the source; it does not travel.
        await step.RunAsync("session_transfer_tickets", "DELETE FROM session_transfer_tickets WHERE owner = @f", ct: ct);
        // Chat threads belong to the source's linked chat account. Moved with the session, a
        // reply from that account would act on the target's session; the target's next question
        // opens a thread in the target's own chat instead.
        await step.RunAsync("chat_messages", "DELETE FROM chat_messages WHERE session_id = ANY(@ids)", ct: ct);
        await step.RunAsync("chat_pins", "DELETE FROM chat_pins WHERE session_id = ANY(@ids)", ct: ct);
        await step.RunAsync("chat_session_bindings", "DELETE FROM chat_session_bindings WHERE session_id = ANY(@ids)", ct: ct);
        await step.RunAsync("slack_threads", "DELETE FROM slack_threads WHERE session_id = ANY(@ids)", ct: ct);

        var scheduled = inventory.Sessions.Where(s => s.Mode == "Scheduled").Select(s => s.Id).ToArray();
        await step.BeforeAsync("owner_handovers", ct);
        await using var audit = new NpgsqlCommand("""
            INSERT INTO owner_handovers (admin, from_owner, to_owner, credentials, counts, session_ids, scheduled_ids, state)
            VALUES (@a, @f, @t, @c, @counts::jsonb, @ids, @sched, 'committed')
            RETURNING id, created_at
            """, conn, tx);
        audit.Parameters.AddWithValue("a", admin);
        audit.Parameters.AddWithValue("f", from);
        audit.Parameters.AddWithValue("t", to);
        audit.Parameters.AddWithValue("c", credentials);
        audit.Parameters.AddWithValue("counts", JsonSerializer.Serialize(inventory.Moves));
        audit.Parameters.AddWithValue("ids", ids);
        audit.Parameters.AddWithValue("sched", scheduled);
        long id; DateTime at;
        await using (var r = await audit.ExecuteReaderAsync(ct))
        {
            await r.ReadAsync(ct);
            id = r.GetInt64(0); at = r.GetDateTime(1);
        }
        beforeCommit?.Invoke();
        await tx.CommitAsync(ct);
        return new HandoverAuditEntry(id, admin, from, to, credentials, inventory.Moves, ids, scheduled,
            "committed", at, null);
    }

    public async Task<bool> IsPendingAsync(long id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT 1 FROM owner_handovers WHERE id = @id AND state = 'committed'");
        cmd.Parameters.AddWithValue("id", id);
        return await cmd.ExecuteScalarAsync(ct) is not null;
    }

    public async Task CompleteAsync(long id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE owner_handovers SET state = 'completed', completed_at = now() WHERE id = @id AND state = 'committed'");
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>The latest handovers, newest first; with <paramref name="pendingOnly"/> those whose
    /// cleanup is still outstanding.</summary>
    public async Task<IReadOnlyList<HandoverAuditEntry>> ListAsync(int limit, bool pendingOnly = false, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT id, admin, from_owner, to_owner, credentials, counts::text, session_ids, scheduled_ids,
                   state, created_at, completed_at
            FROM owner_handovers {(pendingOnly ? "WHERE state = 'committed'" : "")}
            ORDER BY id DESC LIMIT @l
            """);
        cmd.Parameters.AddWithValue("l", limit);
        var list = new List<HandoverAuditEntry>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct))
            list.Add(new HandoverAuditEntry(r.GetInt64(0), r.GetString(1), r.GetString(2), r.GetString(3),
                r.GetBoolean(4), JsonSerializer.Deserialize<Dictionary<string, long>>(r.GetString(5)) ?? new(),
                r.GetFieldValue<string[]>(6), r.GetFieldValue<string[]>(7), r.GetString(8),
                r.GetDateTime(9), r.IsDBNull(10) ? null : r.GetDateTime(10)));
        return list;
    }

    private static bool SameCounts(IReadOnlyDictionary<string, long> a, IReadOnlyDictionary<string, long> b) =>
        a.Count == b.Count && a.All(kv => b.TryGetValue(kv.Key, out var v) && v == kv.Value);

    private static async Task<HandoverInventory> InventoryAsync(NpgsqlConnection conn, NpgsqlTransaction? tx,
        string from, string to, CancellationToken ct)
    {
        var tables = await ExistingTablesAsync(conn, tx, ct);
        async Task<long> Count(string table, string sql)
        {
            if (!tables.Contains(table)) return 0;
            await using var cmd = new NpgsqlCommand(sql, conn, tx);
            cmd.Parameters.AddWithValue("f", from);
            cmd.Parameters.AddWithValue("t", to);
            return Convert.ToInt64(await cmd.ExecuteScalarAsync(ct));
        }

        var sessions = new List<HandoverSession>();
        if (tables.Contains("sessions"))
        {
            await using var cmd = new NpgsqlCommand("SELECT id, mode FROM sessions WHERE owner = @f ORDER BY id", conn, tx);
            cmd.Parameters.AddWithValue("f", from);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) sessions.Add(new HandoverSession(r.GetString(0), r.GetString(1)));
        }

        var moves = new Dictionary<string, long>
        {
            [Sessions] = sessions.Count,
            [Projects] = await Count("projects", "SELECT count(*) FROM projects WHERE owner = @f"),
            [Skills] = await Count("skills", "SELECT count(*) FROM skills WHERE owner = @f"),
            [McpServers] = await Count("mcp_servers", "SELECT count(*) FROM mcp_servers WHERE owner = @f"),
            [Webhooks] = await Count("webhook_triggers", "SELECT count(*) FROM webhook_triggers WHERE owner = @f"),
            [Files] = await Count("session_files", "SELECT count(*) FROM session_files WHERE owner = @f"),
            [Usage] = await Count("session_usage", "SELECT count(*) FROM session_usage WHERE owner = @f")
                + await Count("usage_monthly", "SELECT count(*) FROM usage_monthly WHERE owner = @f"),
            [Messages] = await Count("session_messages", "SELECT count(*) FROM session_messages WHERE owner = @f OR from_owner = @f"),
            [Requests] = await Count("secret_requests", "SELECT count(*) FROM secret_requests WHERE owner = @f")
                + await Count("decision_requests", "SELECT count(*) FROM decision_requests WHERE owner = @f")
                + await Count("permission_requests", "SELECT count(*) FROM permission_requests WHERE owner = @f"),
            [Shares] = await Count("project_shares", "SELECT count(*) FROM project_shares WHERE subject_type = 'user' AND subject = @f")
                + await Count("session_shares", "SELECT count(*) FROM session_shares WHERE recipient_owner = @f")
                + await Count("library_shares", "SELECT count(*) FROM library_shares WHERE created_by = @f OR (subject_type = 'user' AND subject = @f)"),
        };
        var ids = sessions.Select(s => s.Id).ToArray();
        var stays = new Dictionary<string, long>
        {
            [ApiTokens] = await Count("api_tokens", "SELECT count(*) FROM api_tokens WHERE owner = @f"),
            [UsageLimits] = await Count("usage_limits", "SELECT count(*) FROM usage_limits WHERE scope = 'user' AND target = @f"),
        };
        long chats = 0;
        foreach (var table in new[] { "chat_session_bindings", "slack_threads" }.Where(tables.Contains))
        {
            await using var cmd = new NpgsqlCommand($"SELECT count(*) FROM {table} WHERE session_id = ANY(@ids)", conn, tx);
            cmd.Parameters.AddWithValue("ids", ids);
            chats += Convert.ToInt64(await cmd.ExecuteScalarAsync(ct));
        }
        stays[ChatThreads] = chats;

        var renames = new List<HandoverRename>();
        if (tables.Contains("projects"))
            renames.AddRange(await RenamesAsync(conn, tx, Projects, "projects", from, to,
                (name, n) => Suffixed(name, n == 1 ? ProjectSuffix : $" (API key {n})", int.MaxValue), ignoreCase: true, ct));
        if (tables.Contains("skills"))
            renames.AddRange(await RenamesAsync(conn, tx, Skills, "skills", from, to,
                (name, n) => Suffixed(name, n == 1 ? LibrarySuffix : $"{LibrarySuffix}-{n}", Library.LibraryValidation.MaxNameLength),
                ignoreCase: false, ct));
        if (tables.Contains("mcp_servers"))
            renames.AddRange(await RenamesAsync(conn, tx, McpServers, "mcp_servers", from, to,
                (name, n) => Suffixed(name, n == 1 ? LibrarySuffix : $"{LibrarySuffix}-{n}", Library.LibraryValidation.MaxNameLength),
                ignoreCase: true, ct));
        return new HandoverInventory(moves, stays, renames, sessions);
    }

    /// <summary>
    /// The source's names that the target already uses within the same uniqueness scope, each with
    /// the first suffixed name free on both sides, compared the way the table's unique index does
    /// (case-insensitive for projects and MCP servers, per project scope for skills).
    /// </summary>
    private static async Task<List<HandoverRename>> RenamesAsync(NpgsqlConnection conn, NpgsqlTransaction? tx,
        string kind, string table, string from, string to, Func<string, int, string> rename,
        bool ignoreCase, CancellationToken ct)
    {
        var withScope = table == "skills";
        var rows = new List<(string Owner, string Name, string Scope)>();
        await using (var cmd = new NpgsqlCommand(
            $"SELECT owner, name, {(withScope ? "COALESCE(project_id, '')" : "''")} FROM {table} WHERE owner = @f OR owner = @t ORDER BY name",
            conn, tx))
        {
            cmd.Parameters.AddWithValue("f", from);
            cmd.Parameters.AddWithValue("t", to);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) rows.Add((r.GetString(0), r.GetString(1), r.GetString(2)));
        }
        string Key(string scope, string name) => scope + "/" + (ignoreCase ? name.ToLowerInvariant() : name);
        var taken = rows.Select(x => Key(x.Scope, x.Name)).ToHashSet(StringComparer.Ordinal);
        var targetNames = rows.Where(x => x.Owner == to).Select(x => Key(x.Scope, x.Name)).ToHashSet(StringComparer.Ordinal);
        var result = new List<HandoverRename>();
        foreach (var row in rows.Where(x => x.Owner == from && targetNames.Contains(Key(x.Scope, x.Name))))
        {
            string candidate;
            var n = 1;
            do candidate = rename(row.Name, n++); while (taken.Contains(Key(row.Scope, candidate)));
            taken.Add(Key(row.Scope, candidate));
            result.Add(new HandoverRename(kind, row.Name, candidate, row.Scope));
        }
        return result;
    }

    private static string Suffixed(string name, string suffix, int max) =>
        name.Length + suffix.Length <= max ? name + suffix : name[..(max - suffix.Length)].TrimEnd('-') + suffix;

    private static async Task<HashSet<string>> ExistingTablesAsync(NpgsqlConnection conn, NpgsqlTransaction? tx, CancellationToken ct, string[]? names = null)
    {
        await using var cmd = new NpgsqlCommand("SELECT t FROM unnest(@names) AS t WHERE to_regclass(t) IS NOT NULL", conn, tx);
        cmd.Parameters.AddWithValue("names", names ?? KnownTables);
        var set = new HashSet<string>(StringComparer.Ordinal);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) set.Add(r.GetString(0));
        return set;
    }

    /// <summary>One guarded write inside the transaction. @f, @t and @ids are always bound.</summary>
    private sealed class Step(NpgsqlConnection conn, NpgsqlTransaction tx, HashSet<string> tables,
        string from, string to, string[] ids, Func<string, CancellationToken, Task>? before)
    {
        public async Task BeforeAsync(string table, CancellationToken ct)
        {
            if (before is not null) await before(table, ct);
        }

        /// <summary>Runs the update and refuses, which undoes everything, unless it moved <paramref name="expected"/> rows.</summary>
        public async Task MoveAsync(string table, string sql, long expected, Action<NpgsqlCommand>? bind = null, CancellationToken ct = default)
        {
            if (await RunAsync(table, sql, bind, ct) is { } moved && moved != expected) throw new HandoverStaleException();
        }

        /// <summary>The rows it touched, or null when the table does not exist.</summary>
        public async Task<int?> RunAsync(string table, string sql, Action<NpgsqlCommand>? bind = null, CancellationToken ct = default)
        {
            if (!tables.Contains(table)) return null;
            await BeforeAsync(table, ct);
            await using var cmd = new NpgsqlCommand(sql, conn, tx);
            cmd.Parameters.AddWithValue("f", from);
            cmd.Parameters.AddWithValue("t", to);
            cmd.Parameters.AddWithValue("ids", ids);
            bind?.Invoke(cmd);
            return await cmd.ExecuteNonQueryAsync(ct);
        }
    }
}
