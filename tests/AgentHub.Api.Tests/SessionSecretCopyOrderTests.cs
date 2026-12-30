using System.Collections.Concurrent;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// Two changes around one session's secret copies at once, the first held at the API server while
/// the second goes on (docs/session-secrets.md, "One writer per session"). The copies match the
/// store, the selections and the grants afterwards.
/// </summary>
[Collection("ScheduleClusterRig on Postgres")]
public class SessionSecretCopyOrderTests
{
    private const string One = "synthetic-value-one", Two = "synthetic-value-two", Name = "THE_SECRET";

    public static TheoryData<string> Deliveries => new() { "file", "env" };

    private static async Task<(ScheduleClusterRig Rig, string Id)> InteractiveAsync(string delivery, bool grant)
    {
        var rig = await ScheduleClusterRig.Start();
        rig.Record.Mode = SessionMode.Interactive;
        rig.Record.ProjectId = null;
        var id = (await rig.Service.UpsertSessionSecretAsync("owner", new(Name, delivery, One, null))).Id;
        rig.SeedCopies();
        if (grant) await rig.Service.GrantSessionSecretAsync("owner", "sid", id);
        return (rig, id);
    }

    /// <summary>Starts <paramref name="first"/>, holds its write to the copy, starts
    /// <paramref name="second"/> and lets it finish or wait before the held write goes through.</summary>
    private static async Task HeldAsync(ScheduleClusterRig rig, string delivery, Func<Task> first, Func<Task> second, int wait = 400)
    {
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        rig.HoldNext = (ScheduleClusterRig.CopyName(delivery), arrived, release);
        var late = first();
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var meanwhile = second();
        await Task.WhenAny(meanwhile, Task.Delay(wait));
        release.SetResult();
        await Task.WhenAll(late, meanwhile).WaitAsync(TimeSpan.FromSeconds(20));
    }

    [Theory, MemberData(nameof(Deliveries))]
    public async Task CopiesFollow_ValueChanges(string delivery)
    {
        var (rig, id) = await InteractiveAsync(delivery, grant: true);
        await using var _ = rig;
        // Something to write, so the held request is not a replace that changes nothing.
        rig.SeedCopies();

        await HeldAsync(rig, delivery, () => rig.Service.SyncSessionSecretsAsync("owner"),
            () => rig.Service.UpsertSessionSecretAsync("owner", new(Name, delivery, Two, null, id)));

        Assert.Equal(Two, rig.Copy(delivery)[Name]);
    }

    [Theory, MemberData(nameof(Deliveries))]
    public async Task CopiesFollow_GrantChanges(string delivery)
    {
        // Empty before and after: the second change's replace changes nothing and keeps the resourceVersion.
        var (rig, id) = await InteractiveAsync(delivery, grant: false);
        await using var _ = rig;

        await HeldAsync(rig, delivery, () => rig.Service.GrantSessionSecretAsync("owner", "sid", id),
            () => rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { SecretGrants = [] }));

