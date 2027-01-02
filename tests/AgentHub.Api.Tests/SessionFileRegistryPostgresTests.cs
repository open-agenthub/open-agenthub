using AgentHub.Api.Files;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

public sealed class SessionFileRegistryPostgresTests
{
    [PostgreSqlFact]
    public async Task Insert_get_and_list_are_scoped_to_the_session()
    {
        await using var db = await SessionFilePostgresFixture.CreateAsync();
        await db.Registry.InsertAsync(File("f1", "s1"));
        await db.Registry.InsertAsync(File("f2", "s2"));

        Assert.NotNull(await db.Registry.GetAsync("s1", "f1"));
        Assert.Null(await db.Registry.GetAsync("s2", "f1"));
        var files = await db.Registry.ListAsync("s1");
        Assert.Single(files);
        Assert.Equal("f1", files[0].Id);
    }

    [PostgreSqlFact]
    public async Task Presentation_revision_increases_and_never_returns_a_stale_selection()
    {
        await using var db = await SessionFilePostgresFixture.CreateAsync();
        // Only a Ready file can be presented — a Reserved one is rejected by design.
        await db.Registry.InsertAsync(File("f1", "s1", SessionFileState.Ready));

        var first = await db.Registry.SetPresentationAsync("s1", "f1", "alice");
        var second = await db.Registry.SetPresentationAsync("s1", null, "alice");

        Assert.Equal(1, first.Revision);
        Assert.Equal(2, second.Revision);
        Assert.Null((await db.Registry.GetPresentationAsync("s1"))!.FileId);
    }

    [PostgreSqlFact]
    public async Task Ready_usage_excludes_failed_expired_and_deleted_rows()
    {
        await using var db = await SessionFilePostgresFixture.CreateAsync();
        await db.SeedAsync(
            File("ready", "s1", SessionFileState.Ready, 11),
            File("failed", "s1", SessionFileState.Failed, 13),
            File("expired", "s1", SessionFileState.Expired, 17),
            File("gone", "s1", SessionFileState.Deleted, 19));

        Assert.Equal(new SessionFileUsage(1, 11), await db.Registry.GetUsageAsync("s1"));
    }

    [PostgreSqlFact]
    public async Task Transition_only_changes_the_expected_state()
    {
        await using var db = await SessionFilePostgresFixture.CreateAsync();
        await db.Registry.InsertAsync(File("f1", "s1", SessionFileState.Reserved));

        Assert.False(await db.Registry.TransitionAsync(
            "s1", "f1", SessionFileState.Uploading, SessionFileState.Ready,
            "image/png", 10));
        Assert.True(await db.Registry.TransitionAsync(
            "s1", "f1", SessionFileState.Reserved, SessionFileState.Ready,
            "image/png", 10));
        Assert.Equal(SessionFileState.Ready, (await db.Registry.GetAsync("s1", "f1"))!.State);
    }

    [PostgreSqlFact]
    public async Task Preview_claim_and_link_update_the_source_and_derivative()
    {
        await using var db = await SessionFilePostgresFixture.CreateAsync();
        await db.Registry.InsertAsync(File(
            "source", "s1", SessionFileState.Ready, 10, SessionFilePreviewState.Queued));
        await db.Registry.InsertAsync(File("preview", "s1", SessionFileState.Ready, 5));

        var claimed = await db.Registry.ClaimPreviewAsync();
        Assert.Equal("source", claimed!.Id);
        Assert.Equal(SessionFilePreviewState.Converting,
            (await db.Registry.GetAsync("s1", "source"))!.PreviewState);

        await db.Registry.LinkPreviewAsync("source", "preview", succeeded: true);
        var linked = await db.Registry.GetAsync("s1", "source");
        Assert.Equal(SessionFilePreviewState.Ready, linked!.PreviewState);
        Assert.Equal("preview", linked.PreviewFileId);
    }

