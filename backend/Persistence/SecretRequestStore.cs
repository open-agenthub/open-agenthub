using System.Collections.Concurrent;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// An agent's request for a secret it does not have (docs/session-secrets.md): a name, the wanted
/// delivery and what it is for — never a value, which a person types in the web app.
/// </summary>
public sealed record SecretRequest
{
    public const string Pending = "pending";
    /// <summary>Somebody's answer is being stored and delivered; nobody else can answer, refuse or
    /// expire the request meanwhile. Shown outside as pending.</summary>
    public const string Providing = "providing";
    public const string Provided = "provided";
    public const string Refused = "refused";
    public const string Expired = "expired";

    public required string Id { get; init; }
    public required string SessionId { get; init; }
    public required string Owner { get; init; }
    public required string Name { get; init; }
    public required string Delivery { get; init; }
    public string? Purpose { get; init; }
    /// <summary>For the browser delivery: the exact https origin the agent asks for. A person confirms it.</summary>
    public string? Site { get; init; }
    public string Status { get; init; } = Pending;
    /// <summary>The stored secret it was answered with; set once provided.</summary>
    public string? SecretId { get; init; }
    /// <summary>Who provided or refused it: the owner or a collaborator (#827). Null for a request
    /// that expired, and for one answered before this was recorded.</summary>
    public string? AnsweredBy { get; init; }
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    public DateTime? ResolvedAt { get; init; }
    /// <summary>What to take back if the answer in progress does not stand: see <see cref="SecretAnswerUndo"/>.</summary>
    public string? Undo { get; init; }
    public string? Claim { get; init; }
    public DateTime? ClaimedAt { get; init; }
    /// <summary>The agent stopped waiting while an answer was being delivered.</summary>
    public bool GaveUp { get; init; }
    /// <summary>Nobody waits for it any more, but the late answer is still being taken out of the session.</summary>
    public bool CleanupPending => Status == Providing && GaveUp;
    public bool Open => Status is Pending or Providing && !CleanupPending;
    /// <summary>The state as people and the agent see it.</summary>
    public string PublicStatus => CleanupPending ? Expired : Status == Providing ? Pending : Status;
}

/// <summary>Written with the claim, before anything else, so that another replica can take back
/// what a hub that died in the middle had written. What the answer changes in the session is not known
/// yet at that point; the change itself carries <paramref name="Answer"/>.</summary>
/// <param name="Delete">The answer stores a new secret, under the id in the claim.</param>
/// <param name="Answer">The answer's name. Unlike the claim it stays the same when another replica takes over.</param>
public sealed record SecretAnswerUndo(bool Delete, string Answer)
{
    public string Text => $"{(Delete ? "delete " : "")}answer:{Answer}";
    public static SecretAnswerUndo Parse(string? text)
    {
        var parts = (text ?? "").Split(' ');
        return new(parts.Contains("delete"), parts.FirstOrDefault(p => p.StartsWith("answer:"))?["answer:".Length..] ?? "");
    }
}

/// <summary>The claim under which an answer adds a grant.</summary>
public sealed record SecretAnswerClaim(string RequestId, string Claim);

/// <summary>Another replica took the claim over, or the agent gave up: this answer may add nothing any more.</summary>
public sealed class SecretAnswerClaimLostException() : Exception("The answer's claim no longer stands.");

