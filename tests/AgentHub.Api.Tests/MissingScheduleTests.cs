using System.Text.Json;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using k8s.Models;
using k8s;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using Xunit;
using HeaderUser = AgentHub.Api.Tests.SessionFileDeleteHttpPostgresTests.HeaderUser;

namespace AgentHub.Api.Tests;

/// <summary>A routine whose schedule is not in the cluster is shown as one and can be given it again (docs/missing-schedules.md).</summary>
[Collection("ScheduleClusterRig on Postgres")]
public sealed class MissingScheduleTests
{
    private sealed record Scene(PostgresSharingDatabase Database, ScheduleClusterRig Rig, KubernetesSessionService Service) : IAsyncDisposable
    {
        public static async Task<Scene> StartAsync()
        {
            var database = await PostgresSharingDatabase.CreateAsync();
            await new PostgresSessionInterruptionStore(database.Configuration).InitializeAsync();
            var rig = await ScheduleClusterRig.Start();
            (rig.Record.Mode, rig.Record.ProjectId, rig.Record.Status) = (SessionMode.Interactive, null, "Paused");
            await database.Sessions.UpsertAsync(rig.Record);
            var scene = new Scene(database, rig, Hub(rig, database));
            await scene.Service.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
            return scene;
        }
        public static KubernetesSessionService Hub(ScheduleClusterRig rig, PostgresSharingDatabase database) => rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration),
            startMarker: new PostgresSessionStartMarker(database.Configuration), interruptions: new PostgresSessionInterruptionStore(database.Configuration), lifecycle: new PostgresSessionExpiryLock(database.Configuration));
        public async Task SqlAsync(string sql)
        {
            await using var connection = new NpgsqlConnection(Database.Configuration.GetConnectionString("Postgres"));
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand(sql, connection);
            await command.ExecuteNonQueryAsync();
        }
        public Task<SessionInfo> RoutineAsync(Func<CreateSessionRequest, CreateSessionRequest>? change = null)
        {
            var request = new CreateSessionRequest { Title = "daily", Prompt = "Go", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Scheduled, Schedule = "0 6 * * *" };
            return Service.CreateSessionOnceAsync("owner", change?.Invoke(request) ?? request, Guid.NewGuid());
        }
        public async Task<SessionInfo> ListedAsync(string id) => (await Service.ListSessionsAsync("owner")).Single(s => s.Id == id);
        public async ValueTask DisposeAsync() { await Rig.DisposeAsync(); await Database.DisposeAsync(); }
    }

    [PostgreSqlFact]
    public async Task ARemovedSchedule_IsShown_AndComesBackOnRequest()
    {
        await using var scene = await Scene.StartAsync();
        var routine = await scene.RoutineAsync();
        scene.Rig.ScheduleLists.Clear();
        var listed = await scene.ListedAsync(routine.Id);
        Assert.Equal((null, null), (listed.ScheduleState, listed.ScheduleSources));
        Assert.NotNull(listed.NextRunAt);
        Assert.Single(scene.Rig.ScheduleLists);

        scene.Rig.CreatedSchedules.Clear();
        foreach (var info in new[] { await scene.ListedAsync(routine.Id), (await scene.Service.GetSessionAsync("owner", routine.Id))! })
        {
            Assert.Equal(("missing", (string?)null), (info.ScheduleState, info.ScheduleSources));
            Assert.Null(info.NextRunAt);
        }
        // Looking changed nothing.
        Assert.Empty(scene.Rig.CreatedSchedules);
        Assert.Equal(["cronjob"], scene.Rig.Started);

        var again = await scene.Service.CreateScheduleAgainAsync("owner", routine.Id);
        Assert.Null(again.ScheduleState);
        Assert.NotNull(again.NextRunAt);
        Assert.Equal([$"session-{routine.Id}"], scene.Rig.CreatedSchedules.Keys);
        // There already: nothing more is created.
        await scene.Service.CreateScheduleAgainAsync("owner", routine.Id);
        Assert.Equal(["cronjob", "cronjob"], scene.Rig.Started);
        await Assert.ThrowsAsync<KeyNotFoundException>(() => scene.Service.CreateScheduleAgainAsync("stranger", routine.Id));
    }

    [PostgreSqlFact]
    public async Task AllRoutinesMissing_CostOneMoreRequest_ForFifty()
    {
        await using var scene = await Scene.StartAsync();
        for (var i = 0; i < 60; i++)
            await scene.Database.Sessions.UpsertAsync(new() { Id = $"r{i:00}", Owner = "owner", Title = "r", Mode = SessionMode.Scheduled, Status = "Scheduled", Schedule = "0 6 * * *", AgentSessionId = "a", CallbackToken = "t" });
        scene.Rig.ScheduleLists.Clear();
        var routines = (await scene.Service.ListSessionsAsync("owner")).Where(s => s.Id != "sid").ToList();
        Assert.Equal(60, routines.Count);
        // Stored without the note about API sources, so the hub cannot tell.
        Assert.All(routines, r => Assert.Equal(("missing", "unknown"), (r.ScheduleState, r.ScheduleSources)));
        Assert.Equal(3, scene.Rig.ScheduleLists.Count);
    }

    /// <summary>The cache knows nothing yet, as after a restart of the cluster's API. The direct answer counts, for each id by itself.</summary>
    [PostgreSqlFact]
    public async Task AnEmptyCache_MakesOnlyWhatIsReallyMissing_Missing()
    {
        await using var scene = await Scene.StartAsync();
        var (there, gone) = (await scene.RoutineAsync(), await scene.RoutineAsync(r => r with { Title = "gone" }));
        scene.Rig.CreatedSchedules.TryRemove($"session-{gone.Id}", out _);
        scene.Rig.StaleListIsEmpty = true;
        Assert.Null((await scene.ListedAsync(there.Id)).ScheduleState);
        Assert.Equal("missing", (await scene.ListedAsync(gone.Id)).ScheduleState);
    }

    [PostgreSqlFact]
    public async Task AScheduleWithAnotherOwnersLabel_IsNotMissing()
    {
        await using var scene = await Scene.StartAsync();
        var routine = await scene.RoutineAsync();
        var name = $"session-{routine.Id}";
        scene.Rig.CreatedSchedules[name] = scene.Rig.CreatedSchedules[name].Replace($"\"agenthub.dev/owner\":\"{KubernetesSessionService.OwnerKey("owner")}\"", "\"agenthub.dev/owner\":\"before\"");
        Assert.Contains("before", scene.Rig.CreatedSchedules[name]);
        Assert.Null((await scene.ListedAsync(routine.Id)).ScheduleState);
    }

    [PostgreSqlFact]
    public async Task WithoutASecondAnswer_NothingIsClaimed()
    {
        await using var scene = await Scene.StartAsync();
        var routine = await scene.RoutineAsync();
        scene.Rig.CreatedSchedules.Clear();
        scene.Rig.DirectListStatus = 503;
        var listed = await scene.ListedAsync(routine.Id);
        Assert.Equal("unknown", listed.ScheduleState);
        Assert.NotNull(listed.NextRunAt);
    }

    [PostgreSqlTheory]
    [InlineData("its lock is held")]
    [InlineData("its lock is taken while the cluster answers")]
    [InlineData("its request may be on its way")]
    [InlineData("it failed")]
    [InlineData("it is suspended")]
    public async Task NoAlarm_When(string state)
    {
        await using var scene = await Scene.StartAsync();
        var routine = await scene.RoutineAsync();
        var name = $"session-{routine.Id}";
        IAsyncDisposable? held = null;
        var locks = new PostgresSessionExpiryLock(scene.Database.Configuration);
        if (state == "it is suspended")
        {
            var cron = KubernetesJson.Deserialize<V1CronJob>(scene.Rig.CreatedSchedules[name]);
            cron.Spec.Suspend = true;
            scene.Rig.CreatedSchedules[name] = KubernetesJson.Serialize(cron);
        }
        else scene.Rig.CreatedSchedules.Clear();
        if (state == "its lock is held") held = await locks.TryAcquireAsync(routine.Id);
        if (state == "its lock is taken while the cluster answers")
            scene.Rig.BeforeScheduleList = cached => { if (!cached) held ??= locks.TryAcquireAsync(routine.Id).GetAwaiter().GetResult(); };
        if (state == "its request may be on its way") await scene.SqlAsync($"UPDATE sessions SET starting_since = now() - interval '4 minutes' WHERE id = '{routine.Id}'");
        if (state == "it failed") await scene.SqlAsync($"UPDATE sessions SET status = 'Failed' WHERE id = '{routine.Id}'");
        Assert.Null((await scene.ListedAsync(routine.Id)).ScheduleState);
        Assert.Null((await scene.Service.GetSessionAsync("owner", routine.Id))!.ScheduleState);
        if (held is not null)
        {
            Assert.Contains("already working", (await Assert.ThrowsAsync<InvalidOperationException>(() => scene.Service.CreateScheduleAgainAsync("owner", routine.Id))).Message);
            await held.DisposeAsync();
        }
        if (state == "it failed") await Assert.ThrowsAsync<InvalidOperationException>(() => scene.Service.CreateScheduleAgainAsync("owner", routine.Id));
    }

    [PostgreSqlFact]
    public async Task ManyPressesOnTwoHubs_GiveOneSchedule()
    {
        await using var scene = await Scene.StartAsync();
        var routine = await scene.RoutineAsync();
        scene.Rig.CreatedSchedules.Clear();
        scene.Rig.Started.Clear();
        var other = Scene.Hub(scene.Rig, scene.Database);
        var presses = await Task.WhenAll(Enumerable.Range(0, 8).Select(i => Record.ExceptionAsync(() => (i % 2 == 0 ? scene.Service : other).CreateScheduleAgainAsync("owner", routine.Id))));
        Assert.Contains(null, presses);
        Assert.All(presses.OfType<Exception>(), e => Assert.IsType<InvalidOperationException>(e));
        Assert.Equal(["cronjob"], scene.Rig.Started);
    }

    /// <summary>The first hub's request is carried out although it had no answer, just before ours.</summary>
    [PostgreSqlFact]
    public async Task ALateFirstRequest_AndAPress_GiveOneSchedule()
    {
        await using var scene = await Scene.StartAsync();
        var routine = await scene.RoutineAsync();
        var name = $"session-{routine.Id}";
        var late = scene.Rig.CreatedSchedules[name];
        scene.Rig.CreatedSchedules.Clear();
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        scene.Rig.HoldCreate = (arrived, release);
        var press = scene.Service.CreateScheduleAgainAsync("owner", routine.Id);
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));
        scene.Rig.CreatedSchedules[name] = late;
        release.SetResult();
        Assert.Null((await press).ScheduleState);
        Assert.Equal(late, scene.Rig.CreatedSchedules[name]);
    }

    [PostgreSqlTheory]
    [InlineData(403, 422, "schedule_refused"), InlineData(500, 503, "schedule_unsettled")]
    public async Task ARefusal_LeavesTheRoutineAsItIs(int cluster, int status, string code)
    {
        await using var scene = await Scene.StartAsync();
        var routine = await scene.RoutineAsync();
        scene.Rig.CreatedSchedules.Clear();
        scene.Rig.CreateStatus = cluster;
        var refused = await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateScheduleAgainAsync("owner", routine.Id));
        Assert.Equal((status, code), (refused.Status, refused.Code));
        var row = (await scene.Database.Sessions.GetByIdAsync(routine.Id))!;
        Assert.Equal(("Scheduled", null), (row.Status, row.FailureReason));
        scene.Rig.CreateStatus = null;
        Assert.Null((await scene.Service.CreateScheduleAgainAsync("owner", routine.Id)).ScheduleState);
    }

    /// <summary>A right that is gone since the routine was made: the person gets the reason, and nothing runs with the old plan.</summary>
    [PostgreSqlTheory]
    [InlineData("login"), InlineData("secret"), InlineData("project")]
    public async Task ALostRight_IsTheReason(string lost)
    {
        await using var scene = await Scene.StartAsync();
        var secret = await scene.Service.UpsertSessionSecretAsync("owner", new("SHOP_KEY", "env", "value", null));
        var routine = await scene.RoutineAsync(r => r with { SecretIds = [secret.Id] });
        scene.Rig.CreatedSchedules.Clear();
        if (lost == "login") scene.Rig.DropSecret($"creds-{KubernetesSessionService.OwnerKey("owner")}");
        if (lost == "secret") await scene.Service.DeleteSessionSecretAsync("owner", secret.Id);
        if (lost == "project") await scene.SqlAsync($"UPDATE sessions SET project_id = 'gone' WHERE id = '{routine.Id}'");
        var error = await Record.ExceptionAsync(() => scene.Service.CreateScheduleAgainAsync("owner", routine.Id));
        Assert.True(error is ArgumentException or InvalidOperationException, error?.ToString());
        Assert.NotEmpty(error.Message);
        Assert.Empty(scene.Rig.CreatedSchedules);
        Assert.Equal("Scheduled", (await scene.Database.Sessions.GetByIdAsync(routine.Id))!.Status);
    }

    /// <summary>A move that was interrupted is noted on the CronJob only. Without it the record decides, for everything.</summary>
    [PostgreSqlTheory]
    [InlineData("source", "OLD_NAME", "NEW_NAME"), InlineData("target", "NEW_NAME", "OLD_NAME")]
    public async Task AfterAnInterruptedMove_TheRecordsProjectApplies(string project, string with, string without)
    {
        await using var scene = await Scene.StartAsync();
        var routine = await scene.RoutineAsync();
        // The record already names the target, or still the source; the template was not replaced.
        await scene.SqlAsync($"UPDATE sessions SET project_id = '{project}' WHERE id = '{routine.Id}'");
        scene.Rig.CreatedSchedules.Clear();
        await scene.Service.CreateScheduleAgainAsync("owner", routine.Id);
        var cron = KubernetesJson.Deserialize<V1CronJob>(Assert.Single(scene.Rig.CreatedSchedules).Value);
        // A failed run must not start again by itself: it would repeat the whole task (#975).
        Assert.Equal((0, "Never"), (cron.Spec.JobTemplate.Spec.BackoffLimit, cron.Spec.JobTemplate.Spec.Template.Spec.RestartPolicy));
        var names = cron.Spec.JobTemplate.Spec.Template.Spec.Containers.Single(c => c.Name == "agent").Env.Select(e => e.Name).ToList();
        Assert.Contains(with, names);
        Assert.DoesNotContain(without, names);
        Assert.DoesNotContain(cron.Metadata.Annotations.Keys, key => key.StartsWith("agenthub.dev/project-move"));
        Assert.NotEqual(true, cron.Spec.Suspend);
        Assert.False((await scene.ListedAsync(routine.Id)).ScheduleMoveUnfinished);
    }

    [PostgreSqlFact]
    public async Task ApiSourcesThatWereNeverStored_AreNotLeftOutSilently()
    {
        await using var scene = await Scene.StartAsync();
        var routine = await scene.RoutineAsync(r => r with { EphemeralApiSources = [new EphemeralApiSource { Name = "prices", SpecUrl = "https://api.example.com/openapi.json" }] });
        scene.Rig.CreatedSchedules.Clear();
        Assert.Null((await scene.ListedAsync(routine.Id)).ScheduleSources);
        // As a hub leaves it that ended right after it stored the routine.
        await scene.Rig.EphemeralMcps.DeleteBySessionAsync(routine.Id);
        await scene.SqlAsync("UPDATE sessions SET api_sources_pending = true; UPDATE session_creations SET state = 'open'");
        Assert.Equal(("missing", "lost"), ((await scene.ListedAsync(routine.Id)).ScheduleState, (await scene.ListedAsync(routine.Id)).ScheduleSources));
        Assert.Contains("API sources", (await Assert.ThrowsAsync<InvalidOperationException>(() => scene.Service.CreateScheduleAgainAsync("owner", routine.Id))).Message);
        Assert.Empty(scene.Rig.CreatedSchedules);
    }

    /// <summary>The hub ended between the two steps; before, this routine could only be deleted.</summary>
    [PostgreSqlFact]
    public async Task AHubThatEndedBeforeItAsked_LeavesAVisibleRoutine()
    {
        await using var scene = await Scene.StartAsync();
        var request = new CreateSessionRequest { Title = "daily", Prompt = "Go", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Scheduled, Schedule = "0 6 * * *" };
        var key = Guid.NewGuid();
        await scene.Database.Sessions.AddCreatedAsync(new() { Id = "halfway", Owner = "owner", Title = "daily", Prompt = "Go", Mode = SessionMode.Scheduled, Status = "Scheduled", Schedule = "0 6 * * *",
            Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, AgentSessionId = "a", CallbackToken = "t" }, [], SessionCreation.For(key, request));
        Assert.Equal(("missing", (string?)null), ((await scene.ListedAsync("halfway")).ScheduleState, (await scene.ListedAsync("halfway")).ScheduleSources));
        Assert.Null((await scene.Service.CreateScheduleAgainAsync("owner", "halfway")).ScheduleState);
        Assert.Equal("confirmed", (await scene.Database.Sessions.FindCreationAsync("owner", key))!.State);
        Assert.Equal("halfway", (await scene.Service.FindCreatedAsync("owner", key))!.Id);
    }

    /// <summary>Two came with the routine, and the hub ended after the first.</summary>
    [PostgreSqlTheory]
    [InlineData(true), InlineData(false)]
    public async Task HalfStoredApiSources_AreNotEnough(bool withKey)
    {
        await using var scene = await Scene.StartAsync();
        var request = new CreateSessionRequest { Title = "daily", Prompt = "Go", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Scheduled, Schedule = "0 6 * * *", EphemeralApiSources = [
            new EphemeralApiSource { Name = "prices", SpecUrl = "https://api.example.com/a" }, new EphemeralApiSource { Name = "stock", SpecUrl = "https://api.example.com/b" }] };
        var routine = withKey ? await scene.Service.CreateSessionOnceAsync("owner", request, Guid.NewGuid()) : await scene.Service.CreateSessionAsync("owner", request);
        scene.Rig.CreatedSchedules.Clear();
        Assert.Null((await scene.ListedAsync(routine.Id)).ScheduleSources);
        var first = (await scene.Rig.EphemeralMcps.ListBySessionAsync(routine.Id))[0];
        await scene.Rig.EphemeralMcps.DeleteBySessionAsync(routine.Id);
        await scene.Rig.EphemeralMcps.RegisterAsync(first);
        await scene.SqlAsync("UPDATE sessions SET api_sources_pending = true");
        Assert.Equal("lost", (await scene.ListedAsync(routine.Id)).ScheduleSources);
        Assert.Contains("not all stored", (await Assert.ThrowsAsync<InvalidOperationException>(() => scene.Service.CreateScheduleAgainAsync("owner", routine.Id))).Message);
        Assert.Empty(scene.Rig.CreatedSchedules);
    }

    private static CreateSessionRequest WithTwoSources() => new() { Title = "daily", Prompt = "Go", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Scheduled, Schedule = "0 6 * * *", EphemeralApiSources = [
        new EphemeralApiSource { Name = "prices", SpecUrl = "https://api.example.com/a" }, new EphemeralApiSource { Name = "stock", SpecUrl = "https://api.example.com/b" }] };

    /// <summary>The first request stored all sources, and only the cluster failed. Written again, they could end up halfway.</summary>
    [PostgreSqlFact]
    public async Task ARepeatedStart_DoesNotTouchCompleteSources()
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        scene.Rig.CreateStatus = 500;
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", WithTwoSources(), key));
        Assert.Equal(["RegisterAsync", "RegisterAsync"], scene.Rig.SourceWrites);
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", WithTwoSources(), key));
        scene.Rig.CreateStatus = null;
        var routine = await scene.Service.CreateSessionOnceAsync("owner", WithTwoSources(), key);
        Assert.Equal(2, scene.Rig.SourceWrites.Count);
        Assert.Equal(2, (await scene.Rig.EphemeralMcps.ListBySessionAsync(routine.Id)).Count);
    }

    /// <summary>The hub ends while it writes the sources, in the first request or in a repeated one.</summary>
    [PostgreSqlTheory]
    [InlineData(0, 0, false), InlineData(1, 0, false), InlineData(1, 1, false), InlineData(1, 2, false), InlineData(1, 3, false), InlineData(1, 2, true)]
    public async Task SourcesThatEndHalfway_AreNeverTakenForComplete(int first, int repeated, bool beforeTheNote)
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        await scene.Database.Sessions.AddCreatedAsync(new() { Id = "halfway", Owner = "owner", Title = "daily", Prompt = "Go", Mode = SessionMode.Scheduled, Status = "Scheduled", Schedule = "0 6 * * *",
            Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, AgentSessionId = "a", CallbackToken = "t" }, [], SessionCreation.For(key, WithTwoSources()));
        if (first == 1) await scene.Rig.EphemeralMcps.RegisterAsync(new("halfway", "prices", "owner", """{"specUrl":"https://api.example.com/a"}""", null));
        if (beforeTheNote) await scene.SqlAsync("UPDATE sessions SET api_sources_pending = NULL");
        // Delete, first, second: each can be the last thing the hub did.
        scene.Rig.SourceWriteLimit = repeated;
        Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(async () =>
        {
            if (repeated == 3) scene.Rig.CreateStatus = 500;
            await scene.Service.CreateSessionOnceAsync("owner", WithTwoSources(), key);
        })).Status);
        scene.Rig.CreateStatus = null;
        var count = (await scene.Rig.EphemeralMcps.ListBySessionAsync("halfway")).Count;
        if (repeated == 3)
        {
            // All were written: the key alone is enough now.
            Assert.Equal(2, count);
            Assert.Equal("halfway", (await scene.Service.CompleteCreatedAsync("owner", key))!.Id);
            return;
        }
        Assert.True(count < 2);
        Assert.Equal(("missing", "lost"), ((await scene.ListedAsync("halfway")).ScheduleState, (await scene.ListedAsync("halfway")).ScheduleSources));
        Assert.Equal(503, (await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CompleteCreatedAsync("owner", key))).Status);
        await Assert.ThrowsAsync<InvalidOperationException>(() => scene.Service.CreateScheduleAgainAsync("owner", "halfway"));
        Assert.Empty(scene.Rig.CreatedSchedules);
        // The repeated request still has them.
        scene.Rig.SourceWriteLimit = int.MaxValue;
        Assert.Equal("halfway", (await scene.Service.CreateSessionOnceAsync("owner", WithTwoSources(), key)).Id);
        Assert.Equal(2, (await scene.Rig.EphemeralMcps.ListBySessionAsync("halfway")).Count);
    }

    /// <summary>Without a key the cluster's failure is answered as before, but the routine that stays keeps what it needs.</summary>
    [PostgreSqlFact]
    public async Task AFailedStartWithoutAKey_KeepsTheSourcesForTheRepair()
    {
        await using var scene = await Scene.StartAsync();
        scene.Rig.CreateStatus = 403;
        Assert.NotNull(await Record.ExceptionAsync(() => scene.Service.CreateSessionAsync("owner", WithTwoSources())));
        scene.Rig.CreateStatus = null;
        var routine = (await scene.Service.ListSessionsAsync("owner")).Single(s => s.Id != "sid");
        Assert.Equal(("missing", (string?)null), (routine.ScheduleState, routine.ScheduleSources));
        Assert.Null((await scene.Service.CreateScheduleAgainAsync("owner", routine.Id)).ScheduleState);
        Assert.Equal(2, (await scene.Rig.EphemeralMcps.ListBySessionAsync(routine.Id)).Count);
        await scene.Service.DeleteSessionAsync("owner", routine.Id);
        Assert.Empty(await scene.Rig.EphemeralMcps.ListBySessionAsync(routine.Id));
    }

    /// <summary>The note is written with the routine's row, with and without a key. Empty means only: older than the note.</summary>
    [PostgreSqlTheory]
    [InlineData(true, true), InlineData(true, false), InlineData(false, true), InlineData(false, false)]
    public async Task TheNoteAboutSources_ComesWithTheRow(bool withKey, bool sources)
    {
        await using var scene = await Scene.StartAsync();
        var row = new SessionRecord { Id = "r", Owner = "owner", Title = "r", Mode = SessionMode.Scheduled, Status = "Scheduled", AgentSessionId = "a", CallbackToken = "t" };
        if (withKey) await scene.Database.Sessions.AddCreatedAsync(row, [], new SessionCreation(Guid.NewGuid(), "a", sources));
        else await scene.Database.Sessions.AddRoutineAsync(row, [], sources);
        var marker = new PostgresSessionStartMarker(scene.Database.Configuration);
        Assert.Equal(sources, (await marker.RoutinesAsync(["r"]))["r"].SourcesPending);
        // An edit of the session leaves it alone.
        await scene.Database.Sessions.UpsertAsync(row);
        Assert.Equal(sources, (await marker.RoutinesAsync(["r"]))["r"].SourcesPending);
    }

    /// <summary>The first request ended before the cluster was asked, and the login is gone when it is repeated.</summary>
    [PostgreSqlTheory]
    [InlineData(true), InlineData(false)]
    public async Task ARepeatedStartWithoutItsLogin_KeepsTheRoutineAndSaysWhy(bool keyOnly)
    {
        await using var scene = await Scene.StartAsync();
        var key = Guid.NewGuid();
        var request = new CreateSessionRequest { Title = "daily", Prompt = "Go", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Scheduled, Schedule = "0 6 * * *" };
        scene.Rig.CreateStatus = 500;
        await Assert.ThrowsAsync<SessionCreationRefusedException>(() => scene.Service.CreateSessionOnceAsync("owner", request, key));
        scene.Rig.CreateStatus = null;
        await scene.SqlAsync("UPDATE sessions SET starting_since = NULL");
        scene.Rig.DropSecret($"creds-{KubernetesSessionService.OwnerKey("owner")}");
        Task<SessionInfo?> Again() => keyOnly ? scene.Service.CompleteCreatedAsync("owner", key) : scene.Service.CreateSessionOnceAsync("owner", request, key)!;
        var open = await Assert.ThrowsAsync<SessionCreationRefusedException>(Again);
        Assert.Equal((503, "creation_unsettled"), (open.Status, open.Code));
        Assert.Contains("ApiKey credential is not stored", open.Message);
        var stored = (await scene.Database.Sessions.FindCreationAsync("owner", key))!;
        Assert.Equal("open", stored.State);
        Assert.Equal("Scheduled", (await scene.Database.Sessions.GetByIdAsync(stored.SessionId))!.Status);
        Assert.Equal("missing", (await scene.ListedAsync(stored.SessionId)).ScheduleState);

        await scene.Service.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
        Assert.Equal(stored.SessionId, (await Again())!.Id);
        Assert.Null((await scene.ListedAsync(stored.SessionId)).ScheduleState);
    }

    private static async Task<(Microsoft.AspNetCore.Builder.WebApplication App, HttpClient Bob)> SharedListAsync(Scene scene)
    {
        var builder = Microsoft.AspNetCore.Builder.WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddAuthentication(HeaderUser.Scheme).AddScheme<AuthenticationSchemeOptions, HeaderUser>(HeaderUser.Scheme, null);
        builder.Services.AddControllers().AddApplicationPart(typeof(SharingController).Assembly);
        builder.Services.AddSingleton<ISessionSharingService>(new SessionSharingService(scene.Database.Shares, new FakeEnterpriseLicense(true), null));
        builder.Services.AddSingleton<ISessionService>(scene.Service);
        var app = builder.Build();
        app.UseAuthentication(); app.UseAuthorization(); app.MapControllers();
        await app.StartAsync();
        var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        client.DefaultRequestHeaders.Add(HeaderUser.Header, "bob");
        return (app, client);
    }

    [PostgreSqlFact]
    public async Task TheSharedList_ShowsIt_AndDoesNotWaitForASilentCluster()
    {
        await using var scene = await Scene.StartAsync();
        var (there, gone) = (await scene.RoutineAsync(), await scene.RoutineAsync(r => r with { Title = "gone" }));
        scene.Rig.CreatedSchedules.TryRemove($"session-{gone.Id}", out _);
        await scene.Database.AddUserAsync("bob");
        foreach (var id in new[] { there.Id, gone.Id }) await scene.Database.Shares.UpsertDirectAsync("owner", id, "bob", ShareRole.Viewer);
        var (app, bob) = await SharedListAsync(scene);
        await using var running = app;
        async Task<Dictionary<string, (string? State, bool Next)>> ListAsync()
        {
            using var answer = JsonDocument.Parse(await bob.GetStringAsync("/api/sessions/shared"));
            return answer.RootElement.EnumerateArray().ToDictionary(s => s.GetProperty("id").GetString()!,
                s => (s.TryGetProperty("scheduleState", out var state) ? state.GetString() : null, s.GetProperty("nextRunAt").ValueKind != JsonValueKind.Null));
        }
        scene.Rig.ScheduleLists.Clear();
        var list = await ListAsync();
        Assert.Equal(((string?)null, true), list[there.Id]);
        Assert.Equal(("missing", false), list[gone.Id]);
        Assert.Equal(2, scene.Rig.ScheduleLists.Count);

        scene.Rig.SilentLists = true;
        scene.Rig.ScheduleLists.Clear();
        var watch = System.Diagnostics.Stopwatch.StartNew();
        list = await ListAsync();
        Assert.InRange(watch.Elapsed.TotalSeconds, 4, 8);
        Assert.Equal(("unknown", true), list[there.Id]);
        Assert.Equal(("unknown", true), list[gone.Id]);
        Assert.Single(scene.Rig.ScheduleLists);
    }

    [PostgreSqlFact]
    public async Task AfterOneRequestWithoutAnAnswer_TheOthersAreNotSent()
    {
        await using var scene = await Scene.StartAsync();
        for (var i = 0; i < 120; i++)
            await scene.Database.Sessions.UpsertAsync(new() { Id = $"r{i:000}", Owner = "owner", Title = "r", Mode = SessionMode.Scheduled, Status = "Scheduled", Schedule = "0 6 * * *", AgentSessionId = "a", CallbackToken = "t" });
        scene.Rig.DirectListStatus = 503;
        scene.Rig.ScheduleLists.Clear();
        Assert.All((await scene.Service.ListSessionsAsync("owner")).Where(s => s.Id != "sid"), r => Assert.Equal(("unknown", (string?)null), (r.ScheduleState, r.ScheduleSources)));
        Assert.Equal(2, scene.Rig.ScheduleLists.Count);
    }

    [PostgreSqlFact]
    public async Task PeopleItIsSharedWith_SeeIt()
    {
        await using var scene = await Scene.StartAsync();
        var (there, gone) = (await scene.RoutineAsync(), await scene.RoutineAsync(r => r with { Title = "gone" }));
        scene.Rig.CreatedSchedules.TryRemove($"session-{gone.Id}", out _);
        scene.Rig.ScheduleLists.Clear();
        var checks = await scene.Service.CheckSchedulesAsync([there.Id, gone.Id, "sid", "none"]);
        Assert.Equal([gone.Id], checks.Keys);
        Assert.Equal(2, scene.Rig.ScheduleLists.Count);
        Assert.Empty(await scene.Service.CheckSchedulesAsync([]));
    }
}
