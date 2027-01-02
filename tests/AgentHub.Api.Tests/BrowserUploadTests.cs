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

    [PostgreSqlFact]
    public async Task WebsiteConsentEndsAtRevocationOrLaunchChange()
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
        await db.AddUserAsync("bob");
        await db.ExecuteAsync("UPDATE sessions SET model_launch='first' WHERE id='s1'");
        async Task<string> Begin(string site = "https://example.com") => Assert.IsType<string>(
            await first.BeginAsync(session, "lease", target with { Site = site }, "Reports", [new("input.csv", 2, null)], ct));
        async Task<string> Allow()
        {
            var id = await Begin();
            Assert.True(Assert.Single(await second.ListAsync("alice", null, ct)).CanAllowSite);
            Assert.False(await second.AllowSiteAsync("bob", id, ct));
            Assert.True(await first.AllowSiteAsync("alice", id, ct));
            Assert.False(await second.AllowSiteAsync("alice", id, ct));
            Assert.NotNull(await second.ClaimAsync(session, id, "lease", ct));
            await first.FinishAsync(session, id, "uploaded", ct);
            Assert.False(Assert.Single(await second.ListAsync("alice", "s1", ct), row => row.Id == id).ByPermission);
            return Assert.Single(await second.SitesAsync("alice", "s1", ct)).Id;
        }
        var pending = await Begin();
        await db.ExecuteAsync("""
            INSERT INTO browser_upload_sites(id,session_id,owner,launch,site)
            VALUES ('other','s1','alice','first','https://example.com')
            """);
        Assert.False(await second.AllowSiteAsync("alice", pending, ct));
        Assert.Equal("pending", await first.StatusAsync(session, pending, ct));
        Assert.True(await first.RevokeAsync("alice", "other", ct));
        await first.CancelAsync(session, pending, ct);
        var grant = await Allow();
        Assert.Empty(await second.SitesAsync("bob", "s1", ct));
        foreach (var site in new[] { "https://example.com:8443", "https://a.example.com", "http://127.0.0.1" })
        {
            var other = await Begin(site);
            Assert.Equal("pending", await second.StatusAsync(session, other, ct));
            if (site.StartsWith("http://", StringComparison.Ordinal))
                Assert.False(await second.AllowSiteAsync("alice", other, ct));
            Assert.True(await first.DecideAsync("alice", other, false, ct));
        }
        var next = await Begin();
        Assert.Equal("approved", await second.StatusAsync(session, next, ct));
        Assert.Empty(await second.ListAsync("alice", null, ct));
        Assert.False(await second.RevokeAsync("bob", grant, ct));
        Assert.True(await second.RevokeAsync("alice", grant, ct));
        Assert.Null(await first.ClaimAsync(session, next, "lease", ct));
        Assert.Equal("cancelled", await first.StatusAsync(session, next, ct));
        await Allow();
        Assert.False(await second.RevokeAsync("alice", grant, ct));
        Assert.Null(await second.ClaimAsync(session, next, "lease", ct));
        var automatic = await Begin();
        var claims = await Task.WhenAll(first.ClaimAsync(session, automatic, "lease", ct),
            second.ClaimAsync(session, automatic, "lease", ct));
        Assert.Single(claims, claim => claim is not null);
        await first.FinishAsync(session, automatic, "uploaded", ct);
        var line = Assert.Single(await second.ListAsync("alice", "s1", ct), row => row.Id == automatic);
        Assert.True(line.ByPermission);
        Assert.Equal(target.Site, line.Site);
        Assert.Equal(new UploadItem("input.csv", 2, null), Assert.Single(line.Items));
        foreach (var change in new[] { "model_launch='next'", "mode='Autonomous'", "owner='bob'" })
        {
            var outstanding = await Begin();
            await db.ExecuteAsync($"UPDATE sessions SET {change} WHERE id='s1'");
            Assert.Empty(await first.SitesAsync("alice", "s1", ct));
            Assert.Empty(await first.SitesAsync("bob", "s1", ct));
            Assert.Null(await second.ClaimAsync(session, outstanding, "lease", ct));
            if (change == "owner='bob'") break;
            await db.ExecuteAsync("UPDATE sessions SET mode='Interactive' WHERE id='s1'");
            await Allow();
        }
    }
}
