using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// What a person last chose for a repository's own agent settings (docs/project-agent-settings.md), so that the
/// same box need not be set again for every session. It is only the next default: a session has its own value.
/// </summary>
public sealed class RepositorySettingsChoices(IConfiguration configuration)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);
    private const int MaxLength = 2048;

    public async Task<IReadOnlyDictionary<string, bool>> ListAsync(string owner, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("SELECT repository, used FROM repository_settings_choices WHERE owner = @owner");
        cmd.Parameters.AddWithValue("owner", owner);
        var choices = new Dictionary<string, bool>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) choices[reader.GetString(0)] = reader.GetBoolean(1);
        return choices;
    }

    public async Task RememberAsync(string owner, IEnumerable<string> urls, bool used, CancellationToken ct)
    {
        var keys = urls.Select(Key).Where(key => key.Length is > 0 and <= MaxLength).Distinct().ToArray();
        if (keys.Length == 0) return;
        await using var cmd = _db.CreateCommand("""
            INSERT INTO repository_settings_choices (owner, repository, used)
            SELECT @owner, key, @used FROM unnest(@keys) AS key
            ON CONFLICT (owner, repository) DO UPDATE SET used = EXCLUDED.used
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("keys", keys);
        cmd.Parameters.AddWithValue("used", used);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>One name for the addresses of a repository: "host/path" without user, scheme and ".git". Never a
    /// credential somebody pasted into the address. Kept in step with frontend/src/lib/repository-settings.js.</summary>
    public static string Key(string? url)
    {
        var text = (url ?? "").Trim();
        if (text.Length == 0) return "";
        string host, path;
        if (Uri.TryCreate(text, UriKind.Absolute, out var uri) && uri.Host.Length > 0)
            (host, path) = (uri.IsDefaultPort || uri.Port < 0 ? uri.Host : $"{uri.Host}:{uri.Port}", uri.AbsolutePath);
        else if (text.IndexOf(':') is > 0 and var colon && !text.Contains("://"))
            (host, path) = (text[(text.LastIndexOf('@', colon) + 1)..colon], text[(colon + 1)..]);
        else return "";
        path = path.Trim('/');
        if (path.EndsWith(".git", StringComparison.OrdinalIgnoreCase)) path = path[..^4];
        return path.Length == 0 ? "" : $"{host.ToLowerInvariant()}/{path}";
    }
}