        Assert.Empty(rig.Copy(delivery));
        Assert.Empty(SessionSecretGrants.Parse(rig.Record.SecretGrantIdsJson));
    }

    [Theory, MemberData(nameof(Deliveries))]
    public async Task CopiesFollow_SelectionChanges(string delivery)
    {
        var (rig, id) = await InteractiveAsync(delivery, grant: false);
        await using var _ = rig;
        rig.Record.ProjectId = "source";
        rig.SetProject(rig.Project("source") with { SecretIds = [id] });

        await HeldAsync(rig, delivery, () => rig.Service.SyncSessionSecretsAsync("owner"), () =>
        {
            rig.SetProject(rig.Project("source") with { SecretIds = [] });
            return rig.Service.SyncSessionSecretsAsync("owner");
        });

        Assert.Empty(rig.Copy(delivery));
    }

    [Theory, MemberData(nameof(Deliveries))]
    public async Task CopiesFollow_StoreChanges(string delivery)
    {
        await using var rig = await ScheduleClusterRig.Start();
        var id = (await rig.Service.UpsertSessionSecretAsync("owner", new(Name, delivery, One, null))).Id;
        rig.SetProject(rig.Project("source") with { SecretIds = [id] });
        rig.DropSecret(ScheduleClusterRig.CopyName("env"));
        rig.DropSecret(ScheduleClusterRig.CopyName("file"));

        await HeldAsync(rig, delivery, () => rig.Service.SyncSessionSecretsAsync("owner"),
            () => rig.Service.DeleteSessionSecretAsync("owner", id));

        Assert.False(rig.Copy(delivery).ContainsKey(Name));
    }

    [Theory, MemberData(nameof(Deliveries))]
    public async Task CopiesFollow_SessionRemoval(string delivery)
    {
        var (rig, _) = await InteractiveAsync(delivery, grant: true);
        await using var __ = rig;
        rig.SeedCopies();

        await HeldAsync(rig, delivery, () => rig.Service.SyncSessionSecretsAsync("owner"),
            () => rig.Service.DeleteSessionAsync("owner", "sid"));

        Assert.False(rig.HasSecret(ScheduleClusterRig.CopyName("file")));
        Assert.False(rig.HasSecret(ScheduleClusterRig.CopyName("env")));
    }

    [Theory, MemberData(nameof(Deliveries))]
    public async Task Cleanup_HandlesEitherCopy(string delivery)
    {
        var (rig, _) = await InteractiveAsync(delivery, grant: true);
        await using var __ = rig;
        rig.RecordDeleted = true;
        rig.DropSecret(ScheduleClusterRig.CopyName(delivery == "env" ? "file" : "env"));

        await rig.Service.SyncSessionSecretsAsync("owner");

        Assert.False(rig.HasSecret(ScheduleClusterRig.CopyName(delivery)));
    }

    [Fact]
    public async Task RepeatedConflicts_WithdrawTheCopies()
    {
        var (rig, id) = await InteractiveAsync("env", grant: true);
        await using var _ = rig;
        rig.CopyConflicts = true;

        await rig.Service.DeleteSessionSecretAsync("owner", id);

        Assert.False(rig.HasSecret(ScheduleClusterRig.CopyName("env")));
        Assert.False(rig.HasSecret(ScheduleClusterRig.CopyName("file")));
    }

    [Fact]
    public async Task UnchangedCopy_KeepsItsVersion()
    {
        var (rig, _) = await InteractiveAsync("env", grant: true);
        await using var __ = rig;
        var before = rig.SecretVersion(ScheduleClusterRig.CopyName("env"));

        await rig.Service.SyncSessionSecretsAsync("owner");

        Assert.Equal(before, rig.SecretVersion(ScheduleClusterRig.CopyName("env")));
    }

    [Fact]
    public async Task GrantAnswer_ReplacesAnInactiveEntry()
    {
        var (rig, id) = await InteractiveAsync("env", grant: false);
        await using var _ = rig;
        rig.Record.SecretGrantIdsJson = SessionSecretGrants.Serialize([new(id, true, "inherited", "gone")]);

        await rig.Service.GrantSessionSecretAsync("owner", "sid", id);
        await rig.Service.SyncSessionSecretsAsync("owner");

        Assert.Equal(new StoredSessionSecretGrant(id, false, "requested"), Assert.Single(SessionSecretGrants.Parse(rig.Record.SecretGrantIdsJson)));
        Assert.Equal(One, rig.Copy("env")[Name]);
    }

    [Fact]
    public async Task WriteFailures_AreLoggedByKind()
    {
        var log = new RecordingLog();
        var (rig, id) = await InteractiveAsync("file", grant: true);
        await using var _ = rig;
        var service = rig.CreateService(log: log);
        rig.SeedCopies();
        rig.EchoRefusedWrites = true;

        // A copy that is refused and then withdrawn, one that cannot be withdrawn either, a grant
        // and the store itself.
        await service.SyncSessionSecretsAsync("owner");
        rig.SeedCopies();
        rig.RefuseCopyDeletes = true;
        var errors = new List<Exception>
        {
            await Assert.ThrowsAnyAsync<Exception>(() => service.SyncSessionSecretsAsync("owner")),
            await Assert.ThrowsAnyAsync<Exception>(() => service.GrantSessionSecretAsync("owner", "sid", id)),
            await Assert.ThrowsAnyAsync<Exception>(() => service.UpsertSessionSecretAsync("owner", new(Name, "file", Two, null, id)))
        };

        Assert.All(log.Lines.Concat(errors.Select(e => e.ToString())), text =>
        {
            Assert.DoesNotContain(One, text);
            Assert.DoesNotContain(Two, text);
        });
        Assert.Contains(log.Lines, line => line.Contains("HttpOperationException 422"));
    }

    [PostgreSqlTheory, MemberData(nameof(Deliveries))]
    public async Task TwoReplicasFollowTheSameOrder(string delivery)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var (rig, id) = await InteractiveAsync(delivery, grant: false);
        await using var _ = rig;
        await database.Sessions.UpsertAsync(rig.Record);
        // Each with lock objects of its own, as two processes have.
        var first = rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration));
        var second = rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration));

        await HeldAsync(rig, delivery, () => first.GrantSessionSecretAsync("owner", "sid", id),
            () => second.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { SecretGrants = [] }));
        Assert.Empty(rig.Copy(delivery));

        rig.SeedCopies();
        await first.GrantSessionSecretAsync("owner", "sid", id);
        rig.SeedCopies();
        await HeldAsync(rig, delivery, () => first.SyncSessionSecretsAsync("owner"),
            () => second.DeleteSessionAsync("owner", "sid"));
        Assert.False(rig.HasSecret(ScheduleClusterRig.CopyName(delivery)));
        Assert.Null(await database.Sessions.GetByIdAsync("sid"));
    }

    [PostgreSqlTheory, MemberData(nameof(Deliveries))]
    public async Task ALostLock_IsFollowedByAnotherPass(string delivery)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var (rig, id) = await InteractiveAsync(delivery, grant: false);
        await using var _ = rig;
        await database.Sessions.UpsertAsync(rig.Record);
        var first = rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration));
        var second = rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration));

        await HeldAsync(rig, delivery, () => first.GrantSessionSecretAsync("owner", "sid", id), async () =>
        {
            Assert.Equal(1L, await SessionSecretCopyLockTests.TerminateHolderAsync(database, "sid"));
            // Not blocked any more; it finishes while the first write is still on its way.
            await second.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { SecretGrants = [] });
        }, wait: 5000);

        Assert.Empty(rig.Copy(delivery));
    }

    [PostgreSqlTheory, MemberData(nameof(Deliveries))]
    public async Task Repair_CoversEveryOwnerAndLeftovers(string delivery)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var (rig, _) = await InteractiveAsync(delivery, grant: false);
        await using var __ = rig;
        await database.Sessions.UpsertAsync(rig.Record);
        var service = rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration));

        // Content that no store, selection or grant gives.
        rig.SeedCopies("LEFT_OVER");
        Assert.Equal(0, await service.RepairSecretCopiesAsync(default));
        Assert.Empty(rig.Copy("env"));

        await database.Sessions.DeleteAsync("sid");
        rig.DropSecret(ScheduleClusterRig.CopyName(delivery == "env" ? "file" : "env"));
        Assert.Equal(0, await service.RepairSecretCopiesAsync(default));
        Assert.False(rig.HasSecret(ScheduleClusterRig.CopyName(delivery)));

        rig.SeedCopies("LEFT_OVER");
        rig.RefuseCopyDeletes = true;
        Assert.Equal(1, await service.RepairSecretCopiesAsync(default));
    }

    [PostgreSqlTheory]
    [InlineData("env", true), InlineData("file", true), InlineData("env", false), InlineData("file", false)]
    public async Task CopiesFollowTheOwnerOfAPausedSession(string delivery, bool atTheHandover)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var (rig, id) = await InteractiveAsync(delivery, grant: true);
        await using var _ = rig;
        await database.Sessions.UpsertAsync(rig.Record);
        var service = rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration));

        // What a handover does: the stored secrets first, then the owner column.
        await service.CopyCredentialsAsync("owner", "next");
        await using (var connection = new NpgsqlConnection(database.Configuration.GetConnectionString("Postgres")))
        {
            await connection.OpenAsync();
            await using var move = new NpgsqlCommand("UPDATE sessions SET owner = 'next' WHERE id = 'sid'", connection);
            Assert.Equal(1, await move.ExecuteNonQueryAsync());
        }
        // A sync of the previous owner finds the copies by their label and leaves them usable.
        await service.SyncSessionSecretsAsync("owner");
        Assert.Equal(One, rig.Copy(delivery)[Name]);

        // Labelled again by the handover itself, or by the regular pass when an earlier one did not.
        rig.SetCopyOwner("owner");
        if (atTheHandover) await service.UpdateSecretCopiesAsync("sid");
        else Assert.Equal(0, await service.RepairSecretCopiesAsync(default));
        Assert.Equal(KubernetesSessionService.OwnerKey("next"), rig.CopyOwner(delivery));

        // The session is still paused: no pod, no resume.
        await service.DeleteSessionSecretAsync("next", id);
        Assert.Empty(rig.Copy(delivery));
    }

    private sealed class RecordingLog : ILogger<KubernetesSessionService>
    {
        public readonly ConcurrentQueue<string> Lines = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? error, Func<TState, Exception?, string> format) =>
            Lines.Enqueue(format(state, error) + error);
    }
}

