using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Browser;

public interface IBrowserLeaseStore
{
    Task InitializeAsync(CancellationToken ct = default);
    Task<bool> TryCreateAsync(BrowserLease lease, CancellationToken ct = default);
    /// <summary>The same for a run, unless <paramref name="limit"/> runs of the instance have a browser already
    /// (<see cref="BrowserStartException.LimitReached"/>).</summary>
    Task<bool> TryCreateForRunAsync(BrowserLease lease, int limit, CancellationToken ct = default);
    Task<BrowserLease?> GetBySessionAsync(string sessionId, CancellationToken ct = default);
    Task<BrowserLease?> GetByLeaseAsync(string leaseId, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, BrowserLease>> ListBySessionsAsync(
        IReadOnlyCollection<string> sessionIds, CancellationToken ct = default);
    Task<IReadOnlyCollection<BrowserLease>> ListAsync(CancellationToken ct = default);
    Task RefreshPendingAsync(string leaseId, CancellationToken ct);
    Task SetRunningAsync(string leaseId, string podIp, CancellationToken ct = default);
    Task SetFailedAsync(string leaseId, string failureCode, CancellationToken ct = default);
    Task SetStoppingAsync(string leaseId, CancellationToken ct = default);
    Task DeleteAsync(string leaseId, CancellationToken ct = default);
}

public sealed class PostgresBrowserLeaseStore(IConfiguration configuration) : IBrowserLeaseStore
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string sql = """
            CREATE TABLE IF NOT EXISTS browser_leases (
                session_id   TEXT PRIMARY KEY,
                lease_id     TEXT NOT NULL UNIQUE,
                token_hash   BYTEA NOT NULL,
                phase        TEXT NOT NULL,
                pod_ip       TEXT,
                failure_code TEXT,
                created_at   TIMESTAMPTZ NOT NULL,
                updated_at   TIMESTAMPTZ NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_browser_leases_lease_id ON browser_leases(lease_id);
            ALTER TABLE browser_leases ADD COLUMN IF NOT EXISTS run_uid TEXT;
            ALTER TABLE browser_leases ADD COLUMN IF NOT EXISTS agent_pod_uid TEXT;
            -- Deleting a session took the lease with it while its pod could still be running, so the limit counted
            -- one browser too few. The reconciler removes such a lease once the pod is gone.
            ALTER TABLE browser_leases DROP CONSTRAINT IF EXISTS browser_leases_session_id_fkey;
            """;
        await SchemaScript.ApplyAsync(_db, nameof(PostgresBrowserLeaseStore), sql, ct);
    }

    public async Task<bool> TryCreateAsync(BrowserLease lease, CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand(Insert);
        Bind(command, lease);
        return await command.ExecuteNonQueryAsync(ct) == 1;
    }

    public async Task<bool> TryCreateForRunAsync(BrowserLease lease, int limit, CancellationToken ct = default)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // One lock for the instance, held for the count and the insert only. The lock of a browser start is one per
        // session, and under that alone all starts at the same moment found room. Seed 1 keeps it apart from those.
        await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended('browser-scheduled-limit', 1))", connection, transaction))
            await gate.ExecuteNonQueryAsync(ct);
        // Failed is only stored once the pod is confirmed gone, so every other lease may still use memory.
        await using (var count = new NpgsqlCommand(
            "SELECT count(*) FROM browser_leases WHERE run_uid IS NOT NULL AND phase <> 'Failed' AND session_id <> @session", connection, transaction))
        {
            count.Parameters.AddWithValue("session", lease.SessionId);
            if ((long)(await count.ExecuteScalarAsync(ct))! >= limit)
                throw new BrowserStartException(BrowserStartException.LimitReached, "Too many browsers are running. Try again later.");
        }
        await using var command = new NpgsqlCommand(Insert, connection, transaction);
        Bind(command, lease);
        var created = await command.ExecuteNonQueryAsync(ct) == 1;
        await transaction.CommitAsync(ct);
        return created;
    }

    // Only for a session that exists: nothing else would refuse a start that arrives after the delete.
    private const string Insert = """
        INSERT INTO browser_leases
            (session_id, lease_id, token_hash, phase, pod_ip, failure_code, created_at, updated_at, run_uid, agent_pod_uid)
        SELECT id, @lease, @hash, @phase, @pod, @failure, @created, @updated, @run, @agentPod
          FROM sessions WHERE id = @session FOR KEY SHARE
        ON CONFLICT (session_id) DO NOTHING;
        """;

    public Task<BrowserLease?> GetBySessionAsync(string sessionId, CancellationToken ct = default) =>
        QuerySingleAsync("session_id", sessionId, ct);

    public Task<BrowserLease?> GetByLeaseAsync(string leaseId, CancellationToken ct = default) =>
        QuerySingleAsync("lease_id", leaseId, ct);

    public async Task<IReadOnlyDictionary<string, BrowserLease>> ListBySessionsAsync(
        IReadOnlyCollection<string> sessionIds, CancellationToken ct = default)
    {
        if (sessionIds.Count == 0) return new Dictionary<string, BrowserLease>();
        await using var command = _db.CreateCommand(
            $"{SelectBase} WHERE session_id = ANY(@sessions)");
        command.Parameters.AddWithValue("sessions", sessionIds.ToArray());
        var result = new Dictionary<string, BrowserLease>(StringComparer.Ordinal);
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            var lease = Map(reader);
            result[lease.SessionId] = lease;
        }
        return result;
    }

    public async Task<IReadOnlyCollection<BrowserLease>> ListAsync(CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand(SelectBase);
        var result = new List<BrowserLease>();
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) result.Add(Map(reader));
        return result;
    }

    public async Task RefreshPendingAsync(string leaseId, CancellationToken ct)
    {
        await using var command = _db.CreateCommand(
            "UPDATE browser_leases SET updated_at=now() WHERE lease_id=@lease AND phase='Pending'");
        command.Parameters.AddWithValue("lease", leaseId);
        await command.ExecuteNonQueryAsync(ct);
    }

    public Task SetRunningAsync(string leaseId, string podIp, CancellationToken ct = default) =>
        UpdateAsync(leaseId, BrowserPhase.Running, podIp, null, ct);

    public Task SetFailedAsync(string leaseId, string failureCode, CancellationToken ct = default) =>
        UpdateAsync(leaseId, BrowserPhase.Failed, null, failureCode, ct);

    public Task SetStoppingAsync(string leaseId, CancellationToken ct = default) =>
        UpdateAsync(leaseId, BrowserPhase.Stopping, null, null, ct);

    public async Task DeleteAsync(string leaseId, CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand("DELETE FROM browser_leases WHERE lease_id=@lease");
        command.Parameters.AddWithValue("lease", leaseId);
        await command.ExecuteNonQueryAsync(ct);
    }

    private const string SelectBase =
        "SELECT session_id, lease_id, token_hash, phase, pod_ip, failure_code, created_at, updated_at, run_uid, agent_pod_uid FROM browser_leases";

    private async Task<BrowserLease?> QuerySingleAsync(
        string column, string value, CancellationToken ct)
    {
        await using var command = _db.CreateCommand($"{SelectBase} WHERE {column}=@value");
        command.Parameters.AddWithValue("value", value);
        await using var reader = await command.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? Map(reader) : null;
    }

    private async Task UpdateAsync(string leaseId, BrowserPhase phase, string? podIp,
        string? failureCode, CancellationToken ct)
    {
        const string sql = """
            UPDATE browser_leases
              SET phase=@phase, pod_ip=COALESCE(@pod, pod_ip), failure_code=@failure, updated_at=now()
              WHERE lease_id=@lease;
            """;
        await using var command = _db.CreateCommand(sql);
        command.Parameters.AddWithValue("phase", phase.ToString());
        command.Parameters.AddWithValue("pod", (object?)podIp ?? DBNull.Value);
        command.Parameters.AddWithValue("failure", (object?)failureCode ?? DBNull.Value);
        command.Parameters.AddWithValue("lease", leaseId);
        await command.ExecuteNonQueryAsync(ct);
    }

    private static void Bind(NpgsqlCommand command, BrowserLease lease)
    {
        command.Parameters.AddWithValue("session", lease.SessionId);
        command.Parameters.AddWithValue("lease", lease.LeaseId);
        command.Parameters.AddWithValue("hash", lease.TokenHash);
        command.Parameters.AddWithValue("phase", lease.Phase.ToString());
        command.Parameters.AddWithValue("pod", (object?)lease.PodIp ?? DBNull.Value);
        command.Parameters.AddWithValue("failure", (object?)lease.FailureCode ?? DBNull.Value);
        command.Parameters.AddWithValue("created", lease.CreatedAt);
        command.Parameters.AddWithValue("updated", lease.UpdatedAt);
        command.Parameters.AddWithValue("run", (object?)lease.RunUid ?? DBNull.Value);
        command.Parameters.AddWithValue("agentPod", (object?)lease.AgentPodUid ?? DBNull.Value);
    }

    private static BrowserLease Map(NpgsqlDataReader reader) => new(
        reader.GetString(0),
        reader.GetString(1),
        (byte[])reader[2],
        Enum.Parse<BrowserPhase>(reader.GetString(3)),
        reader.IsDBNull(4) ? null : reader.GetString(4),
        reader.IsDBNull(5) ? null : reader.GetString(5),
        reader.GetDateTime(6),
        reader.GetDateTime(7),
        reader.IsDBNull(8) ? null : reader.GetString(8),
        reader.IsDBNull(9) ? null : reader.GetString(9));
}
