namespace AgentHub.Api.Services;

/// <summary>
/// Writes the MCP servers of all routines regularly (docs/project-mcp-servers.md, "Routines"), and soon again when a
/// change could not reach all of them. Every replica does it; a write is idempotent and takes the session's lock.
/// </summary>
public sealed class RoutineMcpRepairService(ISessionService sessions, ILogger<RoutineMcpRepairService> logger) : BackgroundService
{
    public static readonly TimeSpan Interval = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan RetryInterval = TimeSpan.FromMinutes(1);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (sessions is not KubernetesSessionService cluster) return;
        var next = DateTime.UtcNow + SessionSecretCopyRepairService.DefaultDelaySeconds * TimeSpan.FromSeconds(1);
        while (true)
        {
            try
            {
                await Task.Delay(RetryInterval, stoppingToken);
                if (!cluster.RoutineMcpPending && DateTime.UtcNow < next) continue;
                next = DateTime.UtcNow + Interval;
                if (await cluster.RepairRoutineMcpAsync(stoppingToken) is > 0 and var pending)
                    logger.LogWarning("{Pending} routine(s) still have previous MCP servers", pending);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception e) when (e is k8s.Autorest.HttpOperationException or HttpRequestException or Npgsql.NpgsqlException
                or TimeoutException or IOException or OperationCanceledException)
            {
                logger.LogWarning("Could not check the MCP servers of the routines ({Failure})", e.GetType().Name);
            }
        }
    }
}
