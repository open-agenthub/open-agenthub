using System.Collections.Concurrent;
using System.Text.Json;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// A decision an agent asked a person to make with <c>decision_request</c>
/// (docs/decision-requests.md): the question, the choices it offered or free text, and — once
/// answered — the answer with who gave it, when and through which surface. The answered row is
/// the audit record; it is kept until its session is deleted.
/// </summary>
public sealed record DecisionRequest
{
    public const string Pending = "pending";
    public const string Answered = "answered";
    /// <summary>Its deadline passed before anybody answered.</summary>
    public const string Expired = "expired";
    /// <summary>The agent withdrew it (decision_cancel), or its session ended.</summary>
    public const string Cancelled = "cancelled";

    public required string Id { get; init; }
    public required string SessionId { get; init; }
    public required string Owner { get; init; }
    public required string Question { get; init; }
    public IReadOnlyList<string> Options { get; init; } = [];
    /// <summary>Whether a typed answer is accepted; always true when there are no options.</summary>
    public bool AllowText { get; init; } = true;
    public string? Context { get; init; }
    public string Urgency { get; init; } = DecisionUrgency.Normal;
    public DateTime? DeadlineAt { get; init; }
    public string Status { get; init; } = Pending;
    public string? Answer { get; init; }
    /// <summary>Index into <see cref="Options"/> when an option was chosen; null for a typed answer.</summary>
    public int? AnswerOption { get; init; }
    public string? AnsweredBy { get; init; }
    /// <summary>"web", "telegram", "slack", …: where the answer was given.</summary>
    public string? AnsweredVia { get; init; }
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    public DateTime? ResolvedAt { get; init; }
    /// <summary>Where the chat relays posted the request, so every copy can be closed with it.</summary>
    public IReadOnlyList<DecisionPrompt> Prompts { get; init; } = [];
    /// <summary>Whether question, options and context are the text for people. False for a row written by a
    /// version that did not know the column; <c>DecisionRequestService.ShownAsync</c> completes it.</summary>
    public bool Prepared { get; init; }
    [System.Text.Json.Serialization.JsonIgnore]
    public string? RequestKey { get; init; }
    [System.Text.Json.Serialization.JsonIgnore]
    public string? ResumeBinding { get; init; }
    public bool IndexOnly { get; init; }
    /// <summary>The session's title when the request was prepared.</summary>
    public string? SessionTitle { get; init; }
    /// <summary>The answer as people read it. <see cref="Answer"/> is the agent's.</summary>
    public string? AnswerShown { get; init; }
    public bool Complete => Prepared && (Answer is null || AnswerShown is not null);

    // A posting replica may still be recording the reference, or may have sent several copies.
    public bool MatchesPrompt(string platform, string channel, string message) =>
        !Prompts.Any(p => p.Platform == platform) ||
        Prompts.Any(p => p.Platform == platform && p.MessageRef == message &&
            (p.Channel == channel || platform == "slack" && Ee.Slack.SlackTarget.IsAlias(p.Channel)));
}

/// <summary>One relay's copy of a request: the platform, its conversation and the message.</summary>
public sealed record DecisionPrompt(string Platform, string Channel, string MessageRef);

public static class DecisionUrgency
{
    public const string Low = "low";
    public const string Normal = "normal";
    public const string High = "high";

    public static bool IsValid(string value) => value is Low or Normal or High;
}

/// <summary>How a pending request was closed.</summary>
public sealed record DecisionResolution(string Status, string? Answer = null, int? AnswerOption = null,
    string? AnsweredBy = null, string? AnsweredVia = null, string? AnswerShown = null)
{
    internal Ee.Sharing.SharedReceipt? Receipt { get; init; }
}

