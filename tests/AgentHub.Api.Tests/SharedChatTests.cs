using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Persistence;
using Xunit;

namespace AgentHub.Api.Tests;

public class SharedChatTests
{
    private static SharedChatStore Store(PostgresSharingDatabase db, bool licensed = true) =>
        new(db.Configuration, new SessionAccessService(db.Shares, new FakeEnterpriseLicense(licensed)));

    [PostgreSqlFact]
    public async Task OnlyCurrentDirectPrivateGrantsCanUseAReceipt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var users = new UserDirectory(db.Configuration);
        var store = Store(db);
        var ct = CancellationToken.None;
        await db.AddSessionAsync("owner", "s");
        foreach (var name in new[] { "writer", "reader", "forum", "unlinked" })
        {
            await db.AddUserAsync(name);
            await db.Shares.UpsertDirectAsync("owner", "s", name, name == "reader" ? ShareRole.Viewer : ShareRole.Collaborator);
        }
        await users.SetTelegramLinkAsync("writer", "11", false);
        await users.SetTelegramLinkAsync("reader", "12", false);
        await users.SetTelegramLinkAsync("forum", "-13", true);
        async Task<SharedTarget> Target() => Assert.Single(await store.CandidatesAsync("s", "owner", ct));
        var target = await Target();
        Assert.True(await store.CurrentAsync(target, ct));
        Assert.False(await Store(db, false).CurrentAsync(target, ct));
        Assert.False(await store.SetAsync("reader", "s", true, ct));
        Assert.Equal(SharedMessages.All, Assert.Single(await db.Shares.ListSharedWithAsync("writer")).Messages);
        Assert.Equal(SharedMessages.None, Assert.Single(await db.Shares.ListSharedWithAsync("reader")).Messages);
        await store.RecordAsync(target, "123", "decision", ct);
        Assert.True((await Target()).Introduced);
        Assert.Equal("writer", Assert.Single(await store.ReceiptsAsync("decision", null, null, ct)).Target.Recipient);
        await users.SetTelegramLinkAsync("other", "11", false);
        Assert.False(await store.CurrentAsync(target, ct));
        await users.SetTelegramLinkAsync("writer", "11", false);
        Assert.False(await store.CurrentAsync(target, ct));
        target = await Target();
        Assert.True(await store.SetAsync("writer", "s", false, ct, target));
        Assert.Empty(await store.CandidatesAsync("s", "owner", ct));
        Assert.True(await store.SetAsync("writer", "s", true, ct));
        Assert.False(await store.CurrentAsync(target, ct));
        target = await Target();
        await db.Shares.UpsertDirectAsync("owner", "s", "writer", ShareRole.Viewer);
        await db.Shares.UpsertDirectAsync("owner", "s", "writer", ShareRole.Collaborator);
        Assert.False(await store.CurrentAsync(target, ct));
        target = await Target();
        await db.Shares.DeleteDirectAsync("owner", "s", "writer");
        await db.Shares.UpsertDirectAsync("owner", "s", "writer", ShareRole.Collaborator);
        await store.RecordAsync(target, "late", "decision", ct);
        Assert.Empty(await store.ReceiptsAsync("decision", null, null, ct));
        Assert.False(await store.CurrentAsync(target, ct));
        Assert.False((await Target()).Introduced);
    }

    [PostgreSqlFact]
    public async Task OnlyOneReplicaTakesTheQuestionAndOldRepliesCannotTakeTheNext()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var ct = CancellationToken.None;
        await db.AddSessionAsync("owner", "s");
        await db.AddUserAsync("writer");
        await db.Shares.UpsertDirectAsync("owner", "s", "writer", ShareRole.Collaborator);
        await new UserDirectory(db.Configuration).SetTelegramLinkAsync("writer", "11", false);
        var a = Store(db);
        var b = Store(db);
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        var target = Assert.Single(await a.CandidatesAsync("s", "owner", ct));
        await db.Sessions.BeginModelLaunchAsync("s", "callback-s", "launch-a");
        var key = Guid.NewGuid();
        await db.Sessions.AskAsync("s", key, ct);
        Assert.Null(await b.ForOwnerAsync("s", "owner", null, ct));
        Assert.Null((await a.ReplaceAsync(session, key, ct, new("launch-a", 1))).Next);
        key = Guid.NewGuid();
        await db.Sessions.AskAsync("s", key, ct);
        var first = (await a.ReplaceAsync(session, key, ct, new("launch-a", 1))).Next!.Value;
        await a.RecordAsync(target, "1", null, ct, first);
        await a.RecordOwnerAsync(first, "12", "2", ct);
        var copy = Assert.Single(await b.ReceiptsAsync(null, "11", "1", ct));
        Assert.Equal(first, await b.ForOwnerAsync("s", "owner", null, ct));
        var claim = Guid.NewGuid();
        var winners = await Task.WhenAll(a.ClaimAsync(first, "owner", null, claim, ct), b.ClaimAsync(first, "writer", copy, claim, ct));
        Assert.Single(winners, won => won);
        Assert.True(await a.BeginWriteAsync(first, claim, ct));
        await a.FinishAsync(first, claim, true, ct);
        Assert.Equal(winners[0] ? "owner" : "writer", (await b.QuestionAsync(first, ct))!.Actor);
        key = Guid.NewGuid();
        await db.Sessions.AskAsync("s", key, ct);
        var (old, next) = await b.ReplaceAsync(session, key, ct, new("launch-a", 2));
        Assert.Equal(first, old);
        await b.RecordAsync(target, "3", null, ct, next);
        Assert.Equal(first, await a.ForOwnerAsync("s", "owner", "12/2", ct));
        Assert.Equal(next, await a.ForOwnerAsync("s", "owner", null, ct));
        Assert.False(await a.ClaimAsync(first, "writer", copy, claim, ct));
        Assert.False(await a.ClaimAsync(next!.Value, "writer", copy, claim, ct));
        Assert.True(await a.OpenAsync(next.Value, ct));
        await b.ReplaceAsync(session, null, ct);
        Assert.False(await a.ClaimAsync(next.Value, "owner", null, claim, ct));
    }
}
