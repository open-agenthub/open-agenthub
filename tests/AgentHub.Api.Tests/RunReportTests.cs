using System.Reflection;
using AgentHub.Api.Browser;
using AgentHub.Api.Chat;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using k8s.Models;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A scheduled session has one record for all its runs (#974). Two hubs, each with its own stores, on one
/// PostgreSQL: the first still handles the final report of a run when the next one begins at the second.</summary>
public class RunReportTests
{
    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OnlyTheAcknowledgedStopNamesThePerson(bool routine)
    {
        await using var db = await SceneAsync();
        if (!routine)
        {
            var task = (await db.Sessions.GetByIdAsync("s1"))!;
            task.Mode = SessionMode.Autonomous;
            await db.Sessions.UpsertAsync(task);
            await db.Sessions.BeginModelLaunchAsync("s1", task.CallbackToken, A);
        }
        var runs = new FakeRuns(A);
        var hub = new Hub(db, runs, routine ? A : null, "pod");
        await hub.StatusAsync("Running");
        var current = (await db.Sessions.GetByIdAsync("s1"))!;
        var first = new RunStops(db.Configuration);
        var second = new RunStops(db.Configuration);
        Assert.Null(await first.ReserveAsync(current, "bob", B, "pod", default));
        var stop = Assert.IsType<RunStop>(await first.ReserveAsync(current, "bob", A, "pod", default));
        // Bob's hub timed out before delivery. The owner can still forward the same request.
        Assert.Equal(stop, await second.ReserveAsync(current, "alice", A, "pod", default));
        Assert.Equal(stop, await second.ReserveAsync(current, "bob", A, "pod", default));
        Assert.Null((await db.Sessions.GetByIdAsync("s1"))!.RunStop!.StoppedBy);
        var other = new Hub(db, runs, routine ? A : null, "pod");
        var end = new InternalController.StatusBody("Succeeded", StopId: stop.Id);
        if (!routine)
        {
            hub.Controller.Request.Headers["X-Agent-Launch"] = A;
            other.Controller.Request.Headers["X-Agent-Launch"] = A;
        }
        await other.Controller.Status("s1", end, default);
        await hub.Controller.Status("s1", end, default);
        var done = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.Equal("Succeeded", done.Status);
        Assert.Equal("bob", done.RunStop?.StoppedBy);
        Assert.Equal(["Stopped by bob"], other.Webhook.Messages);
        await db.ExecuteAsync("UPDATE chat_completions SET due=now()");
        var notices = new ChatCompletions(db.Configuration);
        Assert.Contains("Stopped by bob", (await notices.ClaimAsync(default))?.Text);
        if (routine) await new Hub(db, new FakeRuns(B), B).StatusAsync("Running");
        else await db.Sessions.BeginModelLaunchAsync("s1", done.CallbackToken, B);
        Assert.Null((await db.Sessions.GetByIdAsync("s1"))!.RunStop);
    }

    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task MissingReservationStillEndsTheCurrentRun(bool routine)
    {
        await using var db = await SceneAsync();
        if (!routine)
        {
            var task = (await db.Sessions.GetByIdAsync("s1"))!;
            task.Mode = SessionMode.Autonomous;
            await db.Sessions.UpsertAsync(task);
            await db.Sessions.BeginModelLaunchAsync("s1", task.CallbackToken, A);
        }
        var hub = new Hub(db, new FakeRuns(A), routine ? A : null, "pod");
        await hub.StatusAsync("Running");
        var current = (await db.Sessions.GetByIdAsync("s1"))!;
        var stop = Assert.IsType<RunStop>(await new RunStops(db.Configuration).ReserveAsync(current, "bob", A, "pod", default));
        await db.ExecuteAsync("UPDATE sessions SET run_stop=NULL WHERE id='s1'");
        var end = new InternalController.StatusBody("Succeeded", Summary: "Done", StopId: stop.Id);
        if (!routine)
        {
            hub.Controller.Request.Headers["X-Agent-Launch"] = B;
            await hub.Controller.Status("s1", end, default);
            Assert.Equal("Running", (await db.Sessions.GetByIdAsync("s1"))!.Status);
            hub.Controller.Request.Headers["X-Agent-Launch"] = A;
        }
        await hub.Controller.Status("s1", end, default);
        var done = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.Equal("Succeeded", done.Status);
        Assert.Null(done.RunStop);
        await db.ExecuteAsync("UPDATE chat_completions SET due=now()");
        var notice = await new ChatCompletions(db.Configuration).ClaimAsync(default);
        Assert.Contains("Done", notice?.Text);
        Assert.DoesNotContain("Stopped by", notice?.Text);
    }

    [PostgreSqlFact]
    public async Task NaturalEndWinsWhileTheRequestIsInFlight()
    {
        await using var db = await SceneAsync();
        var hub = new Hub(db, new FakeRuns(A), A, "pod");
        await hub.StatusAsync("Running");
        var current = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.NotNull(await new RunStops(db.Configuration).ReserveAsync(current, "alice", A, "pod", default));
        await hub.StatusAsync("Succeeded", "Finished naturally");
        Assert.Null((await db.Sessions.GetByIdAsync("s1"))!.RunStop);
    }

    [PostgreSqlFact]
    public async Task RoutineUploadsStayWithOneRunAcrossReplicas()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        var hub = new Hub(db, runs, A);
        await hub.StatusAsync("Running");
        await db.ExecuteAsync("""UPDATE sessions SET scheduled_browser=true,routine_upload_sites='{"https://example.com":"one","https://example.com:444":"later","https://reports.example.com":"two"}' WHERE id='s1'""");
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        var leases = new PostgresBrowserLeaseStore(db.Configuration);
        await leases.InitializeAsync();
        Assert.True(await leases.TryCreateAsync(new("s1", "lease", new byte[32], BrowserPhase.Running,
            "127.0.0.1", null, DateTime.UtcNow, DateTime.UtcNow, A, "pod")));
        var first = new BrowserUploadStore(db.Configuration);
        var second = new BrowserUploadStore(db.Configuration);
        var run = new ScheduledRun(A, "pod") { UploadGrants = ["one", "two"] };
        var ct = CancellationToken.None;
        const string site = "https://example.com";
        Task<string?> Begin(string origin = site) => first.BeginAsync(session, "lease",
            new("client", "ticket", origin, [new("result.csv", 2, "digest", null)]),
            "Reports", [new("result.csv", 2, null)], ct, run: run);
        Assert.Null(await Begin(site + ":444"));
        var id = Assert.IsType<string>(await Begin());
        Assert.Null(await second.StatusAsync(session, id, ct, run with { JobUid = B }));
        Assert.Null(await second.ClaimAsync(session, id, "lease", ct, run with { PodUid = "replacement" }));
        Assert.Null(await second.ClaimAsync(session, id, "lease", ct));
        Assert.Single((await Task.WhenAll(first.ClaimAsync(session, id, "lease", ct, run),
            second.ClaimAsync(session, id, "lease", ct, run))).OfType<UploadTarget>());
        await first.FinishAsync(session, id, "uploaded", ct);
        var revoked = Assert.IsType<string>(await Begin());
        await db.ExecuteAsync("UPDATE sessions SET routine_upload_sites=routine_upload_sites-'https://example.com' WHERE id='s1'");
        Assert.Null(await second.ClaimAsync(session, revoked, "lease", ct, run));
        await db.ExecuteAsync("""UPDATE sessions SET routine_upload_sites=routine_upload_sites || '{"https://example.com":"new"}'::jsonb WHERE id='s1'""");
        Assert.Null(await Begin());
        await first.RefuseAsync(session, "lease", run, "bad-source", ct);
        var inFlight = Assert.IsType<string>(await Begin("https://reports.example.com"));
        Assert.NotNull(await second.ClaimAsync(session, inFlight, "lease", ct, run));
        await hub.StatusAsync("Succeeded");
        Assert.Equal("Succeeded", (await db.Sessions.GetByIdAsync("s1"))!.Status);
        const string summary = "Uploads at run end · 1 file to https://example.com · 2 refused · 1 unconfirmed";
        await first.FinishAsync(session, inFlight, "uploaded", ct);
        Assert.Equal("uploaded", await second.StatusAsync(session, inFlight, ct, run));
        Assert.Equal(summary, (await second.ListAsync("alice", "s1", ct))[0].RunSummary);
        await db.ExecuteAsync("UPDATE chat_completions SET due=now()");
        var notice = await new ChatCompletions(db.Configuration).ClaimAsync(ct);
        Assert.Contains(summary, notice?.Text);
    }

    // #1090: after the skill reminder the transcript's last text is no longer what the run answered.
    [PostgreSqlTheory]
    [InlineData("Succeeded", "The real answer.", "The real answer.")]
    [InlineData("Succeeded", null, "Nothing new.")]
    [InlineData("Succeeded", " ", "Nothing new.")]
    [InlineData("Failed", "The real answer.", "Agent exited unsuccessfully.")]
    public async Task TheNoticeOfARunCarriesItsAnswer_NotItsReplyToTheReminder(string status, string? summary, string expected)
    {
        await using var db = await SceneAsync();
        var hub = new Hub(db, new FakeRuns(A), A);
        await hub.StatusAsync("Running");
        await db.Sessions.SetTranscriptAsync("s1", "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Nothing new.\"}]}}\n");
        await hub.StatusAsync(status, summary);
        await db.ExecuteAsync("UPDATE chat_completions SET due=now()");
        var notice = (await new ChatCompletions(db.Configuration).ClaimAsync(default))?.Text;
        Assert.Contains(expected, notice);
        Assert.Equal(expected == "The real answer.", notice!.Contains("The real answer."));
    }

    // #1146. The session agent sends its first "Running" and "question-state" at once. The one that came second got 503 and
    // was repeated after five seconds, when a short run had ended already.
    [PostgreSqlTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AShortRunSendsItsCompletionMessage_WhicheverRequestRecordsIt(bool overtaken)
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        await EndedRunAsync(db, runs, A, "The first answer.");
        runs.Now(B);
        var second = new Hub(db, runs, B);
        if (overtaken)
            runs.AfterLook = async () =>
            {
                runs.AfterLook = null;
                Assert.IsType<NoContentResult>(await OpenAsync(new Hub(db, runs, B)));
            };
        Assert.IsType<NoContentResult>(await second.StatusAsync("Running"));
        Assert.IsType<NoContentResult>(await second.StatusAsync("Succeeded", "The second answer."));

        await AssertStateAsync(db, "Succeeded", asks: false, completed: true);
        Assert.Contains("The second answer.", await SentAsync(db));
    }

    // "Running" is lost altogether, or comes after the end: the message must not depend on it.
    [PostgreSqlFact]
    public async Task ARunWhoseRunningNeverArrives_SendsItsCompletionMessage()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        await EndedRunAsync(db, runs, A, "The first answer.");
        runs.Now(B);
        await OpenAsync(new Hub(db, runs, B));
        await new Hub(db, runs, B).StatusAsync("Succeeded", "The second answer.");
        await new Hub(db, runs, B).StatusAsync("Running");

        await AssertStateAsync(db, "Succeeded", asks: false, completed: true);
        Assert.Contains("The second answer.", await SentAsync(db));
    }

    [PostgreSqlFact]
    public async Task ManyFirstRequestsOfOneRunAtOnce_AreAllAccepted()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        await EndedRunAsync(db, runs, A, "The first answer.");
        runs.Now(B);
        // All have read the previous run before the first of them records the new one.
        var looked = 0;
        var all = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        runs.AfterLook = () => { if (Interlocked.Increment(ref looked) == 8) all.SetResult(); return all.Task.WaitAsync(TimeSpan.FromSeconds(20)); };
        var hubs = Enumerable.Range(0, 8).Select(_ => new Hub(db, runs, B)).ToList();

        var answers = await Task.WhenAll(hubs.Select((hub, i) => i % 2 == 0 ? hub.StatusAsync("Running") : OpenAsync(hub)));

        Assert.All(answers, answer => Assert.IsType<NoContentResult>(answer));
        Assert.Equal(8, looked);
        await hubs[0].StatusAsync("Succeeded", "The second answer.");
        Assert.Contains("The second answer.", await SentAsync(db));
    }

    [PostgreSqlFact]
    public async Task ARunOvertakenByAnotherOne_IsStillRefused()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        await EndedRunAsync(db, runs, A, "The first answer.");
        runs.Now(B);
        runs.AfterLook = async () =>
        {
            runs.AfterLook = null;
            runs.Now(C);
            await new Hub(db, runs, C).StatusAsync("Running");
        };
        await RefusedAsync(new Hub(db, runs, B).StatusAsync("Running"));
        Assert.IsType<NoContentResult>(await new Hub(db, runs, C).StatusAsync("Succeeded", "The third answer."));
        Assert.Contains("The third answer.", await SentAsync(db));
    }

    // Neither is ever recorded, so its "Running" still has to forget the message of the run before.
    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ARunThatIsNotRecorded_SendsItsCompletionMessage(bool byHand)
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns();
        if (byHand) runs.ByHand.UnionWith([A, B]);
        await EndedRunAsync(db, runs, byHand ? A : null, "The first answer.");
        await EndedRunAsync(db, runs, byHand ? B : null, "The second answer.");
    }

    [PostgreSqlFact]
    public async Task WithoutAChat_RecordingARunLeavesTheMessagesAlone()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        var first = new Hub(db, runs, A);
        await first.StatusAsync("Running");
        await first.StatusAsync("Succeeded", "The first answer.");
        runs.Now(B);

        Assert.Equal(new RunReports.Entry(true, B), await new RunReports(db.Configuration, runs, first).EnterAsync("s1", B, chat: false, default));

        Assert.Contains("The first answer.", await SentAsync(db));
    }

    // #1150. The next run begins while the message of this one still waits for its three seconds.
    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AMessageThatStillWaits_IsSentAfterTheNextRunBegan_AndDoesNotStopItsMessage(bool recorded)
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns();
        if (!recorded) runs.ByHand.UnionWith([A, B, C]);
        foreach (var (run, answer) in new[] { (A, "The first answer."), (B, "The second answer."), (C, "The third answer.") })
        {
            if (recorded) runs.Now(run);
            var hub = new Hub(db, runs, run);
            Assert.IsType<NoContentResult>(await hub.StatusAsync("Running"));
            Assert.IsType<NoContentResult>(await hub.StatusAsync("Succeeded", answer));
        }
        // Not earlier than without the next run.
        Assert.Null(await new ChatCompletions(db.Configuration).ClaimAsync(default));

        Assert.Contains("The first answer.", await SentAsync(db));
        Assert.Contains("The second answer.", await SentAsync(db));
        Assert.Contains("The third answer.", await SentAsync(db));
        Assert.Equal("(no message)", await SentAsync(db));
    }

    private static Task<IActionResult> OpenAsync(Hub hub) => hub.Controller.QuestionState("s1", new InternalController.QuestionStateBody(false, null), default);

    private static async Task EndedRunAsync(PostgresSharingDatabase db, FakeRuns runs, string? run, string answer)
    {
        var hub = new Hub(db, runs, run);
        await hub.StatusAsync("Running");
        await hub.StatusAsync("Succeeded", answer);
        Assert.Contains(answer, await SentAsync(db));
    }

    // What the worker sends once the message is due.
    private static async Task<string> SentAsync(PostgresSharingDatabase db)
    {
        await db.ExecuteAsync("UPDATE chat_completions SET due=now() WHERE due IS NOT NULL");
        await db.ExecuteAsync("UPDATE chat_earlier_results SET due=now()");
        return (await new ChatCompletions(db.Configuration).ClaimAsync(default))?.Text ?? "(no message)";
    }

    // #975: the agent ends normally, or not, and has written what it found.
    [PostgreSqlTheory]
    [InlineData("Succeeded", null)]
    [InlineData("Succeeded", "Two of three reports are done.")]
    [InlineData("Failed", null)]
    public async Task ABlockedRunEndsAsFailed_WithItsReasonAndItsText_AndTheNextOneDoesNot(string status, string? summary)
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        var blocks = new RunBlocks(db.Configuration);
        var reason = RunBlocks.Reason("code", "example.com")!;
        var hub = new Hub(db, runs, A);
        await hub.StatusAsync("Running");
        await db.Sessions.SetTranscriptAsync("s1", "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Stopped at a sign-in: example.com\"}]}}\n");
        Assert.True(await blocks.SetAsync("s1", A, reason, default));
        // The first reason stays.
        Assert.True(await blocks.SetAsync("s1", A, "other", default));

        // Another hub gets the report, twice: the runtime must exit with an error each time.
        foreach (var _ in new[] { 1, 2 })
        {
            var answer = Assert.IsType<OkObjectResult>(await new Hub(db, runs, A).StatusAsync(status, summary));
            Assert.Equal("{\"status\":\"Failed\"}", System.Text.Json.JsonSerializer.Serialize(answer.Value));
        }
        var session = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.Equal(("Failed", reason), (session.Status, session.FailureReason));
        await db.ExecuteAsync("UPDATE chat_completions SET due=now()");
        var notice = (await new ChatCompletions(db.Configuration).ClaimAsync(default))!.Value.Text;
        Assert.Contains("failed", notice);
        Assert.Contains(reason, notice);
        Assert.Contains(summary ?? "Stopped at a sign-in: example.com", notice);

        runs.Now(B);
        var next = new Hub(db, runs, B);
        await next.StatusAsync("Running");
        Assert.Null((await db.Sessions.GetByIdAsync("s1"))!.FailureReason);
        Assert.IsType<NoContentResult>(await next.StatusAsync("Succeeded"));
        session = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.Equal(("Succeeded", null), (session.Status, session.FailureReason));
        Assert.False(await blocks.SetAsync("s1", B, reason, default));
    }

    [PostgreSqlFact]
    public async Task ABlockStoredWhileTheEndIsHandled_MakesThePodRepeatItsReport()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        var hub = new Hub(db, runs, A) { HoldFinalStatus = new(TaskCreationOptions.RunContinuationsAsynchronously) };
        await hub.StatusAsync("Running");
        var end = hub.StatusAsync("Succeeded");
        await hub.Holding.Task;
        Assert.True(await new RunBlocks(db.Configuration).SetAsync("s1", A, "stopped", default));
        hub.HoldFinalStatus.SetResult();
        await RefusedAsync(end);
        Assert.Equal("Running", (await db.Sessions.GetByIdAsync("s1"))!.Status);

        Assert.IsType<OkObjectResult>(await new Hub(db, runs, A).StatusAsync("Succeeded"));
        Assert.Equal("Failed", (await db.Sessions.GetByIdAsync("s1"))!.Status);
    }

    [PostgreSqlFact]
    public async Task OnlyTheCurrentRunReportsItsModel()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        var first = new Hub(db, runs, A);
        await first.StatusAsync("Running");
        await first.Controller.ReportModel("s1", new("one"), default);
        Assert.Equal("one", (await db.Sessions.GetByIdAsync("s1"))!.ReportedModel);
        runs.Now(B);
        var second = new Hub(db, runs, B);
        await second.StatusAsync("Running");
        var row = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.Null(row.ReportedModel);
        await second.Controller.ReportModel("s1", new("two"), default);
        await first.Controller.ReportModel("s1", new("late"), default);
        await db.Sessions.SetReportedModelAsync("s1", row.CallbackToken, A, null, "late", default);
        Assert.Equal("two", (await db.Sessions.GetByIdAsync("s1"))!.ReportedModel);
    }

    private const string A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222", C = "33333333-3333-3333-3333-333333333333";

    [PostgreSqlFact]
    public async Task AfterTheImageIsSetBack_WhileARunIsGoing_TheOlderImageStillReportsItsEnd()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(B);
        var going = new Hub(db, runs, B);
        await going.StatusAsync("Running");
        await going.StatusAsync("Succeeded");
        runs.Now(C);
        var old = new Hub(db, runs, null);
        await old.StatusAsync("Running");
        await old.StatusAsync("Failed");
        await AssertStateAsync(db, "Failed", false, true);
    }

    [PostgreSqlFact]
    public async Task AFinalReportHeldAcrossTheNextRun_LeavesThatRunAlone()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        var first = new Hub(db, runs, A); var second = new Hub(db, runs, B);
        await first.StatusAsync("Running");
        first.HoldFinalStatus = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = first.StatusAsync("Succeeded");
        await first.Holding.Task.WaitAsync(TimeSpan.FromSeconds(5));

        runs.Now(B);
        await second.StatusAsync("Running");
        await second.AskAsync();
        first.HoldFinalStatus.SetResult();
        await held;
        await first.AskAsync();
        await AssertStateAsync(db, "Running", true, false);
        Assert.Equal(["question"], second.Chat.Events);
        Assert.Empty(first.Chat.Events);

        // The run itself still ends, once, whatever is repeated.
        await second.StatusAsync("Succeeded");
        await second.StatusAsync("Failed");
        await second.StatusAsync("Running");
        await AssertStateAsync(db, "Succeeded", false, true);
        // The pod repeats a report whose answer was lost. Nobody hears of it twice.
        Assert.Equal(["question", "finished"], second.Webhook.Events);
        Assert.Empty(first.Webhook.Events);
    }

    [PostgreSqlFact]
    public async Task ADelayedFirstReportOfAnOlderRun_IsDropped()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        var late = new Hub(db, runs, A);
        // Looked up while its run was the listed one, written after the next one was recorded.
        runs.AfterLook = async () =>
        {
            runs.AfterLook = null;
            runs.Now(B);
            await new Hub(db, runs, B).StatusAsync("Running");
        };
        await RefusedAsync(late.StatusAsync("Failed"));
        await AssertStateAsync(db, "Running", false, false);
        await late.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);
        Assert.Contains("its run is not the current one", Assert.Single(late.Log));
    }

    [PostgreSqlFact]
    public async Task TwoListedRuns_SettleNothing()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A);
        var first = new Hub(db, runs, A);
        await first.StatusAsync("Running");
        await first.AskAsync();
        runs.Now(A, B);
        await RefusedAsync(new Hub(db, runs, B).StatusAsync("Running"));
        await AssertStateAsync(db, "Running", true, false);
        await first.StatusAsync("Succeeded");
        // Finished in the cluster, but still in the list for a moment.
        runs.Finished.Add(A);
        await new Hub(db, runs, B).StatusAsync("Running");
        await AssertStateAsync(db, "Running", false, false);
        // Made by the controller and not in the list yet.
        runs.Now(); runs.Unlisted.Add(C);
        await RefusedAsync(new Hub(db, runs, C).StatusAsync("Running"));
    }

    [PostgreSqlFact]
    public async Task AReportWithoutARun_CountsUnlessTheRecordedRunIsLive()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns();
        var older = new Hub(db, runs, null);
        await older.StatusAsync("Running");
        await older.StatusAsync("Succeeded");
        await AssertStateAsync(db, "Succeeded", false, true);

        runs.Now(B);
        var newer = new Hub(db, runs, B);
        await newer.StatusAsync("Running");
        await newer.AskAsync();
        await older.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", true, false);
        await newer.StatusAsync("Succeeded");

        // The routine went back to the older image.
        runs.Now(C);
        await older.StatusAsync("Running");
        await older.AskAsync();
        await AssertStateAsync(db, "Running", true, false);
        await older.StatusAsync("Failed");
        await AssertStateAsync(db, "Failed", false, true);
        // The recorded run did not change by that, and the next one that names itself takes over.
        await newer.StatusAsync("Succeeded");
        await AssertStateAsync(db, "Failed", false, true);
        runs.Now(A);
        var killed = new Hub(db, runs, A);
        await killed.StatusAsync("Running");
        // It was killed without a report. The older image counts again, once the cluster says so.
        runs.Silent = true;
        await RefusedAsync(older.StatusAsync("Failed"));
        runs.Silent = false;
        runs.Now(C);
        await older.StatusAsync("Succeeded");
        await AssertStateAsync(db, "Succeeded", false, true);
    }

    /// <summary>Its pod is gone while the hub still works on the report, and the next run may have its address.</summary>
    [PostgreSqlFact]
    public async Task AHeldReportWithoutARun_IsNotTakenForTheNextRun()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(B);
        var old = new Hub(db, runs, null) { HoldFinalStatus = new(TaskCreationOptions.RunContinuationsAsynchronously) };
        var held = old.StatusAsync("Failed");
        await old.Holding.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var next = new Hub(db, runs, B);
        await next.StatusAsync("Running");
        await next.AskAsync();
        old.HoldFinalStatus.SetResult();
        await held;
        await AssertStateAsync(db, "Running", true, false);
        await next.StatusAsync("Succeeded");
        await AssertStateAsync(db, "Succeeded", false, true);
    }

    [PostgreSqlFact]
    public async Task ARunStartedByHand_CountsWhileNoneIsListed_AndIsNeverRecorded()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(B);
        await new Hub(db, runs, B).StatusAsync("Succeeded");
        runs.Now(); runs.ByHand.Add(A);
        var hand = new Hub(db, runs, A);
        await hand.StatusAsync("Running");
        await hand.AskAsync();
        await AssertStateAsync(db, "Running", true, false);
        await hand.StatusAsync("Failed");
        await hand.StatusAsync("Failed");
        await AssertStateAsync(db, "Failed", false, true);
        Assert.Equal(["question", "failed"], hand.Webhook.Events);

        // A scheduled one has priority, whichever began first and before it has reported anything.
        await hand.StatusAsync("Running");
        runs.Now(C);
        await hand.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);
        var scheduled = new Hub(db, runs, C);
        await scheduled.StatusAsync("Running");
        await scheduled.AskAsync();
        await hand.StatusAsync("Failed");
        await AssertStateAsync(db, "Running", true, false);
        await scheduled.StatusAsync("Succeeded");
        await AssertStateAsync(db, "Succeeded", false, true);
    }

    [PostgreSqlFact]
    public async Task AReportByHand_LookedUpBeforeAScheduledRunWasRecorded_LeavesThatRunAlone()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns();
        runs.ByHand.Add(A);
        runs.AfterLook = async () =>
        {
            runs.AfterLook = null;
            runs.Now(B);
            await new Hub(db, runs, B).StatusAsync("Running");
        };
        await new Hub(db, runs, A).StatusAsync("Failed");
        await AssertStateAsync(db, "Running", false, false);
    }

    /// <summary>Documented and as before: of several started by hand at once the last report counts.</summary>
    [PostgreSqlFact]
    public async Task OfSeveralStartedByHand_TheLastReportCounts()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns();
        runs.ByHand.Add(A); runs.ByHand.Add(B);
        await new Hub(db, runs, A).StatusAsync("Running");
        await new Hub(db, runs, B).StatusAsync("Succeeded");
        await new Hub(db, runs, A).StatusAsync("Failed");
        await AssertStateAsync(db, "Failed", false, true);
    }

    [PostgreSqlFact]
    public async Task ASilentCluster_DelaysOnlyARunTheHubDoesNotKnow()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns(A) { Silent = true };
        var hub = new Hub(db, runs, A);
        Assert.Equal(503, Assert.IsType<StatusCodeResult>(await hub.StatusAsync("Running")).StatusCode);
        await AssertStateAsync(db, "Pending", false, false);

        runs.Silent = false;
        Assert.IsType<NoContentResult>(await hub.StatusAsync("Running"));
        runs.Silent = true;
        Assert.IsType<NoContentResult>(await hub.StatusAsync("Succeeded"));
        await AssertStateAsync(db, "Succeeded", false, true);
    }

    [PostgreSqlFact]
    public async Task AnEffectThatFails_TakesTheStatusBackWithIt()
    {
        await using var db = await SceneAsync();
        var hub = new Hub(db, new FakeRuns(A), A);
        await hub.StatusAsync("Running");
        await using (var conn = new Npgsql.NpgsqlConnection(db.Configuration.GetConnectionString("Postgres")))
        {
            await conn.OpenAsync();
            await using var drop = new Npgsql.NpgsqlCommand("ALTER TABLE chat_completions RENAME TO away", conn);
            await drop.ExecuteNonQueryAsync();
        }
        await Assert.ThrowsAsync<Npgsql.PostgresException>(() => hub.StatusAsync("Succeeded"));
        Assert.Equal("Running", (await db.Sessions.GetByIdAsync("s1"))!.Status);
        Assert.Empty(hub.Chat.Events);
    }

    private static async Task<PostgresSharingDatabase> SceneAsync()
    {
        var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "s1");
        var record = (await db.Sessions.GetByIdAsync("s1"))!;
        (record.Mode, record.Status) = (SessionMode.Scheduled, "Pending");
        await db.Sessions.UpsertAsync(record);
        await new ChatCompletions(db.Configuration).InitializeAsync();
        await new PostgresSessionInterruptionStore(db.Configuration).InitializeAsync();
        return db;
    }

    [PostgreSqlFact]
    public async Task ALastReport_StopsOnlyTheBrowserOfItsOwnPod()
    {
        await using var db = await SceneAsync();
        var runs = new FakeRuns("run-a");
        var lease = BrowserLease.Pending("s1", "lease-a", [1]) with { RunUid = "run-a", AgentPodUid = "pod-a" };
        var stopped = new List<string>();
        var browsers = RuntimeProofProxy.Make<IBrowserService>((method, args) => method.Name switch
        {
            nameof(IBrowserService.RunLeaseAsync) => Task.FromResult(((ScheduledRun)args![1]!).Owns(lease) ? lease : null),
            nameof(IBrowserService.StopLeaseAsync) => Record((string)args![1]!),
            _ => throw new NotSupportedException(method.Name)
        });
        Task Record(string id) { stopped.Add(id); return Task.CompletedTask; }

        // Pod A's report is accepted and held until pod B of the same Job has its own browser.
        var a = new Hub(db, runs, "run-a", "pod-a", browsers) { HoldFinalStatus = new(TaskCreationOptions.RunContinuationsAsynchronously) };
        await a.StatusAsync("Running");
        var last = a.StatusAsync("Succeeded");
        await a.Holding.Task;
        lease = lease with { LeaseId = "lease-b", AgentPodUid = "pod-b" };
        a.HoldFinalStatus.SetResult();
        await last;
        Assert.Equal("Succeeded", (await db.Sessions.GetByIdAsync("s1"))!.Status);
        Assert.Empty(stopped);

        // A report that does not name its pod stops nothing, one that does stops its own.
        runs.Now("run-b");
        lease = lease with { RunUid = "run-b" };
        await new Hub(db, runs, "run-b", null, browsers).StatusAsync("Succeeded");
        Assert.Empty(stopped);
        runs.Now("run-c");
        lease = lease with { RunUid = "run-c" };
        await new Hub(db, runs, "run-c", "pod-b", browsers).StatusAsync("Succeeded");
        Assert.Equal(["lease-b"], stopped);
    }

    private static async Task AssertStateAsync(PostgresSharingDatabase db, string status, bool asks, bool completed)
    {
        var after = (await db.Sessions.GetByIdAsync("s1"))!;
        Assert.Equal((status, asks, completed),
            (after.Status, after.QuestionPending, await new ChatCompletions(db.Configuration).TrackedAsync("s1", default)));
    }

    private static async Task RefusedAsync(Task<IActionResult> report) =>
        Assert.Equal(503, Assert.IsType<StatusCodeResult>(await report).StatusCode);

    /// <summary>The Jobs of the session's CronJob. What follows from them is decided by the real rules.</summary>
    private sealed class FakeRuns(params string[] listed) : IScheduledRuns
    {
        private List<string> _listed = [.. listed];
        public bool Silent;
        public Func<Task>? AfterLook;
        /// <summary>Jobs the CronJob does not list, and those that are finished.</summary>
        public readonly HashSet<string> ByHand = [], Unlisted = [], Finished = [];

        public void Now(params string[] runs) => _listed = [.. runs];

        public Task<RunPlace> PlaceAsync(string sessionId, string runUid, CancellationToken ct = default) =>
            LookAsync((cron, jobs) => KubernetesScheduledRuns.Place(cron, jobs, runUid));

        private async Task<T> LookAsync<T>(Func<V1CronJob, List<V1Job>, T> decide)
        {
            if (Silent) throw new HttpRequestException("no answer");
            var found = decide(new V1CronJob
            {
                Metadata = new() { Uid = "cron" },
                Status = new() { Active = _listed.Select(uid => new V1ObjectReference { Uid = uid }).ToList() }
            }, _listed.Concat(ByHand).Concat(Unlisted).Select(Job).ToList());
            if (AfterLook is { } after) await after();
            return found;
        }

        private V1Job Job(string uid) => new()
        {
            Metadata = new()
            {
                Uid = uid, OwnerReferences = [new() { Kind = "CronJob", Uid = "cron" }],
                Annotations = ByHand.Contains(uid) ? new Dictionary<string, string> { ["cronjob.kubernetes.io/instantiate"] = "manual" } : null
            },
            Status = new() { Conditions = Finished.Contains(uid) ? [new() { Type = "Complete", Status = "True" }] : null }
        };
    }

    private sealed class Hub : Microsoft.Extensions.Logging.ILogger<RunReports>
    {
        public readonly List<string> Log = [];
        IDisposable? Microsoft.Extensions.Logging.ILogger.BeginScope<TState>(TState state) => null;
        bool Microsoft.Extensions.Logging.ILogger.IsEnabled(Microsoft.Extensions.Logging.LogLevel level) => true;
        void Microsoft.Extensions.Logging.ILogger.Log<TState>(Microsoft.Extensions.Logging.LogLevel level, Microsoft.Extensions.Logging.EventId id, TState state,
            Exception? error, Func<TState, Exception?, string> text) => Log.Add(text(state, error));

        public TaskCompletionSource? HoldFinalStatus;
        public readonly TaskCompletionSource Holding = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Chat Chat { get; } = new();
        public Plain Webhook { get; } = new();
        public InternalController Controller { get; }

        public Hub(PostgresSharingDatabase db, IScheduledRuns runs, string? run, string? pod = null, IBrowserService? browsers = null, RunBlocks? blocks = null)
        {
            var store = DispatchProxy.Create<ISessionStore, StoreProxy>();
            ((StoreProxy)store).Hub = this;
            ((StoreProxy)store).Inner = new PostgresSessionStore(db.Configuration);
            var http = new DefaultHttpContext();
            http.Request.Headers["X-Agent-Token"] = store.GetByIdAsync("s1").GetAwaiter().GetResult()!.CallbackToken;
            if (run is not null) http.Request.Headers["X-Agent-Run"] = run;
            if (pod is not null) http.Request.Headers["X-Agent-Pod"] = pod;
            Controller = new InternalController(store, [Chat, Webhook], DispatchProxy.Create<ISessionService, ServiceProxy>(),
                null!, [], [], null!, null!, browsers, interruptions: new PostgresSessionInterruptionStore(db.Configuration),
                completions: new ChatCompletions(db.Configuration), runs: new RunReports(db.Configuration, runs, this), blocks: blocks ?? new RunBlocks(db.Configuration), stops: new RunStops(db.Configuration))
            { ControllerContext = new ControllerContext { HttpContext = http } };
        }

        public Task AskAsync() => Controller.Notify("s1", new InternalController.NotifyBody("Which file?", "question"), default);
        public Task<IActionResult> StatusAsync(string status, string? summary = null) => Controller.Status("s1", new InternalController.StatusBody(status, Summary: summary), default);
    }

    private sealed class Plain : AgentHub.Api.Notifications.INotifier
    {
        public readonly List<string> Events = [];
        public readonly List<string> Messages = [];
        public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default)
        {
            Events.Add(eventType);
            Messages.Add(message);
            return Task.CompletedTask;
        }
    }

    private sealed class Chat : ICompletionObserver
    {
        public bool Enabled => true;
        public string Platform => "slack";
        public Task CompleteAsync(SessionRecord session, string message, CancellationToken ct) => Task.CompletedTask;
        public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default) { Events.Add(eventType); return Task.CompletedTask; }
        public readonly List<string> Events = [];
    }

    // Holds the final report after its token was accepted and before its first write.
    public class StoreProxy : DispatchProxy
    {
        internal object Hub = null!; internal ISessionStore Inner = null!;
        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            var hub = (Hub)Hub;
            if (method!.Name == nameof(ISessionStore.GetTranscriptAsync) && hub.HoldFinalStatus is { } hold)
                return HeldAsync(hub, hold, method, args!);
            return method.Invoke(Inner, args);
        }
        private async Task<string?> HeldAsync(Hub hub, TaskCompletionSource hold, MethodInfo method, object?[] args)
        {
            hub.Holding.TrySetResult();
            await hold.Task;
            return await (Task<string?>)method.Invoke(Inner, args)!;
        }
    }

    public class ServiceProxy : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? method, object?[]? args) => method!.Name == nameof(ISessionService.MaskSessionSecretsAsync)
            ? Task.FromResult((string)args![1]!) : throw new NotSupportedException(method.Name);
    }
}