public interface IDecisionRequestStore
{
    Task InitializeAsync(CancellationToken ct = default);
    Task CreateAsync(DecisionRequest request, CancellationToken ct = default);
    Task<DecisionRequest?> GetAsync(string id, CancellationToken ct = default);
    /// <summary>Open requests of the owner's sessions and of <paramref name="sharedSessionIds"/>,
    /// oldest first: the one waiting longest is the one to answer next.</summary>
    Task<IReadOnlyList<DecisionRequest>> ListPendingAsync(string owner, IReadOnlyCollection<string> sharedSessionIds,
        CancellationToken ct = default);
    /// <summary>One session's requests of every state, newest first — its decision history.</summary>
    Task<IReadOnlyList<DecisionRequest>> ListBySessionAsync(string sessionId, int limit, CancellationToken ct = default);
    /// <summary>
    /// Closes a pending request. Null when it was no longer pending: two people, two relays, or an
    /// answer and the deadline can race, and the first one wins on every replica.
    /// </summary>
    Task<DecisionRequest?> ResolveAsync(string id, DecisionResolution resolution, CancellationToken ct = default);
    /// <summary>Closes every pending request whose deadline has passed and returns them.</summary>
    Task<IReadOnlyList<DecisionRequest>> ExpireDueAsync(DateTime now, CancellationToken ct = default);
    Task DeleteBySessionAsync(string sessionId, CancellationToken ct = default);
    /// <summary>Stores the texts for people of a row that has none. Changes nothing on a complete one.</summary>
    Task CompleteAsync(DecisionRequest shown, CancellationToken ct = default);
    /// <summary>Records where a relay posted the request.</summary>
    Task AddPromptAsync(string id, DecisionPrompt prompt, CancellationToken ct = default);
    /// <summary>The request a relay message belongs to — a reply to it is a typed answer.</summary>
    Task<DecisionRequest?> FindByPromptAsync(string platform, string channel, string messageRef, CancellationToken ct = default);
}

