using AgentHub.Api.Ee.Identity;
using AgentHub.Api.Ee.Library;
using AgentHub.Api.Library;
using AgentHub.Api.Persistence;
using AgentHub.Api.Storage;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

public class LibraryStoresPostgresTests
{
    private static SaveMcpServerRequest RawRequest(
        string name,
        string? description = null,
        string configJson = "{\"type\":\"http\",\"url\":\"https://docs.example.test\"}",
        string? secretJson = null) =>
        new(name, description, "raw", configJson, secretJson);

    private static SaveMcpServerRequest ApiRequest(
        string name,
        string? description = null,
        string configJson = "{\"specType\":\"openapi\",\"specUrl\":\"https://api.example.test/openapi.json\"}",
        string? secretJson = null) =>
        new(name, description, "api", configJson, secretJson);

    [Fact]
    public async Task InMemory_Create_ListByOwner_IsOwnerScoped()
    {
        var store = new InMemoryMcpServerStore();
        await store.CreateAsync("alice", RawRequest("docs", "Documentation search"));
        await store.CreateAsync("bob", RawRequest("other"));

        var alice = await store.ListByOwnerAsync("alice");
        Assert.Single(alice);
        Assert.Equal("docs", alice[0].Name);
        Assert.Equal("raw", alice[0].Kind);
        Assert.Empty(await store.ListByOwnerAsync("carol"));
    }

    [Fact]
    public async Task InMemory_GetMany_ReturnsMatchingIds_RegardlessOfOwner()
    {
        var store = new InMemoryMcpServerStore();
        var a = await store.CreateAsync("alice", RawRequest("alpha"));
        var b = await store.CreateAsync("bob", ApiRequest("beta", secretJson: "{\"token\":\"t\"}"));
        await store.CreateAsync("alice", RawRequest("gamma"));

        var many = await store.GetManyAsync([b.Id, a.Id, "missing"]);
        Assert.Equal(2, many.Count);
        Assert.Equal(["alpha", "beta"], many.Select(r => r.Name).ToArray());
        Assert.Equal("api", many.Single(r => r.Id == b.Id).Kind);
        Assert.Equal("{\"token\":\"t\"}", many.Single(r => r.Id == b.Id).SecretJson);
    }

    [Fact]
    public async Task InMemory_Update_IsOwnerScoped_AndPersistsKindSecret()
    {
        var store = new InMemoryMcpServerStore();
        var created = await store.CreateAsync("alice", RawRequest("docs"));

        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            store.UpdateAsync("bob", created.Id, RawRequest("stolen")));

