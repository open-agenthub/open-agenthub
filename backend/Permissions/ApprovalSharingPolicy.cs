using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Permissions;

/// <summary>
/// Applies the session's MCP sharing policy to tool approvals. A policy that cannot be read
/// throws: no caller may turn that into an allow.
/// </summary>
public sealed class ApprovalSharingPolicy(ISessionMcpPolicyReader policies, ISessionStore sessions)
{
    /// <summary>Added to the tool name of a request that sends the account's email address, so that it
    /// has an "allow always" rule of its own.</summary>
    public const string AccountEmailSuffix = " (account email)";

    /// <summary>The tool as the runtime names it, which is the name a policy blocks.</summary>
    private static string Plain(string tool) =>
        tool.EndsWith(AccountEmailSuffix, StringComparison.Ordinal) ? tool[..^AccountEmailSuffix.Length] : tool;

    /// <summary>Whether <paramref name="tool"/> reaches an MCP server. Every other tool skips the policy
    /// read, so an ordinary approval costs no extra query.</summary>
    private static bool Covers(AgentKind agent, string tool) =>
        tool.StartsWith("mcp__", StringComparison.Ordinal) || McpPolicyMatcher.IsResourceTool(agent, tool);

    /// <summary>Whether the session's policy blocks <paramref name="tool"/>, with or without
    /// <see cref="AccountEmailSuffix"/>.</summary>
    /// <param name="server">The server an MCP resource tool names; without one, a resource tool is
    /// blocked whenever any server is.</param>
    public static async Task<bool> BlocksAsync(ISessionMcpPolicyReader policies, SessionRecord session,
        string tool, string? server, CancellationToken ct)
    {
        tool = Plain(tool);
        return Covers(session.Agent, tool)
            && McpPolicyMatcher.IsBlocked(session.Agent, tool, server, await policies.GetMcpPolicyAsync(session.Id, ct));
    }

    /// <summary>The same for a stored request, read with the agent of its session.</summary>
    public async Task<bool> BlocksAsync(PermissionRequest request, CancellationToken ct = default)
    {
        if (!Enum.GetValues<AgentKind>().Any(agent => Covers(agent, Plain(request.Tool)))) return false;
        // Without its session there is no agent to read the tool's name for, and nothing left to run it.
        return await sessions.GetByIdAsync(request.SessionId, ct) is not { } session
            || await BlocksAsync(policies, session, request.Tool, request.McpServer, ct);
    }
}
