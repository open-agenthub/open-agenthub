using System.Text.RegularExpressions;

namespace AgentHub.Api.Models;

/// <summary>A project as its owner sees it.</summary>
/// <param name="SecretIds">The stored secrets the project's sessions receive and the most they can
/// narrow to (docs/session-secrets.md); empty = none.</param>
/// <param name="McpServers">The library MCP servers every session of the project gets at its next start, on
/// top of its own (docs/project-mcp-servers.md); empty = none.</param>
public sealed record ProjectInfo(string Id, string Name, string? Color, int SortOrder,
    IReadOnlyList<string>? SecretIds = null, IReadOnlyList<ProjectMcpServer>? McpServers = null);

/// <summary>A library MCP server a project selects.</summary>
/// <param name="Name">As it was when selected, so one that is deleted later can still be named.</param>
/// <param name="Problem">Why sessions start without it (<see cref="ProjectMcpProblem"/>); null = nothing is wrong.
/// Computed when read, never stored.</param>
public sealed record ProjectMcpServer(string Id, string Name, string? Problem = null);

/// <summary>A server of the project the session does not get, and why.</summary>
public sealed record ProjectMcpProblem(string Name, string Reason)
{
    public const string Deleted = "deleted";
    public const string Unshared = "unshared";
    public const string Secret = "secret";
    public const string Config = "config";
    /// <summary>The routine's schedule was made without a place for MCP servers.</summary>
    public const string Schedule = "schedule";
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
public sealed record UpdateProjectRequest(string? Name, string? Color, int? SortOrder, List<string>? SecretIds = null,
    List<string>? McpServerIds = null)
{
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
