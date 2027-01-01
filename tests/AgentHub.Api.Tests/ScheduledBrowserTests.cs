using System.Net;
using AgentHub.Api.Browser;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using k8s.Models;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Browsers for the runs of a scheduled session (#785, docs/scheduled-browser.md).</summary>
public sealed partial class KubernetesBrowserServiceTests
{
    private static readonly IPAddress FirstRun = IPAddress.Parse("10.0.0.8");

    [PostgreSqlFact]
    public async Task ARunsBrowser_StoresNothing()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var runs = new Runs(new("job-1", "pod-1"));
        var cluster = new DelayedBrowserCluster { Ready = true };
        var service = db.Service(cluster, runs);

        await service.EnsureAsync(new(Routine(), runs.Now), FirstRun);

        var lease = (await db.Leases.GetBySessionAsync("session-1"))!;
        Assert.Equal(("job-1", "pod-1"), (lease.RunUid, lease.AgentPodUid));
        var env = cluster.Created.Single().Pod.Spec.Containers.Single().Env.ToDictionary(e => e.Name, e => e.Value);
        Assert.Equal("", env["AGENTHUB_BROWSER_CALLBACK_URL"]);
        // Nor can the pod get an address by asking with its valid token.
        Assert.Null(await service.MintStateUrlsAsync(lease.LeaseId, env["AGENTHUB_BROWSER_LEASE_TOKEN"]));
    }

    [Theory]
    [InlineData(false, "true", "true")]
    [InlineData(true, "false", "true")]
    [InlineData(true, "true", "false")]
    public async Task WithoutTheOwnerAndTheAdministrator_NoRunGetsABrowser(bool routine, string scheduled, string instance)
    {
        var runs = new Runs(new("job-1", "pod-1"));
        var cluster = new RecordingBrowserCluster();
        var service = Service(new MemoryLeaseStore(), cluster, new RecordingArtifacts(), pods: runs,
            configuration: Settings(("Browser:Scheduled:Enabled", scheduled), ("Browser:Enabled", instance)));

        var refused = await Assert.ThrowsAsync<BrowserStartException>(() => service.EnsureAsync(new(Routine(browser: routine), runs.Now), FirstRun));

        Assert.Equal(BrowserStartException.Disabled, refused.Code);
        Assert.Equal(0, cluster.CreateCalls);
    }

    [PostgreSqlFact]
    public async Task TheSamePodKeepsItsBrowser_AndAnyOtherGetsANewOne()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var runs = new Runs(new("job-1", "pod-1"));
        var cluster = new DelayedBrowserCluster { Ready = true };
        var service = db.Service(cluster, runs);
        await service.EnsureAsync(new(Routine(), runs.Now), FirstRun);
        await service.EnsureAsync(new(Routine(), runs.Now), FirstRun);
        Assert.Equal(1, cluster.Creates);

        // Another pod of the same Job, then the next run at the same address.
        foreach (var next in new ScheduledRun[] { new("job-1", "pod-2"), new("job-2", "pod-3") })
        {
            var before = (await db.Leases.GetBySessionAsync("session-1"))!.LeaseId;
            runs.Now = next;
            await service.EnsureAsync(new(Routine(), runs.Now), FirstRun);
            var lease = (await db.Leases.GetBySessionAsync("session-1"))!;
            Assert.NotEqual(before, lease.LeaseId);
            Assert.True(next.Owns(lease));
        }
        Assert.Equal((3, 2), (cluster.Creates, cluster.Deletes));
    }

    [PostgreSqlFact]
    public async Task ARequestThatWaitedWhileItsRunEnded_ChangesNothing()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var runs = new Runs(new("job-1", "pod-1"));
        var cluster = new DelayedBrowserCluster { Ready = true };
        await db.Service(cluster, runs).EnsureAsync(new(Routine(), runs.Now), FirstRun);
        var before = await db.Leases.GetBySessionAsync("session-1");
        var held = await new PostgresBrowserSessionLock(db.Configuration).AcquireAsync("session-1");
        var waiting = db.Service(cluster, runs).EnsureAsync(new(Routine(), runs.Now), FirstRun);
        await Task.Delay(200);
        Assert.False(waiting.IsCompleted);
        runs.Now = null;
        await held.DisposeAsync();

        var refused = await Assert.ThrowsAsync<BrowserStartException>(() => waiting);

        Assert.Equal(BrowserStartException.NotCurrentRun, refused.Code);
        Assert.Equal((1, 0), (cluster.Creates, cluster.Deletes));
        Assert.Equal(before!.LeaseId, (await db.Leases.GetBySessionAsync("session-1"))!.LeaseId);
    }

    [PostgreSqlFact]
    public async Task APreviousBrowserThatDoesNotStop_IsReportedAndKeepsItsLease()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var runs = new Runs(new("job-1", "pod-1"));
        var cluster = new DelayedBrowserCluster { Ready = true };
        var service = db.Service(cluster, runs);
        await service.EnsureAsync(new(Routine(), runs.Now), FirstRun);
        var old = (await db.Leases.GetBySessionAsync("session-1"))!.LeaseId;
        runs.Now = new("job-2", "pod-2");
        cluster.Stuck = true;

        var refused = await Assert.ThrowsAsync<BrowserStartException>(() => service.EnsureAsync(new(Routine(), runs.Now), FirstRun));

        Assert.Equal(BrowserStartException.PreviousStopping, refused.Code);
        var lease = (await db.Leases.GetBySessionAsync("session-1"))!;
        Assert.Equal((old, BrowserPhase.Stopping), (lease.LeaseId, lease.Phase));
        await service.StopAsync("session-1");
        Assert.NotNull(await db.Leases.GetBySessionAsync("session-1"));
        cluster.Stuck = false;
        await service.EnsureAsync(new(Routine(), runs.Now), FirstRun);
        Assert.Equal("job-2", (await db.Leases.GetBySessionAsync("session-1"))!.RunUid);
    }

    [PostgreSqlFact]
    public async Task AStartThatWaitsTooLongForAStopElsewhere_SaysSo()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var runs = new Runs(new("job-1", "pod-1"));
        var cluster = new DelayedBrowserCluster { Ready = true };
        // Another hub stops the previous browser, which can take longer than a database command may wait.
        await using var stopping = await new PostgresBrowserSessionLock(db.Configuration).AcquireAsync("session-1");
        var impatient = Settings(("ConnectionStrings:Postgres", db.Configuration["ConnectionStrings:Postgres"] + ";Command Timeout=1"));
        var service = Service(db.Leases, cluster, new RecordingArtifacts(), new PostgresBrowserSessionLock(impatient), configuration: impatient, pods: runs);

        var refused = await Assert.ThrowsAsync<BrowserStartException>(() => service.EnsureAsync(new(Routine(), runs.Now), FirstRun));

        Assert.Equal(BrowserStartException.PreviousStopping, refused.Code);
        Assert.Equal(0, cluster.Creates);
    }

    [PostgreSqlFact]
    public async Task FortyRunsAtOnceOnTwoHubs_StartFiveBrowsers()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var cluster = new DelayedBrowserCluster { Ready = true };
        KubernetesBrowserService[] hubs = [db.Service(cluster, new Runs(new("job", "pod"))), db.Service(cluster, new Runs(new("job", "pod")))];
        // Browsers of other sessions neither count nor are limited.
        await hubs[0].EnsureAsync(new(Session()), FirstRun);

        var starts = await Task.WhenAll(Enumerable.Range(0, 40).Select(async i =>
        {
            try { await hubs[i % 2].EnsureAsync(new(Routine($"s-{i}"), new("job", "pod")), FirstRun); return null; }
            catch (BrowserStartException e) { return e.Code; }
        }));

        Assert.Equal(5, starts.Count(code => code is null));
        Assert.Equal(35, starts.Count(code => code == BrowserStartException.LimitReached));
        Assert.Equal(6, cluster.Pods.Count);
        Assert.Equal(6, (await db.Leases.ListAsync()).Count);

        // A browser counts until its pod is confirmed gone.
        var first = (await db.Leases.ListAsync()).First(l => l.RunUid is not null).SessionId;
        var refused = Enumerable.Range(0, 40).Select(i => $"s-{i}").First(id => !cluster.Pods.ContainsKey(id));
        cluster.Stuck = true;
        await hubs[0].StopAsync(first);
        await Assert.ThrowsAsync<BrowserStartException>(() => hubs[1].EnsureAsync(new(Routine(refused), new("job", "pod")), FirstRun));
        cluster.Stuck = false;
        await hubs[0].StopAsync(first);
        await hubs[1].EnsureAsync(new(Routine(refused), new("job", "pod")), FirstRun);
    }

    [PostgreSqlFact]
    public async Task TheReconciler_StopsTheBrowserOfAnEndedRunOnly()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var runs = new Runs(new("job-1", "pod-1"));
        var cluster = new DelayedBrowserCluster { Ready = true };
        var service = db.Service(cluster, runs);
        await service.EnsureAsync(new(Routine(), runs.Now), FirstRun);

        // The status is the last run's and says nothing about this one.
        await Reconciler(Routine()).ReconcileRunsAsync(default);
        await Reconciler(Routine()).ReconcileAsync(default);
        Assert.Single(cluster.Pods);
        runs.Silent = true;
        await Reconciler(Routine()).ReconcileRunsAsync(default);
        Assert.Single(cluster.Pods);
        runs.Silent = false;

        // A run that replaces the lease while the reconciler looks at the old one keeps its browser.
        runs.WhileLooking = async () =>
        {
            runs.WhileLooking = null;
            runs.Now = new("job-2", "pod-2");
            await service.EnsureAsync(new(Routine(), runs.Now), FirstRun);
        };
        await Reconciler(Routine()).ReconcileRunsAsync(default);
        Assert.Equal("job-2", (await db.Leases.GetBySessionAsync("session-1"))!.RunUid);
        Assert.Single(cluster.Pods);

        runs.Now = null;
        await Reconciler(Routine()).ReconcileRunsAsync(default);
        Assert.Empty(cluster.Pods);
        Assert.Null(await db.Leases.GetBySessionAsync("session-1"));

        // Switched off by the owner or the administrator, also while a run is going.
        foreach (var (routine, allowed) in new[] { (Routine(browser: false), "true"), (Routine(), "false") })
        {
            runs.Now = new("job-3", "pod-3");
            await service.EnsureAsync(new(Routine(), runs.Now), FirstRun);
            await Reconciler(routine, allowed).ReconcileRunsAsync(default);
            Assert.Empty(cluster.Pods);
        }

        BrowserReconcileService Reconciler(SessionRecord session, string allowed = "true") => new(
            Settings(("Browser:Scheduled:Enabled", allowed)), db.Leases, new FixedSessionStore(session), cluster, service,
            new PostgresBrowserSessionLock(db.Configuration), runs, NullLogger<BrowserReconcileService>.Instance);
    }

    // #975. A new service each time: a hub that was restarted, or the other replica.
    [PostgreSqlFact]
    public async Task ABlockedRun_GetsNoBrowserAgain_AndTheNextOneDoes()
    {
        await using var db = await BlockDatabaseAsync();
        ScheduledRun run = new("job-1", "pod-1");
        var runs = new Runs(run);
        var cluster = new DelayedBrowserCluster { Ready = true };
        KubernetesBrowserService Hub() => db.Service(cluster, runs, new RunBlocks(db.Configuration));
        await Hub().EnsureAsync(new(Routine(), run), FirstRun);
        string? asked = null;
        var runtime = RuntimeProofProxy.Make<IBrowserRuntimeClient>((_, args) =>
        {
            asked = args![2]!.ToString();
            return Task.FromResult("""{"value":[{"active":false,"url":"https://other.example/"},{"active":true,"url":"https://Login.example.com:8443/a?token=secret#x"}]}"""u8.ToArray());
        });

        var answer = Assert.IsType<OkObjectResult>(await Controller(Hub()).Blocked("session-1", new("code", "client-1"), runtime, default));
        Assert.Contains("site = login.example.com ", answer.Value!.ToString());
        Assert.Equal("""{"action":"tabs","tab":"list","clientId":"client-1"}""", asked);
        Assert.Equal(RunBlocks.Reason("code", "login.example.com"), await new RunBlocks(db.Configuration).GetAsync("session-1", "job-1", default));
        Assert.Empty(cluster.Pods);
        Assert.Empty(await db.Leases.ListAsync());

        var late = Controller(Hub());
        foreach (var refused in new[] { await late.Start("session-1", default), await late.Status("session-1", default), await late.Stop("session-1", default),
            await late.Dialog("session-1", new(null, null, null), runtime, default), await late.Blocked("session-1", new("captcha", null), runtime, default) })
            Assert.Equal(BrowserStartException.RunBlocked, Code(refused));
        // Another pod of the same Job is the same run.
        runs.Now = new("job-1", "pod-2");
        Assert.Equal(BrowserStartException.RunBlocked, (await Assert.ThrowsAsync<BrowserStartException>(() => Hub().EnsureAsync(new(Routine(), runs.Now), FirstRun))).Code);
        Assert.Equal(1, cluster.Creates);

        runs.Now = new("job-2", "pod-3");
        await Hub().EnsureAsync(new(Routine(), runs.Now), FirstRun);
        Assert.Single(cluster.Pods);

        BrowserController Controller(IBrowserService service)
        {
            var http = new DefaultHttpContext();
            http.Connection.RemoteIpAddress = FirstRun;
            http.Request.Headers["X-Agent-Token"] = "callback";
            (http.Request.Headers["X-Agent-Run"], http.Request.Headers["X-Agent-Pod"]) = (run.JobUid, run.PodUid);
            return new(new BrowserRequestAuthorizer(new FixedSessionStore(Routine()), runs), service) { ControllerContext = new() { HttpContext = http } };
        }
    }

    [PostgreSqlFact]
    public async Task ALateBlockOfAnEarlierRun_DoesNotReachTheNextOne()
    {
        await using var db = await BlockDatabaseAsync();
        ScheduledRun a = new("job-1", "pod-1"), b = new("job-2", "pod-2");
        var runs = new Runs(b);
        var cluster = new DelayedBrowserCluster { Ready = true };
        var blocks = new RunBlocks(db.Configuration);
        var service = db.Service(cluster, runs, blocks);
        await service.EnsureAsync(new(Routine(), b), FirstRun);

        // It was authorized while its run was current and waited for the lock.
        var refused = await Assert.ThrowsAsync<BrowserStartException>(() => service.BlockRunAsync(new(Routine(), a), FirstRun, "late"));

        Assert.Equal(BrowserStartException.NotCurrentRun, refused.Code);
        Assert.Null(await blocks.GetAsync("session-1", "job-2", default));
        Assert.Single(cluster.Pods);
    }

    [PostgreSqlFact]
    public async Task AHubThatEndsAfterStoringABlock_LeavesTheBrowserToTheReconciler()
    {
        await using var db = await BlockDatabaseAsync();
        ScheduledRun run = new("job-1", "pod-1");
        var runs = new Runs(run);
        var cluster = new DelayedBrowserCluster { Ready = true };
        var blocks = new RunBlocks(db.Configuration);
        var service = db.Service(cluster, runs, blocks);
        await service.EnsureAsync(new(Routine(), run), FirstRun);
        Assert.True(await blocks.SetAsync("session-1", "job-1", "stopped", default));

        await new BrowserReconcileService(Settings(), db.Leases, new FixedSessionStore(Routine()), cluster, service,
            new PostgresBrowserSessionLock(db.Configuration), runs, NullLogger<BrowserReconcileService>.Instance).ReconcileRunsAsync(default);

        Assert.Empty(cluster.Pods);
    }

    [Theory]
    [InlineData("""{"value":[{"active":true,"url":"https://user:pass@example.com/path?code=1"}]}""", "example.com")]
    [InlineData("""{"value":[{"active":true,"url":"https://b\u00fccher.example/"}]}""", "xn--bcher-kva.example")]
    [InlineData("""{"value":[{"active":true,"url":"about:blank"}]}""", null)]
    [InlineData("""{"value":[{"active":false,"url":"https://example.com/"}]}""", null)]
    [InlineData("""{"error":"browser_connection_lost"}""", null)]
    [InlineData("""{"dialogPending":true}""", null)]
    [InlineData("""{"value":[{"active":true,"url":5}]}""", null)]
    [InlineData("no json", null)]
    public void TheReasonNamesTheHostAndNothingElse(string tabs, string? host) =>
        Assert.Equal(host, RunBlocks.Site(System.Text.Encoding.UTF8.GetBytes(tabs)));

    [Theory]
    [InlineData("sign_in")]
    [InlineData("code")]
    [InlineData("captcha")]
    public void TheReasonFitsIntoAChatMessage_AndSaysWhatToDo(string kind)
    {
        var reason = RunBlocks.Reason(kind, new string('a', 50) + ".example.com")!;
        Assert.Equal(reason, AgentHub.Api.Chat.ChatCompletions.Line(reason));
        Assert.Contains("do the task in a session", reason, StringComparison.OrdinalIgnoreCase);
        Assert.Null(RunBlocks.Reason("please read https://example.com", null));
    }

    // The sessions table of these tests has only an id.
    private static async Task<BrowserDatabase> BlockDatabaseAsync()
    {
        var db = await BrowserDatabase.CreateAsync();
        await db.ExecAsync("ALTER TABLE sessions ADD run_uid TEXT, ADD run_ended BOOLEAN NOT NULL DEFAULT false, ADD run_blocked_uid TEXT, ADD run_blocked_reason TEXT");
        return db;
    }

    [Fact]
    public async Task ARunThatIsNotListedYet_IsAskedForAgain()
    {
        var runs = new Runs(null);
        var asking = new BrowserRequestAuthorizer(new FixedSessionStore(Routine()), runs).AuthorizeAsync("session-1", "callback", FirstRun, new("job-2", "pod-2"));
        await Task.Delay(100);
        Assert.False(asking.IsCompleted);
        // The list still has the previous run, which had the same address.
        runs.Now = new("job-1", "pod-1");
        await Task.Delay(1200);
        Assert.False(asking.IsCompleted);
        runs.Now = new("job-2", "pod-2");

        Assert.Equal("job-2", (await asking)!.Run!.JobUid);
    }

    [Fact]
    public async Task ARunThatDoesNotSayWhichOneItIs_GetsNoBrowserAndTheReason()
    {
        var runs = new Runs(new("job-1", "pod-1"));
        var controller = Agent(null, new RecordingBrowserCluster(), runs, new MemoryLeaseStore());

        foreach (var answer in new[] { await controller.Start("session-1", default), await controller.Status("session-1", default), await controller.Stop("session-1", default) })
            Assert.Equal(BrowserStartException.RuntimeOutdated, Code(answer));
    }

    // Run A is authorized, and before its request goes on the address belongs to run B, which has a browser of its own.
    [PostgreSqlTheory]
    [InlineData("start")]
    [InlineData("status")]
    [InlineData("dialog")]
    [InlineData("stop")]
    public async Task ARequestOfThePreviousRunAtTheSameAddress_NeverReachesTheNextOnesBrowser(string action)
    {
        await using var db = await BrowserDatabase.CreateAsync();
        ScheduledRun a = new("job-1", "pod-1"), b = new("job-2", "pod-2");
        var runs = new Runs(a);
        var cluster = new DelayedBrowserCluster { Ready = true };
        var service = db.Service(cluster, runs);
        await service.EnsureAsync(new(Routine(), a), FirstRun);
        // The moment differs: a start is overtaken at the lock, the others after their own browser was found.
        var leases = action == "start" ? db.Leases : Overtaken(db.Leases, async () =>
        {
            runs.Now = b;
            await service.EnsureAsync(new(Routine(), b), FirstRun);
        });
        var controller = Agent(a, cluster, runs, leases, new PostgresBrowserSessionLock(db.Configuration));
        IActionResult answer;
        if (action == "start")
        {
            var held = await new PostgresBrowserSessionLock(db.Configuration).AcquireAsync("session-1");
            var waiting = controller.Start("session-1", default);
            await Task.Delay(200);
            Assert.False(waiting.IsCompleted);
            runs.Now = b;
            await held.DisposeAsync();
            answer = await waiting;
            Assert.Equal(BrowserStartException.NotCurrentRun, Code(answer));
            Assert.Equal((1, 0), (cluster.Creates, cluster.Deletes));
            Assert.True(a.Owns((await db.Leases.GetBySessionAsync("session-1"))!));
            return;
        }
        var asked = new List<string>();
        var runtime = RuntimeProofProxy.Make<IBrowserRuntimeClient>((_, args) =>
        {
            asked.Add((string)args![1]!);
            // As the browser that has the address now answers a request for another lease.
            return Task.FromException<BrowserDialogState?>(new HttpRequestException("", null, HttpStatusCode.Conflict));
        });
        answer = action switch
        {
            "status" => await controller.Status("session-1", default),
            "dialog" => await controller.Dialog("session-1", new(null, null, null), runtime, default),
            _ => await controller.Stop("session-1", default)
        };
        var now = (await db.Leases.GetBySessionAsync("session-1"))!;
        Assert.True(b.Owns(now));
        Assert.Equal(BrowserPhase.Running, now.Phase);
        Assert.Single(cluster.Pods);
        if (action == "status") Assert.NotEqual(BrowserPhase.Running, ((BrowserSummary)Assert.IsType<OkObjectResult>(answer).Value!).Phase);
        if (action != "dialog") return;
        Assert.IsType<ConflictResult>(answer);
        Assert.DoesNotContain(now.LeaseId, asked);
    }

    [PostgreSqlFact]
    public async Task ADeletedSession_CountsUntilItsBrowserIsGone_AndStartsNoOther()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        // A table of an earlier version, where the lease went with the session.
        await db.ExecAsync($"ALTER TABLE browser_leases ADD FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE; DELETE FROM {SchemaScript.TrackingTable}");
        await db.Leases.InitializeAsync();
        ScheduledRun run = new("job-1", "pod-1");
        var runs = new Runs(run);
        var cluster = new DelayedBrowserCluster { Ready = true };
        var one = Settings(("ConnectionStrings:Postgres", db.Configuration["ConnectionStrings:Postgres"]), ("Browser:Scheduled:MaxRunning", "1"));
        var service = Service(db.Leases, cluster, new RecordingArtifacts(), new PostgresBrowserSessionLock(one), configuration: one, pods: runs);
        await service.EnsureAsync(new(Routine(), run), FirstRun);
        cluster.Stuck = true;
        await service.StopAsync("session-1");
        await db.ExecAsync("DELETE FROM sessions WHERE id='session-1'");

        var refused = await Assert.ThrowsAsync<BrowserStartException>(() => service.EnsureAsync(new(Routine("s-1"), run), FirstRun));
        Assert.Equal(BrowserStartException.LimitReached, refused.Code);

        cluster.Stuck = false;
        await new BrowserReconcileService(one, db.Leases, new FixedSessionStore(Routine("s-1")), cluster, service,
            new PostgresBrowserSessionLock(one), runs, NullLogger<BrowserReconcileService>.Instance).ReconcileRunsAsync(default);
        Assert.Empty(await db.Leases.ListAsync());
        await service.EnsureAsync(new(Routine("s-1"), run), FirstRun);
        // The database refused this one while the session had to exist for its lease, and still does.
        Assert.False(await db.Leases.TryCreateAsync(BrowserLease.Pending("session-1", "late", [1])));
    }

    [Fact]
    public async Task ASessionIsDeleted_WithItsAgentStoppedBeforeItsBrowser()
    {
        await using var rig = await ScheduleClusterRig.Start();

        await rig.Service.DeleteSessionAsync("owner", "sid");

        Assert.Equal([true], rig.ScheduleGoneAtBrowserStop);
    }

    // The agent's requests as the hub gets them. A null run is an older runtime, which does not name one.
    private static BrowserController Agent(ScheduledRun? run, IBrowserClusterClient cluster, Runs runs, IBrowserLeaseStore leases, IBrowserSessionLock? sessionLock = null)
    {
        var http = new DefaultHttpContext();
        http.Connection.RemoteIpAddress = FirstRun;
        http.Request.Headers["X-Agent-Token"] = "callback";
        if (run is not null) (http.Request.Headers["X-Agent-Run"], http.Request.Headers["X-Agent-Pod"]) = (run.JobUid, run.PodUid);
        return new(new BrowserRequestAuthorizer(new FixedSessionStore(Routine()), runs),
            Service(leases, cluster, new RecordingArtifacts(), sessionLock, pods: runs)) { ControllerContext = new() { HttpContext = http } };
    }

    private static object? Code(IActionResult answer) =>
        Assert.IsType<ObjectResult>(answer).Value is { } value ? value.GetType().GetProperty("code")!.GetValue(value) : null;

    // The store, with something that happens right after the first lease was read.
    private static IBrowserLeaseStore Overtaken(IBrowserLeaseStore store, Func<Task> then)
    {
        var first = true;
        return RuntimeProofProxy.Make<IBrowserLeaseStore>((method, args) =>
        {
            if (!first || method.Name != nameof(IBrowserLeaseStore.GetBySessionAsync)) return method.Invoke(store, args);
            first = false;
            return ReadAsync();
            async Task<BrowserLease?> ReadAsync()
            {
                var lease = await store.GetBySessionAsync((string)args![0]!);
                await then();
                return lease;
            }
        });
    }

    [Fact]
    public void OnlyThePodOfTheOnlyListedRun_IsTheCaller()
    {
        var cron = Cron("job-1");
        V1Job[] jobs = [Job("job-1"), Job("old", finished: true), Job("by-hand")];
        V1Pod[] pods = [Pod("pod-1", "job-1", "10.0.0.8"), Pod("by-hand-pod", "by-hand", "10.0.0.9")];
        ScheduledRun? Find(V1CronJob c, V1Job[] j, V1Pod[] p, string address = "10.0.0.8", string token = "callback") =>
            KubernetesAgentPodIdentityResolver.Find(c, j, p, "session-1", IPAddress.Parse(address), token);

        Assert.Empty(Find(cron, jobs, pods)!.UploadGrants);
        jobs[0].Spec.Template = new() { Metadata = new() {
            Annotations = new Dictionary<string, string> { ["upload-grants"] = "first,second" }
        } };
        var run = Find(cron, jobs, pods)!;
        Assert.Equal(["first", "second"], run.UploadGrants);
        Assert.Equal(("job-1", "pod-1"), (run.JobUid, run.PodUid));
        Assert.Equal(new DateTime(2026, 1, 1, 14, 0, 0, DateTimeKind.Utc), run.EndsAt);
        // Owned by the CronJob as well, but never listed by it.
        Assert.Null(Find(cron, jobs, pods, "10.0.0.9"));
        Assert.Null(Find(cron, jobs, pods, token: "other"));
        // Two live Jobs or two pods: each request would match its own.
        Assert.Null(Find(Cron("job-1", "job-2"), [.. jobs, Job("job-2")], [.. pods, Pod("pod-2", "job-2", "10.0.0.7")]));
        Assert.Null(Find(cron, jobs, [.. pods, Pod("pod-1b", "job-1", "10.0.0.7")]));
        // The list lags behind the Job.
        Assert.Null(Find(cron, [Job("job-1", finished: true)], pods));
        Assert.Null(Find(cron, [Job("job-1", owner: "earlier-cron")], pods));
        // An earlier run's pod kept the address the current one has now.
        Assert.Equal("pod-1", Find(cron, jobs, [Pod("old-pod", "old", "10.0.0.8", "Succeeded"), .. pods])!.PodUid);
        pods[0].Metadata.DeletionTimestamp = DateTime.UtcNow;
        Assert.Null(Find(cron, jobs, pods));

        Assert.False(KubernetesAgentPodIdentityResolver.IsLive(cron, jobs, pods, run));
        pods[0].Metadata.DeletionTimestamp = null;
        Assert.True(KubernetesAgentPodIdentityResolver.IsLive(cron, jobs, pods, run));
        Assert.False(KubernetesAgentPodIdentityResolver.IsLive(cron, jobs, pods, run with { PodUid = "pod-0" }));
        Assert.False(KubernetesAgentPodIdentityResolver.IsLive(cron, [Job("job-1", finished: true)], pods, run));
    }

    private static V1CronJob Cron(params string[] listed) => new()
    {
        Metadata = new() { Uid = "cron" },
        Status = new() { Active = listed.Select(uid => new V1ObjectReference { Kind = "Job", Name = uid, Uid = uid }).ToList() }
    };

    private static V1Job Job(string uid, bool finished = false, string owner = "cron") => new()
    {
        Metadata = new() { Name = uid, Uid = uid, OwnerReferences = [new() { Kind = "CronJob", Uid = owner }] },
        Spec = new() { ActiveDeadlineSeconds = 6 * 3600 },
        Status = new()
        {
            StartTime = new DateTime(2026, 1, 1, 8, 0, 0, DateTimeKind.Utc),
            Conditions = finished ? [new() { Type = "Complete", Status = "True" }] : null
        }
    };

    private static V1Pod Pod(string uid, string job, string address, string phase = "Running") => new()
    {
        Metadata = new()
        {
            Uid = uid, OwnerReferences = [new() { Controller = true, Kind = "Job", Name = job, Uid = job }],
            Labels = new Dictionary<string, string> { ["agenthub.dev/session"] = "session-1", ["agenthub.dev/component"] = "agent" }
        },
        Spec = new() { Containers = [new() { Name = "agent", Env = [new() { Name = "AGENTHUB_CALLBACK_TOKEN", Value = "callback" }] }] },
        Status = new() { Phase = phase, PodIP = address }
    };

    private static IConfiguration Settings(params (string Key, string? Value)[] settings) => new ConfigurationBuilder()
        .AddInMemoryCollection(settings.ToDictionary(s => s.Key, s => s.Value)).Build();

    private static SessionRecord Routine(string id = "session-1", bool browser = true) => new()
    {
        Id = id, Owner = "owner", CallbackToken = "callback", AgentSessionId = "thread",
        Mode = SessionMode.Scheduled, Status = "Succeeded", ScheduledBrowser = browser
    };

    private sealed class Runs(ScheduledRun? now) : IAgentPodIdentityResolver
    {
        public ScheduledRun? Now = now;
        public bool Silent;
        public Func<Task>? WhileLooking;
        public Task<bool> IsLiveSessionPodAsync(string id, IPAddress ip, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<ScheduledRun?> FindRunAsync(string id, IPAddress ip, string token, CancellationToken ct = default) => Task.FromResult(Now);
        public async Task<bool> IsRunLiveAsync(string id, ScheduledRun run, CancellationToken ct = default)
        {
            if (Silent) throw new HttpRequestException("no answer");
            if (WhileLooking is { } look) await look();
            return Now is { } now && now.JobUid == run.JobUid && now.PodUid == run.PodUid;
        }
    }
}
