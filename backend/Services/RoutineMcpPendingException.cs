namespace AgentHub.Api.Services;

/// <summary>
/// The project is stored, but the next run of some of its routines would still get the previous MCP
/// servers. Saying nothing would let the owner believe a server they took away is gone.
/// </summary>
public sealed class RoutineMcpPendingException(int sessions)
    : Exception($"{sessions} routine(s) still have the previous MCP servers of this project. Try again to finish.")
{
    public int Sessions { get; } = sessions;
}
