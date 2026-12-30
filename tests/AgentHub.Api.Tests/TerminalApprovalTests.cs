using AgentHub.Api.Services;
using AgentHub.Api.Ee.Sharing;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

public class TerminalApprovalTests
{
    [PostgreSqlFact]
    public async Task SixteenLiveWaitsCanRenewAndExpiredPlacesAreReused()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await db.AddSessionAsync("alice", "s");
        var waits = Enumerable.Range(0, 17).Select(_ => Guid.NewGuid()).ToArray();
        foreach (var wait in waits) await db.Sessions.SetTerminalApprovalAsync("s", "alice", wait, true);
        await using var connection = new NpgsqlConnection(db.Configuration.GetConnectionString("Postgres"));
        await connection.OpenAsync();
        async Task<bool> Live(Guid wait)
        {
            await using var query = new NpgsqlCommand("SELECT coalesce((terminal_approvals->>@key)::timestamptz > now() + interval '10 seconds', false) FROM sessions WHERE id='s'", connection);
            query.Parameters.AddWithValue("key", wait.ToString("N"));
            return (bool)(await query.ExecuteScalarAsync())!;
        }
        Assert.False(await Live(waits[16]));
        await using var shorten = new NpgsqlCommand("UPDATE sessions SET terminal_approvals = terminal_approvals || jsonb_build_object(@first, now()+interval '8 seconds') WHERE id='s'", connection);
        shorten.Parameters.AddWithValue("first", waits[0].ToString("N"));
        await shorten.ExecuteNonQueryAsync();
        await db.Sessions.SetTerminalApprovalAsync("s", "alice", waits[0], true);
        Assert.True(await Live(waits[0]));
        shorten.CommandText = "UPDATE sessions SET terminal_approvals = terminal_approvals || jsonb_build_object(@first, now()) WHERE id='s'";
        await shorten.ExecuteNonQueryAsync();
        await db.Sessions.SetTerminalApprovalAsync("s", "alice", waits[16], true);
        Assert.True(await Live(waits[16]));
    }

    [PostgreSqlFact]
    public async Task OnlyMatchingWaitClosesAndAbandonedWaitExpires()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await db.AddSessionAsync("alice", "s");
        await db.AddUserAsync("bob");
        await db.Shares.UpsertDirectAsync("alice", "s", "bob", ShareRole.Collaborator);
        var first = Guid.NewGuid();
        var second = Guid.NewGuid();
        var store = db.Sessions;
        await store.SetTerminalApprovalAsync("s", "alice", first, true);
        await store.SetQuestionPendingAsync("s", false);
        var read = (await store.GetAsync("alice", "s"))!;
        Assert.True(read.NeedsAnswer);
        Assert.False(read.QuestionPending);
        await store.SetTerminalApprovalAsync("s", "alice", second, true);
        await store.SetTerminalApprovalAsync("s", "alice", first, false);
        var access = (await db.Shares.FindUserAccessAsync("bob", "s"))!;
        Assert.Equal("Approval waiting in the terminal", access.Session.DialogTitle);
        await store.SetTerminalApprovalAsync("s", "alice", second, false);
        await store.UpsertAsync(read);
        Assert.False((await store.GetAsync("alice", "s"))!.NeedsAnswer);
        await store.SetTerminalApprovalAsync("s", "alice", first, true);
        await using var connection = new NpgsqlConnection(db.Configuration.GetConnectionString("Postgres"));
        await connection.OpenAsync();
        await using var expire = new NpgsqlCommand("UPDATE sessions SET terminal_approvals=jsonb_build_object('expired',now()) WHERE id='s'", connection);
        await expire.ExecuteNonQueryAsync();
        Assert.False((await store.GetAsync("alice", "s"))!.NeedsAnswer);
        foreach (var phase in new[] { SessionStatus.Paused, SessionStatus.Failed, SessionStatus.Succeeded })
        {
            await store.SetTerminalApprovalAsync("s", "alice", first, true);
            Assert.True((await store.GetAsync("alice", "s"))!.TerminalApprovalPending);
            await store.UpdateStatusAsync("s", phase);
            Assert.False((await store.GetAsync("alice", "s"))!.TerminalApprovalPending);
            await store.SetTerminalApprovalAsync("s", "alice", first, true);
            await store.UpdateStatusAsync("s", SessionStatus.Running);
            Assert.False((await store.GetAsync("alice", "s"))!.TerminalApprovalPending);
        }
        await store.SetQuestionDialogAsync("s", true, "Choose");
        await store.SetTerminalApprovalAsync("s", "alice", second, true);
        await store.SetTerminalApprovalAsync("s", "alice", second, false);
        Assert.Equal("Choose", (await store.GetAsync("alice", "s"))!.DialogTitle);
        await store.SetTerminalApprovalAsync("s", "alice", first, true);
        await using var move = new NpgsqlCommand("UPDATE sessions SET owner='bob' WHERE id='s'", connection);
        await move.ExecuteNonQueryAsync();
        await store.SetTerminalApprovalAsync("s", "alice", first, true);
        Assert.False((await store.GetAsync("bob", "s"))!.TerminalApprovalPending);
        await store.DeleteAsync("s");
        await store.SetTerminalApprovalAsync("s", "bob", first, true);
        Assert.Null(await store.GetByIdAsync("s"));
    }
}
