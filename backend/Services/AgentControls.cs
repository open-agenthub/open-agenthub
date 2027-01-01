using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using k8s.Models;

namespace AgentHub.Api.Services;

public sealed record ControlRequest(string? Reason, Guid RequestId, bool Interrupt = false, string? DecisionId = null);
public sealed record ControlReply(string Status, string Message, string? DecisionId = null);
public sealed record ControlCaller(string Owner, string Actor, SessionRecord? Source = null);

public sealed partial class KubernetesSessionService
{
    // A vanished pod or an empty status from a running pod proves nothing. An init failure
    // prevents the agent starting, as does a final rejection before node assignment.
    private static bool NeverRan(V1Pod pod)
    {
        if (pod.Status?.Phase != "Failed" || pod.Spec is null) return false;
        var agent = pod.Status.ContainerStatuses?.FirstOrDefault(c => c.Name == "agent");
        if (agent is not null && (agent.RestartCount != 0 || agent.LastState?.Terminated is not null ||
            agent.State?.Waiting is null || agent.ContainerID is not null)) return false;
        return string.IsNullOrEmpty(pod.Spec.NodeName) ||
            pod.Status.InitContainerStatuses?.Any(c => c.State?.Terminated is { ExitCode: not 0 }) == true;
    }

    internal async Task<bool> CanRetryFirstAsync(SessionRecord target, ControlState state, CancellationToken ct)
    {
        if (target.Status != SessionStatus.Failed || state.FirstLaunch is not { } launch) return false;
        var pod = await TryReadPodAsync($"session-{target.Id}", ct);
        if (pod is null) return state.NeverStarted;
        return pod.Metadata.Annotations?.TryGetValue(StartAnnotation, out var actual) == true && actual == launch && NeverRan(pod);
    }

    internal async Task<bool> HasAgentArchiveAsync(SessionRecord target, CancellationToken ct) =>
        _artifacts.IsConfigured && await _artifacts.HeadAsync(
            AgentSessionResourceOrchestrator.NativeStateKey(Sanitize(target.Owner), target), ct) is { Size: > 0 };

    internal Task<SessionInfo> ResumeFromAgentAsync(SessionRecord target, bool requireArchive, Func<CancellationToken, Task> check, CancellationToken ct) =>
        ResumeSessionCoreAsync(target.Owner, target.Id, ct, requireArchive: requireArchive, beforeResume: check);

    internal async Task PauseFromAgentAsync(SessionRecord target, bool interrupt, Func<CancellationToken, Task> check, CancellationToken ct)
    {
        var pod = await TryReadPodAsync($"session-{target.Id}", ct);
        if (pod?.Status?.Phase != "Running" || string.IsNullOrEmpty(pod.Metadata.Uid) || pod.Metadata.DeletionTimestamp is not null)
            throw new InvalidOperationException("There is no running pod.");
        await CheckpointAndPauseAsync(target, pod, update: false, automatic: !interrupt, ct, beforeStop: check);
    }
}

