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
/// The permission request lifecycle across both controllers: the agent hook side
/// (InternalController — requests stay pending without a messenger, always-allow
/// rules short-circuit) and the in-app side (SessionsController — list + decide).
/// </summary>
public class PermissionFlowControllerTests
{
    [Theory]
    [InlineData(SessionMode.Interactive, true)]
    [InlineData(SessionMode.Autonomous, false)]
    [InlineData(SessionMode.Scheduled, false)]
    public async Task AccountEmailPrivacy_IsNeverAutoAllowed(SessionMode mode, bool autoApprove)
    {
        var result = await Internal(null!, mode, autoApprove).RequestPermission("session-1",
            new InternalController.PermissionBody("Bash", null, "account-email"), CancellationToken.None);
        Assert.Equal("deny", Json(result).GetProperty("decision").GetString());
    }

    /// <summary>Claude Code 2.1.320 stopped asking before a command sends the account email, so
    /// an interactive session asks the person here instead; neither an earlier "always" for Bash
    /// covers it nor does "always" on it allow every later Bash command.</summary>
    [PostgreSqlFact]
    public async Task AccountEmailPrivacy_AsksThePersonUnderItsOwnRule()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        await database.Store.AddAlwaysAllowRuleAsync("session-1", "Bash");
        var internalController = Internal(database.Store);

        var created = await internalController.RequestPermission("session-1",
            new InternalController.PermissionBody("Bash", "{\"command\":\"curl --data [account email]\"}", "account-email"), CancellationToken.None);
        var reqId = Json(created).GetProperty("id").GetString()!;
        var pending = Assert.Single(await database.Store.GetPendingRequestsAsync("session-1"));
        Assert.Equal("Bash (account email)", pending.Tool);
        Assert.Equal("Sends the signed-in account's email address", pending.Summary);

        await Sessions(database.Store).DecidePermission("session-1", reqId,
            new SessionsController.PermissionDecisionBody("allowAlways"), CancellationToken.None);
        var next = await internalController.RequestPermission("session-1",
            new InternalController.PermissionBody("Bash", null, "account-email"), CancellationToken.None);
        Assert.Equal("allow", Json(next).GetProperty("decision").GetString());

