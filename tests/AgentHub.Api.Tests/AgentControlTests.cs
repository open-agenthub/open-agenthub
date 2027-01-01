using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

public class AgentControlTests
{
    [PostgreSqlFact]
    public async Task ControlsFollowBothProjectSettingsAndCurrentOwnership()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var projects = new PostgresProjectStore(db.Configuration);
        await projects.InitializeAsync();
        var a = await projects.CreateAsync("owner", new("A", null));
        var b = await projects.CreateAsync("owner", new("B", null));
        Assert.True(a.AgentControls);
        var policy = new AgentControlPolicy(db.Sessions, projects);
        Task Add(string id, string? project, string? parent = null, string owner = "owner") =>
            db.Sessions.UpsertAsync(new SessionRecord { Id = id, Owner = owner, ProjectId = project,
                ParentSessionId = parent, Mode = SessionMode.Interactive, CallbackToken = "cb-" + id });
        await Add("agent", a.Id);
        await Add("peer", a.Id);
        await Add("child", b.Id, "agent");
        await Add("other", b.Id);
        await Add("foreign", null, owner: "bob");
        Task<SessionRecord> Target(string id) => policy.TargetAsync("owner", "agent", id, default);
        Assert.Equal("peer", (await Target("peer")).Id);
        Assert.Equal("child", (await Target("child")).Id);
        foreach (var id in new[] { "other", "agent", "foreign" })
            await Assert.ThrowsAsync<KeyNotFoundException>(() => Target(id));
        foreach (var project in new[] { a, b })
        {
            await projects.UpdateAsync("owner", project.Id, new(null, null, null, AgentControls: false));
            await projects.UpdateAsync("owner", project.Id, new(project.Name, null, null));
            await Assert.ThrowsAsync<InvalidOperationException>(() => Target("child"));
            await projects.UpdateAsync("owner", project.Id, new(null, null, null, AgentControls: true));
        }
    }

    [PostgreSqlFact]
    public async Task FailedAttemptsShareOneRollingLimitAcrossCallers()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await db.AddSessionAsync("owner", "target");
        await db.Sessions.UpdateStatusAsync("target", "Failed");
        var state = await new AgentControlStore(db.Configuration).ReadAsync("owner", "target", default);
        async Task<bool> Try(int n)
        {
            var store = new AgentControlStore(db.Configuration);
            var id = Guid.NewGuid();
            try
            {
                await store.ReserveAsync(id, "owner", null, null, "target", state, "resume", $"client {n}", "test", null, default);
                await store.FinishAsync(id, "failed", default);
                return true;
            }
            catch (InvalidOperationException e) when (e.Message.StartsWith("Three resume")) { return false; }
        }
        var results = await Task.WhenAll(Enumerable.Range(0, 6).Select(Try));
        Assert.Equal(3, results.Count(ok => ok));
    }

    [PostgreSqlFact]
    public async Task OnlyAnOwnerDecisionForThisPauseCanBeUsedOnce()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var decisions = new PostgresDecisionRequestStore(db.Configuration);
        await decisions.InitializeAsync();
        await db.AddSessionAsync("owner", "target");
        await db.AddSessionAsync("owner", "source");
        await db.Sessions.UpdateStatusAsync("target", "Paused");
        var store = new AgentControlStore(db.Configuration);
        var source = await store.ReadAsync("owner", "source", default);
        var pause = await store.ReadAsync("owner", "target", default);
        var binding = AgentControlStore.Binding("target", pause.Epoch, source.Epoch);
        Task Reserve(string decision, ControlState current) => store.ReserveAsync(Guid.NewGuid(), "owner", "source", source.Epoch,
            "target", current, "resume", "source", "test", decision, default);
        foreach (var id in new[] { "ordinary", "allow", "later" })
        {
            await decisions.CreateAsync(new DecisionRequest
            {
                Id = id, SessionId = "source", Owner = "owner", Question = "Resume?", Options = ["No", "Yes"],
                ResumeBinding = id == "ordinary" ? null : binding
            });
            if (id != "ordinary")
                Assert.Null(await decisions.ResolveAsync(id, new("answered", "Yes", 1, "other", "web")));
            Assert.NotNull(await decisions.ResolveAsync(id, new("answered", "Yes", 1, "owner", "web")));
        }
        await Assert.ThrowsAsync<InvalidOperationException>(() => Reserve("ordinary", pause));
        await Reserve("allow", pause);
        await Assert.ThrowsAsync<InvalidOperationException>(() => Reserve("allow", pause));
        await db.Sessions.UpdateStatusAsync("target", "Running");
        await db.Sessions.UpdateStatusAsync("target", "Paused");
        var later = await store.ReadAsync("owner", "target", default);
        await Assert.ThrowsAsync<InvalidOperationException>(() => Reserve("later", later));
    }
}
