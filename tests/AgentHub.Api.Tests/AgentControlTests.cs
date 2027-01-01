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
}