        await using var fresh = await PostgresPermissionDatabase.CreateAsync();
        await Sessions(fresh.Store).DecidePermission("session-1", Json(await Internal(fresh.Store).RequestPermission("session-1",
            new InternalController.PermissionBody("Bash", null, "account-email"), CancellationToken.None)).GetProperty("id").GetString()!,
            new SessionsController.PermissionDecisionBody("allowAlways"), CancellationToken.None);
        var plain = await Internal(fresh.Store).RequestPermission("session-1",
            new InternalController.PermissionBody("Bash", null), CancellationToken.None);
        Assert.False(Json(plain).TryGetProperty("decision", out _));
    }

    /// <summary>#504: an unattended Claude session reaches /permission for every MCP tool its
    /// --allowedTools does not cover. Nobody answers there, so a self-service built-in is allowed;
    /// an interactive session still asks the person.</summary>
    [Theory]
    [InlineData(SessionMode.Autonomous, "mcp__agenthub_sessions__agent_inbox", "allow")]
    [InlineData(SessionMode.Scheduled, "mcp__agenthub_sessions__container_stop", "allow")]
    public async Task RequestPermission_AllowsSelfServiceBuiltInsInUnattendedSessions(SessionMode mode, string tool, string decision)
    {
        var result = await Internal(null!, mode).RequestPermission("session-1",
            new InternalController.PermissionBody(tool, null), CancellationToken.None);
        Assert.Equal(decision, Json(result).GetProperty("decision").GetString());
    }

    [PostgreSqlFact]
    public async Task RequestPermission_StaysPendingWithoutMessengerTarget()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        var controller = Internal(database.Store);

        var result = await controller.RequestPermission("session-1", new InternalController.PermissionBody("Bash", null), CancellationToken.None);

        // No notifier posted, yet the request is held for the in-app approval UI.
        var id = Json(result).GetProperty("id").GetString();
        Assert.False(string.IsNullOrEmpty(id));
        var pending = await database.Store.GetPendingRequestsAsync("session-1");
        Assert.Equal(id, Assert.Single(pending).Id);
    }

    // #835: the hook repeats a request whose answer it lost, with the nonce of its run. The person
    // must see one approval, and nothing else may reach the decision made about it.
    [PostgreSqlFact]
    public async Task RequestPermission_OnlyARepetitionKeepsTheRequest()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        var controller = Internal(database.Store);
        async Task<string> Ask(string? nonce, string tool = "Bash", string input = "ls") => Json(await controller.RequestPermission("session-1",
            new InternalController.PermissionBody(tool, input, Nonce: nonce), CancellationToken.None)).GetProperty("id").GetString()!;

        var first = await Ask("run-1");
        Assert.Equal(first, await Ask("run-1"));
        Assert.Single(await database.Store.GetPendingRequestsAsync("session-1"));

        // Decided while the answer was lost: the repetition of that run still reads its own decision.
        await database.Store.ResolveAsync(first, "allow", "session-1");
        Assert.Equal(first, await Ask("run-1"));

        // A one-time "allow" covers no other run, not even of the same call, and no other action.
        foreach (var id in new[] { await Ask("run-2"), await Ask("run-1", input: "rm -rf build"), await Ask("run-1", tool: "Write"), await Ask(null), await Ask(null) })
        {
            Assert.NotEqual(first, id);
            Assert.Null(await database.Store.GetDecisionAsync(id));
        }
        Assert.Equal(5, (await database.Store.GetPendingRequestsAsync("session-1")).Count);
        Assert.NotEqual(PermissionRequest.IdFor("session-1", "run-1", "Bash", "ls"), PermissionRequest.IdFor("session-2", "run-1", "Bash", "ls"));
        // An allow for one MCP server's resources is none for another server's.
        Assert.NotEqual(await AskResource("docs"), await AskResource("wiki"));
        Assert.Equal(await AskResource("docs"), await AskResource("docs"));
        async Task<string> AskResource(string server) => Json(await controller.RequestPermission("session-1",
            new InternalController.PermissionBody("ReadMcpResourceTool", "ls", Server: server, Nonce: "run-1"), CancellationToken.None)).GetProperty("id").GetString()!;
    }

    // #1089: the question was open in the agent's screen while the hub was away. The hook closes it, and the same
    // call is made again; the person who allowed it must not be asked twice.
    [PostgreSqlFact]
    public async Task ALateAllow_AnswersTheSameCallOnce()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        var hash = new string('a', 64);
        async Task<JsonElement> Ask(string nonce, string? input = null, string launch = "start-1", string tool = "Bash", SessionMode mode = SessionMode.Interactive)
        {
            var controller = Internal(database.Store, mode);
            controller.Request.Headers["X-Agent-Launch"] = launch;
            return Json(await controller.RequestPermission("session-1",
                new InternalController.PermissionBody(tool, "ls", Nonce: nonce, InputHash: input ?? hash), CancellationToken.None));
        }
        async Task<bool> Offer(string id, string launch = "start-1")
        {
            var controller = Internal(database.Store);
            controller.Request.Headers["X-Agent-Launch"] = launch;
            return Json(await controller.OfferRepeat("session-1", id, CancellationToken.None)).GetProperty("repeat").GetBoolean();
        }
        async Task<string> Allowed(string nonce)
        {
            var id = (await Ask(nonce)).GetProperty("id").GetString()!;
            Assert.False(await Offer(id));
            Assert.Equal("allow", (await database.Store.ResolveAsync(id, "allow", "session-1", by: "owner"))!.Decision);
            return id;
        }
        static bool IsAllowed(JsonElement answer) => answer.TryGetProperty("decision", out var d) && d.GetString() == "allow";

        var first = await Allowed("run-1");
        // Not before the hook has closed the question, and not from another start of the pod.
        Assert.False(IsAllowed(await Ask("run-2")));
        Assert.False(await Offer(first, "start-2"));
        Assert.True(await Offer(first));
        Assert.False(await Offer(first));
        // No other input, tool, start or mode.
        Assert.False(IsAllowed(await Ask("run-3", input: new string('b', 64))));
        Assert.False(IsAllowed(await Ask("run-4", tool: "Write")));
        Assert.False(IsAllowed(await Ask("run-5", launch: "start-2")));
        Assert.False(IsAllowed(await Ask("run-6", mode: SessionMode.Autonomous)));
        // Once. The call that used it may repeat its request, whose answer can be lost.
        Assert.True(IsAllowed(await Ask("run-7")));
        Assert.True(IsAllowed(await Ask("run-7")));
        Assert.False(IsAllowed(await Ask("run-8")));
    }

    [PostgreSqlFact]
    public async Task ALateAllow_IsUsedByOneOfManyCalls_AndALaterNoTakesItBack()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        var session = new SessionRecord { Id = "session-1", Owner = "owner", CallbackToken = "t", Mode = SessionMode.Interactive };
        PermissionRequest Call(string id) => new() { Id = id, SessionId = "session-1", Owner = "owner", Tool = "Bash", InputHash = "h", Launch = "start-1" };
        async Task Offered(string id)
        {
            await database.Store.CreateAsync(Call(id));
            await database.Store.ResolveAsync(id, "allow", "session-1", by: "owner");
            Assert.True(await database.Store.OfferRepeatAsync(id, session, "start-1"));
        }

        await Offered("one");
        var taken = await Task.WhenAll(Enumerable.Range(0, 30).Select(i => database.Store.TakeRepeatAsync(Call($"call-{i}"), SessionMode.Interactive)));
        Assert.Single(taken, used => used);

        await Offered("two");
        await database.Store.CreateAsync(Call("other"));
        await database.Store.ResolveAsync("other", "deny", "session-1", by: "owner");
        Assert.False(await database.Store.TakeRepeatAsync(Call("after-no"), SessionMode.Interactive));

        // Also a "no" between the "yes" and the offer, and switching auto-approve off.
        foreach (var takeBack in new Func<Task>[]
        {
            async () => { await database.Store.CreateAsync(Call("no")); await database.Store.ResolveAsync("no", "deny", "session-1", by: "owner"); },
            async () => await Sessions(database.Store).Update("session-1", new UpdateSessionRequest { AutoApprove = false }, CancellationToken.None)
        })
        {
            var id = Guid.NewGuid().ToString("N");
            await database.Store.CreateAsync(Call(id));
            await database.Store.ResolveAsync(id, "allow", "session-1", by: "owner");
            await takeBack();
            Assert.False(await database.Store.OfferRepeatAsync(id, session, "start-1"));
        }
        await Offered("switched-off");
        await Sessions(database.Store).Update("session-1", new UpdateSessionRequest { AutoApprove = false }, CancellationToken.None);
        Assert.False(await database.Store.TakeRepeatAsync(Call("after-off"), SessionMode.Interactive));

        // The hook that offered it has to end, because the person refused the call in the session.
        await Offered("taken-back");
        await Offered("kept");
        Assert.Equal("allow", Json(await Internal(database.Store).ExpirePermission("session-1", "taken-back", CancellationToken.None, true)).GetProperty("decision").GetString());
        Assert.True(await database.Store.TakeRepeatAsync(Call("uses-kept"), SessionMode.Interactive));
        Assert.False(await database.Store.TakeRepeatAsync(Call("finds-none"), SessionMode.Interactive));

        // An old "yes" cannot be made new: the ten minutes count from the decision.
        await database.Store.CreateAsync(Call("old"));
        await database.Store.ResolveAsync("old", "allow", "session-1", by: "owner");
        await database.ExecuteSqlAsync("UPDATE permission_requests SET decided_at = now() - interval '11 minutes' WHERE id='old'");
        Assert.False(await database.Store.OfferRepeatAsync("old", session, "start-1"));
        await Offered("nine");
        await database.ExecuteSqlAsync("UPDATE permission_requests SET repeat_until = now() - interval '1 second' WHERE id='nine'");
        Assert.False(await database.Store.TakeRepeatAsync(Call("too-late"), SessionMode.Interactive));

        // After a handover the session has another owner.
        await Offered("three");
        Assert.False(await database.Store.TakeRepeatAsync(new() { Id = "x", SessionId = "session-1", Owner = "somebody-else", Tool = "Bash", InputHash = "h", Launch = "start-1" }, SessionMode.Interactive));
        Assert.True(await database.Store.TakeRepeatAsync(Call("same-owner"), SessionMode.Interactive));

        // Neither a refused nor an expired request can be offered.
        foreach (var decision in new[] { "deny", "expired" })
        {
            await database.Store.CreateAsync(Call(decision));
            await database.Store.ResolveAsync(decision, decision, "session-1");
            Assert.False(await database.Store.OfferRepeatAsync(decision, session, "start-1"));
        }
    }

    // #1095: the call is gone, so its request is taken back. An answer that came first stays one.
    [PostgreSqlFact]
    public async Task AnInterruptedCall_TakesBackItsPendingRequestOnly()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        var controller = Internal(database.Store);
        async Task<string> Ask(string nonce) => Json(await controller.RequestPermission("session-1",
            new InternalController.PermissionBody("Bash", "ls", Nonce: nonce), CancellationToken.None)).GetProperty("id").GetString()!;
        async Task<string?> Interrupt(string id) => Json(await controller.ExpirePermission("session-1", id, CancellationToken.None, interrupted: true)).GetProperty("decision").GetString();

        var (main, background, answered, always) = (await Ask("1"), await Ask("2"), await Ask("3"), await Ask("4"));
        await database.Store.ResolveAsync(answered, "deny", "session-1", by: "owner");
        Assert.Equal("expired", await Interrupt(main));
        Assert.Equal("deny", await Interrupt(answered));
        Assert.Equal([background, always], (await database.Store.GetPendingRequestsAsync("session-1")).Select(r => r.Id));
        // Too late to answer, also with "always": no rule is left behind.
        Assert.Equal("expired", await Interrupt(always));
        Assert.Null(await database.Store.ResolveAsync(always, "allowAlways", "session-1", by: "owner"));
        Assert.False(await database.Store.IsAlwaysAllowedAsync("session-1", "Bash"));
        // The message in a chat changes at once. The page and the Inbox read the open requests every few seconds.
        var chat = new RecordingPromptEditor();
        var relayed = await Ask("5");
        await database.Store.SetPromptMessageAsync(relayed, chat.Platform, "chat-1", "message-1");
        await Internal(database.Store, editor: chat).ExpirePermission("session-1", relayed, CancellationToken.None, interrupted: true);
        Assert.Equal([relayed], chat.Expired);
        Assert.DoesNotContain(await database.Store.ListPendingForOwnerAsync("alice"), entry => entry.Request.Id == relayed);
        // A request of another session is out of reach.
        await database.Store.CreateAsync(new() { Id = "foreign", SessionId = "session-2", Owner = "somebody", Tool = "Bash" });
        await Interrupt("foreign");
        Assert.Null(await database.Store.GetDecisionAsync("foreign"));
    }

    [PostgreSqlFact]
    public async Task RequestPermission_AllowAlwaysRuleShortCircuits()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        await database.Store.AddAlwaysAllowRuleAsync("session-1", "Bash");
        var controller = Internal(database.Store);

        var result = await controller.RequestPermission("session-1", new InternalController.PermissionBody("Bash", null), CancellationToken.None);

        Assert.Equal("allow", Json(result).GetProperty("decision").GetString());
        Assert.Empty(await database.Store.GetPendingRequestsAsync("session-1"));
    }

    [PostgreSqlFact]
    public async Task DecidePermission_ResolvesPendingRequest()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        var internalController = Internal(database.Store);
        var created = await internalController.RequestPermission("session-1", new InternalController.PermissionBody("Bash", null), CancellationToken.None);
        var reqId = Json(created).GetProperty("id").GetString()!;
        var controller = Sessions(database.Store);

        var decided = await controller.DecidePermission("session-1", reqId,
            new SessionsController.PermissionDecisionBody("allow"), CancellationToken.None);

        Assert.Equal("allow", Json(decided).GetProperty("decision").GetString());
        Assert.Equal("allow", await database.Store.GetDecisionAsync(reqId));

        // Deciding again reports the final state instead of flipping it.
        var again = await controller.DecidePermission("session-1", reqId,
            new SessionsController.PermissionDecisionBody("deny"), CancellationToken.None);
        var conflict = Assert.IsType<ConflictObjectResult>(again);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(conflict.Value));
        Assert.Equal("allow", doc.RootElement.GetProperty("decision").GetString());
    }

    [PostgreSqlFact]
    public async Task DecidePermission_AllowAlwaysSilencesTheNextRequest()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        var internalController = Internal(database.Store);
        var created = await internalController.RequestPermission("session-1", new InternalController.PermissionBody("Bash", null), CancellationToken.None);
        var reqId = Json(created).GetProperty("id").GetString()!;

        await Sessions(database.Store).DecidePermission("session-1", reqId,
            new SessionsController.PermissionDecisionBody("allowAlways"), CancellationToken.None);

        var next = await internalController.RequestPermission("session-1", new InternalController.PermissionBody("Bash", null), CancellationToken.None);
        Assert.Equal("allow", Json(next).GetProperty("decision").GetString());
    }

    [PostgreSqlFact]
    public async Task DecidePermission_ValidatesInputAndOwnership()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        var controller = Sessions(database.Store);

        Assert.IsType<BadRequestObjectResult>(await controller.DecidePermission("session-1", "whatever",
            new SessionsController.PermissionDecisionBody("expired"), CancellationToken.None));
        Assert.IsType<NotFoundResult>(await controller.DecidePermission("session-1", "unknown-id",
            new SessionsController.PermissionDecisionBody("allow"), CancellationToken.None));
        Assert.IsType<NotFoundResult>(await controller.DecidePermission("not-mine", "whatever",
            new SessionsController.PermissionDecisionBody("allow"), CancellationToken.None));
    }

    [PostgreSqlFact]
    public async Task PendingPermissions_ListsOnlyTheOwnedSession()
    {
        await using var database = await PostgresPermissionDatabase.CreateAsync();
        var internalController = Internal(database.Store);
        await internalController.RequestPermission("session-1", new InternalController.PermissionBody("Bash", null), CancellationToken.None);
        var controller = Sessions(database.Store);

        var list = Json(await controller.PendingPermissions("session-1", CancellationToken.None));
        Assert.Equal(1, list.GetArrayLength());
        Assert.Equal("Bash", list[0].GetProperty("tool").GetString());

        Assert.IsType<NotFoundResult>(await controller.PendingPermissions("not-mine", CancellationToken.None));
    }

    // ------------------------------------------------------------------ fixtures

    private static JsonElement Json(IActionResult result)
    {
        var ok = Assert.IsType<OkObjectResult>(result);
        return JsonDocument.Parse(JsonSerializer.Serialize(ok.Value)).RootElement;
    }

    private static InternalController Internal(PermissionStore store, SessionMode mode = SessionMode.Interactive, bool autoApprove = false,
        IPermissionPromptEditor? editor = null)
    {
        var session = new SessionRecord
        {
            Id = "session-1", Owner = "alice", CallbackToken = "callback-token",
            Mode = mode, AutoApprove = autoApprove, Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey
        };
        var controller = new InternalController(
            new SingleSessionStore(session), [], null!, store, [], editor is null ? [] : [editor], new NoSharingPolicy(), null!)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        controller.Request.Headers["X-Agent-Token"] = "callback-token";
        return controller;
    }

    private static SessionsController Sessions(PermissionStore store)
    {
        var controller = new SessionsController(new OwnedSessionService("alice", "session-1"), store, [])
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        controller.HttpContext.User = new ClaimsPrincipal(
            new ClaimsIdentity([new Claim("preferred_username", "alice")], "test"));
        return controller;
    }

    private sealed class RecordingPromptEditor : IPermissionPromptEditor
    {
        public List<string> Expired { get; } = [];
        public string Platform => "telegram";
        public Task MarkExpiredAsync(PermissionRequest request, CancellationToken ct = default)
        {
            Expired.Add(request.Id);
            return Task.CompletedTask;
        }
        public Task MarkDecidedAsync(PermissionRequest request, string decision, CancellationToken ct = default) => Task.CompletedTask;
    }

    private sealed class NoSharingPolicy : ISessionMcpPolicyReader
    {
        public Task<SessionMcpPolicy?> GetMcpPolicyAsync(string sessionId, CancellationToken ct = default) =>
            Task.FromResult<SessionMcpPolicy?>(null);
    }

    private sealed class SingleSessionStore(SessionRecord session) : ISessionStore
    {
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task UpsertAsync(SessionRecord record, CancellationToken ct = default) => Task.CompletedTask;
        public Task<SessionRecord?> GetAsync(string owner, string id, CancellationToken ct = default) => Task.FromResult<SessionRecord?>(null);
        public Task<SessionRecord?> GetByCallbackTokenAsync(string token, CancellationToken ct = default) =>
            Task.FromResult<SessionRecord?>(token == session.CallbackToken ? session : null);
        public Task<IReadOnlyList<SessionRecord>> ListAsync(string owner, CancellationToken ct = default) => Task.FromResult<IReadOnlyList<SessionRecord>>([]);
        public Task UpdateStatusAsync(string id, string status, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetQuestionPendingAsync(string id, bool pending, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetScrollbackAsync(string id, string text, CancellationToken ct = default) => Task.CompletedTask;
        public Task<string?> GetScrollbackAsync(string id, CancellationToken ct = default) => Task.FromResult<string?>(null);
        public Task DeleteAsync(string id, CancellationToken ct = default) => Task.CompletedTask;
    }

    /// <summary>Grants "alice" exactly one session; everything else is unknown/foreign.</summary>
    private sealed class OwnedSessionService(string owner, string sessionId) : ISessionService
    {
        public Task<SessionInfo?> GetSessionAsync(string o, string id, CancellationToken ct = default) =>
            Task.FromResult<SessionInfo?>(o == owner && id == sessionId
                ? new SessionInfo { Id = sessionId, Title = "t", Owner = owner, Mode = SessionMode.Interactive, Phase = "Running" }
                : null);

        public Task StoreCredentialsAsync(string o, UserCredentials creds, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<CredentialStatus> GetCredentialStatusAsync(string o, CancellationToken ct = default) => throw new NotSupportedException();
        public Task DeleteProviderCredentialsAsync(string owner, AgentKind agent, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task StoreProviderCredentialsAsync(string o, AgentKind agent, string json, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo> CreateSessionAsync(string o, CreateSessionRequest req, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo> DuplicateSessionAsync(string o, string id, DuplicateSessionRequest request, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo> ResumeSessionAsync(string o, string id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo> PauseSessionAsync(string o, string id, CancellationToken ct = default) => throw new NotSupportedException();
        public async Task<SessionInfo> UpdateSessionAsync(string o, string id, UpdateSessionRequest req, CancellationToken ct = default) => (await GetSessionAsync(o, id, ct))!;
        public Task<IReadOnlyList<SessionInfo>> ListSessionsAsync(string o, CancellationToken ct = default) => throw new NotSupportedException();
        public Task ClearQuestionAsync(string o, string id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<string?> GetTranscriptAsync(string o, string id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<string?> MintArtifactUploadUrlAsync(string sessionId2, string token, string name, CancellationToken ct = default) => throw new NotSupportedException();
        public Task DeleteSessionAsync(string o, string id, CancellationToken ct = default) => throw new NotSupportedException();
    }
}
