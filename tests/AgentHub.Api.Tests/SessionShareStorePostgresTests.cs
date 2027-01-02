using System.Text.Json;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

public class SessionShareStorePostgresTests
{
    [PostgreSqlFact]
    public async Task SharedMetadataTracksProviderGenerationAndPendingInputWithoutChangingAccess()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("alice", "s"); await database.AddUserAsync("bob");
        await database.Shares.UpsertDirectAsync("alice", "s", "bob", ShareRole.Collaborator);
        await using var connection = new NpgsqlConnection(database.Configuration.GetConnectionString("Postgres")); await connection.OpenAsync();
        await using (var change = new NpgsqlCommand("UPDATE sessions SET agent='Codex',execution_generation=1,provider_switch_pending=TRUE WHERE id='s'", connection)) await change.ExecuteNonQueryAsync();
        var access = await database.Shares.FindUserAccessAsync("bob", "s");
        Assert.NotNull(access); Assert.Equal(ShareRole.Collaborator, access.Role);
        var view = SharedSessionSanitizer.Sanitize(new(access.Session, SessionAccessLevel.Collaborator, "alice"));
        Assert.Equal(AgentKind.Codex, view.Agent); Assert.Equal(1, view.ExecutionGeneration); Assert.True(view.ProviderSwitchPending);
        Assert.True(view.CanWrite); Assert.False(view.CanManage); Assert.False(view.CanShell);
    }

    [PostgreSqlFact]
    public async Task CrossOwnerMutations_AreRejected()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("owner-a", "session-a");
        await database.AddUserAsync("recipient");

        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            database.Shares.UpsertDirectAsync(
                "owner-b",
                "session-a",
                "recipient",
                ShareRole.Viewer));
        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            database.Shares.SetMcpPolicyAsync(
                "owner-b",
                "session-a",
                ["blocked-server"],
                []));
    }

    [PostgreSqlFact]
    public async Task DirectShare_RequiresKnownNonOwnerRecipient()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("owner-a", "session-a");
        await database.AddUserAsync("owner-a");

        // Its own type, so API clients can branch on it; still an ArgumentException underneath.
        var unknown = await Assert.ThrowsAsync<UnknownRecipientException>(() =>
            database.Shares.UpsertDirectAsync(
                "owner-a",
                "session-a",
                "unknown-user",
                ShareRole.Viewer));
        Assert.Equal("unknown-user", unknown.Recipient);
        var selfShare = await Assert.ThrowsAsync<ArgumentException>(() =>
            database.Shares.UpsertDirectAsync(
                "owner-a",
                "session-a",
                "owner-a",
                ShareRole.Collaborator));

        Assert.Contains("known user", unknown.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("themselves", selfShare.Message, StringComparison.OrdinalIgnoreCase);
    }

    [PostgreSqlFact]
    public async Task LinkCrud_IsScopedToItsSession()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("owner-a", "session-a");
        await database.AddSessionAsync("owner-a", "session-b");
        var issued = await database.Shares.CreateLinkAsync(
            "owner-a",
            "session-a",
            ShareRole.Viewer,
            DateTime.UtcNow.AddHours(1));

        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            database.Shares.UpdateLinkAsync(
                "owner-a",
                "session-b",
                issued.Link.Id,
                ShareRole.Collaborator,
                DateTime.UtcNow.AddHours(2)));
        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            database.Shares.DeleteLinkAsync(
                "owner-a",
                "session-b",
                issued.Link.Id));

        var updated = await database.Shares.UpdateLinkAsync(
            "owner-a",
            "session-a",
            issued.Link.Id,
            ShareRole.Collaborator,
            DateTime.UtcNow.AddHours(2));
        Assert.Equal(ShareRole.Collaborator, updated.Role);

        await database.Shares.DeleteLinkAsync("owner-a", "session-a", issued.Link.Id);
        var overview = await database.Shares.ListForOwnerAsync("owner-a", "session-a");
        Assert.Empty(overview.Links);
    }

    [PostgreSqlFact]
    public async Task ExpiredAndRevokedLinks_DoNotResolve()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("owner-a", "session-a");

        var expired = await database.Shares.CreateLinkAsync(
            "owner-a",
            "session-a",
            ShareRole.Viewer,
            DateTime.UtcNow.AddHours(1));
        await database.ExecuteAsync(
            "UPDATE session_share_links SET expires_at = now() - interval '1 minute' WHERE id = @id",
            new NpgsqlParameter("id", expired.Link.Id));

        Assert.Null(await database.Shares.FindTokenAccessAsync(expired.Token));

        var revoked = await database.Shares.CreateLinkAsync(
            "owner-a",
            "session-a",
            ShareRole.Collaborator,
            null);
        Assert.NotNull(await database.Shares.FindTokenAccessAsync(revoked.Token));

        await database.Shares.DeleteLinkAsync("owner-a", "session-a", revoked.Link.Id);

        Assert.Null(await database.Shares.FindTokenAccessAsync(revoked.Token));
    }

    [PostgreSqlFact]
    public async Task LastUsedUpdateFailure_DoesNotDenyValidLink()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("owner-a", "session-a");
        var issued = await database.Shares.CreateLinkAsync(
            "owner-a",
            "session-a",
            ShareRole.Viewer,
            null);
        await database.ExecuteAsync(
            """
            CREATE FUNCTION reject_last_used_update() RETURNS trigger
            LANGUAGE plpgsql AS $$
            BEGIN
                RAISE EXCEPTION 'last_used_at write rejected for test';
            END;
            $$;
            CREATE TRIGGER reject_last_used_update
            BEFORE UPDATE OF last_used_at ON session_share_links
            FOR EACH ROW EXECUTE FUNCTION reject_last_used_update();
            """);

        var resolved = await database.Shares.FindTokenAccessAsync(issued.Token);
        var lastUsed = await database.ScalarAsync<DateTime?>(
            "SELECT last_used_at FROM session_share_links WHERE id = @id",
            new NpgsqlParameter("id", issued.Link.Id));

        Assert.NotNull(resolved);
        Assert.Equal(ShareRole.Viewer, resolved.Role);
        Assert.Null(lastUsed);
    }

    [PostgreSqlFact]
    public async Task DeleteForSession_RemovesAllSharingRows()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("owner-a", "session-a");
        await database.AddUserAsync("recipient");
        await database.Shares.UpsertDirectAsync(
            "owner-a",
            "session-a",
            "recipient",
            ShareRole.Viewer);
        await database.Shares.CreateLinkAsync(
            "owner-a",
            "session-a",
            ShareRole.Collaborator,
            null);
        await database.Shares.SetMcpPolicyAsync(
            "owner-a",
            "session-a",
            ["blocked-server"],
            ["mcp__blocked-server__tool"]);

        await database.Shares.DeleteForSessionAsync("session-a");

        var remaining = await database.ScalarAsync<long>(
            """
            SELECT
                (SELECT count(*) FROM session_shares WHERE session_id = @session)
              + (SELECT count(*) FROM session_share_links WHERE session_id = @session)
              + (SELECT count(*) FROM session_mcp_policies WHERE session_id = @session)
            """,
            new NpgsqlParameter("session", "session-a"));
        Assert.Equal(0, remaining);
    }
    [PostgreSqlFact]
    public async Task SessionStore_MigratesAndRoundTripsAgentConfiguration()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var policy = "{\"allowedTools\":[\"Read\"],\"allowedMcpTools\":[\"mcp__git\"],\"allowedCommands\":[\"git status\"]}";
        var record = new SessionRecord
        {
            Id = "agent-session", Owner = "alice", Title = "Codex", Mode = SessionMode.Autonomous,
            Agent = AgentKind.Codex, AuthMode = AgentAuthMode.ApiKey, AgentPolicyJson = policy,
            AgentSessionId = "thread-1", CallbackToken = "callback-1"
        };

        await database.UpsertSessionAsync(record);
        var stored = await database.GetSessionAsync("alice", "agent-session");
        // Scope to this test's schema: every instance creates its own, and they coexist in
        // one database — an unscoped information_schema lookup picks an arbitrary one.
        var agentDefault = await database.ScalarAsync<string>(
            """
            SELECT column_default FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'sessions' AND column_name = 'agent'
            """);
        var authDefault = await database.ScalarAsync<string>(
            """
            SELECT column_default FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'sessions' AND column_name = 'auth_mode'
            """);

        Assert.NotNull(stored);
        Assert.Equal(AgentKind.Codex, stored!.Agent);
        Assert.Equal(AgentAuthMode.ApiKey, stored.AuthMode);
        Assert.Equal("thread-1", stored.AgentSessionId);
        // agent_policy is a jsonb column, so Postgres returns its own normalized text
        // (whitespace and key order differ from what went in) — compare the parsed policy.
        var storedPolicy = JsonSerializer.Deserialize<AgentPolicy>(
            stored.AgentPolicyJson!, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.NotNull(storedPolicy);
        Assert.Equal(new[] { "Read" }, storedPolicy!.AllowedTools);
        Assert.Equal(new[] { "mcp__git" }, storedPolicy.AllowedMcpTools);
        Assert.Equal(new[] { "git status" }, storedPolicy.AllowedCommands);
        Assert.Contains("Claude", agentDefault);
        Assert.Contains("Auto", authDefault);
    }

    [PostgreSqlFact]
    public async Task SessionStore_RoundTripsUiModeAndDefaultsLegacyRowsToTerminal()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var record = new SessionRecord
        {
            Id = "chat-session", Owner = "alice", Title = "Chat", Mode = SessionMode.Interactive,
            UiMode = SessionUiMode.Chat, AgentSessionId = "thread-chat", CallbackToken = "callback-chat"
        };

        await database.UpsertSessionAsync(record);
        await database.ExecuteAsync(
            """
            INSERT INTO sessions (id, owner, title, mode, agent_session_id, callback_token)
            VALUES ('legacy-session', 'alice', 'Legacy', 'Interactive', 'thread-legacy', 'callback-legacy')
            """);

        var stored = await database.GetSessionAsync("alice", "chat-session");
        var legacy = await database.GetSessionAsync("alice", "legacy-session");

        Assert.NotNull(stored);
        Assert.Equal(SessionUiMode.Chat, stored!.UiMode);
        Assert.NotNull(legacy);
        Assert.Equal(SessionUiMode.Terminal, legacy!.UiMode);
    }

    [PostgreSqlFact]
    public async Task SessionStore_RoundTripsAutoApproveAndDefaultsLegacyRowsToOff()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var record = new SessionRecord
        {
            Id = "auto-session", Owner = "alice", Title = "Auto", Mode = SessionMode.Interactive,
            AutoApprove = true, AgentSessionId = "thread-auto", CallbackToken = "callback-auto"
        };

        await database.UpsertSessionAsync(record);
        await database.ExecuteAsync(
            """
            INSERT INTO sessions (id, owner, title, mode, agent_session_id, callback_token)
            VALUES ('legacy-auto', 'alice', 'Legacy', 'Interactive', 'thread-legacy-auto', 'callback-legacy-auto')
            """);

        var stored = await database.GetSessionAsync("alice", "auto-session");
        var legacy = await database.GetSessionAsync("alice", "legacy-auto");

        Assert.NotNull(stored);
        Assert.True(stored!.AutoApprove);
        Assert.NotNull(legacy);
        Assert.False(legacy!.AutoApprove);

        // Toggling it back off must survive the upsert path too — that is what the
        // running-session switch does.
        record.AutoApprove = false;
        await database.UpsertSessionAsync(record);
        Assert.False((await database.GetSessionAsync("alice", "auto-session"))!.AutoApprove);
    }

    [PostgreSqlFact]
    public async Task SessionStore_RoundTripsOpenClawApiKeySource()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var openClaw = new SessionRecord
        {
            Id = "openclaw-session", Owner = "alice", Title = "OpenClaw", Mode = SessionMode.Interactive,
            Agent = AgentKind.OpenClaw, AuthMode = AgentAuthMode.ApiKey,
            OpenClawApiKeySource = OpenClawApiKeySource.OpenAI,
            AgentSessionId = "oc-thread", CallbackToken = "callback-oc"
        };
        var claude = new SessionRecord
        {
            Id = "claude-session", Owner = "alice", Title = "Claude", Mode = SessionMode.Interactive,
            Agent = AgentKind.Claude, AuthMode = AgentAuthMode.Subscription,
            OpenClawApiKeySource = null,
            AgentSessionId = "claude-thread", CallbackToken = "callback-claude"
        };

        await database.UpsertSessionAsync(openClaw);
        await database.UpsertSessionAsync(claude);

        var storedOpenClaw = await database.GetSessionAsync("alice", "openclaw-session");
        var storedClaude = await database.GetSessionAsync("alice", "claude-session");

        Assert.NotNull(storedOpenClaw);
        Assert.Equal(OpenClawApiKeySource.OpenAI, storedOpenClaw!.OpenClawApiKeySource);
        Assert.NotNull(storedClaude);
        Assert.Null(storedClaude!.OpenClawApiKeySource);
    }

    // The recipient counts down to the same moment as the owner, whatever the deadline is counted from.
    [PostgreSqlTheory]
    [InlineData("start", null, null)]
    [InlineData("lastActivity", null, null)]
    [InlineData("lastActivity", "2026-12-02T10:00:00Z", null)]
    [InlineData("lastActivity", "2026-12-02T10:00:00Z", "2026-12-02T11:00:00Z")]
    public async Task Deadline_IsTheOwnersInEveryShareQuery(string from, string? used, string? worked)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("owner-a", "session-a");
        await database.AddSessionAsync("owner-a", "kept");
        await database.AddUserAsync("recipient");
        await database.ExecuteAsync($"""
            UPDATE sessions SET auto_delete_after_seconds = 7200, auto_delete_from = '{from}',
                last_activity_at = {(used is null ? "NULL" : $"'{used}'")}, agent_working_at = {(worked is null ? "NULL" : $"'{worked}'")}
            WHERE id = 'session-a'
            """);
        var owners = SessionExpiry.ExpiresAt((await database.GetSessionAsync("owner-a", "session-a"))!);
        Assert.NotNull(owners);
        await database.Shares.UpsertDirectAsync("owner-a", "session-a", "recipient", ShareRole.Viewer);
        await database.Shares.UpsertDirectAsync("owner-a", "kept", "recipient", ShareRole.Viewer);

        var listed = await new SessionSharingService(database.Shares, new FakeEnterpriseLicense(true), null).ListSharedWithAsync("recipient");
        var shared = Assert.Single(listed, session => session.Id == "session-a");
        Assert.Equal((7200, from, owners), (shared.AutoDeleteAfterSeconds, shared.AutoDeleteFrom, shared.ExpiresAt));
        Assert.Null(Assert.Single(listed, session => session.Id == "kept").ExpiresAt);
        var direct = await database.Shares.FindUserAccessAsync("recipient", "session-a");
        Assert.Equal(owners, SessionExpiry.ExpiresAt(direct!.Session));
    }

    // #361: the open question dialog is written only through its own update, so an edit that
    // writes back an older copy of the record cannot reopen an answered one; every share query
    // reads it after the columns it appends (role, link id, token hash) moved behind it.
    [PostgreSqlFact]
    public async Task QuestionDialog_RoundTripsApartFromUpsertAndReachesEveryShareQuery()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("owner-a", "session-a");
        await database.AddUserAsync("recipient");
        var stale = await database.GetSessionAsync("owner-a", "session-a");
        Assert.False(stale!.QuestionOpen);
        Assert.Null(stale.QuestionTitle);

        await database.Sessions.SetQuestionDialogAsync("session-a", true, "Which database?");
        await database.UpsertSessionAsync(stale);
        var open = await database.GetSessionAsync("owner-a", "session-a");
        Assert.True(open!.QuestionOpen);
        Assert.Equal("Which database?", open.QuestionTitle);
        Assert.False(open.QuestionPending);

        await database.Shares.UpsertDirectAsync("owner-a", "session-a", "recipient", ShareRole.Collaborator);
        var link = await database.Shares.CreateLinkAsync("owner-a", "session-a", ShareRole.Viewer, null);
        var shared = Assert.Single(await database.Shares.ListSharedWithAsync("recipient"));
        Assert.Equal(ShareRole.Collaborator, shared.Role);
        var direct = await database.Shares.FindUserAccessAsync("recipient", "session-a");
        Assert.Equal(ShareRole.Collaborator, direct!.Role);
        var byToken = await database.Shares.FindTokenAccessAsync(link.Token);
        Assert.Equal(ShareRole.Viewer, byToken!.Role);
        foreach (var session in new[] { shared.Session, direct.Session, byToken.Session })
        {
            Assert.True(session.QuestionOpen);
            Assert.Equal("Which database?", session.QuestionTitle);
            Assert.Equal("callback-session-a", session.CallbackToken);
        }

        await database.Sessions.SetQuestionDialogAsync("session-a", false, "ignored");
        var closed = await database.GetSessionAsync("owner-a", "session-a");
        Assert.False(closed!.QuestionOpen);
        Assert.Null(closed.QuestionTitle);
        await database.Sessions.SetQuestionDialogAsync("session-a", true, null);
        Assert.Equal("", (await database.GetSessionAsync("owner-a", "session-a"))!.QuestionTitle);
    }

    [PostgreSqlFact]
    public async Task OwnerAccess_MapsProviderNeutralSessionId_WhenLegacyClaudeIdIsNull()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var record = new SessionRecord
        {
            Id = "codex-owner-session",
            Owner = "owner-a",
            Title = "Codex",
            Mode = SessionMode.Interactive,
            Agent = AgentKind.Codex,
            AuthMode = AgentAuthMode.Subscription,
            AgentSessionId = "codex-thread",
            CallbackToken = "synthetic-callback"
        };

        await database.UpsertSessionAsync(record);
        var access = await database.Shares.FindUserAccessAsync(record.Owner, record.Id);

        Assert.NotNull(access);
        Assert.Equal("codex-thread", access!.Session.AgentSessionId);
        Assert.Null(access.Session.ClaudeSessionId);
    }
}

