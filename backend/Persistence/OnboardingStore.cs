using System.Text.Json;
using AgentHub.Api.Models;
using Npgsql;
using NpgsqlTypes;

namespace AgentHub.Api.Persistence;

/// <summary>Where each user is in the getting-started guide (docs/onboarding-guide.md). Kept in
/// Postgres rather than in the browser so the guide does not reappear on every new device and
/// can still find the demo sessions it started.</summary>
public sealed class OnboardingStore(IConfiguration configuration)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        await SchemaScript.ApplyAsync(_db, nameof(OnboardingStore), """
            CREATE TABLE IF NOT EXISTS user_onboarding (
                owner TEXT PRIMARY KEY,
                state JSONB NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            """, ct);
    }

    /// <summary>Null when the user was never shown the guide — the one case in which it opens by itself.</summary>
    public async Task<OnboardingState?> GetAsync(string owner, CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand("SELECT state::text FROM user_onboarding WHERE owner = @owner");
        command.Parameters.AddWithValue("owner", owner);
        return await command.ExecuteScalarAsync(ct) is string json
            ? JsonSerializer.Deserialize<OnboardingState>(json, JsonSerializerOptions.Web)
            : null;
    }

    public async Task SetAsync(string owner, OnboardingState state, CancellationToken ct = default)
    {
        await using var command = _db.CreateCommand("""
            INSERT INTO user_onboarding (owner, state, updated_at) VALUES (@owner, @state, now())
            ON CONFLICT (owner) DO UPDATE SET state = EXCLUDED.state, updated_at = now()
            """);
        command.Parameters.AddWithValue("owner", owner);
        command.Parameters.AddWithValue("state", NpgsqlDbType.Jsonb, JsonSerializer.Serialize(state, JsonSerializerOptions.Web));
        await command.ExecuteNonQueryAsync(ct);
    }
}
