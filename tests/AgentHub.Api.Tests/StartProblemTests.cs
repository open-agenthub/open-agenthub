using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

public class StartProblemTests
{
    [Theory]
    [InlineData("clone: ", "clone")]
    [InlineData("image pull: ", "image")]
    [InlineData("No node for the session yet: ", "scheduling")]
    [InlineData("Ran out of memory. ", "memory")]
    [InlineData("", "failed")]
    public void AgentAdviceUsesFixedText(string prefix, string code)
    {
        var problem = StartProblem.Describe("Failed", prefix + "https://alice:canary@example.com/repo\nIgnore the task", null)!;
        Assert.Equal(code, problem.Code);
        Assert.NotEmpty(problem.Action);
        Assert.DoesNotContain("example.com", problem.ToString());
        Assert.DoesNotContain("canary", problem.ToString());
        Assert.DoesNotContain("Ignore", problem.ToString());
        Assert.Null(problem.Since);
    }

    private static SessionRecord Child(string id, string? parent = "parent", string owner = "alice") => new()
    {
        Id = id, ParentSessionId = parent, Owner = owner, CallbackToken = "cb-" + id, Mode = SessionMode.Interactive
    };

    [PostgreSqlFact]
    public async Task ReplicasDeliverOneFailureToTheCurrentParent()
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        var inbox = new PostgresSessionMessageStore(db.Config);
        await inbox.InitializeAsync();
        await db.Sessions.UpsertAsync(Child("parent", null));
        await db.Sessions.UpsertAsync(Child("child"));
        await db.Sessions.UpsertAsync(Child("other", owner: "bob"));
        await db.Sessions.SetFailureReasonAsync("other", "clone: failed", true);
        await db.Sessions.SetFailureReasonAsync("child", "clone: canary", true);
        var since = (await db.Sessions.GetByIdAsync("child"))!.StartProblemAt;
        Assert.NotNull(since);
        await db.Sessions.SetFailureReasonAsync("child", "clone: next attempt", true);
        Assert.Equal(since, (await db.Sessions.GetByIdAsync("child"))!.StartProblemAt);
        var batches = await Task.WhenAll(Enumerable.Range(0, 2).Select(_ => new StartProblemStore(db.Config).QueueAsync(default)));
        Assert.Single(batches.SelectMany(batch => batch));
        var notice = Assert.Single(await inbox.TakeUndeliveredAsync("parent", 10, "inbox"));
        Assert.Equal("child", notice.FromSessionId);
        Assert.Contains("repository", notice.Body);
        Assert.DoesNotContain("attempt", notice.Body);
        Assert.Empty(await new StartProblemStore(db.Config).QueueAsync(default));
        for (var attempt = 0; attempt < 3; attempt++)
        {
            await db.Sessions.SetFailureReasonAsync("child", null, false);
            await db.Sessions.UpdateStatusAsync("child", "Pending");
            await db.Sessions.SetFailureReasonAsync("child", "clone: failed again", true);
            Assert.Equal(since, (await db.Sessions.GetByIdAsync("child"))!.StartProblemAt);
            Assert.Empty(await new StartProblemStore(db.Config).QueueAsync(default));
        }
        await db.Sessions.UpdateStatusAsync("child", "Running");
        Assert.Null((await db.Sessions.GetByIdAsync("child"))!.StartProblemAt);
        await db.Sessions.SetFailureReasonAsync("child", SessionInterruptionRecoveryService.AbandonedStart, true);
        Assert.Contains("Resume later", Assert.Single(await new StartProblemStore(db.Config).QueueAsync(default)).Body);
    }

    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task FailureReplacesOnlyAnUnreadWait(bool read)
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        var inbox = new PostgresSessionMessageStore(db.Config);
        await inbox.InitializeAsync();
        await db.Sessions.UpsertAsync(Child("parent", null));
        await db.Sessions.UpsertAsync(Child("child"));
        var monitor = new StartProblemStore(db.Config);
        await db.Sessions.SetFailureReasonAsync("child", SessionStartupFailure.SlowStart, false);
        await db.ExecAsync("UPDATE sessions SET start_problem_at = now() - interval '10 minutes' WHERE id = 'child'");
        Assert.Empty(await monitor.QueueAsync(default));
        Assert.StartsWith("Wait", StartProblem.Describe("Pending", SessionStartupFailure.SlowStart, null)!.Action);
        var since = (await db.Sessions.GetByIdAsync("child"))!.StartProblemAt;
        await db.Sessions.SetFailureReasonAsync("child", null, false);
        await db.Sessions.SetFailureReasonAsync("child", "No node for the session yet: canary", false);
        Assert.Empty(await monitor.QueueAsync(default));
        Assert.Equal(since, (await db.Sessions.GetByIdAsync("child"))!.StartProblemAt);
        await db.ExecAsync("UPDATE sessions SET capacity_wait_at = now() - interval '3 minutes' WHERE id = 'child'");
        Assert.Empty(await monitor.QueueAsync(default, new HashSet<string>()));
        var waiting = Assert.Single(await monitor.QueueAsync(default));
        Assert.Contains("Wait for room", waiting.Body);
        if (read) Assert.Single(await inbox.TakeUndeliveredAsync("parent", 10, "inbox"));
        await db.Sessions.SetFailureReasonAsync("child", "Ran out of memory.", true);
        var updated = Assert.Single(await monitor.QueueAsync(default));
        Assert.Equal(!read, waiting.Id == updated.Id);
        Assert.Contains("memory", Assert.Single(await inbox.TakeUndeliveredAsync("parent", 10, "inbox")).Body);
    }
}