[AttributeUsage(AttributeTargets.Method)]
public sealed class PostgreSqlFactAttribute : FactAttribute
{
    public const string ConnectionStringEnvironmentVariable =
        "AGENTHUB_TEST_POSTGRES_CONNECTION_STRING";

    public PostgreSqlFactAttribute()
    {
        if (string.IsNullOrWhiteSpace(
                Environment.GetEnvironmentVariable(ConnectionStringEnvironmentVariable)))
        {
            Skip = $"Set {ConnectionStringEnvironmentVariable} to run PostgreSQL integration tests.";
        }
    }
}

internal sealed class PostgresSharingDatabase : IAsyncDisposable
{
    private readonly string _baseConnectionString;
    private readonly string _schema;
    private readonly string _connectionString;
    private readonly PostgresSessionStore _sessions;
    private readonly UserDirectory _users;

    private PostgresSharingDatabase(
        string baseConnectionString,
        string schema,
        string connectionString,
        SessionShareStore shares,
        PostgresSessionStore sessions,
        UserDirectory users,
        PostgresProjectStore projects,
        AgentHub.Api.Ee.Identity.UserGroupStore groups)
    {
        Projects = projects;
        Groups = groups;
        _baseConnectionString = baseConnectionString;
        _schema = schema;
        _connectionString = connectionString;
        Shares = shares;
        _sessions = sessions;
        _users = users;
    }