public class SessionSecretCopyRepairServiceTests
{
    [Fact]
    public void RunsTwiceAfterAStart_AndThenRegularly() =>
        Assert.Equal([2, 8, 30, 30, 30], SessionSecretCopyRepairService.Waits(TimeSpan.FromMinutes(2)).Take(5).Select(w => (int)w.TotalMinutes));
}

public class SessionSecretGrantStorageTests
{
    private static SessionRecord Record(string? grants) => new()
    {
        Id = "s1", Owner = "alice", Title = "t", Mode = SessionMode.Interactive, AgentSessionId = "a", CallbackToken = "c",
        SecretGrantIdsJson = grants
    };

    [PostgreSqlFact]
    public async Task GrantsChangeOnlyFromTheStateTheyWereReadIn()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var store = database.Sessions;
        await store.UpsertAsync(Record("[\"g\"]"));
        var earlier = (await store.GetAsync("alice", "s1"))!;

        Assert.False(await store.TryUpdateSecretGrantsAsync("alice", "s1", new(null, null), new("[]", null)));
        Assert.False(await store.TryUpdateSecretGrantsAsync("bob", "s1", new("[\"g\"]", null), new("[]", null)));
        Assert.True(await store.TryUpdateSecretGrantsAsync("alice", "s1", new("[\"g\"]", null), new("[]", "[\"a\"]")));

