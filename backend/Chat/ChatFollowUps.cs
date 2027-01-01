using AgentHub.Api.Agents;
using System.Net.Http.Json;
using System.Threading.Channels;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Usage;

namespace AgentHub.Api.Chat;

// Keep the long poll and Socket Mode receiver available while the pod starts. A session
// always hashes to the same reader so that a second reply cannot overtake the first.
public sealed class ChatFollowUps(ISessionService sessions, ISessionStore store, ISessionExpiryLock locks,
    IAgentPodRequests pods, ChatCompletions completions, IConfiguration cfg, ILogger<ChatFollowUps> log, ChatFiles uploads)
    : BackgroundService
{
    private sealed record Work(SessionInfo Session, string Platform, string Text,
        Func<CancellationToken, Task<bool>> Allowed, Func<string, CancellationToken, Task> Notice, ChatAttachments? Attachments);

    private readonly Channel<Work>[] _queues = Enumerable.Range(0, 4)
        .Select(_ => Channel.CreateBounded<Work>(32)).ToArray();

    public static bool Qualifies(SessionInfo session) =>
        session.Mode is SessionMode.Autonomous or SessionMode.Scheduled && session.Phase is "Succeeded" or "Failed"
        || session.Mode == SessionMode.Interactive && session.ConvertedFrom == SessionMode.Autonomous
            && session.Phase is "Pending" or "Running";

    public async Task EnqueueAsync(SessionInfo session, string platform, string text,
        Func<CancellationToken, Task<bool>> allowed, Func<string, CancellationToken, Task> notice, CancellationToken ct, ChatAttachments? attachments = null)
    {
        if (text.Length > AgentMessaging.MaxBodyChars)
        {
            await notice($"Please shorten the message to {AgentMessaging.MaxBodyChars} characters.", ct);
            return;
        }
        var queue = _queues[(uint)session.Id.GetHashCode(StringComparison.Ordinal) % _queues.Length];
        if (!queue.Writer.TryWrite(new Work(session, platform, text, allowed, notice, attachments)))
            await notice("Too many sessions are starting. Please try again shortly.", ct);
    }

    protected override Task ExecuteAsync(CancellationToken stoppingToken) =>
        Task.WhenAll(_queues.Select(queue => RunAsync(queue.Reader, stoppingToken)));

    private async Task RunAsync(ChannelReader<Work> reader, CancellationToken ct)
    {
        await foreach (var work in reader.ReadAllAsync(ct))
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromMinutes(3));
            string? refusal;
            try { refusal = await DeliverAsync(work, timeout.Token); }
            catch (AgentNotAllowedException) { refusal = "This agent is disabled. Ask an administrator to enable it."; }
            catch (SessionLimitExceededException) { refusal = "Running session limit reached. Stop a session and try again."; }
            catch (ProjectDeletingException) { refusal = "The project of this session was just deleted. Send your message again to continue without it."; }
            catch (UsageLimitExceededException) { refusal = "Usage limit reached. Check your usage before trying again."; }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            { refusal = "Session startup timed out. Check the session before sending again."; }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                log.LogWarning("Chat restart of {Session} failed ({Type})", work.Session.Id, ex.GetType().Name);
                refusal = "Could not restart or confirm delivery. Check the agent, account and session status in the web app.";
            }
            if (refusal is not null)
            {
                try { await work.Notice(refusal, ct); }
                catch (Exception) when (!ct.IsCancellationRequested)
                { log.LogWarning("Could not send restart notice for {Session}", work.Session.Id); }
            }
        }
    }

    private async Task<string?> DeliverAsync(Work work, CancellationToken ct)
    {
        var (source, platform, text, allowed, notice, attachments) = work;
        // The expiry sweep must not delete the session between validation and resume.
        // Another replica handling a burst must re-read the mode after the first conversion.
        IAsyncDisposable? lease;
        while ((lease = await locks.TryAcquireAsync(source.Id, ct)) is null) await Task.Delay(300, ct);
        await using var held = lease;
        if (!await allowed(ct)) return "Restart refused. Check your account and write access.";
        var record = await store.GetAsync(source.Owner, source.Id, ct);
        if (record is null) return "This session no longer exists.";
        var id = source.Id;
        if (record.Mode == SessionMode.Autonomous)
        {
            if (record.Status is not ("Succeeded" or "Failed")) return "Wait for the autonomous run to finish.";
            await SessionSoftLimit.EnsureCanCreateAsync(store, source.Owner,
                cfg.GetValue("AgentHub:MaxRunningSessionsPerOwner", SessionSoftLimit.DefaultMax), ct);
            var restarted = await sessions.ConvertHeldSessionAsync(source.Owner, id, new ConvertSessionRequest { Resume = true }, held, ct);
            if (SessionStatus.NotStarted(restarted) is { } reason) return $"Your message was not delivered. {reason} Resume the session in the web app, then send it again.";
            await notice("Session restarted interactively. Waiting for the agent to accept your message.", ct);
        }
        else if (record.Mode == SessionMode.Scheduled)
        {
            var copy = await completions.RecentCopyAsync(source.Id, ct);
            if (copy is null)
            {
                var request = SessionDuplication.CopyableRequest(record,
                    new DuplicateSessionRequest(record.Title, record.ProjectId, IncludeMcp: true));
                var created = await sessions.CreateSessionAsync(source.Owner, request with
                {
                    Mode = SessionMode.Interactive, Prompt = null, Schedule = null, AutoApprove = false, ScheduledBrowser = false
                }, ct);
                if (SessionStatus.NotStarted(created) is { } reason) return $"Your message was not delivered. {reason} Send it again to try once more.";
                id = created.Id;
                await completions.RememberCopyAsync(source.Id, id, ct);
                await notice("Started a fresh interactive copy. The schedule is unchanged.", ct);
            }
            else id = copy;
        }
        else
        {
            var runningUpload = attachments is not null && record.Status == "Running";
            var resuming = record.ConvertedFrom == SessionMode.Autonomous && record.Status is "Pending" or "Running";
            if (record.Mode != SessionMode.Interactive || !(runningUpload || resuming))
                return "This session is not running. Check its status in the web app.";
        }

        while (true)
        {
            var current = await store.GetAsync(source.Owner, id, ct);
            if (current is null || current.Mode != SessionMode.Interactive || current.Status is "Failed" or "Paused" or "Succeeded")
                return "The session stopped before your message was delivered. Check its status in the web app.";
            if (current.Status == "Running" &&
                await sessions.GetSessionAsync(source.Owner, id, ct) is { Phase: "Running", PodIp: { Length: > 0 } ip })
            {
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
                await completions.BeginAsync(id, source.Owner, platform, ct, text);
                using var request = new HttpRequestMessage(HttpMethod.Post,
                    new UriBuilder("http", ip, cfg.GetValue("AgentHub:AgentPort", 7681), "agenthub/messages").Uri);
                request.Headers.Add("X-Agent-Token", current.CallbackToken);
                request.Content = JsonContent.Create(new { body = text, chatReply = true, priority = true });
                // A timeout after submission is ambiguous. Only an explicit pre-input
                // refusal can safely be retried without entering the message twice.
                using var response = await pods.SendAsync(id, request, HttpCompletionOption.ResponseContentRead,
                    TimeSpan.FromSeconds(35), ct);
                response.EnsureSuccessStatusCode();
                var result = await response.Content.ReadFromJsonAsync<Delivery>(ct);
                if (result?.Delivered == "pty")
                {
                    await sessions.TouchActivityAsync(source.Owner, id, ct);
                    return null;
                }
                if (result?.Reason != "agent_starting")
                    return "Could not confirm submission. Check the agent prompt in the web app.";
            }
            await Task.Delay(1000, ct);
        }
    }

    private sealed record Delivery(string Delivered, string? Reason);
}
