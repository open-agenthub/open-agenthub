using System.Globalization;
using System.Reflection;
using System.Text.RegularExpressions;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// Both session reads take their columns by position. Two branches that each append one merge without a
/// conflict and then read the same position twice, so every column gets a value here that no other has.
/// </summary>
public class SessionColumnsPostgresTests
{
    // The name of the resume target before other agents existed; no read fills it.
    private static readonly string[] NotRead = [nameof(SessionRecord.ClaudeSessionId)];

    // These are parsed, so a made-up text would fail for the wrong reason.
    private static readonly Dictionary<string, object> Parsed = new()
    {
        [nameof(SessionRecord.StartFiles)] = StartFiles.New([new("note.txt", "text/plain", 10)], DateTime.UtcNow),
        [nameof(SessionRecord.RoutineUploadSites)] = new Dictionary<string, string>(),
        [nameof(SessionRecord.RuntimeMcpProblems)] = new RuntimeMcpProblem[] { new("docs", "url") },
        [nameof(SessionRecord.RunStop)] = new RunStop("id", "person", "launch", "pod"),
        [nameof(SessionRecord.RuntimeNotices)] = new[] { "extension-missing" },
        [nameof(SessionRecord.RepositorySettingsReport)] = new RepositorySettingsReport([".mcp.json"], ["b"], ["c"]),
        [nameof(SessionRecord.MemorySample)] = new AgentMemory(42, 55, 30, 10),
        [nameof(SessionRecord.Mode)] = SessionMode.Autonomous,
        [nameof(SessionRecord.ConvertedFrom)] = SessionMode.Scheduled,
        [nameof(SessionRecord.Agent)] = AgentKind.OpenClaw,
        [nameof(SessionRecord.AuthMode)] = AgentAuthMode.ApiKey,
        [nameof(SessionRecord.OpenClawApiKeySource)] = OpenClawApiKeySource.OpenAI,
        [nameof(SessionRecord.Status)] = "Running",
    };

    [PostgreSqlFact]
    public async Task EveryColumnIsReadIntoItsOwnProperty()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await database.AddSessionAsync("alice", "s");
        await database.AddUserAsync("bob");
        await database.Shares.UpsertDirectAsync("alice", "s", "bob", ShareRole.Collaborator);
        await using var connection = new NpgsqlConnection(database.Configuration.GetConnectionString("Postgres"));
        await connection.OpenAsync();

        var columns = new Dictionary<string, string>();
        await using (var list = new NpgsqlCommand("SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'sessions'", connection))
        await using (var reader = await list.ExecuteReaderAsync())
            while (await reader.ReadAsync()) columns[reader.GetString(0)] = reader.GetString(1);

