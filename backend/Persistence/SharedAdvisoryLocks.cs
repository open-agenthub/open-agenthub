using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>How long the parts of <see cref="SharedAdvisoryLocks"/> may take. Tests shorten them.</summary>
public sealed record SharedLockTimes
{
    /// <summary>One statement, or opening the connection. All session locks of the process wait meanwhile.</summary>
    public TimeSpan Statement { get; init; } = TimeSpan.FromSeconds(5);
    /// <summary>How long a request waits for its turn on the connection.</summary>
    public TimeSpan Turn { get; init; } = TimeSpan.FromSeconds(15);
    /// <summary>How often the connection is tried while locks are held, so that a dead one is noticed without a request.</summary>
    public TimeSpan Check { get; init; } = TimeSpan.FromSeconds(2);
    /// <summary>The connection closes after this long without a lock.</summary>
    public TimeSpan Idle { get; init; } = TimeSpan.FromSeconds(60);
}

/// <summary>
/// All advisory locks of one kind that this process holds, on one connection (#914). With a connection
/// per lock, ten long operations used up the lock pool, and every other session action failed with them.
/// Decision and alternatives: docs/postgres-connections.md, "One connection for all session locks".
/// </summary>
/// <remarks>
/// PostgreSQL never refuses a lock to the connection that already holds it. So the table in here decides
/// first within the process, and nothing that has to exclude these locks may run on this connection.
/// </remarks>
/// <param name="connectionString">Unpooled: a pool would hand out the connection a second time.</param>
/// <param name="keySpace">Second argument of hashtextextended; keeps kinds of locks apart.</param>
/// <param name="gateKey">SQL for the key of a gate that must be open when a lock is taken, or null for independent locks.</param>
public sealed class SharedAdvisoryLocks(string connectionString, int keySpace, string? gateKey, SharedLockTimes times, ILogger log)
{
    private string GateCheck => gateKey is null ? "SELECT true" : $"SELECT pg_try_advisory_xact_lock_shared({gateKey})";

    public enum Outcome { Taken, Busy, GateClosed }

    private sealed class Entry(string id, bool reacquire)
    {
        public string Id { get; } = id;
        public bool Reacquire { get; } = reacquire;
        /// <summary>The connection the lock was granted on, null when it is not held. Another one than the
        /// current has to be replaced: by taking the lock back.</summary>
        public Backend? On;
        public volatile bool Lost;
    }

    /// <summary>One connection of this process, recognisable from any other.</summary>
    /// <param name="Marker">A random lock only this connection holds. Process id and start time can belong to
    /// somebody else later: a pooler gives the same server process to the next client.</param>
    public sealed record Backend(int Pid, string Started, int Marker);

    /// <summary>First half of the marker's key. With two halves it cannot meet the session keys, which have one.</summary>
    public const int MarkerSpace = 0x6c6f636b;

    // Guards the dictionary only. Entry.On, the connection and the rest change hands with _turn.
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _turn = new(1);
    // Npgsql's own limit: a token does not stop an attempt whose server never answers the first message.
    private readonly string _connectionString = new NpgsqlConnectionStringBuilder(connectionString) { Timeout = Seconds(times.Statement) }.ConnectionString;
    private readonly List<Backend> _abandoned = [];
    private NpgsqlConnection? _connection;
    private Backend? _backend;
    private Task? _watch;
    private DateTime _lastHeld = DateTime.UtcNow;

    /// <summary>Whether this process holds the lock in its table while the database gave it to somebody else.</summary>
    public bool IsLost(string id)
    {
        lock (_entries) return _entries.TryGetValue(id, out var entry) && entry.Lost;
    }

