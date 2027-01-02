using System.Globalization;
using System.Text.RegularExpressions;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// What a person last chose for a repository's own agent settings (docs/project-agent-settings.md), so that the
/// same box need not be set again for every session. It is only the next default: a session has its own value.
/// </summary>
public sealed partial class RepositorySettingsChoices(IConfiguration configuration)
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

    private static readonly Dictionary<string, int> Ports = new() { ["http"] = 80, ["https"] = 443, ["ssh"] = 22, ["git"] = 9418 };

    /// <summary>One name for the addresses of a repository: "host/path" in one spelling, without user, scheme and ".git". Never a
    /// credential somebody pasted into the address. frontend/src/lib/repository-settings.js does the same step by step,
    /// and the tests of both read lib/fixtures/repository-keys.json.</summary>
    public static string Key(string? address)
    {
        var text = (address ?? "").Trim();
        var full = Full().Match(text);
        var colon = text.IndexOf(':');
        if (!full.Success && colon < 1) return "";
        var scheme = full.Success ? full.Groups[1].Value.ToLowerInvariant() : "ssh";
        // Read as https in any case: for other schemes the two sides treat the host differently.
        var rest = full.Success ? full.Groups[2].Value : $"{text[..colon]}/{text[(colon + 1)..]}";
        if (!Uri.TryCreate("https://" + rest, UriKind.Absolute, out var url) || url.Host.Length == 0) return "";
        // From the text: 443 is a port of its own for any other scheme than the one it is read as.
        var port = Ports.GetValueOrDefault(scheme);
        if (Port().Match(rest.Split('/', '\\', '?', '#')[0]) is { Success: true } written) port = int.Parse(written.Groups[1].Value, CultureInfo.InvariantCulture);
        var host = (url.HostNameType == UriHostNameType.IPv6 ? $"[{url.IdnHost.Trim('[', ']')}]" : url.IdnHost).ToLowerInvariant()
            + (port == Ports.GetValueOrDefault(scheme) ? "" : $":{port}");
        var path = url.AbsolutePath.Trim('/');
        // Uri escapes a stray percent sign itself, so it is looked for in what was typed.
        if (path.Length == 0 || StrayPercent().IsMatch(text.Split('?', '#')[0])) return "";
        path = string.Join('/', path.Split('/').Select(part => Uri.EscapeDataString(Uri.UnescapeDataString(part))));
        // Last, when an escaped dot has become one.
        if (path.EndsWith(".git", StringComparison.OrdinalIgnoreCase)) path = path[..^4];
        return path.Length == 0 ? "" : $"{host}/{path}";
    }

    [GeneratedRegex("^([a-z][a-z0-9+.-]*)://(.*)$", RegexOptions.IgnoreCase | RegexOptions.Singleline)]
    private static partial Regex Full();

    [GeneratedRegex(":([0-9]+)$")]
    private static partial Regex Port();

    [GeneratedRegex("%(?![0-9A-Fa-f]{2})")]
    private static partial Regex StrayPercent();
}
