using AgentHub.Api.Persistence;
using AgentHub.Api.Storage;
using k8s;

namespace AgentHub.Api.Services;

/// <summary>
/// Cuts stored transcript copies that are longer than the history window down to their newest
/// part (#620, docs/transcripts.md). Pods of this version upload only that part; this brings the
/// copies older pods uploaded whole into line. Only the object-storage copy of the readable
/// history is touched: the state archive, which holds the file the CLI resumes from, is not.
/// </summary>
public sealed class TranscriptHistoryTrim(IArtifactStore artifacts, ISessionStore sessions, ISessionExpiryLock locks,
    IConfiguration configuration, ILogger<TranscriptHistoryTrim> log, Kubernetes? cluster = null,
    Func<string, CancellationToken, Task<bool>>? hasProducer = null)
{
    // Held for a whole pass, so that with several replicas one scans and the others skip.
    public const string PassLock = "transcript-history-trim";
    private readonly Lazy<Kubernetes> _cluster = new(() => cluster ?? new Kubernetes(KubernetesClientConfiguration.IsInCluster()
        ? KubernetesClientConfiguration.InClusterConfig() : KubernetesClientConfiguration.BuildConfigFromConfigFile()));
    private readonly string _namespace = configuration["AgentHub:Namespace"] ?? "agenthub-sessions";
    private readonly int _window = TranscriptTail.Bytes(configuration);

    private Task<bool> HasProducerAsync(string id, CancellationToken ct) => SessionProducers.ExistAsync(_cluster.Value, _namespace, id, ct);

    /// <summary>Counts of one pass; <paramref name="Ran"/> is false when storage is absent or
    /// another replica held the pass.</summary>
    /// <param name="Within">Copies already inside the window, which a repeated pass leaves alone.</param>
    /// <param name="Skipped">Sessions busy (locked, or with a pod or schedule that may still upload);
    /// the next pass tries them again.</param>
    public sealed record Result(bool Ran, int Sessions, int Within, int Trimmed, int Skipped, int Failed,
        long BytesBefore, long BytesAfter);

    public async Task<Result> RunAsync(CancellationToken ct)
    {
        if (!artifacts.IsConfigured) return new Result(false, 0, 0, 0, 0, 0, 0, 0);
        await using var pass = await locks.TryAcquireAsync(PassLock, ct);
        if (pass is null)
        {
            log.LogInformation("Transcript history pass skipped: another replica is running one");
            return new Result(false, 0, 0, 0, 0, 0, 0, 0);
        }
        int count = 0, within = 0, trimmed = 0, skipped = 0, failed = 0;
        long before = 0, after = 0;
        await foreach (var prefix in artifacts.ListSessionPrefixesAsync(ct))
        {
            if (SessionStorageCleanup.SessionId(prefix) is not { } id) continue;
            count++;
            try
            {
                // Listing first keeps the lock and the cluster out of the common case: a session
                // whose copies are all inside the window costs one listing on every pass.
                var oversized = new List<ArtifactListing>();
                await foreach (var item in artifacts.ListObjectsAsync(prefix, ct))
                {
                    if (!item.Key.EndsWith("/transcript.jsonl", StringComparison.Ordinal)) continue;
                    if (item.Size > _window) oversized.Add(item); else within++;
                }
                if (oversized.Count == 0) continue;
                // The lock resume and deletion take: a pod cannot start uploading while it is held.
                await using var held = await locks.TryAcquireAsync(id, ct);
                if (held is null || await sessions.GetByIdAsync(id, ct) is null
                    || await (hasProducer ?? HasProducerAsync)(id, ct))
                {
                    skipped++;
                    continue;
                }
                foreach (var item in oversized)
                {
                    // The trimmed line counts against the window, so the copy fits it afterwards and
                    // the next pass leaves it alone.
                    var tail = await TranscriptTail.ReadAsync(artifacts, item.Key, _window - TranscriptTail.TrimmedLineBytes, ct);
                    if (tail is null) continue;
                    var bytes = System.Text.Encoding.UTF8.GetBytes(TranscriptTail.TrimmedLine + tail.Text);
                    using var content = new MemoryStream(bytes, writable: false);
                    await locks.EnsureKeptAsync(id, ct);
                    if (!await artifacts.TryPutStreamAsync(item.Key, content, "application/x-ndjson", bytes.Length, ct))
                        throw new IOException("Object storage is unavailable.");
                    trimmed++;
                    before += item.Size;
                    after += bytes.Length;
                    log.LogInformation("Trimmed the stored transcript of session {SessionId} from {Before} to {After} bytes",
                        id, item.Size, bytes.Length);
                }
            }
            catch (Exception ex) when (ex is IOException or Amazon.Runtime.AmazonServiceException or
                Amazon.Runtime.AmazonClientException or HttpRequestException or k8s.Autorest.HttpOperationException
                or SessionLockLostException or DatabaseBusyException)
            {
                // The object is either untouched or already trimmed; the next pass sees which.
                failed++;
                log.LogWarning("Could not trim the stored transcript of session {SessionId}: {Error}", id, ex.GetType().Name);
            }
        }
        var result = new Result(true, count, within, trimmed, skipped, failed, before, after);
        log.LogInformation("Transcript history pass: {Sessions} sessions, {Within} copies within {Window} bytes, " +
            "{Trimmed} trimmed ({Before} to {After} bytes), {Skipped} sessions busy, {Failed} failed",
            count, within, _window, trimmed, before, after, skipped, failed);
        return result;
    }
}

/// <summary>
/// Runs <see cref="TranscriptHistoryTrim"/> shortly after start and then daily. A copy is trimmed
/// once and is inside the window afterwards, so a pass after an interruption carries on where the
/// last one stopped, and sessions that were busy are retried. AgentHub:HistoryTrimExisting=false
/// turns it off.
/// </summary>
public sealed class TranscriptHistoryTrimService(TranscriptHistoryTrim trim, IConfiguration configuration,
    ILogger<TranscriptHistoryTrimService> log) : BackgroundService
{
    public static readonly TimeSpan FirstPass = TimeSpan.FromMinutes(2);
    public static readonly TimeSpan Interval = TimeSpan.FromHours(24);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!configuration.GetValue("AgentHub:HistoryTrimExisting", true)) return;
        try { await Task.Delay(FirstPass, stoppingToken); } catch (OperationCanceledException) { return; }
        while (!stoppingToken.IsCancellationRequested)
        {
            try { await trim.RunAsync(stoppingToken); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            // A failed pass must not end the service; the next interval tries again.
            catch (Exception ex) when (ex is IOException or HttpRequestException or InvalidOperationException
                or Npgsql.NpgsqlException or Amazon.Runtime.AmazonServiceException or Amazon.Runtime.AmazonClientException
                or k8s.Autorest.HttpOperationException or TimeoutException)
            { log.LogWarning(ex, "Transcript history pass failed; retrying at the next interval"); }
            try { await Task.Delay(Interval, stoppingToken); } catch (OperationCanceledException) { return; }
        }
    }
}
