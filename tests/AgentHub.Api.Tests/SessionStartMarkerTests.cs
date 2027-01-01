using AgentHub.Api.Admin;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A session's start and an owner handover do not pass each other while the request for the pod is
/// on its way (docs/apikey-handover.md).</summary>
[Collection("ScheduleClusterRig on Postgres")]
public class SessionStartMarkerTests
{
    private static readonly TimeSpan Soon = TimeSpan.FromSeconds(20);

    private sealed record Scene(PostgresSharingDatabase Database, ScheduleClusterRig Rig, KubernetesSessionService Service, OwnerHandoverStore Handover) : IAsyncDisposable
    {
        public static async Task<Scene> StartAsync(SessionMode mode = SessionMode.Interactive, ISessionStartMarker? marker = null)
        {
            var database = await PostgresSharingDatabase.CreateAsync();
            var rig = await ScheduleClusterRig.Start();
            rig.Record.Mode = mode;
            rig.Record.ProjectId = null;
            rig.Record.Prompt = "report";
            await database.Sessions.UpsertAsync(rig.Record);
            var handover = new OwnerHandoverStore(database.Configuration);
            await handover.InitializeAsync();
            var service = rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration),
                startMarker: marker ?? new PostgresSessionStartMarker(database.Configuration));
            await service.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
            return new(database, rig, service, handover);
        }
        /// <summary>A second backend on the same database and cluster, with locks of its own.</summary>
        public KubernetesSessionService OtherBackend() => Rig.CreateService(Database, new PostgresSessionSecretCopyLock(Database.Configuration),
            startMarker: new PostgresSessionStartMarker(Database.Configuration));
        public async Task<object?> SqlAsync(string sql)
        {
            await using var connection = new NpgsqlConnection(Database.Configuration.GetConnectionString("Postgres"));
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand(sql, connection);
            return await command.ExecuteScalarAsync();
        }
        public async Task<bool> MarkedAsync() => await SqlAsync("SELECT 1 FROM sessions WHERE id = 'sid' AND starting_since IS NOT NULL") is not null;
        public async Task<HandoverAuditEntry> HandOverAsync()
        {
            var observed = await Handover.ObserveAsync("owner");
            var inventory = await Handover.InventoryAsync("owner", "next");
            return await Handover.ApplyAsync("root", "owner", "next", false, inventory.Moves, default, observed);
        }
        public async ValueTask DisposeAsync() { await Rig.DisposeAsync(); await Database.DisposeAsync(); }
    }

    [PostgreSqlFact]
    public async Task StartFilesFollowTheSessionThroughOwnerHandover()
    {
        await using var scene = await Scene.StartAsync();
        var session = await scene.Service.CreateSessionOnceAsync("owner", new CreateSessionRequest
        {
            Title = "notes", Prompt = "Read", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey,
            InitialFiles = [new("one.txt", "text/plain", 5)]
        }, Guid.NewGuid());
        await scene.Service.PauseSessionAsync("owner", session.Id);
        await scene.HandOverAsync();
        var moved = (await scene.Database.Sessions.GetAsync("next", session.Id))!;
        Assert.Equal(session.WaitingForFiles!.Deadline, moved.StartFiles!.Deadline);
        var starts = new StartFileStore(scene.Database.Configuration);
        Task<StartFiles?> Reserve(string actor) => starts.ChangeAsync(actor, session.Id,
            (s, now) => s.Begin(0, Guid.NewGuid(), now), default);
        Assert.Null(await Reserve("owner"));
        Assert.NotNull(await Reserve("next"));
    }

    [PostgreSqlFact]
    public async Task APodOnItsWay_KeepsTheHandoverOut_AlsoWithoutTheLock()
    {
        await using var scene = await Scene.StartAsync();
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.HoldCreate = (arrived, release);
        var start = scene.Service.ResumeSessionAsync("owner", "sid");
        await arrived.Task.WaitAsync(Soon);
        // The connection with the lifecycle lock is gone.
        Assert.Equal(1L, await scene.SqlAsync("SELECT count(pg_terminate_backend(pid)) FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('sid', 1)"));

        var busy = await Assert.ThrowsAsync<HandoverBusyException>(scene.HandOverAsync);
        Assert.Equal("sid", Assert.Single(busy.Sessions).Id);

        release.SetResult();
        await start.WaitAsync(Soon);
        Assert.Equal(["pod"], scene.Rig.Started);
        Assert.False(await scene.MarkedAsync());
        Assert.NotNull(await scene.Database.Sessions.GetAsync("owner", "sid"));
        // Decided: from here on the pod itself is what the handover looks at.
        await scene.HandOverAsync();
    }

    [PostgreSqlTheory]
    [InlineData(1, true), InlineData(4, true), InlineData(6, false)]
    public async Task AStartWhoseBackendEnded_CountsUntilTheRequestIsOver(int minutes, bool busy)
    {
        await using var scene = await Scene.StartAsync();
        await scene.SqlAsync($"UPDATE sessions SET starting_since = clock_timestamp() - interval '{minutes} minutes' WHERE id = 'sid'");
        if (busy)
        {
            Assert.Contains("clears by itself within 5 minutes", (await Assert.ThrowsAsync<HandoverBusyException>(scene.HandOverAsync)).Message);
            return;
        }
        await scene.HandOverAsync();
        Assert.False(await scene.MarkedAsync());
        Assert.NotNull(await scene.Database.Sessions.GetAsync("next", "sid"));
    }

    [PostgreSqlTheory]
    [InlineData(403, false), InlineData(409, false), InlineData(422, false), InlineData(429, false)]
    [InlineData(408, true), InlineData(500, true), InlineData(504, true)]
    public async Task OnlyAnAnswerThatRulesThePodOut_SettlesAStart(int status, bool stays)
    {
        await using var scene = await Scene.StartAsync();
        scene.Rig.CreateStatus = status;
        try { await scene.Service.ResumeSessionAsync("owner", "sid"); }
        catch (k8s.Autorest.HttpOperationException e) { Assert.Equal(status, (int)e.Response.StatusCode); }
        Assert.Empty(scene.Rig.Started);
        Assert.Equal(stays, await scene.MarkedAsync());
    }

    [PostgreSqlTheory]
    [InlineData(SessionMode.Interactive), InlineData(SessionMode.Scheduled)]
    public async Task AStartForThePreviousOwner_AsksForNothing(SessionMode mode)
    {
        var marker = new SwappingMarker();
        await using var scene = await Scene.StartAsync(mode, marker);
        marker.Inner = new PostgresSessionStartMarker(scene.Database.Configuration);
        // Everything is prepared; the owner changes right before the marker.
        marker.Before = () => scene.SqlAsync("UPDATE sessions SET owner = 'next' WHERE id = 'sid'");

        var refused = await Assert.ThrowsAsync<InvalidOperationException>(() => mode == SessionMode.Scheduled
            ? scene.Service.RebuildScheduleAsync("owner", "sid") : scene.Service.ResumeSessionAsync("owner", "sid"));

        Assert.Equal("This session now belongs to another owner.", refused.Message);
        Assert.Empty(scene.Rig.Started);
        Assert.False(await scene.MarkedAsync());
    }

    [PostgreSqlTheory]
    // Which outcome becomes known first makes no difference.
    [InlineData(0, 1), InlineData(1, 0), InlineData(0, 1, 2), InlineData(2, 1, 0), InlineData(1, 2, 0)]
    public async Task StartsThatOverlap_AreSettledTogether_ByTimeOnly(params int[] order)
    {
        await using var scene = await Scene.StartAsync();
        var marker = new PostgresSessionStartMarker(scene.Database.Configuration);
        var starts = new List<SessionStart>();
        foreach (var _ in order) starts.Add((await marker.SetAsync("owner", "sid"))!);
        Assert.Equal([true, .. Enumerable.Repeat(false, order.Length - 1)], starts.Select(s => s.Alone));
        Assert.Equal(starts.Select(s => s.Since).Order(), starts.Select(s => s.Since));
        foreach (var index in order)
        {
            await marker.ClearAsync("sid", starts[index]);
            Assert.True(await scene.MarkedAsync());
        }
        await Assert.ThrowsAsync<HandoverBusyException>(scene.HandOverAsync);
        await scene.SqlAsync("UPDATE sessions SET starting_since = starting_since - interval '5 minutes' WHERE id = 'sid'");
        await scene.HandOverAsync();
        Assert.Null(await marker.SetAsync("owner", "sid"));
    }

    [PostgreSqlTheory]
    // The clock stands still, or was set back, since the earlier start.
    [InlineData(0), InlineData(120)]
    public async Task ALaterStart_HasTheLaterTime_WhateverTheClockSays(int seconds)
    {
        await using var scene = await Scene.StartAsync();
        var marker = new PostgresSessionStartMarker(scene.Database.Configuration);
        var first = (await marker.SetAsync("owner", "sid"))!;
        var ahead = (DateTime)(await scene.SqlAsync($"UPDATE sessions SET starting_since = clock_timestamp() + interval '{seconds} seconds' + interval '1 second' WHERE id = 'sid' RETURNING starting_since"))!;
        first = first with { Since = ahead };

        var second = (await marker.SetAsync("owner", "sid"))!;

        Assert.Equal(ahead.AddMicroseconds(1), second.Since);
        Assert.False(second.Alone);
        await marker.ClearAsync("sid", first);
        Assert.True(await scene.MarkedAsync());
    }

    [PostgreSqlTheory]
    // Each way a start can end and clear its marker, with an earlier start still open and without one.
    [InlineData("refused", true), InlineData("refused", false)]
    [InlineData("late", true), InlineData("late", false)]
    [InlineData("moved", true), InlineData("moved", false)]
    [InlineData("started", true), InlineData("started", false)]
    public async Task HoweverAStartEnds_TheMarkerStaysForAnEarlierOne(string end, bool earlier)
    {
        SwappingMarker marker;
        await using var scene = await Scene.StartAsync(marker: marker = new SwappingMarker());
        marker.Inner = new PostgresSessionStartMarker(scene.Database.Configuration);
        if (earlier) Assert.True((await marker.Inner.SetAsync("owner", "sid"))!.Alone);
        if (end == "refused") scene.Rig.CreateStatus = 409;
        if (end == "late") typeof(KubernetesSessionService).GetField("_createLimit", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!
                .SetValue(scene.Service, TimeSpan.Zero);
        if (end == "moved") marker.After = () => scene.SqlAsync("UPDATE sessions SET owner = 'next' WHERE id = 'sid'");

        var error = await Record.ExceptionAsync(() => scene.Service.ResumeSessionAsync("owner", "sid"));

        if (end == "late") Assert.Contains("could not be started in time", error!.Message);
        if (end == "moved") Assert.Equal("This session now belongs to another owner.", error!.Message);
        Assert.Equal(end is "moved" or "started" ? ["pod"] : Array.Empty<string>(), scene.Rig.Started);
        // Every start first removes the session's last pod; only a moved session's new one goes again.
        Assert.Equal(end == "moved" ? 2 : 1, scene.Rig.Deleted.Count(d => d == "pod/session-sid"));
        Assert.Equal(earlier, await scene.MarkedAsync());
    }

    [PostgreSqlFact]
    public async Task AMarkerThatRanOut_CountsAsNone()
    {
        await using var scene = await Scene.StartAsync();
        await scene.SqlAsync("UPDATE sessions SET starting_since = clock_timestamp() - interval '6 minutes' WHERE id = 'sid'");
        await scene.Service.ResumeSessionAsync("owner", "sid");
        Assert.Equal(["pod"], scene.Rig.Started);
        Assert.False(await scene.MarkedAsync());
    }

    [PostgreSqlFact]
    public async Task StartsAtTheSameMoment_LeaveOneAlone()
    {
        await using var scene = await Scene.StartAsync();
        var marker = new PostgresSessionStartMarker(scene.Database.Configuration);
        for (var round = 0; round < 10; round++)
        {
            await scene.SqlAsync("UPDATE sessions SET starting_since = NULL WHERE id = 'sid'");
            var starts = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => marker.SetAsync("owner", "sid")));
            var alone = Assert.Single(starts, s => s!.Alone)!;
            Assert.Equal(starts.Min(s => s!.Since), alone.Since);
        }
    }

    [PostgreSqlTheory]
    [InlineData(409), InlineData(null)]
    public async Task ASecondStartWithAnAnswer_DoesNotSettleTheFirst(int? answer)
    {
        await using var scene = await Scene.StartAsync();
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.HoldCreate = (arrived, release);
        var first = scene.Service.ResumeSessionAsync("owner", "sid");
        await arrived.Task.WaitAsync(Soon);
        await scene.SqlAsync("SELECT count(pg_terminate_backend(pid)) FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('sid', 1)");

        // This backend knows that its first start is still at work, whatever became of the connection. Another one does not.
        await Assert.ThrowsAsync<InvalidOperationException>(() => scene.Service.ResumeSessionAsync("owner", "sid"));

        scene.Rig.CreateStatus = answer;
        try { await scene.OtherBackend().ResumeSessionAsync("owner", "sid").WaitAsync(Soon); }
        catch (k8s.Autorest.HttpOperationException e) { Assert.Equal(answer, (int)e.Response.StatusCode); }

        Assert.Equal("sid", Assert.Single((await Assert.ThrowsAsync<HandoverBusyException>(scene.HandOverAsync)).Sessions).Id);
        scene.Rig.CreateStatus = null;
        release.SetResult();
        await first.WaitAsync(Soon);
        // Neither knew about the other when it ended.
        await Assert.ThrowsAsync<HandoverBusyException>(scene.HandOverAsync);
    }

    [PostgreSqlTheory]
    [InlineData("resume"), InlineData("pause"), InlineData("delete")]
    public async Task AfterTheLockWentToAnotherBackend_NoPodIsCreatedOrRemoved(string action)
    {
        await using var scene = await Scene.StartAsync();
        var service = scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(scene.Database.Configuration),
            startMarker: new PostgresSessionStartMarker(scene.Database.Configuration), lifecycle: new LostLock());
        await Assert.ThrowsAsync<SessionLockLostException>(() => action switch
        {
            "resume" => service.ResumeSessionAsync("owner", "sid"),
            "pause" => service.PauseSessionAsync("owner", "sid"),
            _ => service.DeleteSessionAsync("owner", "sid")
        });
        Assert.Empty(scene.Rig.Started);
        Assert.DoesNotContain("pod/session-sid", scene.Rig.Deleted);
        Assert.False(await scene.MarkedAsync());
        Assert.NotNull(await scene.Database.Sessions.GetAsync("owner", "sid"));
    }

    [PostgreSqlFact]
    public async Task ALockLostRightBeforeThePod_StopsTheStart()
    {
        var marker = new SwappingMarker();
        await using var scene = await Scene.StartAsync(marker: marker);
        marker.Inner = new PostgresSessionStartMarker(scene.Database.Configuration);
        var held = new LostLock { Lost = false };
        marker.After = () => { held.Lost = true; return Task.CompletedTask; };
        var service = scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(scene.Database.Configuration), startMarker: marker, lifecycle: held);
        await Assert.ThrowsAsync<SessionLockLostException>(() => service.ResumeSessionAsync("owner", "sid"));
        Assert.Empty(scene.Rig.Started);
        Assert.False(await scene.MarkedAsync());
    }

    /// <summary>The database stays away at one of the questions: the action ends there, whichever it is, and can be repeated.</summary>
    [PostgreSqlTheory]
    [InlineData("resume"), InlineData("pause"), InlineData("delete")]
    public async Task AnActionThatEndsAtAnyQuestion_CanBeRepeated(string action)
    {
        int asked;
        await using (var scene = await Scene.StartAsync())
        {
            var counting = new LostLock { Lost = false };
            await ActAsync(scene, counting);
            asked = counting.Questions;
        }
        Assert.True(asked >= (action switch { "delete" => 7, "resume" => 3, _ => 2 }), $"only {asked} questions");
        for (var i = 0; i < asked; i++)
        {
            await using var scene = await Scene.StartAsync();
            await Assert.ThrowsAsync<DatabaseBusyException>(() => ActAsync(scene, new LostLock { Kept = i, Refusal = () => new DatabaseBusyException() }));
            Assert.Empty(scene.Rig.Started);
            Assert.False(await scene.MarkedAsync());
            Assert.NotNull(await scene.Database.Sessions.GetAsync("owner", "sid"));
            if (i == 0) Assert.Empty(scene.Rig.Deleted);

            // From "starting" as well, where a resume may have ended.
            if (action == "resume" && i == asked - 1) await scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(scene.Database.Configuration),
                startMarker: new PostgresSessionStartMarker(scene.Database.Configuration), lifecycle: new LostLock { Lost = false }).PauseSessionAsync("owner", "sid");
            await ActAsync(scene, new LostLock { Lost = false });
            Assert.Equal(action == "resume" ? ["pod"] : [], scene.Rig.Started);
            if (action == "delete") Assert.Null(await scene.Database.Sessions.GetAsync("owner", "sid"));
            if (action == "pause") Assert.Equal(SessionStatus.Paused, (await scene.Database.Sessions.GetAsync("owner", "sid"))!.Status);
        }

        Task ActAsync(Scene scene, LostLock held)
        {
            var service = scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(scene.Database.Configuration),
                startMarker: new PostgresSessionStartMarker(scene.Database.Configuration), lifecycle: held);
            return action switch
            {
                "resume" => service.ResumeSessionAsync("owner", "sid"),
                "pause" => service.PauseSessionAsync("owner", "sid"),
                _ => service.DeleteSessionAsync("owner", "sid")
            };
        }
    }

    /// <summary>The row goes by the session's id alone: with a new owner it would be theirs.</summary>
    [PostgreSqlFact]
    public async Task ALockLostDuringADelete_KeepsTheSession()
    {
        await using var scene = await Scene.StartAsync();
        var service = scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(scene.Database.Configuration),
            startMarker: new PostgresSessionStartMarker(scene.Database.Configuration), lifecycle: new LostLock { Kept = 1 });
        await Assert.ThrowsAsync<SessionLockLostException>(() => service.DeleteSessionAsync("owner", "sid"));
        Assert.NotNull(await scene.Database.Sessions.GetAsync("owner", "sid"));
    }

    /// <summary>A handover that began and ended while nobody could see the lock: only the row tells.</summary>
    [PostgreSqlTheory]
    [InlineData("UPDATE sessions SET owner = 'other', callback_token = 'new' WHERE id = 'sid'", "now belongs to another owner")]
    [InlineData("UPDATE sessions SET callback_token = 'new' WHERE id = 'sid'", "changed while it was being deleted")]
    public async Task ASessionThatChangedDuringADelete_IsKept(string change, string reason)
    {
        await using var scene = await Scene.StartAsync();
        var asked = 0;
        var service = scene.Rig.CreateService(scene.Database, new PostgresSessionSecretCopyLock(scene.Database.Configuration),
            startMarker: new PostgresSessionStartMarker(scene.Database.Configuration), lifecycle: new LostLock { Lost = false, Asked = () =>
            {
                if (++asked != 2) return;
                using var connection = new Npgsql.NpgsqlConnection(scene.Database.Configuration.GetConnectionString("Postgres"));
                connection.Open();
                using var command = new Npgsql.NpgsqlCommand(change, connection);
                Assert.Equal(1, command.ExecuteNonQuery());
            } });
        var refused = await Assert.ThrowsAnyAsync<InvalidOperationException>(() => service.DeleteSessionAsync("owner", "sid"));
        Assert.Contains(reason, refused.Message);
        Assert.Equal("new", (await scene.Database.Sessions.GetByIdAsync("sid"))!.CallbackToken);
    }

    [PostgreSqlFact]
    public async Task TheRowIsOnlyDeletedAsItWasRead()
    {
        await using var scene = await Scene.StartAsync();
        ISessionStore store = scene.Database.Sessions;
        var read = (await store.GetByIdAsync("sid"))!;
        Assert.False(await store.DeleteAsync(new SessionRecord { Id = "sid", Owner = "previous", CallbackToken = read.CallbackToken }));
        Assert.False(await store.DeleteAsync(new SessionRecord { Id = "sid", Owner = read.Owner, CallbackToken = "previous" }));
        Assert.NotNull(await store.GetByIdAsync("sid"));
        Assert.True(await store.DeleteAsync(read));
        Assert.Null(await store.GetByIdAsync("sid"));
        // A second attempt, after the outcome of the first was lost for example.
        Assert.True(await store.DeleteAsync(read));
    }

    private sealed class LostLock : ISessionExpiryLock
    {
        public bool Lost { get; set; } = true;
        public Func<Exception> Refusal { get; set; } = () => new SessionLockLostException();
        public int Questions { get; private set; }
        /// <summary>How often it is still held when asked, before it is lost.</summary>
        public int Kept { get; set; }
        public Action? Asked { get; set; }
        public Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default) => Task.FromResult<IAsyncDisposable?>(new Nothing());
        public Task EnsureKeptAsync(string sessionId, CancellationToken ct = default)
        {
            Questions++;
            Asked?.Invoke();
            return Kept-- <= 0 && Lost ? Task.FromException(Refusal()) : Task.CompletedTask;
        }
        private sealed class Nothing : IAsyncDisposable { public ValueTask DisposeAsync() => ValueTask.CompletedTask; }
    }

    [PostgreSqlFact]
    public async Task AMarkerThatCannotBeCleared_DoesNotFailTheStart()
    {
        SwappingMarker marker;
        await using var scene = await Scene.StartAsync(marker: marker = new SwappingMarker { FailClear = true });
        marker.Inner = new PostgresSessionStartMarker(scene.Database.Configuration);
        await scene.Service.ResumeSessionAsync("owner", "sid");
        Assert.Equal(["pod"], scene.Rig.Started);
        Assert.True(await scene.MarkedAsync());
    }

    [PostgreSqlFact]
    public async Task BrowserHandover_ListsSessionsUntilTheirBrowserStops()
    {
        await using var scene = await Scene.StartAsync();
        scene.Rig.BrowserPod = new()
        {
            Metadata = new()
            {
                Name = "browser-sid", DeletionTimestamp = DateTime.UtcNow,
                Labels = new Dictionary<string, string> { ["agenthub.dev/session"] = "sid", ["agenthub.dev/component"] = "browser" }
            },
            Status = new() { Phase = "Failed" }
        };
        Assert.Equal(["sid"], await scene.Service.LiveSessionIdsAsync("owner"));
        Assert.True((await scene.Service.HandoverActivityAsync("owner")).BrowsersOnly);
        Assert.Empty(await scene.Service.LiveSessionIdsAsync("next"));
        scene.Rig.BrowserPod = null;
        Assert.Empty(await scene.Service.LiveSessionIdsAsync("owner"));
    }

    [PostgreSqlFact]
    public async Task ARunWithoutAPodYet_CountsAsLive()
    {
        await using var scene = await Scene.StartAsync(SessionMode.Scheduled);
        Assert.Empty(await scene.Service.LiveSessionIdsAsync("owner"));
        // A Job with an empty status; the pod in the list carries no session label yet.
        scene.Rig.ActiveRun = true;
        Assert.Equal(["sid"], await scene.Service.LiveSessionIdsAsync("owner"));
    }

    [PostgreSqlTheory]
    [InlineData(true), InlineData(false)]
    public async Task APodOfAPreviousOwner_IsRemovedByTheRegularPass(bool handedOver)
    {
        await using var scene = await Scene.StartAsync();
        if (handedOver) await scene.HandOverAsync();
        // Admitted late, after everything the handover does itself.
        scene.Rig.LivePod = true;

        Assert.Equal(0, await scene.Service.RemoveMisplacedAsync(default));

        Assert.Equal(!handedOver, scene.Rig.LivePod);
    }

    [PostgreSqlTheory]
    // The new owner has a login of its own, so the schedule is set up again, or has none.
    [InlineData(true), InlineData(false)]
    public async Task AScheduleOfAPreviousOwner_IsReplacedOrRemovedByTheRegularPass(bool login)
    {
        await using var scene = await Scene.StartAsync(SessionMode.Scheduled);
        scene.Rig.SetScheduleOwner("owner");
        Assert.Equal(0, await scene.Service.RemoveMisplacedAsync(default));
        Assert.True(scene.Rig.HasSchedule);

        await scene.HandOverAsync();
        if (login) await scene.Service.StoreCredentialsAsync("next", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
        Assert.Equal(0, await scene.Service.RemoveMisplacedAsync(default));

        Assert.False(scene.Rig.HasSchedule);
        Assert.Equal(login ? ["cronjob"] : Array.Empty<string>(), scene.Rig.Started);
    }

    [PostgreSqlTheory]
    [InlineData(true), InlineData(false)]
    public async Task ASessionCreatedDuringTheSwitch_IsRefusedWhole_OrCreatedAsUsual(bool withParent)
    {
        await using var scene = await Scene.StartAsync();
        Task<SessionInfo>? create = null;
        var handover = new OwnerHandoverStore(scene.Database.Configuration, async (step, _) =>
        {
            if (create is not null || step != "sessions") return;
            create = scene.Service.CreateSessionAsync("owner", new CreateSessionRequest { Mode = SessionMode.Interactive, Agent = AgentKind.Claude,
                AuthMode = AgentAuthMode.ApiKey, Title = "new", ParentSessionId = withParent ? "sid" : null });
            await Task.Delay(500);
            Assert.False(create.IsCompleted);
        });
        await handover.ApplyAsync("root", "owner", "next", false, (await handover.InventoryAsync("owner", "next")).Moves);

        if (withParent)
        {
            Assert.Contains("was not created", (await Assert.ThrowsAsync<ArgumentException>(() => create!.WaitAsync(Soon))).Message);
            Assert.Empty(scene.Rig.Started);
            Assert.Empty(await scene.Database.Sessions.ListAsync("owner"));
        }
        else
        {
            var created = await create!.WaitAsync(Soon);
            Assert.Equal(["pod"], scene.Rig.Started);
            Assert.Equal(created.Id, Assert.Single(await scene.Database.Sessions.ListAsync("owner")).Id);
        }
        Assert.Equal("sid", Assert.Single(await scene.Database.Sessions.ListAsync("next")).Id);
    }

    [PostgreSqlFact]
    public async Task WhatIsStoredForAPausedSession_IsCheckedAgainstItsOwnerNow()
    {
        await using var scene = await Scene.StartAsync();
        var files = new AgentHub.Api.Files.PostgresSessionFileRegistry(scene.Database.Configuration);
        await files.InitializeAsync();
        var messages = new PostgresSessionMessageStore(scene.Database.Configuration);
        await messages.InitializeAsync();
        await scene.HandOverAsync();
        // Both callers had read the session before the handover.
        Assert.Equal(AgentHub.Api.Files.SessionFileReservationResult.OwnerChanged, await files.TryReserveAsync(File("owner"), 10, 1000));
        Assert.Equal(AgentHub.Api.Files.SessionFileReservationResult.Inserted, await files.TryReserveAsync(File("next"), 10, 1000));
        await messages.AddAsync(new SessionMessageRecord { Id = "m", ToSessionId = "sid", Owner = "owner", Body = "hello" });
        Assert.Equal("next", await scene.SqlAsync("SELECT owner FROM session_messages WHERE id = 'm'"));

        var decisions = new PostgresDecisionRequestStore(scene.Database.Configuration);
        var secrets = new PostgresSecretRequestStore(scene.Database.Configuration);
        await decisions.InitializeAsync();
        await secrets.InitializeAsync();
        await decisions.CreateAsync(new DecisionRequest { Id = "d", SessionId = "sid", Owner = "owner", Question = "Go on?" });
        await secrets.CreateAsync(new SecretRequest { Id = "s", SessionId = "sid", Owner = "owner", Name = "TOKEN", Delivery = "env" });
        foreach (var table in new[] { "decision_requests", "secret_requests" })
            Assert.Equal("next", await scene.SqlAsync($"SELECT owner FROM {table}"));
    }

    // Storing a session with secrets takes the handover's gate first and the secrets after it.
    [PostgreSqlFact]
    public async Task ASessionWithSecrets_WaitingForAHandover_HoldsNoSecret()
    {
        await using var scene = await Scene.StartAsync();
        var secret = Guid.NewGuid().ToString("N");
        var requests = new PostgresSecretRequestStore(scene.Database.Configuration);
        await requests.InitializeAsync();
        Task? create = null;
        var handover = new OwnerHandoverStore(scene.Database.Configuration, async (step, _) =>
        {
            if (create is not null || step != "sessions") return;
            create = scene.Database.Sessions.UpsertSelectingAsync(New("owner"), [secret]);
            await Task.Delay(500);
            Assert.False(create.IsCompleted);
            // Somebody else's use of the same secret goes on during the switch.
            await requests.RemoveSecretAsync(secret, "none", () => Task.FromResult(false)).WaitAsync(TimeSpan.FromSeconds(3));
        });

        await handover.ApplyAsync("root", "owner", "next", false, (await handover.InventoryAsync("owner", "next")).Moves).WaitAsync(Soon);

        await create!.WaitAsync(Soon);
        Assert.Equal("new", Assert.Single(await scene.Database.Sessions.ListAsync("owner")).Id);
        Assert.Equal("sid", Assert.Single(await scene.Database.Sessions.ListAsync("next")).Id);
    }

    [PostgreSqlFact]
    public async Task AHandover_WaitsForASessionThatWaitsForItsSecret_AndBothEnd()
    {
        await using var scene = await Scene.StartAsync();
        var secret = Guid.NewGuid().ToString("N");
        var requests = new PostgresSecretRequestStore(scene.Database.Configuration);
        await requests.InitializeAsync();
        var moves = (await scene.Handover.InventoryAsync("owner", "next")).Moves;
        TaskCompletionSource holds = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var removal = requests.RemoveSecretAsync(secret, "none", async () => { holds.SetResult(); await release.Task; return false; });
        await holds.Task.WaitAsync(Soon);
        var create = scene.Database.Sessions.UpsertSelectingAsync(New("owner"), [secret]);
        await Task.Delay(300);
        var handover = scene.Handover.ApplyAsync("root", "owner", "next", false, moves);
        await Task.Delay(300);
        var waiting = (create.IsCompleted, handover.IsCompleted);
        release.SetResult();
        Assert.Equal((false, false), waiting);

        await Task.WhenAll(removal, create).WaitAsync(Soon);
        // The session it waited for is new since the count, so nothing moves.
        await Assert.ThrowsAsync<HandoverStaleException>(() => handover.WaitAsync(Soon));
        Assert.Equal(2, (await scene.Database.Sessions.ListAsync("owner")).Count);
    }

    private static SessionRecord New(string owner) => new() { Id = "new", Owner = owner, Title = "new", CallbackToken = "new", AgentSessionId = "new" };

    private static AgentHub.Api.Files.SessionFileRecord File(string owner) => new($"f-{owner}", "sid", owner, "a.txt", ".txt", "text/plain", null, 1,
        AgentHub.Api.Files.SessionFileStorageKind.S3, "sessions/x", AgentHub.Api.Files.SessionFileState.Reserved,
        AgentHub.Api.Files.SessionFilePreviewState.None, null, "user", "user", DateTime.UtcNow, null, null);

    private sealed class SwappingMarker : ISessionStartMarker
    {
        public ISessionStartMarker Inner = null!;
        public Func<Task>? Before, After;
        public bool FailClear;
        public async Task<SessionStart?> SetAsync(string owner, string sessionId, CancellationToken ct = default)
        {
            if (Before is not null) await Before();
            var start = await Inner.SetAsync(owner, sessionId, ct);
            if (After is not null) await After();
            return start;
        }
        public Task ClearAsync(string sessionId, SessionStart marker, CancellationToken ct = default) =>
            FailClear ? Task.FromException(new NpgsqlException("connection lost")) : Inner.ClearAsync(sessionId, marker, ct);
    }
}

