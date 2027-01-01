using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using AgentHub.Api.Agents;
using AgentHub.Api.Browser;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Library;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Storage;
using AgentHub.Api.Usage;
using k8s;
using k8s.Models;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public class ManualRuntimeUpdateTests
{
    [PostgreSqlTheory]
    [InlineData("idle")]
    [InlineData("autonomous")]
    [InlineData("interrupt")]
    [InlineData("stale")]
    [InlineData("changed")]
    [InlineData("disabled")]
    public async Task AgentControlsPauseOnlyAfterThisPodsSaveAndCurrentProjectCheck(string scenario)
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await Rig.Start(AgentKind.Claude, "terminal", false, 200);
        var projects = new PostgresProjectStore(db.Configuration);
        await projects.InitializeAsync();
        var project = await projects.CreateAsync("owner", new("Reports", null));
        rig.Record.ProjectId = project.Id;
        if (scenario == "autonomous") rig.Record.Mode = SessionMode.Autonomous;
        await db.Sessions.UpsertAsync(rig.Record);
        var store = new AgentControlStore(db.Configuration);
        var controls = new AgentControls(new AgentControlPolicy(db.Sessions, projects), store, rig.Lock, rig.Service(db.Sessions), null!);
        rig.HoldSave = true;
        rig.Stale = scenario == "stale";
        rig.ReplacedOnceSaved = scenario == "changed";
        var request = new ControlRequest("Save the report", Guid.NewGuid(), scenario == "interrupt");
        Task<ControlReply> Pause(ControlRequest attempt) =>
            controls.ActAsync(new("owner", "via API token desk"), "session", false, attempt, default);
        if (scenario == "autonomous")
        {
            var refusal = await Pause(request);
            Assert.Contains("interrupt=true", refusal.Message);
            Assert.False(rig.Saving.Task.IsCompleted);
            request = request with { Interrupt = true, RequestId = Guid.NewGuid() };
        }
        var task = Pause(request);
        await Task.WhenAny(task, rig.Saving.Task).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.True(rig.Saving.Task.IsCompleted);
        Assert.Equal("pending", (await Pause(request)).Status);
        Assert.Equal(!request.Interrupt, rig.IdleRequested);
        Assert.False(rig.Deleting);
        if (scenario == "disabled")
            await projects.UpdateAsync("owner", project.Id, new(null, null, null, AgentControls: false));
        rig.FinishSave.TrySetResult();
        var result = await task;
        var paused = scenario is "idle" or "interrupt" or "autonomous";
        if (scenario == "autonomous") Assert.Contains("Only the owner", result.Message);
        Assert.Equal(paused ? "paused" : "refused", result.Status);
        if (scenario == "idle") Assert.Equal(result, await Pause(request));
        if (scenario == "stale")
        {
            var again = await Pause(request with { Interrupt = true });
            Assert.Equal("failed", again.Status);
            Assert.Contains("new request ID", again.Message);
            rig.Stale = false;
            var retry = await Pause(request with { Interrupt = true, RequestId = Guid.NewGuid() });
            Assert.Equal("paused", retry.Status);
            paused = true;
        }
        Assert.Equal(paused, rig.Deleting);
        Assert.Equal(paused, (await store.ReadAsync("owner", "session", default)).AgentPaused);
        Assert.Equal(paused ? "Paused" : "Running", (await db.Sessions.GetByIdAsync("session"))!.Status);
    }

    [Fact]
    public async Task TerminalApprovalStopsAutomaticUpdateBeforeSaving()
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, 200);
        rig.Record.TerminalApprovalPending = true;
        var response = await rig.Http.PostAsync("/api/sessions/session/update-runtime", null);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Contains("approval", await response.Content.ReadAsStringAsync());
        Assert.False(rig.Saving.Task.IsCompleted);
    }

    [Theory]
    [InlineData(AgentKind.Claude)]
    [InlineData(AgentKind.Codex)]
    public async Task CompletedGenerationUpdateUsesItsArchiveAndSuppressesOriginalSourcePrompt(AgentKind agent)
    {
        await using var rig = await Rig.Start(agent, "terminal", false, 200);
        rig.Record.ExecutionGeneration = 2;
        rig.Record.ReposJson = "[{\"Url\":\"https://example.com/repo.git\",\"Branch\":\"work/proof\"}]";
        rig.Checkpoint = new(1, "repository", [new(0, "repo", "work/proof", new string('a', 40),
            "refs/heads/work/proof", new string('a', 40), 0, 0, new(0, [], 0), 0, null)], new(0, [], 0));
        rig.Record.Prompt = "Original source task must not run again.";
        var update = rig.Http.PostAsync("/api/sessions/session/pause-and-resume-runtime", null);
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        rig.OldPodGone = true;
        using var response = await update;
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var env = Assert.Single(rig.CreatedPod!.Spec.Containers, item => item.Name == "agent").Env;
        Assert.Contains(env, item => item.Name == "AGENTHUB_REQUIRE_NATIVE_RESUME" && item.Value == "1");
        Assert.Contains(env, item => item.Name == "AGENTHUB_NATIVE_SESSION_ID" && item.Value == rig.Record.AgentSessionId);
        Assert.Contains(env, item => item.Name == "AGENTHUB_PROMPT" && item.Value == "");
        Assert.Equal("conversation", rig.Record.AgentSessionId);
    }

    [Fact]
    public async Task MissingRepositoryCheckpointRefusesBeforeDeletingTheSurvivingPod()
    {
        await using var rig = await Rig.Start(AgentKind.Codex, "terminal", false, 200);
        rig.Record.ExecutionGeneration = 2;
        using var response = await rig.Http.PostAsync("/api/sessions/session/resume", null);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.False(rig.Deleting);
        Assert.Null(rig.CreatedPod);
        Assert.Equal("Running", rig.Record.Status);
    }

    [Fact]
    public async Task MissingCompletedGenerationArchiveRefusesResumeBeforeDeletingOrChangingStatus()
    {
        await using var rig = await Rig.Start(AgentKind.Codex, "terminal", false, 200);
        rig.Record.ExecutionGeneration = 2;
        rig.ArchiveAvailable = false;
        using var response = await rig.Http.PostAsync("/api/sessions/session/resume", null);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.False(rig.Deleting);
        Assert.Null(rig.CreatedPod);
        Assert.Equal("Running", rig.Record.Status);
    }
    [Theory]
    [InlineData(AgentKind.Codex, "terminal", false, 404)]
    [InlineData(AgentKind.Claude, "chat", false, 404)]
    [InlineData(AgentKind.Claude, "chat", true, 200)]
    [InlineData(AgentKind.Claude, "chat", false, 409)]
    public async Task ConfirmationPausesThenResumesCurrentImageUnderOneLock(
        AgentKind agent, string ui, bool question, int drainStatus)
    {
        await using var rig = await Rig.Start(agent, ui, question, drainStatus);
        var refusal = await rig.Http.PostAsync("/api/sessions/session/update-runtime", null);
        Assert.Equal(HttpStatusCode.Conflict, refusal.StatusCode);
        Assert.Equal("runtime_update_confirmation_required", (await refusal.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
        Assert.False(rig.Deleting);
        rig.Http.DefaultRequestHeaders.Add("X-Owner", "viewer");
        Assert.Equal(HttpStatusCode.NotFound, (await rig.Http.PostAsync("/api/sessions/session/pause-and-resume-runtime", null)).StatusCode);
        rig.Http.DefaultRequestHeaders.Remove("X-Owner");
        var update = rig.Http.PostAsync("/api/sessions/session/pause-and-resume-runtime", null);
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Null(rig.CreatedPod);
        Assert.Equal(HttpStatusCode.Conflict, (await rig.Http.PostAsync("/api/sessions/session/pause-and-resume-runtime", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await rig.Http.PostAsync("/api/sessions/session/pause", null)).StatusCode);
        rig.OldPodGone = true;
        var response = await update;
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("current", Assert.Single(rig.CreatedPod!.Spec.Containers, c => c.Name == "agent").Image);
        var env = rig.CreatedPod.Spec.Containers.First(c => c.Name == "agent").Env;
        Assert.Contains(env, e => e.Name == "AGENTHUB_RESUME" && e.Value == "1");
        Assert.Contains(env, e => e.Name == "AGENTHUB_STATE_GET_URL" && e.Value!.Contains("state.tgz"));
        Assert.Equal("conversation", rig.Record.AgentSessionId);
        Assert.False(rig.Record.QuestionPending);
        Assert.True(rig.ArchiveCheckedAfterDeletion);
        Assert.Equal(37, rig.DeleteGrace);
    }

    /// <summary>Another replica paused and started the session again while this one lost sight of its lock.</summary>
    [Theory]
    [InlineData("pause", true), InlineData("pause", false)]
    [InlineData("pause-and-resume-runtime", true), InlineData("pause-and-resume-runtime", false)]
    public async Task ANewerPodThanTheSavedOneIsNotDeleted(string action, bool rightBeforeTheDelete)
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, 200);
        if (rightBeforeTheDelete) rig.ReplacedAtDelete = true;
        else rig.ReplacedOnceSaved = true;
        using var response = await rig.Http.PostAsync($"/api/sessions/session/{action}", null);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Contains("changed during the save", await response.Content.ReadAsStringAsync());
        Assert.Equal("new", rig.PodUid);
        Assert.False(rig.Deleting);
        Assert.Null(rig.CreatedPod);
        Assert.Equal("Running", rig.Record.Status);
    }

    /// <summary>The database went away during the save: the session keeps running, takes input again, and the next try works.</summary>
    [Theory]
    [InlineData("pause", 0), InlineData("pause", 1)]
    [InlineData("pause-and-resume-runtime", 0), InlineData("pause-and-resume-runtime", 1)]
    public async Task WithoutAConfirmedLockTheSavedPodStays(string action, int kept)
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, 200);
        rig.Lock.Refusals = 1;
        rig.Lock.Kept = kept;
        using (var refused = await rig.Http.PostAsync($"/api/sessions/session/{action}", null)) Assert.False(refused.IsSuccessStatusCode);
        Assert.False(rig.Deleting);
        Assert.True(rig.Released);
        Assert.Equal("Running", rig.Record.Status);
        rig.Saved = false;
        var again = rig.Http.PostAsync($"/api/sessions/session/{action}", null);
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        rig.OldPodGone = true;
        Assert.Equal(HttpStatusCode.OK, (await again).StatusCode);
        Assert.Equal(action != "pause", rig.CreatedPod is not null);
    }

    [Fact]
    public async Task MissingArchiveLeavesRunningAndDoesNotSpawn()
    {
        await using var rig = await Rig.Start(AgentKind.Codex, "terminal", false, 404);
        rig.ArchiveAvailable = false;
        using var response = await rig.Http.PostAsync("/api/sessions/session/pause-and-resume-runtime", null);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.False(rig.Deleting);
        Assert.True(rig.Released);
        Assert.Null(rig.CreatedPod);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OrdinaryResumeChecksAgentActivityEvenWithoutViewers(bool active)
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "terminal", false, 200);
        rig.OldPodGone = true;
        rig.Record.Status = "Paused";
        rig.Record.LastActivityAt = rig.SaveTime.AddDays(-1);
        rig.Record.LastAgentActivityAt = active ? rig.SaveTime.AddDays(12) : rig.SaveTime;
        using var response = await rig.Http.PostAsync("/api/sessions/session/resume", null);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(active, rig.Record.SaveWarning != null);
        Assert.Equal(active ? rig.SaveTime : (DateTime?)null, rig.Record.WarningSaveTime);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task LegacyShutdownChecksForFinalSaveAfterPeriodicUpload(bool uploaded)
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "terminal", false, 409);
        rig.Legacy = true;
        const string path = "/api/sessions/session/pause";
        using var refusal = await rig.Http.PostAsync(path, null);
        var warning = await refusal.Content.ReadFromJsonAsync<JsonElement>();
        Assert.True(warning.GetProperty("legacy").GetBoolean());
        var url = path + "?acceptSave=" + warning.GetProperty("version").GetString();
        rig.SaveTime = rig.SaveTime.AddMinutes(-2);
        Assert.Equal(HttpStatusCode.Conflict, (await rig.Http.PostAsync(url, null)).StatusCode);
        rig.ArchiveAvailable = false;
        Assert.Equal(HttpStatusCode.Conflict, (await rig.Http.PostAsync(url, null)).StatusCode);
        rig.ArchiveAvailable = true;
        rig.SaveTime = rig.SaveTime.AddMinutes(4);
        var result = rig.Http.PostAsync(url, null);
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        rig.Saved = uploaded;
        rig.OldPodGone = true;
        using var response = await result;
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var session = await response.Content.ReadFromJsonAsync<SessionInfo>();
        Assert.Equal(uploaded, session!.SaveWarning is null);
    }

    [Theory]
    [InlineData("apply-resources", 200)]
    [InlineData("pause", 200)]
    [InlineData("pause-and-resume-runtime", 503)]
    [InlineData("pause-and-resume-runtime", 200)]
    public async Task OldArchiveNeedsExplicitOwnerChoice(string action, int status)
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, status);
        rig.Stale = true;
        rig.ResourceChange = action == "apply-resources";
        var path = "/api/sessions/session/" + action;
        using var refusal = await rig.Http.PostAsync(path, null);
        Assert.Equal(HttpStatusCode.Conflict, refusal.StatusCode);
        Assert.False(rig.Deleting);
        Assert.True(rig.Released);
        var warning = await refusal.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Contains("2026-12-16", warning.GetProperty("error").GetString());
        var version = warning.GetProperty("version").GetString();
        Assert.Equal(HttpStatusCode.Conflict, (await rig.Http.PostAsync(path + "?acceptSave=wrong", null)).StatusCode);
        Assert.False(rig.Deleting);
        var result = rig.Http.PostAsync(path + "?acceptSave=" + version, null);
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        rig.OldPodGone = true;
        Assert.Equal(HttpStatusCode.OK, (await result).StatusCode);
    }

    [Fact]
    public async Task AutomaticUpdateReleasesAnUnchangedArchiveWithoutPausing()
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, 200);
        rig.Stale = true;
        var result = await rig.Http.PostAsync("/api/sessions/session/update-runtime", null);
        Assert.Equal(HttpStatusCode.Conflict, result.StatusCode);
        Assert.False(rig.Deleting);
        Assert.True(rig.Released);
    }

    [Theory]
    [InlineData(SessionMode.Autonomous, null, true)]
    [InlineData(SessionMode.Scheduled, null, true)]
    [InlineData(SessionMode.Interactive, "custom", true)]
    [InlineData(SessionMode.Interactive, null, false)]
    public async Task ConfirmationDoesNotOverrideRestartRestrictions(SessionMode mode, string? image, bool storage)
    {
        await using var rig = await Rig.Start(AgentKind.Codex, "terminal", false, 404);
        rig.Record.Mode = mode; rig.Record.Image = image; rig.StorageConfigured = storage;
        Assert.Equal(HttpStatusCode.Conflict, (await rig.Http.PostAsync("/api/sessions/session/pause-and-resume-runtime", null)).StatusCode);
        Assert.False(rig.Deleting);
    }

    [Fact]
    public async Task BrowserDisconnectDuringCheckpointStillFinishesResume()
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, 200);
        rig.HoldSave = true;
        using var cancel = new CancellationTokenSource();
        var update = rig.Http.PostAsync("/api/sessions/session/pause-and-resume-runtime", null, cancel.Token);
        await rig.Saving.Task.WaitAsync(TimeSpan.FromSeconds(10));
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => update);
        Assert.False(rig.Deleting);
        rig.FinishSave.TrySetResult();
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        rig.OldPodGone = true;
        await rig.Spawned.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("current", rig.CreatedPod!.Spec.Containers.Single(c => c.Name == "agent").Image);
    }

    [Fact]
    public async Task QuotaRefusalReturnsTheStartupReasonForManualRetry()
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, 200);
        rig.Quota = true;
        var update = rig.Http.PostAsync("/api/sessions/session/pause-and-resume-runtime", null);
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        rig.OldPodGone = true;
        var result = await (await update).Content.ReadFromJsonAsync<SessionInfo>();
        Assert.Equal("Failed", result!.Phase);
        Assert.False(string.IsNullOrEmpty(result.FailureReason));
        rig.Quota = false;
        Assert.Equal(HttpStatusCode.OK, (await rig.Http.PostAsync("/api/sessions/session/resume", null)).StatusCode);
    }

    [Fact]
    public async Task NoStoragePauseNamesTheReasonAndKeepsRunning()
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "terminal", false, 404);
        rig.StorageConfigured = false;
        using var refusal = await rig.Http.PostAsync("/api/sessions/session/pause", null);
        Assert.Equal(HttpStatusCode.Conflict, refusal.StatusCode);
        Assert.Contains("no storage for conversations", await refusal.Content.ReadAsStringAsync());
        Assert.False(rig.Deleting);
    }

    /// <summary>Nobody asked for this restart, so the recovery finishes it (docs/session-startup-failures.md).</summary>
    [Theory]
    [InlineData(503), InlineData(429), InlineData(400), InlineData(403), InlineData(422), InlineData(null)]
    public async Task AnAutomaticUpdateWhosePodIsNotStarted_IsHandedToTheRecovery(int? status)
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, 200);
        var rows = new MemoryInterruptions();
        rig.Interruptions = rows;
        rig.CreateStatus = status;
        var update = rig.Http.PostAsync("/api/sessions/session/update-runtime", null);
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        // A process that ends here leaves a session the recovery knows about, and not one its owner seems to have paused.
        for (var i = 0; i < 100 && rig.Record.Status == "Running"; i++) await Task.Delay(50);
        Assert.Equal("Pending", rig.Record.Status);
        Assert.Equal(SessionInterruption.Restarting, rows.Row!.State);
        rig.OldPodGone = true;
        using var response = await update;

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.DoesNotContain("could not be", rig.Record.SaveWarning ?? "");
        if (status is null) { Assert.Null(rows.Row); return; }
        Assert.Equal("Pending", rig.Record.Status);
        Assert.Equal((SessionInterruption.Restarting, 1), (rows.Row!.State, rows.Row.Attempts));
        Assert.Contains($"HTTP {status}", rows.Row.Reason);
        Assert.InRange(rows.Row.NextAttemptAt!.Value, DateTime.UtcNow.AddSeconds(15), DateTime.UtcNow.AddSeconds(31));

        // Its turn has come, and the cluster works again.
        rows.Row = rows.Row with { NextAttemptAt = DateTime.UtcNow.AddSeconds(-1) };
        rig.CreateStatus = null;
        rig.CreatedPod = null;
        var decision = SessionInterruptionPolicy.Decide(rig.Record, rows.Row, SessionInterruptionPolicy.Classify(null, DateTime.UtcNow, TimeSpan.FromMinutes(3)), DateTime.UtcNow, new());
        Assert.Equal(RecoveryAction.Restart, decision.Action);
        await rig.Service().RestartInterruptedAsync(rig.Record);
        Assert.Equal("current", Assert.Single(rig.CreatedPod!.Spec.Containers, c => c.Name == "agent").Image);
    }

    [Fact]
    public async Task WithAutomaticRestartsSwitchedOff_AnAutomaticUpdateEndsPausedAtOnce()
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, 200);
        var rows = new MemoryInterruptions();
        (rig.Interruptions, rig.InterruptionOptions, rig.CreateStatus) = (rows, new() { MaxAttempts = 0 }, 403);
        var update = rig.Http.PostAsync("/api/sessions/session/update-runtime", null);
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        rig.OldPodGone = true;
        using var response = await update;

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("Paused", rig.Record.Status);
        Assert.Equal(SessionInterruption.GaveUp, rows.Row!.State);
        Assert.Contains("HTTP 403", rows.Row.Reason);
        Assert.Contains("switched off", rows.Row.Reason);
    }

    [Fact]
    public async Task AConfirmedUpdateWhosePodIsNotStarted_FailsWithTheReason()
    {
        await using var rig = await Rig.Start(AgentKind.Claude, "chat", false, 200);
        rig.CreateStatus = 503;
        var update = rig.Http.PostAsync("/api/sessions/session/pause-and-resume-runtime", null);
        await rig.DeleteStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        rig.OldPodGone = true;
        using var response = await update;
        var info = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("Failed", info.GetProperty("phase").GetString());
        Assert.True(info.GetProperty("canResume").GetBoolean());
        Assert.Contains("HTTP 503", info.GetProperty("failureReason").GetString());
    }

    private sealed class MemoryInterruptions : ISessionInterruptionStore
    {
        public SessionInterruption? Row;
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task<SessionInterruption?> GetAsync(string sessionId, CancellationToken ct = default) => Task.FromResult(Row);
        public Task<IReadOnlyDictionary<string, SessionInterruption>> GetManyAsync(IReadOnlyCollection<string> sessionIds, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyDictionary<string, SessionInterruption>>(new Dictionary<string, SessionInterruption>());
        public Task UpsertAsync(SessionInterruption interruption, CancellationToken ct = default) { Row = interruption; return Task.CompletedTask; }
        public Task DeleteAsync(string sessionId, CancellationToken ct = default) { Row = null; return Task.CompletedTask; }
        public Task<IReadOnlyList<string>> ListCandidateIdsAsync(CancellationToken ct = default) => Task.FromResult<IReadOnlyList<string>>([]);
    }

    private sealed class Rig : IAsyncDisposable
    {
        private WebApplication _app = null!;
        private Kubernetes _cluster = null!;
        public HttpClient Http = null!;
        public SessionRecord Record = null!;
        public RepositoryCheckpoint? Checkpoint;
        public DateTime SaveTime = new(2026, 12, 16, 0, 0, 0, DateTimeKind.Utc);
        public volatile bool Deleting, OldPodGone, Saved, Released;
        public bool IdleRequested, Legacy, Stale, HoldSave, Quota, ResourceChange, ReplacedOnceSaved, ReplacedAtDelete;
        public volatile string PodUid = "old";
        public readonly MemoryLock Lock = new();
        public readonly TaskCompletionSource Saving = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource FinishSave = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource Spawned = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool ArchiveAvailable = true, StorageConfigured = true, ArchiveCheckedAfterDeletion;
        public int DeleteGrace;
        public V1Pod? CreatedPod;
        public int? CreateStatus;
        public ISessionInterruptionStore? Interruptions;
        public SessionInterruptionOptions? InterruptionOptions;
        private Task<bool> Paused()
        {
            if (Record.Status != "Pending") return Task.FromResult(false);
            Record.Status = "Paused";
            return Task.FromResult(true);
        }
        public readonly TaskCompletionSource DeleteStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public static async Task<Rig> Start(AgentKind agent, string ui, bool question, int drainStatus)
        {
            var rig = new Rig { Record = new() { Id = "session", Owner = "owner", CallbackToken = "callback",
                AgentSessionId = "conversation", Agent = agent, AuthMode = AgentAuthMode.ApiKey,
                Mode = SessionMode.Interactive, UiMode = ui, QuestionPending = question, Status = "Running" } };
            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseUrls("http://127.0.0.1:0"); builder.Logging.ClearProviders();
            builder.Services.AddControllers().AddApplicationPart(typeof(SessionsController).Assembly).AddControllersAsServices();
            builder.Services.AddAuthorization();
            builder.Services.AddSingleton<ISessionService>(_ => rig.Service());
            builder.Services.AddTransient(services => new SessionsController(services.GetRequiredService<ISessionService>(), null!, []));
            rig._app = builder.Build();
            rig._app.Use(async (context, next) => {
                context.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", context.Request.Headers["X-Owner"].FirstOrDefault() ?? "owner")], "proof"));
                await next();
            });
            rig._app.UseAuthorization();
            rig._app.MapControllers();
            rig._app.MapPost("/agenthub/runtime-drain", async (HttpRequest request) => {
                rig.IdleRequested = request.Headers.ContainsKey("X-Agent-Idle-Pause");
                rig.Saving.TrySetResult();
                if (rig.HoldSave) await rig.FinishSave.Task.WaitAsync(TimeSpan.FromSeconds(15));
                var status = !rig.Legacy && request.Headers.ContainsKey("X-Agent-Confirmed-Pause") && drainStatus != 503 ? 200 : drainStatus;
                if (status == 200 && !rig.Stale) rig.Saved = true;
                return Results.StatusCode(status);
            });
            rig._app.MapDelete("/agenthub/runtime-drain", () => { rig.Released = true; return Results.Ok(); });
            rig._app.MapGet("/api/v1/namespaces/{ns}/pods/{name}", () => rig.OldPodGone
                ? Results.NotFound() : Results.Json(new V1Pod { ApiVersion = "v1", Kind = "Pod", Metadata = new() { Name = "session-session", Uid = rig.PodUid },
                    Spec = new() { Containers = [new() { Name = "agent", Image = "old", Resources = rig.ResourceChange ? new V1ResourceRequirements() : null }] }, Status = new() { Phase = "Running", PodIP = "127.0.0.1" } }));
            rig._app.MapDelete("/api/v1/namespaces/{ns}/pods/{name}", async (HttpRequest request) => {
                if (rig.ReplacedAtDelete) rig.PodUid = "new";
                using var reader = new StreamReader(request.Body);
                var body = await reader.ReadToEndAsync();
                // As the API server does with a precondition that does not hold.
                if (body.Length > 0 && KubernetesJson.Deserialize<V1DeleteOptions>(body).Preconditions?.Uid is { } uid && uid != rig.PodUid)
                    return Results.Json(new { kind = "Status", apiVersion = "v1", reason = "Conflict", code = 409 }, statusCode: 409);
                if (!rig.OldPodGone) { rig.Deleting = true; rig.DeleteGrace = int.Parse(request.Query["gracePeriodSeconds"]!); rig.DeleteStarted.TrySetResult(); }
                return Results.Json(new V1Pod { ApiVersion = "v1", Kind = "Pod" });
            });
            rig._app.MapPost("/api/v1/namespaces/{ns}/pods", async (HttpRequest request) => {
                using var reader = new StreamReader(request.Body);
                if (request.Query.ContainsKey("dryRun")) return Results.Json(new V1Pod { ApiVersion = "v1", Kind = "Pod" });
                rig.CreatedPod = KubernetesJson.Deserialize<V1Pod>(await reader.ReadToEndAsync());
                rig.Spawned.TrySetResult();
                if (rig.CreateStatus is { } status) return Results.Json(new V1Status { Code = status }, statusCode: status);
                if (rig.Quota) return Results.Json(new { kind = "Status", apiVersion = "v1", message = "exceeded quota: cpu", code = 403 }, statusCode: 403);
                return Results.Json(rig.CreatedPod);
            });
            rig._app.MapGet("/api/v1/namespaces/{ns}/secrets/{name}", (string name) => Results.Json(new V1Secret { ApiVersion = "v1", Kind = "Secret", Metadata = new() { Name = name, ResourceVersion = "1" },
                Data = new Dictionary<string, byte[]> { [agent == AgentKind.Claude ? "anthropic_api_key" : "openai_api_key"] = Encoding.UTF8.GetBytes("proof-key") } }));
            rig._app.MapPost("/api/v1/namespaces/{ns}/secrets", () => Results.Json(new V1Secret { ApiVersion = "v1", Kind = "Secret" }));
            rig._app.MapPut("/api/v1/namespaces/{ns}/secrets/{name}", () => Results.Json(new V1Secret { ApiVersion = "v1", Kind = "Secret" }));
            rig._app.MapDelete("/api/v1/namespaces/{ns}/secrets/{name}", () => Results.Json(new V1Secret { ApiVersion = "v1", Kind = "Secret" }));
            await rig._app.StartAsync();
            rig.Http = new HttpClient { BaseAddress = new Uri(rig._app.Urls.Single()) };
            rig._cluster = new Kubernetes(new KubernetesClientConfiguration { Host = rig.Http.BaseAddress.ToString() });
            return rig;
        }

        public KubernetesSessionService Service(ISessionStore? database = null)
        {
            var store = RuntimeProofProxy.Make<ISessionStore>((method, args) => method.Name switch {
                "GetAsync" => Task.FromResult(args![0] as string == Record.Owner ? Record : null),
                "GetByIdAsync" => Task.FromResult(args![0] as string == Record.Id ? Record : null),
                "UpsertAsync" => Task.CompletedTask,
                "PauseStartAsync" => Paused(),
                "ListAsync" => Task.FromResult<IReadOnlyList<SessionRecord>>([Record]),
                _ => null
            });
            var artifacts = RuntimeProofProxy.Make<IArtifactStore>((method, args) => method.Name switch {
                "get_IsConfigured" => StorageConfigured,
                "HeadAsync" => Head((string)args![0]!),
                "PresignGet" or "PresignPut" => "http://example.com/state.tgz",
                _ => null
            });
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> {
                ["AgentHub:Namespace"] = "proof", ["AgentHub:AgentImage"] = "current", ["AgentHub:CodexAgentImage"] = "current",
                ["AgentHub:AgentPort"] = Http.BaseAddress!.Port.ToString(), ["AgentHub:PauseGracePeriodSeconds"] = "37",
                ["AgentHub:SkillLibraryMcp"] = "false"
            }).Build();
            return new(config, database ?? store, RuntimeProofProxy.Make<IProjectStore>((method, _) => method.Name == "ListAsync"
                    ? Task.FromResult<IReadOnlyList<ProjectInfo>>([]) : null), artifacts, RuntimeProofProxy.Make<IBrowserService>(), RuntimeProofProxy.Make<IGitAuthService>(),
                new UsageLimitService(RuntimeProofProxy.Make<IUsageStore>(), RuntimeProofProxy.Make<IPersonalUsageLimitSource>(), []), new AllowAllAgentsProvider(), null!, null!,
                new InMemoryEphemeralApiMcpStore(), null!, NullLogger<KubernetesSessionService>.Instance, runtimeUpdateLock: Lock, cluster: _cluster,
                podRequests: TestPods.Live(new HttpClient()), interruptions: Interruptions, interruptionOptions: InterruptionOptions,
                providerSwitches: RuntimeProofProxy.Make<IProviderSwitchStore>((method, _) => method.Name == "RepositoryCheckpointAsync"
                    ? Task.FromResult(Checkpoint) : null));
        }
        // Answers only for the key the pod uploads to: a check under any other key (the raw owner
        // name, for instance) finds nothing, as it would against real object storage.
        private Task<ArtifactObjectInfo?> Head(string key) {
            ArchiveCheckedAfterDeletion = OldPodGone;
            if (Saved && ReplacedOnceSaved) PodUid = "new";
            var uploaded = Record.ExecutionGeneration == 0
                ? IArtifactStore.StateKey(KubernetesSessionService.OwnerKey(Record.Owner), Record.Id, Record.Agent)
                : IArtifactStore.ExecutionStateKey(KubernetesSessionService.OwnerKey(Record.Owner), Record.Id, Record.ExecutionGeneration, Record.Agent);
            return Task.FromResult(ArchiveAvailable && key == uploaded ? new ArtifactObjectInfo(1, "application/gzip", SaveTime, Saved ? "new" : "old") : null);
        }
        public async ValueTask DisposeAsync() { OldPodGone = true; Http.Dispose(); _cluster.Dispose(); await _app.DisposeAsync(); }
    }
    private sealed class MemoryLock : ISessionExpiryLock
    {
        private int _held;
        public int Kept, Refusals;
        public Task EnsureKeptAsync(string id, CancellationToken ct = default) =>
            Refusals > 0 && Kept-- <= 0 && Refusals-- > 0 ? Task.FromException(new DatabaseBusyException()) : Task.CompletedTask;
        public Task<IAsyncDisposable?> TryAcquireAsync(string id, CancellationToken ct = default) =>
            Task.FromResult<IAsyncDisposable?>(Interlocked.CompareExchange(ref _held, 1, 0) == 0 ? new Held(this) : null);
        private sealed class Held(MemoryLock owner) : IAsyncDisposable {
            public ValueTask DisposeAsync() { Interlocked.Exchange(ref owner._held, 0); return ValueTask.CompletedTask; }
        }
    }
}

