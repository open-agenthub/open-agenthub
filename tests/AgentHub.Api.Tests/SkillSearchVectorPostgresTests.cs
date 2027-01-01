using AgentHub.Api.Library;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

public sealed class SkillSearchVectorPostgresTests
{
    private const string OutOfStep = """
        SELECT count(*) FROM skills WHERE search_vector IS DISTINCT FROM
            to_tsvector('simple', name || ' ' || description || ' ' || search_text)
        """;

    [PostgreSqlFact]
    public async Task OldSkillsAreFoundBeforeAndAfterTheColumnIsFilled()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        var ids = new List<string>();
        for (var i = 0; i < 7; i++)
            ids.Add((await db.Skills.CreateAsync("alice", new SaveSkillRequest($"skill-{i}", "Sample", $"# needle {string.Concat(Enumerable.Repeat("needle ", i))}"))).Id);
        var expected = await Hits(db.Skills, ids);
        Assert.Equal(7, expected.Count);
        Assert.Equal(0, await db.ScalarAsync<long>(OutOfStep));

        await db.ScalarAsync<object>("UPDATE skills SET search_vector = NULL");
        Assert.Equal(expected, await Hits(db.Skills, ids));
        // Two replicas at once, and a save that holds a row meanwhile.
        await using (var other = await db.OpenAsync())
        {
            await using var held = await other.BeginTransactionAsync();
            await using (var save = new NpgsqlCommand("UPDATE skills SET updated_at = updated_at WHERE id = @id", other, held))
            {
                save.Parameters.AddWithValue("id", ids[0]);
                await save.ExecuteNonQueryAsync();
            }
            await Task.WhenAll(db.Skills.FillSearchVectorsAsync(4), db.Skills.FillSearchVectorsAsync(4));
            while (await db.ScalarAsync<long>("SELECT count(*) FROM skills WHERE search_vector IS NULL") > 1)
                await db.Skills.FillSearchVectorsAsync(4);
            Assert.True(await db.Skills.FillSearchVectorsAsync(4), "A row somebody holds is still to do.");
            await held.RollbackAsync();
        }
        while (await db.Skills.FillSearchVectorsAsync(4)) { }
        Assert.Equal(0, await db.ScalarAsync<long>(OutOfStep));
        Assert.Equal(expected, await Hits(db.Skills, ids));
    }

    [PostgreSqlFact]
    public async Task ASaveByAnOlderVersionKeepsTheColumnRight()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        // The older version's statements do not name the column.
        await db.ScalarAsync<object>("INSERT INTO skills (id, owner, name, search_text) VALUES ('old', 'alice', 'old', 'first words')");
        Assert.Single(await db.Skills.SearchAsync(["old"], "first", 10));
        await db.ScalarAsync<object>("UPDATE skills SET search_text = 'second words' WHERE id = 'old'");
        Assert.Empty(await db.Skills.SearchAsync(["old"], "first", 10));
        Assert.Single(await db.Skills.SearchAsync(["old"], "second", 10));
        Assert.Equal(0, await db.ScalarAsync<long>(OutOfStep));
    }

    [PostgreSqlFact]
    public async Task ADatabaseUserWhoMayNotCreateTriggersStartsAndSearchesAsBefore()
    {
        await using var db = await PostgresLibraryDatabase.CreateAsync();
        var schema = (await db.ScalarAsync<string>("SELECT current_schema()::text"))!;
        var role = "limited_" + Guid.NewGuid().ToString("N")[..12];
        var id = (await db.Skills.CreateAsync("alice", new SaveSkillRequest("review", "Sample", "# needle"))).Id;
        await db.ScalarAsync<object>($"""
            DROP TRIGGER skills_search_vector ON skills;
            DROP FUNCTION skills_search_vector();
            ALTER TABLE skills DROP COLUMN search_vector;
            DELETE FROM schema_scripts WHERE name = 'SkillSearchVector';
            CREATE ROLE {role};
            GRANT USAGE, CREATE ON SCHEMA "{schema}" TO {role};
            GRANT ALL ON ALL TABLES IN SCHEMA "{schema}" TO {role};
            ALTER TABLE skills OWNER TO {role};
            REVOKE TRIGGER ON skills FROM {role};
            """);
        try
        {
            var connection = new NpgsqlConnectionStringBuilder(Environment.GetEnvironmentVariable(PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable)!)
            { SearchPath = schema, Pooling = false, Options = $"-c role={role}" }.ConnectionString;
            var configuration = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?> { ["ConnectionStrings:Postgres"] = connection }).Build();
            var store = new SkillStore(configuration, new FakeArtifactStore(false), NullLogger<SkillStore>.Instance);
            await store.InitializeAsync();

            // Nothing of it is left behind half done.
            Assert.Equal(0, await db.ScalarAsync<long>("SELECT count(*) FROM pg_attribute WHERE attrelid = 'skills'::regclass AND attname = 'search_vector'"));
            Assert.False(await store.FillSearchVectorsAsync(10));
            Assert.Single(await store.SearchAsync([id], "needle", 10));
            var saved = await store.CreateAsync("alice", new SaveSkillRequest("second", "Sample", "# needle"));
            Assert.Equal(2, (await store.SearchAsync([id, saved.Id], "needle", 10)).Count);

            await db.ScalarAsync<object>($"GRANT TRIGGER ON skills TO {role}");
            await store.InitializeAsync();
            Assert.True(await store.FillSearchVectorsAsync(10));
            Assert.Equal(2, (await store.SearchAsync([id, saved.Id], "needle", 10)).Count);
            Assert.Equal(0, await db.ScalarAsync<long>(OutOfStep));
        }
        finally
        {
            await db.ScalarAsync<object>($"REASSIGN OWNED BY {role} TO CURRENT_USER; DROP OWNED BY {role}; DROP ROLE {role};");
        }
    }

    private static async Task<List<(string, double)>> Hits(SkillStore store, IReadOnlyCollection<string> ids) =>
        (await store.SearchAsync(ids, "needle", 50)).Select(hit => (hit.Record.Id, hit.Rank)).ToList();
}
