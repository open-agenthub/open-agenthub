namespace AgentHub.Api.Services;

/// <summary>
/// Keeps what an owner's texts are prepared with for a short time, so that not every chat message reads the
/// cluster. One read at a time per owner. After a failed read nobody asks again for a while; callers get the
/// error at once.
/// </summary>
public sealed class OwnerMasks(TimeProvider? time = null)
{
    public static readonly TimeSpan Kept = TimeSpan.FromSeconds(60);
    public static readonly TimeSpan Pause = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan Limit = TimeSpan.FromSeconds(2);
    private const int Many = 1000;

    private sealed class Entry
    {
        public Task<Func<string, string>> Mask = null!;
        /// <summary>Null while the read runs.</summary>
        public DateTimeOffset? Until;
    }

    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);

    public Task<Func<string, string>> GetAsync(string owner, Func<CancellationToken, Task<Func<string, string>>> read, CancellationToken ct)
    {
        lock (_entries)
        {
            var now = _time.GetUtcNow();
            if (!_entries.TryGetValue(owner, out var entry) || entry.Until <= now)
            {
                if (_entries.Count >= Many)
                    foreach (var (old, _) in _entries.Where(e => e.Value.Until <= now).ToList()) _entries.Remove(old);
                entry = new Entry();
                _entries[owner] = entry;
                entry.Mask = ReadAsync(entry, read);
            }
            return entry.Mask.WaitAsync(ct);
        }
    }

    /// <summary>After every write to the owner's store, also one whose outcome is unknown.</summary>
    public void Forget(string owner)
    {
        lock (_entries) _entries.Remove(owner);
    }

    private async Task<Func<string, string>> ReadAsync(Entry entry, Func<CancellationToken, Task<Func<string, string>>> read)
    {
        // Out of the caller's lock.
        await Task.Yield();
        try
        {
            using var limit = new CancellationTokenSource(Limit);
            var mask = await read(limit.Token).WaitAsync(limit.Token);
            lock (_entries) entry.Until = _time.GetUtcNow() + Kept;
            return mask;
        }
        catch
        {
            lock (_entries) entry.Until = _time.GetUtcNow() + Pause;
            throw;
        }
    }
}
