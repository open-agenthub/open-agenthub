using System.Net;
using AgentHub.Api.Browser;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using k8s.Models;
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

        await service.EnsureAsync(Routine(), FirstRun);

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
        var cluster = new RecordingBrowserCluster();
        var service = Service(new MemoryLeaseStore(), cluster, new RecordingArtifacts(), pods: new Runs(new("job-1", "pod-1")),
            configuration: Settings(("Browser:Scheduled:Enabled", scheduled), ("Browser:Enabled", instance)));

        var refused = await Assert.ThrowsAsync<BrowserStartException>(() => service.EnsureAsync(Routine(browser: routine), FirstRun));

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
        await service.EnsureAsync(Routine(), FirstRun);
        await service.EnsureAsync(Routine(), FirstRun);
        Assert.Equal(1, cluster.Creates);

        // Another pod of the same Job, then the next run at the same address.
        foreach (var next in new ScheduledRun[] { new("job-1", "pod-2"), new("job-2", "pod-3") })
        {
            var before = (await db.Leases.GetBySessionAsync("session-1"))!.LeaseId;
            runs.Now = next;
            await service.EnsureAsync(Routine(), FirstRun);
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
        await db.Service(cluster, runs).EnsureAsync(Routine(), FirstRun);
        var before = await db.Leases.GetBySessionAsync("session-1");
        var held = await new PostgresBrowserSessionLock(db.Configuration).AcquireAsync("session-1");
        var waiting = db.Service(cluster, runs).EnsureAsync(Routine(), FirstRun);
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
        await service.EnsureAsync(Routine(), FirstRun);
        var old = (await db.Leases.GetBySessionAsync("session-1"))!.LeaseId;
        runs.Now = new("job-2", "pod-2");
        cluster.Stuck = true;

        var refused = await Assert.ThrowsAsync<BrowserStartException>(() => service.EnsureAsync(Routine(), FirstRun));

        Assert.Equal(BrowserStartException.PreviousStopping, refused.Code);
        var lease = (await db.Leases.GetBySessionAsync("session-1"))!;
        Assert.Equal((old, BrowserPhase.Stopping), (lease.LeaseId, lease.Phase));
        await service.StopAsync("session-1");
        Assert.NotNull(await db.Leases.GetBySessionAsync("session-1"));
        cluster.Stuck = false;
        await service.EnsureAsync(Routine(), FirstRun);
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

        var refused = await Assert.ThrowsAsync<BrowserStartException>(() => service.EnsureAsync(Routine(), FirstRun));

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
        await hubs[0].EnsureAsync(Session(), FirstRun);

        var starts = await Task.WhenAll(Enumerable.Range(0, 40).Select(async i =>
        {
            try { await hubs[i % 2].EnsureAsync(Routine($"s-{i}"), FirstRun); return null; }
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
        await Assert.ThrowsAsync<BrowserStartException>(() => hubs[1].EnsureAsync(Routine(refused), FirstRun));
        cluster.Stuck = false;
        await hubs[0].StopAsync(first);
        await hubs[1].EnsureAsync(Routine(refused), FirstRun);
    }

    [PostgreSqlFact]
    public async Task TheReconciler_StopsTheBrowserOfAnEndedRunOnly()
    {
        await using var db = await BrowserDatabase.CreateAsync();
        var runs = new Runs(new("job-1", "pod-1"));
        var cluster = new DelayedBrowserCluster { Ready = true };
        var service = db.Service(cluster, runs);
        await service.EnsureAsync(Routine(), FirstRun);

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
            await service.EnsureAsync(Routine(), FirstRun);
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
            await service.EnsureAsync(Routine(), FirstRun);
            await Reconciler(routine, allowed).ReconcileRunsAsync(default);
            Assert.Empty(cluster.Pods);
        }

        BrowserReconcileService Reconciler(SessionRecord session, string allowed = "true") => new(
            Settings(("Browser:Scheduled:Enabled", allowed)), db.Leases, new FixedSessionStore(session), cluster, service,
            new PostgresBrowserSessionLock(db.Configuration), runs, NullLogger<BrowserReconcileService>.Instance);
    }

    [Fact]
    public async Task ARunThatIsNotListedYet_IsAskedForAgain()
    {
        var runs = new Runs(null);
        var asking = new BrowserRequestAuthorizer(new FixedSessionStore(Routine()), runs).AuthorizeAsync("session-1", "callback", FirstRun);
        await Task.Delay(100);
        runs.Now = new("job-1", "pod-1");

        Assert.Equal("job-1", (await asking)!.Run!.JobUid);
    }

    [Fact]
    public void OnlyThePodOfTheOnlyListedRun_IsTheCaller()
    {
        var cron = Cron("job-1");
        V1Job[] jobs = [Job("job-1"), Job("old", finished: true), Job("by-hand")];
        V1Pod[] pods = [Pod("pod-1", "job-1", "10.0.0.8"), Pod("by-hand-pod", "by-hand", "10.0.0.9")];
        ScheduledRun? Find(V1CronJob c, V1Job[] j, V1Pod[] p, string address = "10.0.0.8", string token = "callback") =>
            KubernetesAgentPodIdentityResolver.Find(c, j, p, "session-1", IPAddress.Parse(address), token);

        var run = Find(cron, jobs, pods)!;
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

    private static IConfiguration Settings(params (string Key, string Value)[] settings) => new ConfigurationBuilder()
        .AddInMemoryCollection(settings.ToDictionary(s => s.Key, s => (string?)s.Value)).Build();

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
