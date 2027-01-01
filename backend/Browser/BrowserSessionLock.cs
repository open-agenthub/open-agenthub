using AgentHub.Api.Persistence;
using Microsoft.Extensions.Logging.Abstractions;

namespace AgentHub.Api.Browser;

public interface IBrowserSessionLock
{
    Task<IAsyncDisposable> AcquireAsync(string sessionId, CancellationToken ct = default);
    Task<IAsyncDisposable> AcquireForStartAsync(string id, CancellationToken ct) => AcquireAsync(id, ct);
    Task<bool> ConfirmAsync(string id) => Task.FromResult(true);
    Task<IAsyncDisposable> AcquireForStopAsync(string sessionId, CancellationToken ct) => AcquireAsync(sessionId, ct);
}

public sealed class PostgresBrowserSessionLock : IBrowserSessionLock
{
    private readonly SharedAdvisoryLocks locks;
    private readonly TimeSpan waitLimit;

    public PostgresBrowserSessionLock(IConfiguration configuration, ILogger<PostgresBrowserSessionLock>? log = null,
        TimeSpan? waitLimit = null)
    {
        this.waitLimit = waitLimit ?? TimeSpan.FromSeconds(30);
        // Keep seed zero: older hubs and the file registry take the same key during a rolling update.
        locks = new SharedAdvisoryLocks(PostgresDataSources.SessionLockConnectionString(configuration, "open-agenthub-browser-locks"),
            0, null, new SharedLockTimes(), log ?? NullLogger<PostgresBrowserSessionLock>.Instance);
    }

    public Task<IAsyncDisposable> AcquireAsync(string sessionId, CancellationToken ct = default) =>
        WaitAsync(sessionId, false, ct);

    // After any gap another replica may already be polling the same Pending lease.
    // Getting the key back would give the original creator false authority to clean up.
    public Task<IAsyncDisposable> AcquireForStartAsync(string id, CancellationToken ct) =>
        WaitAsync(id, false, ct, reacquire: false);

    public Task<bool> ConfirmAsync(string id) => locks.ConfirmAsync(id, CancellationToken.None);

    public Task<IAsyncDisposable> AcquireForStopAsync(string sessionId, CancellationToken ct) =>
        WaitAsync(sessionId, true, ct);

    private async Task<IAsyncDisposable> WaitAsync(string id, bool stopping, CancellationToken ct, bool reacquire = true)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(waitLimit);
        try
        {
            // A stop keeps its place while the current holder finishes. Other waiters give up
            // the turn after each attempt so repeated starts cannot pass a waiting stop.
            var turn = "browser-turn:" + id;
            while (true)
            {
                await using (var ticket = (await locks.TryTakeAsync(turn, limit.Token)).Lease)
                {
                    if (ticket is not null)
                    {
                        do
                        {
                            if ((await locks.TryTakeAsync(id, limit.Token, reacquire)).Lease is { } held) return held;
                            if (!stopping) break;
                            await Task.Delay(50, limit.Token);
                        } while (true);
                    }
                }
                // Never wait on the connection shared by other sessions.
                await Task.Delay(50, limit.Token);
            }
        }
        catch (OperationCanceledException ex) when (!ct.IsCancellationRequested && limit.IsCancellationRequested)
        {
            throw new DatabaseBusyException(ex);
        }
    }
}
