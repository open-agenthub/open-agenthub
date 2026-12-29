using System.Collections.Concurrent;
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Services;

/// <summary>
/// Serializes everything that reads the sources of one session's secret copies and then writes or
/// deletes the copies, across replicas (docs/session-secrets.md, "One writer per session").
///
/// Order: a caller may already hold the session's lifecycle lock (<see cref="ISessionExpiryLock"/>)
/// or its execution fence. While this one is held, neither of them and no second copy lock is
/// taken, so the three cannot wait for each other in a circle.
/// </summary>
public interface ISessionSecretCopyLock
{
    /// <summary>Waits for the session's lock; throws when it does not come free in time.</summary>
    Task<ISessionSecretCopyLease> AcquireAsync(string sessionId, CancellationToken ct = default);

    /// <summary>
    /// Returns once every holder these sessions had when it was called is done. A copy such a
    /// holder was about to create is then visible, and whoever takes a lock later reads its sources
    /// after the caller's own change.
    /// </summary>
    Task WaitForHoldersAsync(IReadOnlyCollection<string> sessionIds, CancellationToken ct = default);
}

public interface ISessionSecretCopyLease : IAsyncDisposable
{
    /// <summary>Throws <see cref="SessionSecretCopyLockLostException"/> when the lock is gone.</summary>
    Task EnsureHeldAsync();
}

/// <summary>The connection that held the lock is gone, so another replica may be writing already.</summary>
public sealed class SessionSecretCopyLockLostException() : Exception("The session's secret copy lock was lost.");

public sealed class PostgresSessionSecretCopyLock : ISessionSecretCopyLock
{
    /// <summary>
    /// Connections this process spends on the lock, waiting or holding. They come out of the query
    /// pool and not out of <see cref="PostgresDataSources.Locks"/>: a caller usually holds a
    /// connection of that pool already (the lifecycle lock), and ten such callers waiting for an
    /// eleventh would block each other until the pool's timeout. Capped, because a holder needs
    /// further connections of the same pool for its reads.
    /// </summary>
    private const int MaxConnections = 4;
    private static readonly TimeSpan WaitLimit = TimeSpan.FromSeconds(30);

    private readonly NpgsqlDataSource _database;
    private readonly SemaphoreSlim _connections;

    public PostgresSessionSecretCopyLock(IConfiguration configuration)
    {
        var size = new NpgsqlConnectionStringBuilder(
            PostgresDataSources.ConnectionString(configuration, "open-agenthub")).MaxPoolSize;
        // The holder reads from the same pool while it keeps its connection. This lock is built with the
        // session service at startup, so a pool of one stops the start instead of every later write.
        if (size < 2)
            throw new InvalidOperationException($"{PostgresDataSources.MaxPoolSizeKey} (or the connection string's Maximum Pool Size) is {size}; at least 2 is required.");
        _database = PostgresDataSources.Shared(configuration);
        _connections = new SemaphoreSlim(Math.Clamp(size / 2, 1, MaxConnections));
    }

    public async Task<ISessionSecretCopyLease> AcquireAsync(string sessionId, CancellationToken ct = default)
    {
        // Key space 4: 0 to 3 are the browser, the lifecycle, the execution fence and the session order.
        var connection = await RunAsync([sessionId], unlockEach: false, ct);
        return new Lease(connection, sessionId, _connections);
    }

    public async Task WaitForHoldersAsync(IReadOnlyCollection<string> sessionIds, CancellationToken ct = default)
    {
        if (sessionIds.Count == 0) return;
        // One lock at a time, each released before the next is asked for: holding several at once
        // could wait in a circle with another replica doing the same.
        var connection = await RunAsync(sessionIds, unlockEach: true, ct);
        try { await ReleaseAsync(connection); }
        finally { _connections.Release(); }
    }

    private async Task<NpgsqlConnection> RunAsync(IReadOnlyCollection<string> sessionIds, bool unlockEach, CancellationToken ct)
    {
        if (!await _connections.WaitAsync(WaitLimit, ct))
            throw new TimeoutException("No connection for a session's secret copy lock came free.");
        NpgsqlConnection? connection = null;
        try
        {
            connection = await _database.OpenConnectionAsync(ct);
            // Statements of their own, sent together: they run one after the other, which two function
            // calls in one SELECT do not promise.
            await using var batch = new NpgsqlBatch(connection) { Timeout = (int)WaitLimit.TotalSeconds };
            foreach (var id in sessionIds)
            {
                Add("SELECT pg_advisory_lock(hashtextextended($1, 4))", id);
                if (unlockEach) Add("SELECT pg_advisory_unlock(hashtextextended($1, 4))", id);
            }
            await batch.ExecuteNonQueryAsync(ct);
            return connection;

            void Add(string sql, string id)
            {
                var command = new NpgsqlBatchCommand(sql);
                command.Parameters.Add(new NpgsqlParameter { Value = id });
                batch.BatchCommands.Add(command);
            }
        }
        catch
        {
            try { if (connection is not null) await ReleaseAsync(connection); }
            finally { _connections.Release(); }
            throw;
        }
    }

    /// <summary>
    /// Unlocks before the connection goes back to the pool. Npgsql resets a pooled connection only
    /// when it is used next, so a lock granted just as the wait was cancelled would otherwise stay
    /// held by an idle connection.
    /// </summary>
    private static async Task ReleaseAsync(NpgsqlConnection connection)
    {
        await using (connection)
        {
            try
            {
                await using var command = new NpgsqlCommand("SELECT pg_advisory_unlock_all()", connection);
                await command.ExecuteNonQueryAsync();
            }
            catch (Exception e) when (e is NpgsqlException or InvalidOperationException)
            {
                // A broken connection: the server drops its locks with it, and the pool discards it.
                System.Diagnostics.Debug.WriteLine(e.GetType().Name);
            }
        }
    }

    private sealed class Lease(NpgsqlConnection connection, string sessionId, SemaphoreSlim connections) : ISessionSecretCopyLease
    {
        private int _disposed;

        public async Task EnsureHeldAsync()
        {
            try
            {
                // Not just "is the connection alive": a pooler in between could answer from another
                // server connection, which holds nothing.
                await using var command = new NpgsqlCommand("""
                    SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                        AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(@id, 4))
                    """, connection);
                command.Parameters.AddWithValue("id", sessionId);
                if (await command.ExecuteScalarAsync() is true) return;
            }
            catch (Exception e) when (e is NpgsqlException or InvalidOperationException)
            {
                throw new SessionSecretCopyLockLostException();
            }
            throw new SessionSecretCopyLockLostException();
        }

        public async ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
            try { await ReleaseAsync(connection); }
            finally { connections.Release(); }
        }
    }
}

/// <summary>The same promise within one process, for a service built without a database.</summary>
public sealed class LocalSessionSecretCopyLock : ISessionSecretCopyLock
{
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _locks = new();

    public async Task<ISessionSecretCopyLease> AcquireAsync(string sessionId, CancellationToken ct = default)
    {
        var held = _locks.GetOrAdd(sessionId, _ => new SemaphoreSlim(1));
        await held.WaitAsync(ct);
        return new Lease(held);
    }

    public async Task WaitForHoldersAsync(IReadOnlyCollection<string> sessionIds, CancellationToken ct = default)
    {
        foreach (var id in sessionIds) await (await AcquireAsync(id, ct)).DisposeAsync();
    }

    private sealed class Lease(SemaphoreSlim held) : ISessionSecretCopyLease
    {
        private int _disposed;
        public Task EnsureHeldAsync() => Task.CompletedTask;
        public ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 0) held.Release();
            return ValueTask.CompletedTask;
        }
    }
}
