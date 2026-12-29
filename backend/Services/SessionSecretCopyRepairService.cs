namespace AgentHub.Api.Services;

/// <summary>
/// Brings all session secret copies up to date some time after this process started and then
/// regularly (docs/session-secrets.md, "One writer per session"): replicas of a version without the
/// lock may have run until then, and any replica may have ended during a write. Every replica does
/// it; the passes are idempotent and take the lock per session.
/// </summary>
public sealed class SessionSecretCopyRepairService(ISessionService sessions, IConfiguration configuration,
    ILogger<SessionSecretCopyRepairService> logger) : BackgroundService
{
    /// <summary>Longer than the API server works on one request (60 s) and than a replaced pod's
    /// termination grace period.</summary>
    public const int DefaultDelaySeconds = 120;

    public static readonly TimeSpan Interval = TimeSpan.FromMinutes(30);

    /// <summary>The second pass, five times as late as the first, covers a rollout that takes
    /// longer or a first pass that could not finish.</summary>
    public static IEnumerable<TimeSpan> Waits(TimeSpan delay)
    {
        yield return delay;
        yield return delay * 4;
        while (true) yield return Interval;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (sessions is not KubernetesSessionService cluster) return;
        var delay = TimeSpan.FromSeconds(Math.Max(1, configuration.GetValue("AgentHub:SecretCopyRepairDelaySeconds", DefaultDelaySeconds)));
        foreach (var wait in Waits(delay))
        {
            try
            {
                await Task.Delay(wait, stoppingToken);
                var unfinished = await cluster.RepairSecretCopiesAsync(stoppingToken);
                logger.Log(unfinished > 0 ? LogLevel.Warning : LogLevel.Debug,
                    "Checked the secret copies of all sessions ({Unfinished} unfinished)", unfinished);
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
