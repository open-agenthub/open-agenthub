using System.Globalization;
using System.Text.Json;
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Browser;

/// <summary>
/// The run of a routine that cannot go on, because a site wants a sign-in, a code or a captcha and nobody is there (#975).
/// Kept with the run's ID on the session, so that a restart or a second replica does not open the browser again, and
/// the run ends as failed whatever its agent's exit code says. docs/scheduled-browser.md has the order of the steps.
/// </summary>
public sealed class RunBlocks(IConfiguration configuration)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);

    /// <summary>What every reason begins with. Nothing else may be read out of the text.</summary>
    public const string Prefix = "The run stopped: ";

    /// <summary>What the person reads, or null for a word that is not one of the three. Nobody can sign in for a
    /// routine, so it says what is possible instead. Chat cuts a line after 200 characters.</summary>
    public static string? Reason(string? kind, string? site) => kind switch
    {
        "sign_in" => $"{Prefix}{site ?? "a website"} asks for a sign-in. "
            + "Give the routine a browser secret for it, or do the task in a session and sign in there.",
        "code" => $"{Prefix}{site ?? "a website"} asks for a code. Do the task in a session and enter the code in its browser.",
        "captcha" => $"{Prefix}{site ?? "a website"} shows a captcha. Do the task in a session and answer it in its browser.",
        _ => null
    };

    /// <summary>The host of the open page and nothing more: a path or query can hold a token, and a name in other letters can
    /// look like another site, so it is written in ASCII.</summary>
    public static string? Site(byte[] tabs)
    {
        try
        {
            using var reply = JsonDocument.Parse(tabs);
            var list = reply.RootElement.ValueKind == JsonValueKind.Object && reply.RootElement.TryGetProperty("value", out var value)
                ? value : reply.RootElement;
            if (list.ValueKind != JsonValueKind.Array) return null;
            foreach (var tab in list.EnumerateArray())
                if (tab.ValueKind == JsonValueKind.Object && tab.TryGetProperty("active", out var active) && active.ValueKind == JsonValueKind.True
                    && tab.TryGetProperty("url", out var url) && url.ValueKind == JsonValueKind.String
                    && Uri.TryCreate(url.GetString(), UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https")
                    return new IdnMapping().GetAscii(uri.IdnHost) is { Length: > 0 and <= 253 } host ? host.ToLowerInvariant() : null;
        }
        catch (Exception e) when (e is JsonException or ArgumentException) { /* A page without a name that can be shown. */ }
        return null;
    }

    /// <summary>Why this run is blocked, or null.</summary>
    public async Task<string?> GetAsync(string sessionId, string run, CancellationToken ct)
    {
        await using var read = _db.CreateCommand("SELECT run_blocked_reason FROM sessions WHERE id = $1 AND run_blocked_uid = $2");
        read.Parameters.AddWithValue(sessionId);
        read.Parameters.AddWithValue(run);
        return await read.ExecuteScalarAsync(ct) as string;
    }

    /// <summary>Blocks the run; the first reason stays. False when the run has reported its end already.</summary>
    public async Task<bool> SetAsync(string sessionId, string run, string reason, CancellationToken ct)
    {
        await using var write = _db.CreateCommand("""
            UPDATE sessions SET run_blocked_uid = $2, run_blocked_reason = $3
            WHERE id = $1 AND run_blocked_uid IS DISTINCT FROM $2 AND NOT (run_uid IS NOT DISTINCT FROM $2 AND run_ended)
            """);
        write.Parameters.AddWithValue(sessionId);
        write.Parameters.AddWithValue(run);
        write.Parameters.AddWithValue(reason);
        return await write.ExecuteNonQueryAsync(ct) > 0 || await GetAsync(sessionId, run, ct) is not null;
    }
}
