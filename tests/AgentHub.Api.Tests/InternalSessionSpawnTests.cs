using System.Text.Json;
using AgentHub.Api.Controllers;
using AgentHub.Api.Library;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

public class InternalSessionSpawnTests
{
    private const string ParentId = "parent-1";
    private const string ParentToken = "parent-callback-token";
    private const string Owner = "alice";

    [Fact]
    public async Task Spawn_WithMatchingToken_CreatesUnderParent()
    {
        var svc = new RecordingSessionService();
        var controller = Controller(Parent(), svc);

        var result = await controller.Spawn(ParentId, new CreateSessionRequest
        {
            Title = "child",
            Mode = SessionMode.Autonomous,
            Prompt = "do work",
            ParentSessionId = "escape-attempt"
        }, CancellationToken.None);

        var ok = Assert.IsType<OkObjectResult>(result);
        var info = Assert.IsType<SessionInfo>(ok.Value);
        Assert.Equal("new-child", info.Id);
        Assert.Equal(1, svc.CreateCalls);
        Assert.Equal(Owner, svc.CreateOwner);
        Assert.NotNull(svc.CreateRequest);
        Assert.Equal(ParentId, svc.CreateRequest!.ParentSessionId);
        Assert.Equal("child", svc.CreateRequest.Title);
    }

