using System.Collections.Concurrent;
using System.Net;
using AgentHub.Api.Browser;
using AgentHub.Api.Persistence;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

public sealed partial class KubernetesBrowserServiceTests
{
    [PostgreSqlTheory]
    [InlineData(true, false)]
    [InlineData(false, false)]
    [InlineData(false, true)]
    public async Task SweepDuringAdoption_GivesTheNewWaiterItsFullTimeout(bool ready, bool nearDeadline)
    {
        await using var db = await BrowserDatabase.CreateAsync();
        const int timeout = 600;
        if (nearDeadline) db.Configuration["Browser:StartupTimeoutSeconds"] = timeout.ToString();
        var session = Session(db.Ids[0]);
        var at = DateTime.UtcNow.AddSeconds(nearDeadline ? 1 - timeout : -420);
        var lease = BrowserLease.Pending(session.Id, "pending", [1]) with { CreatedAt = at, UpdatedAt = at };
        Assert.True(await db.Leases.TryCreateAsync(lease));
        var cluster = new DelayedBrowserCluster { Ready = ready, HoldFirstRead = true };
        cluster.Pods[session.Id] = lease.LeaseId;
        var waiter = db.Service(cluster).EnsureAsync(new(session), IPAddress.Loopback);
        try
        {
            await cluster.ReadEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            // Advance both timestamps by the same elapsed duration while the second start is waiting.
            if (nearDeadline)
                await db.ExecAsync("UPDATE browser_leases SET created_at=created_at-interval '6 minutes', updated_at=updated_at-interval '6 minutes'");
            var sweep = new BrowserReconcileService(db.Configuration, db.Leases, new FixedSessionStore(session),
                cluster, db.Service(cluster), new PostgresBrowserSessionLock(db.Configuration), new Runs(null),
                Microsoft.Extensions.Logging.Abstractions.NullLogger<BrowserReconcileService>.Instance);
            await sweep.ReconcileAsync(default);
            Assert.Equal(0, cluster.Deletes);
            Assert.Equal(ready ? BrowserPhase.Running : BrowserPhase.Pending,
                (await db.Leases.GetBySessionAsync(session.Id))!.Phase);
        }
        finally
        {
            cluster.Ready = true;
            cluster.AllowRead.TrySetResult();
            await ObserveAsync([waiter]);
        }
        await waiter;
        Assert.Equal(lease.LeaseId, (await db.Leases.GetBySessionAsync(session.Id))!.LeaseId);
        Assert.Equal(0, cluster.Creates);
    }