public interface ISecretRequestStore
{
    Task InitializeAsync(CancellationToken ct = default);
    Task CreateAsync(SecretRequest request, CancellationToken ct = default);
    Task<SecretRequest?> GetAsync(string id, CancellationToken ct = default);
    /// <summary>The owner's open requests, newest first; one session's when <paramref name="sessionId"/> is set.</summary>
    Task<IReadOnlyList<SecretRequest>> ListPendingAsync(string owner, string? sessionId = null, CancellationToken ct = default);
    /// <summary>
    /// Closes a pending request. False when it was no longer pending: two people's answers and the
    /// tool giving up can race, and the first one wins on every replica.
    /// </summary>
    Task<bool> ResolveAsync(string id, string status, string? secretId, string? answeredBy, CancellationToken ct = default);
    /// <summary>Takes a pending request for one answer, before that answer writes anything. False
    /// when it was not pending: of several answers, refusals and an expiry exactly one gets it. False too
    /// when the request has another owner by now: the answer is written into its owner's store.</summary>
    Task<bool> ClaimAsync(string id, string owner, string claim, string answeredBy, string secretId, SecretAnswerUndo undo, CancellationToken ct = default);
    /// <summary>Replaces the claim by <paramref name="next"/>. After this no grant can be written under the old one, not
    /// even by a write that is still on its way. False when the claim was no longer held.</summary>
    Task<bool> RenewAsync(string id, string claim, string next, CancellationToken ct = default);
    /// <summary>Runs <paramref name="remove"/>, which takes the stored secret of a withdrawn answer away, unless another
    /// answer uses that secret; none can begin to meanwhile, and no selection with it is saved.</summary>
    /// <param name="remove">Returns false when it left the secret stored because something was given it.</param>
    Task RemoveSecretAsync(string secretId, string answer, Func<Task<bool>> remove, CancellationToken ct = default);
    /// <summary>The claimed answer is delivered. False when it does not stand: the agent gave up,
    /// the claim was taken over as abandoned, or the request has another owner; the caller then takes back what
    /// it wrote.</summary>
    Task<bool> CompleteAsync(string id, string owner, string claim, CancellationToken ct = default);
    /// <summary>The claimed answer was taken back: the request is open again, or expired when the
    /// agent has given up. False when the claim is somebody else's by now, who does this then, or the request
    /// has another owner: it then stays claimed for the sweep.</summary>
    Task<bool> ReleaseAsync(string id, string owner, string claim, CancellationToken ct = default);
    /// <summary>The agent stops waiting while an answer is being delivered. True when that answer
    /// can no longer stand.</summary>
    Task<bool> GiveUpAsync(string id, CancellationToken ct = default);
    /// <summary>Takes over the claims made before <paramref name="before"/>, whose hub is most likely gone.
    /// It can also just be slow: see <see cref="Services.SecretRequestAnswers"/>.</summary>
    Task<IReadOnlyList<SecretRequest>> TakeOverAsync(string claim, DateTime before, CancellationToken ct = default);
    /// <summary>One session's requests of every state, newest first: who answered what, and when.</summary>
    Task<IReadOnlyList<SecretRequest>> ListBySessionAsync(string sessionId, CancellationToken ct = default);
    /// <summary>Drops a session's requests with the session.</summary>
    Task DeleteBySessionAsync(string sessionId, CancellationToken ct = default) => Task.CompletedTask;
}