    /// <summary>
    /// Whether the lock is held at this moment, asked of the server on the current connection. False when
    /// another instance has it. While that cannot be answered it is asked again, up to
    /// <see cref="SharedLockTimes.Turn"/>, and then fails: <see cref="IsLost"/> says nothing during an
    /// outage, when the server may long have given the lock away.
    /// </summary>
    public async Task<bool> ConfirmAsync(string id, CancellationToken ct)
    {
        var asked = System.Diagnostics.Stopwatch.StartNew();
        Exception? last = null;
        while (true)
        {
            var left = times.Turn - asked.Elapsed;
            if (left <= TimeSpan.Zero || !await _turn.WaitAsync(left, ct)) throw new DatabaseBusyException(last);
            try
            {
                Entry? entry;
                lock (_entries) _entries.TryGetValue(id, out entry);
                if (entry?.On is null || entry.Lost) return false;
                var connection = await ConnectAsync();
                if (entry.On != _backend) await TakeBackAsync(connection);
                if (entry.Lost) return false;
                // Otherwise it is still on a connection the server has not ended: ask again.
                if (entry.On == _backend)
                {
                    await using var held = Command(connection, $"""
                        SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND objsubid = 1 AND granted
                            AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, {keySpace}))
                        """);
                    held.Parameters.Add(new NpgsqlParameter { Value = id });
                    if (await held.ExecuteScalarAsync(CancellationToken.None) is true) return true;
                    entry.Lost = true;
                    log.LogWarning("The server no longer has the lock of session {Session}", Auth.ApiKeyFailureLimiter.LogSafe(id));
                    return false;
                }
            }
            catch (Exception e) when (IsFailure(e))
            {
                last = e;
                await DropAsync(null);
            }
            finally { _turn.Release(); }
            await Task.Delay(100, ct);
        }
    }

    /// <summary>One attempt, never waiting for another holder.</summary>
    public async Task<(Outcome Outcome, IAsyncDisposable? Lease)> TryTakeAsync(string id, CancellationToken ct, bool reacquire = true)
    {
        var entry = new Entry(id, reacquire);
        lock (_entries) if (!_entries.TryAdd(id, entry)) return (Outcome.Busy, null);
        var kept = false;
        try
        {
            if (!await _turn.WaitAsync(times.Turn, ct)) throw new DatabaseBusyException();
            Outcome outcome;
            // The caller's token stops at the turn. A statement cancelled half way leaves open whether the
            // lock was granted, and here that would concern the connection of everybody else's locks.
            try { outcome = await TakeAsync(entry); }
            finally { _turn.Release(); }
            ct.ThrowIfCancellationRequested();
            kept = outcome == Outcome.Taken;
            return (outcome, kept ? new Lease(this, entry) : null);
        }
        finally { if (!kept) await ReleaseAsync(entry); }
    }

    private async Task<Outcome> TakeAsync(Entry entry)
    {
        for (var first = true; ; first = false)
        {
            // A connection that sat idle may have been closed by the server or a firewall: once more on a new one.
            var retry = first && _connection is not null;
            try
            {
                var connection = await ConnectAsync();
                // Two statements in one round trip. They run one after the other: the gate is looked at with
                // the lock held, see PostgresSessionExpiryLock.HandoverGateKey.
                await using var batch = new NpgsqlBatch(connection) { Timeout = Seconds(times.Statement) };
                batch.BatchCommands.Add(new NpgsqlBatchCommand($"SELECT pg_try_advisory_lock(hashtextextended($1, {keySpace}))")
                { Parameters = { new NpgsqlParameter { Value = entry.Id } } });
                batch.BatchCommands.Add(new NpgsqlBatchCommand(GateCheck));
                bool open;
                await using (var reader = await batch.ExecuteReaderAsync(CancellationToken.None))
                {
                    await reader.ReadAsync(CancellationToken.None);
                    entry.On = reader.GetBoolean(0) ? _backend : null;
                    await reader.NextResultAsync(CancellationToken.None);
                    await reader.ReadAsync(CancellationToken.None);
                    open = reader.GetBoolean(0);
                }
                if (entry.On is null) return Outcome.Busy;
                if (open) return Outcome.Taken;
                await UnlockAsync(entry);
                return Outcome.GateClosed;
            }
            catch (Exception e) when (IsFailure(e))
            {
                // Unknown whether the lock was granted. The server refusing one statement is no reason to
                // give up the connection with everybody's locks; releasing it explicitly settles it.
                if (e is PostgresException && _connection?.FullState == System.Data.ConnectionState.Open) await UnlockAsync(entry);
                else await DropAsync(entry);
                if (e is PostgresException { SqlState: not PostgresErrorCodes.AdminShutdown }) throw;
                // Either way the lock is not held now, so asking again is safe.
                if (!retry) throw new DatabaseBusyException(e);
            }
        }
    }

