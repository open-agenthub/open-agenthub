namespace AgentHub.Api.Chat;

/// <summary>
/// Delivers to the chats after the request that reported the event was answered (#1116). A long answer goes out in
/// parts, about one per second, and an agent's hook waits three seconds: tied to the hook's request, the delivery
/// stopped with it and the end of the answer was missing. One delivery at a time for each session and chat, in the order
/// they were reported. In memory: a clean shutdown finishes what is running, a crash loses it (docs/chat-relay.md).
/// </summary>
public sealed class ChatDeliveries(ILogger<ChatDeliveries> log, IHostApplicationLifetime? lifetime = null) : IHostedService
{
    /// <summary>Waiting deliveries for one session and chat, and for all of them.</summary>
    public const int MaxPerChat = 20;
    public int MaxTotal { get; init; } = 500;
    /// <summary>For one chat that gets the messages of many sessions.</summary>
    public const int MaxShared = 100;
    /// <summary>Between two deliveries to such a chat, so that it has room for other messages.</summary>
    public TimeSpan SharedPause { get; init; }

    // Together below the 30 seconds that Kubernetes and the host both leave for a shutdown.
    public TimeSpan FinishWithin { get; set; } = TimeSpan.FromSeconds(20);
    public TimeSpan HintWithin { get; set; } = TimeSpan.FromSeconds(5);
    // Twelve thousand characters are four parts. A chat that needs longer than this is not answering.
    public TimeSpan Limit { get; set; } = TimeSpan.FromMinutes(2);

    private readonly Dictionary<(string? Session, string Chat), Queue<(string Session, Func<CancellationToken, Task> Deliver)>> _waiting = [];
    private readonly HashSet<Task> _running = [];
    private readonly CancellationTokenSource _stop = new(), _hurry = new();
    private int _total;
    private bool _stopping;
    private Task? _ending;

    /// <summary>False when the hub shuts down; the caller then delivers itself. A delivery over the bounds is dropped
    /// with a line in the log.</summary>
    /// <param name="shared">One queue for the chat instead of one for each session.</param>
    public bool Enqueue(string session, string chat, Func<CancellationToken, Task> deliver, bool shared = false)
    {
        lock (_waiting)
        {
            if (_stopping) return false;
            var key = (shared ? null : session, chat);
            var busy = _waiting.TryGetValue(key, out var queue);
            if (queue?.Count >= (shared ? MaxShared : MaxPerChat) || _total >= MaxTotal)
            {
                log.LogWarning("A message of session {Session} to {Chat} was dropped: too many are waiting", session, chat);
                return true;
            }
            queue ??= _waiting[key] = new();
            queue.Enqueue((session, deliver));
            _total++;
            if (busy) return true;
            var task = Task.Run(() => RunAsync(key, queue));
            _running.Add(task);
            _ = task.ContinueWith(done => { lock (_waiting) _running.Remove(done); }, TaskScheduler.Default);
            return true;
        }
    }

    private async Task RunAsync((string? Session, string Chat) key, Queue<(string Session, Func<CancellationToken, Task> Deliver)> queue)
    {
        while (true)
        {
            string session;
            Func<CancellationToken, Task> deliver;
            lock (_waiting)
            {
                if (queue.Count == 0) { _waiting.Remove(key); return; }
                (session, deliver) = queue.Dequeue();
                _total--;
            }
            if (_stop.IsCancellationRequested)
            {
                log.LogWarning("A message of session {Session} to {Chat} was not sent: the hub shut down", session, key.Chat);
                continue;
            }
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
            limit.CancelAfter(Limit);
            try { await deliver(limit.Token); }
            catch (Exception ex) { log.LogWarning(ex, "A message of session {Session} to {Chat} was not sent completely", session, key.Chat); }
            if (key.Session is null && SharedPause > TimeSpan.Zero)
                await Task.Delay(SharedPause, _hurry.Token).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }
    }

    /// <summary>Waits until nothing is left, also of what the deliveries themselves add.</summary>
    public async Task DrainAsync()
    {
        while (true)
        {
            Task[] running;
            lock (_waiting) running = [.. _running];
            if (running.Length == 0) return;
            await Task.WhenAll(running);
            await Task.Yield();
        }
    }

    public Task StartAsync(CancellationToken ct)
    {
        // Not only in StopAsync: the host stops the web server first, and an open terminal can keep that busy for all the
        // time there is. The deliveries go on meanwhile, and the end has to be counted from the signal.
        lifetime?.ApplicationStopping.Register(() => _ = EndAsync());
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken ct)
    {
        try { await EndAsync().WaitAsync(ct); }
        catch (OperationCanceledException) { log.LogWarning("The hub shut down before every message to a chat was sent"); }
    }

    private Task EndAsync()
    {
        lock (_waiting) return _ending ??= Task.Run(EndOnceAsync);
    }

    private async Task EndOnceAsync()
    {
        await _hurry.CancelAsync();
        // Requests still come in while the web server stops. Theirs are taken as long as they can be finished.
        if (await EndsAsync(FinishWithin, last: false)) return;
        // The relays answer a cancelled delivery with a last message that a part may be missing.
        await _stop.CancelAsync();
        if (!await EndsAsync(HintWithin, last: true)) log.LogWarning("The hub shut down before every message to a chat was sent");
    }

    private async Task<bool> EndsAsync(TimeSpan within, bool last)
    {
        var until = DateTime.UtcNow + within;
        while (true)
        {
            Task all;
            lock (_waiting)
            {
                if (_running.Count == 0 || last) _stopping = true;
                if (_running.Count == 0) return true;
                all = Task.WhenAll(_running);
            }
            var left = until - DateTime.UtcNow;
            if (left <= TimeSpan.Zero) return false;
            try { await all.WaitAsync(left); }
            catch (TimeoutException) { return false; }
        }
    }
}