/// <summary>One policy for the session, personal token and approved client tools.</summary>
public sealed class AgentControls(AgentControlPolicy policy, AgentControlStore store, ISessionExpiryLock locks,
    ISessionService sessions, DecisionRequestService decisions)
{
    private static ControlReply Refuse(string message) => new("refused", message + " Use a new request ID for a new attempt.");
    internal static string Label(string text, int limit) =>
        string.Concat(text.EnumerateRunes().Where(r => System.Text.Rune.GetUnicodeCategory(r) is not
            (System.Globalization.UnicodeCategory.Control or System.Globalization.UnicodeCategory.Format
            or System.Globalization.UnicodeCategory.LineSeparator or System.Globalization.UnicodeCategory.ParagraphSeparator))
            .Take(limit)).Trim();

    public async Task<ControlReply> ActAsync(ControlCaller caller, string id, bool resume, ControlRequest request, CancellationToken ct)
    {
        if (request.RequestId == Guid.Empty || string.IsNullOrWhiteSpace(request.Reason) || request.Reason.Length > 500)
            return Refuse("Give a request ID and a short reason of up to 500 characters.");
        if (sessions is not KubernetesSessionService runtime) return Refuse("Session controls are unavailable. Ask the owner.");
        var owner = caller.Owner;
        var source = caller.Source;
        var reserved = false;
        var outcome = "failed";
        var deadline = DateTime.UtcNow.AddSeconds(30);
        try
        {
            var target = await policy.TargetAsync(owner, source?.Id, id, ct);
            string PauseReply() => target.Mode == SessionMode.Autonomous
                ? "The session was saved and paused. Only the owner can resume this autonomous task in AgentHub."
                : "The session was saved and paused.";
            var operation = resume ? "resume" : "pause";
            async Task<ControlReply?> Previous() =>
                await store.OutcomeAsync(request.RequestId, owner, source?.Id, id, operation, ct) switch
                {
                    "pending" => new("pending", "This attempt is still pending. Check again with the same request ID."),
                    "paused" => new("paused", PauseReply()),
                    "resumed" => new("resumed", "Resume requested. Check session_get for progress."),
                    "failed" => new("failed", "This attempt was unsuccessful or unconfirmed. Check session_get. Use a new request ID for a new attempt."),
                    _ => null
                };
            if (await Previous() is { } recorded) return recorded;
            var expected = await store.ReadAsync(owner, id, ct);
            var origin = source is null ? null : await store.ReadAsync(owner, source.Id, ct);
            var texts = await sessions.MaskSessionTextsAsync(id, [caller.Actor, request.Reason, target.Title], ct);
            if (source is not null) texts = await sessions.MaskSessionTextsAsync(source.Id, texts, ct);
            var actor = Label(texts[0], 96);
            var reason = Label(texts[1], 500);
            if (reason.Length == 0) return Refuse("Give a short reason for this operation.");
            async Task Check(CancellationToken token)
            {
                await locks.EnsureKeptAsync(id, token);
                target = await policy.TargetAsync(owner, source?.Id, id, token);
                if ((await store.ReadAsync(owner, id, token)).Epoch != expected.Epoch ||
                    source is not null && (await store.ReadAsync(owner, source.Id, token)).Epoch != origin!.Epoch)
                    throw new ControlRefusedException("The session changed. Check session_get before trying again.");
            }
            while (true)
            {
                await using (var held = await locks.TryAcquireAsync(id, ct))
                {
                    if (!reserved && await Previous() is { } prior) return prior;
                    if (held is null) return Refuse("Session maintenance is in progress. Try again later.");
                    await Check(ct);
                    if (target.ProviderSwitchPending || target.MaintenanceUntil > DateTime.UtcNow)
                        return Refuse("The session has another operation in progress. Check it in AgentHub.");
                    if (target.StartFiles is { Released: null })
                        return Refuse("The starting files were never released. Ask the owner to check the files in AgentHub.");
                    if (resume && target.Status is not (SessionStatus.Paused or SessionStatus.Failed))
                        return Refuse("Only a paused or failed session can resume. Check its current state.");
                    if (!resume && target.Status != SessionStatus.Running)
                        return Refuse("Only a running session can pause. Check its current state.");
                    if (resume && target.Agent == AgentKind.OpenClaw)
                        return Refuse("OpenClaw needs an updated runtime to reopen its chat. Ask the owner to check it in AgentHub.");
                    if (!resume && target.Mode == SessionMode.Autonomous && !request.Interrupt)
                        return Refuse("An autonomous task requires interrupt=true to pause. Only its owner can resume it in AgentHub.");
                    if (resume && target.Mode == SessionMode.Autonomous && !await runtime.CanRetryFirstAsync(target, expected, ct))
                        return Refuse("It would run its task again from the start. Ask the owner to resume it in AgentHub.");
                    var saved = resume && await runtime.HasAgentArchiveAsync(target, ct);
                    if (resume && !saved && !await runtime.CanRetryFirstAsync(target, expected, ct))
                        return Refuse("There is no verified saved conversation and the first task may already have run. Ask the owner to check before resuming in AgentHub.");
                    if (resume && target.Status == SessionStatus.Paused && !expected.AgentPaused && request.DecisionId is null)
                    {
                        if (source is null) return Refuse("Ask the owner to resume this session in AgentHub.");
                        var when = expected.PausedAt?.ToString("u") ?? "an unknown time";
                        var question = $"Allow session {source.Id} to resume “{Label(texts[2], 90)}” ({id}) once? Paused by {expected.Actor ?? "the owner or an unknown caller"} at {when}.";
                        var decision = await decisions.AskResumeAsync(source, question, $"Reason from session {source.Id}: “{reason}”",
                            AgentControlStore.Binding(id, expected.Epoch, origin!.Epoch), ct);
                        return new("pending", "Wait for the owner, then repeat with this decision ID.", decision.Id);
                    }
                    if (!reserved)
                    {
                        await store.ReserveAsync(request.RequestId, owner, source?.Id, origin?.Epoch, id, expected,
                            resume ? "resume" : "pause", actor, reason, request.DecisionId, ct);
                        reserved = true;
                    }
                    if (resume)
                    {
                        await Check(ct);
                        var result = await runtime.ResumeFromAgentAsync(target, saved, Check, ct);
                        if (result.Phase == SessionStatus.Failed) return Refuse("The start failed. Check session_get before retrying.");
                        outcome = "resumed";
                        return new(outcome, "Resume requested. Check session_get for progress.");
                    }
                    try
                    {
                        await runtime.PauseFromAgentAsync(target, request.Interrupt, Check, ct);
                        // Capture this pause's epoch while the lifecycle lock still excludes a later human pause.
                        using var finish = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                        await store.FinishAsync(request.RequestId, "paused", finish.Token);
                        reserved = false;
                        outcome = "paused";
                        return new(outcome, PauseReply());
                    }
                    catch (RuntimeUpdateConfirmationRequiredException) when (!request.Interrupt)
                    {
                        if (DateTime.UtcNow >= deadline)
                            return Refuse("Idle could not be confirmed. Ask the owner before retrying with interrupt=true.");
                    }
                }
                // A person's action takes precedence while we wait for the end of a turn.
                await Task.Delay(TimeSpan.FromSeconds(2), ct);
            }
        }
        catch (KeyNotFoundException) { return Refuse("Session unavailable. Check ownership and project membership."); }
        catch (DecisionRefusedException e) when (e.Code == "too_many_open_decisions")
        { return Refuse("Too many decisions are open. Wait for the owner to answer one."); }
        catch (ControlRefusedException e) { return Refuse(e.Message); }
        catch (Exception e) when (e is not OutOfMemoryException && !ct.IsCancellationRequested)
        { return Refuse("The operation could not be confirmed. Check the session and project settings in AgentHub."); }
        finally
        {
            if (reserved)
            {
                using var finish = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                await store.FinishAsync(request.RequestId, outcome, finish.Token);
            }
        }
    }
}
