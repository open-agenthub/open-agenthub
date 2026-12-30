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
    /// <summary>Whether <paramref name="tool"/> reaches an MCP server. Every other tool skips the policy
    /// read, so an ordinary approval costs no extra query.</summary>
    public static bool Covers(AgentKind agent, string tool) =>
        tool.StartsWith("mcp__", StringComparison.Ordinal) || McpPolicyMatcher.IsResourceTool(agent, tool);

    /// <param name="server">The server an MCP resource tool names; without one, a resource tool is
    /// blocked whenever any server is.</param>
    public static async Task<bool> BlocksAsync(ISessionMcpPolicyReader policies, SessionRecord session,
        string tool, string? server, CancellationToken ct) =>
        Covers(session.Agent, tool)
        && McpPolicyMatcher.IsBlocked(session.Agent, tool, server, await policies.GetMcpPolicyAsync(session.Id, ct));

    public async Task<bool> BlocksAsync(PermissionRequest request, CancellationToken ct = default)
    {
        if (!Enum.GetValues<AgentKind>().Any(agent => Covers(agent, request.Tool))) return false;
        // Without its session there is no agent to read the tool's name for, and nothing left to run it.
        return await sessions.GetByIdAsync(request.SessionId, ct) is not { } session
            || await BlocksAsync(policies, session, request.Tool, request.McpServer, ct);
    }
}
