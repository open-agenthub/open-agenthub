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
        Assert.True(Assert.Single(await db.Shares.ListSharedWithAsync("writer")).SendMessages);
        Assert.Null(Assert.Single(await db.Shares.ListSharedWithAsync("reader")).SendMessages);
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
}
