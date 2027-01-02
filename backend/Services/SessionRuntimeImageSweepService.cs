namespace AgentHub.Api.Services;

public sealed class SessionRuntimeImageSweepService(ISessionService sessions,
    ILogger<SessionRuntimeImageSweepService> logger, Persistence.StartFileStore starts) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(60));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            if (sessions is not KubernetesSessionService cluster) continue;
            try { await cluster.ExpireFileStartsAsync(starts, stoppingToken); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception error) when (BackgroundPass.GoesOn(error, stoppingToken))
            {
                logger.LogWarning(error, "Task file expiry failed. The next pass will retry.");
            }

            try { await cluster.ReconcileRuntimeImagesAsync(stoppingToken); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception error) when (BackgroundPass.GoesOn(error, stoppingToken))
            {
                logger.LogWarning(error, "Runtime image sweep failed; retrying next pass");
            }
        }
    }
}
