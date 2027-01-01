using Microsoft.Extensions.Configuration;
using AgentHub.Api.Files;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

public class StartFilesTests
{
    private static readonly StartFileSpec File = new("data.txt", "text/plain", 5);

    [Fact]
    public void AStartedUploadCanFinishAfterThirtyMinutesButNeverAfterSixty()
    {
        var now = DateTime.UtcNow;
        var state = StartFiles.New([File], now);
        var upload = Guid.NewGuid();
        Assert.Null(state.Begin(0, upload, state.Deadline));
        state = state.Begin(0, upload, state.Deadline.AddSeconds(-5))!;
        Assert.False(state.Due(state.Deadline));
        Assert.True(state.Due(state.Deadline.AddMinutes(1)));
        for (var seconds = 0; seconds < 1800; seconds += 30)
            state = state.Renew(0, upload, state.Deadline.AddSeconds(seconds))!;
        Assert.True(state.Finish(0, upload, "ready", state.Deadline.AddSeconds(1799))!.Confirmed);
        Assert.Null(state.Finish(0, upload, "ready", state.Deadline.AddMinutes(30)));
    }

    [Fact]
    public void WaitingIsBoundedAndUsesTheFileLimits()
    {
        var limits = new SessionFileOptions { MaxMessageBytes = 9 };
        Assert.Null(StartFiles.Validate([File], limits, SessionFileStorageKind.Pod));
        Assert.NotNull(StartFiles.Validate([File, File], limits, SessionFileStorageKind.Pod));
        foreach (var name in new[] { "../photo.png", "a\nmessage.txt", "a\"b.txt" })
            Assert.NotNull(StartFiles.Validate([File with { Name = name }], limits, SessionFileStorageKind.S3));
    }

    [PostgreSqlFact]
    public async Task LostReleaseReplyCanReturnAMissingFileToTheOwnerUntilDelivery()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var state = StartFiles.New([File], DateTime.UtcNow) with
        {
            Files = [new(File, "ready")], Confirmed = true, Started = true, StartedLaunch = "previous"
        };
        await db.Sessions.UpsertAsync(new SessionRecord { Id = "s", Owner = "alice", CallbackToken = "fixture", StartFiles = state });
        await db.Sessions.BeginModelLaunchAsync("s", "fixture", "next");
        var store = new StartFileStore(db.Configuration);
        Task<StartFiles?> Ack(Guid revision, string? failed = null) => store.ChangeAsync("alice", "s",
            (s, now) => s.Acknowledge(revision, "next", failed, now), default, "fixture", "next");
        Assert.Equal("next", (await Ack(state.Revision))!.Released);
        Assert.True((await db.Sessions.GetByIdAsync("s"))!.StartFiles!.Due(DateTime.UtcNow.AddHours(3)));
        var missing = (await Ack(state.Revision, "ready"))!;
        Assert.True(missing.ReadFailed);
        Assert.Null(missing.Released);
        Assert.True(missing.Due(DateTime.UtcNow.AddHours(3)));
        var retry = await store.ChangeAsync("alice", "s", (s, now) => s.Retry(missing.Revision, now), default);
        Assert.Equal("next", (await Ack(retry!.Revision))!.Released);
        await store.ChangeAsync("alice", "s", (s, now) => s with { Deadline = now.AddMinutes(-1) }, default);
        Assert.Empty(await store.DueAsync(default));
        Assert.False((await db.Sessions.GetByIdAsync("s"))!.StartFiles!.CanExpire(DateTime.UtcNow.AddHours(3)));
        await db.Sessions.SetAgentWorkingAsync("s", "fixture", launch: "next", firstTurn: true);
        Assert.Empty(await store.DueAsync(default));
        Assert.Null(await Ack(retry.Revision, "ready"));
        Assert.False((await db.Sessions.GetByIdAsync("s"))!.StartFiles!.Due(DateTime.UtcNow.AddHours(3)));
    }

    [PostgreSqlFact]
    public async Task OwnerAndLaunchAreCheckedAgainAfterRestart()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var state = StartFiles.New([File], DateTime.UtcNow);
        await db.Sessions.UpsertAsync(new SessionRecord { Id = "s", Owner = "alice", CallbackToken = "fixture", StartFiles = state });
        var first = new StartFileStore(db.Configuration);
        var upload = Guid.NewGuid();
        await first.ChangeAsync("alice", "s", (s, now) => s.Begin(0, upload, now), default);
        await using var connection = new NpgsqlConnection(db.Configuration.GetConnectionString("Postgres"));
        await connection.OpenAsync();
        await using var change = new NpgsqlCommand("UPDATE sessions SET owner='bob', status='Paused' WHERE id='s'", connection);
        await change.ExecuteNonQueryAsync();
        var second = new StartFileStore(db.Configuration);
        Assert.Null(await first.ChangeAsync("alice", "s", (s, now) => s.Finish(0, upload, "old", now), default));
        Assert.NotNull((await db.Sessions.GetAsync("bob", "s"))!.StartFiles);
        await db.Sessions.BeginModelLaunchAsync("s", "fixture", "next");
        var ready = await second.ChangeAsync("bob", "s", (s, now) => s.Finish(0, upload, "file", now), default);
        Assert.NotNull(ready);
        var failed = await second.ChangeAsync("bob", "s",
            (s, now) => s.Acknowledge(ready.Revision, "next", "file", now), default, "fixture", "next");
        Assert.True(failed!.ReadFailed);
        Assert.Null(failed.Confirm(ready.Revision, DateTime.UtcNow));
        Assert.Null(failed.Confirm(failed.Revision, DateTime.UtcNow)!.Files[0].Id);
        Assert.True(failed.Retry(failed.Revision, DateTime.UtcNow)!.Confirmed);
        Assert.NotNull(failed.Begin(0, Guid.NewGuid(), DateTime.UtcNow));
    }
}