public class AdvisoryLockReleaseTests
{
    [PostgreSqlTheory]
    [InlineData(false), InlineData(true)]
    public async Task ALockIsNotLeftBehind_WhenTheNextStatementFails(bool unlockFailsToo)
    {
        // A database of its own: rights on functions apply to the whole database.
        var admin = Environment.GetEnvironmentVariable(PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable)!;
        var name = $"locks_{Guid.NewGuid():N}";
        async Task RunAsync(string connectionString, string sql)
        {
            await using var connection = new NpgsqlConnection(new NpgsqlConnectionStringBuilder(connectionString) { Pooling = false }.ConnectionString);
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand(sql, connection);
            await command.ExecuteNonQueryAsync();
        }
        await RunAsync(admin, $"CREATE DATABASE {name}");
        await RunAsync(admin, $"CREATE ROLE {name} LOGIN PASSWORD '{name}'");
        try
        {
            var own = new NpgsqlConnectionStringBuilder(admin) { Database = name }.ConnectionString;
            await RunAsync(own, "REVOKE EXECUTE ON FUNCTION pg_try_advisory_xact_lock_shared(bigint) FROM PUBLIC");
            if (unlockFailsToo) await RunAsync(own, "REVOKE EXECUTE ON FUNCTION pg_advisory_unlock_all() FROM PUBLIC");
            var limited = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
                { ["ConnectionStrings:Postgres"] = new NpgsqlConnectionStringBuilder(own) { Username = name, Password = name }.ConnectionString }).Build();
            var free = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["ConnectionStrings:Postgres"] = own }).Build();

            var error = await Assert.ThrowsAsync<PostgresException>(() => new PostgresSessionExpiryLock(limited).TryAcquireAsync("s"));
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, error.SqlState);

            await using var next = await new PostgresSessionExpiryLock(free).TryAcquireAsync("s");
            Assert.NotNull(next);
        }
        finally
        {
            await TestDatabase.DropAsync(admin, name);
            await RunAsync(admin, $"DROP ROLE IF EXISTS {name}");
        }
    }
}