        var expected = new Dictionary<PropertyInfo, object>();
        var flags = new Dictionary<PropertyInfo, string>();
        // The shared read selects fewer columns. Which ones is taken from its own SQL, so that none it does select
        // can pass by being left at the record's default.
        var sharedSql = (string)typeof(SessionShareStore).GetField("SessionColumns", BindingFlags.NonPublic | BindingFlags.Static)!.GetRawConstantValue()!;
        var sharedColumns = Regex.Matches(sharedSql, @"sessions\.(\w+)").Select(m => m.Groups[1].Value).ToHashSet();
        var inShared = new HashSet<PropertyInfo>();
        foreach (var property in typeof(SessionRecord).GetProperties().Where(p => p.CanWrite && !NotRead.Contains(p.Name)))
        {
            var name = Regex.Replace(property.Name, "(?<=[a-z])(?=[A-Z])", "_").ToLowerInvariant().Replace("open_claw", "openclaw");
            // Kept as leases with an end, one per wait; true while one of them runs.
            if (property.Name == nameof(SessionRecord.TerminalApprovalPending)) name = "terminal_approvals";
            var column = columns.ContainsKey(name) ? name : Regex.Replace(name, "_json$", "");
            Assert.True(columns.TryGetValue(column, out var stored), $"No column for {property.Name}: name it here if it is read another way.");
            var type = Nullable.GetUnderlyingType(property.PropertyType) ?? property.PropertyType;
            if (type == typeof(bool)) flags[property] = column;
            if (sharedColumns.Remove(column)) inShared.Add(property);
            if (column is "id" or "owner") continue;
            var at = expected.Count + 1;
            var value = type == typeof(bool) ? false
                : Parsed.TryGetValue(property.Name, out var parsed) ? parsed
                : type == typeof(DateTime) ? new DateTime(2020, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddHours(at)
                : type == typeof(string) ? stored == "jsonb" ? $"[\"{column}\"]" : column
                : Convert.ChangeType(1000 + at, type, CultureInfo.InvariantCulture);
            expected[property] = value;
            await SetAsync(column, value is Enum ? value.ToString()! : value, stored == "jsonb");
        }

        Assert.Empty(sharedColumns);

        // A flag has only two values, so each is the only one that is set once.
        await CheckAsync("no flag");
        foreach (var (property, column) in flags)
        {
            await SetAsync(column, true, false);
            expected[property] = true;
            if (column == "scheduled_browser")
            {
                // Turning the browser off clears the sites in the database.
                var sites = expected.Keys.Single(p => p.Name == nameof(SessionRecord.RoutineUploadSites));
                expected[sites] = new Dictionary<string, string> { ["https://example.com"] = "grant" };
                await SetAsync("routine_upload_sites", expected[sites], true);
                await CheckAsync(column);
                expected[sites] = Parsed[sites.Name];
            }
            else await CheckAsync(column);
            await SetAsync(column, false, false);
            expected[property] = false;
        }

        async Task SetAsync(string column, object value, bool json)
        {
            if (value is RunStop or AgentMemory or RuntimeMcpProblem[] or string[] or RepositorySettingsReport or StartFiles or Dictionary<string, string>) value = System.Text.Json.JsonSerializer.Serialize(value);
            if (column == "terminal_approvals") (value, json) = (value is true ? "{\"wait\":\"2999-01-01\"}" : "{}", true);
            await using var update = new NpgsqlCommand($"UPDATE sessions SET \"{column}\" = @value{(json ? "::jsonb" : "")} WHERE id = 's'", connection);
            update.Parameters.AddWithValue("value", value);
            await update.ExecuteNonQueryAsync();
        }

        // A record compares its lists by reference.
        static object? Plain(object? value) => value is RepositorySettingsReport or StartFiles ? System.Text.Json.JsonSerializer.Serialize(value) : value;

        async Task CheckAsync(string step)
        {
            var own = (await database.Sessions.GetAsync("alice", "s"))!;
            var shared = (await database.Shares.FindUserAccessAsync("bob", "s"))!.Session;
            var comparer = System.Collections.StructuralComparisons.StructuralEqualityComparer;
            var wrong = expected.Where(e => e.Value is Dictionary<string, string> sites
                ? !sites.SequenceEqual(own.RoutineUploadSites)
                : !comparer.Equals(Plain(e.Key.GetValue(own)), Plain(e.Value)))
                .Select(e => $"own {e.Key.Name}: {e.Key.GetValue(own)} instead of {e.Value}")
                .Concat(expected.Where(e => inShared.Contains(e.Key) && !comparer.Equals(Plain(e.Key.GetValue(shared)), Plain(e.Value)))
                    .Select(e => $"shared {e.Key.Name}: {e.Key.GetValue(shared)} instead of {e.Value}"))
                // A column it does not select must not be filled from another one either.
                .Concat(expected.Where(e => !inShared.Contains(e.Key) && e.Value is not false && comparer.Equals(Plain(e.Key.GetValue(shared)), Plain(e.Value)))
                    .Select(e => $"shared {e.Key.Name} is read but not selected"))
                .ToList();
            Assert.True(wrong.Count == 0, $"With {step}: {string.Join("; ", wrong)}");
        }
    }
}