    private async ValueTask ReleaseAsync(Entry entry)
    {
        // Never granted, and its request is over: nothing to do on the connection, which may be in trouble.
        if (entry.On is null) { Forget(entry); return; }
        await _turn.WaitAsync(CancellationToken.None);
        try
        {
            // A lost lock belongs to another connection by now, which an unlock on this one cannot reach.
            var connected = _connection is not null;
            if (!entry.Lost) await UnlockAsync(entry);
            entry.On = null;
            // Only for the one that broke it. With the database away, everybody who gives a lock back would
            // wait for an attempt of their own otherwise; the watch keeps trying.
            if (connected && _connection is null && Needed())
            {
                try { await ConnectAsync(); }
                catch (Exception e) when (IsFailure(e)) { log.LogDebug("No new session lock connection yet ({Type})", e.GetType().Name); }
            }
        }
        finally
        {
            // Last: until here nobody in this process may take the lock again. A lost one also stays in the
            // table until its holder is done, although the database would give it away.
            Forget(entry);
            _lastHeld = DateTime.UtcNow;
            _turn.Release();
        }
    }

    private void Forget(Entry entry)
    {
        lock (_entries) if (_entries.TryGetValue(entry.Id, out var current) && ReferenceEquals(current, entry)) _entries.Remove(entry.Id);
    }

    /// <summary>Afterwards the lock is free: by the statement, or because its connection is gone.</summary>
    private async Task UnlockAsync(Entry entry)
    {
        try
        {
            // Still on an earlier connection the server has not ended: the lock goes with it, and until then
            // everybody else has to wait.
            if (_connection is null || (entry.On is not null && entry.On != _backend)) { entry.On = null; return; }
            await using var command = Command(_connection, $"SELECT pg_advisory_unlock(hashtextextended($1, {keySpace}))");
            command.Parameters.Add(new NpgsqlParameter { Value = entry.Id });
            await command.ExecuteNonQueryAsync(CancellationToken.None);
            entry.On = null;
        }
        catch (Exception e) when (IsFailure(e)) { await DropAsync(entry); }
    }

    private static bool IsFailure(Exception e) => e is NpgsqlException or InvalidOperationException or TimeoutException or DatabaseBusyException
        or OperationCanceledException or System.Net.Sockets.SocketException or System.IO.IOException;

    /// <summary>Gives the connection up; <paramref name="without"/> is not taken back on the next one.
    /// The watch opens that one if no request does first.</summary>
    private async Task DropAsync(Entry? without)
    {
        if (without is not null) without.On = null;
        if (_connection is not { } broken) return;
        _connection = null;
        // Over a dead network the server keeps the old connection, and its locks, for as long as it likes.
        if (_backend is not null) _abandoned.Add(_backend);
        _backend = null;
        try { await broken.DisposeAsync(); }
        catch (Exception e) when (IsFailure(e)) { log.LogDebug("Closing the session lock connection failed ({Type})", e.GetType().Name); }
    }

    private async Task<NpgsqlConnection> ConnectAsync()
    {
        if (_connection is { } usable)
        {
            if (usable.FullState == System.Data.ConnectionState.Open)
            {
                Watch();
                return usable;
            }
            await DropAsync(null);
        }
        var connection = new NpgsqlConnection(_connectionString);
        try
        {
            await connection.OpenAsync(CancellationToken.None);
            var marker = System.Security.Cryptography.RandomNumberGenerator.GetInt32(int.MaxValue);
            await using (var who = Command(connection, "SELECT pid, backend_start::text, pg_advisory_lock_shared($1, $2)::text FROM pg_stat_activity WHERE pid = pg_backend_pid()"))
            {
                who.Parameters.Add(new NpgsqlParameter { Value = MarkerSpace });
                who.Parameters.Add(new NpgsqlParameter { Value = marker });
                await using var reader = await who.ExecuteReaderAsync(CancellationToken.None);
                await reader.ReadAsync(CancellationToken.None);
                _backend = new Backend(reader.GetInt32(0), reader.GetString(1), marker);
            }
            await TakeBackAsync(connection);
        }
        catch
        {
            _connection = connection;
            await DropAsync(null);
            throw;
        }
        _connection = connection;
        Watch();
        return connection;
    }

    /// <summary>Starts the watch unless it runs. The task is asked, not a flag: nobody awaits it, so a watch
    /// that ended with an exception would otherwise count as running for the rest of the process.</summary>
    private void Watch()
    {
        if (_watch is null or { IsCompleted: true }) _watch = Task.Run(WatchAsync);
    }

