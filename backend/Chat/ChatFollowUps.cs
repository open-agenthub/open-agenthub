using AgentHub.Api.Agents;
using System.Net.Http.Json;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Usage;

namespace AgentHub.Api.Chat;

/// <summary>
/// Replies from chats that need a session started first, or files uploaded. The long poll and the Socket Mode receiver
/// stay free while a pod starts. Each session has a queue of its own, so that a second reply cannot overtake the first
/// and a session that does not get ready delays nobody else's (#937). In memory: a clean shutdown tells whoever
/// still waits, a crash loses it (docs/chat-relay.md).
/// </summary>
public sealed class ChatFollowUps(ISessionService sessions, ISessionStore store, ISessionExpiryLock locks,
    IAgentPodRequests pods, ChatCompletions completions, IConfiguration cfg, ILogger<ChatFollowUps> log, ChatFiles uploads,
    IHostApplicationLifetime? lifetime = null) : IHostedService, IDisposable
{
    /// <summary>Replies that wait or are being delivered, in this replica and of one owner. One person's sessions that
    /// do not get ready must not take the places of everybody.</summary>
    public const int MaxTotal = 32, MaxPerOwner = 8;
    /// <summary>Sessions this replica starts for chats at the same time. Only the start counts: waiting for an agent
    /// costs the cluster nothing, and agents that never get ready would otherwise hold every place.</summary>
    private const int MaxStarts = 4;

    public TimeSpan TellAfter { get; set; } = TimeSpan.FromSeconds(5);
    // Together below the 30 seconds that Kubernetes and the host both leave for a shutdown.
    public TimeSpan FinishWithin { get; set; } = TimeSpan.FromSeconds(10);
    public TimeSpan NoticeWithin { get; set; } = TimeSpan.FromSeconds(5);

    private static string NotDelivered(int messages = 1) => messages == 1
        ? "Your message was not delivered, because AgentHub is restarting. Please send it again in a minute."
        : $"{messages} messages were not delivered, because AgentHub is restarting. Please send them again in a minute.";

    private sealed record Work(SessionInfo Session, string Platform, string Text,
        Func<CancellationToken, Task<bool>> Allowed, Func<string, CancellationToken, Task> Notice, ChatAttachments? Attachments, string? Person)
    {
        /// <summary>The message may have reached the agent. From here on "not delivered" would be a guess.</summary>
        public bool Submitted;
        /// <summary>Ends the wait to tell the person that the message waits.</summary>
        public CancellationTokenSource Heard { get; } = new();
    }

    private readonly Dictionary<string, Queue<Work>> _waiting = [];
    private readonly Dictionary<string, int> _ofOwner = [];
    private readonly HashSet<Task> _running = [];
    private readonly SemaphoreSlim _starts = new(MaxStarts);
    // The first ends every wait, the second also a message that is just being handed over.
    private readonly CancellationTokenSource _stop = new(), _abort = new();
    private int _total;

    /// <summary>Messages and owners that hold a place now.</summary>
    public (int Messages, int Owners) Counts { get { lock (_waiting) return (_total, _ofOwner.Count); } }

    private Task? _ending;

    public static bool Qualifies(SessionInfo session) =>
        session.Mode is SessionMode.Autonomous or SessionMode.Scheduled && session.Phase is "Succeeded" or "Failed"
        || session.Mode == SessionMode.Interactive && session.ConvertedFrom == SessionMode.Autonomous
            && session.Phase is "Pending" or "Running";

    /// <param name="person">Who hears <paramref name="notice"/>, when not everybody in the chat does. Several notices to one
    /// person can become one.</param>
    public async Task EnqueueAsync(SessionInfo session, string platform, string text,
        Func<CancellationToken, Task<bool>> allowed, Func<string, CancellationToken, Task> notice, CancellationToken ct, ChatAttachments? attachments = null,
        string? person = null)
    {
        if (text.Length > AgentMessaging.MaxBodyChars)
        {
            await notice($"Please shorten the message to {AgentMessaging.MaxBodyChars} characters.", ct);
            return;
        }
        if (Take(new Work(session, platform, text, allowed, notice, attachments, person)) is { } refusal) await notice(refusal, ct);
    }

    private string? Take(Work work)
    {
        lock (_waiting)
        {
            if (_ending is not null) return NotDelivered();
            var (id, owner) = (work.Session.Id, work.Session.Owner);
            var own = _ofOwner.GetValueOrDefault(owner);
            if (own >= MaxPerOwner) return $"Not delivered: {MaxPerOwner} messages to your sessions are already waiting, and that is the most. Send it again when one of them has arrived.";
            if (_total >= MaxTotal) return "Not delivered: too many messages are waiting for their sessions right now. Please try again shortly.";
            _total++;
            _ofOwner[owner] = own + 1;
            _ = TellAsync(work);
            if (_waiting.TryGetValue(id, out var queue)) { queue.Enqueue(work); return null; }
            _waiting[id] = queue = new([work]);
            var task = Task.Run(() => RunAsync(id, queue));
            _running.Add(task);
            _ = task.ContinueWith(done => { lock (_waiting) _running.Remove(done); }, TaskScheduler.Default);
            return null;
        }
    }

    private async Task RunAsync(string id, Queue<Work> queue)
    {
        while (true)
        {
            Work work;
            lock (_waiting)
            {
                if (queue.Count == 0) { _waiting.Remove(id); return; }
                work = queue.Dequeue();
            }
            try { await HandleAsync(work); }
            finally
            {
                await work.Heard.CancelAsync();
                lock (_waiting) Leave(work);
            }
        }
    }

    private void Leave(Work work)
    {
        _total--;
        if (--_ofOwner[work.Session.Owner] == 0) _ofOwner.Remove(work.Session.Owner);
    }

    /// <summary>Somebody who hears nothing for a few seconds sends the message again.</summary>
    private async Task TellAsync(Work work)
    {
        try { await Task.Delay(TellAfter, work.Heard.Token); }
        catch (OperationCanceledException) { return; }
        await SayAsync(work, "Your message is queued. It is delivered when the session is ready.", _stop.Token);
    }

    private async Task SayAsync(Work work, string text, CancellationToken ct)
    {
        try { await work.Notice(text, ct); }
        catch (Exception) { log.LogWarning("Could not send a notice about a chat message for {Session}", work.Session.Id); }
    }

    private async Task HandleAsync(Work work)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
        timeout.CancelAfter(TimeSpan.FromMinutes(3));
        string? refusal;
        try { refusal = await DeliverAsync(work, timeout.Token); }
        catch (AgentNotAllowedException) { refusal = "This agent is disabled. Ask an administrator to enable it."; }
        catch (SessionLimitExceededException) { refusal = "Running session limit reached. Stop a session and try again."; }
        catch (ProjectDeletingException) { refusal = "The project of this session was just deleted. Send your message again to continue without it."; }
        catch (UsageLimitExceededException) { refusal = "Usage limit reached. Check your usage before trying again."; }
        catch (Exception) when (_stop.IsCancellationRequested)
        {
            refusal = work.Submitted ? "AgentHub is restarting and could not confirm your message. Check the session before you send it again." : NotDelivered();
        }
        catch (OperationCanceledException) { refusal = "Session startup timed out. Check the session before sending again."; }
        catch (Exception ex)
        {
            log.LogWarning("Chat restart of {Session} failed ({Type})", work.Session.Id, ex.GetType().Name);
            refusal = "Could not restart or confirm delivery. Check the agent, account and session status in the web app.";
        }
        if (refusal is null) return;
        await work.Heard.CancelAsync();
        // Also while the hub shuts down, which has ended every other token by now.
        using var limit = new CancellationTokenSource(_stop.IsCancellationRequested ? NoticeWithin : TimeSpan.FromMinutes(1));
        await SayAsync(work, refusal, limit.Token);
    }

    public Task StartAsync(CancellationToken ct)
    {
        // From the signal on, as in ChatDeliveries: the host stops the web server first, and that can take all the time there is.
        lifetime?.ApplicationStopping.Register(() => _ = EndAsync());
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken ct)
    {
        try { await EndAsync().WaitAsync(ct); }
        catch (OperationCanceledException) { log.LogWarning("The hub shut down before everybody was told about their waiting messages"); }
    }

    private Task EndAsync()
    {
        lock (_waiting)
        {
            if (_ending is not null) return _ending;
            // What nobody has begun is taken out here. Told one after the other, behind a message that is still being handed
            // over, the last ones of a session would not hear it in time.
            var left = _waiting.Values.SelectMany(queue => queue).ToList();
            foreach (var queue in _waiting.Values) queue.Clear();
            foreach (var work in left) Leave(work);
            var active = _running.ToList();
            return _ending = Task.Run(() => EndOnceAsync(left, active));
        }
    }

    private async Task EndOnceAsync(List<Work> left, List<Task> active)
    {
        _abort.CancelAfter(FinishWithin);
        foreach (var work in left) await work.Heard.CancelAsync();
        await _stop.CancelAsync();
        var within = FinishWithin + NoticeWithin;
        using var limit = new CancellationTokenSource(within);
        // At the same time, and one notice for all messages of a person in a chat: the chats limit how many they take.
        var told = left.GroupBy(work => (work.Session.Id, work.Platform, work.Person))
            .Select(group => SayAsync(group.First(), NotDelivered(group.Count()), limit.Token)).ToList();
        // A little more than the limits themselves, which end the work cleanly.
        try { await Task.WhenAll([.. active, .. told]).WaitAsync(within + TimeSpan.FromSeconds(1)); }
        catch (TimeoutException) { log.LogWarning("The hub shut down before everybody was told about their waiting messages"); }
    }

    public void Dispose()
    {
        _stop.Cancel();
        _abort.Cancel();
    }

    private async Task<string?> DeliverAsync(Work work, CancellationToken ct)
    {
        // Taken from the queue at the moment the hub began to shut down.
        ct.ThrowIfCancellationRequested();
        // Held to the end, across replicas: one reply at a time, a burst restarts the session once, and the expiry sweep
        // stays away. The order is that of this replica's queue; between replicas it is whoever gets the lock first. Pause and the settings do not ask for it, only for the lifecycle lock (#903).
        await using var delivery = await WaitForAsync(() => locks.TryAcquireAsync(SessionLease.ChatDelivery(work.Session.Id), ct), ct);
        if (!await work.Allowed(ct)) return "Restart refused. Check your account and write access.";
        var (id, said, refusal) = await PrepareAsync(work, ct);
        if (refusal is not null) return refusal;
        if (said is not null)
        {
            await work.Heard.CancelAsync();
            await work.Notice(said, ct);
        }
        return await HandOverAsync(work, id, ct);
    }

    private static async Task<T> WaitForAsync<T>(Func<Task<T?>> take, CancellationToken ct) where T : class
    {
        T? taken;
        while ((taken = await take()) is null) await Task.Delay(300, ct);
        return taken;
    }

    /// <summary>The session that takes the message, with what the person hears about it, or a refusal.</summary>
    private async Task<(string Id, string? Said, string? Refusal)> PrepareAsync(Work work, CancellationToken ct)
    {
        var source = work.Session;
        var record = await store.GetAsync(source.Owner, source.Id, ct);
        if (record?.Mode is SessionMode.Autonomous or SessionMode.Scheduled)
        {
            await using var start = await WaitForAsync(() => TryStartAsync(source.Id, ct), ct);
            // Read again under the lock. Somebody can have converted it in the web app.
            record = await store.GetAsync(source.Owner, source.Id, ct);
            if (record?.Mode is SessionMode.Autonomous or SessionMode.Scheduled) return await RestartAsync(source, record, start.Lease, ct);
        }
        if (record is null) return (source.Id, null, "This session no longer exists.");
        var runningUpload = work.Attachments is not null && record.Status == "Running";
        var resuming = record.ConvertedFrom == SessionMode.Autonomous && record.Status is "Pending" or "Running";
        return (source.Id, null, runningUpload || resuming ? null : "This session is not running. Check its status in the web app.");
    }

    private sealed class Start(SessionLease lease, SemaphoreSlim places) : IAsyncDisposable
    {
        public SessionLease Lease => lease;
        public async ValueTask DisposeAsync()
        {
            try { await lease.DisposeAsync(); }
            finally { places.Release(); }
        }
    }

    /// <summary>A place and the session's lifecycle lock, or neither: who waits for one of them holds up nobody with the other.</summary>
    private async Task<Start?> TryStartAsync(string id, CancellationToken ct)
    {
        await _starts.WaitAsync(ct);
        SessionLease? lease = null;
        try { lease = await SessionLease.TryTakeAsync(locks, id, ct); }
        finally { if (lease is null) _starts.Release(); }
        return lease is null ? null : new Start(lease, _starts);
    }

    private async Task<(string Id, string? Said, string? Refusal)> RestartAsync(SessionInfo source, SessionRecord record, SessionLease lease, CancellationToken ct)
    {
        if (record.Mode == SessionMode.Autonomous)
        {
            if (record.Status is not ("Succeeded" or "Failed")) return (source.Id, null, "Wait for the autonomous run to finish.");
            await SessionSoftLimit.EnsureCanCreateAsync(store, source.Owner,
                cfg.GetValue("AgentHub:MaxRunningSessionsPerOwner", SessionSoftLimit.DefaultMax), ct);
            var restarted = await sessions.ConvertHeldSessionAsync(source.Owner, source.Id, new ConvertSessionRequest { Resume = true }, lease, ct);
            return SessionStatus.NotStarted(restarted) is { } reason
                ? (source.Id, null, $"Your message was not delivered. {reason} Resume the session in the web app, then send it again.")
                : (source.Id, "Session restarted interactively. Waiting for the agent to accept your message.", null);
        }
        if (await completions.RecentCopyAsync(source.Id, ct) is { } copy) return (copy, null, null);
        var request = SessionDuplication.CopyableRequest(record,
            new DuplicateSessionRequest(record.Title, record.ProjectId, IncludeMcp: true));
        var created = await sessions.CreateSessionAsync(source.Owner, request with
        {
            Mode = SessionMode.Interactive, Prompt = null, Schedule = null, AutoApprove = false, ScheduledBrowser = false
        }, ct);
        if (SessionStatus.NotStarted(created) is { } problem) return (created.Id, null, $"Your message was not delivered. {problem} Send it again to try once more.");
        await completions.RememberCopyAsync(source.Id, created.Id, ct);
        return (created.Id, "Started a fresh interactive copy. The schedule is unchanged.", null);
    }

    private async Task<string?> HandOverAsync(Work work, string id, CancellationToken ct)
    {
        var (source, platform, text, allowed, _, attachments, _) = work;
        // Only once it is really noted. Passes before that wait for the pod, and an earlier prompt can have the same text.
        var noted = false;
        for (; ; await Task.Delay(1000, ct))
        {
            var current = await store.GetAsync(source.Owner, id, ct);
            if (current is null || current.Mode != SessionMode.Interactive || current.Status is "Failed" or "Paused" or "Succeeded")
                return "The session stopped before your message was delivered. Check its status in the web app.";
            if (current.Status != "Running" ||
                await sessions.GetSessionAsync(source.Owner, id, ct) is not { Phase: "Running", PodIp: { Length: > 0 } ip }) continue;
            if (!await allowed(ct)) return "Delivery refused. Check your account and write access.";
            if (attachments is not null)
            {
                try
                {
                    var paths = await uploads.UploadAsync(current, attachments, ct);
                    text = text.Length == 0 ? paths : $"{paths} {text}";
                    attachments = null;
                }
                catch (Files.SessionFileException ex) { return ChatFiles.Refusal(ex.Code); }
                catch (Exception) when (!ct.IsCancellationRequested)
                {
                    // Provider exceptions can contain authenticated URLs.
                    return ChatFiles.Refusal("download_failed");
                }
                if (text.Length > AgentMessaging.MaxBodyChars) return "Files uploaded. Please shorten the caption.";
                if (!await allowed(ct)) return "Delivery refused. Check your account and write access.";
            }
            if (!await completions.BeginAsync(id, source.Owner, platform, ct, text, again: noted)) continue;
            noted = true;
            // With the database away for a moment, another replica can have the lock and be delivering a later reply.
            await locks.EnsureKeptAsync(SessionLease.ChatDelivery(source.Id), ct);
            // An owner handover does not look at the delivery. It gives every session it moves a new token, so what is sent
            // after this line with the old one is refused by any pod the new owner starts.
            if ((await store.GetAsync(source.Owner, id, ct))?.CallbackToken != current.CallbackToken) continue;
            using var request = new HttpRequestMessage(HttpMethod.Post,
                new UriBuilder("http", ip, cfg.GetValue("AgentHub:AgentPort", 7681), "agenthub/messages").Uri);
            request.Headers.Add("X-Agent-Token", current.CallbackToken);
            request.Content = JsonContent.Create(new { body = TypedText.Clean(text), chatReply = true, priority = true });
            ct.ThrowIfCancellationRequested();
            // A timeout after submission is ambiguous. Only an explicit pre-input refusal can safely be retried without
            // entering the message twice. A shutdown lets it finish for the same reason.
            work.Submitted = true;
            using var response = await pods.SendAsync(id, request, HttpCompletionOption.ResponseContentRead,
                TimeSpan.FromSeconds(35), _abort.Token);
            response.EnsureSuccessStatusCode();
            var result = await response.Content.ReadFromJsonAsync<Delivery>(_abort.Token);
            if (result?.Delivered == "pty")
            {
                await sessions.TouchActivityAsync(source.Owner, id, _abort.Token);
                return null;
            }
            // Nothing was typed.
            if (result?.Reason == "person_typed") return PersonTyped;
            if (result?.Reason != "agent_starting")
                return "Could not confirm submission. Check the agent prompt in the web app.";
            work.Submitted = false;
        }
    }

    // A message from the web app joins a draft in the prompt, and both are sent: the draft has to go first.
    public const string PersonTyped = "Your message was not delivered: somebody has used the agent's prompt in the terminal since the last message, "
        + "and a draft may still be there. Open the session in the web app, send or clear the draft, then send your message there. "
        + "After that, replies from here arrive again.";

    private sealed record Delivery(string Delivered, string? Reason);
}