/// <summary>
/// Postgres, not memory: the tool polls through one replica while the owner answers through
/// another, as with permission requests.
/// </summary>
public sealed class PostgresSecretRequestStore(IConfiguration cfg) : ISecretRequestStore
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(cfg);
    // RemoveSecretAsync keeps its connection while the cluster is written and further queries run.
    private readonly NpgsqlDataSource _locks = PostgresDataSources.Locks(cfg);

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS secret_requests (
                id          TEXT PRIMARY KEY,
                session_id  TEXT NOT NULL,
                owner       TEXT NOT NULL,
                name        TEXT NOT NULL,
                delivery    TEXT NOT NULL,
                purpose     TEXT,
                status      TEXT NOT NULL DEFAULT 'pending',
                secret_id   TEXT,
                created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
                resolved_at TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS idx_secret_requests_owner ON secret_requests(owner, status);
            CREATE INDEX IF NOT EXISTS idx_secret_requests_session ON secret_requests(session_id);
            ALTER TABLE secret_requests ADD COLUMN IF NOT EXISTS answered_by TEXT;
            ALTER TABLE secret_requests ADD COLUMN IF NOT EXISTS claim TEXT;
            ALTER TABLE secret_requests ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
            ALTER TABLE secret_requests ADD COLUMN IF NOT EXISTS undo TEXT;
            ALTER TABLE secret_requests ADD COLUMN IF NOT EXISTS gave_up BOOLEAN NOT NULL DEFAULT false;
            ALTER TABLE secret_requests ADD COLUMN IF NOT EXISTS site TEXT;
            -- False for rows of a version that did not prepare the purpose; they are read without one.
            ALTER TABLE secret_requests ADD COLUMN IF NOT EXISTS purpose_prepared BOOLEAN NOT NULL DEFAULT false;
            CREATE INDEX IF NOT EXISTS idx_secret_requests_claimed ON secret_requests(claimed_at) WHERE status = 'providing';
            """;
        await SchemaScript.ApplyAsync(_db, nameof(PostgresSecretRequestStore), ddl, ct);
    }

    public async Task CreateAsync(SecretRequest r, CancellationToken ct = default)
    {
        // The session's owner now: the caller read it earlier, and a handover may have moved the session since.
        await using var cmd = _db.CreateCommand("""
            INSERT INTO secret_requests (id, session_id, owner, name, delivery, purpose, site, status, created_at, purpose_prepared)
            VALUES (@id, @session, COALESCE((SELECT s.owner FROM sessions s WHERE s.id = @session FOR SHARE), @owner), @name, @delivery, @purpose, @site, @status, @created, TRUE)
            """);
        cmd.Parameters.AddWithValue("id", r.Id);
        cmd.Parameters.AddWithValue("session", r.SessionId);
        cmd.Parameters.AddWithValue("owner", r.Owner);
        cmd.Parameters.AddWithValue("name", r.Name);
        cmd.Parameters.AddWithValue("delivery", r.Delivery);
        cmd.Parameters.AddWithValue("purpose", (object?)r.Purpose ?? DBNull.Value);
        cmd.Parameters.AddWithValue("site", (object?)r.Site ?? DBNull.Value);
        cmd.Parameters.AddWithValue("status", r.Status);
        cmd.Parameters.AddWithValue("created", r.CreatedAt);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<SecretRequest?> GetAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"{Select} WHERE id = @id");
        cmd.Parameters.AddWithValue("id", id);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? Map(reader) : null;
    }

    public async Task<IReadOnlyList<SecretRequest>> ListPendingAsync(string owner, string? sessionId = null, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            {Select} WHERE owner = @owner AND (status = 'pending' OR status = 'providing' AND NOT gave_up) AND (@session::text IS NULL OR session_id = @session)
            ORDER BY created_at DESC LIMIT 100
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("session", (object?)sessionId ?? DBNull.Value);
        var list = new List<SecretRequest>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) list.Add(Map(reader));
        return list;
    }

    public async Task<IReadOnlyList<SecretRequest>> ListBySessionAsync(string sessionId, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"{Select} WHERE session_id = @session ORDER BY created_at DESC LIMIT 100");
        cmd.Parameters.AddWithValue("session", sessionId);
        var list = new List<SecretRequest>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) list.Add(Map(reader));
        return list;
    }

    public async Task<bool> ResolveAsync(string id, string status, string? secretId, string? answeredBy, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE secret_requests SET status = @status, secret_id = @secret, answered_by = @by, resolved_at = now()
            WHERE id = @id AND status = 'pending' RETURNING session_id
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("status", status);
        cmd.Parameters.AddWithValue("secret", (object?)secretId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("by", (object?)answeredBy ?? DBNull.Value);
        if (await cmd.ExecuteScalarAsync(ct) is not string session) return false;
        // Declined counts as an answer, expired does not.
        if (status != SecretRequest.Expired) await SessionActivity.TryTouchAsync(_db, session, ct);
        return true;
    }

    public async Task<bool> ClaimAsync(string id, string owner, string claim, string answeredBy, string secretId, SecretAnswerUndo undo, CancellationToken ct = default)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await RemovedAnswerSecrets.LockAsync(transaction, secretId, ct);
        await using var cmd = new NpgsqlCommand("""
            UPDATE secret_requests SET status = 'providing', claim = @claim, claimed_at = now(), answered_by = @by,
                secret_id = @secret, undo = @undo, gave_up = false
            WHERE id = @id AND owner = @owner AND status = 'pending'
            """, connection, transaction);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("claim", claim);
        cmd.Parameters.AddWithValue("by", answeredBy);
        cmd.Parameters.AddWithValue("secret", secretId);
        cmd.Parameters.AddWithValue("undo", undo.Text);
        var claimed = await cmd.ExecuteNonQueryAsync(ct) == 1;
        await transaction.CommitAsync(ct);
        return claimed;
    }

    public async Task<bool> RenewAsync(string id, string claim, string next, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE secret_requests SET claim = @next, claimed_at = now() WHERE id = @id AND status = 'providing' AND claim = @claim
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("claim", claim);
        cmd.Parameters.AddWithValue("next", next);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    public async Task RemoveSecretAsync(string secretId, string answer, Func<Task<bool>> remove, CancellationToken ct = default)
    {
        await using var connection = await _locks.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await RemovedAnswerSecrets.LockAsync(transaction, secretId, ct);
        // By the answer, not the request: the same request can have been answered again, with this very secret.
        await using (var used = new NpgsqlCommand("""
            SELECT 1 FROM secret_requests WHERE secret_id = @secret AND status IN ('providing', 'provided')
              AND (undo IS NULL OR right(undo, length(@answer)) <> @answer) LIMIT 1
            """, connection, transaction))
        {
            used.Parameters.AddWithValue("secret", secretId);
            used.Parameters.AddWithValue("answer", $"answer:{answer}");
            if (await used.ExecuteScalarAsync(ct) is not null) return;
        }
        if (await remove()) await RemovedAnswerSecrets.RecordAsync(transaction, secretId);
        await transaction.CommitAsync(CancellationToken.None);
    }

    public async Task<bool> CompleteAsync(string id, string owner, string claim, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE secret_requests SET status = 'provided', resolved_at = now(), claim = NULL, claimed_at = NULL, undo = NULL
            WHERE id = @id AND owner = @owner AND status = 'providing' AND claim = @claim AND NOT gave_up
            RETURNING session_id
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("claim", claim);
        if (await cmd.ExecuteScalarAsync(ct) is not string session) return false;
        await SessionActivity.TryTouchAsync(_db, session, ct);
        return true;
    }

    public async Task<bool> ReleaseAsync(string id, string owner, string claim, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE secret_requests SET status = CASE WHEN gave_up THEN 'expired' ELSE 'pending' END,
                resolved_at = CASE WHEN gave_up THEN now() END,
                secret_id = NULL, answered_by = NULL, claim = NULL, claimed_at = NULL, undo = NULL
            WHERE id = @id AND owner = @owner AND status = 'providing' AND claim = @claim
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("claim", claim);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    public async Task<bool> GiveUpAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE secret_requests SET gave_up = true WHERE id = @id AND status = 'providing'");
        cmd.Parameters.AddWithValue("id", id);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    public async Task<IReadOnlyList<SecretRequest>> TakeOverAsync(string claim, DateTime before, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            UPDATE secret_requests SET claim = @claim, claimed_at = now()
            WHERE status = 'providing' AND claimed_at < @before RETURNING {Columns}
            """);
        cmd.Parameters.AddWithValue("claim", claim);
        cmd.Parameters.AddWithValue("before", before);
        var list = new List<SecretRequest>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) list.Add(Map(reader));
        return list;
    }

    public async Task DeleteBySessionAsync(string sessionId, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("DELETE FROM secret_requests WHERE session_id = @session");
        cmd.Parameters.AddWithValue("session", sessionId);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private const string Columns =
        "id, session_id, owner, name, delivery, CASE WHEN purpose_prepared THEN purpose END, status, secret_id, created_at, resolved_at, answered_by, undo, claim, claimed_at, gave_up, site";
    private const string Select = $"SELECT {Columns} FROM secret_requests";

    private static SecretRequest Map(NpgsqlDataReader r) => new()
    {
        Id = r.GetString(0),
        SessionId = r.GetString(1),
        Owner = r.GetString(2),
        Name = r.GetString(3),
        Delivery = r.GetString(4),
        Purpose = r.IsDBNull(5) ? null : r.GetString(5),
        Status = r.GetString(6),
        SecretId = r.IsDBNull(7) ? null : r.GetString(7),
        CreatedAt = r.GetDateTime(8),
        ResolvedAt = r.IsDBNull(9) ? null : r.GetDateTime(9),
        AnsweredBy = r.IsDBNull(10) ? null : r.GetString(10),
        Undo = r.IsDBNull(11) ? null : r.GetString(11),
        Claim = r.IsDBNull(12) ? null : r.GetString(12),
        ClaimedAt = r.IsDBNull(13) ? null : r.GetDateTime(13),
        GaveUp = r.GetBoolean(14),
        Site = r.IsDBNull(15) ? null : r.GetString(15)
    };
}