        // A full write from the earlier record changes its own fields and leaves the grants.
        earlier.Title = "renamed";
        await store.UpsertAsync(earlier);
        var stored = (await store.GetAsync("alice", "s1"))!;
        Assert.Equal(("renamed", "[]", "[\"a\"]"), (stored.Title, stored.SecretGrantIdsJson, stored.SecretCeilingJson));

        await store.DeleteAsync("s1");
        Assert.False(await store.TryUpdateSecretGrantsAsync("alice", "s1", new("[]", "[\"a\"]"), new(null, null)));
        Assert.Null(await store.GetByIdAsync("s1"));
    }
}

public class SessionSecretCopyLockTests
{
    private static PostgresSessionSecretCopyLock Lock(PostgresSharingDatabase database) => new(database.Configuration);

    [PostgreSqlFact]
    public async Task OneHolderPerSession_AcrossInstances()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var (a, b) = (Lock(database), Lock(database));
        var id = Guid.NewGuid().ToString("n");
        var held = await a.AcquireAsync(id);
        await held.EnsureHeldAsync();

        // Another session is not affected; the same one waits, and so does a barrier.
        await (await b.AcquireAsync(id + "-other")).DisposeAsync();
        await b.WaitForHoldersAsync([id + "-other"]);
        var waiting = b.AcquireAsync(id);
        var barrier = b.WaitForHoldersAsync([id + "-other", id]);
        await Task.Delay(200);
        Assert.False(waiting.IsCompleted);
        Assert.False(barrier.IsCompleted);