    [Fact]
    public async Task Spawn_ReplacesTheSecretsOfTheCallingSession_BeforeAnythingIsCreated()
    {
        const string value = "parent-secret-value", mcp = """{"mcpServers":{"x":{"headers":{"Authorization":"parent-secret-value"}}}}""";
        var svc = new RecordingSessionService { Mask = text => text.Replace(value, "[secret:TOKEN]") };
        var request = new CreateSessionRequest { Title = $"Deploy {value}", Prompt = $"Use {value}", Description = $"For {value}", SystemPrompt = $"Know {value}", McpConfigJson = mcp };
        var ok = Assert.IsType<OkObjectResult>(await Controller(Parent(), svc).Spawn(ParentId, request, default));
        var created = svc.CreateRequest!;
        Assert.Equal(("Deploy [secret:TOKEN]", "Use [secret:TOKEN]", "For [secret:TOKEN]", "Know [secret:TOKEN]"), (created.Title, created.Prompt, created.Description, created.SystemPrompt));
        // The configuration is how the child signs in to its server.
        Assert.Contains(value, created.McpConfigJson);
        var answer = JsonSerializer.SerializeToElement(ok.Value, ok.Value!.GetType(), new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal("new-child", answer.GetProperty("id").GetString());
        Assert.Equal("1 secret value was replaced by its name: TOKEN. " + AgentMessaging.ChildLacks, answer.GetProperty("note").GetString());

        // Nothing to replace: texts that are not given stay that way, and the answer is the plain session.
        ok = Assert.IsType<OkObjectResult>(await Controller(Parent(), svc).Spawn(ParentId, new CreateSessionRequest { Title = "child" }, default));
        Assert.Equal(("child", null, null, null), (svc.CreateRequest!.Title, svc.CreateRequest.Prompt, svc.CreateRequest.Description, svc.CreateRequest.SystemPrompt));
        Assert.Equal(typeof(SessionInfo), ok.Value!.GetType());
        // The lookup has a limit of its own, although this request has none.
        Assert.True(svc.MaskLimit.CanBeCanceled);

        var calls = svc.CreateCalls;
        svc.Mask = _ => throw new HttpRequestException("no answer");
        var refused = Assert.IsType<ObjectResult>(await Controller(Parent(), svc).Spawn(ParentId, request, default));
        Assert.Equal((StatusCodes.Status503ServiceUnavailable, calls), (refused.StatusCode, svc.CreateCalls));
        Assert.Contains("temporarily_unavailable_try_again", JsonSerializer.Serialize(refused.Value));
    }

    [Theory]
    [InlineData(null, null, null, false)]
    [InlineData(null, false, false, false)]
    [InlineData(null, true, true, false)]
    [InlineData(true, false, false, false)]
    [InlineData(false, null, false, true)]
    [InlineData(false, true, false, true)]
    [InlineData(false, false, false, true)]
    public async Task Spawn_CanLeaveRepositorySettingsOut_ButNotBringThemIn_AndSaysWhy(bool? parentValue, bool? asked, bool? expected, bool explained)
    {
        var svc = new RecordingSessionService();
        var parent = Parent();
        parent.RepositorySettings = parentValue;
        await Controller(parent, svc).Spawn(ParentId, new CreateSessionRequest { Title = "child", Prompt = "p", RepositorySettings = asked }, CancellationToken.None);
        // What the service makes of the request: the two steps together decide, and a reason lost in the first is never told.
        var (value, reason) = ChildRepositorySettings.Decide(parent.RepositorySettings, [], svc.CreateRequest!.Repos, svc.CreateRequest.RepositorySettings, new Dictionary<string, bool>());
        Assert.Equal((expected, explained), (value, reason is not null));
    }

    [Fact]
    public async Task Spawn_WithoutProjectOrMcp_InheritsBothFromTheParent()
    {
        var svc = new RecordingSessionService();
        var servers = new InMemoryMcpServerStore();
        var wiki = servers.Add(Owner, "wiki");
        var tracker = servers.Add(Owner, "tracker");
        var parent = Parent();
        parent.ProjectId = "proj-a";
        parent.McpConfigJson = """{"mcpServers":{"wiki":{"command":"wiki-mcp"}}}""";
        parent.McpServerIdsJson = JsonSerializer.Serialize(new[] { wiki.Id, tracker.Id });
        var controller = Controller(parent, svc, servers: servers);

        await controller.Spawn(ParentId, new CreateSessionRequest { Title = "child", Prompt = "p" },
            CancellationToken.None);

        Assert.Equal("proj-a", svc.CreateRequest!.ProjectId);
        Assert.Equal(parent.McpConfigJson, svc.CreateRequest.McpConfigJson);
        Assert.Equal([wiki.Id, tracker.Id], svc.CreateRequest.McpServerIds);
    }

    [Fact]
    public async Task Spawn_InheritsOnlyTheParentServersThatAreStillAccessible()
    {
        var svc = new RecordingSessionService();
        var servers = new InMemoryMcpServerStore();
        var wiki = servers.Add(Owner, "wiki");
        var foreign = servers.Add("someone-else", "private");
        var parent = Parent();
        parent.McpServerIdsJson = JsonSerializer.Serialize(new[] { "deleted-since", wiki.Id, foreign.Id });
        var controller = Controller(parent, svc, servers: servers);

        var result = await controller.Spawn(ParentId, new CreateSessionRequest { Title = "child", Prompt = "p" },
            CancellationToken.None);

        Assert.IsType<OkObjectResult>(result);
        Assert.Equal([wiki.Id], svc.CreateRequest!.McpServerIds);
    }

    [Fact]
    public async Task Spawn_WithOwnProjectAndMcp_KeepsThem()
    {
        var svc = new RecordingSessionService();
        var parent = Parent();
        parent.ProjectId = "proj-a";
        parent.McpConfigJson = """{"mcpServers":{"wiki":{"command":"wiki-mcp"}}}""";
        parent.McpServerIdsJson = """["lib-1"]""";
        var controller = Controller(parent, svc);

        await controller.Spawn(ParentId, new CreateSessionRequest
        {
            Title = "child", Prompt = "p", ProjectId = "proj-b", McpServerIds = ["lib-9"]
        }, CancellationToken.None);

        Assert.Equal("proj-b", svc.CreateRequest!.ProjectId);
        Assert.Null(svc.CreateRequest.McpConfigJson);
        Assert.Equal(["lib-9"], svc.CreateRequest.McpServerIds);
    }

    [Fact]
    public async Task Spawn_GivesAChildRepoTheProviderItsParentUsesForThatHost()
    {
        var svc = new RecordingSessionService();
        var parent = Parent();
        parent.ReposJson = JsonSerializer.Serialize(new[]
        {
            new RepoRef { Url = "https://git.example.com/team/app.git", ProviderId = "github" }
        });
        var controller = Controller(parent, svc);

        await controller.Spawn(ParentId, new CreateSessionRequest
        {
            Title = "child", Prompt = "p",
            Repos =
            [
                new RepoRef { Url = "https://GIT.example.com/team/other.git", Branch = "main" },
                new RepoRef { Url = "https://elsewhere.example.com/x.git" },
                new RepoRef { Url = "git@git.example.com:team/app.git" },
                new RepoRef { Url = "https://git.example.com/team/own.git", ProviderId = "gitlab" }
            ]
        }, CancellationToken.None);

        var repos = svc.CreateRequest!.Repos;
        // Same host over https: inherits, and keeps its own branch.
        Assert.Equal("github", repos[0].ProviderId);
        Assert.Equal("main", repos[0].Branch);
        // A host the parent has no provider for, and an SSH remote, stay as they were.
        Assert.Null(repos[1].ProviderId);
        Assert.Null(repos[2].ProviderId);
        // A provider the caller named is never overridden.
        Assert.Equal("gitlab", repos[3].ProviderId);
    }

    [Fact]
    public async Task Spawn_WithAParentThatHasNoProvider_LeavesTheChildReposAnonymous()
    {
        var svc = new RecordingSessionService();
        var parent = Parent();
        parent.ReposJson = """[{"Url":"https://git.example.com/team/app.git"}]""";
        var controller = Controller(parent, svc);

        await controller.Spawn(ParentId, new CreateSessionRequest
        {
            Title = "child", Prompt = "p",
            Repos = [new RepoRef { Url = "https://git.example.com/team/app.git" }]
        }, CancellationToken.None);

        Assert.Null(Assert.Single(svc.CreateRequest!.Repos).ProviderId);
    }

    [Fact]
    public async Task Spawn_WithWrongToken_ReturnsUnauthorized()
    {
        var svc = new RecordingSessionService();
        var controller = Controller(Parent(), svc, token: "wrong-token");

        var result = await controller.Spawn(ParentId,
            new CreateSessionRequest { Title = "x", Mode = SessionMode.Autonomous, Prompt = "p" },
            CancellationToken.None);

        Assert.IsType<UnauthorizedResult>(result);
        Assert.Equal(0, svc.CreateCalls);
    }

    [Fact]
    public async Task Spawn_WithTokenForDifferentSession_ReturnsUnauthorized()
    {
        // Token authenticates a different session than the path id.
        var other = new SessionRecord
        {
            Id = "other-session",
            Owner = Owner,
            CallbackToken = ParentToken,
            Mode = SessionMode.Autonomous,
            Title = "other"
        };
        var svc = new RecordingSessionService();
        var controller = Controller(other, svc);

        var result = await controller.Spawn(ParentId,
            new CreateSessionRequest { Title = "x", Mode = SessionMode.Autonomous, Prompt = "p" },
            CancellationToken.None);

        Assert.IsType<UnauthorizedResult>(result);
        Assert.Equal(0, svc.CreateCalls);
    }

    [Fact]
    public async Task Spawn_WhenSoftLimitExceeded_Returns429()
    {
        var svc = new RecordingSessionService
        {
            CreateException = new SessionLimitExceededException("Running session limit reached (20 of 20).")
        };
        var controller = Controller(Parent(), svc);

        var result = await controller.Spawn(ParentId,
            new CreateSessionRequest { Title = "x", Mode = SessionMode.Autonomous, Prompt = "p" },
            CancellationToken.None);

        var status = Assert.IsType<ObjectResult>(result);
        Assert.Equal(429, status.StatusCode);
        Assert.Equal(svc.CreateException.Message, status.Value);
    }

    [Fact]
    public async Task Spawn_WhenCreateValidationFails_ReturnsBadRequest()
    {
        var svc = new RecordingSessionService
        {
            CreateException = new ArgumentException("A prompt is required for Autonomous/Scheduled sessions.")
        };
        var controller = Controller(Parent(), svc);

        var result = await controller.Spawn(ParentId,
            new CreateSessionRequest { Title = "x", Mode = SessionMode.Autonomous },
            CancellationToken.None);

        var bad = Assert.IsType<BadRequestObjectResult>(result);
        Assert.Equal(svc.CreateException.Message, bad.Value);
        Assert.Equal(0, svc.CreateCalls);
    }

    [Fact]
    public async Task Spawn_WhenSpawnMcpDisabled_ReturnsNotFound()
    {
        var svc = new RecordingSessionService();
        var controller = Controller(Parent(), svc, spawnMcpEnabled: false);

        var result = await controller.Spawn(ParentId,
            new CreateSessionRequest { Title = "x", Mode = SessionMode.Autonomous, Prompt = "p" },
            CancellationToken.None);

        Assert.IsType<NotFoundResult>(result);
        Assert.Equal(0, svc.CreateCalls);
    }

    [Fact]
    public async Task Children_ListsDirectChildrenOnly()
    {
        var svc = new RecordingSessionService
        {
            Sessions =
            [
                Info("child-a", ParentId),
                Info("child-b", ParentId),
                Info("grandchild", "child-a"),
                Info("sibling-root", null)
            ]
        };
        var controller = Controller(Parent(), svc);

        var result = await controller.Children(ParentId, CancellationToken.None);

        var ok = Assert.IsType<OkObjectResult>(result.Result);
        var list = Assert.IsAssignableFrom<IReadOnlyList<SessionInfo>>(ok.Value);
        Assert.Equal(2, list.Count);
        Assert.All(list, s => Assert.Equal(ParentId, s.ParentSessionId));
    }

    [Fact]
    public async Task GetPeer_Descendant_ReturnsSession()
    {
        var grandchild = Info("grandchild", "child-a");
        var svc = new RecordingSessionService
        {
            Sessions =
            [
                Info("child-a", ParentId),
                grandchild,
                Info("sibling", ParentId)
            ]
        };
        var controller = Controller(Parent(), svc);

        var result = await controller.GetPeer(ParentId, "grandchild", CancellationToken.None);

        var ok = Assert.IsType<OkObjectResult>(result);
        var info = Assert.IsType<SessionInfo>(ok.Value);
        Assert.Equal("grandchild", info.Id);
    }

    [Fact]
    public async Task GetPeer_Sibling_ReturnsNotFound()
    {
        var childA = new SessionRecord
        {
            Id = "child-a",
            Owner = Owner,
            CallbackToken = "child-a-token",
            Mode = SessionMode.Autonomous,
            ParentSessionId = ParentId,
            Title = "child-a"
        };
        var svc = new RecordingSessionService
        {
            Sessions =
            [
                Info(ParentId, null),
                Info("child-a", ParentId),
                Info("child-b", ParentId)
            ]
        };
        var controller = Controller(childA, svc, token: "child-a-token");

        var result = await controller.GetPeer("child-a", "child-b", CancellationToken.None);

        Assert.IsType<NotFoundResult>(result);
    }

    [Fact]
    public async Task DeletePeer_Descendant_Deletes()
    {
        var svc = new RecordingSessionService
        {
            Sessions =
            [
                Info("child-a", ParentId),
                Info("grandchild", "child-a")
            ]
        };
        var controller = Controller(Parent(), svc);

        var result = await controller.DeletePeer(ParentId, "grandchild", CancellationToken.None);

        Assert.IsType<NoContentResult>(result);
        Assert.Equal(1, svc.DeleteCalls);
        Assert.Equal(Owner, svc.DeleteOwner);
        Assert.Equal("grandchild", svc.DeleteId);
    }

    [Fact]
    public async Task DeletePeer_Sibling_ReturnsNotFound()
    {
        var childA = new SessionRecord
        {
            Id = "child-a",
            Owner = Owner,
            CallbackToken = "child-a-token",
            Mode = SessionMode.Autonomous,
            ParentSessionId = ParentId,
            Title = "child-a"
        };
        var svc = new RecordingSessionService
        {
            Sessions =
            [
                Info(ParentId, null),
                Info("child-a", ParentId),
                Info("child-b", ParentId)
            ]
        };
        var controller = Controller(childA, svc, token: "child-a-token");

        var result = await controller.DeletePeer("child-a", "child-b", CancellationToken.None);

        Assert.IsType<NotFoundResult>(result);
        Assert.Equal(0, svc.DeleteCalls);
    }

    [Fact]
    public async Task ConvertPeer_Descendant_ConvertsAsTheOwner()
    {
        // An orchestrator hands a finished child to a person: same descendant rule as GetPeer.
        var svc = new RecordingSessionService
        {
            Sessions = [Info("child-a", ParentId), Info("grandchild", "child-a")]
        };
        var controller = Controller(Parent(), svc);

        var result = await controller.ConvertPeer(ParentId, "grandchild",
            new ConvertSessionRequest { AutoApprove = true }, CancellationToken.None);

        var ok = Assert.IsType<OkObjectResult>(result);
        Assert.Equal(SessionMode.Interactive, Assert.IsType<SessionInfo>(ok.Value).Mode);
        var call = Assert.Single(svc.ConvertCalls);
        Assert.Equal((Owner, "grandchild"), (call.Owner, call.Id));
        Assert.True(call.Request.AutoApprove);
    }

    [Fact]
    public async Task ConvertPeer_Sibling_ReturnsNotFoundWithoutTouchingTheService()
    {
        var childA = new SessionRecord
        {
            Id = "child-a", Owner = Owner, CallbackToken = "child-a-token",
            Mode = SessionMode.Autonomous, ParentSessionId = ParentId, Title = "child-a"
        };
        var svc = new RecordingSessionService
        {
            Sessions = [Info(ParentId, null), Info("child-a", ParentId), Info("child-b", ParentId)]
        };
        var controller = Controller(childA, svc, token: "child-a-token");

        var result = await controller.ConvertPeer("child-a", "child-b", new ConvertSessionRequest(), CancellationToken.None);

        Assert.IsType<NotFoundResult>(result);
        Assert.Empty(svc.ConvertCalls);
    }

    [Fact]
    public async Task ConvertPeer_MapsARefusalToConflict()
    {
        var svc = new RecordingSessionService
        {
            Sessions = [Info("child-a", ParentId)],
            ConvertException = new InvalidOperationException("Pause the session first.")
        };

        var result = await Controller(Parent(), svc).ConvertPeer(ParentId, "child-a",
            new ConvertSessionRequest(), CancellationToken.None);

        Assert.IsType<ConflictObjectResult>(result);
    }

    [Fact]
    public async Task Children_WrongToken_ReturnsUnauthorized()
    {
        var controller = Controller(Parent(), new RecordingSessionService(), token: "bad");

        var result = await controller.Children(ParentId, CancellationToken.None);

        Assert.IsType<UnauthorizedResult>(result.Result);
    }

    // ------------------------------------------------------------------ fixtures

    // ------------------------------------------------------------------ secrets (docs/session-secrets.md)

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Spawn_GrantOutsideProjectRequiresInheritance(bool inherit)
    {
        var svc = new RecordingSessionService { Secrets = ProjectSecrets };
        var parent = Parent();
        parent.ProjectId = "proj-a";
        parent.SecretGrantIdsJson = SessionSecretGrants.Serialize([new("outside", inherit, "granted")]);
        var controller = Controller(parent, svc);
        await controller.Spawn(ParentId, new CreateSessionRequest { Title = "child" }, CancellationToken.None);
        Assert.Equal(inherit, svc.CreateRequest!.InheritedSecretGrants!.Any(g => g.SecretId == "outside" && g.Source == "inherited"));
        Assert.Equal(inherit, svc.CreateRequest.SecretCeiling!.Contains("outside"));
        var explicitRequest = await controller.Spawn(ParentId, new CreateSessionRequest { Title = "child", SecretIds = ["outside"] }, CancellationToken.None);
        if (inherit) Assert.IsType<OkObjectResult>(explicitRequest);
        else Assert.Equal(403, Assert.IsType<ObjectResult>(explicitRequest).StatusCode);
    }

    // The parent follows proj-a, which selects a and b; proj-b selects b and c.
    private static IReadOnlyList<string> ProjectSecrets(string? project, IReadOnlyList<string>? requested)
    {
        IReadOnlyList<string> selected = project switch { "proj-a" => ["a", "b"], "proj-b" => ["b", "c"], _ => [] };
        return requested is null ? selected : requested.Where(id => project is null || selected.Contains(id)).ToList();
    }

    [Fact]
    public async Task Spawn_WithoutSecrets_InheritsExactlyTheParentsSet_AsAnExplicitList()
    {
        var svc = new RecordingSessionService { Secrets = ProjectSecrets };
        var parent = Parent();
        parent.ProjectId = "proj-a";
        parent.SecretIdsJson = """["a"]""";

        await Controller(parent, svc).Spawn(ParentId, new CreateSessionRequest { Title = "child", Prompt = "p" }, CancellationToken.None);

        // Not null: null would follow proj-a, which also selects b, a secret the parent never had.
        Assert.Equal(["a"], svc.CreateRequest!.SecretIds);
        // What the child may later ask for is held to the same set.
        Assert.Equal(["a"], svc.CreateRequest.SecretCeiling);
    }

    [Fact]
    public async Task Spawn_AskingForASecretTheParentDoesNotHave_IsRefused()
    {
        var svc = new RecordingSessionService { Secrets = ProjectSecrets };
        var parent = Parent();
        parent.ProjectId = "proj-a";
        parent.SecretIdsJson = """["a"]""";

        var result = await Controller(parent, svc).Spawn(ParentId,
            new CreateSessionRequest { Title = "child", Prompt = "p", SecretIds = ["a", "b"] }, CancellationToken.None);

        var status = Assert.IsType<ObjectResult>(result);
        Assert.Equal(StatusCodes.Status403Forbidden, status.StatusCode);
        Assert.Equal("secret_not_allowed", status.Value);
        Assert.Equal(0, svc.CreateCalls);
    }

    [Fact]
    public async Task Spawn_NarrowingToPartOfTheParentsSet_Passes()
    {
        var svc = new RecordingSessionService { Secrets = ProjectSecrets };
        var parent = Parent();
        parent.ProjectId = "proj-a";

        await Controller(parent, svc).Spawn(ParentId,
            new CreateSessionRequest { Title = "child", Prompt = "p", SecretIds = ["b"] }, CancellationToken.None);

        Assert.Equal(["b"], svc.CreateRequest!.SecretIds);
    }

    [Fact]
    public async Task Spawn_IntoAnotherProject_InheritsOnlyWhatBothSelect()
    {
        var svc = new RecordingSessionService { Secrets = ProjectSecrets };
        var parent = Parent();
        parent.ProjectId = "proj-a";

        await Controller(parent, svc).Spawn(ParentId,
            new CreateSessionRequest { Title = "child", Prompt = "p", ProjectId = "proj-b" }, CancellationToken.None);

        Assert.Equal(["b"], svc.CreateRequest!.SecretIds);
    }

    [Fact]
    public async Task Spawn_FromAParentWithoutSecrets_CannotAskForAny()
    {
        var svc = new RecordingSessionService { Secrets = ProjectSecrets };

        var inherited = await Controller(Parent(), svc).Spawn(ParentId,
            new CreateSessionRequest { Title = "child", Prompt = "p", SecretIds = ["*"] }, CancellationToken.None);
        Assert.IsType<OkObjectResult>(inherited);
        Assert.Empty(svc.CreateRequest!.SecretIds!);

        var asked = await Controller(Parent(), svc).Spawn(ParentId,
            new CreateSessionRequest { Title = "child", Prompt = "p", SecretIds = ["c"] }, CancellationToken.None);
        Assert.Equal(StatusCodes.Status403Forbidden, Assert.IsType<ObjectResult>(asked).StatusCode);
    }

    private static SessionRecord Parent() => new()
    {
        Id = ParentId,
        Owner = Owner,
        CallbackToken = ParentToken,
        Mode = SessionMode.Autonomous,
        Title = "parent"
    };

    private static SessionInfo Info(string id, string? parentId) => new()
    {
        Id = id,
        Title = id,
        Owner = Owner,
        Mode = SessionMode.Autonomous,
        Phase = "Running",
        ParentSessionId = parentId
    };

    private static InternalController Controller(
        SessionRecord session,
        RecordingSessionService svc,
        string token = ParentToken,
        bool spawnMcpEnabled = true,
        InMemoryMcpServerStore? servers = null)
    {
        var library = new LibraryAccessService(servers ?? new InMemoryMcpServerStore(), new InMemorySkillStore(),
            new FakeLibraryShareReader(), new FakeEnterpriseLicense(false));
        var controller = new InternalController(
            new CallbackSessionStore(session), [], svc, null!, [], [], null!, library,
            browsers: null, spawnMcpEnabled: spawnMcpEnabled)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        controller.Request.Headers["X-Agent-Token"] = token;
        return controller;
    }

    private sealed class CallbackSessionStore(SessionRecord session) : ISessionStore
    {
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task UpsertAsync(SessionRecord record, CancellationToken ct = default) => Task.CompletedTask;
        public Task<SessionRecord?> GetAsync(string owner, string id, CancellationToken ct = default) =>
            Task.FromResult(owner == session.Owner && id == session.Id ? session : null);
        public Task<SessionRecord?> GetByIdAsync(string id, CancellationToken ct = default) =>
            Task.FromResult(id == session.Id ? session : null);
        public Task<SessionRecord?> GetByCallbackTokenAsync(string token, CancellationToken ct = default) =>
            Task.FromResult(token == session.CallbackToken ? session : null);
        public Task<IReadOnlyList<SessionRecord>> ListAsync(string owner, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<SessionRecord>>([]);
        public Task UpdateStatusAsync(string id, string status, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetQuestionPendingAsync(string id, bool pending, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetScrollbackAsync(string id, string text, CancellationToken ct = default) => Task.CompletedTask;
        public Task<string?> GetScrollbackAsync(string id, CancellationToken ct = default) => Task.FromResult<string?>(null);
        public Task DeleteAsync(string id, CancellationToken ct = default) => Task.CompletedTask;
    }

    private sealed class RecordingSessionService : ISessionService
    {
        public Func<string, string> Mask { get; set; } = text => text;
        public CancellationToken MaskLimit { get; private set; }
        public Task<string> MaskSessionSecretsAsync(string sessionId, string text, CancellationToken ct = default) { MaskLimit = ct; return Task.FromResult(Mask(text)); }
        public int CreateCalls { get; private set; }
        public string? CreateOwner { get; private set; }
        public CreateSessionRequest? CreateRequest { get; private set; }
        public Exception? CreateException { get; init; }

        public int DeleteCalls { get; private set; }
        public string? DeleteOwner { get; private set; }
        public string? DeleteId { get; private set; }

        public List<SessionInfo> Sessions { get; init; } = [];

        /// <summary>What a session in a project with a selection receives: (projectId, requested) to ids.</summary>
        public Func<string?, IReadOnlyList<string>?, IReadOnlyList<string>>? Secrets { get; init; }

        public Task<IReadOnlyList<string>> ResolveSessionSecretIdsAsync(string owner, string? projectId,
            IReadOnlyList<string>? requested, CancellationToken ct = default) =>
            Task.FromResult(Secrets?.Invoke(projectId, requested) ?? Array.Empty<string>());

        public async Task<IReadOnlyList<string>> SessionSecretIdsAsync(string owner, SessionRecord session, CancellationToken ct = default)
            => (await ResolveSessionSecretIdsAsync(owner, session.ProjectId, SessionSecretSelection.Parse(session.SecretIdsJson), ct))
                .Concat(SessionSecretGrants.Ids(session.SecretGrantIdsJson)).Distinct().ToList();

        public Task StoreCredentialsAsync(string owner, UserCredentials creds, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<CredentialStatus> GetCredentialStatusAsync(string owner, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task DeleteProviderCredentialsAsync(string owner, AgentKind agent, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task StoreProviderCredentialsAsync(string owner, AgentKind agent, string json, CancellationToken ct = default) =>
            throw new NotSupportedException();

        public Task<SessionInfo> CreateSessionAsync(string owner, CreateSessionRequest req, CancellationToken ct = default)
        {
            if (CreateException is not null) throw CreateException;
            CreateCalls++;
            CreateOwner = owner;
            CreateRequest = req;
            return Task.FromResult(new SessionInfo
            {
                Id = "new-child",
                Title = req.Title,
                Owner = owner,
                Mode = req.Mode,
                Phase = "Pending",
                ParentSessionId = req.ParentSessionId
            });
        }

        public Task<SessionInfo> DuplicateSessionAsync(string owner, string id, DuplicateSessionRequest request, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<SessionInfo> ResumeSessionAsync(string owner, string id, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<SessionInfo> PauseSessionAsync(string owner, string id, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<SessionInfo> UpdateSessionAsync(string owner, string id, UpdateSessionRequest req, CancellationToken ct = default) =>
            throw new NotSupportedException();

        public Exception? ConvertException { get; init; }
        public List<(string Owner, string Id, ConvertSessionRequest Request)> ConvertCalls { get; } = [];

        public Task<SessionInfo> ConvertSessionAsync(string owner, string id, ConvertSessionRequest req, CancellationToken ct = default)
        {
            ConvertCalls.Add((owner, id, req));
            if (ConvertException is not null) throw ConvertException;
            var source = Sessions.First(s => s.Owner == owner && s.Id == id);
            return Task.FromResult(source with { Mode = SessionMode.Interactive, ConvertedFrom = source.Mode, Phase = "Pending" });
        }

        public Task<IReadOnlyList<SessionInfo>> ListSessionsAsync(string owner, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<SessionInfo>>(Sessions.Where(s => s.Owner == owner).ToList());

        public Task<SessionInfo?> GetSessionAsync(string owner, string id, CancellationToken ct = default) =>
            Task.FromResult(Sessions.FirstOrDefault(s => s.Owner == owner && s.Id == id));

        public Task ClearQuestionAsync(string owner, string id, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<string?> GetTranscriptAsync(string owner, string id, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<string?> MintArtifactUploadUrlAsync(string sessionId, string token, string name, CancellationToken ct = default) =>
            throw new NotSupportedException();

        public Task DeleteSessionAsync(string owner, string id, CancellationToken ct = default)
        {
            DeleteCalls++;
            DeleteOwner = owner;
            DeleteId = id;
            return Task.CompletedTask;
        }
    }
}