/// <summary>
/// Postgres, not memory: the agent polls through one replica while the answer arrives through
/// another — the web app, or a relay's webhook — as with secret and permission requests.
/// </summary>
public sealed class PostgresDecisionRequestStore(IConfiguration cfg) : IDecisionRequestStore
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(cfg);
    private readonly bool _emailsManaged = Ee.Sharing.SharedChatStore.EmailsManaged(cfg);

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS decision_requests (
                id            TEXT PRIMARY KEY,
                session_id    TEXT NOT NULL,
                owner         TEXT NOT NULL,
                question      TEXT NOT NULL,
                options_json  TEXT NOT NULL DEFAULT '[]',
                allow_text    BOOLEAN NOT NULL DEFAULT TRUE,
                context       TEXT,
                urgency       TEXT NOT NULL DEFAULT 'normal',
                deadline_at   TIMESTAMPTZ,
                status        TEXT NOT NULL DEFAULT 'pending',
                answer        TEXT,
                answer_option INT,
                answered_by   TEXT,
                answered_via  TEXT,
                created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
                resolved_at   TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS idx_decision_requests_session ON decision_requests(session_id, status);
            CREATE INDEX IF NOT EXISTS idx_decision_requests_deadline ON decision_requests(deadline_at) WHERE status = 'pending';
            -- On the row rather than in a table of their own: the copies go with the request,
            -- which goes with its session and its owner's account.
            ALTER TABLE decision_requests ADD COLUMN IF NOT EXISTS relay_prompts JSONB NOT NULL DEFAULT '[]';
            -- FALSE for every row an older version writes, also while both versions run.
            ALTER TABLE decision_requests ADD COLUMN IF NOT EXISTS request_key TEXT;
            ALTER TABLE decision_requests ADD COLUMN IF NOT EXISTS resume_binding text;
            ALTER TABLE decision_requests ADD COLUMN IF NOT EXISTS index_only BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE decision_requests ADD COLUMN IF NOT EXISTS prepared BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE decision_requests ADD COLUMN IF NOT EXISTS session_title TEXT;
            ALTER TABLE decision_requests ADD COLUMN IF NOT EXISTS answer_shown TEXT;
            CREATE INDEX IF NOT EXISTS idx_decision_requests_prompts ON decision_requests USING GIN (relay_prompts);
            """;
        await SchemaScript.ApplyAsync(_db, nameof(PostgresDecisionRequestStore), ddl, ct);
    }

    public async Task CreateAsync(DecisionRequest r, CancellationToken ct = default)
    {
        // The session's owner now: the caller read it earlier, and a handover may have moved the session since.
        await using var cmd = _db.CreateCommand("""
            INSERT INTO decision_requests (id, session_id, owner, question, options_json, allow_text, context, urgency,
                deadline_at, status, created_at, prepared, session_title, request_key, index_only, resume_binding)
            VALUES (@id, @session, COALESCE((SELECT s.owner FROM sessions s WHERE s.id = @session FOR SHARE), @owner), @question, @options, @text, @context, @urgency, @deadline, @status, @created, @prepared, @title, @key, @indices, @binding)
            """);
        cmd.Parameters.AddWithValue("id", r.Id);
        cmd.Parameters.AddWithValue("session", r.SessionId);
        cmd.Parameters.AddWithValue("owner", r.Owner);
        cmd.Parameters.AddWithValue("question", r.Question);
        cmd.Parameters.AddWithValue("options", JsonSerializer.Serialize(r.Options));
        cmd.Parameters.AddWithValue("text", r.AllowText);
        cmd.Parameters.AddWithValue("context", (object?)r.Context ?? DBNull.Value);
        cmd.Parameters.AddWithValue("urgency", r.Urgency);
        cmd.Parameters.AddWithValue("deadline", (object?)r.DeadlineAt ?? DBNull.Value);
        cmd.Parameters.AddWithValue("status", r.Status);
        cmd.Parameters.AddWithValue("created", r.CreatedAt);
        cmd.Parameters.AddWithValue("prepared", r.Prepared);
        cmd.Parameters.AddWithValue("key", (object?)r.RequestKey ?? DBNull.Value);
        cmd.Parameters.AddWithValue("indices", r.IndexOnly);
        cmd.Parameters.AddWithValue("binding", NpgsqlTypes.NpgsqlDbType.Text, (object?)r.ResumeBinding ?? DBNull.Value);
        cmd.Parameters.AddWithValue("title", (object?)r.SessionTitle ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<DecisionRequest?> GetAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"{Select} WHERE id = @id");
        cmd.Parameters.AddWithValue("id", id);
        return (await ReadAsync(cmd, ct)).FirstOrDefault();
    }

    public async Task<IReadOnlyList<DecisionRequest>> ListPendingAsync(string owner, IReadOnlyCollection<string> sharedSessionIds,
        CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            {Select} WHERE status = 'pending' AND (owner = @owner OR session_id = ANY(@sessions))
            ORDER BY created_at LIMIT 500
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("sessions", sharedSessionIds.ToArray());
        return await ReadAsync(cmd, ct);
    }

    public async Task<IReadOnlyList<DecisionRequest>> ListBySessionAsync(string sessionId, int limit, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"{Select} WHERE session_id = @session ORDER BY created_at DESC LIMIT @limit");
        cmd.Parameters.AddWithValue("session", sessionId);
        cmd.Parameters.AddWithValue("limit", Math.Clamp(limit, 1, 500));
        return await ReadAsync(cmd, ct);
    }

    public async Task<DecisionRequest?> ResolveAsync(string id, DecisionResolution x, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            UPDATE decision_requests SET status = @status, answer = @answer, answer_shown = @shown, answer_option = @option,
                answered_by = @by, answered_via = @via, resolved_at = now()
            WHERE id = @id AND status = 'pending'
              AND (resume_binding IS NULL OR @status <> 'answered' OR owner = @by)
            {(x.Receipt is null ? "" : Ee.Sharing.SharedChatStore.AnswerCondition(_emailsManaged))}
            RETURNING {Columns}
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("status", x.Status);
        cmd.Parameters.AddWithValue("answer", (object?)x.Answer ?? DBNull.Value);
        cmd.Parameters.AddWithValue("shown", (object?)x.AnswerShown ?? DBNull.Value);
        cmd.Parameters.AddWithValue("option", (object?)x.AnswerOption ?? DBNull.Value);
        cmd.Parameters.AddWithValue("by", (object?)x.AnsweredBy ?? DBNull.Value);
        cmd.Parameters.AddWithValue("via", (object?)x.AnsweredVia ?? DBNull.Value);
        if (x.Receipt is { } receipt)
        {
            cmd.Parameters.AddWithValue("chat", receipt.Target.Chat);
            cmd.Parameters.AddWithValue("message", receipt.Message);
        }
        var resolved = (await ReadAsync(cmd, ct)).FirstOrDefault();
        if (resolved?.Status == DecisionRequest.Answered) await SessionActivity.TryTouchAsync(_db, resolved.SessionId, ct);
        return resolved;
    }

    public async Task<IReadOnlyList<DecisionRequest>> ExpireDueAsync(DateTime now, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            UPDATE decision_requests SET status = 'expired', resolved_at = now()
            WHERE status = 'pending' AND deadline_at IS NOT NULL AND deadline_at <= @now
            RETURNING {Columns}
            """);
        cmd.Parameters.AddWithValue("now", now);
        return await ReadAsync(cmd, ct);
    }

    public async Task DeleteBySessionAsync(string sessionId, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("DELETE FROM decision_requests WHERE session_id = @session");
        cmd.Parameters.AddWithValue("session", sessionId);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task CompleteAsync(DecisionRequest shown, CancellationToken ct = default)
    {
        // An older version may have answered the row since it was read: its answer then has no text here,
        // and the next reader completes it.
        await using var cmd = _db.CreateCommand("""
            UPDATE decision_requests SET question = CASE WHEN prepared THEN question ELSE @question END,
                options_json = CASE WHEN prepared THEN options_json ELSE @options END,
                context = CASE WHEN prepared THEN context ELSE @context END,
                session_title = COALESCE(session_title, @title), answer_shown = COALESCE(answer_shown, @shown), prepared = TRUE
            WHERE id = @id AND (NOT prepared OR answer IS NOT NULL AND answer_shown IS NULL)
            """);
        cmd.Parameters.AddWithValue("id", shown.Id);
        cmd.Parameters.AddWithValue("question", shown.Question);
        cmd.Parameters.AddWithValue("options", JsonSerializer.Serialize(shown.Options));
        foreach (var (name, value) in new[] { ("context", shown.Context), ("title", shown.SessionTitle), ("shown", shown.AnswerShown) })
            cmd.Parameters.AddWithValue(name, NpgsqlTypes.NpgsqlDbType.Text, (object?)value ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private static readonly JsonSerializerOptions PromptJson = new(JsonSerializerDefaults.Web);

    public async Task AddPromptAsync(string id, DecisionPrompt prompt, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE decision_requests SET relay_prompts = relay_prompts || @prompt::jsonb WHERE id = @id");
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("prompt", JsonSerializer.Serialize(new[] { prompt }, PromptJson));
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<DecisionRequest?> FindByPromptAsync(string platform, string channel, string messageRef, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"{Select} WHERE relay_prompts @> @prompt::jsonb LIMIT 1");
        cmd.Parameters.AddWithValue("prompt", JsonSerializer.Serialize(new[] { new DecisionPrompt(platform, channel, messageRef) }, PromptJson));
        return (await ReadAsync(cmd, ct)).FirstOrDefault();
    }

    private const string Columns = "id, session_id, owner, question, options_json, allow_text, context, urgency, deadline_at, "
        + "status, answer, answer_option, answered_by, answered_via, created_at, resolved_at, relay_prompts::text, prepared, session_title, answer_shown, request_key, index_only, resume_binding";
    private const string Select = $"SELECT {Columns} FROM decision_requests";

    private static async Task<IReadOnlyList<DecisionRequest>> ReadAsync(NpgsqlCommand cmd, CancellationToken ct)
    {
        var list = new List<DecisionRequest>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct))
            list.Add(new DecisionRequest
            {
                Id = r.GetString(0),
                SessionId = r.GetString(1),
                Owner = r.GetString(2),
                Question = r.GetString(3),
                Options = JsonSerializer.Deserialize<string[]>(r.GetString(4)) ?? [],
                AllowText = r.GetBoolean(5),
                Context = r.IsDBNull(6) ? null : r.GetString(6),
                Urgency = r.GetString(7),
                DeadlineAt = r.IsDBNull(8) ? null : r.GetDateTime(8),
                Status = r.GetString(9),
                Answer = r.IsDBNull(10) ? null : r.GetString(10),
                AnswerOption = r.IsDBNull(11) ? null : r.GetInt32(11),
                AnsweredBy = r.IsDBNull(12) ? null : r.GetString(12),
                AnsweredVia = r.IsDBNull(13) ? null : r.GetString(13),
                CreatedAt = r.GetDateTime(14),
                ResolvedAt = r.IsDBNull(15) ? null : r.GetDateTime(15),
                Prompts = JsonSerializer.Deserialize<DecisionPrompt[]>(r.GetString(16), PromptJson) ?? [],
                Prepared = r.GetBoolean(17),
                SessionTitle = r.IsDBNull(18) ? null : r.GetString(18),
                AnswerShown = r.IsDBNull(19) ? null : r.GetString(19),
                RequestKey = r.IsDBNull(20) ? null : r.GetString(20),
                IndexOnly = r.GetBoolean(21), ResumeBinding = r.IsDBNull(22) ? null : r.GetString(22)
            });
        return list;
    }
}

