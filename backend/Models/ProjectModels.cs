using System.Text.RegularExpressions;

namespace AgentHub.Api.Models;

/// <summary>A project as its owner sees it.</summary>
/// <param name="SecretIds">The stored secrets the project's sessions receive and the most they can
/// narrow to (docs/session-secrets.md); empty = none.</param>
/// <param name="McpServers">The library MCP servers every session of the project gets at its next start, on
/// top of its own (docs/project-mcp-servers.md); empty = none.</param>
/// <param name="Deleting">Its deletion has begun and is not finished: nothing enters it and it gives no MCP
/// servers any more. Deleting it again finishes, keeping it undoes.</param>
public sealed record ProjectInfo(string Id, string Name, string? Color, int SortOrder,
    IReadOnlyList<string>? SecretIds = null, IReadOnlyList<ProjectMcpServer>? McpServers = null, bool Deleting = false, bool AgentControls = true)
{
    /// <summary>Names the stored secret selection. Sent back with a change of it, so that a dialog opened earlier
    /// cannot bring back what was taken away since.</summary>
    public string SecretsVersion => Version(SecretIds ?? []);
    /// <summary>The same for the MCP servers.</summary>
    public string McpVersion => Version((McpServers ?? []).Select(s => s.Id));

    private static string Version(IEnumerable<string> ids) => Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(
        System.Text.Encoding.UTF8.GetBytes(string.Join('\n', ids.Order(StringComparer.Ordinal)))))[..16];
}

/// <summary>The project is being deleted, or gone since it was looked up, so nothing may enter it.</summary>
public sealed class ProjectDeletingException()
    : InvalidOperationException("This project is being deleted or already gone. Choose another one, or keep the project first.");

/// <summary>The selection to replace is no longer the one the change was made from.</summary>
public sealed class ProjectChangedException()
    : InvalidOperationException("This project was changed in another window since you opened it. Nothing was saved.");

/// <summary>A library MCP server a project selects.</summary>
/// <param name="Name">As it was when selected, so one that is deleted later can still be named.</param>
/// <param name="Problem">Why sessions start without it (<see cref="ProjectMcpProblem"/>); null = nothing is wrong.
/// Computed when read, never stored.</param>
public sealed record ProjectMcpServer(string Id, string Name, string? Problem = null);

/// <summary>A server of the project the session does not get, and why.</summary>
/// <param name="Own">One the routine selected itself, not its project. Its name is empty: only its id is stored.</param>
public sealed record ProjectMcpProblem(string Name, string Reason, bool Own = false)
{
    public const string Deleted = "deleted";
    public const string Unshared = "unshared";
    public const string Secret = "secret";
    public const string Config = "config";
    /// <summary>The routine's schedule was made without a place for MCP servers.</summary>
    public const string Schedule = "schedule";
    /// <summary>The session that started this one does not have it (docs/project-mcp-servers.md, "Child sessions").</summary>
    public const string Limited = "limited";
}

public sealed record CreateProjectRequest(string Name, string? Color, List<string>? SecretIds = null,
    List<string>? McpServerIds = null)
{
    /// <inheritdoc cref="UpdateProjectRequest.McpServers"/>
    [System.Text.Json.Serialization.JsonIgnore]
    public IReadOnlyList<ProjectMcpServer>? McpServers { get; init; }
}

/// <summary>A partial project update; every null field is left as it is.</summary>
/// <param name="SecretIds">Replaces the secret selection; null = unchanged, empty = none.</param>
/// <param name="McpServerIds">Replaces the MCP servers of the project; null = unchanged, empty = none.</param>
/// <param name="SecretsVersion">The <see cref="ProjectInfo.SecretsVersion"/> the new selection was made from. Refused
/// when it is no longer that one; null = not checked, for clients that do not know it.</param>
/// <param name="McpVersion">The same for the MCP servers.</param>
public sealed record UpdateProjectRequest(string? Name, string? Color, int? SortOrder, List<string>? SecretIds = null,
    List<string>? McpServerIds = null, string? SecretsVersion = null, string? McpVersion = null, bool? AgentControls = null)
{
    /// <summary>A null color alone leaves the existing color unchanged on a partial update.</summary>
    public bool ClearColor { get; init; }
    /// <summary>What is stored for <see cref="McpServerIds"/>, resolved by the controller. Not read from a request:
    /// a name is only ever the library's.</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public IReadOnlyList<ProjectMcpServer>? McpServers { get; init; }
}

public static class ProjectValidation
{
    private static readonly Regex HexColor = new("^#[0-9a-fA-F]{6}$", RegexOptions.CultureInvariant);

    public static bool IsValidName(string? value)
        => !string.IsNullOrWhiteSpace(value) && value.Trim().Length <= 80;

    public static bool IsValidColor(string? value)
        => value is null || HexColor.IsMatch(value);
}
