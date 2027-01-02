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
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using System.Reflection;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Tool approvals apply the session's MCP sharing policy (docs/session-sharing.md): when the
/// agent asks, when somebody decides, and when the agent reads the decision.</summary>
public sealed class ApprovalSharingPolicyTests
{
    [Theory]
    [InlineData(AgentKind.Claude, "mcp__docs__search", null, "docs", null, "deny")]
    [InlineData(AgentKind.Claude, " mcp__docs__search ", null, "docs", null, "deny")]
    [InlineData(AgentKind.Claude, "mcp__ops_tools__run", null, "ops.tools", null, "deny")]
    [InlineData(AgentKind.Claude, "mcp__docs__search", null, null, "mcp__docs__search", "deny")]
    [InlineData(AgentKind.Codex, "mcp__ops_tools__run", null, "ops-tools", null, "deny")]
    [InlineData(AgentKind.OpenCode, "mcp__ops-tools__run", null, "ops-tools", null, "deny")]
    [InlineData(AgentKind.Claude, "mcp__agenthub_sessions__agent_inbox", null, "agenthub_sessions", null, "deny")]
    [InlineData(AgentKind.Claude, "ReadMcpResourceTool", "docs", "docs", null, "deny")]
    [InlineData(AgentKind.Codex, "read_mcp_resource", "docs", "docs", null, "deny")]
    [InlineData(AgentKind.OpenCode, "list_mcp_resources", "docs", "docs", null, "deny")]
    // No server named: the listing would contain the blocked one.
    [InlineData(AgentKind.Claude, "ListMcpResourcesTool", null, "docs", null, "deny")]
    [InlineData(AgentKind.Claude, "ReadMcpResourceTool", "wiki", "docs", null, "allow")]
    [InlineData(AgentKind.Claude, "mcp__wiki__search", null, "docs", null, "allow")]
    [InlineData(AgentKind.Claude, "mcp__docs__list", null, null, "mcp__docs__search", "allow")]
    [InlineData(AgentKind.Claude, "Bash", null, "docs", null, "allow")]
    public async Task Request_AnswersByPolicyBeforeAutoApprove(AgentKind agent, string tool, string? server,
        string? blockedServer, string? blockedTool, string decision)
    {
        var policy = new SessionMcpPolicy(blockedServer is null ? [] : [blockedServer], blockedTool is null ? [] : [blockedTool], DateTime.UtcNow);
        var result = await Internal(Session(agent, autoApprove: true), new Policies(() => policy), null!)
            .RequestPermission("s1", new(tool, null, Server: server), default);
        Assert.Equal(decision, Decision(result));
    }

    /// <summary>The names OpenCode's gate sends: it asks about a joined name once for each server it can belong to.</summary>
    [Theory]
    [InlineData("mcp__team__read", "team", null, "deny")]
    [InlineData("mcp__team__read", "te.am", null, "allow")]
    [InlineData("mcp__te_am__read", "te.am", null, "deny")]
    [InlineData("mcp__team__read", null, "mcp__team__read", "deny")]
    [InlineData("mcp__a__b_run", "a", null, "deny")]
    [InlineData("mcp__a_b__run", "a", null, "allow")]
    [InlineData("mcp__a_b__run", "a_b", null, "deny")]
    [InlineData("mcp__a__b_run", "a_b", null, "allow")]
    public async Task OpenCodeToolNames_GetOneAnswerFromEveryEndpoint(string tool, string? blockedServer, string? blockedTool, string decision)
    {
        var policy = new SessionMcpPolicy(blockedServer is null ? [] : [blockedServer], blockedTool is null ? [] : [blockedTool], DateTime.UtcNow);
        var controller = Internal(Session(AgentKind.OpenCode, autoApprove: true, mode: SessionMode.Autonomous), new Policies(() => policy), null!);
        using var input = JsonDocument.Parse("{}");
        // Without an entry in the allow list it leaves the answer to the approval, where auto-approve gives it.
        Assert.Equal(decision == "deny" ? "deny" : "ask", Decision(await controller.AgentPolicy("s1", new(tool, input.RootElement), default)));
        Assert.Equal(decision, Decision(await controller.McpPolicy("s1", new(tool, null), default)));
        Assert.Equal(decision, Decision(await controller.RequestPermission("s1", new(tool, null), default)));
    }

