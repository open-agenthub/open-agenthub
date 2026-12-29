namespace AgentHub.Api.Services;

/// <summary>
/// Brings all session secret copies up to date some time after this process started
/// (docs/session-secrets.md, "One writer per session"): replicas of a version without the lock may
/// have run until then, and so may a write whose process ended before it was answered. Every
/// replica does it; the passes are idempotent and take the lock per session.
/// </summary>
public sealed class SessionSecretCopyRepairService(ISessionService sessions, IConfiguration configuration,
    ILogger<SessionSecretCopyRepairService> logger) : BackgroundService
{
    /// <summary>Longer than the API server works on one request (60 s) and than a replaced pod's
    /// termination grace period.</summary>
    public const int DefaultDelaySeconds = 120;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (sessions is not KubernetesSessionService cluster) return;
        var delay = TimeSpan.FromSeconds(Math.Max(1, configuration.GetValue("AgentHub:SecretCopyRepairDelaySeconds", DefaultDelaySeconds)));
        // The second one, five times as late, covers a rollout that takes longer or a first pass
        // that could not finish.
        foreach (var wait in new[] { delay, delay * 4 })
        {
            try
            {
                await Task.Delay(wait, stoppingToken);
                var unfinished = await cluster.RepairSecretCopiesAsync(stoppingToken);
                logger.LogInformation("Checked the secret copies of all sessions ({Unfinished} unfinished)", unfinished);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception e) when (e is k8s.Autorest.HttpOperationException or HttpRequestException or Npgsql.NpgsqlException
                or TimeoutException or IOException or OperationCanceledException)
            {
                // The kind only, as for every failed call around these copies.
                logger.LogWarning("Could not check the secret copies of all sessions ({Failure})", e.GetType().Name);
            }
        }
    }
}