    /// <summary>
    /// Ends what the server still keeps of our earlier connections. Otherwise they would hold our own
    /// locks against us. Those that stay, because the server refuses or takes its time, are kept in
    /// mind: their locks are still ours, and are taken over once they are gone.
    /// </summary>
    private async Task EndAbandonedAsync(NpgsqlConnection connection)
    {
        for (var until = DateTime.UtcNow + times.Statement / 2; ; await Task.Delay(20))
        {
            if (_abandoned.Count == 0) return;
            var there = await EndAsync(connection, _abandoned, times.Statement, end: false);
            _abandoned.RemoveAll(b => !there.Contains(b.Pid));
            if (_abandoned.Count == 0 || DateTime.UtcNow > until) return;
            try { await EndAsync(connection, _abandoned, times.Statement, end: true); }
            catch (PostgresException e) when (e.SqlState is PostgresErrorCodes.InsufficientPrivilege or PostgresErrorCodes.UndefinedFunction)
            {
                if (!_refused) log.LogWarning("The database does not let the hub end its earlier session lock connection ({State}); waiting until it is gone", e.SqlState);
                _refused = true;
                return;
            }
        }
    }

    private bool _refused;

    /// <summary>The process ids of those that are still there as the same connection, and ends them if asked.</summary>
    public static async Task<HashSet<int>> EndAsync(NpgsqlConnection connection, IReadOnlyCollection<Backend> backends, TimeSpan limit, bool end)
    {
        await using var command = new NpgsqlCommand($"""
            SELECT l.pid{(end ? ", pg_terminate_backend(l.pid)" : "")} FROM unnest($1::int[], $2::text[], $3::int[]) AS old(pid, started, marker)
            JOIN pg_locks l ON l.pid = old.pid AND l.locktype = 'advisory' AND l.objsubid = 2 AND l.granted
                AND l.classid::bigint = {MarkerSpace} AND l.objid::bigint = old.marker
                AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
            JOIN pg_stat_activity a ON a.pid = l.pid AND a.backend_start::text = old.started
            """, connection) { CommandTimeout = Seconds(limit) };
        command.Parameters.Add(new NpgsqlParameter { Value = backends.Select(b => b.Pid).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = backends.Select(b => b.Started).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = backends.Select(b => b.Marker).ToArray() });
        var found = new HashSet<int>();
        await using var reader = await command.ExecuteReaderAsync(CancellationToken.None);
        while (await reader.ReadAsync(CancellationToken.None)) found.Add(reader.GetInt32(0));
        return found;
    }

