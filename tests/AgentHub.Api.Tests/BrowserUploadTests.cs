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
        await db.ExecuteAsync("UPDATE browser_uploads SET created_at=now()-interval '31 minutes' WHERE state='sending'");
        Assert.Equal("sending", await first.StatusAsync(session, id, ct));
        await second.FinishAsync(session, id, "uploaded", ct);
        Assert.Equal("uploaded", await first.StatusAsync(session, id, ct));
        Assert.Null(await second.ClaimAsync(session, id, "lease", ct));
        var next = Assert.IsType<string>(await Begin());
        Assert.True(await first.DecideAsync("alice", next, false, ct));
        Assert.Null(await second.ClaimAsync(session, next, "lease", ct));
        Assert.Equal(0L, await db.ScalarAsync<long>("SELECT count(*) FROM browser_uploads WHERE manifest IS NOT NULL OR ticket IS NOT NULL"));
        var expired = Assert.IsType<string>(await Begin());
        await db.ExecuteAsync("UPDATE browser_uploads SET created_at=now()-interval '31 minutes' WHERE state='pending'");
        Assert.False(await first.DecideAsync("alice", expired, true, ct));
        Assert.Equal("expired", await second.StatusAsync(session, expired, ct));
        var abandoned = Assert.IsType<string>(await Begin());
        Assert.False(await second.BusyAsync(session, "replacement", ct));
        Assert.Equal("cancelled", await first.StatusAsync(session, abandoned, ct));
        var interrupted = Assert.IsType<string>(await Begin());
        Assert.True(await first.DecideAsync("alice", interrupted, true, ct));
        Assert.NotNull(await second.ClaimAsync(session, interrupted, "lease", ct));
        await db.ExecuteAsync("UPDATE browser_uploads SET sending_at=now()-interval '4 minutes' WHERE state='sending'");
        Assert.Equal("unconfirmed", await first.StatusAsync(session, interrupted, ct));
        var last = Assert.IsType<string>(await Begin());
        await leases.DeleteAsync("lease");
        Assert.False(await first.DecideAsync("alice", last, true, ct));
        Assert.Equal("page_changed", await second.StatusAsync(session, last, ct));
        await db.AddUserAsync("bob");
        await db.ExecuteAsync("UPDATE sessions SET owner='bob' WHERE id='s1'");
        Assert.Empty(await second.ListAsync("alice", "s1", ct));
        Assert.Empty(await first.ListAsync("bob", "s1", ct));
    }
}
