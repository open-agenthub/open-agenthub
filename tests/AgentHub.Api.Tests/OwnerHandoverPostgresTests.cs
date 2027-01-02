using System.Runtime.CompilerServices;
using AgentHub.Api.Admin;
using AgentHub.Api.Auth;
using AgentHub.Api.Browser;
using AgentHub.Api.Chat;
using AgentHub.Api.Ee.Library;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Files;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Storage;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// The owner handover (#501, docs/apikey-handover.md) against real Postgres: the real stores create
/// their tables, rows are written the way the stores write them, and the switch runs in the real
/// transaction.
/// </summary>
public class OwnerHandoverPostgresTests
{
    private const string From = "admin";
    private const string To = "alice";

    [PostgreSqlFact]
    public async Task UsageFollowsTheSessionDuringAndAfterHandover()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var usage = new PostgresUsageStore(db.Config);
        Task Reports() => Task.WhenAll(
            usage.AddReportedUsageAsync("s1", From, "codex", "api", new(123, 1, 0, 0, 0, 1, 1)),
            usage.AddReportedUsageAsync("s2", From, "codex", "api", new(123, 1, 0, 0, 0, 1, 2)),
            usage.AddResourceSampleAsync("s3", From, new(1, 2, 3, 4)));

        Task? reports = null;
        var store = db.Store(async (step, ct) =>
        {
            if (step != "session_usage") return;
            // Session rows have moved in this transaction. Usage rows are still available.
            reports = Task.WhenAll(Reports(), usage.AddDeltaAsync(new AgentHub.Api.Otel.SessionUsageDelta
                { SessionId = "s3", UserId = From, InputTokens = 7 }));
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(10));
            while (await db.ScalarAsync("""
                SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
                    AND application_name = current_setting('application_name') AND wait_event_type = 'Lock'
                """) < 4)
                await Task.Delay(20, timeout.Token);
        });
        await store.ApplyAsync("root", From, To, false, (await store.InventoryAsync(From, To)).Moves);
        await reports!.WaitAsync(TimeSpan.FromSeconds(10));
        await Reports();
        Assert.Equal(3, await db.ScalarAsync("""
            SELECT count(*) FROM session_usage u JOIN sessions s ON s.id=u.session_id
            WHERE s.owner = 'alice' AND u.owner = s.owner
            """));
        Assert.Equal(7, await db.ScalarAsync("SELECT input_tokens FROM session_usage WHERE session_id='s3'"));
        Assert.Equal(0, await db.ScalarAsync("SELECT count(*) FROM usage_monthly WHERE owner='admin'"));
        Assert.Equal(8, await db.ScalarAsync("SELECT sum(cost_usd)::bigint FROM usage_monthly WHERE owner='alice'"));
    }

    [PostgreSqlFact]
    public async Task ADeletedSessionKeepsItsAccountingOwner()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var store = db.Store();
        await store.ApplyAsync("root", From, To, false, (await store.InventoryAsync(From, To)).Moves);
        await db.ExecuteAsync("DELETE FROM sessions WHERE id='s1'");
        await new PostgresUsageStore(db.Config).AddReportedUsageAsync("s1", From, "codex", "api", new(1, 0, 0, 0, 0, 1, 1));
        Assert.Equal(To, await db.ScalarAsync<string>("SELECT owner FROM session_usage WHERE session_id='s1'"));
    }

    [PostgreSqlFact]
    public async Task FullSessionWritesFollowTheCurrentOwner()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var sessions = new PostgresSessionStore(db.Config);
        var original = (await sessions.GetAsync(From, "s2"))!;
        var store = db.Store();
        await store.ApplyAsync("root", From, To, false, (await store.InventoryAsync(From, To)).Moves);

        Task<string> Row() => db.ScalarAsync<string>("SELECT to_jsonb(s)::text FROM sessions s WHERE id='s2'");
        var before = await Row();
        original.AutoUpdateRuntimeImages = original.AutoUpdateRuntimeImages != true;
        await Assert.ThrowsAsync<SessionOwnerChangedException>(() => sessions.UpsertAsync(original));
        Assert.Equal(before, await Row());

        var current = (await sessions.GetAsync(To, "s2"))!;
        current.AutoUpdateRuntimeImages = original.AutoUpdateRuntimeImages;
        await sessions.UpsertAsync(current);
        Assert.Equal(current.AutoUpdateRuntimeImages, (await sessions.GetAsync(To, "s2"))!.AutoUpdateRuntimeImages);
    }

    [PostgreSqlFact]
    public async Task Apply_moves_every_owned_row_renames_clashes_and_records_the_audit()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();

        var store = db.Store();
        var inventory = await store.InventoryAsync(From, To);
        Assert.Equal(3, inventory.Moves[OwnerHandoverStore.Sessions]);
        Assert.Equal(2, inventory.Moves[OwnerHandoverStore.Projects]);
        Assert.Equal(1, inventory.Stays[OwnerHandoverStore.ApiTokens]);
        Assert.Equal(1, inventory.Stays[OwnerHandoverStore.ChatThreads]);
        Assert.Contains(inventory.Renames, r => r is { Kind: OwnerHandoverStore.Projects, Name: "Tools", NewName: "Tools (API key)" });
        Assert.Contains(inventory.Renames, r => r is { Kind: OwnerHandoverStore.Skills, Name: "deploy", NewName: "deploy-api-key" });
        Assert.Contains(inventory.Renames, r => r is { Kind: OwnerHandoverStore.McpServers, Name: "github", NewName: "github-api-key" });

        var audit = await store.ApplyAsync("root", From, To, credentials: false, inventory.Moves);

        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM sessions WHERE owner = 'admin'"));
        Assert.Equal(4, await db.CountAsync("SELECT count(*) FROM sessions WHERE owner = 'alice'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM sessions WHERE owner = 'bob'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM projects WHERE owner = 'alice' AND name = 'Tools (API key)'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM projects WHERE owner = 'alice' AND name = 'tools'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM skills WHERE owner = 'alice' AND name = 'deploy-api-key'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM mcp_servers WHERE owner = 'alice' AND name = 'github-api-key'"));
        // Monthly spend adds up instead of colliding on (owner, month).
        Assert.Equal(5.0, await db.ScalarAsync<double>("SELECT cost_usd FROM usage_monthly WHERE owner = 'alice' AND month = date '2026-10-01'"));
        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM usage_monthly WHERE owner = 'admin'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM session_usage WHERE owner = 'alice' AND session_id = 's1'"));
        // Object keys that carry the owner point at the target's prefixes the service copied to.
        Assert.Equal("sessions/alice/s1/files/f1/a.txt", await db.ScalarAsync<string>("SELECT storage_locator FROM session_files WHERE id = 'f1'"));
        var key = KubernetesSessionService.OwnerKey(To);
        Assert.Equal($"sessions/{key}/s1/transcript.jsonl", await db.ScalarAsync<string>("SELECT transcript_key FROM session_executions WHERE session_id = 's1'"));
        Assert.Equal($"sessions/{key}/s1/claude-state.tgz", await db.ScalarAsync<string>("SELECT state_key FROM session_executions WHERE session_id = 's1'"));
        // Shares: the target does not keep a share of what it now owns; bob's share to the old
        // owner becomes the target's; a share bob gave to both stays once.
        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM session_shares WHERE session_id = 's1' AND recipient_owner = 'alice'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM session_shares WHERE session_id = 's1' AND recipient_owner = 'carol'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM session_shares WHERE session_id = 'sb' AND recipient_owner = 'alice'"));
        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM session_shares WHERE recipient_owner = 'admin'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM project_shares WHERE project_id = 'pb' AND subject = 'alice'"));
        // Which messages somebody wants is their own choice: the old owner's does not become the target's.
        Assert.Equal("s1 carol true, sb alice false", await db.ScalarAsync<string>(
            "SELECT string_agg(session_id || ' ' || recipient_owner || ' ' || enabled, ', ' ORDER BY session_id) FROM session_message_choices"));
        Assert.Equal("p1 carol", await db.ScalarAsync<string>(
            "SELECT string_agg(project_id || ' ' || recipient_owner, ', ') FROM project_message_choices"));
        // Chat threads of moved sessions end; API tokens stay with the old name.
        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM chat_session_bindings WHERE session_id = 's1'"));
        Assert.Equal(1, await db.CountAsync("SELECT count(*) FROM api_tokens WHERE owner = 'admin'"));

        Assert.Equal("committed", audit.State);
        var history = await store.ListAsync(10);
        var row = Assert.Single(history);
        Assert.Equal(("root", From, To, false), (row.Admin, row.From, row.To, row.Credentials));
        Assert.Equal(3, row.Counts[OwnerHandoverStore.Sessions]);
        Assert.Equal(["s1", "s2", "s3"], row.SessionIds.Order());
        Assert.Equal(["s3"], row.ScheduledIds);
    }

    [PostgreSqlFact]
    public async Task A_failure_part_way_through_the_switch_changes_nothing()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var before = await db.SnapshotAsync();

        // Fails after sessions, projects and shares were already updated inside the transaction.
        var store = db.Store((table, _) => table == "webhook_triggers"
            ? throw new IOException("connection lost") : Task.CompletedTask);
        var inventory = await store.InventoryAsync(From, To);
        await Assert.ThrowsAsync<IOException>(() => store.ApplyAsync("root", From, To, false, inventory.Moves));

        Assert.Equal(before, await db.SnapshotAsync());
        Assert.Empty(await db.Store().ListAsync(10));
    }

    [PostgreSqlFact]
    public async Task A_failure_at_the_audit_row_rolls_the_switch_back()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var before = await db.SnapshotAsync();
        var store = db.Store((table, _) => table == "owner_handovers" ? throw new IOException("disk full") : Task.CompletedTask);
        var inventory = await store.InventoryAsync(From, To);
        await Assert.ThrowsAsync<IOException>(() => store.ApplyAsync("root", From, To, false, inventory.Moves));
        Assert.Equal(before, await db.SnapshotAsync());
    }

    [PostgreSqlFact]
    public async Task Apply_refuses_counts_that_changed_since_the_preview()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var store = db.Store();
        var inventory = await store.InventoryAsync(From, To);
        await db.ExecAsync("""
            INSERT INTO sessions (id, owner, mode, claude_session_id, callback_token, agent_session_id)
            VALUES ('s9', 'admin', 'Interactive', 'c9', 't9', 'c9')
            """);
        await Assert.ThrowsAsync<HandoverStaleException>(() => store.ApplyAsync("root", From, To, false, inventory.Moves));
        Assert.Equal(4, await db.CountAsync("SELECT count(*) FROM sessions WHERE owner = 'admin'"));
    }

    [PostgreSqlFact]
    public async Task A_second_apply_finds_nothing_left()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var store = db.Store();
        await store.ApplyAsync("root", From, To, false, (await store.InventoryAsync(From, To)).Moves);
        var again = await store.InventoryAsync(From, To);
        Assert.All(again.Moves.Values, v => Assert.Equal(0, v));
        Assert.Empty(again.Renames);
    }

    // ---- service, with the cluster faked and storage in memory ------------------------------

    [PostgreSqlFact]
    public async Task BrowserHandover_CompletesTheBrowserLifecycle()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var leases = new PostgresBrowserLeaseStore(db.Config);
        await leases.InitializeAsync();
        var storage = new MemoryStorage();
        var browser = new KubernetesBrowserService(db.Config, leases, new PostgresSessionStore(db.Config),
            storage, null!, null!, null!, NullLogger<KubernetesBrowserService>.Instance);
        var hash = System.Security.Cryptography.SHA256.HashData("fixture"u8);
        Assert.True(await leases.TryCreateAsync(BrowserLease.Pending("s1", "lease", hash)));
        await leases.SetFailedAsync("lease", KubernetesBrowserService.PodGone);
        var service = db.Service(new FakeRuntime(), storage);
        var preview = await service.PreviewAsync("root", From, To, false, default);
        await service.ApplyAsync("root", preview.Token!, default);
        Assert.Null(await browser.MintStateUrlsAsync("lease", "fixture"));
        Assert.Null(await leases.GetBySessionAsync("s1"));
    }

    private sealed class ApplyLock : ISessionExpiryLock, IAsyncDisposable
    {
        public bool Held = true;
        public Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default) =>
            Task.FromResult<IAsyncDisposable?>(this);
        public Task EnsureKeptAsync(string sessionId, CancellationToken ct = default) =>
            Held ? Task.CompletedTask : throw new SessionLockLostException();
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    [PostgreSqlFact]
    public async Task BrowserHandover_ConfirmsTheChoiceBeforeUpdatingStorage()
    {
        foreach (var include in new[] { false, true })
        {
            await using var db = await HandoverDatabase.CreateAsync();
            await db.SeedAsync();
            var gate = new ApplyLock();
            var storage = new MemoryStorage();
            storage.Put(BrowserKey(From, "s1"), 7);
            storage.Put(BrowserKey(To, "s1"), 3);
            var service = db.Service(new FakeRuntime(), storage, locks: gate);
            var preview = await service.PreviewAsync("root", From, To, include, default);
            if (include) gate.Held = false;
            else storage.AfterHead = () => gate.Held = false;
            var failure = await Record.ExceptionAsync(() => service.ApplyAsync("root", preview.Token!, default));
            Assert.Equal(3, (await storage.HeadAsync(BrowserKey(To, "s1")))?.Size);
            Assert.Equal(409, Assert.IsType<HandoverRefusedException>(failure).Status);
            Assert.NotNull(await new PostgresSessionStore(db.Config).GetAsync(From, "s1"));
        }
    }

    [PostgreSqlFact]
    public async Task BrowserHandover_RestoresPreparedStorageOnRollback()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var storage = new MemoryStorage();
        storage.Put(BrowserKey(From, "s1"), 7);
        var service = db.Service(new FakeRuntime(), storage, locks: new PostgresSessionExpiryLock(db.Config),
            beforeStep: (_, _) => throw new IOException("fixture"));
        var preview = await service.PreviewAsync("root", From, To, true, default);
        await Assert.ThrowsAsync<IOException>(() => service.ApplyAsync("root", preview.Token!, default));
        Assert.Equal(1, storage.CopyCount);
        Assert.Equal(BrowserKey(From, "s1"), Assert.Single(storage.Keys));
    }

    [PostgreSqlFact]
    public async Task BrowserHandover_RequiresACurrentPreview()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var protection = new EphemeralDataProtectionProvider();
        var service = db.Service(new FakeRuntime(), new MemoryStorage(), protection: protection);
        var preview = await service.PreviewAsync("root", From, To, false, default);
        var protector = protection.CreateProtector("owner-handover-v1", "root");
        var plan = System.Text.Json.Nodes.JsonNode.Parse(protector.Unprotect(preview.Token!))!.AsObject();
        plan.Remove("BrowserSignIns");
        plan.Remove("ScheduledSignIns");
        var previous = protector.Protect(plan.ToJsonString());
        var refusal = await Assert.ThrowsAsync<HandoverRefusedException>(() => service.ApplyAsync("root", previous, default));
        Assert.Equal("preview_stale", refusal.Code);
    }

    [PostgreSqlFact]
    public async Task BrowserHandover_ConfirmsTheLockForRollback()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var storage = new MemoryStorage();
        storage.Put(BrowserKey(From, "s1"), 7);
        var gate = new ApplyLock();
        var service = db.Service(new FakeRuntime(), storage, locks: gate, beforeStep: (_, _) =>
        {
            gate.Held = false;
            throw new IOException("fixture");
        });
        var preview = await service.PreviewAsync("root", From, To, true, default);
        await Assert.ThrowsAsync<IOException>(() => service.ApplyAsync("root", preview.Token!, default));
        Assert.Contains(BrowserKey(To, "s1"), storage.Keys);
        Assert.Contains(BrowserKey(From, "s1"), storage.Keys);
    }

    [PostgreSqlFact]
    public async Task BrowserHandover_RestoresSchedulesWhenCommitIsRefused()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        // Deferral exercises the commit itself, after all writes in the transaction have succeeded.
        await db.ExecAsync("""
            CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'fixture'; END $$;
            CREATE CONSTRAINT TRIGGER refuse_commit AFTER INSERT ON owner_handovers
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_commit();
            """);
        var runtime = new FakeRuntime();
        var storage = new MemoryStorage();
        storage.Put(BrowserKey(From, "s1"), 7);
        var service = db.Service(runtime, storage, locks: new PostgresSessionExpiryLock(db.Config));
        var preview = await service.PreviewAsync("root", From, To, true, default);
        var error = await Assert.ThrowsAsync<PostgresException>(() => service.ApplyAsync("root", preview.Token!, default));
        Assert.Equal("fixture", error.MessageText);
        Assert.Equal(["suspend:s3", "copy:admin->alice", "restore:s3"], runtime.Calls);
        Assert.Empty(await db.Store().ListAsync(1));
        Assert.NotNull(await new PostgresSessionStore(db.Config).GetAsync(From, "s1"));
        Assert.Contains(BrowserKey(From, "s1"), storage.Keys);
        Assert.Contains(BrowserKey(To, "s1"), storage.Keys);
    }

    private static string BrowserKey(string owner, string id) =>
        IArtifactStore.BrowserCookiesKey(KubernetesSessionService.OwnerKey(owner), id);

    [PostgreSqlFact]
    public async Task Browser_sign_ins_follow_the_choice_and_scheduled_sessions_always_start_fresh()
    {
        foreach (var include in new[] { false, true })
        {
            await using var db = await HandoverDatabase.CreateAsync();
            await db.SeedAsync();
            var storage = new MemoryStorage();
            storage.Put(BrowserKey(From, "s1"), 7);
            storage.Put(BrowserKey(From, "s3"), 7);
            foreach (var id in new[] { "s1", "s2", "s3" })
                storage.Put(BrowserKey(To, id), 7);
            var locks = new PostgresSessionExpiryLock(db.Config);
            var service = db.Service(new FakeRuntime(), storage, locks: locks);
            var preview = await service.PreviewAsync("root", From, To, include, default);
            Assert.Equal(new HandoverStorage(true, 0, 0, 1, 1), preview.Storage);
            await using (await locks.TryAcquireAsync($"handover:apply:{From}"))
                Assert.Equal("handover_busy", (await Assert.ThrowsAsync<HandoverRefusedException>(
                    () => service.ApplyAsync("root", preview.Token!, default))).Code);
            Assert.False((await service.ApplyAsync("root", preview.Token!, default)).CleanupPending);
            Assert.Equal(include ? 1 : 0, storage.CopyCount);
            if (include) Assert.Equal(BrowserKey(To, "s1"), Assert.Single(storage.Keys));
            else Assert.Empty(storage.Keys);
        }
    }

    [PostgreSqlFact]
    public async Task Browser_sign_ins_wait_for_commit_and_use_the_pending_cleanup_retry()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var storage = new MemoryStorage { FailCleanup = true };
        var service = db.Service(new FakeRuntime(), storage);
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        storage.Put(BrowserKey(From, "s2"), 7);
        Assert.Equal("preview_stale", (await Assert.ThrowsAsync<HandoverRefusedException>(
            () => service.ApplyAsync("root", token, default))).Code);
        token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        await new AgentHub.Api.Browser.PostgresBrowserLeaseStore(db.Config).InitializeAsync();
        await db.ExecAsync("""
            INSERT INTO browser_leases(session_id,lease_id,token_hash,phase,created_at,updated_at)
            VALUES ('s2','lease','a','Running',now(),now())
            """);
        Assert.Equal("sessions_busy", (await Assert.ThrowsAsync<HandoverRefusedException>(
            () => service.ApplyAsync("root", token, default))).Code);
        Assert.Equal(BrowserKey(From, "s2"), Assert.Single(storage.Keys));
        await db.ExecAsync("DELETE FROM browser_leases WHERE session_id='s2'");
        Assert.True((await service.ApplyAsync("root", token, default)).CleanupPending);
        Assert.Equal(BrowserKey(From, "s2"), Assert.Single(storage.Keys));
        storage.FailCleanup = false;
        Assert.Equal(0, await service.FinishPendingAsync(default));
        Assert.Empty(storage.Keys);
    }

    [PostgreSqlFact]
    public async Task Without_the_credentials_tick_secrets_stay_and_objects_move()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var runtime = new FakeRuntime();
        var storage = new MemoryStorage();
        var oldKey = KubernetesSessionService.OwnerKey(From);
        storage.Put($"sessions/{oldKey}/s1/claude-state.tgz", 300);
        storage.Put($"sessions/{oldKey}/s1/transcript.jsonl", 20);
        storage.Put("sessions/admin/s1/files/f1/a.txt", 5);
        storage.Put($"sessions/{KubernetesSessionService.OwnerKey("bob")}/sb/claude-state.tgz", 7);
        var service = db.Service(runtime, storage);

        var preview = await service.PreviewAsync("root", From, To, includeCredentials: false, default);
        Assert.Equal(new HandoverStorage(true, 3, 325), preview.Storage);
        Assert.Equal(1, preview.ScheduledSessions);
        Assert.NotNull(preview.Token);

        var result = await service.ApplyAsync("root", preview.Token!, default);

        Assert.False(result.CleanupPending);
        Assert.Equal(0, runtime.Copies);
        Assert.Equal(0, runtime.Deletes);
        var newKey = KubernetesSessionService.OwnerKey(To);
        Assert.Equal(
            new[] { $"sessions/{KubernetesSessionService.OwnerKey("bob")}/sb/claude-state.tgz", $"sessions/{newKey}/s1/claude-state.tgz",
                $"sessions/{newKey}/s1/transcript.jsonl", "sessions/alice/s1/files/f1/a.txt" }.Order(StringComparer.Ordinal),
            storage.Keys.Order(StringComparer.Ordinal));
        Assert.Equal(["suspend:s3", "rebuild:alice:s3"], runtime.Calls);
        Assert.Equal("completed", (await db.Store().ListAsync(1))[0].State);
    }

    [PostgreSqlFact]
    public async Task With_the_credentials_tick_secrets_are_copied_before_and_removed_after()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var runtime = new FakeRuntime();
        var service = db.Service(runtime, new MemoryStorage());
        var preview = await service.PreviewAsync("root", From, To, includeCredentials: true, default);
        await service.ApplyAsync("root", preview.Token!, default);
        Assert.Equal(["suspend:s3", "copy:admin->alice", "rebuild:alice:s3", "delete:admin"], runtime.Calls);
        // Every moved session's copies follow, the scheduled one's as well.
        Assert.Equal((await db.Store().ListAsync(1))[0].SessionIds.Order(), runtime.CopiesUpdated.Order());
        Assert.Contains("s3", runtime.CopiesUpdated);
        Assert.True((await db.Store().ListAsync(1))[0].Credentials);
    }

    [PostgreSqlFact]
    public async Task A_running_session_blocks_the_handover()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var runtime = new FakeRuntime { Live = ["s1"] };
        var service = db.Service(runtime, new MemoryStorage());
        var preview = await service.PreviewAsync("root", From, To, false, default);
        Assert.Null(preview.Token);
        Assert.Equal(["s1"], preview.LiveSessions);

        runtime.Live = [];
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        runtime.Live = ["s2"];
        var refused = await Assert.ThrowsAsync<HandoverRefusedException>(() => service.ApplyAsync("root", token, default));
        Assert.Equal(("sessions_running", 409), (refused.Code, refused.Status));
        Assert.Equal(3, await db.CountAsync("SELECT count(*) FROM sessions WHERE owner = 'admin'"));
    }

    [PostgreSqlFact]
    public async Task A_failed_copy_changes_no_ownership_and_restores_the_schedules()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var runtime = new FakeRuntime();
        var storage = new MemoryStorage { FailCopy = true };
        storage.Put($"sessions/{KubernetesSessionService.OwnerKey(From)}/s1/claude-state.tgz", 300);
        var service = db.Service(runtime, storage);
        var token = (await service.PreviewAsync("root", From, To, true, default)).Token!;
        await Assert.ThrowsAsync<IOException>(() => service.ApplyAsync("root", token, default));

        Assert.Equal(3, await db.CountAsync("SELECT count(*) FROM sessions WHERE owner = 'admin'"));
        Assert.Empty(await db.Store().ListAsync(10));
        Assert.Equal(["suspend:s3", "copy:admin->alice", "restore:s3"], runtime.Calls);

        // The rerun copies what is left and completes.
        storage.FailCopy = false;
        token = (await service.PreviewAsync("root", From, To, true, default)).Token!;
        Assert.False((await service.ApplyAsync("root", token, default)).CleanupPending);
        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM sessions WHERE owner = 'admin'"));
    }

    [PostgreSqlFact]
    public async Task A_failed_cleanup_is_finished_by_the_next_call()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var runtime = new FakeRuntime { FailRebuild = true };
        var service = db.Service(runtime, new MemoryStorage());
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        var result = await service.ApplyAsync("root", token, default);
        Assert.True(result.CleanupPending);
        Assert.Equal(0, await db.CountAsync("SELECT count(*) FROM sessions WHERE owner = 'admin'"));
        Assert.Equal("committed", (await db.Store().ListAsync(1))[0].State);

        runtime.FailRebuild = false;
        await service.FinishPendingAsync(default);
        Assert.Equal("completed", (await db.Store().ListAsync(1))[0].State);
    }

    [PostgreSqlFact]
    public async Task An_answer_in_progress_refuses_the_handover_until_it_is_finished()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var requests = new PostgresSecretRequestStore(db.Config);
        await requests.CreateAsync(new SecretRequest { Id = "answer", SessionId = "s1", Owner = From, Name = "A", Delivery = "env" });
        Assert.True(await requests.ClaimAsync("answer", From, "one", From, "k", new(false, "one")));
        var runtime = new FakeRuntime();
        var service = db.Service(runtime, new MemoryStorage());
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;

        var refused = await Assert.ThrowsAsync<HandoverRefusedException>(() => service.ApplyAsync("root", token, default));
        Assert.Equal((409, "answers_in_progress"), (refused.Status, refused.Code));
        Assert.Contains("normally clears within a few minutes", refused.Message);
        Assert.Contains("restore:s3", runtime.Calls);
        Assert.Equal(From, (await requests.GetAsync("answer"))!.Owner);

        Assert.True(await requests.ReleaseAsync("answer", From, "one"));
        await service.ApplyAsync("root", token, default);
        Assert.Equal(To, (await requests.GetAsync("answer"))!.Owner);
    }

    [PostgreSqlFact]
    public async Task An_answer_that_begins_during_the_switch_waits_and_finds_the_new_owner()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var requests = new PostgresSecretRequestStore(db.Config);
        await requests.CreateAsync(new SecretRequest { Id = "answer", SessionId = "s1", Owner = From, Name = "A", Delivery = "env" });
        Task<bool>? claim = null;
        var store = db.Store(async (step, _) =>
        {
            if (step != "webhook_triggers" || claim is not null) return;
            claim = requests.ClaimAsync("answer", From, "one", From, "k", new(false, "one"));
            await Task.Delay(300);
            Assert.False(claim.IsCompleted);
        });
        var inventory = await store.InventoryAsync(From, To);
        await store.ApplyAsync("root", From, To, false, inventory.Moves);

        Assert.False(await claim!.WaitAsync(TimeSpan.FromSeconds(10)));
        var request = (await requests.GetAsync("answer"))!;
        Assert.Equal((To, SecretRequest.Pending), (request.Owner, request.Status));
    }

    [PostgreSqlTheory]
    [InlineData("sessions")]
    [InlineData("answers")]
    public async Task A_request_answered_just_before_or_after_the_sessions_move_belongs_to_one_owner(string at)
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var requests = new PostgresSecretRequestStore(db.Config);
        Task? create = null;
        Task<bool>? claim = null;
        async Task<bool> ClaimAsync()
        {
            await create!;
            return await requests.ClaimAsync("late", From, "one", From, "k", new(false, "one"));
        }
        var store = db.Store(async (step, _) =>
        {
            if (step != at || create is not null) return;
            create = requests.CreateAsync(new SecretRequest { Id = "late", SessionId = "s1", Owner = From, Name = "A", Delivery = "env" });
            claim = ClaimAsync();
            if (at == "sessions") Assert.True(await claim);
            else
            {
                await Task.Delay(300);
                Assert.False(create.IsCompleted);
            }
        });
        var inventory = await store.InventoryAsync(From, To);
        var apply = store.ApplyAsync("root", From, To, false, inventory.Moves);
        if (at == "sessions") await Assert.ThrowsAsync<HandoverAnswersInProgressException>(() => apply);
        else await apply;

        Assert.Equal(at == "sessions", await claim!.WaitAsync(TimeSpan.FromSeconds(10)));
        var request = (await requests.GetAsync("late"))!;
        Assert.Equal(at == "sessions" ? (From, SecretRequest.Providing) : (To, SecretRequest.Pending), (request.Owner, request.Status));
        Assert.Equal(at == "sessions" ? From : To, (await new PostgresSessionStore(db.Config).GetByIdAsync("s1"))!.Owner);
    }

    [PostgreSqlFact]
    public async Task An_answer_that_holds_its_request_and_waits_for_the_session_is_not_waited_for()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var requests = new PostgresSecretRequestStore(db.Config);
        await using var source = NpgsqlDataSource.Create(db.Config["ConnectionStrings:Postgres"]!);
        await using var answer = await source.OpenConnectionAsync();
        await using var write = new NpgsqlCommand($"UPDATE sessions SET secret_grant_ids = 'k' WHERE id = 's1' AND owner = '{From}'", answer);
        NpgsqlTransaction? held = null;
        Task<int>? grant = null;
        var store = db.Store(async (step, _) =>
        {
            // The two statements of PostgresSessionStore.TryUpdateSecretGrantsAsync, with the switch in between.
            if (step == "sessions")
            {
                await requests.CreateAsync(new SecretRequest { Id = "late", SessionId = "s1", Owner = From, Name = "A", Delivery = "env" });
                Assert.True(await requests.ClaimAsync("late", From, "one", From, "k", new(false, "one")));
                held = await answer.BeginTransactionAsync();
                await using var hold = new NpgsqlCommand("SELECT 1 FROM secret_requests WHERE id = 'late' FOR UPDATE", answer, held);
                await hold.ExecuteScalarAsync();
            }
            if (step == "answers")
            {
                write.Transaction = held;
                grant = write.ExecuteNonQueryAsync();
                await Task.Delay(300);
                Assert.False(grant.IsCompleted);
            }
        });
        var inventory = await store.InventoryAsync(From, To);
        var watch = System.Diagnostics.Stopwatch.StartNew();
        await Assert.ThrowsAsync<HandoverAnswersInProgressException>(() => store.ApplyAsync("root", From, To, false, inventory.Moves));
        Assert.InRange(watch.Elapsed.TotalSeconds, 0, 4);
        Assert.Equal(1, await grant!.WaitAsync(TimeSpan.FromSeconds(10)));
        await held!.CommitAsync();
    }

    [PostgreSqlFact]
    public async Task Copies_that_could_not_be_updated_leave_the_handover_open_for_a_repeat()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var runtime = new FakeRuntime { FailCopies = true };
        var service = db.Service(runtime, new MemoryStorage());
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        await service.ApplyAsync("root", token, default);
        Assert.Equal("committed", (await db.Store().ListAsync(1))[0].State);

        runtime.FailCopies = false;
        await service.FinishPendingAsync(default);
        var entry = (await db.Store().ListAsync(1))[0];
        Assert.Equal("completed", entry.State);
        Assert.Equal(entry.SessionIds.Order(), runtime.CopiesUpdated.Order());
    }

    [PostgreSqlFact]
    public async Task A_session_that_is_being_changed_refuses_the_handover_and_is_named()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var runtime = new FakeRuntime();
        var service = db.Service(runtime, new MemoryStorage());
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        // Two hundred locks of sessions that do not move share the connection of the one that does.
        var locks = PostgresSessionExpiryLock.WithTimes(db.Config, new SharedLockTimes { Statement = TimeSpan.FromMinutes(1), Turn = TimeSpan.FromMinutes(10) });
        var others = await Task.WhenAll(Enumerable.Range(0, 200).Select(i => locks.TryAcquireAsync("elsewhere" + i)));
        Assert.DoesNotContain(null, others);
        await using (var held = await locks.TryAcquireAsync("s1"))
        {
            Assert.NotNull(held);
            var refused = await Assert.ThrowsAsync<HandoverRefusedException>(() => service.ApplyAsync("root", token, default)).WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal((409, "sessions_busy"), (refused.Status, refused.Code));
            Assert.Equal(["s1"], refused.Sessions);
            Assert.StartsWith("1 session is being started, paused or changed right now: “", refused.Message);
        }
        Assert.Contains("restore:s3", runtime.Calls);
        Assert.NotNull(await new PostgresSessionStore(db.Config).GetAsync(From, "s1"));
        // The same preview applies once the session is free again.
        await service.ApplyAsync("root", token, default);
        await Task.WhenAll(others.Select(o => o!.DisposeAsync().AsTask()));
        Assert.NotNull(await new PostgresSessionStore(db.Config).GetAsync(To, "s1"));
    }

    /// <summary>The handover finds the session free, because the connection with its lock is gone.</summary>
    [PostgreSqlTheory]
    [InlineData("sessions"), InlineData("webhook_triggers")]
    public async Task A_lock_is_not_taken_back_while_a_handover_is_moving_sessions(string at)
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        // The watch stays out of it: the connection comes back at the step, and not before.
        // Other tests use the same database: only this connection is to break.
        var name = "handover-" + Guid.NewGuid().ToString("n")[..12];
        var config = new ConfigurationBuilder().AddConfiguration(db.Config).AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Postgres"] = new NpgsqlConnectionStringBuilder(db.Config.GetConnectionString("Postgres")) { ApplicationName = name }.ConnectionString
        }).Build();
        var locks = PostgresSessionExpiryLock.WithTimes(config, new SharedLockTimes { Check = TimeSpan.FromMinutes(10) });
        await using var held = await locks.TryAcquireAsync("s1");
        Assert.NotNull(held);
        Task<IAsyncDisposable?>? other = null;
        var lostInside = false;
        long heldInside = -1;
        var service = db.Service(new FakeRuntime(), new MemoryStorage(), beforeStep: async (step, _) =>
        {
            if (other is not null || step != at) return;
            other = locks.TryAcquireAsync("elsewhere");
            for (var i = 0; i < 200 && !locks.IsLost("s1"); i++) await Task.Delay(20);
            lostInside = locks.IsLost("s1");
            heldInside = await db.ScalarAsync("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND granted AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('s1', 1) AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
        });
        var own = $"FROM pg_stat_activity WHERE datname = current_database() AND application_name LIKE '{name}%'";
        Assert.Equal(1, await db.ScalarAsync($"SELECT count(pg_terminate_backend(pid)) {own}"));
        for (var i = 0; i < 200 && await db.ScalarAsync($"SELECT count(*) {own}") > 0; i++) await Task.Delay(20);

        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        await service.ApplyAsync("root", token, default);

        Assert.NotNull(other);
        Assert.True(lostInside);
        Assert.Equal(0, heldInside);
        Assert.NotNull(await new PostgresSessionStore(db.Config).GetAsync(To, "s1"));
        // Whoever only waited at the gate goes on; the one that lost its lock stays stopped.
        await using (var waited = await other!) Assert.NotNull(waited);
        Assert.True(locks.IsLost("s1"));
        await using var next = await new PostgresSessionExpiryLock(db.Config).TryAcquireAsync("s1");
        Assert.NotNull(next);
        await held!.DisposeAsync();
        Assert.Null(await locks.TryAcquireAsync("s1"));
    }

    [PostgreSqlFact]
    public async Task No_session_can_be_changed_during_the_switch()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var locks = PostgresSessionExpiryLock.WithGateWait(db.Config, TimeSpan.FromMilliseconds(200));
        bool? during = null;
        var service = db.Service(new FakeRuntime(), new MemoryStorage(), beforeStep: async (_, _) =>
        {
            if (during is not null) return;
            await using var got = await locks.TryAcquireAsync("s1");
            during = got is not null;
        });
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        await service.ApplyAsync("root", token, default);
        Assert.False(during);
        await using var after = await locks.TryAcquireAsync("s1");
        Assert.NotNull(after);
    }

    [PostgreSqlTheory]
    // Written after the look at the rows and finished before the switch; or already written before that
    // look and still at work then. The cluster is asked in between and sees no pod in either case.
    [InlineData(true), InlineData(false)]
    public async Task A_start_around_the_last_live_check_is_noticed(bool begunAfter)
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var sessions = new PostgresSessionStore(db.Config);
        var locks = new PostgresSessionExpiryLock(db.Config);
        async Task WriteAsync()
        {
            var record = (await sessions.GetAsync(From, "s1"))!;
            record.Status = "Pending";
            await sessions.UpsertAsync(record);
        }
        var runtime = new FakeRuntime();
        var service = db.Service(runtime, new MemoryStorage());
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        IAsyncDisposable? start = null;
        if (!begunAfter) { start = await locks.TryAcquireAsync("s1"); await WriteAsync(); }
        runtime.OnLiveCheck = async check =>
        {
            // Set after the preview: 1 is the start of the apply, 2 the check right before the switch.
            if (check < 2) return;
            if (begunAfter) { await using var held = await locks.TryAcquireAsync("s1"); await WriteAsync(); }
        };
        var refused = await Assert.ThrowsAsync<HandoverRefusedException>(() => service.ApplyAsync("root", token, default));
        Assert.Equal(begunAfter ? "preview_stale" : "sessions_busy", refused.Code);
        if (start is not null) await start.DisposeAsync();
        Assert.NotNull(await sessions.GetAsync(From, "s1"));
    }

    [PostgreSqlFact]
    public async Task A_row_somebody_keeps_locked_ends_the_switch_with_a_clear_refusal()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var service = db.Service(new FakeRuntime(), new MemoryStorage());
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        await using var connection = new NpgsqlConnection(db.Config.GetConnectionString("Postgres"));
        await connection.OpenAsync();
        await using var other = await connection.BeginTransactionAsync();
        await using (var hold = new NpgsqlCommand("SELECT 1 FROM sessions WHERE id = 's1' FOR UPDATE", connection, other)) await hold.ExecuteScalarAsync();

        var refused = await Assert.ThrowsAsync<HandoverRefusedException>(() => service.ApplyAsync("root", token, default)).WaitAsync(TimeSpan.FromSeconds(9));
        Assert.Equal((409, "data_busy"), (refused.Status, refused.Code));
        await other.RollbackAsync();
        Assert.NotNull(await new PostgresSessionStore(db.Config).GetAsync(From, "s1"));
        await service.ApplyAsync("root", token, default);
    }

    [PostgreSqlFact]
    public async Task A_backend_that_dies_during_the_switch_opens_the_gate_and_moves_nothing()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var steps = 0;
        var service = db.Service(new FakeRuntime(), new MemoryStorage(), beforeStep: async (_, _) =>
        {
            if (++steps != 5) return;
            // As when the process ends: the server drops the connection that holds the gate.
            Assert.Equal(1, await db.ScalarAsync($"SELECT count(pg_terminate_backend(pid)) FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory' AND mode = 'ExclusiveLock' AND ((classid::bigint << 32) | objid::bigint) = {PostgresSessionExpiryLock.HandoverGateKey}"));
        });
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        await Assert.ThrowsAnyAsync<NpgsqlException>(() => service.ApplyAsync("root", token, default));
        await using var held = await PostgresSessionExpiryLock.WithGateWait(db.Config, TimeSpan.FromSeconds(1)).TryAcquireAsync("s1");
        Assert.NotNull(held);
        Assert.NotNull(await new PostgresSessionStore(db.Config).GetAsync(From, "s1"));
        Assert.Equal(0, await db.ScalarAsync("SELECT count(*) FROM owner_handovers"));
    }

    /// <summary>The message of a run that waited when the next one began (#1150) is the old owner's.</summary>
    [PostgreSqlFact]
    public async Task A_result_that_still_waits_is_sent_to_nobody_after_a_handover()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var sessions = new PostgresSessionStore(db.Config);
        var completions = new ChatCompletions(db.Config);
        await completions.InitializeAsync();
        async Task QueueAsync(string text)
        {
            var session = (await sessions.GetByIdAsync("s1"))!;
            session.Mode = AgentHub.Api.Models.SessionMode.Scheduled;
            await completions.QueueAsync(session, "telegram", text, default);
            await completions.ResetAsync("s1", true, default);
        }
        await QueueAsync("the old owner's result");
        var handover = db.Service(new FakeRuntime(), new MemoryStorage());
        await handover.ApplyAsync("root", (await handover.PreviewAsync("root", From, To, false, default)).Token!, default);
        await QueueAsync("the new owner's result");
        Assert.Equal(2, await db.ScalarAsync("SELECT count(*) FROM chat_earlier_results"));
        await db.ExecuteAsync("UPDATE chat_earlier_results SET due = now()");

        var chat = new Chat();
        using var worker = new ChatCompletionWorker(completions, sessions, [chat], NullLogger<ChatCompletionWorker>.Instance);
        await worker.StartAsync(default);
        // The old one is taken first, so it has been decided when the new one arrives.
        await chat.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));
        await worker.StopAsync(default);
        Assert.Equal([(To, "the new owner's result")], chat.Sent);
        Assert.Equal(0, await db.ScalarAsync("SELECT count(*) FROM chat_earlier_results"));
    }

    private sealed class Chat : ICompletionObserver
    {
        public readonly List<(string Owner, string Text)> Sent = [];
        public readonly TaskCompletionSource Arrived = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool Enabled => true;
        public string Platform => "telegram";
        public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default) => Task.CompletedTask;
        public Task CompleteAsync(SessionRecord session, string message, CancellationToken ct)
        {
            Sent.Add((session.Owner, message));
            if (message.StartsWith("the new")) Arrived.TrySetResult();
            return Task.CompletedTask;
        }
    }

    /// <summary>A reply from the old owner's chat waits for a session that lost its pod. It holds no lock the handover looks at.</summary>
    [PostgreSqlTheory]
    [InlineData(true), InlineData(false)]
    public async Task A_chat_reply_on_its_way_does_not_reach_the_new_owners_session(bool beforeTheSend)
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        await db.ExecuteAsync("UPDATE sessions SET status = 'Running', converted_from = 'Autonomous' WHERE id = 's1'");
        var sessions = new PostgresSessionStore(db.Config);
        var completions = new ChatCompletions(db.Config);
        await completions.InitializeAsync();
        var handover = db.Service(new FakeRuntime(), new MemoryStorage());
        async Task HandOverAsync() => await handover.ApplyAsync("root", (await handover.PreviewAsync("root", From, To, false, default)).Token!, default);

        var sent = new List<string>();
        var pods = RuntimeProofProxy.Make<IAgentPodRequests>((_, args) => TakeAsync((HttpRequestMessage)args![1]!));
        async Task<HttpResponseMessage> TakeAsync(HttpRequestMessage request)
        {
            // The last moment there is. Whatever pod answers belongs to the new owner by now, and knows only the new token.
            await HandOverAsync();
            var token = Assert.Single(request.Headers.GetValues("X-Agent-Token"));
            sent.Add(token);
            return new(token == (await sessions.GetByIdAsync("s1"))!.CallbackToken ? System.Net.HttpStatusCode.OK : System.Net.HttpStatusCode.Unauthorized);
        }
        var checks = 0;
        var said = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var followUps = new ChatFollowUps(
            RuntimeProofProxy.Make<ISessionService>((method, _) => method.Name == "GetSessionAsync" ? Task.FromResult<AgentHub.Api.Models.SessionInfo?>(
                new() { Id = "s1", Owner = From, Title = "s1", Mode = AgentHub.Api.Models.SessionMode.Interactive, Phase = "Running", PodIp = "127.0.0.1" }) : null),
            sessions, new PostgresSessionExpiryLock(db.Config), pods, completions, new ConfigurationBuilder().Build(), NullLogger<ChatFollowUps>.Instance, null!);
        await followUps.EnqueueAsync(new() { Id = "s1", Owner = From, Title = "s1", Mode = AgentHub.Api.Models.SessionMode.Interactive, Phase = "Running",
            ConvertedFrom = AgentHub.Api.Models.SessionMode.Autonomous }, "telegram", "secret of the old owner", async _ =>
            {
                // The second check comes after the session was read and right before the send.
                if (++checks != 2 || !beforeTheSend) return true;
                await HandOverAsync();
                // The new owner writes from a chat at once, and an answer waits to be sent.
                Assert.True(await completions.BeginAsync("s1", To, "telegram", default, "new task"));
                await completions.QueueAsync((await sessions.GetByIdAsync("s1"))!, "telegram", "new reply", default, new("new", false));
                return true;
            }, (text, _) => { said.TrySetResult(text); return Task.CompletedTask; }, default);

        Assert.StartsWith(beforeTheSend ? "The session stopped before your message was delivered." : "Could not restart or confirm delivery.",
            await said.Task.WaitAsync(TimeSpan.FromSeconds(20)));
        var moved = (await sessions.GetByIdAsync("s1"))!;
        Assert.Equal(To, moved.Owner);
        Assert.Equal(beforeTheSend ? [] : ["t1"], sent);
        Assert.NotEqual("t1", moved.CallbackToken);

        await db.ExecuteAsync("UPDATE chat_completions SET due = now() WHERE due IS NOT NULL");
        if (beforeTheSend) Assert.Equal("new reply", (await completions.ClaimAsync(default))?.Text);
        else
        {
            // Noted for the old chat, and no answer of the new owner's turns.
            Assert.Equal(1, await db.ScalarAsync("SELECT count(*) FROM chat_completions WHERE session_id = 's1' AND owner = 'admin'"));
            await completions.QueueAsync(moved, "telegram", "the new owner's answer", default, new("t", false));
            await db.ExecuteAsync("UPDATE chat_completions SET due = now() WHERE due IS NOT NULL");
            Assert.Null(await completions.ClaimAsync(default));
        }
        await followUps.StopAsync(default);
    }

    [PostgreSqlFact]
    public async Task A_session_created_before_the_switch_makes_the_preview_stale()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var runtime = new FakeRuntime();
        runtime.OnLiveCheck = check => check < 3 ? Task.CompletedTask : new PostgresSessionStore(db.Config).UpsertAsync(
            new SessionRecord { Id = "late", Owner = From, Title = "late", CallbackToken = "late" });
        var service = db.Service(runtime, new MemoryStorage());
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        Assert.Equal("preview_stale", (await Assert.ThrowsAsync<HandoverRefusedException>(() => service.ApplyAsync("root", token, default))).Code);
        Assert.NotNull(await new PostgresSessionStore(db.Config).GetAsync(From, "s1"));
        Assert.NotNull(await new PostgresSessionStore(db.Config).GetAsync(From, "late"));
    }

    [PostgreSqlFact]
    public async Task An_open_handover_is_finished_by_one_backend_at_a_time()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var locks = new PostgresSessionExpiryLock(db.Config);
        var runtime = new FakeRuntime { FailRebuild = true };
        var service = db.Service(runtime, new MemoryStorage(), locks: locks);
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        await service.ApplyAsync("root", token, default);
        var id = (await db.Store().ListAsync(1))[0].Id;
        runtime.FailRebuild = false;
        runtime.Calls.Clear();
        await using (await locks.TryAcquireAsync($"handover:{id}"))
        {
            Assert.Equal(1, await service.FinishPendingAsync(default));
            Assert.Empty(runtime.Calls);
        }
        // What the regular pass of any backend does, without a preview or apply.
        Assert.Equal(0, await service.FinishPendingAsync(default));
        Assert.Equal("completed", (await db.Store().ListAsync(1))[0].State);
    }

    [PostgreSqlTheory]
    [InlineData(5_000), InlineData(20_000)]
    public async Task An_owner_with_very_many_sessions_is_handed_over_with_few_locks(int count)
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        await db.ExecuteAsync($"INSERT INTO sessions (id, owner, title, mode, agent_session_id, callback_token) SELECT 'many-' || i, 'admin', 'many ' || i, 'Interactive', 'a', 'many-' || i FROM generate_series(1, {count}) AS i");
        // Only this test's connections: other tests on the same server hold many at times.
        var own = new NpgsqlConnectionStringBuilder(db.Config.GetConnectionString("Postgres")).ApplicationName;
        long held = 0;
        var service = db.Service(new FakeRuntime(), new MemoryStorage(), beforeStep: async (_, _) =>
            held = Math.Max(held, await db.ScalarAsync($"SELECT count(*) FROM pg_locks JOIN pg_stat_activity a USING (pid) WHERE locktype = 'advisory' AND a.application_name = '{own}'")));
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        await service.ApplyAsync("root", token, default);
        Assert.Equal(0, await db.ScalarAsync("SELECT count(*) FROM sessions WHERE owner = 'admin'"));
        Assert.True(held is > 0 and < 200, $"{held} advisory locks at once");
    }

    [PostgreSqlFact]
    public async Task An_action_on_another_session_waits_for_the_switch_instead_of_failing()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var locks = new PostgresSessionExpiryLock(db.Config);
        Task<IAsyncDisposable?>? action = null;
        var inventory = await db.Store().InventoryAsync(From, To);
        await db.Store(async (_, _) =>
        {
            if (action is not null) return;
            action = locks.TryAcquireAsync("somebody-elses");
            await Task.Delay(300);
            Assert.False(action.IsCompleted);
        }).ApplyAsync("root", From, To, false, inventory.Moves);
        await using var held = await action!.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.NotNull(held);
    }

    [Fact]
    public void Busy_sessions_are_counted_and_only_the_first_few_named()
    {
        static string Message(params string[] titles) => new HandoverBusyException(titles.Select((t, i) => new BusySession($"id{i}", t)).ToList()).Message;
        Assert.Equal("1 session is being started, paused or changed right now: “Report”. Try again in a moment; if a start was interrupted, this clears by itself within 5 minutes.", Message("Report"));
        Assert.Equal("5 sessions are being started, paused or changed right now: “A”, “id1”, “C d” and 2 more. Try again in a moment; if a start was interrupted, this clears by itself within 5 minutes.", Message("A", " ", "C\n d", "D", "E"));
        Assert.True(Message(Enumerable.Range(0, 5000).Select(_ => new string('x', 500)).ToArray()).Length < 450);
    }

    [PostgreSqlFact]
    public async Task Starts_and_handovers_racing_never_both_go_ahead()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var locks = new PostgresSessionExpiryLock(db.Config);
        int busy = 0, switched = 0, started = 0;
        // Until each outcome came up often enough, whatever the speed of the machine. Every third round
        // begins while a session is held, so that a busy one does not depend on luck.
        for (var round = 0; round < 400 && (round < 60 || busy < 10 || switched < 10); round++)
        {
            var working = 0;
            var overlaps = 0;
            // Seen from inside the switch, at each of its steps.
            void Look() { if (Volatile.Read(ref working) == 1) overlaps++; }
            var inventory = await db.Store().InventoryAsync(From, To);
            using var stop = new CancellationTokenSource();
            var first = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var starts = Task.Run(async () =>
            {
                while (!stop.IsCancellationRequested)
                {
                    await using (var held = await locks.TryAcquireAsync("s1"))
                    {
                        if (held is null) continue;
                        Interlocked.Increment(ref started);
                        Volatile.Write(ref working, 1);
                        await Task.Delay(first.TrySetResult() && round % 3 == 0 ? 40 : 1);
                        Volatile.Write(ref working, 0);
                    }
                    await Task.Delay(Random.Shared.Next(0, 6));
                }
            });
            if (round % 3 == 0) await first.Task; else await Task.Delay(Random.Shared.Next(0, 6));
            try
            {
                await db.Store(async (_, _) => { Look(); await Task.Delay(1); Look(); })
                    .ApplyAsync("root", From, To, false, inventory.Moves);
                switched++;
                await db.ExecuteAsync("UPDATE sessions SET owner = 'admin' WHERE owner = 'alice' AND id IN ('s1', 's2', 's3')");
            }
            catch (HandoverBusyException) { busy++; }
            finally { await stop.CancelAsync(); await starts; }
            Assert.Equal(0, overlaps);
        }
        // Both outcomes came up, or the rounds prove nothing.
        Assert.True(switched >= 10 && busy >= 10 && started >= 20, $"{switched} switched, {busy} busy, {started} started");
    }

    [PostgreSqlTheory]
    // Rows that appear once the switch has counted, by whatever way: right before their table is moved.
    [InlineData("sessions", "INSERT INTO sessions (id, owner, title, mode, agent_session_id, callback_token, schedule) VALUES ('late', 'admin', 'late', 'Scheduled', 'a', 'late', '0 3 * * *')")]
    [InlineData("projects", "INSERT INTO projects (id, owner, name) VALUES ('late', 'admin', 'late')")]
    public async Task A_row_that_appears_during_the_switch_undoes_it(string table, string insert)
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var inserted = false;
        var service = db.Service(new FakeRuntime(), new MemoryStorage(), beforeStep: async (step, _) =>
        {
            if (inserted || step != table) return;
            inserted = true;
            await db.ExecuteAsync(insert);
        });
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;

        var refused = await Assert.ThrowsAsync<HandoverRefusedException>(() => service.ApplyAsync("root", token, default));

        Assert.True(inserted);
        Assert.Equal("preview_stale", refused.Code);
        Assert.Equal(0, await db.ScalarAsync("SELECT count(*) FROM sessions WHERE owner = 'alice' AND id IN ('s1', 's2', 's3', 'late')"));
        Assert.Equal(1, await db.ScalarAsync($"SELECT count(*) FROM {table} WHERE owner = 'admin' AND id = 'late'"));
        Assert.Equal(0, await db.ScalarAsync("SELECT count(*) FROM owner_handovers"));
    }

    [PostgreSqlFact]
    public async Task A_session_written_during_the_switch_waits_and_stays_with_its_owner()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var sessions = new PostgresSessionStore(db.Config);
        Task? write = null;
        var service = db.Service(new FakeRuntime(), new MemoryStorage(), beforeStep: async (step, _) =>
        {
            if (write is not null || step != "sessions") return;
            write = sessions.UpsertAsync(new SessionRecord { Id = "late", Owner = From, Title = "late", CallbackToken = "late", Mode = AgentHub.Api.Models.SessionMode.Scheduled });
            await Task.Delay(300);
            Assert.False(write.IsCompleted);
        });
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        await service.ApplyAsync("root", token, default);
        await write!.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.NotNull(await sessions.GetAsync(From, "late"));
        Assert.DoesNotContain("late", (await db.Store().ListAsync(1))[0].SessionIds);
        Assert.NotNull(await sessions.GetAsync(To, "s1"));
    }

    [PostgreSqlFact]
    public async Task A_backend_that_waited_with_an_old_list_repeats_nothing()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var runtime = new FakeRuntime { FailRebuild = true };
        var first = db.Service(runtime, new MemoryStorage());
        await first.ApplyAsync("root", (await first.PreviewAsync("root", From, To, false, default)).Token!, default);
        runtime.FailRebuild = false;
        runtime.Calls.Clear();
        // It has read the list; before it gets the lock, another backend finishes the handover.
        var locks = RuntimeProofProxy.Make<ISessionExpiryLock>((_, args) => LateAsync((string)args![0]!));
        async Task<IAsyncDisposable?> LateAsync(string key)
        {
            await db.ExecuteAsync("UPDATE owner_handovers SET state = 'completed', completed_at = now()");
            return await new PostgresSessionExpiryLock(db.Config).TryAcquireAsync(key);
        }
        Assert.Equal(0, await db.Service(runtime, new MemoryStorage(), locks: locks).FinishPendingAsync(default));
        Assert.Empty(runtime.Calls);
        Assert.Empty(runtime.CopiesUpdated);
    }

    [PostgreSqlFact]
    public async Task Moved_sessions_get_a_new_callback_token()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var sessions = new PostgresSessionStore(db.Config);
        var before = (await sessions.ListAsync(From)).ToDictionary(s => s.Id, s => s.CallbackToken);
        var service = db.Service(new FakeRuntime(), new MemoryStorage());
        await service.ApplyAsync("root", (await service.PreviewAsync("root", From, To, false, default)).Token!, default);
        var after = (await sessions.ListAsync(To)).Where(s => before.ContainsKey(s.Id)).ToList();
        Assert.Equal(before.Count, after.Count);
        Assert.All(after, s => { Assert.Matches("^[0-9a-f]{64}$", s.CallbackToken); Assert.NotEqual(before[s.Id], s.CallbackToken); });
        Assert.Equal(after.Count, after.Select(s => s.CallbackToken).Distinct().Count());
        foreach (var token in before.Values) Assert.Null(await sessions.GetByCallbackTokenAsync(token));
    }

    [PostgreSqlFact]
    public async Task The_token_is_bound_to_the_admin_who_previewed()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var service = db.Service(new FakeRuntime(), new MemoryStorage());
        var token = (await service.PreviewAsync("root", From, To, false, default)).Token!;
        var refused = await Assert.ThrowsAsync<HandoverRefusedException>(() => service.ApplyAsync("mallory", token, default));
        Assert.Equal("invalid_token", refused.Code);
    }

    [PostgreSqlFact]
    public async Task Source_and_target_are_checked()
    {
        await using var db = await HandoverDatabase.CreateAsync();
        await db.SeedAsync();
        var service = db.Service(new FakeRuntime(), new MemoryStorage());
        async Task<string> Code(string from, string to) =>
            (await Assert.ThrowsAsync<HandoverRefusedException>(() => service.PreviewAsync("root", from, to, false, default))).Code;

        Assert.Equal("invalid_source", await Code("bob", To));          // an OIDC user is not a source
        Assert.Equal("invalid_target", await Code(From, "dev"));        // nor is a single-user name a target
        Assert.Equal("unknown_target", await Code(From, "nobody"));     // the target has signed in
        Assert.Equal("unknown_target", await Code(From, "ALICE"));      // by exact name

        var apiKeyMode = db.Service(new FakeRuntime(), new MemoryStorage(), HubAuthOptions.ForApiKey("k", From));
        Assert.Equal("oidc_required",
            (await Assert.ThrowsAsync<HandoverRefusedException>(() => apiKeyMode.PreviewAsync("root", From, To, false, default))).Code);
    }

    private sealed class FakeRuntime : IOwnerHandoverRuntime
    {
        public List<string> Calls { get; } = [];
        public IReadOnlyList<string> Live { get; set; } = [];
        /// <summary>Runs with the number of the live check, which the handover makes at apply and again before the switch.</summary>
        public Func<int, Task>? OnLiveCheck { get; set; }
        private int _liveChecks;
        public bool FailRebuild { get; set; }
        public int Copies => Calls.Count(c => c.StartsWith("copy:"));
        public int Deletes => Calls.Count(c => c.StartsWith("delete:"));

        public async Task<HandoverActivity> HandoverActivityAsync(string owner, CancellationToken ct = default)
        {
            if (OnLiveCheck is not null) await OnLiveCheck(++_liveChecks);
            return new HandoverActivity(Live, false);
        }
        public Task<IReadOnlyList<CredentialKindPreview>> CredentialPreviewAsync(string from, string to, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<CredentialKindPreview>>([new(OwnerHandoverCredentials.GitPats, 2, 0)]);
        public Task CopyCredentialsAsync(string from, string to, CancellationToken ct = default) { Calls.Add($"copy:{from}->{to}"); return Task.CompletedTask; }
        public Task DeleteCredentialsAsync(string owner, CancellationToken ct = default) { Calls.Add($"delete:{owner}"); return Task.CompletedTask; }
        public Task SuspendSchedulesAsync(IReadOnlyCollection<string> ids, bool suspend, CancellationToken ct = default)
        { Calls.AddRange(ids.Select(id => $"{(suspend ? "suspend" : "restore")}:{id}")); return Task.CompletedTask; }
        public List<string> CopiesUpdated { get; } = [];
        public bool FailCopies { get; set; }
        public Task UpdateSecretCopiesAsync(string id, CancellationToken ct = default)
        {
            if (FailCopies) throw new SessionSecretCopiesPendingException(1);
            CopiesUpdated.Add(id);
            return Task.CompletedTask;
        }
        public Task RebuildScheduleAsync(string owner, string id, CancellationToken ct = default)
        {
            if (FailRebuild) throw new InvalidOperationException("apiserver unavailable");
            Calls.Add($"rebuild:{owner}:{id}");
            return Task.CompletedTask;
        }
    }

    internal sealed class MemoryStorage : IArtifactStore
    {
        private readonly SortedDictionary<string, long> _objects = new(StringComparer.Ordinal);
        public bool FailCleanup { get; set; }
        public int CopyCount { get; private set; }
        public bool FailCopy { get; set; }
        public IEnumerable<string> Keys => _objects.Keys;
        public void Put(string key, long size) => _objects[key] = size;
        public string PresignPut(string key, TimeSpan ttl) => "";
        public string PresignGet(string key, TimeSpan ttl) => "";
        public Task<string?> GetTextAsync(string key, CancellationToken ct = default) => Task.FromResult<string?>(null);
        public Task DeleteAsync(string key, CancellationToken ct = default) { _objects.Remove(key); return Task.CompletedTask; }
        public Task DeleteByPrefixAsync(string prefix, CancellationToken ct = default)
        {
            if (FailCleanup) throw new IOException("cleanup unavailable");
            foreach (var key in _objects.Keys.Where(k => k.StartsWith(prefix, StringComparison.Ordinal)).ToList()) _objects.Remove(key);
            return Task.CompletedTask;
        }
        public Action? AfterHead { get; set; }
        public Task<ArtifactObjectInfo?> HeadAsync(string key, CancellationToken ct = default)
        {
            var info = _objects.TryGetValue(key, out var size) ? new ArtifactObjectInfo(size, null) : null;
            AfterHead?.Invoke();
            return Task.FromResult(info);
        }
        public async IAsyncEnumerable<ArtifactListing> ListObjectsAsync(string prefix, [EnumeratorCancellation] CancellationToken ct = default)
        {
            await Task.Yield();
            foreach (var (key, size) in _objects.Where(o => o.Key.StartsWith(prefix, StringComparison.Ordinal)).ToList())
                yield return new ArtifactListing(key, size);
        }
        public Task CopyObjectAsync(string sourceKey, string destinationKey, long size, CancellationToken ct = default)
        {
            if (FailCopy) throw new IOException("object storage unavailable");
            CopyCount++;
            _objects[destinationKey] = _objects[sourceKey];
            return Task.CompletedTask;
        }
    }

    private sealed class HandoverDatabase : IAsyncDisposable
    {
        private readonly string _base;
        private readonly string _schema;
        private readonly NpgsqlDataSource _raw;
        public IConfiguration Config { get; }

        private HandoverDatabase(string @base, string schema, IConfiguration config)
        {
            _base = @base; _schema = schema; Config = config;
            _raw = NpgsqlDataSource.Create(config.GetConnectionString("Postgres")!);
        }

        public OwnerHandoverStore Store(Func<string, CancellationToken, Task>? beforeStep = null) => new(Config, beforeStep);

        public OwnerHandoverService Service(IOwnerHandoverRuntime runtime, IArtifactStore storage, HubAuthOptions? auth = null,
            ISessionExpiryLock? locks = null, Func<string, CancellationToken, Task>? beforeStep = null,
            IDataProtectionProvider? protection = null) =>
            new(Store(beforeStep), new SingleUserOwnerStore(Config), new UserDirectory(Config), storage,
                protection ?? new EphemeralDataProtectionProvider(), auth ?? HubAuthOptions.Resolve(new ConfigurationBuilder()
                    .AddInMemoryCollection(new Dictionary<string, string?> { ["Oidc:Authority"] = "https://sso.example.com" }).Build()),
                NullLogger<OwnerHandoverService>.Instance, runtime, locks);

        public async Task ExecuteAsync(string sql) { await using var cmd = _raw.CreateCommand(sql); await cmd.ExecuteNonQueryAsync(); }
        public async Task<long> ScalarAsync(string sql) { await using var cmd = _raw.CreateCommand(sql); return (long)(await cmd.ExecuteScalarAsync())!; }

        public static async Task<HandoverDatabase> CreateAsync()
        {
            var baseCs = Environment.GetEnvironmentVariable(PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable)!;
            var schema = $"handover_test_{Guid.NewGuid():N}";
            await using (var c = new NpgsqlConnection(baseCs))
            {
                await c.OpenAsync();
                await using var cmd = new NpgsqlCommand($"CREATE SCHEMA \"{schema}\"", c);
                await cmd.ExecuteNonQueryAsync();
            }
            var cs = new NpgsqlConnectionStringBuilder(baseCs) { SearchPath = schema, Pooling = false, ApplicationName = schema }.ConnectionString;
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?> { ["ConnectionStrings:Postgres"] = cs }).Build();
            var protector = new Library.McpSecretProtector(new EphemeralDataProtectionProvider());
            await new UserDirectory(config).InitializeAsync();
            await new PostgresSessionStore(config).InitializeAsync();
            await new PostgresProjectStore(config).InitializeAsync();
            await new PostgresUsageStore(config).InitializeAsync();
            await new ApiTokenStore(config).InitializeAsync();
            await new ChatBindingStore(config).InitializeAsync();
            await new Library.McpServerStore(config, protector).InitializeAsync();
            await new Library.SkillStore(config, new MemoryStorage(), NullLogger<Library.SkillStore>.Instance).InitializeAsync();
            await new LibraryShareStore(config).InitializeAsync();
            await new SessionShareStore(config, NullLogger<SessionShareStore>.Instance).InitializeAsync();
            await new PostgresSessionFileRegistry(config).InitializeAsync();
            await new PostgresSessionExecutionStore(config).InitializeAsync();
            await new PostgresWebhookTriggerStore(config).InitializeAsync();
            await new PostgresSessionMessageStore(config).InitializeAsync();
            await new PostgresSecretRequestStore(config).InitializeAsync();
            await new SingleUserOwnerStore(config).InitializeAsync();
            await new OwnerHandoverStore(config).InitializeAsync();
            return new HandoverDatabase(baseCs, schema, config);
        }

        /// <summary>admin (the API-key owner) with three sessions, one scheduled; alice (the target) with
        /// clashing names; bob and carol as bystanders.</summary>
        public async Task SeedAsync()
        {
            var users = new UserDirectory(Config);
            foreach (var u in new[] { "admin", "alice", "bob", "carol" })
                await users.RecordLoginAsync(u, $"{u}@example.com", u);
            var oldKey = KubernetesSessionService.OwnerKey(From);
            await ExecAsync($$"""
                INSERT INTO sessions (id, owner, mode, claude_session_id, callback_token, agent_session_id, project_id) VALUES
                    ('s1', 'admin', 'Interactive', 'c1', 't1', 'c1', 'p1'),
                    ('s2', 'admin', 'Autonomous', 'c2', 't2', 'c2', NULL),
                    ('s3', 'admin', 'Scheduled', 'c3', 't3', 'c3', NULL),
                    ('sa', 'alice', 'Interactive', 'ca', 'ta', 'ca', 'pa'),
                    ('sb', 'bob', 'Interactive', 'cb', 'tb', 'cb', 'pb');
                INSERT INTO projects (id, owner, name) VALUES
                    ('p1', 'admin', 'Tools'), ('p2', 'admin', 'Other'), ('pa', 'alice', 'tools'), ('pb', 'bob', 'Bobs');
                INSERT INTO project_shares (project_id, subject_type, subject, role) VALUES
                    ('p1', 'user', 'alice', 'Viewer'), ('pb', 'user', 'admin', 'Viewer');
                INSERT INTO session_shares (session_id, recipient_owner, role) VALUES
                    ('s1', 'alice', 'Viewer'), ('s1', 'carol', 'Viewer'),
                    ('sb', 'admin', 'Viewer'), ('sb', 'alice', 'Collaborator');
                INSERT INTO session_message_choices (session_id, recipient_owner, enabled) VALUES
                    ('s1', 'alice', true), ('s1', 'carol', true), ('sb', 'admin', true), ('sb', 'alice', false);
                INSERT INTO project_message_choices (project_id, recipient_owner, enabled) VALUES
                    ('p1', 'alice', true), ('p1', 'carol', true), ('pb', 'admin', true);
                INSERT INTO skills (id, owner, name, description, content) VALUES
                    ('k1', 'admin', 'deploy', '', 'x'), ('k2', 'alice', 'deploy', '', 'y'), ('k3', 'admin', 'review', '', 'z');
                INSERT INTO mcp_servers (id, owner, name, config_json) VALUES
                    ('m1', 'admin', 'github', '{}'), ('m2', 'alice', 'GitHub', '{}');
                INSERT INTO session_usage (session_id, owner, cost_usd) VALUES ('s1', 'admin', 2.0);
                INSERT INTO usage_monthly (owner, month, cost_usd) VALUES
                    ('admin', date '2026-10-01', 2.0), ('alice', date '2026-10-01', 3.0);
                INSERT INTO session_files (id, session_id, owner, name, extension, declared_mime_type, size, storage_kind,
                        storage_locator, state, preview_state, creator, source, created_at) VALUES
                    ('f1', 's1', 'admin', 'a.txt', '.txt', 'text/plain', 5, 's3', 'sessions/admin/s1/files/f1/a.txt',
                     'Ready', 'None', 'admin', 'upload', now());
                INSERT INTO session_executions (session_id, generation, agent, native_id, transcript_key, state_key) VALUES
                    ('s1', 0, 'Claude', 'c1', 'sessions/{{oldKey}}/s1/transcript.jsonl', 'sessions/{{oldKey}}/s1/claude-state.tgz');
                INSERT INTO api_tokens (id, owner, name, token_hash, token_prefix) VALUES ('tok1', 'admin', 'cli', 'h', 'oah_');
                """);
            await new ChatBindingStore(Config).UpsertAsync(new ChatBinding("telegram", "s1", "admin", "chat-1", null, null, true));
        }

        /// <summary>Every row of the tables a handover touches, as text, for before/after comparisons.</summary>
        public async Task<string> SnapshotAsync()
        {
            var parts = new List<string>();
            foreach (var table in new[] { "sessions", "projects", "project_shares", "session_shares", "session_message_choices", "project_message_choices", "skills", "mcp_servers",
                         "session_usage", "usage_monthly", "session_files", "session_executions", "api_tokens",
                         "chat_session_bindings", "library_shares", "owner_handovers" })
                parts.Add(table + ":" + await ScalarAsync<string>(
                    $"SELECT coalesce(string_agg(t::text, '|' ORDER BY t::text), '') FROM {table} t"));
            return string.Join("\n", parts);
        }

        public async Task ExecAsync(string sql)
        {
            await using var cmd = _raw.CreateCommand(sql);
            await cmd.ExecuteNonQueryAsync();
        }

        public async Task<long> CountAsync(string sql) => await ScalarAsync<long>(sql);

        public async Task<T> ScalarAsync<T>(string sql)
        {
            await using var cmd = _raw.CreateCommand(sql);
            return (T)(await cmd.ExecuteScalarAsync())!;
        }

        public async ValueTask DisposeAsync()
        {
            await _raw.DisposeAsync();
            await using var c = new NpgsqlConnection(_base);
            await c.OpenAsync();
            await using var cmd = new NpgsqlCommand($"DROP SCHEMA IF EXISTS \"{_schema}\" CASCADE", c);
            await cmd.ExecuteNonQueryAsync();
        }
    }
}