    [PostgreSqlFact]
    public async Task Expiry_and_session_deletion_return_or_hide_the_affected_rows()
    {
        await using var db = await SessionFilePostgresFixture.CreateAsync();
        await db.Registry.InsertAsync(File("old", "s1", createdAt: DateTime.UtcNow.AddHours(-1)));
        await db.Registry.InsertAsync(File("fresh", "s1", createdAt: DateTime.UtcNow));

        var expired = await db.Registry.ExpireReservationsAsync(DateTime.UtcNow.AddMinutes(-30));
        Assert.Single(expired);
        Assert.Equal("old", expired[0].Id);

        await db.Registry.MarkSessionDeletedAsync("s1");
        Assert.Empty(await db.Registry.ListAsync("s1"));
    }

    [PostgreSqlFact]
    public async Task Stream_tickets_round_trip_are_swept_when_expired_and_end_with_their_file()
    {
        await using var db = await SessionFilePostgresFixture.CreateAsync();
        await db.Registry.InsertAsync(File("f1", "s1", SessionFileState.Ready));
        var live = new SessionFileStreamTicket("live", "s1", "f1", "alice", DateTime.UtcNow.AddHours(1));
        await db.Registry.InsertStreamTicketAsync(
            new SessionFileStreamTicket("stale", "s1", "f1", "alice", DateTime.UtcNow.AddMinutes(-1)));
        await db.Registry.InsertStreamTicketAsync(live);

        var read = await db.Registry.GetStreamTicketAsync("live");
        Assert.Equal(live with { ExpiresAt = read!.ExpiresAt }, read);
        Assert.True(Math.Abs((read.ExpiresAt - live.ExpiresAt).TotalSeconds) < 1);
        // Issuing the second ticket removed the expired first one.
        Assert.Null(await db.Registry.GetStreamTicketAsync("stale"));

        await using (var connection = new NpgsqlConnection(db.ConnectionString))
        {
            await connection.OpenAsync();
            await using var delete = new NpgsqlCommand("DELETE FROM session_files WHERE id = 'f1'", connection);
            await delete.ExecuteNonQueryAsync();
        }
        Assert.Null(await db.Registry.GetStreamTicketAsync("live"));
    }

    [PostgreSqlFact]
    public async Task Agent_removes_only_its_own_outputs_and_keeps_old_projections()
    {
        await using var db = await SessionFilePostgresFixture.CreateAsync();
        var registry = db.Registry;
        var agent = File("a", "s", SessionFileState.Ready) with
            { Creator = "agent", Source = "agent", Name = "x\r\n\u202ey.png" };
        await db.SeedAsync(agent, agent with { Id = "b", State = SessionFileState.Failed },
            agent with { Id = "c", State = SessionFileState.Uploading },
            agent with { Id = "d", Creator = "alice" }, agent with { Id = "e", Source = "user" },
            agent with { Id = "f", Source = "browser" }, agent with { Id = "g", SessionId = "another" });
        var batch = Guid.NewGuid();
        foreach (var id in new[] { "c", "d", "e", "f", "g" })
            Assert.Empty((await registry.RemoveAgentFileAsync("s", "alice", id, batch, default)).Removed);
        foreach (var id in new[] { "a", "b" })
            Assert.Single((await registry.RemoveAgentFileAsync("s", "alice", id, batch, default)).Removed);
        var receipt = Assert.Single(await registry.DeletionsAsync("s", default));
        Assert.Equal(2, receipt.Ids.Length);
        Assert.All(receipt.Names, name => Assert.Equal("xy.png", name));

        await using var connection = new NpgsqlConnection(db.ConnectionString);
        await connection.OpenAsync();
        await using var old = new NpgsqlCommand("""
            SELECT id, session_id, owner, name, extension, declared_mime_type, detected_mime_type,
                size, storage_kind, storage_locator, state, preview_state, preview_file_id,
                creator, source, created_at, completed_at, expires_at
            FROM session_files WHERE id = 'a'
            """, connection);
        await using var reader = await old.ExecuteReaderAsync();
        Assert.True(await reader.ReadAsync());
        Assert.Equal(18, reader.FieldCount);
        Assert.Equal("Deleted", reader.GetString(10));
    }

    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Presentation_and_agent_removal_exclude_each_other_on_two_hubs(bool presentFirst)
    {
        await using var db = await SessionFilePostgresFixture.CreateAsync();
        var other = new PostgresSessionFileRegistry(new ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string, string?> { ["ConnectionStrings:Postgres"] = db.ConnectionString }).Build());
        await db.Registry.InsertAsync(File("preview", "s", SessionFileState.Ready) with { Source = "office-preview" });
        await db.Registry.InsertAsync(File("source", "s", SessionFileState.Ready) with
            { Creator = "agent", Source = "agent", PreviewFileId = "preview" });
        if (presentFirst)
        {
            foreach (var id in new[] { "source", "preview" })
            {
                await other.SetPresentationAsync("s", id, "alice");
                var refused = await db.Registry.RemoveAgentFileAsync("s", "alice", "source", Guid.NewGuid(), default);
                Assert.Contains("dismiss_presentation", refused.Reason);
                Assert.Equal(id, (await other.GetPresentationAsync("s"))!.FileId);
            }
            await other.SetPresentationAsync("s", null, "alice");
        }
        var result = await db.Registry.RemoveAgentFileAsync("s", "alice", "source", Guid.NewGuid(), default);
        Assert.Equal(2, result.Removed.Length);
        foreach (var id in new[] { "source", "preview" })
            await Assert.ThrowsAsync<KeyNotFoundException>(() => other.SetPresentationAsync("s", id, "alice"));
    }

    private static SessionFileRecord File(
        string id,
        string sessionId,
        SessionFileState state = SessionFileState.Reserved,
        long size = 10,
        SessionFilePreviewState previewState = SessionFilePreviewState.None,
        DateTime? createdAt = null) => new(
            id, sessionId, "alice", $"{id}.png", ".png", "image/png",
            state == SessionFileState.Ready ? "image/png" : null, size,
            SessionFileStorageKind.Pod, $"{id}/{id}.png", state, previewState,
            null, "alice", "user", createdAt ?? DateTime.UtcNow,
            state == SessionFileState.Ready ? DateTime.UtcNow : null,
            DateTime.UtcNow.AddHours(1));
}

