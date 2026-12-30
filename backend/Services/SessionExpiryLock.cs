using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Services;

/// <summary>
/// A per-session lock the expiry sweep takes before deleting, so two backend replicas that list
/// the same due session do not both run the deletion. Non-blocking on purpose: a replica that
/// finds the lock taken has nothing to wait for — the holder is deleting the session.
/// </summary>
public interface ISessionExpiryLock
{
    /// <summary>The lock, or null when another holder has it.</summary>
    Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default);
}

public sealed class PostgresSessionExpiryLock : ISessionExpiryLock
{
    /// <summary>
    /// The gate an owner handover closes (exclusive) for its transaction, one key for the instance. Every
    /// holder first takes its session's lock and then looks at the gate; the handover first closes the
    /// gate and then looks at who holds a session's lock. Whichever comes first, one of the two sees
    /// the other. One lock instead of one per moved session: those come out of a table all connections
    /// share, which by default is full at about 6,400.
    /// </summary>
    public const string HandoverGateKey = "hashtextextended('owner-handover-gate', 5)";

    /// <summary>How long a closed gate is waited for: far longer than a switch takes, short enough for a request.</summary>
    private static readonly TimeSpan DefaultGateWait = TimeSpan.FromSeconds(10);

    private readonly NpgsqlDataSource _database;
    private readonly TimeSpan _gateWait;

    public PostgresSessionExpiryLock(IConfiguration configuration) : this(configuration, DefaultGateWait) { }

    // A static method and not a second public constructor, which the container could pick.
    private PostgresSessionExpiryLock(IConfiguration configuration, TimeSpan gateWait)
    {
        _database = PostgresDataSources.Locks(configuration);
        _gateWait = gateWait;
    }

    public static PostgresSessionExpiryLock WithGateWait(IConfiguration configuration, TimeSpan gateWait) => new(configuration, gateWait);

    public async Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default)
    {
        var deadline = DateTime.UtcNow + _gateWait;
        while (true)
        {
            var (held, gateClosed) = await TryOnceAsync(sessionId, ct);
            if (held is not null || !gateClosed) return held;
            // Most handovers move somebody else's sessions, and a switch is short: refusing every
            // action on the instance meanwhile would only make people try again. Nothing is held
            // while waiting, so the handover never finds this session busy because of it.
            if (DateTime.UtcNow >= deadline) return null;
            await Task.Delay(Random.Shared.Next(25, 100), ct);
        }
    }

    private async Task<(IAsyncDisposable? Held, bool GateClosed)> TryOnceAsync(string sessionId, CancellationToken ct)
    {
        var connection = await _database.OpenConnectionAsync(ct);
        try
        {
            var taken = new AdvisoryLock(connection, sessionId);
            // Key space 1, not 0: the browser lock hashes the same session id with 0, and the
            // two must not contend — a browser reconcile holding its lock is no reason to skip
            // an expiry, and vice versa.
            await using (var command = new NpgsqlCommand(
                "SELECT pg_try_advisory_lock(hashtextextended(@session, 1))", connection))
            {
                command.Parameters.AddWithValue("session", sessionId);
                if (await command.ExecuteScalarAsync(ct) is not true)
                {
                    await connection.DisposeAsync();
                    return (null, false);
                }
            }
            // A statement of its own, after the lock is held: see HandoverGateKey. The shared lock ends with it.
            await using var gate = new NpgsqlCommand($"SELECT pg_try_advisory_xact_lock_shared({HandoverGateKey})", connection);
            if (await gate.ExecuteScalarAsync(ct) is true) return (taken, false);
            await taken.DisposeAsync();
            return (null, true);
        }
        catch
        {
            await connection.DisposeAsync();
            throw;
        }
    }

    private sealed class AdvisoryLock(NpgsqlConnection connection, string sessionId) : IAsyncDisposable
    {
        private int _disposed;

        public async ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
            try
            {
                await using var command = new NpgsqlCommand(
                    "SELECT pg_advisory_unlock(hashtextextended(@session, 1))", connection);
                command.Parameters.AddWithValue("session", sessionId);
                await command.ExecuteNonQueryAsync();
            }
            finally
            {
                await connection.DisposeAsync();
            }
        }
    }
}
