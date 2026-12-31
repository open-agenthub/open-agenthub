using System.Security.Claims;
using System.Text.Json;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// The "Needs you" inbox (#613): the owner sees the pending tool approvals of all their sessions
/// with the decisions, and nobody sees another owner's approvals.
/// </summary>
public class NeedsYouPostgresTests
{
    private sealed class OwnerOnly(ISessionStore store) : ISessionAccessService
    {
        public async Task<SessionAccessResult?> ResolveUserAsync(string principal, string sessionId, CancellationToken ct = default) =>
            await store.GetAsync(principal, sessionId, ct) is { } s ? new SessionAccessResult(s, SessionAccessLevel.Owner, null) : null;
        public Task<SessionAccessResult?> ResolveTokenAsync(string token, CancellationToken ct = default) =>
            Task.FromResult<SessionAccessResult?>(null);
    }

    private static NeedsYouController Controller(NeedsYouPostgresTestsWorld world, string user) =>
        new(world.Decisions, world.Permissions, world.Database.Sessions)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", user)], "test"))
                }
            }
        };

    private sealed record NeedsYouPostgresTestsWorld(PostgresPurgeDatabase Database, PermissionStore Permissions, DecisionRequestService Decisions);

    [PostgreSqlFact]
    public async Task TheOwnerSeesApprovalsOfEverySession_WithTheDecisions_AndNoOneElsesApprovals()
    {
        await using var database = await PostgresPurgeDatabase.CreateAsync();
        var permissions = new PermissionStore(database.Config);
        await permissions.InitializeAsync();
        var decisionStore = new PostgresDecisionRequestStore(database.Config);
        await decisionStore.InitializeAsync();
        foreach (var (id, owner) in new[] { ("s1", "alice"), ("s2", "alice"), ("b1", "bob") })
            await database.Sessions.UpsertAsync(new SessionRecord
            {
                Id = id, Owner = owner, Title = $"{id} title", Mode = SessionMode.Interactive, AgentSessionId = id, CallbackToken = $"t-{id}"
            });
        await permissions.CreateAsync(new PermissionRequest { Id = "p1", SessionId = "s1", Owner = "alice", Tool = "Bash", Summary = "ls" });
        await permissions.CreateAsync(new PermissionRequest { Id = "p2", SessionId = "s2", Owner = "alice", Tool = "mcp__x__y" });
        await permissions.CreateAsync(new PermissionRequest { Id = "p3", SessionId = "b1", Owner = "bob", Tool = "Bash" });
        await permissions.CreateAsync(new PermissionRequest { Id = "p4", SessionId = "s1", Owner = "alice", Tool = "Write" });
        await permissions.ResolveAsync("p4", "allow");
        // A row left behind by a session that no longer exists has nothing to approve for.
        await permissions.CreateAsync(new PermissionRequest { Id = "p5", SessionId = "gone", Owner = "alice", Tool = "Bash" });
        await decisionStore.CreateAsync(new DecisionRequest { Id = "d1", SessionId = "s2", Owner = "alice", Question = "Go?" });

        var decisions = new DecisionRequestService(decisionStore, database.Sessions, new OwnerOnly(database.Sessions), new SecretRequestFlowTests.Sessions(), [], []);
        var world = new NeedsYouPostgresTestsWorld(database, permissions, decisions);

        var alice = JsonSerializer.SerializeToElement(Assert.IsType<OkObjectResult>(await Controller(world, "alice").Get(CancellationToken.None)).Value);
        var approvals = alice.GetProperty("Approvals").EnumerateArray().ToList();
        Assert.Equal(["p1", "p2"], approvals.Select(a => a.GetProperty("Id").GetString()));
        Assert.Equal(("s1 title", "Bash command", "ls"), (approvals[0].GetProperty("SessionTitle").GetString(),
            approvals[0].GetProperty("Descriptor").GetString(), approvals[0].GetProperty("Summary").GetString()));
        Assert.Equal(["d1"], alice.GetProperty("Decisions").EnumerateArray().Select(d => d.GetProperty("Id").GetString()));

        var bob = JsonSerializer.SerializeToElement(Assert.IsType<OkObjectResult>(await Controller(world, "bob").Get(CancellationToken.None)).Value);
        Assert.Equal(["p3"], bob.GetProperty("Approvals").EnumerateArray().Select(a => a.GetProperty("Id").GetString()));
        Assert.Empty(bob.GetProperty("Decisions").EnumerateArray());
    }
}