        var updated = await store.UpdateAsync(
            "alice", created.Id,
            ApiRequest("docs2", "x", secretJson: "{\"token\":\"secret\"}"));
        Assert.Equal("docs2", updated.Name);
        Assert.Equal("api", updated.Kind);
        Assert.Equal("{\"token\":\"secret\"}", updated.SecretJson);
        Assert.Contains("specUrl", updated.ConfigJson);
    }

    [Fact]
    public async Task InMemory_Delete_IsOwnerScoped()
    {
        var store = new InMemoryMcpServerStore();
        var created = await store.CreateAsync("alice", RawRequest("docs"));

        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            store.DeleteAsync("bob", created.Id));
        Assert.Single(await store.ListByOwnerAsync("alice"));

        await store.DeleteAsync("alice", created.Id);
        Assert.Empty(await store.ListByOwnerAsync("alice"));
    }

    [Fact]
    public async Task InMemory_Create_RejectsDuplicateNamePerOwner_CaseInsensitive()
    {
        var store = new InMemoryMcpServerStore();
        await store.CreateAsync("alice", RawRequest("Docs"));
        await store.CreateAsync("bob", RawRequest("docs")); // other owner OK

        var error = await Assert.ThrowsAsync<ArgumentException>(() =>
            store.CreateAsync("alice", RawRequest("docs")));
        Assert.Contains("already exists", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task InMemory_Update_RejectsDuplicateNamePerOwner()
    {
        var store = new InMemoryMcpServerStore();
        await store.CreateAsync("alice", RawRequest("alpha"));
        var beta = await store.CreateAsync("alice", RawRequest("beta"));

        var error = await Assert.ThrowsAsync<ArgumentException>(() =>
            store.UpdateAsync("alice", beta.Id, RawRequest("ALPHA")));
        Assert.Contains("already exists", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [PostgreSqlFact]
    public async Task McpServerStore_CrudIsOwnerScoped()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        var created = await db.McpServers.CreateAsync(
            "alice", RawRequest("docs", "Documentation search"));

        Assert.Single(await db.McpServers.ListByOwnerAsync("alice"));
        Assert.Empty(await db.McpServers.ListByOwnerAsync("bob"));

        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            db.McpServers.UpdateAsync("bob", created.Id, RawRequest("docs")));
        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            db.McpServers.DeleteAsync("bob", created.Id));

        var updated = await db.McpServers.UpdateAsync(
            "alice", created.Id, RawRequest("docs2", "x", "{\"command\":\"npx\"}"));
        Assert.Equal("docs2", updated.Name);

        await db.McpServers.DeleteAsync("alice", created.Id);
        Assert.Empty(await db.McpServers.ListByOwnerAsync("alice"));
    }

    [PostgreSqlFact]
    public async Task McpServerStore_ANameFromBeforeTheRuleKeepsWorking()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        await Assert.ThrowsAsync<ArgumentException>(() => db.McpServers.CreateAsync("alice", RawRequest("c/slash")));
        var created = await db.McpServers.CreateAsync("alice", RawRequest("docs.example"));
        await db.ScalarAsync<object?>("UPDATE mcp_servers SET name = 'c/slash' WHERE id = @id", new NpgsqlParameter("id", created.Id));

        Assert.Equal("changed", (await db.McpServers.UpdateAsync("alice", created.Id, RawRequest("c/slash", "changed"))).Description);
        await Assert.ThrowsAsync<ArgumentException>(() =>
            db.McpServers.UpdateAsync("alice", created.Id, RawRequest("c/other")));
        Assert.Equal("c_slash", (await db.McpServers.UpdateAsync("alice", created.Id, RawRequest("c_slash"))).Name);
    }

    [PostgreSqlFact]
    public async Task McpServerStore_PersistsKindAndSecretJson()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        const string canary = "Q7mV4xN9bK2pR8tW5zH3cF6jL1sD0yUa";
        var plaintext = $$"""{"token":"{{canary}}"}""";
        var created = await db.McpServers.CreateAsync(
            "alice",
            ApiRequest("gateway", "API wrap", secretJson: plaintext));

        Assert.Equal("api", created.Kind);
        Assert.Equal(plaintext, created.SecretJson);

        var listed = Assert.Single(await db.McpServers.ListByOwnerAsync("alice"));
        Assert.Equal("api", listed.Kind);
        Assert.Equal(plaintext, listed.SecretJson);

        var kind = await db.ScalarAsync<string>(
            "SELECT kind FROM mcp_servers WHERE id = @id", new NpgsqlParameter("id", created.Id));
        var secretAtRest = await db.ScalarAsync<string?>(
            "SELECT secret_json FROM mcp_servers WHERE id = @id", new NpgsqlParameter("id", created.Id));
        Assert.Equal("api", kind);
        Assert.NotNull(secretAtRest);
        Assert.NotEqual(plaintext, secretAtRest);
        // A short token can occur by chance in randomized base64 ciphertext.
        Assert.DoesNotContain(canary, secretAtRest);

        var preserved = await db.McpServers.UpdateAsync(
            "alice", created.Id, ApiRequest("gateway", secretJson: null));
        Assert.Equal(plaintext, preserved.SecretJson);

        var cleared = await db.McpServers.UpdateAsync(
            "alice", created.Id, ApiRequest("gateway", secretJson: ""));
        Assert.Null(cleared.SecretJson);
        var clearedAtRest = await db.ScalarAsync<string?>(
            "SELECT secret_json FROM mcp_servers WHERE id = @id", new NpgsqlParameter("id", created.Id));
        Assert.Null(clearedAtRest);
    }

    [PostgreSqlFact]
    public async Task McpServerStore_GetMany_CrossOwner()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        var a = await db.McpServers.CreateAsync("alice", RawRequest("alpha"));
        var b = await db.McpServers.CreateAsync(
            McpServerRecord.OrgOwner, ApiRequest("org-api"));
        await db.McpServers.CreateAsync("alice", RawRequest("gamma"));

        var many = await db.McpServers.GetManyAsync([b.Id, a.Id, "missing"]);
        Assert.Equal(["alpha", "org-api"], many.Select(r => r.Name).ToArray());
    }

    [PostgreSqlFact]
    public async Task McpServerStore_OrgOwner_IsQueryable()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        await db.McpServers.CreateAsync(McpServerRecord.OrgOwner, RawRequest("shared"));
        await db.McpServers.CreateAsync("alice", RawRequest("personal"));

        Assert.Single(await db.McpServers.ListByOwnerAsync(McpServerRecord.OrgOwner));
        Assert.Single(await db.McpServers.ListByOwnerAsync("alice"));
    }

    [PostgreSqlFact]
    public async Task McpServerStore_Create_RejectsDuplicateNamePerOwner_CaseInsensitive()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        await db.McpServers.CreateAsync("alice", RawRequest("Docs"));
        await db.McpServers.CreateAsync("bob", RawRequest("docs")); // other owner OK

        var error = await Assert.ThrowsAsync<ArgumentException>(() =>
            db.McpServers.CreateAsync("alice", RawRequest("docs")));
        Assert.Contains("already exists", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [PostgreSqlFact]
    public async Task McpServerStore_Update_RejectsDuplicateNamePerOwner()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        await db.McpServers.CreateAsync("alice", RawRequest("alpha"));
        var beta = await db.McpServers.CreateAsync("alice", RawRequest("beta"));

        var error = await Assert.ThrowsAsync<ArgumentException>(() =>
            db.McpServers.UpdateAsync("alice", beta.Id, RawRequest("ALPHA")));
        Assert.Contains("already exists", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [PostgreSqlFact]
    public async Task LibraryShareStore_SetGet_AndAccessibleViaAllUserGroup()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        await db.EnsureUserAsync("alice");
        await db.EnsureUserAsync("bob");
        await db.Groups.ReplaceGroupsAsync("alice", ["devs"]);

        var viaAll = await db.McpServers.CreateAsync("bob", RawRequest("via-all"));
        var viaUser = await db.McpServers.CreateAsync("bob", RawRequest("via-user"));
        var viaGroup = await db.McpServers.CreateAsync("bob", RawRequest("via-group"));
        var hidden = await db.McpServers.CreateAsync("bob", RawRequest("hidden"));

        await db.Shares.SetSharesAsync(LibraryItemTypes.Mcp, viaAll.Id, all: true, null, null, "bob");
        await db.Shares.SetSharesAsync(LibraryItemTypes.Mcp, viaUser.Id, all: false, ["alice"], null, "bob");
        await db.Shares.SetSharesAsync(LibraryItemTypes.Mcp, viaGroup.Id, all: false, null, ["devs"], "bob");

        var allState = await db.Shares.GetSharesAsync(LibraryItemTypes.Mcp, viaAll.Id);
        Assert.True(allState.All);
        Assert.Empty(allState.Users);
        Assert.Empty(allState.Groups);

        var userState = await db.Shares.GetSharesAsync(LibraryItemTypes.Mcp, viaUser.Id);
        Assert.False(userState.All);
        Assert.Equal(["alice"], userState.Users);

        var groupState = await db.Shares.GetSharesAsync(LibraryItemTypes.Mcp, viaGroup.Id);
        Assert.Equal(["devs"], groupState.Groups);

        var accessible = (await db.Shares.ListAccessibleItemIdsAsync(LibraryItemTypes.Mcp, "alice"))
            .OrderBy(id => id).ToList();
        Assert.Equal(
            new[] { viaAll.Id, viaUser.Id, viaGroup.Id }.OrderBy(id => id),
            accessible);
        Assert.DoesNotContain(hidden.Id, accessible);
    }

    [PostgreSqlFact]
    public async Task LibraryShareStore_RejectsUnknownUserAndGroup()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        var server = await db.McpServers.CreateAsync("bob", RawRequest("docs"));

        var unknownUser = await Assert.ThrowsAsync<ArgumentException>(() =>
            db.Shares.SetSharesAsync(LibraryItemTypes.Mcp, server.Id, false, ["ghost"], null, "bob"));
        Assert.Contains("ghost", unknownUser.Message);

        var unknownGroup = await Assert.ThrowsAsync<ArgumentException>(() =>
            db.Shares.SetSharesAsync(LibraryItemTypes.Mcp, server.Id, false, null, ["nope"], "bob"));
        Assert.Contains("nope", unknownGroup.Message);
    }

    [PostgreSqlFact]
    public async Task LibraryShareStore_DeleteForItem_ClearsShares()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        await db.EnsureUserAsync("alice");
        var server = await db.McpServers.CreateAsync("bob", RawRequest("docs"));
        await db.Shares.SetSharesAsync(LibraryItemTypes.Mcp, server.Id, all: true, null, null, "bob");
        Assert.Contains(server.Id, await db.Shares.ListAccessibleItemIdsAsync(LibraryItemTypes.Mcp, "alice"));

        await db.Shares.DeleteForItemAsync(LibraryItemTypes.Mcp, server.Id);
        Assert.Empty(await db.Shares.ListAccessibleItemIdsAsync(LibraryItemTypes.Mcp, "alice"));
        var state = await db.Shares.GetSharesAsync(LibraryItemTypes.Mcp, server.Id);
        Assert.False(state.All);
        Assert.Empty(state.Users);
        Assert.Empty(state.Groups);
    }

    [PostgreSqlFact]
    public async Task EphemeralApiMcpStore_RegisterGetAndDeleteBySession()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        const string canary = "T6vQ9nB2xK7mR4pH8sF1jL5zD3wC0yUa";
        var secret = $$"""{"token":"{{canary}}"}""";
        await db.EphemeralApiMcps.RegisterAsync(new EphemeralApiMcpEntry(
            "sess-1", "books", "alice",
            """{"specType":"graphql","specUrl":"https://api.example.test/schema.graphql"}""",
            secret));
        await db.EphemeralApiMcps.RegisterAsync(new EphemeralApiMcpEntry(
            "sess-1", "pets", "alice",
            """{"specType":"openapi","specUrl":"https://petstore.example.test/openapi.json"}""",
            null));
        await db.EphemeralApiMcps.RegisterAsync(new EphemeralApiMcpEntry(
            "sess-2", "other", "bob",
            """{"specType":"openapi","specUrl":"https://other.example.test/openapi.json"}""",
            null));

        var books = await db.EphemeralApiMcps.GetAsync("sess-1", "books");
        Assert.NotNull(books);
        Assert.Equal("alice", books.Owner);
        Assert.Equal(secret, books.SecretJson);
        Assert.Equal(2, (await db.EphemeralApiMcps.ListBySessionAsync("sess-1")).Count);

        var secretAtRest = await db.ScalarAsync<string?>(
            "SELECT secret_json FROM ephemeral_api_mcp WHERE session_id = @s AND name = @n",
            new NpgsqlParameter("s", "sess-1"),
            new NpgsqlParameter("n", "books"));
        Assert.NotNull(secretAtRest);
        Assert.NotEqual(secret, secretAtRest);
        Assert.DoesNotContain(canary, secretAtRest);

        await db.EphemeralApiMcps.DeleteBySessionAsync("sess-1");
        Assert.Null(await db.EphemeralApiMcps.GetAsync("sess-1", "books"));
        Assert.Empty(await db.EphemeralApiMcps.ListBySessionAsync("sess-1"));
        Assert.NotNull(await db.EphemeralApiMcps.GetAsync("sess-2", "other"));
    }

    /// <summary>
    /// Mirrors the in-memory contract test. The listing calls this once per request instead of
    /// once per session, so the batched SQL has to produce the same answer as walking the
    /// sessions — including for ids that carry no registration at all.
    /// </summary>
    [PostgreSqlFact]
    public async Task EphemeralApiMcpStore_ListSessionsWithEntries_AnswersInOneQuery()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        await db.EphemeralApiMcps.RegisterAsync(new EphemeralApiMcpEntry(
            "sess-1", "books", "alice",
            """{"specType":"openapi","specUrl":"https://api.example.test/openapi.json"}""",
            null));
        await db.EphemeralApiMcps.RegisterAsync(new EphemeralApiMcpEntry(
            "sess-1", "pets", "alice",
            """{"specType":"openapi","specUrl":"https://petstore.example.test/openapi.json"}""",
            null));
        await db.EphemeralApiMcps.RegisterAsync(new EphemeralApiMcpEntry(
            "sess-2", "other", "bob",
            """{"specType":"openapi","specUrl":"https://other.example.test/openapi.json"}""",
            null));

        var withEntries = await db.EphemeralApiMcps.ListSessionsWithEntriesAsync(
            ["sess-1", "sess-2", "sess-3"]);

        Assert.Equal(["sess-1", "sess-2"], withEntries.OrderBy(id => id, StringComparer.Ordinal));
        Assert.Empty(await db.EphemeralApiMcps.ListSessionsWithEntriesAsync([]));
        Assert.Empty(await db.EphemeralApiMcps.ListSessionsWithEntriesAsync(["sess-3"]));
    }

    [PostgreSqlFact]
    public async Task SkillStore_FallsBackToPostgres_WithoutObjectStorage()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        var created = await db.Skills.CreateAsync(
            "alice", new SaveSkillRequest("review", "Review helper", "# review skill"));

        Assert.False(created.ContentInS3);
        Assert.Equal("# review skill", await db.Skills.GetContentAsync(created));
    }

    [PostgreSqlFact]
    public async Task SkillStore_RejectsDuplicateNamesPerOwner()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        await db.Skills.CreateAsync("alice", new SaveSkillRequest("review", null, "# a"));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            db.Skills.CreateAsync("alice", new SaveSkillRequest("review", null, "# b")));
        await db.Skills.CreateAsync("bob", new SaveSkillRequest("review", null, "# c"));
    }

    [PostgreSqlFact]
    public async Task ShareStore_SettingsToggleRoundTrips()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        Assert.False(await db.Shares.GetUserSkillPublishingAsync());
        await db.Shares.SetUserSkillPublishingAsync(true);
        Assert.True(await db.Shares.GetUserSkillPublishingAsync());
        await db.Shares.SetUserSkillPublishingAsync(false);
        Assert.False(await db.Shares.GetUserSkillPublishingAsync());
    }
}

