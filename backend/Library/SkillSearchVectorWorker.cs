using Npgsql;

namespace AgentHub.Api.Library;

/// <summary>
/// Fills the search column of skills saved before it existed (docs/skill-search.md). In the background
/// and in small batches: 20,000 skills take half a minute, which a start must not wait for, and a
/// batch holds its rows for a moment only. Ends when nothing is left; the trigger does the rest.
/// </summary>
public sealed class SkillSearchVectorWorker(ISkillStore skills, ILogger<SkillSearchVectorWorker> logger) : BackgroundService
{
    public const int Batch = 100;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (skills is not SkillStore store) return;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                while (await store.FillSearchVectorsAsync(Batch, stoppingToken)) { }
                return;
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception e) when (e is NpgsqlException or TimeoutException)
            {
                // The kind only. Searching works meanwhile, only slower.
                logger.LogWarning("Could not prepare all skills for faster searches ({Failure}); trying again in a minute", e.GetType().Name);
            }
            try { await Task.Delay(TimeSpan.FromMinutes(1), stoppingToken); }
            catch (OperationCanceledException) { return; }
        }
    }
}