    [PostgreSqlFact]
    public async Task AnAlwaysAllow_StandsForItsOwnToolNameOnly()
    {
        await using var rig = await Rig.CreateAsync();
        foreach (var stored in new[] { "team_read", "mcp__a_b__run" }) await rig.Permissions.AddAlwaysAllowRuleAsync("s1", stored);
        Assert.Equal("allow", await rig.AskAsync("mcp__a_b__run"));
        Assert.False(await rig.Permissions.IsAlwaysAllowedAsync("s1", "mcp__a__b_run"));
        Assert.False(await rig.Permissions.IsAlwaysAllowedAsync("s1", "mcp__team__read"));
        foreach (var tool in new[] { "mcp__a__b_run", "mcp__team__read" }) Assert.NotEmpty(await rig.FileAsync(tool));
    }

    [Fact]
    public async Task Request_AnswersByPolicyBeforeTheSelfServiceTools()
    {
        var session = Session(mode: SessionMode.Autonomous);
        const string tool = "mcp__agenthub_sessions__agent_inbox";
        SessionMcpPolicy? policy = null;
        var controller = Internal(session, new Policies(() => policy), null!);
        Assert.Equal("allow", Decision(await controller.RequestPermission("s1", new(tool, null), default)));
        policy = new(["agenthub_sessions"], [], DateTime.UtcNow);
        Assert.Equal("deny", Decision(await controller.RequestPermission("s1", new(tool, null), default)));
    }

    [Fact]
    public async Task Request_WithAnUnreadablePolicyIsNotAnswered_AndOtherToolsDoNotReadIt()
    {
        var policies = new Policies(() => throw new InvalidOperationException("policy unavailable"));
        var controller = Internal(Session(autoApprove: true), policies, null!);
        await Assert.ThrowsAsync<InvalidOperationException>(() => controller.RequestPermission("s1", new("mcp__docs__search", null), default));
        Assert.Equal(1, policies.Reads);
        Assert.Equal("allow", Decision(await controller.RequestPermission("s1", new("Bash", "ls"), default)));
        Assert.Equal(1, policies.Reads);
    }