internal sealed class FakeArtifactStore(bool enabled) : IArtifactStore
{
    public Dictionary<string, string> Objects { get; } = new();
    public Func<string, Task>? BeforePut { get; set; }

    public string PresignPut(string key, TimeSpan ttl) => "";
    public string PresignGet(string key, TimeSpan ttl) => "";

    public Task<string?> GetTextAsync(string key, CancellationToken ct = default) =>
        Task.FromResult(Objects.GetValueOrDefault(key));

    public async Task<bool> TryPutTextAsync(string key, string text, CancellationToken ct = default)
    {
        if (!enabled) return false;
        if (BeforePut != null) await BeforePut(key);
        Objects[key] = text;
        return true;
    }

    public Task DeleteAsync(string key, CancellationToken ct = default)
    {
        Objects.Remove(key);
        return Task.CompletedTask;
    }
}

internal sealed class PostgresLibraryDatabase : IAsyncDisposable
{
    private readonly string _baseConnectionString;
    private readonly string _schema;
    private readonly string _connectionString;

    public McpServerStore McpServers { get; }
    public EphemeralApiMcpStore EphemeralApiMcps { get; }
    public SkillStore Skills { get; }
    public LibraryShareStore Shares { get; }
    public UserGroupStore Groups { get; }
    public UserDirectory Users { get; }
    public FakeArtifactStore Artifacts { get; }
    /// <summary>For further stores on the same schema.</summary>
    public IConfiguration Configuration => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?> { ["ConnectionStrings:Postgres"] = _connectionString }).Build();

    private PostgresLibraryDatabase(
        string baseConnectionString,
        string schema,
        string connectionString,
        McpServerStore mcpServers,
        EphemeralApiMcpStore ephemeralApiMcps,
        SkillStore skills,
        LibraryShareStore shares,
        UserGroupStore groups,
        UserDirectory users,
        FakeArtifactStore artifacts)
    {
        _baseConnectionString = baseConnectionString;
        _schema = schema;
        _connectionString = connectionString;
        McpServers = mcpServers;
        EphemeralApiMcps = ephemeralApiMcps;
        Skills = skills;
        Shares = shares;
        Groups = groups;
        Users = users;
        Artifacts = artifacts;
    }

    public static async Task<PostgresLibraryDatabase> CreateAsync(bool s3Enabled = false)
    {
        var baseConnectionString = Environment.GetEnvironmentVariable(
            PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable);
        if (string.IsNullOrWhiteSpace(baseConnectionString))
        {
            throw new InvalidOperationException(
                $"{PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable} is required.");
        }

        var schema = $"library_test_{Guid.NewGuid():N}";
        await using (var connection = new NpgsqlConnection(baseConnectionString))
        {
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand($"CREATE SCHEMA \"{schema}\"", connection);
            await command.ExecuteNonQueryAsync();
        }

        var connectionString = new NpgsqlConnectionStringBuilder(baseConnectionString)
        {
            SearchPath = schema,
            Pooling = false
        }.ConnectionString;
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = connectionString
            })
            .Build();

        var secrets = CreateEphemeralSecretProtector();
        var artifacts = new FakeArtifactStore(s3Enabled);
        var mcpServers = new McpServerStore(configuration, secrets);
        var ephemeralApiMcps = new EphemeralApiMcpStore(configuration, secrets);
        var skills = new SkillStore(configuration, artifacts, NullLogger<SkillStore>.Instance);
        var shares = new LibraryShareStore(configuration);
        var groups = new UserGroupStore(configuration);
        var users = new UserDirectory(configuration);
        try
        {
            await mcpServers.InitializeAsync();
            await ephemeralApiMcps.InitializeAsync();
            await skills.InitializeAsync();
            await shares.InitializeAsync();
            await groups.InitializeAsync();
            await users.InitializeAsync();
            return new PostgresLibraryDatabase(
                baseConnectionString, schema, connectionString,
                mcpServers, ephemeralApiMcps, skills, shares, groups, users, artifacts);
        }
        catch
        {
            await DropSchemaAsync(baseConnectionString, schema);
            throw;
        }
    }

    private static IMcpSecretProtector CreateEphemeralSecretProtector()
    {
        var services = new ServiceCollection();
        services.AddDataProtection();
        return new McpSecretProtector(
            services.BuildServiceProvider().GetRequiredService<IDataProtectionProvider>());
    }

    public Task EnsureUserAsync(string owner)
        => Users.RecordLoginAsync(owner, $"{owner}@example.test", owner);

    /// <summary>A connection of the test's own, to hold a transaction open.</summary>
    public async Task<NpgsqlConnection> OpenAsync()
    {
        var connection = new NpgsqlConnection(_connectionString);
        await connection.OpenAsync();
        return connection;
    }

    public async Task<T?> ScalarAsync<T>(string sql, params NpgsqlParameter[] parameters)
    {
        await using var connection = new NpgsqlConnection(_connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        command.Parameters.AddRange(parameters);
        var result = await command.ExecuteScalarAsync();
        if (result is null || result is DBNull)
            return default;
        return (T)result;
    }

    public ValueTask DisposeAsync()
        => new(DropSchemaAsync(_baseConnectionString, _schema));

    private static async Task DropSchemaAsync(string connectionString, string schema)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            $"DROP SCHEMA IF EXISTS \"{schema}\" CASCADE", connection);
        await command.ExecuteNonQueryAsync();
    }
}
