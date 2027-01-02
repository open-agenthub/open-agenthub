using System.Text.Json;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>The person comes from the authenticated request. Only the matching runtime can confirm it.</summary>
public sealed record RunStop(string Id, string Person, string Launch, string Pod, bool Confirmed = false)
{
    [System.Text.Json.Serialization.JsonIgnore]
    public string? StoppedBy => Confirmed ? Person : null;
}

public sealed class RunStops(IConfiguration configuration)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    public async Task<RunStop?> ReserveAsync(SessionRecord session, string person, string launch, string pod, CancellationToken ct)
    {
        // Keep the first person's request across lost responses and concurrent clicks on other replicas.
        await using var cmd = _db.CreateCommand("""
            UPDATE sessions SET run_stop = COALESCE(run_stop, $1::jsonb)
            WHERE id=$2 AND owner=$3 AND callback_token=$4 AND status='Running'
                AND (CASE WHEN $5 THEN run_uid ELSE model_launch END)=$6
                AND (run_stop IS NULL OR (run_stop->>'Pod'=$7
                    AND run_stop->>'Confirmed'='false'))
            RETURNING run_stop::text
            """);
        cmd.Parameters.AddWithValue(JsonSerializer.Serialize(new RunStop(Guid.NewGuid().ToString("N"), person, launch, pod)));
        cmd.Parameters.AddWithValue(session.Id);
        cmd.Parameters.AddWithValue(session.Owner);
        cmd.Parameters.AddWithValue(session.CallbackToken);
        cmd.Parameters.AddWithValue(session.Mode == Models.SessionMode.Scheduled);
        cmd.Parameters.AddWithValue(launch);
        cmd.Parameters.AddWithValue(pod);
        return await cmd.ExecuteScalarAsync(ct) is string json ? JsonSerializer.Deserialize<RunStop>(json) : null;
    }

    // A final report settles the same launch even if the request disappeared. A repeat or a
    // different launch changes nothing, including the completion message already queued.
    public async Task<bool?> FinishAsync(SessionRecord session, string launch, RunStop? stop, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE sessions SET status='Succeeded', updated_at=now(), last_activity_at=now(),
                run_stop=CASE WHEN run_stop->>'Id'=$4 THEN jsonb_set(run_stop,'{Confirmed}','true') END
            WHERE id=$1 AND callback_token=$2 AND (model_launch=$3 OR model_launch IS NULL)
                AND status='Running'
            RETURNING run_stop IS NOT NULL
            """);
        cmd.Parameters.AddWithValue(session.Id);
        cmd.Parameters.AddWithValue(session.CallbackToken);
        cmd.Parameters.AddWithValue(launch);
        cmd.Parameters.AddWithValue(stop?.Id ?? "");
        return await cmd.ExecuteScalarAsync(ct) as bool?;
    }
}
