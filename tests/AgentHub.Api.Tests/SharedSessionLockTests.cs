using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>One connection holds all session locks of a process (#914). Two lock objects are two backends.</summary>
public sealed class SharedSessionLockTests : IAsyncLifetime
{
    private static readonly SharedLockTimes Quick = new() { Statement = TimeSpan.FromSeconds(1), Check = TimeSpan.FromMilliseconds(200), Idle = TimeSpan.FromMilliseconds(600) };
    private static readonly SharedLockTimes Patient = Quick with { Statement = TimeSpan.FromMinutes(1), Turn = TimeSpan.FromMinutes(10) };
    private static readonly string Server = Environment.GetEnvironmentVariable(PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable) ?? "";
    private readonly string _application = "locks-" + Guid.NewGuid().ToString("n")[..12];
    private readonly string _prefix = Guid.NewGuid().ToString("n")[..12] + "-";
    private readonly Lines _log = new();
    // A database of its own: locks taken back while a handover test keeps its gate closed count as lost, rightly.
    private readonly string _name = "shared_locks_" + Guid.NewGuid().ToString("n")[..12];
    private string Database => new NpgsqlConnectionStringBuilder(Server) { Database = _name, Pooling = false }.ConnectionString;

    public Task InitializeAsync() => Server == "" ? Task.CompletedTask : ExecuteAsync(Server, $"CREATE DATABASE {_name}");
    public Task DisposeAsync() => Server == "" ? Task.CompletedTask : ExecuteAsync(Server, $"DROP DATABASE IF EXISTS {_name} WITH (FORCE)");


    private IConfiguration Config(string application, int? port = null, string? database = null)
    {
        var builder = new NpgsqlConnectionStringBuilder(database ?? Database) { ApplicationName = application };
        if (port is not null) (builder.Host, builder.Port) = ("127.0.0.1", port.Value);
        return new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["ConnectionStrings:Postgres"] = builder.ConnectionString }).Build();
    }

    private PostgresSessionExpiryLock Backend(int? port = null, SharedLockTimes? times = null) =>
        PostgresSessionExpiryLock.WithTimes(Config(_application, port), times ?? Quick, _log);
    private PostgresSessionExpiryLock Other() => PostgresSessionExpiryLock.WithTimes(Config(_application + "-other"), Quick);
    private string Id(int i) => _prefix + i;

    private async Task<T> SqlAsync<T>(string sql)
    {
        await using var connection = new NpgsqlConnection(Database);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        return (T)(await command.ExecuteScalarAsync())!;
    }
    private Task<long> ConnectionsAsync() => SqlAsync<long>($"SELECT count(*) FROM pg_stat_activity WHERE application_name = '{_application}'");
    private Task<long> LocksAsync() => SqlAsync<long>($"SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE a.application_name = '{_application}' AND l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted");
    private Task<long> KillAsync() => SqlAsync<long>($"SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE application_name = '{_application}'");

    private static async Task UntilAsync(Func<Task<bool>> done, string what)
    {
        for (var clock = Stopwatch.StartNew(); !await done(); await Task.Delay(50))
            Assert.True(clock.Elapsed < TimeSpan.FromSeconds(15), what);
    }

    [PostgreSqlFact]
    public async Task Two_hundred_locks_take_one_connection_and_are_released_one_by_one()
    {
        // How fast is not the point here: a slow machine may take its time for all of them.
        var one = Backend(times: Patient);
        var two = Other();
        var held = await Task.WhenAll(Enumerable.Range(0, 200).Select(i => one.TryAcquireAsync(Id(i))));
        Assert.All(held, Assert.NotNull);
        Assert.Equal((1, 200), (await ConnectionsAsync(), await LocksAsync()));
        Assert.Null(await one.TryAcquireAsync(Id(7)));
        Assert.Null(await two.TryAcquireAsync(Id(7)));

        await held[7]!.DisposeAsync();
        await using (var now = await two.TryAcquireAsync(Id(7))) Assert.NotNull(now);
        Assert.Null(await two.TryAcquireAsync(Id(8)));
        // A second release of the same lease must not free the lock its next holder has.
        await using (var again = await one.TryAcquireAsync(Id(7)))
        {
            Assert.NotNull(again);
            await held[7]!.DisposeAsync();
            Assert.Null(await two.TryAcquireAsync(Id(7)));
        }
        await Task.WhenAll(held.Select(h => h!.DisposeAsync().AsTask()));
        Assert.Equal(0, await LocksAsync());
        await UntilAsync(async () => await ConnectionsAsync() == 0, "the idle connection did not close");
        await using var later = await one.TryAcquireAsync(Id(7));
        Assert.NotNull(later);
    }

    [PostgreSqlFact]
    public async Task Of_many_requests_for_one_session_exactly_one_gets_the_lock()
    {
        var (one, two) = (Backend(), Other());
        for (var round = 0; round < 20; round++)
        {
            var asked = await Task.WhenAll(Enumerable.Range(0, 30).Select(i => (i % 2 == 0 ? one : two).TryAcquireAsync(Id(round))));
            Assert.Single(asked, a => a is not null);
            await asked.Single(a => a is not null)!.DisposeAsync();
        }
    }

    [PostgreSqlFact]
    public async Task Reacquisition_is_optional_per_lock_on_the_same_connection()
    {
        var one = Backend();
        await using var a = await one.TryAcquireAsync(Id(1));
        await using var b = await one.TryAcquireWithoutReacquireAsync(Id(2));
        Assert.NotNull(a);
        Assert.NotNull(b);
        Assert.Equal(1, await KillAsync());
        await one.EnsureKeptAsync(Id(1));
        await Assert.ThrowsAsync<SessionLockLostException>(() => one.EnsureKeptAsync(Id(2)));
        Assert.Equal(1, await LocksAsync());
        await using var next = await Other().TryAcquireAsync(Id(2));
        Assert.NotNull(next);
    }

    [PostgreSqlFact]
    public async Task After_the_connection_was_killed_the_locks_are_taken_back_without_a_request()
    {
        var one = Backend();
        await using var a = await one.TryAcquireAsync(Id(1));
        await using var b = await one.TryAcquireAsync(Id(2));
        Assert.Equal(1, await KillAsync());
        await UntilAsync(async () => await LocksAsync() == 2, "the locks did not come back");
        Assert.Equal(1, await ConnectionsAsync());
        Assert.False(one.IsLost(Id(1)) || one.IsLost(Id(2)));
        Assert.Null(await Other().TryAcquireAsync(Id(1)));
        await a!.DisposeAsync();
        await using var next = await Other().TryAcquireAsync(Id(1));
        Assert.NotNull(next);
    }

    [PostgreSqlFact]
    public async Task A_watch_that_ended_for_lack_of_memory_starts_again_with_the_next_request()
    {
        // The line the watch writes when it has replaced the connection is where the memory runs out.
        var log = new OutOfMemoryOnce("connection was replaced");
        var one = PostgresSessionExpiryLock.WithTimes(Config(_application), Quick, log);
        await using var a = await one.TryAcquireAsync(Id(1));
        await KillAsync();
        await UntilAsync(() => Task.FromResult(log.Thrown), "the watch did not get to replace the connection");
        // Several checks later nothing has come back: this watch has really ended.
        await Task.Delay(Quick.Check * 5);
        Assert.Equal(0, await LocksAsync());

        await using var b = await one.TryAcquireAsync(Id(2));
        Assert.NotNull(b);
        Assert.Equal(2, await LocksAsync());
        await KillAsync();
        await UntilAsync(async () => await LocksAsync() == 2, "nobody watches the connection any more");
        Assert.False(one.IsLost(Id(1)) || one.IsLost(Id(2)));
    }

    private sealed class OutOfMemoryOnce(string at) : ILogger
    {
        private volatile bool _thrown;
        public bool Thrown => _thrown;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (_thrown || !formatter(state, exception).Contains(at, StringComparison.Ordinal)) return;
            _thrown = true;
            throw new OutOfMemoryException();
        }
    }

    [PostgreSqlFact]
    public async Task A_lock_another_backend_got_meanwhile_is_lost_and_its_new_holder_keeps_it()
    {
        var two = Other();
        // The watch would win the race otherwise.
        var one = Backend(times: Quick with { Check = TimeSpan.FromSeconds(3) });
        var lost = await one.TryAcquireAsync(Id(1));
        await using var kept = await one.TryAcquireAsync(Id(2));
        await KillAsync();
        IAsyncDisposable? taken = null;
        await UntilAsync(async () => (taken = await two.TryAcquireAsync(Id(1))) is not null, "the other backend did not get the lock");
        await using (var trigger = await one.TryAcquireAsync(Id(3))) Assert.NotNull(trigger);

        Assert.True(one.IsLost(Id(1)));
        Assert.False(one.IsLost(Id(2)));
        Assert.Contains(_log.All, l => l.Contains("Lost the lock") && l.Contains(Id(1)));
        Assert.Null(await two.TryAcquireAsync(Id(2)));
        // Free in the database, but its old holder in this process is still at work.
        await taken!.DisposeAsync();
        Assert.Null(await one.TryAcquireAsync(Id(1)));
        await using var newest = await two.TryAcquireAsync(Id(1));
        Assert.NotNull(newest);
        await lost!.DisposeAsync();
        Assert.False(one.IsLost(Id(1)));
        Assert.Null(await one.TryAcquireAsync(Id(1)));
        Assert.Null(await Other().TryAcquireAsync(Id(1)));
    }

    [PostgreSqlFact]
    public async Task A_dead_network_is_noticed_and_the_locks_left_on_the_server_are_taken_over()
    {
        await using var proxy = new Proxy();
        var one = Backend(proxy.Port);
        await using var held = await one.TryAcquireAsync(Id(1));
        Assert.NotNull(held);
        // The server hears nothing of it: its side of the connection stays open and keeps the lock.
        proxy.FreezeCurrent();
        await UntilAsync(() => Task.FromResult(_log.All.Any(l => l.Contains("1 of 1 locks taken back"))), "the dead connection was not noticed");
        Assert.False(one.IsLost(Id(1)));
        Assert.Equal((1, 1), (await ConnectionsAsync(), await LocksAsync()));
        await using var more = await one.TryAcquireAsync(Id(2));
        Assert.NotNull(more);
    }

    /// <summary>Cut off from the database, this process cannot know that its lock is somebody else's by now. It
    /// must not go on as if it still had it.</summary>
    [PostgreSqlFact]
    public async Task Without_the_server_s_word_nobody_counts_a_lock_as_kept()
    {
        await using var proxy = new Proxy();
        var one = Backend(proxy.Port, Quick with { Turn = TimeSpan.FromSeconds(3) });
        await using var held = await one.TryAcquireAsync(Id(1));
        await one.EnsureKeptAsync(Id(1));
        proxy.Freeze(true);
        Assert.Equal(1, await KillAsync());
        IAsyncDisposable? taken = null;
        await UntilAsync(async () => (taken = await Other().TryAcquireAsync(Id(1))) is not null, "the other backend did not get the lock");

        Assert.False(one.IsLost(Id(1)));
        await Assert.ThrowsAsync<DatabaseBusyException>(() => one.EnsureKeptAsync(Id(1)));
        proxy.Freeze(false);
        // The watch may still be in an attempt that hangs.
        await UntilAsync(async () =>
        {
            try { await one.EnsureKeptAsync(Id(1)); }
            catch (SessionLockLostException) { return true; }
            catch (DatabaseBusyException) { return false; }
            Assert.Fail("two holders");
            return false;
        }, "the loss was not reported");
        await taken!.DisposeAsync();
    }

    [PostgreSqlFact]
    public async Task A_short_outage_only_makes_the_question_wait()
    {
        await using var proxy = new Proxy();
        var one = Backend(proxy.Port, Quick with { Turn = TimeSpan.FromSeconds(60) });
        await using var held = await one.TryAcquireAsync(Id(1));
        proxy.Freeze(true);
        await KillAsync();
        var kept = one.EnsureKeptAsync(Id(1));
        await Task.Delay(1500);
        Assert.False(kept.IsCompleted);
        proxy.Freeze(false);
        await kept;
        Assert.Null(await Other().TryAcquireAsync(Id(1)));
        await held!.DisposeAsync();
        await Assert.ThrowsAsync<SessionLockLostException>(() => one.EnsureKeptAsync(Id(1)));
    }

    /// <summary>As on a managed server that keeps this right to itself.</summary>
    [PostgreSqlFact]
    public async Task Where_the_hub_may_not_end_its_old_connection_its_locks_wait_and_nobody_else_gets_them()
    {
        var name = "locks_" + Guid.NewGuid().ToString("n")[..12];
        await ExecuteAsync(Database, $"CREATE DATABASE {name}");
        await ExecuteAsync(Database, $"CREATE ROLE {name} LOGIN PASSWORD '{name}'");
        try
        {
            var own = new NpgsqlConnectionStringBuilder(Database) { Database = name }.ConnectionString;
            await ExecuteAsync(own, "REVOKE EXECUTE ON FUNCTION pg_terminate_backend(int, bigint) FROM PUBLIC");
            var limited = new NpgsqlConnectionStringBuilder(own) { Username = name, Password = name }.ConnectionString;
            await using var proxy = new Proxy();
            var one = PostgresSessionExpiryLock.WithTimes(Config(_application, proxy.Port, limited), Quick, _log);
            var two = PostgresSessionExpiryLock.WithTimes(Config(_application + "-other", null, limited), Quick);
            await using var kept = await one.TryAcquireAsync(Id(1));
            var released = await one.TryAcquireAsync(Id(2));
            proxy.FreezeCurrent();
            await UntilAsync(() => Task.FromResult(_log.All.Any(l => l.Contains("does not let the hub end"))), "the refusal was not noticed");
            Assert.Equal(2, await ConnectionsAsync());

            // Everything else goes on, on the new connection.
            await using (var more = await one.TryAcquireAsync(Id(3))) Assert.NotNull(more);
            await released!.DisposeAsync();
            Assert.False(one.IsLost(Id(1)));
            foreach (var i in new[] { 1, 2 }) Assert.Null(await two.TryAcquireAsync(Id(i)));
            Assert.Null(await one.TryAcquireAsync(Id(2)));

            // The server gives the old connection up by itself in the end.
            Assert.Equal(1, await SqlAsync<long>($"SELECT count(pg_terminate_backend(pid)) FROM (SELECT pid FROM pg_stat_activity WHERE application_name = '{_application}' ORDER BY backend_start LIMIT 1) old"));
            await UntilAsync(async () => { await using var now = await two.TryAcquireAsync(Id(2)); return now is not null; }, "the released lock stayed taken");
            await UntilAsync(() => Task.FromResult(_log.All.Any(l => l.Contains("1 of 1 locks taken back"))), "the held lock was not taken over");
            Assert.False(one.IsLost(Id(1)));
            Assert.Null(await two.TryAcquireAsync(Id(1)));
        }
        finally
        {
            await ExecuteAsync(Database, $"DROP DATABASE IF EXISTS {name} WITH (FORCE)");
            await ExecuteAsync(Database, $"DROP ROLE IF EXISTS {name}");
        }
    }

    [PostgreSqlFact]
    public async Task Only_the_very_same_connection_is_ended()
    {
        await using var admin = new NpgsqlConnection(Database);
        await admin.OpenAsync();
        await using var old = new NpgsqlConnection(new NpgsqlConnectionStringBuilder(Database) { Pooling = false }.ConnectionString);
        await old.OpenAsync();
        var marker = Random.Shared.Next();
        await using (var mark = new NpgsqlCommand($"SELECT pg_advisory_lock_shared({SharedAdvisoryLocks.MarkerSpace}, {marker})", old)) await mark.ExecuteNonQueryAsync();
        var started = await SqlAsync<string>($"SELECT backend_start::text FROM pg_stat_activity WHERE pid = {old.ProcessID}");
        var same = new SharedAdvisoryLocks.Backend(old.ProcessID, started, marker);
        Task<HashSet<int>> EndAsync(SharedAdvisoryLocks.Backend backend) => SharedAdvisoryLocks.EndAsync(admin, [backend], TimeSpan.FromSeconds(5), end: true);

        // The number was given to another process since.
        Assert.Empty(await EndAsync(same with { Started = "2020-01-01 00:00:00+00" }));
        Assert.Empty(await EndAsync(same with { Marker = marker ^ 1 }));
        // A pooler reset the connection and gave it to its next client: same process, same start.
        await using (var reset = new NpgsqlCommand("DISCARD ALL", old)) await reset.ExecuteNonQueryAsync();
        Assert.Empty(await EndAsync(same));
        await using (var again = new NpgsqlCommand($"SELECT pg_advisory_lock_shared({SharedAdvisoryLocks.MarkerSpace}, {marker})", old)) await again.ExecuteNonQueryAsync();
        Assert.Equal([old.ProcessID], await EndAsync(same));
        await UntilAsync(async () => await SqlAsync<long>($"SELECT count(*) FROM pg_stat_activity WHERE pid = {old.ProcessID}") == 0, "the connection is still there");
    }

    private static async Task ExecuteAsync(string database, string sql)
    {
        await using var connection = new NpgsqlConnection(new NpgsqlConnectionStringBuilder(database) { Pooling = false }.ConnectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync();
    }

    [PostgreSqlFact]
    public async Task While_the_database_is_unreachable_requests_end_in_time_and_everything_works_afterwards()
    {
        await using var proxy = new Proxy();
        var one = Backend(proxy.Port, Quick with { Turn = TimeSpan.FromSeconds(2) });
        await using var held = await one.TryAcquireAsync(Id(1));
        proxy.Freeze(true);
        var clock = Stopwatch.StartNew();
        var asked = await Task.WhenAll(Enumerable.Range(2, 20).Select(async i => await Record.ExceptionAsync(() => one.TryAcquireAsync(Id(i)))));
        Assert.All(asked, e => Assert.True(e is not null && DatabaseBusy.Is(e), e?.ToString() ?? "no error"));
        Assert.InRange(clock.Elapsed, TimeSpan.Zero, TimeSpan.FromSeconds(12));
        proxy.Freeze(false);
        await UntilAsync(async () => await LocksAsync() == 1, "the lock did not come back");
        Assert.False(one.IsLost(Id(1)));
        foreach (var i in Enumerable.Range(2, 20)) await using (var now = await one.TryAcquireAsync(Id(i))) Assert.NotNull(now);
    }

    [PostgreSqlFact]
    public async Task A_cancelled_request_leaves_no_lock_and_the_other_locks_alone()
    {
        await using var proxy = new Proxy();
        var one = Backend(proxy.Port);
        await using var held = await one.TryAcquireAsync(Id(0));
        for (var i = 1; i <= 60; i++)
        {
            using var stop = new CancellationTokenSource();
            var asked = one.TryAcquireAsync(Id(i), stop.Token);
            await Task.Delay(TimeSpan.FromMicroseconds(i * 40));
            await stop.CancelAsync();
            try { if (await asked is { } got) await got.DisposeAsync(); }
            catch (OperationCanceledException) { /* As good as a lock: which of the two depends on the moment. */ }
        }
        // Cancelled while its statement is on the way: it is answered only after the cancellation.
        proxy.Delay = TimeSpan.FromMilliseconds(300);
        using (var stop = new CancellationTokenSource())
        {
            var asked = one.TryAcquireAsync(Id(100), stop.Token);
            await UntilAsync(async () => await LocksAsync() == 2, "the server did not get the statement");
            await stop.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => asked);
        }
        proxy.Delay = TimeSpan.Zero;
        Assert.Equal((1, 1), (await ConnectionsAsync(), await LocksAsync()));
        Assert.DoesNotContain(_log.All, l => l.Contains("replaced"));
        await using var next = await Other().TryAcquireAsync(Id(100));
        Assert.NotNull(next);
    }

    private sealed class Lines : ILogger
    {
        public ConcurrentQueue<string> All { get; } = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            All.Enqueue(formatter(state, exception));
    }

    /// <summary>A network that can stop carrying anything without closing a connection.</summary>
    private sealed class Proxy : IAsyncDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _end = new();
        private readonly ConcurrentBag<Task> _tasks = [];
        private volatile bool _frozen;
        private volatile int _deadUpTo, _opened;
        public TimeSpan Delay { get; set; }
        public int Port { get; }

        public Proxy()
        {
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _tasks.Add(AcceptAsync());
        }

        public void Freeze(bool on)
        {
            if (on) _deadUpTo = _opened;
            _frozen = on;
        }

        public void FreezeCurrent() => _deadUpTo = _opened;

        private async Task AcceptAsync()
        {
            var target = new NpgsqlConnectionStringBuilder(Server);
            try
            {
                while (true)
                {
                    var client = await _listener.AcceptTcpClientAsync(_end.Token);
                    _tasks.Add(CarryAsync(client, Interlocked.Increment(ref _opened), target));
                }
            }
            catch (OperationCanceledException) { /* The test is over. */ }
        }

        private async Task CarryAsync(TcpClient client, int number, NpgsqlConnectionStringBuilder target)
        {
            using (client)
            using (var server = new TcpClient { NoDelay = true })
            {
                client.NoDelay = true;
                if (_frozen) _deadUpTo = Math.Max(_deadUpTo, number);
                try
                {
                    await server.ConnectAsync(target.Host!, target.Port, _end.Token);
                    await Task.WhenAny(CopyAsync(client, server, number, false), CopyAsync(server, client, number, true));
                }
                catch (Exception e) when (e is OperationCanceledException or IOException or SocketException) { return; }
                // A dead network does not tell the server that the client is gone.
                if (number <= _deadUpTo) await Task.Delay(Timeout.Infinite, _end.Token).ContinueWith(_ => { }, TaskScheduler.Default);
            }
        }

        private async Task CopyAsync(TcpClient from, TcpClient to, int number, bool answer)
        {
            var buffer = new byte[8192];
            try
            {
                while (await from.GetStream().ReadAsync(buffer, _end.Token) is var read and > 0)
                {
                    if (answer && Delay > TimeSpan.Zero) await Task.Delay(Delay, _end.Token);
                    if (number > _deadUpTo) await to.GetStream().WriteAsync(buffer.AsMemory(0, read), _end.Token);
                }
            }
            catch (Exception e) when (e is OperationCanceledException or IOException or SocketException or ObjectDisposedException) { Debug.WriteLine(e.GetType().Name); }
        }

        public async ValueTask DisposeAsync()
        {
            await _end.CancelAsync();
            _listener.Stop();
            await Task.WhenAll(_tasks);
            _end.Dispose();
        }
    }
}
