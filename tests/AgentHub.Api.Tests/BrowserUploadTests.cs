using AgentHub.Api.Browser;
using Xunit;

namespace AgentHub.Api.Tests;

public class BrowserUploadTests
{
    [PostgreSqlFact]
    public async Task TheOwnerApprovesOneSelectionAcrossReplicas()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddUserAsync("alice");
        await db.AddSessionAsync("alice", "s1");
        var session = (await db.GetSessionAsync("alice", "s1"))!;
        var leases = new PostgresBrowserLeaseStore(db.Configuration);
        await leases.InitializeAsync();
        Assert.True(await leases.TryCreateAsync(new("s1", "lease", new byte[32], BrowserPhase.Running,
            "127.0.0.1", null, DateTime.UtcNow, DateTime.UtcNow)));
        var first = new BrowserUploadStore(db.Configuration);
        var second = new BrowserUploadStore(db.Configuration);
        var target = new UploadTarget("client", "ticket", "https://example.com", [new("input.csv", 2, "digest", null)]);
        var ct = CancellationToken.None;
        Task<string?> Begin() => first.BeginAsync(session, "lease", target, "Reports", [new("input.csv", 2, null)], ct);
        var id = Assert.IsType<string>(await Begin());
        Assert.Null(await Begin());
        Assert.Empty(await second.ListAsync("bob", "s1", ct));
        Assert.False(await second.DecideAsync("bob", id, true, ct));
        Assert.Null(await first.ClaimAsync(session, id, "lease", ct));
        Assert.Equal(id, Assert.Single(await second.ListAsync("alice", null, ct)).Id);
        Assert.True(await second.DecideAsync("alice", id, true, ct));
        Assert.False(await first.DecideAsync("alice", id, false, ct));
        Assert.Null(await first.ClaimAsync(session, id, "different", ct));
        var claims = await Task.WhenAll(first.ClaimAsync(session, id, "lease", ct), second.ClaimAsync(session, id, "lease", ct));
        Assert.Equal("ticket", Assert.Single(claims.OfType<UploadTarget>()).Ticket);
        await second.FinishAsync(session, id, "uploaded", ct);
        Assert.Equal("uploaded", await first.StatusAsync(session, id, ct));
        Assert.Null(await second.ClaimAsync(session, id, "lease", ct));
        var next = Assert.IsType<string>(await Begin());
        Assert.True(await first.DecideAsync("alice", next, false, ct));
        Assert.Null(await second.ClaimAsync(session, next, "lease", ct));
        var last = Assert.IsType<string>(await Begin());
        await leases.DeleteAsync("lease");
        Assert.False(await first.DecideAsync("alice", last, true, ct));
        Assert.Equal("page_changed", await second.StatusAsync(session, last, ct));
    }
}
