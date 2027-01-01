using AgentHub.Api.Persistence;
using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>Observe starts even when nobody has the session page open.</summary>
public sealed class StartProblemMonitor(StartProblemStore store, ISessionService sessions, ISessionStore records,
    ISessionExpiryLock locks, ISessionMessageDelivery delivery, ILogger<StartProblemMonitor> log)
{
    public async Task ObserveAsync(IReadOnlyDictionary<string, V1Pod> pods, CancellationToken ct)
    {
        var waiting = new HashSet<string>();
        foreach (var (id, pod) in pods)
        {
            // The recovery pass already lists every pod. Only suspect starts need a fresh read.
            if (pod.Status?.Phase is not ("Pending" or "Failed") ||
                SessionStartupFailure.FromPod(pod, []) is null) continue;
            try
            {
                await using var held = await locks.TryAcquireAsync(id, ct);
                if (held is null) continue;
                var record = await records.GetByIdAsync(id, ct);
                if (record?.Status is not (SessionStatus.Pending or SessionStatus.Running)) continue;
                await locks.EnsureKeptAsync(id, ct);
                var current = await sessions.GetSessionAsync(record.Owner, id, ct);
                if (current?.StartProblem?.Code == "scheduling") waiting.Add(id);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception error) when (error is not OutOfMemoryException)
            {
                log.LogWarning("Will check the start of {SessionId} again next pass", id);
            }
        }

        foreach (var message in await store.QueueAsync(ct, waiting))
        {
            var target = await sessions.GetSessionAsync(message.Owner, message.ToSessionId, ct);
            await AgentMessageDispatch.PushAsync(delivery, target, message, message.FromTitle, ct);
        }
    }
}