/// <summary>For tests and a backend without Postgres.</summary>
public sealed class InMemorySecretRequestStore : ISecretRequestStore
{
    private readonly ConcurrentDictionary<string, SecretRequest> _items = new();

    public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;

    public Task CreateAsync(SecretRequest request, CancellationToken ct = default)
    {
        _items[request.Id] = request;
        return Task.CompletedTask;
    }

    public Task<SecretRequest?> GetAsync(string id, CancellationToken ct = default) =>
        Task.FromResult(_items.GetValueOrDefault(id));

    public Task<IReadOnlyList<SecretRequest>> ListPendingAsync(string owner, string? sessionId = null, CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyList<SecretRequest>>(_items.Values
            .Where(r => r.Owner == owner && r.Open && (sessionId is null || r.SessionId == sessionId))
            .OrderByDescending(r => r.CreatedAt).ToList());

    public Task<IReadOnlyList<SecretRequest>> ListBySessionAsync(string sessionId, CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyList<SecretRequest>>(_items.Values.Where(r => r.SessionId == sessionId)
            .OrderByDescending(r => r.CreatedAt).ToList());

    private bool Change(string id, Func<SecretRequest, bool> when, Func<SecretRequest, SecretRequest> to)
    {
        lock (_items)
        {
            if (!_items.TryGetValue(id, out var current) || !when(current)) return false;
            _items[id] = to(current);
            return true;
        }
    }
    private static bool Held(SecretRequest r, string claim) => r.Status == SecretRequest.Providing && r.Claim == claim;

    public Task<bool> ResolveAsync(string id, string status, string? secretId, string? answeredBy, CancellationToken ct = default) =>
        Task.FromResult(Change(id, r => r.Status == SecretRequest.Pending,
            r => r with { Status = status, SecretId = secretId, AnsweredBy = answeredBy, ResolvedAt = DateTime.UtcNow }));

    private readonly SemaphoreSlim _secrets = new(1);

    public async Task<bool> ClaimAsync(string id, string owner, string claim, string answeredBy, string secretId, SecretAnswerUndo undo, CancellationToken ct = default)
    {
        await _secrets.WaitAsync(ct);
        try
        {
            return Change(id, r => r.Owner == owner && r.Status == SecretRequest.Pending, r => r with
            {
                Status = SecretRequest.Providing, Claim = claim, ClaimedAt = DateTime.UtcNow, AnsweredBy = answeredBy,
                SecretId = secretId, Undo = undo.Text, GaveUp = false
            });
        }
        finally { _secrets.Release(); }
    }

    public Task<bool> RenewAsync(string id, string claim, string next, CancellationToken ct = default) =>
        Task.FromResult(Change(id, r => Held(r, claim), r => r with { Claim = next, ClaimedAt = DateTime.UtcNow }));

    public async Task RemoveSecretAsync(string secretId, string answer, Func<Task<bool>> remove, CancellationToken ct = default)
    {
        await _secrets.WaitAsync(ct);
        try
        {
            if (!_items.Values.Any(r => r.SecretId == secretId && r.Status is (SecretRequest.Providing or SecretRequest.Provided)
                && (r.Undo is null || SecretAnswerUndo.Parse(r.Undo).Answer != answer))) await remove();
        }
        finally { _secrets.Release(); }
    }

    public Task<bool> CompleteAsync(string id, string owner, string claim, CancellationToken ct = default) =>
        Task.FromResult(Change(id, r => r.Owner == owner && Held(r, claim) && !r.GaveUp,
            r => r with { Status = SecretRequest.Provided, ResolvedAt = DateTime.UtcNow, Claim = null, ClaimedAt = null, Undo = null }));

    public Task<bool> ReleaseAsync(string id, string owner, string claim, CancellationToken ct = default) =>
        Task.FromResult(Change(id, r => r.Owner == owner && Held(r, claim), r => r with
        {
            Status = r.GaveUp ? SecretRequest.Expired : SecretRequest.Pending, ResolvedAt = r.GaveUp ? DateTime.UtcNow : null,
            SecretId = null, AnsweredBy = null, Claim = null, ClaimedAt = null, Undo = null
        }));

    public Task<bool> GiveUpAsync(string id, CancellationToken ct = default) =>
        Task.FromResult(Change(id, r => r.Status == SecretRequest.Providing, r => r with { GaveUp = true }));

    public Task<IReadOnlyList<SecretRequest>> TakeOverAsync(string claim, DateTime before, CancellationToken ct = default)
    {
        var taken = _items.Values.Where(r => r.Status == SecretRequest.Providing && r.ClaimedAt < before).Select(r => r.Id).ToList()
            .Where(id => Change(id, r => r.Status == SecretRequest.Providing && r.ClaimedAt < before,
                r => r with { Claim = claim, ClaimedAt = DateTime.UtcNow })).Select(id => _items[id]).ToList();
        return Task.FromResult<IReadOnlyList<SecretRequest>>(taken);
    }

    public Task DeleteBySessionAsync(string sessionId, CancellationToken ct = default)
    {
        foreach (var id in _items.Values.Where(r => r.SessionId == sessionId).Select(r => r.Id).ToList())
            _items.TryRemove(id, out _);
        return Task.CompletedTask;
    }
}
