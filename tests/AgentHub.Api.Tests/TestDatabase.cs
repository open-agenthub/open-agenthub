using Npgsql;

namespace AgentHub.Api.Tests;

/// <summary>The end of a database that one test had to itself.</summary>
internal static class TestDatabase
{
    public static async Task DropAsync(string server, string name)
    {
        await using var connection = new NpgsqlConnection(new NpgsqlConnectionStringBuilder(server) { Pooling = false }.ConnectionString);
        await connection.OpenAsync();
        // DROP DATABASE first waits for a checkpoint of the whole server, so its time depends on what the parallel tests
        // have written. With the default limit of 30 s a test failed here after everything it checks had passed.
        await using var command = new NpgsqlCommand($"DROP DATABASE IF EXISTS {name} WITH (FORCE)", connection) { CommandTimeout = 0 };
        await command.ExecuteNonQueryAsync();
    }
}
