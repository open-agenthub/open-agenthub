using System.Reflection;
using AgentHub.Api.Browser;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Files;
using AgentHub.Api.Services;
using Xunit;
using static AgentHub.Api.Tests.SessionFileDeleteHttpPostgresTests;

namespace AgentHub.Api.Tests;

public class BrowserDownloadTests
{
    [PostgreSqlFact]
    public async Task OneFilePerClickAcrossReplicasAndLeaseChanges()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        foreach (var user in new[] { "alice", "bob", "carol" }) await db.AddUserAsync(user);
        await db.AddSessionAsync("alice", "s1");
        await db.Shares.UpsertDirectAsync("alice", "s1", "bob", ShareRole.Collaborator);
        await db.Shares.UpsertDirectAsync("alice", "s1", "carol", ShareRole.Viewer);
        var session = (await db.GetSessionAsync("alice", "s1"))!;
        var registry = new PostgresSessionFileRegistry(db.Configuration);
        var leases = new PostgresBrowserLeaseStore(db.Configuration);
        await leases.InitializeAsync();
        await registry.InitializeAsync();
        Assert.True(await leases.TryCreateAsync(new("s1", "lease", new byte[32], BrowserPhase.Running,
            "127.0.0.1", null, DateTime.UtcNow, DateTime.UtcNow)));
        var artifacts = new MemoryArtifacts();
        BrowserDownloads Hub() => new(db.Configuration, new SessionAccessService(db.Shares, new FakeEnterpriseLicense(true)),
            new SessionFileService(registry, artifacts, DispatchProxy.Create<IAgentFileClient, Unused>(),
                DispatchProxy.Create<ISessionService, Unused>(), new SessionFileOptions()),
            artifacts, DispatchProxy.Create<IBrowserRuntimeClient, Unused>(), new SessionFileOptions { MaxImageBytes = 12345 });
        var first = Hub();
        var second = Hub();
        async Task<string> Arm(string who) => (await first.BeginAsync(session, "lease", who, who != "alice", default))!;
        Task<bool> Send(BrowserDownloads hub, string id, string lease = "lease") =>
            hub.SaveAsync(session, lease, id, new("orders.csv", 3, "https://example.com", 1),
                new MemoryStream("a,b"u8.ToArray()), default);
        async Task<BrowserDownload> Status(string id) =>
            Assert.Single(await second.RecentAsync(session, null, id, default));

        await Task.WhenAll(first.BeginAsync(session, "lease", "alice", true, default, missed: true),
            second.BeginAsync(session, "lease", "alice", true, default, missed: true));
        Assert.Single(await first.RecentAsync(session, null, null, default), item => item.State == "missed");

        var large = await Arm("alice");
        await first.StartedAsync(session, "lease", large, new("photo.png", 0, "https://example.com", 0), default);
        await second.FailAsync(session, "lease", large, "not_armed", default);
        Assert.Equal("receiving", (await Status(large)).State);
        await second.FailAsync(session, "lease", large, "too_large", default);
        var rejected = await Status(large);
        Assert.Equal(12345L, rejected.LimitBytes);
        Assert.Equal("photo.png", rejected.Name);
        Assert.Equal("too_large", rejected.Reason);

        var one = await Arm("bob");
        Assert.Equal("armed", (await Status(one)).State);
        Assert.False(await Send(second, one, "old"));
        Assert.Single(await Task.WhenAll(Send(first, one), Send(second, one)), saved => saved);
        await first.FailAsync(session, "lease", one, "not_armed", default);
        var stored = await Status(one);
        Assert.Equal("complete", stored.State);
        Assert.Equal(1, stored.Discarded);
        Assert.Equal("orders.csv", stored.Name);
        Assert.NotNull(stored.FileId);
        Assert.False(await Send(first, one));
        Assert.Single(artifacts.Objects);
        var two = await Arm("alice");
        Assert.True(await Send(second, two));
        Assert.NotEqual(stored.FileId, (await Status(two)).FileId);
        Assert.Equal(2, artifacts.Objects.Count);
        Assert.All(artifacts.Objects.Values, item => Assert.Equal("a,b"u8.ToArray(), item.Bytes));

        Assert.False(await Send(first, await Arm("carol")));
        var pending = await Arm("bob");
        await db.Shares.DeleteDirectAsync("alice", "s1", "bob");
        Assert.False(await Send(second, pending));
        var stopped = await Arm("alice");
        await leases.SetStoppingAsync("lease");
        Assert.False(await Send(second, stopped));
        Assert.Equal("interrupted", (await Status(stopped)).State);
        Assert.Equal("complete", (await Status(one)).State);
        Assert.Equal(2, artifacts.Objects.Count);
    }
}