/// <summary>For tests and a backend without Postgres.</summary>
public sealed class InMemoryDecisionRequestStore : IDecisionRequestStore
{
    private readonly ConcurrentDictionary<string, DecisionRequest> _items = new();

    public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;

    public Task CreateAsync(DecisionRequest request, CancellationToken ct = default)
    {
        _items[request.Id] = request;
        return Task.CompletedTask;
    }

    public Task<DecisionRequest?> GetAsync(string id, CancellationToken ct = default) =>
        Task.FromResult(_items.GetValueOrDefault(id));

    public Task<IReadOnlyList<DecisionRequest>> ListPendingAsync(string owner, IReadOnlyCollection<string> sharedSessionIds,
        CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyList<DecisionRequest>>(_items.Values
            .Where(r => r.Status == DecisionRequest.Pending && (r.Owner == owner || sharedSessionIds.Contains(r.SessionId)))
            .OrderBy(r => r.CreatedAt).ToList());

    public Task<IReadOnlyList<DecisionRequest>> ListBySessionAsync(string sessionId, int limit, CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyList<DecisionRequest>>(_items.Values.Where(r => r.SessionId == sessionId)
            .OrderByDescending(r => r.CreatedAt).Take(limit).ToList());

    public Task<DecisionRequest?> ResolveAsync(string id, DecisionResolution x, CancellationToken ct = default)
    {
        lock (_items)
        {
            if (!_items.TryGetValue(id, out var current) || current.Status != DecisionRequest.Pending)
                return Task.FromResult<DecisionRequest?>(null);
            var closed = current with
            {
                Status = x.Status, Answer = x.Answer, AnswerShown = x.AnswerShown, AnswerOption = x.AnswerOption,
                AnsweredBy = x.AnsweredBy, AnsweredVia = x.AnsweredVia, ResolvedAt = DateTime.UtcNow
            };
            _items[id] = closed;
            return Task.FromResult<DecisionRequest?>(closed);
        }
    }

    public async Task<IReadOnlyList<DecisionRequest>> ExpireDueAsync(DateTime now, CancellationToken ct = default)
    {
        var due = _items.Values.Where(r => r.Status == DecisionRequest.Pending && r.DeadlineAt <= now).Select(r => r.Id).ToList();
        var closed = await Task.WhenAll(due.Select(id => ResolveAsync(id, new DecisionResolution(DecisionRequest.Expired), ct)));
        return closed.OfType<DecisionRequest>().ToList();
    }

    public Task CompleteAsync(DecisionRequest shown, CancellationToken ct = default)
    {
        lock (_items)
            if (_items.TryGetValue(shown.Id, out var row) && !row.Complete)
                _items[shown.Id] = (row.Prepared ? row : row with { Question = shown.Question, Options = shown.Options, Context = shown.Context, Prepared = true }) with
                { SessionTitle = row.SessionTitle ?? shown.SessionTitle, AnswerShown = row.AnswerShown ?? shown.AnswerShown };
        return Task.CompletedTask;
    }

    public Task DeleteBySessionAsync(string sessionId, CancellationToken ct = default)
    {
        foreach (var id in _items.Values.Where(r => r.SessionId == sessionId).Select(r => r.Id).ToList())
            _items.TryRemove(id, out _);
        return Task.CompletedTask;
    }

    public Task AddPromptAsync(string id, DecisionPrompt prompt, CancellationToken ct = default)
    {
        lock (_items)
            if (_items.TryGetValue(id, out var current)) _items[id] = current with { Prompts = [.. current.Prompts, prompt] };
        return Task.CompletedTask;
    }

    public Task<DecisionRequest?> FindByPromptAsync(string platform, string channel, string messageRef, CancellationToken ct = default) =>
        Task.FromResult(_items.Values.FirstOrDefault(r => r.Prompts.Contains(new DecisionPrompt(platform, channel, messageRef))));
}