internal sealed class SessionFilePostgresFixture : IAsyncDisposable
{
    private readonly string _baseConnectionString;
    private readonly string _schema;

    private SessionFilePostgresFixture(
        string baseConnectionString,
        string schema,
        string schemaConnectionString,
        PostgresSessionFileRegistry registry)
    {
        _baseConnectionString = baseConnectionString;
        _schema = schema;
        ConnectionString = schemaConnectionString;
        Registry = registry;
    }

    public PostgresSessionFileRegistry Registry { get; }

    /// <summary>Scoped to this fixture's schema, for collaborators that open their own connection.</summary>
    public string ConnectionString { get; }

    public static async Task<SessionFilePostgresFixture> CreateAsync()
    {
        var baseConnectionString = Environment.GetEnvironmentVariable(
            PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable);
        if (string.IsNullOrWhiteSpace(baseConnectionString))
        {
            throw new InvalidOperationException(
                $"{PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable} is required.");
        }

        var schema = $"session_files_test_{Guid.NewGuid():N}";
        await using (var connection = new NpgsqlConnection(baseConnectionString))
        {
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand($"CREATE SCHEMA \"{schema}\"", connection);
            await command.ExecuteNonQueryAsync();
        }

        var builder = new NpgsqlConnectionStringBuilder(baseConnectionString)
        {
            SearchPath = schema,
        };
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = builder.ConnectionString,
            })
            .Build();
        var registry = new PostgresSessionFileRegistry(configuration);

        try
        {
            await registry.InitializeAsync();
            return new SessionFilePostgresFixture(
                baseConnectionString, schema, builder.ConnectionString, registry);
        }
        catch
        {
            await DropSchemaAsync(baseConnectionString, schema);
            throw;
        }
    }

    public async Task SeedAsync(params SessionFileRecord[] files)
    {
        foreach (var file in files)
        {
            await Registry.InsertAsync(file);
        }
    }

    public ValueTask DisposeAsync() =>
        new(DropSchemaAsync(_baseConnectionString, _schema));

    private static async Task DropSchemaAsync(string connectionString, string schema)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            $"DROP SCHEMA IF EXISTS \"{schema}\" CASCADE", connection);
        await command.ExecuteNonQueryAsync();
    }
}