    [PostgreSqlFact]
    public async Task SlowCreates_ShareOneConnectionAndLeaveThePoolFree()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var cluster = new DelayedBrowserCluster { HoldCreate = true, Ready = true };
        var service = db.Service(cluster);
        var starts = Enumerable.Range(0, 10).Select(i =>
            service.EnsureAsync(new(Session(db.Ids[i])), IPAddress.Loopback)).ToArray();
        try
        {
            await UntilAsync(() => cluster.Creating == starts.Length);
            await using var pool1 = await PostgresDataSources.Locks(db.Configuration).OpenConnectionAsync();
            await using var pool2 = await PostgresDataSources.Locks(db.Configuration).OpenConnectionAsync();
            await using var count = new NpgsqlCommand("""
                SELECT count(DISTINCT pid) FROM pg_locks JOIN pg_stat_activity USING (pid)
                WHERE application_name = @app AND locktype='advisory' AND granted
                AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND objsubid=1
                AND ((classid::bigint << 32) | objid::bigint) IN (SELECT hashtextextended(id,0) FROM sessions)
                """, pool1);
            count.Parameters.AddWithValue("app", db.ApplicationName);
            Assert.Equal(1L, await count.ExecuteScalarAsync());
        }
        finally { cluster.AllowCreate.TrySetResult(); await ObserveAsync(starts); }
        await Task.WhenAll(starts);
    }

    [PostgreSqlTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LostConnectionDuringCreate_AnotherReplicaCanAdoptOrReplace(bool replace)
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var cluster = new DelayedBrowserCluster { HoldCreate = true, Ready = true };
        var first = await StartAndDisconnectAsync(db, cluster);
        var b = db.Service(cluster);
        if (replace)
        {
            // The late CREATE gets a name conflict once the next lease has its own pod.
            await b.StopAsync(db.Ids[0]);
            cluster.HoldCreate = false;
            await b.EnsureAsync(new(Session(db.Ids[0])), IPAddress.Loopback);
            cluster.AllowCreate.TrySetException(new InvalidOperationException("Pod already exists"));
            await Assert.ThrowsAsync<InvalidOperationException>(() => first);
            Assert.Single(cluster.Pods);
            Assert.Equal(1, cluster.Deletes);
            return;
        }
        var second = b.EnsureAsync(new(Session(db.Ids[0])), IPAddress.Loopback);
        try { await cluster.ReadEntered.Task.WaitAsync(TimeSpan.FromSeconds(5)); }
        finally { cluster.AllowCreate.TrySetResult(); }
        await Task.WhenAll(first, second);
        Assert.Equal(1, cluster.Creating);
        Assert.Single(cluster.Pods);
    }

    [PostgreSqlTheory]
    [InlineData(true, true)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(false, false)]
    public async Task LateCreateReply_LeavesTheAdoptedPodAlone(bool ready, bool cancel)
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var cluster = new DelayedBrowserCluster { HoldReply = true, Ready = ready };
        var first = await StartAndDisconnectAsync(db, cluster);
        var second = db.Service(cluster).EnsureAsync(new(Session(db.Ids[0])), IPAddress.Loopback);
        await cluster.ReadEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        if (ready) await second;
        Exception error = cancel ? new OperationCanceledException() : new HttpRequestException("No reply");
        cluster.AllowCreate.TrySetException(error);
        Assert.Same(error, await Record.ExceptionAsync(() => first));
        cluster.Ready = true;
        await second;
        Assert.Single(cluster.Pods);
        Assert.Equal(0, cluster.Deletes);
        Assert.Equal(1, cluster.Creates);
    }

    private static async Task<Task<BrowserConnection>> StartAndDisconnectAsync(BrowserDatabase db, DelayedBrowserCluster cluster)
    {
        var app = "create_" + Guid.NewGuid().ToString("N");
        var named = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Postgres"] = new NpgsqlConnectionStringBuilder(db.Configuration["ConnectionStrings:Postgres"])
                { ApplicationName = app }.ConnectionString
        }).Build();
        var a = Service(db.Leases, cluster, new RecordingArtifacts(), new PostgresBrowserSessionLock(named), configuration: db.Configuration);
        var first = a.EnsureAsync(new(Session(db.Ids[0])), IPAddress.Loopback);
        await UntilAsync(() => cluster.Creating == 1 && (!cluster.HoldReply || !cluster.Pods.IsEmpty));
        await db.ExecAsync($"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND application_name='{app}'");
        return first;
    }

    [PostgreSqlFact]
    public async Task StopWaitsForLegacyHolder_AheadOfLaterStartsAndCancelledWaiters()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        await using var old = new NpgsqlConnection(db.Configuration["ConnectionStrings:Postgres"]);
        await old.OpenAsync();
        var id = Guid.NewGuid().ToString("N");
        await using var take = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", old);
        take.Parameters.AddWithValue(id);
        await using var transaction = await old.BeginTransactionAsync();
        await take.ExecuteNonQueryAsync();
        var a = new PostgresBrowserSessionLock(db.Configuration);
        var b = new PostgresBrowserSessionLock(db.Configuration);
        var stop = a.AcquireForStopAsync(id, default);
        await using var probe = new NpgsqlCommand("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0))", old);
        probe.Parameters.AddWithValue("browser-turn:" + id);
        // Probe outside the holder's transaction so a successful probe immediately lets the stop through.
        await using var watcher = new NpgsqlConnection(db.Configuration["ConnectionStrings:Postgres"]);
        await watcher.OpenAsync();
        probe.Connection = watcher;
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (await probe.ExecuteScalarAsync(limit.Token) is true) await Task.Delay(10, limit.Token);
        Assert.False(stop.IsCompleted);
        using var cancel = new CancellationTokenSource();
        var cancelled = b.AcquireAsync(id, cancel.Token);
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => cancelled);
        var start = b.AcquireAsync(id, limit.Token);
        await transaction.CommitAsync();
        await using (await stop.WaitAsync(limit.Token)) Assert.False(start.IsCompleted);
        await using var next = await start;
    }

    [PostgreSqlFact]
    public async Task ReadinessWait_DoesNotOccupyLockPool_AcrossReplicasAndSessions()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var cluster = new DelayedBrowserCluster();
        var services = Enumerable.Range(0, 3).Select(_ => db.Service(cluster)).ToArray();
        var starts = Enumerable.Range(0, 24).Select(i => services[i % 3].EnsureAsync(
            new(Session(db.Ids[i])), IPAddress.Loopback)).ToArray();
        try
        {
            await UntilAsync(() => cluster.Pods.Count == 24);
            // Timeout=2: keeping even one pool connection per readiness wait would strand
            // the other 22 starts. Holding readiness beyond it reproduces the original failure.
            await Task.Delay(2500);
            Assert.All(starts, task => Assert.False(task.IsCompleted));
            cluster.Ready = true;
            Assert.Equal(24, (await Task.WhenAll(starts)).Length);
            Assert.Equal(24, cluster.Creates);
        }
        finally { cluster.Ready = true; await ObserveAsync(starts); }
    }

    [PostgreSqlFact]
    public async Task ConcurrentStarts_AcrossReplicas_AdoptOnePendingPod()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var cluster = new DelayedBrowserCluster();
        var starts = Enumerable.Range(0, 6).Select(_ => db.Service(cluster).EnsureAsync(
            new(Session(db.Ids[0])), IPAddress.Loopback)).ToArray();
        try
        {
            await UntilAsync(() => cluster.Reads >= 6);
            Assert.Equal(1, cluster.Creates);
            cluster.Ready = true;
            await Task.WhenAll(starts);
            Assert.Equal(1, cluster.Creates);
        }
        finally { cluster.Ready = true; await ObserveAsync(starts); }
    }

    [PostgreSqlFact]
    public async Task StopDuringReadiness_RejectsOldWaiter_AndStartDuringStopWaits()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var cluster = new DelayedBrowserCluster { HoldRead = true, HoldDelete = true };
        var first = db.Service(cluster).EnsureAsync(new(Session(db.Ids[0])), IPAddress.Loopback);
        await cluster.ReadEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var stop = db.Service(cluster).StopAsync(db.Ids[0]);
        await cluster.DeleteEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var replacement = db.Service(cluster).EnsureAsync(new(Session(db.Ids[0])), IPAddress.Loopback);
        Assert.Equal(1, cluster.Creates);
        cluster.AllowDelete.TrySetResult();
        await stop.WaitAsync(TimeSpan.FromSeconds(5));
        await UntilAsync(() => cluster.Creates == 2);
        cluster.Ready = true;
        cluster.AllowRead.TrySetResult();
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => first);
        Assert.Contains("stopped or superseded", error.Message);
        await replacement;
        Assert.Single(cluster.Pods);
        Assert.Equal(1, cluster.Deletes);
        Assert.Equal(BrowserPhase.Running, (await db.Leases.GetBySessionAsync(db.Ids[0]))!.Phase);
    }

    [PostgreSqlFact]
    public async Task StopDuringReadiness_LeavesNoPod_AndWaiterReportsStopped()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var cluster = new DelayedBrowserCluster();
        var start = db.Service(cluster).EnsureAsync(new(Session(db.Ids[0])), IPAddress.Loopback);
        await cluster.ReadEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await db.Service(cluster).StopAsync(db.Ids[0]).WaitAsync(TimeSpan.FromSeconds(5));
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => start);
        Assert.Contains("stopped or superseded", error.Message);
        Assert.Empty(cluster.Pods);
        Assert.Null(await db.Leases.GetBySessionAsync(db.Ids[0]));
    }

    [PostgreSqlFact]
    public async Task CancelledOldWaiter_DoesNotDeleteReplacement()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var cluster = new DelayedBrowserCluster { HoldRead = true };
        using var cancel = new CancellationTokenSource();
        var first = db.Service(cluster).EnsureAsync(new(Session(db.Ids[0])), IPAddress.Loopback, cancel.Token);
        await cluster.ReadEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await db.Service(cluster).StopAsync(db.Ids[0]);
        var replacement = db.Service(cluster).EnsureAsync(new(Session(db.Ids[0])), IPAddress.Loopback);
        await UntilAsync(() => cluster.Creates == 2);
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
        Assert.Single(cluster.Pods);
        Assert.Equal(1, cluster.Deletes);
        cluster.Ready = true;
        cluster.AllowRead.TrySetResult();
        await replacement;
    }

    private static async Task UntilAsync(Func<bool> condition)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        while (!condition()) await Task.Delay(20, timeout.Token);
    }

    private static async Task ObserveAsync(Task[] tasks)
    {
        // A failed assertion still releases and observes every start; cleanup failures must
        // not replace the original regression failure.
        try { await Task.WhenAll(tasks).WaitAsync(TimeSpan.FromSeconds(15)); }
        catch (NpgsqlException error) { System.Diagnostics.Trace.WriteLine(error); }
        catch (TimeoutException error) { System.Diagnostics.Trace.WriteLine(error); }
        catch (InvalidOperationException error) { System.Diagnostics.Trace.WriteLine(error); }
        catch (OperationCanceledException error) { System.Diagnostics.Trace.WriteLine(error); }
    }

    private sealed class DelayedBrowserCluster : IBrowserClusterClient
    {
        public ConcurrentDictionary<string, string> Pods { get; } = new();
        public volatile bool Ready;
        public bool HoldFirstRead, HoldRead, HoldDelete, HoldCreate, HoldReply;
        public int Creating;
        public readonly TaskCompletionSource AllowCreate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Creates, Reads, Deletes;
        public readonly TaskCompletionSource ReadEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource DeleteEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource AllowRead = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource AllowDelete = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public async Task CreateAsync(BrowserPodResources resources, CancellationToken ct = default)
        {
            Interlocked.Increment(ref Creating);
            if (HoldCreate) await AllowCreate.Task.WaitAsync(ct);
            var labels = resources.Pod.Metadata.Labels;
            Assert.True(Pods.TryAdd(labels["agenthub.dev/session"], labels[BrowserPodSpecFactory.LeaseLabel]));
            Created.Enqueue(resources);
            Interlocked.Increment(ref Creates);
            if (HoldReply) await AllowCreate.Task.WaitAsync(ct);
        }
        public async Task<BrowserPodSnapshot?> GetAsync(string ns, string id, CancellationToken ct = default)
        {
            var read = Interlocked.Increment(ref Reads);
            var lease = Pods.GetValueOrDefault(id);
            ReadEntered.TrySetResult();
            if (HoldRead || (HoldFirstRead && read == 1)) await AllowRead.Task.WaitAsync(ct);
            return lease is null ? null : new("127.0.0.2", Ready, null, lease);
        }
        /// <summary>The pod is still there when the time to stop is over.</summary>
        public bool Stuck;
        public readonly ConcurrentQueue<BrowserPodResources> Created = new();
        public async Task<bool> DeleteAsync(string ns, string id, CancellationToken ct = default)
        {
            DeleteEntered.TrySetResult();
            if (HoldDelete) await AllowDelete.Task.WaitAsync(ct);
            Interlocked.Increment(ref Deletes);
            if (Stuck) return false;
            Pods.TryRemove(id, out _);
            return true;
        }
        public Task<IReadOnlyCollection<string>> ListSessionIdsAsync(string ns, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyCollection<string>>(Pods.Keys.ToArray());
    }

    private sealed class BrowserDatabase : IAsyncDisposable
    {
        private readonly string admin;
        private readonly string schema;
        private readonly IConfiguration config;
        public PostgresBrowserLeaseStore Leases { get; }
        public IConfiguration Configuration => config;
        public string ApplicationName => schema;
        public string[] Ids { get; } = Enumerable.Range(0, 40).Select(_ => Guid.NewGuid().ToString("N")).ToArray();
        private BrowserDatabase(string admin, string schema, IConfiguration config)
        { this.admin = admin; this.schema = schema; this.config = config; Leases = new(config); }
        public static async Task<BrowserDatabase> CreateAsync()
        {
            var admin = Environment.GetEnvironmentVariable("AGENTHUB_TEST_POSTGRES_CONNECTION_STRING")!;
            var schema = "browser_" + Guid.NewGuid().ToString("N");
            await using var connection = new NpgsqlConnection(admin);
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand($"CREATE SCHEMA {schema}; CREATE TABLE {schema}.sessions (id text PRIMARY KEY); INSERT INTO {schema}.sessions VALUES ('session-1'); INSERT INTO {schema}.sessions SELECT 's-' || i FROM generate_series(0,39) i", connection);
            await command.ExecuteNonQueryAsync();
            var cs = new NpgsqlConnectionStringBuilder(admin) { SearchPath = schema, ApplicationName = schema, Timeout = 2 }.ConnectionString;
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
            {
                ["ConnectionStrings:Postgres"] = cs,
                ["Postgres:LockPoolSize"] = "2",
                ["Browser:StartupTimeoutSeconds"] = "15"
            }).Build();
            var db = new BrowserDatabase(admin, schema, config);
            await using var seed = new NpgsqlCommand($"INSERT INTO {schema}.sessions SELECT unnest(@ids)", connection);
            seed.Parameters.AddWithValue("ids", db.Ids);
            await seed.ExecuteNonQueryAsync();
            await db.Leases.InitializeAsync();
            return db;
        }
        public KubernetesBrowserService Service(IBrowserClusterClient cluster, IAgentPodIdentityResolver? pods = null, RunBlocks? blocks = null) =>
            KubernetesBrowserServiceTests.Service(Leases, cluster, new RecordingArtifacts(),
                new PostgresBrowserSessionLock(config), configuration: config, pods: pods, blocks: blocks);
        public async Task ExecAsync(string sql)
        {
            await using var connection = new NpgsqlConnection(config["ConnectionStrings:Postgres"]);
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand(sql, connection);
            await command.ExecuteNonQueryAsync();
        }
        public async ValueTask DisposeAsync()
        {
            // The pool limits are part of the proof. Only this schema's connections can go.
            PostgresDataSources.Shared(config).Clear();
            PostgresDataSources.Locks(config).Clear();
            await using var direct = new NpgsqlConnection(config["ConnectionStrings:Postgres"]);
            NpgsqlConnection.ClearPool(direct);
            await using var connection = new NpgsqlConnection(admin);
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand($"DROP SCHEMA {schema} CASCADE", connection);
            await command.ExecuteNonQueryAsync();
        }
    }
}