    [PostgreSqlFact]
    public async Task ALaterBlockWinsOverAnEarlierAlways()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.Permissions.AddAlwaysAllowRuleAsync("s1", "mcp__docs__search");
        Assert.Equal("allow", await rig.AskAsync("mcp__docs__search"));
        await rig.BlockAsync("docs");
        Assert.Equal("deny", await rig.AskAsync("mcp__docs__search"));
        await rig.BlockAsync();
        Assert.Equal("allow", await rig.AskAsync("mcp__docs__search"));
    }

    [PostgreSqlTheory]
    [InlineData("allow")]
    [InlineData("allowAlways")]
    public async Task DecidingInTheWebAppFollowsThePolicy(string decision)
    {
        await using var rig = await Rig.CreateAsync();
        var id = await rig.FileAsync("mcp__docs__search");
        await rig.BlockAsync("docs");

        Assert.Equal("deny", Decision(await rig.Web.DecidePermission("s1", id, new(decision), default)));

        Assert.Equal("deny", await rig.Permissions.GetDecisionAsync(id));
        Assert.False(await rig.Permissions.IsAlwaysAllowedAsync("s1", "mcp__docs__search"));
        Assert.Equal("deny", await rig.PollAsync(id));
    }

    [PostgreSqlFact]
    public async Task ReadingAnAllowFollowsThePolicyOfThatMoment()
    {
        await using var rig = await Rig.CreateAsync();
        foreach (var decision in new[] { "allow", "allowAlways" })
        {
            await rig.BlockAsync();
            var id = await rig.FileAsync("mcp__docs__" + decision);
            Assert.Equal("pending", await rig.PollAsync(id));
            Assert.Equal(decision, Decision(await rig.Web.DecidePermission("s1", id, new(decision), default)));
            Assert.Equal(decision, await rig.PollAsync(id));
            await rig.BlockAsync("docs");
            Assert.Equal("deny", await rig.PollAsync(id));
            // The hook that gives up at the same moment reads the decision from the expire call.
            Assert.Equal("deny", Decision(await rig.Agent.ExpirePermission("s1", id, default)));
        }
    }

    [PostgreSqlFact]
    public async Task AResourceRequestKeepsItsServerForTheLaterChecks()
    {
        await using var rig = await Rig.CreateAsync();
        var wiki = await rig.FileAsync("ReadMcpResourceTool", "wiki");
        var docs = await rig.FileAsync("ReadMcpResourceTool", "docs");
        await rig.BlockAsync("docs");
        Assert.Equal("allow", Decision(await rig.Web.DecidePermission("s1", wiki, new("allow"), default)));
        Assert.Equal("allow", await rig.PollAsync(wiki));
        Assert.Equal("deny", Decision(await rig.Web.DecidePermission("s1", docs, new("allow"), default)));
    }

    [PostgreSqlTheory]
    [InlineData("mcp__docs__search", null, null, "mcp__docs__search")]
    [InlineData("mcp__docs__search", null, "docs", null)]
    [InlineData("ReadMcpResourceTool", "docs", "docs", null)]
    public async Task AnAccountEmailRequestFollowsThePolicyOfItsTool(string tool, string? server, string? blockedServer, string? blockedTool)
    {
        await using var rig = await Rig.CreateAsync();
        async Task<string> File() => Json(await rig.Agent.RequestPermission("s1", new(tool, null, "account-email", server), default)).GetProperty("id").GetString()!;
        var decided = await File();
        Assert.Equal("allow", Decision(await rig.Web.DecidePermission("s1", decided, new("allow"), default)));
        Assert.Equal("allow", await rig.PollAsync(decided));
        var waiting = await File();

        await rig.Db.Shares.SetMcpPolicyAsync("alice", "s1", blockedServer is null ? [] : [blockedServer], blockedTool is null ? [] : [blockedTool]);

        Assert.Equal("deny", await rig.PollAsync(decided));
        Assert.Equal("deny", Decision(await rig.Web.DecidePermission("s1", waiting, new("allowAlways"), default)));
        Assert.Equal("deny", await rig.PollAsync(waiting));
    }

    [PostgreSqlFact]
    public async Task AnAccountEmailRequestForAResourceKeepsItsServer()
    {
        await using var rig = await Rig.CreateAsync();
        var id = Json(await rig.Agent.RequestPermission("s1", new("ReadMcpResourceTool", null, "account-email", "wiki"), default)).GetProperty("id").GetString()!;
        await rig.BlockAsync("docs");
        Assert.Equal("allow", Decision(await rig.Web.DecidePermission("s1", id, new("allow"), default)));
        Assert.Equal("allow", await rig.PollAsync(id));
    }

    [PostgreSqlFact]
    public async Task AnUnreadablePolicyNeverBecomesAnAllow()
    {
        await using var rig = await Rig.CreateAsync();
        var decided = await rig.FileAsync("mcp__docs__search");
        var open = await rig.FileAsync("mcp__docs__list");
        await rig.Web.DecidePermission("s1", decided, new("allow"), default);
        await rig.Db.ExecuteAsync("ALTER TABLE session_mcp_policies RENAME TO session_mcp_policies_away");

        await Assert.ThrowsAnyAsync<Exception>(() => rig.PollAsync(decided));
        await Assert.ThrowsAnyAsync<Exception>(() => rig.Agent.ExpirePermission("s1", decided, default));
        await Assert.ThrowsAnyAsync<Exception>(() => rig.Web.DecidePermission("s1", open, new("allow"), default));
        await Assert.ThrowsAnyAsync<Exception>(() => rig.AskAsync("mcp__docs__other"));
        Assert.Null(await rig.Permissions.GetDecisionAsync(open));
        // A refusal needs no policy.
        Assert.Equal("deny", Decision(await rig.Web.DecidePermission("s1", open, new("deny"), default)));
    }

    [PostgreSqlFact]
    public async Task SwitchingAutoApproveOnFollowsThePolicyForWaitingRequests()
    {
        await using var rig = await Rig.CreateAsync();
        var docs = await rig.FileAsync("mcp__docs__search");
        var bash = await rig.FileAsync("Bash");
        await rig.BlockAsync("docs");
        await rig.Web.Update("s1", new UpdateSessionRequest { AutoApprove = true }, default);
        Assert.Equal("deny", await rig.Permissions.GetDecisionAsync(docs));
        Assert.Equal("allow", await rig.Permissions.GetDecisionAsync(bash));
    }

    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task SignalAnswersFollowThePolicy(bool reaction)
    {
        await using var db = await PostgresPurgeDatabase.CreateAsync();
        await db.Sessions.UpsertAsync(Session());
        var policies = new Policies(() => new(["docs"], [], DateTime.UtcNow));
        var rig = await ChatSessionDeletionPostgresTests.SignalRig.CreateAsync(db, new ApprovalSharingPolicy(policies, db.Sessions));
        await rig.Permissions.CreateAsync(new() { Id = "req1", SessionId = "s1", Owner = "alice", Tool = "mcp__docs__search" });
        await rig.Permissions.SetPromptMessageAsync("req1", "signal", ChatSessionDeletionPostgresTests.SignalRig.Number, "777");

        await rig.DispatchAsync(reaction
            ? new { reaction = new { emoji = "👍", targetSentTimestamp = 777 } }
            : new { message = "always", quote = new { id = 777 } });

        Assert.Equal("deny", await rig.Permissions.GetDecisionAsync("req1"));
        Assert.False(await rig.Permissions.IsAlwaysAllowedAsync("s1", "mcp__docs__search"));
        Assert.Equal("⛔ Denied — mcp__docs__search", Assert.Single(rig.Sent));
    }

    /// <summary>The policy is an optional constructor argument, which a missing registration would
    /// leave out without an error.</summary>
    [Fact]
    public void TheHubRegistersThePolicyForTheRequestStore()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Join(root.FullName, "backend", "Program.cs"))) root = root.Parent;
        Assert.Contains("AddSingleton<AgentHub.Api.Permissions.ApprovalSharingPolicy>()",
            File.ReadAllText(Path.Join(root!.FullName, "backend", "Program.cs")));

        using var provider = new ServiceCollection()
            .AddSingleton<IConfiguration>(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
                { ["ConnectionStrings:Postgres"] = "Host=127.0.0.1;Port=1;Database=none" }).Build())
            .AddSingleton<ISessionMcpPolicyReader>(new Policies(() => null))
            .AddSingleton<ISessionStore>(new OneSession(Session()))
            .AddSingleton<ApprovalSharingPolicy>().AddSingleton<PermissionStore>().BuildServiceProvider();
        Assert.Same(provider.GetRequiredService<ApprovalSharingPolicy>(), typeof(PermissionStore)
            .GetField("_sharing", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(provider.GetRequiredService<PermissionStore>()));
    }

    // ------------------------------------------------------------------ fixtures

    private static SessionRecord Session(AgentKind agent = AgentKind.Claude, bool autoApprove = false,
        SessionMode mode = SessionMode.Interactive) => new()
    {
        Id = "s1", Owner = "alice", Title = "t", CallbackToken = "callback-token", Mode = mode, AutoApprove = autoApprove,
        Agent = agent, AuthMode = AgentAuthMode.ApiKey
    };

    private static string? Decision(IActionResult result) => Json(result).TryGetProperty("decision", out var value) ? value.GetString() : null;

    private static JsonElement Json(IActionResult result) =>
        JsonDocument.Parse(JsonSerializer.Serialize(Assert.IsType<OkObjectResult>(result).Value)).RootElement;

    private static InternalController Internal(SessionRecord session, ISessionMcpPolicyReader policies, PermissionStore permissions)
    {
        var controller = new InternalController(new OneSession(session), [], null!, permissions, [], [], policies, null!)
        { ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() } };
        controller.Request.Headers["X-Agent-Token"] = "callback-token";
        return controller;
    }

    private sealed class Policies(Func<SessionMcpPolicy?> policy) : ISessionMcpPolicyReader
    {
        public int Reads { get; private set; }

        public Task<SessionMcpPolicy?> GetMcpPolicyAsync(string sessionId, CancellationToken ct = default)
        {
            Reads++;
            return Task.FromResult(policy());
        }
    }

    [PostgreSqlFact]
    public async Task WebPermissionWaitsForTheOwnerEvenWhenSharedForWriting()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.Db.AddUserAsync("bob");
        await rig.Db.Shares.UpsertDirectAsync("alice", "s1", "bob", ShareRole.Collaborator);
        var id = await rig.FileAsync("Bash");
        var owner = rig.Web.HttpContext.User;
        rig.Web.HttpContext.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "bob")], "test"));
        Assert.IsType<NotFoundResult>(await rig.Web.PendingPermissions("s1", default));
        Assert.IsType<NotFoundResult>(await rig.Web.DecidePermission("s1", id, new("allowAlways"), default));
        Assert.Equal("pending", await rig.PollAsync(id));
        Assert.False(await rig.Permissions.IsAlwaysAllowedAsync("s1", "Bash"));
        rig.Web.HttpContext.User = owner;
        Assert.Equal("deny", Decision(await rig.Web.DecidePermission("s1", id, new("deny"), default)));
    }

    /// <summary>Both controllers over the real stores, policy included.</summary>
    private sealed class Rig : IAsyncDisposable
    {
        public required PostgresSharingDatabase Db { get; init; }
        public required PermissionStore Permissions { get; init; }
        public required InternalController Agent { get; init; }
        public required SessionsController Web { get; init; }

        public static async Task<Rig> CreateAsync()
        {
            var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
            await db.Sessions.UpsertAsync(Session());
            var permissions = new PermissionStore(db.Configuration, new ApprovalSharingPolicy(db.Shares, db.Sessions));
            await permissions.InitializeAsync();
            var service = DispatchProxy.Create<ISessionService, OneSessionService>();
            var web = new SessionsController(service, permissions, [])
            { ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() } };
            web.HttpContext.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "alice")], "test"));
            return new Rig { Db = db, Permissions = permissions, Agent = Internal(Session(), db.Shares, permissions), Web = web };
        }

        public Task BlockAsync(params string[] servers) => Db.Shares.SetMcpPolicyAsync("alice", "s1", servers, []);

        public async Task<string?> AskAsync(string tool) => Decision(await Agent.RequestPermission("s1", new(tool, null), default));

        public async Task<string> FileAsync(string tool, string? server = null) =>
            Json(await Agent.RequestPermission("s1", new(tool, null, Server: server), default)).GetProperty("id").GetString()!;

        public async Task<string?> PollAsync(string id) => Decision(await Agent.PermissionStatus("s1", id, default));

        public ValueTask DisposeAsync() => Db.DisposeAsync();
    }

    public class OneSessionService : DispatchProxy
    {
        private static readonly SessionInfo Info = new()
        { Id = "s1", Title = "t", Owner = "alice", Mode = SessionMode.Interactive, Phase = "Running" };

        protected override object? Invoke(MethodInfo? method, object?[]? args) => method!.Name switch
        {
            nameof(ISessionService.GetSessionAsync) => Task.FromResult<SessionInfo?>(Equals(args![0], Info.Owner) ? Info : null),
            nameof(ISessionService.UpdateSessionAsync) => Task.FromResult(Info),
            _ => throw new NotSupportedException(method.Name)
        };
    }

    private sealed class OneSession(SessionRecord session) : ISessionStore
    {
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task UpsertAsync(SessionRecord record, CancellationToken ct = default) => Task.CompletedTask;
        public Task<SessionRecord?> GetAsync(string owner, string id, CancellationToken ct = default) => Task.FromResult<SessionRecord?>(null);
        public Task<SessionRecord?> GetByCallbackTokenAsync(string token, CancellationToken ct = default) =>
            Task.FromResult(token == session.CallbackToken ? session : null);
        public Task<IReadOnlyList<SessionRecord>> ListAsync(string owner, CancellationToken ct = default) => Task.FromResult<IReadOnlyList<SessionRecord>>([]);
        public Task UpdateStatusAsync(string id, string status, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetQuestionPendingAsync(string id, bool pending, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetScrollbackAsync(string id, string text, CancellationToken ct = default) => Task.CompletedTask;
        public Task<string?> GetScrollbackAsync(string id, CancellationToken ct = default) => Task.FromResult<string?>(null);
        public Task DeleteAsync(string id, CancellationToken ct = default) => Task.CompletedTask;
    }
}
