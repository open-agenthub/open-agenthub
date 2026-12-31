namespace AgentHub.Api.Services;

/// <summary>
/// Keeps what an owner's texts are prepared with for a short time, so that not every chat message reads the
/// cluster. One read at a time per owner. After a failed read nobody asks again for a while; callers get the
/// error at once. What is kept holds secret values: an entry leaves memory when its time is over, whether or
/// not anybody asks, and there are never more than <see cref="Most"/>: the one that was read first makes room.
/// </summary>
public sealed class OwnerMasks(TimeProvider? time = null)
{
    public static readonly TimeSpan Kept = TimeSpan.FromSeconds(60);
    public static readonly TimeSpan Pause = TimeSpan.FromSeconds(30);
    public const int Most = 500;
    private static readonly TimeSpan Limit = TimeSpan.FromSeconds(2);

    private sealed class Entry
    {
        public Task<Func<string, string>> Mask = null!;
        /// <summary>Null while the read runs.</summary>
        public DateTimeOffset? Until;
        public long Read;
        public ITimer? End;
    }

    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private long _reads;
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);

    public int Count { get { lock (_entries) return _entries.Count; } }

    public Task<Func<string, string>> GetAsync(string owner, Func<CancellationToken, Task<Func<string, string>>> read, CancellationToken ct)
    {
        lock (_entries)
        {
            // The timer can be late; the time decides.
            if (_entries.TryGetValue(owner, out var entry) && entry.Until <= _time.GetUtcNow()) { Remove(owner, entry); entry = null; }
            if (entry is null)
            {
                if (_entries.Count >= Most)
                {
                    // A read that runs is shared by its callers and stays. Only running ones: the cluster has
                    // enough to do, and the caller goes on without.
                    var first = _entries.Where(e => e.Value.Until is not null).OrderBy(e => e.Value.Read).FirstOrDefault();
                    if (first.Value is null) return Task.FromException<Func<string, string>>(new InvalidOperationException("Too many reads at the same time."));
                    Remove(first.Key, first.Value);
                }
                entry = new Entry();
                _entries[owner] = entry;
                entry.Mask = ReadAsync(owner, entry, read);
            }
            return entry.Mask.WaitAsync(ct);
        }
    }

    /// <summary>After every write to the owner's store, also one whose outcome is unknown.</summary>
    public void Forget(string owner)
    {
        lock (_entries)
            if (_entries.TryGetValue(owner, out var entry)) Remove(owner, entry);
    }

    private void Remove(string owner, Entry entry)
    {
        lock (_entries)
        {
            entry.End?.Dispose();
            // A newer entry of the same owner stays.
            if (_entries.TryGetValue(owner, out var current) && ReferenceEquals(current, entry)) _entries.Remove(owner);
        }
    }

    private async Task<Func<string, string>> ReadAsync(string owner, Entry entry, Func<CancellationToken, Task<Func<string, string>>> read)
    {
        try
        {
            var mask = await LimitedAsync(read);
            KeepFor(owner, entry, Kept);
            return mask;
        }
        catch
        {
            KeepFor(owner, entry, Pause);
            throw;
        }
    }

    private void KeepFor(string owner, Entry entry, TimeSpan time)
    {
        lock (_entries)
        {
            // Forgotten while the read ran.
            if (!_entries.TryGetValue(owner, out var current) || !ReferenceEquals(current, entry)) return;
            entry.Until = _time.GetUtcNow() + time;
            entry.Read = ++_reads;
            entry.End = _time.CreateTimer(_ => Remove(owner, entry), null, time, Timeout.InfiniteTimeSpan);
        }
    }

    private static async Task<Func<string, string>> LimitedAsync(Func<CancellationToken, Task<Func<string, string>>> read)
    {
        // Out of the caller's lock.
        await Task.Yield();
        using var limit = new CancellationTokenSource(Limit);
        return await read(limit.Token).WaitAsync(limit.Token);
    }
}
