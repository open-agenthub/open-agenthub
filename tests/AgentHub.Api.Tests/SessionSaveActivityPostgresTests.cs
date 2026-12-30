using Xunit;

namespace AgentHub.Api.Tests;

public class SessionSaveActivityPostgresTests
{
    [PostgreSqlFact]
    public async Task TurnsExtendExpiry_AndUploadsDoNot()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("alice", "active");
        var store = database.Sessions;
        var before = (await store.GetAsync("alice", "active"))!;
        await store.RecordTurnAsync("active");
        var active = (await store.GetAsync("alice", "active"))!;
        Assert.NotNull(active.LastAgentActivityAt);
        Assert.True(active.LastActivityAt > before.LastActivityAt);
        await store.SetTranscriptAsync("active", "{}");
        var changed = (await store.GetAsync("alice", "active"))!;
        Assert.True(changed.LastAgentActivityAt >= active.LastAgentActivityAt);
        Assert.Equal(active.LastActivityAt, changed.LastActivityAt);
        await store.SetTranscriptAsync("active", "{}");
        Assert.Equal(changed.LastAgentActivityAt, (await store.GetAsync("alice", "active"))!.LastAgentActivityAt);
    }
}
