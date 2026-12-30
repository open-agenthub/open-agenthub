namespace AgentHub.Api.Services;

/// <summary>
/// The change is stored, but the next run of some routines would still get the previous MCP servers.
/// Saying nothing would let the owner believe a server they took away is gone.
/// </summary>
/// <param name="library">A library entry changed, not a project. The hub goes on trying by itself then.</param>
public sealed class RoutineMcpPendingException(int sessions, bool library = false)
    : Exception(library
        ? $"The change is saved, but {sessions} routine(s) still have the previous version of this MCP server. The hub keeps trying to update them."
        : $"{sessions} routine(s) still have the previous MCP servers of this project. Try again to finish.")
{
    public int Sessions { get; } = sessions;

    /// <summary>What a request answers with 503.</summary>
    public object Body => new { code = "routine_mcp_pending", error = Message, sessions = Sessions };
}