        await held.DisposeAsync();
        await (await waiting.WaitAsync(TimeSpan.FromSeconds(10))).DisposeAsync();
        await barrier.WaitAsync(TimeSpan.FromSeconds(10));
    }

    [PostgreSqlFact]
    public async Task ACancelledWaitLeavesNoLockBehind()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var (a, b) = (Lock(database), Lock(database));
        var id = Guid.NewGuid().ToString("n");
        var held = await a.AcquireAsync(id);
        for (var i = 0; i < 6; i++)
        {
            using var cancel = new CancellationTokenSource(50);
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => b.AcquireAsync(id, cancel.Token));
        }
        await held.DisposeAsync();
        await (await a.AcquireAsync(id).WaitAsync(TimeSpan.FromSeconds(5))).DisposeAsync();
    }

    [PostgreSqlFact]
    public async Task ALostConnectionIsNoticed()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var id = Guid.NewGuid().ToString("n");
        await using var held = await Lock(database).AcquireAsync(id);
        Assert.Equal(1L, await TerminateHolderAsync(database, id));
        await Assert.ThrowsAsync<SessionSecretCopyLockLostException>(held.EnsureHeldAsync);
    }

    [Theory, InlineData("Host=db.example.com", "1"), InlineData("Host=db.example.com;Maximum Pool Size=1", null)]
    public void APoolOfOne_IsRefused(string connectionString, string? size)
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            { ["ConnectionStrings:Postgres"] = connectionString, [PostgresDataSources.MaxPoolSizeKey] = size }).Build();
        var error = Assert.Throws<InvalidOperationException>(() => new PostgresSessionSecretCopyLock(configuration));
        Assert.Contains("at least 2", error.Message);
    }

    [PostgreSqlFact]
    public async Task TheSmallestPools_StillWork_AndABarrierLeavesNoLock()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var configuration = new ConfigurationBuilder().AddConfiguration(database.Configuration).AddInMemoryCollection(new Dictionary<string, string?>
            { [PostgresDataSources.MaxPoolSizeKey] = "2", [PostgresDataSources.LockPoolSizeKey] = "1" }).Build();
        var (copies, store) = (new PostgresSessionSecretCopyLock(configuration), new PostgresSessionStore(configuration));
        await using var lifecycle = await new PostgresSessionExpiryLock(configuration).TryAcquireAsync(Guid.NewGuid().ToString("n"));
        var ids = Enumerable.Range(0, 300).Select(_ => Guid.NewGuid().ToString("n")).ToList();
        await copies.WaitForHoldersAsync(ids).WaitAsync(TimeSpan.FromSeconds(10));
        // From another connection, so a lock left on the pooled one would block it.
        await Lock(database).WaitForHoldersAsync(ids).WaitAsync(TimeSpan.FromSeconds(10));
        await Task.WhenAll(Enumerable.Range(0, 8).Select(async _ =>
        {
            await using var held = await copies.AcquireAsync(ids[0]);
            await store.GetByIdAsync("none");
        })).WaitAsync(TimeSpan.FromSeconds(10));
    }

    internal static async Task<long> TerminateHolderAsync(PostgresSharingDatabase database, string id)
    {
        await using var connection = new NpgsqlConnection(database.Configuration.GetConnectionString("Postgres"));
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand("""
            SELECT count(pg_terminate_backend(pid)) FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1
              AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(@id, 4)
            """, connection);
        command.Parameters.AddWithValue("id", id);
        return (long)(await command.ExecuteScalarAsync())!;
    }

    [PostgreSqlFact]
    public async Task ManyCallersHoldingALifecycleLock_AllGetThrough()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var lifecycle = new PostgresSessionExpiryLock(database.Configuration);
        var copies = Lock(database);
        // As many as the lock pool has connections: taking the second lock from that pool as well
        // would leave every one of them waiting for the others.
        await Task.WhenAll(Enumerable.Range(0, PostgresDataSources.DefaultLockPoolSize).Select(async i =>
        {
            await using var outer = await lifecycle.TryAcquireAsync($"{Guid.NewGuid():n}-{i}");
            Assert.NotNull(outer);
            await Task.Delay(100);
            await using var inner = await copies.AcquireAsync(i % 2 == 0 ? "shared" : $"own-{i}");
            await database.Sessions.GetByIdAsync("none");
            await inner.EnsureHeldAsync();
        })).WaitAsync(TimeSpan.FromSeconds(12));
    }
}
