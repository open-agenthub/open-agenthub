using AgentHub.Api.Persistence;
using Microsoft.Extensions.Logging.Abstractions;

namespace AgentHub.Api.Services;

/// <summary>
/// A per-session lock the expiry sweep takes before deleting, so two backend replicas that list
/// the same due session do not both run the deletion. Non-blocking on purpose: a replica that
/// finds the lock taken has nothing to wait for — the holder is deleting the session.
/// </summary>
public interface ISessionExpiryLock
{
    /// <summary>The lock, or null when another holder has it.</summary>
    Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default);

    /// <summary>For operations that must start over after a reconnect.</summary>
    Task<IAsyncDisposable?> TryAcquireWithoutReacquireAsync(string sessionId, CancellationToken ct = default) =>
        TryAcquireAsync(sessionId, ct);

    /// <summary>
    /// Returns only when the server confirms that this process holds the lock right now. To be called
    /// right before every step that cannot be undone or that two replicas must not both take: with the
    /// database connection away, the lock may be another replica's without anybody here knowing. Throws
    /// <see cref="SessionLockLostException"/> when it is, and <see cref="DatabaseBusyException"/> when there
    /// is no answer in time. The default is for test doubles.
    /// </summary>
    Task EnsureKeptAsync(string sessionId, CancellationToken ct = default) => Task.CompletedTask;
}

/// <summary>
/// A session's lifecycle lock in the hands of a caller that passes it on. Only the lock itself gives one out, so that
/// whoever gets it can check what it was promised.
///
/// Two locks of a session can be held together, and the order is fixed: the chat delivery first, then the lifecycle. A chat
/// reply waits for both in this order. The expiry sweep only tries them, in the same order, and leaves the session
/// for its next pass when one is taken. Whoever holds the lifecycle lock never asks for the delivery.
/// </summary>
public sealed class SessionLease : IAsyncDisposable
{
    private readonly string _sessionId;
    private readonly IAsyncDisposable _held;
    private int _released;

    private SessionLease(string sessionId, IAsyncDisposable held) => (_sessionId, _held) = (sessionId, held);

    /// <summary>The name of the lock that is held while a chat reply is on its way into the session.</summary>
    public static string ChatDelivery(string sessionId) => "chat-delivery:" + sessionId;

    public static async Task<SessionLease?> TryTakeAsync(ISessionExpiryLock locks, string sessionId, CancellationToken ct) =>
        await locks.TryAcquireAsync(sessionId, ct) is { } held ? new SessionLease(sessionId, held) : null;

    public void EnsureHolds(string sessionId)
    {
        if (_sessionId != sessionId) throw new ArgumentException("The lock belongs to another session.");
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _released) != 0, this);
    }

    public ValueTask DisposeAsync() => Interlocked.Exchange(ref _released, 1) == 0 ? _held.DisposeAsync() : default;
}

/// <summary>Another replica got the session's lock while this one's database connection was down. A type of its
/// own: the interruption recovery takes other refusals as final and would leave the session paused.</summary>
public sealed class SessionLockLostException() : InvalidOperationException(
    "The connection to the database was interrupted, and another instance is working on this session. Try again.");

public sealed class PostgresSessionExpiryLock : ISessionExpiryLock
{
    /// <summary>
    /// The gate an owner handover closes (exclusive) for its transaction, one key for the instance. Every
    /// holder first takes its session's lock and then looks at the gate; the handover first closes the
    /// gate and then looks at who holds a session's lock. Whichever comes first, one of the two sees
    /// the other. One lock instead of one per moved session: those come out of a table all connections
    /// share, which by default is full at about 6,400.
    /// </summary>
    public const string HandoverGateKey = "hashtextextended('owner-handover-gate', 6)";

    /// <summary>Of the session locks, for whoever only looks whether one is held.</summary>
    public const int KeySpace = 1;

    /// <summary>How long a closed gate is waited for: far longer than a switch takes, short enough for a request.</summary>
    private static readonly TimeSpan DefaultGateWait = TimeSpan.FromSeconds(10);

    private readonly SharedAdvisoryLocks _locks;
    private readonly TimeSpan _gateWait;

    public PostgresSessionExpiryLock(IConfiguration configuration, ILogger<PostgresSessionExpiryLock>? log = null)
        : this(configuration, DefaultGateWait, new SharedLockTimes(), log) { }

    // A static method and not a second public constructor, which the container could pick.
    private PostgresSessionExpiryLock(IConfiguration configuration, TimeSpan gateWait, SharedLockTimes times, ILogger? log)
    {
        // Not 0: the browser lock hashes the same session id with 0, and the two must not
        // contend: a browser reconcile holding its lock is no reason to skip an expiry, and vice versa.
        _locks = new SharedAdvisoryLocks(PostgresDataSources.SessionLockConnectionString(configuration), KeySpace, HandoverGateKey, times,
            log ?? NullLogger<PostgresSessionExpiryLock>.Instance);
        _gateWait = gateWait;
    }

    public static PostgresSessionExpiryLock WithGateWait(IConfiguration configuration, TimeSpan gateWait) => new(configuration, gateWait, new(), null);

    public static PostgresSessionExpiryLock WithTimes(IConfiguration configuration, SharedLockTimes times, ILogger? log = null) =>
        new(configuration, DefaultGateWait, times, log);

    /// <summary>What is known without asking: false does not mean that the lock is held, see
    /// <see cref="EnsureKeptAsync"/>.</summary>
    public bool IsLost(string sessionId) => _locks.IsLost(sessionId);

    public async Task EnsureKeptAsync(string sessionId, CancellationToken ct = default)
    {
        if (!await _locks.ConfirmAsync(sessionId, ct)) throw new SessionLockLostException();
    }

    public Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct = default) =>
        TryAcquireAsync(sessionId, ct, reacquire: true);

    public Task<IAsyncDisposable?> TryAcquireWithoutReacquireAsync(string sessionId, CancellationToken ct = default) =>
        TryAcquireAsync(sessionId, ct, reacquire: false);

    private async Task<IAsyncDisposable?> TryAcquireAsync(string sessionId, CancellationToken ct, bool reacquire)
    {
        var deadline = DateTime.UtcNow + _gateWait;
        while (true)
        {
            var (outcome, held) = await _locks.TryTakeAsync(sessionId, ct, reacquire);
            if (outcome != SharedAdvisoryLocks.Outcome.GateClosed) return held;
            // Most handovers move somebody else's sessions, and a switch is short: refusing every
            // action on the instance meanwhile would only make people try again. Nothing is held
            // while waiting, so the handover never finds this session busy because of it.
            if (DateTime.UtcNow >= deadline) return null;
            await Task.Delay(Random.Shared.Next(25, 100), ct);
        }
    }
}