    /// <summary>Takes the locks held on earlier connections over to this one.</summary>
    private async Task TakeBackAsync(NpgsqlConnection connection)
    {
        await EndAbandonedAsync(connection);
        Entry[] held;
        lock (_entries) held = [.. _entries.Values.Where(e => e.On is not null && e.On != _backend && !e.Lost)];
        // Some callers require uninterrupted ownership even if the same key is free again.
        foreach (var entry in held.Where(e => !e.Reacquire)) entry.Lost = true;
        held = [.. held.Where(e => !e.Lost)];
        if (held.Length == 0) return;
        var back = new HashSet<string>(StringComparer.Ordinal);
        var elsewhere = new Dictionary<string, int>(StringComparer.Ordinal);
        bool open;
        // The gate as well, and with the locks held, as for a new lock: a handover that closed it while the
        // connection was down found these sessions free and may be moving them right now.
        await using (var take = new NpgsqlBatch(connection) { Timeout = Seconds(times.Statement) })
        {
            take.BatchCommands.Add(new NpgsqlBatchCommand($"SELECT id FROM unnest($1::text[]) AS id WHERE pg_try_advisory_lock(hashtextextended(id, {keySpace}))")
            { Parameters = { new NpgsqlParameter { Value = held.Select(e => e.Id).ToArray() } } });
            take.BatchCommands.Add(new NpgsqlBatchCommand(GateCheck));
            await using var reader = await take.ExecuteReaderAsync(CancellationToken.None);
            while (await reader.ReadAsync(CancellationToken.None)) back.Add(reader.GetString(0));
            await reader.NextResultAsync(CancellationToken.None);
            await reader.ReadAsync(CancellationToken.None);
            open = reader.GetBoolean(0);
        }
        if (!open && back.Count > 0)
        {
            // Whose sessions move is not known here, so all of these count as lost. Noted before the
            // unlock: should that fail, the connection is dropped, and nobody takes them back.
            foreach (var entry in held.Where(e => back.Contains(e.Id)))
            {
                entry.Lost = true;
                log.LogWarning("Lost the lock of session {Session}: an owner handover is running that began while the database connection was down",
                    Auth.ApiKeyFailureLimiter.LogSafe(entry.Id));
            }
            await using var unlock = Command(connection, $"SELECT count(pg_advisory_unlock(hashtextextended(id, {keySpace}))) FROM unnest($1::text[]) AS id");
            unlock.Parameters.Add(new NpgsqlParameter { Value = back.ToArray() });
            await unlock.ExecuteNonQueryAsync(CancellationToken.None);
            held = [.. held.Where(e => !e.Lost)];
            back.Clear();
        }
        if (back.Count < held.Length)
        {
            await using var who = Command(connection, $"""
                SELECT id, l.pid FROM unnest($1::text[]) AS id
                JOIN pg_locks l ON l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted
                    AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(id, {keySpace})
                    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
                """);
            who.Parameters.Add(new NpgsqlParameter { Value = held.Select(e => e.Id).Where(id => !back.Contains(id)).ToArray() });
            await using var reader = await who.ExecuteReaderAsync(CancellationToken.None);
            while (await reader.ReadAsync(CancellationToken.None)) elsewhere[reader.GetString(0)] = reader.GetInt32(1);
        }
        foreach (var entry in held)
        {
            if (back.Contains(entry.Id)) entry.On = _backend;
            // Still on our earlier connection, so nobody else has it; or free by now. The watch asks again.
            else if (!elsewhere.TryGetValue(entry.Id, out var pid) || _abandoned.Any(b => b.Pid == pid)) continue;
            else
            {
                entry.Lost = true;
                log.LogWarning("Lost the lock of session {Session}: another instance took it while the database connection was down",
                    Auth.ApiKeyFailureLimiter.LogSafe(entry.Id));
            }
        }
        if (back.Count > 0) log.LogWarning("The session lock connection was replaced; {Back} of {Held} locks taken back", back.Count, held.Length);
    }

    private bool Behind()
    {
        lock (_entries) return _entries.Values.Any(e => e.On is not null && e.On != _backend && !e.Lost);
    }

    private bool Needed()
    {
        lock (_entries) return _entries.Values.Any(e => e.On is not null && !e.Lost);
    }

    private async Task WatchAsync()
    {
        var failing = false;
        while (true)
        {
            await Task.Delay(times.Check);
            await _turn.WaitAsync();
            try
            {
                var needed = Needed();
                if (needed) _lastHeld = DateTime.UtcNow;
                else if (_abandoned.Count == 0 && DateTime.UtcNow - _lastHeld >= times.Idle)
                {
                    if (_connection is { } idle) { _connection = null; _backend = null; await idle.DisposeAsync(); }
                    // This task is not complete before the next request may ask.
                    _watch = null;
                    return;
                }
                if (needed || _abandoned.Count > 0)
                {
                    try
                    {
                        await using var alive = Command(await ConnectAsync(), "SELECT 1");
                        await alive.ExecuteNonQueryAsync(CancellationToken.None);
                        if (_abandoned.Count > 0 || Behind()) await TakeBackAsync(_connection!);
                    }
                    catch (Exception e) when (IsFailure(e))
                    {
                        await DropAsync(null);
                        await ConnectAsync();
                    }
                }
                failing = false;
            }
            // Without a lock request nobody would start the watch again, so it ends for lack of memory only.
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                if (!failing) log.LogWarning("The session lock connection is down ({Type}); trying again until it is back", e.GetType().Name);
                failing = true;
            }
            finally { _turn.Release(); }
        }
    }

    private NpgsqlCommand Command(NpgsqlConnection connection, string sql) => new(sql, connection) { CommandTimeout = Seconds(times.Statement) };

    private static int Seconds(TimeSpan time) => Math.Max(1, (int)Math.Ceiling(time.TotalSeconds));

    private sealed class Lease(SharedAdvisoryLocks locks, Entry entry) : IAsyncDisposable
    {
        private int _disposed;

        public ValueTask DisposeAsync() => Interlocked.Exchange(ref _disposed, 1) != 0 ? ValueTask.CompletedTask : locks.ReleaseAsync(entry);
    }
}