    /// <summary>Background work that still uses the schema. Dropping it underneath ends in a deadlock now and then.</summary>
    public List<Func<Task>> BeforeDrop { get; } = [];

    public SessionShareStore Shares { get; }

    public PostgresProjectStore Projects { get; }

    public AgentHub.Api.Ee.Identity.UserGroupStore Groups { get; }

    /// <summary>The session store itself, for tests of its own operations (touch, expiry listing).</summary>
    public PostgresSessionStore Sessions => _sessions;

    /// <summary>Configuration pointing at this test schema, for components built from one.</summary>
    public IConfiguration Configuration => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?> { ["ConnectionStrings:Postgres"] = _connectionString })
        .Build();

    public static async Task<PostgresSharingDatabase> CreateAsync(bool pooling = true)
    {
        var baseConnectionString = Environment.GetEnvironmentVariable(
            PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable);
        if (string.IsNullOrWhiteSpace(baseConnectionString))
        {
            throw new InvalidOperationException(
                $"{PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable} is required.");
        }

        var schema = $"sharing_test_{Guid.NewGuid():N}";
        await using (var connection = new NpgsqlConnection(baseConnectionString))
        {
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand($"CREATE SCHEMA \"{schema}\"", connection);
            await command.ExecuteNonQueryAsync();
        }

        var builder = new NpgsqlConnectionStringBuilder(baseConnectionString)
        {
            SearchPath = schema,
            // Proof hosts create several stores per schema; retaining each pool exhausts CI connections.
            Pooling = pooling,
            // The stores never close their pools: left at five minutes, the idle connections of finished tests
            // add up to CI's max_connections (53300).
            ConnectionIdleLifetime = 5, ConnectionPruningInterval = 1
        };
        var connectionString = builder.ConnectionString;
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = connectionString
            })
            .Build();
        var sessions = new PostgresSessionStore(configuration);
        var users = new UserDirectory(configuration);
        // Project shares (#409) reference projects and read group memberships; in the backend
        // both stores initialise before SessionShareStore.
        var projects = new PostgresProjectStore(configuration);
        var groups = new AgentHub.Api.Ee.Identity.UserGroupStore(configuration);
        var shares = new SessionShareStore(
            configuration,
            NullLogger<SessionShareStore>.Instance);

        try
        {
            await sessions.InitializeAsync();
            await users.InitializeAsync();
            await projects.InitializeAsync();
            await groups.InitializeAsync();
            await shares.InitializeAsync();
            return new PostgresSharingDatabase(
                baseConnectionString,
                schema,
                connectionString,
                shares,
                sessions,
                users,
                projects,
                groups);
        }
        catch
        {
            await DropSchemaAsync(baseConnectionString, schema);
            throw;
        }
    }

    public Task AddSessionAsync(string owner, string id)
        => _sessions.UpsertAsync(new SessionRecord
        {
            Id = id,
            Owner = owner,
            Title = id,
            Mode = SessionMode.Interactive,
            ClaudeSessionId = $"claude-{id}",
            CallbackToken = $"callback-{id}"
        });

    /// <summary>Stores a session, and its project when there is none of that id: a session cannot be put into one that
    /// does not exist.</summary>
    public async Task UpsertSessionAsync(SessionRecord record)
    {
        if (record.ProjectId is { } project)
            await ExecuteAsync("INSERT INTO projects (id, owner, name) VALUES (@id, @owner, @id) ON CONFLICT DO NOTHING",
                new NpgsqlParameter("id", project), new NpgsqlParameter("owner", record.Owner));
        await _sessions.UpsertAsync(record);
    }

    public Task<SessionRecord?> GetSessionAsync(string owner, string id) => _sessions.GetAsync(owner, id);
    public Task AddUserAsync(string owner)
        => _users.RecordLoginAsync(owner, $"{owner}@example.test", owner);

    public async Task ExecuteAsync(string sql, params NpgsqlParameter[] parameters)
    {
        await using var connection = new NpgsqlConnection(_connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        command.Parameters.AddRange(parameters);
        await command.ExecuteNonQueryAsync();
    }

    public async Task<T> ScalarAsync<T>(string sql, params NpgsqlParameter[] parameters)
    {
        await using var connection = new NpgsqlConnection(_connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        command.Parameters.AddRange(parameters);
        var result = await command.ExecuteScalarAsync();
        if (result is null || result is DBNull)
            return default!;
        return (T)result;
    }

    public async ValueTask DisposeAsync()
    {
        foreach (var finish in BeforeDrop) await finish();
        await DropSchemaAsync(_baseConnectionString, _schema);
    }

    public async Task<long> TerminateLockHolderAsync(string id, long seed)
    {
        await using var connection = new NpgsqlConnection(Configuration.GetConnectionString("Postgres"));
        await connection.OpenAsync();
        // pg_locks spans the server. Another database can hold the same key independently.
        await using var command = new NpgsqlCommand("""
            SELECT count(pg_terminate_backend(pid)) FROM pg_locks
            WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND locktype = 'advisory' AND granted AND objsubid = 1
              AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(@id, @seed)
            """, connection);
        command.Parameters.AddWithValue("id", id);
        command.Parameters.AddWithValue("seed", seed);
        return (long)(await command.ExecuteScalarAsync())!;
    }

    private static async Task DropSchemaAsync(string connectionString, string schema)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            $"DROP SCHEMA IF EXISTS \"{schema}\" CASCADE",
            connection);
        await command.ExecuteNonQueryAsync();
    }
}
