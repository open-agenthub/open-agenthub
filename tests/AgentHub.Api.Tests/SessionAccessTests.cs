using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Licensing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public class SessionAccessTests
{
    private static SessionRecord Session(string owner = "owner-1") => new()
    {
        Id = "session-1",
        Owner = owner,
        Title = "Shared session",
        Mode = SessionMode.Interactive,
        ClaudeSessionId = "claude-session",
        CallbackToken = "callback-token"
    };

    [Theory]
    [InlineData(true, null, SessionAccessLevel.Owner)]
    [InlineData(false, ShareRole.Collaborator, SessionAccessLevel.Collaborator)]
    [InlineData(false, ShareRole.Viewer, SessionAccessLevel.Viewer)]
    [InlineData(false, null, SessionAccessLevel.None)]
    public void EffectiveAccess_OwnerWins(bool owns, ShareRole? role, SessionAccessLevel expected)
        => Assert.Equal(expected, SessionAccessRules.Resolve(owns, role));

    [Theory]
    [InlineData(SessionAccessLevel.None, false)]
    [InlineData(SessionAccessLevel.Viewer, false)]
    [InlineData(SessionAccessLevel.Collaborator, true)]
    [InlineData(SessionAccessLevel.Owner, true)]
    public void TerminalWrite_RequiresCollaboratorOrOwner(SessionAccessLevel level, bool expected)
        => Assert.Equal(expected, SessionAccessRules.CanWriteTerminal(level));

    [Fact]
    public void SharedDto_ExposesOnlyDisplaySafeSessionData()
    {
        var session = new SessionRecord
        {
            Id = "session-1",
            Owner = "owner-1",
            Title = "Shared session",
            Mode = SessionMode.Interactive,
            RepoUrl = "https://legacy-user:legacy-token@example.test/legacy.git?auth=secret#fragment",
            ReposJson = """[{"url":"https://user:token@example.test/repo.git?auth=secret#fragment"},{"url":"ssh://git:token@example.test/team/repo.git?auth=secret#fragment"},{"url":"git:token@example.test:team/repo.git?auth=secret#fragment"}]""",
            ClaudeSessionId = "claude-secret",
            CallbackToken = "callback-secret",
            McpConfigJson = """{"mcpServers":{"private":{"env":{"TOKEN":"secret"}}}}""",
            Image = "private.registry/agent:latest",
            RunAsRoot = true,
            Cpu = "8",
            Memory = "16Gi",
            Status = "Running"
        };

        var dto = SharedSessionSanitizer.Sanitize(
            new SessionAccessResult(session, SessionAccessLevel.Viewer, session.Owner));

        Assert.Equal("Viewer", dto.AccessRole);
        Assert.Equal("owner-1", dto.SharedBy);
        Assert.False(dto.CanManage);
        Assert.False(dto.CanWrite);
        Assert.False(dto.CanShell);
        Assert.Null(dto.McpConfigJson);
        Assert.Equal(
            ["https://example.test/repo.git", "ssh://example.test/team/repo.git", "example.test:team/repo.git", "https://example.test/legacy.git"],
            dto.RepositoryUrls);

        var properties = dto.GetType().GetProperties().Select(p => p.Name).ToHashSet(StringComparer.Ordinal);
        Assert.DoesNotContain("Image", properties);
        Assert.DoesNotContain("RunAsRoot", properties);
        Assert.DoesNotContain("Cpu", properties);
        Assert.DoesNotContain("Memory", properties);
        Assert.DoesNotContain("Repos", properties);
        Assert.DoesNotContain("CallbackToken", properties);
        Assert.DoesNotContain("ClaudeSessionId", properties);
    }

    [Theory]
    [InlineData("start")]
    [InlineData("lastActivity")]
    public async Task Deadline_ReachesNamedRecipientsButNoLink(string from)
    {
        var session = Session();
        session.LastActivityAt = session.CreatedAt.AddHours(5);
        session.AutoDeleteAfterSeconds = 7200;
        session.AutoDeleteFrom = from;
        var access = new SessionAccessResult(session, SessionAccessLevel.Viewer, session.Owner);

        var named = SharedSessionSanitizer.Sanitize(access).WithDeadline(session);
        Assert.Equal((7200, from, session.CreatedAt.AddHours(from == "start" ? 2 : 7)),
            (named.AutoDeleteAfterSeconds, named.AutoDeleteFrom, named.ExpiresAt));
        Assert.False(named.CanManage);

        // Whoever holds a link would learn when the owner last worked.
        var controller = new SharedSessionsController(new FakeAccessService { TokenResult = access });
        var ok = Assert.IsType<OkObjectResult>((await controller.GetSession("secret-token", CancellationToken.None)).Result);
        var json = System.Text.Json.JsonSerializer.Serialize(ok.Value);
        Assert.DoesNotContain("AutoDelete", json);
        Assert.DoesNotContain("ExpiresAt", json);
    }

    [Fact]
    public void Deadline_IsLeftOutWhenTheSessionIsKept()
    {
        var session = Session();
        var shared = SharedSessionSanitizer.Sanitize(new SessionAccessResult(session, SessionAccessLevel.Viewer, session.Owner));
        Assert.Equal(shared, shared.WithDeadline(session));
    }

    [Fact]
    public void ShareRoleJson_RejectsNumericInputWithoutChangingGlobalEnumSettings()
    {
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        options.Converters.Add(new JsonStringEnumConverter());

        var valid = JsonSerializer.Deserialize<CreateUserShareRequest>(
            """{"recipient":"recipient-1","role":"Collaborator"}""",
            options);

        Assert.NotNull(valid);
        Assert.Equal(ShareRole.Collaborator, valid.Role);
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<CreateUserShareRequest>(
            """{"recipient":"recipient-1","role":1}""",
            options));
    }

    [Fact]
    public async Task ResolveUserAsync_OwnerWinsOverStoredGrant()
    {
        var source = new FakeAccessStore
        {
            UserAccess = new StoredSessionAccess(Session("owner-1"), ShareRole.Viewer)
        };
        var service = new SessionAccessService(source, new FakeLicense(enabled: true));

        var result = await service.ResolveUserAsync("owner-1", "session-1", CancellationToken.None);

        Assert.NotNull(result);
        Assert.Equal(SessionAccessLevel.Owner, result.Level);
        Assert.Null(result.SharedBy);
    }

    [Fact]
    public async Task ResolveUserAsync_UsesDirectGrantAndIdentifiesOwner()
    {
        var source = new FakeAccessStore
        {
            UserAccess = new StoredSessionAccess(Session(), ShareRole.Collaborator)
        };
        var service = new SessionAccessService(source, new FakeLicense(enabled: true));

        var result = await service.ResolveUserAsync("recipient-1", "session-1", CancellationToken.None);

        Assert.NotNull(result);
        Assert.Equal(SessionAccessLevel.Collaborator, result.Level);
        Assert.Equal("owner-1", result.SharedBy);
    }

    [Fact]
    public async Task ResolveTokenAsync_UsesLinkRoleAndDoesNotRevealFailureReason()
    {
        var source = new FakeAccessStore
        {
            TokenAccess = new StoredSessionAccess(Session(), ShareRole.Viewer)
        };
        var service = new SessionAccessService(source, new FakeLicense(enabled: true));

        var allowed = await service.ResolveTokenAsync("valid-token", CancellationToken.None);
        source.TokenAccess = null;
        var denied = await service.ResolveTokenAsync("invalid-or-expired-token", CancellationToken.None);

        Assert.NotNull(allowed);
        Assert.Equal(SessionAccessLevel.Viewer, allowed.Level);
        Assert.Equal("owner-1", allowed.SharedBy);
        Assert.Null(denied);
    }

    [Fact]
    public async Task ResolveTokenReadOnlyAsync_UsesNonMutatingStoreLookup()
    {
        var source = new FakeAccessStore
        {
            TokenAccess = new StoredSessionAccess(Session(), ShareRole.Viewer)
        };
        var service = new SessionAccessService(source, new FakeLicense(enabled: true));

        var result = await service.ResolveTokenReadOnlyAsync("valid-token", CancellationToken.None);

        Assert.NotNull(result);
        Assert.Equal(0, source.TokenLookupCount);
        Assert.Equal(1, source.ReadOnlyTokenLookupCount);
    }
    [Fact]
    public async Task ResolveUserAsync_DeniesDirectGrantWhenEnterpriseLicenseIsDisabled()
    {
        var source = new FakeAccessStore
        {
            UserAccess = new StoredSessionAccess(Session(), ShareRole.Collaborator)
        };
        var service = new SessionAccessService(source, new FakeLicense(enabled: false));

        var result = await service.ResolveUserAsync("recipient-1", "session-1", CancellationToken.None);

        Assert.Null(result);
    }

    [Fact]
    public async Task ResolveUserAsync_PreservesOwnerAccessWhenEnterpriseLicenseIsDisabled()
    {
        var source = new FakeAccessStore
        {
            UserAccess = new StoredSessionAccess(Session("owner-1"), (ShareRole?)null)
        };
        var service = new SessionAccessService(source, new FakeLicense(enabled: false));

        var result = await service.ResolveUserAsync("owner-1", "session-1", CancellationToken.None);

        Assert.NotNull(result);
        Assert.Equal(SessionAccessLevel.Owner, result.Level);
    }

    [Fact]
    public async Task ResolveTokenAsync_DeniesLinkWithoutStoreLookupWhenEnterpriseLicenseIsDisabled()
    {
        var source = new FakeAccessStore
        {
            TokenAccess = new StoredSessionAccess(Session(), ShareRole.Viewer)
        };
        var service = new SessionAccessService(source, new FakeLicense(enabled: false));

        var result = await service.ResolveTokenAsync("valid-token", CancellationToken.None);

        Assert.Null(result);
        Assert.Equal(0, source.TokenLookupCount);
    }

    [Fact]
    public async Task OwnerSharingApi_RequiresEnabledEnterpriseLicenseBeforeStoreAccess()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] =
                    "Host=127.0.0.1;Database=unused;Username=unused;Password=unused;Timeout=1"
            })
            .Build();
        var store = new SessionShareStore(configuration, NullLogger<SessionShareStore>.Instance);
        // The store points at a closed port with a one-second timeout: if the licence check did
        // not come first, the call would fail on the connection rather than answer 402.
        var controller = new SharingController(
            new SessionSharingService(store, new FakeLicense(enabled: false), frontendOrigin: null))
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "owner-1")], "test"))
                }
            }
        };

        var response = await controller.List("session-1", CancellationToken.None);

        var paymentRequired = Assert.IsType<ObjectResult>(response);
        Assert.Equal(402, paymentRequired.StatusCode);
    }

    [Fact]
    public async Task SecretLinkConversationApi_ServesTheOwnersConversationPage()
    {
        var session = Session();
        session.Status = "Succeeded";
        var access = new FakeAccessService
        {
            TokenResult = new SessionAccessResult(session, SessionAccessLevel.Viewer, session.Owner)
        };
        var sessions = new ConversationOnly(
        [
            new AgentHub.Api.Services.TranscriptEntry("user", "hello", null),
            new AgentHub.Api.Services.TranscriptEntry("assistant", "hi", null)
        ]);
        var controller = new SharedSessionsController(access);

        var response = await controller.GetConversation("secret-token", null, null, new SharedSessionHistory(sessions), CancellationToken.None);

        var page = Assert.IsType<AgentHub.Api.Services.ConversationPage>(Assert.IsType<OkObjectResult>(response.Result).Value);
        Assert.Equal("native", page.Source);
        Assert.Equal(["hello", "hi"], page.Entries.Select(e => e.Text));
        Assert.False(page.Running);
        Assert.Equal((session.Owner, session.Id), sessions.AskedFor);

        var unknown = new FakeAccessService { TokenResult = null };
        Assert.IsType<NotFoundResult>((await new SharedSessionsController(unknown)
            .GetConversation("nope", null, null, new SharedSessionHistory(sessions), CancellationToken.None)).Result);
    }

    // #241: a valid link to a session that has written nothing yet gets an empty page; an invalid
    // or expired link stays 404 without the session's transcript ever being read.
    [Fact]
    public async Task SecretLinkConversationApi_EmptyPageOnlyBehindAValidLink()
    {
        var session = Session();
        session.Status = "Pending";
        var sessions = new NothingWritten();
        var valid = new FakeAccessService
        {
            TokenResult = new SessionAccessResult(session, SessionAccessLevel.Viewer, session.Owner)
        };

        var response = await new SharedSessionsController(valid).GetConversation("secret-token", -1, null, new SharedSessionHistory(sessions), CancellationToken.None);

        var page = Assert.IsType<AgentHub.Api.Services.ConversationPage>(Assert.IsType<OkObjectResult>(response.Result).Value);
        Assert.Equal(("scrollback", ""), (page.Source, page.Text));
        Assert.Empty(page.Entries);
        Assert.Equal(1, sessions.Reads);

        var invalidOrExpired = new FakeAccessService { TokenResult = null };
        Assert.IsType<NotFoundResult>((await new SharedSessionsController(invalidOrExpired)
            .GetConversation("expired-token", -1, null, new SharedSessionHistory(sessions), CancellationToken.None)).Result);
        Assert.Equal(1, sessions.Reads);
    }

    private sealed class NothingWritten : RecordingWebhookSessionService
    {
        public int Reads { get; private set; }

        public override Task<IReadOnlyList<AgentHub.Api.Services.TranscriptEntry>?> GetConversationAsync(
            string owner, string id, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<AgentHub.Api.Services.TranscriptEntry>?>(null);

        public override Task<string?> GetTranscriptAsync(string owner, string id, CancellationToken ct = default)
        {
            Reads++;
            return Task.FromResult<string?>(null);
        }
    }

    private sealed class ConversationOnly(IReadOnlyList<AgentHub.Api.Services.TranscriptEntry> entries)
        : RecordingWebhookSessionService
    {
        public (string Owner, string Id)? AskedFor { get; private set; }

        public override Task<IReadOnlyList<AgentHub.Api.Services.TranscriptEntry>?> GetConversationAsync(
            string owner, string id, CancellationToken ct = default)
        {
            AskedFor = (owner, id);
            return Task.FromResult<IReadOnlyList<AgentHub.Api.Services.TranscriptEntry>?>(entries);
        }
    }

    [Fact]
    public async Task SecretLinkSessionApi_ReturnsSanitizedDto()
    {
        var session = Session();
        session.McpConfigJson = """{"mcpServers":{"private":{}}}""";
        session.Image = "private.registry/agent:latest";
        var access = new FakeAccessService
        {
            TokenResult = new SessionAccessResult(session, SessionAccessLevel.Viewer, session.Owner)
        };
        var controller = new SharedSessionsController(access);

        var response = await controller.GetSession("secret-token", CancellationToken.None);

        var ok = Assert.IsType<OkObjectResult>(response.Result);
        var dto = Assert.IsType<SharedSessionInfo>(ok.Value);
        Assert.Equal("Viewer", dto.AccessRole);
        Assert.Null(dto.McpConfigJson);
        Assert.False(dto.CanManage);
        Assert.DoesNotContain("Image", dto.GetType().GetProperties().Select(p => p.Name));
    }

    private sealed class FakeAccessStore : ISessionAccessStore
    {
        public StoredSessionAccess? UserAccess { get; set; }
        public StoredSessionAccess? TokenAccess { get; set; }
        public int TokenLookupCount { get; private set; }
        public int ReadOnlyTokenLookupCount { get; private set; }

        public Task<StoredSessionAccess?> FindUserAccessAsync(
            string principal, string sessionId, CancellationToken ct = default)
            => Task.FromResult(UserAccess);

        public Task<StoredSessionAccess?> FindTokenAccessAsync(
            string token, CancellationToken ct = default)
        {
            TokenLookupCount++;
            return Task.FromResult(TokenAccess);
        }

        public Task<StoredSessionAccess?> FindTokenAccessReadOnlyAsync(
            string token, CancellationToken ct = default)
        {
            ReadOnlyTokenLookupCount++;
            return Task.FromResult(TokenAccess);
        }
    }

    private sealed class FakeAccessService : ISessionAccessService
    {
        public SessionAccessResult? TokenResult { get; init; }

        public Task<SessionAccessResult?> ResolveUserAsync(
            string principal, string sessionId, CancellationToken ct = default)
            => Task.FromResult<SessionAccessResult?>(null);

        public Task<SessionAccessResult?> ResolveTokenAsync(
            string token, CancellationToken ct = default)
            => Task.FromResult(TokenResult);
    }

    private sealed class FakeLicense(bool enabled) : IEnterpriseLicense
    {
        public LicenseStatus Status { get; } = new() { Valid = enabled };
        public bool Enabled => enabled;
        public Task ReloadAsync(CancellationToken ct = default) => Task.CompletedTask;
    }
}