public class RuntimeProofProxy : DispatchProxy
{
    public Func<MethodInfo, object?[]?, object?>? Handler;
    public static T Make<T>(Func<MethodInfo, object?[]?, object?>? handler = null) where T : class {
        var proxy = Create<T, RuntimeProofProxy>(); ((RuntimeProofProxy)(object)proxy).Handler = handler; return proxy;
    }
    private static async Task<bool> Upserted(ISessionStore store, SessionRecord record) { await store.UpsertAsync(record); return true; }
    protected override object? Invoke(MethodInfo? method, object?[]? args) {
        var result = Handler?.Invoke(method!, args); if (result is not null) return result;
        // The interface's default, which a proxy does not run.
        if (method!.Name == nameof(ISessionStore.FailStartAsync)) return Task.FromResult(true);
        if (method!.Name == nameof(ISessionStore.UpdateFieldsAsync)) return Upserted((ISessionStore)this, (SessionRecord)args![0]!);
        if (method!.ReturnType == typeof(Task)) return Task.CompletedTask;
        if (method.ReturnType.IsGenericType && method.ReturnType.GetGenericTypeDefinition() == typeof(Task<>)) {
            var type = method.ReturnType.GenericTypeArguments[0];
            return typeof(Task).GetMethod(nameof(Task.FromResult))!.MakeGenericMethod(type).Invoke(null, [type.IsValueType ? Activator.CreateInstance(type) : null]);
        }
        return null;
    }
}
