using AgentHub.Api.Persistence;
using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>What the live pod says about the choice for a repository's own agent settings (docs/project-agent-settings.md).</summary>
public static class RepositorySettingsState
{
    /// <summary>The runtime repeats its answer for about a minute and a half. Much longer silence means that it does
    /// not know the setting.</summary>
    public static readonly TimeSpan AnswerTime = TimeSpan.FromMinutes(3);

    /// <summary>Whether the pod was started with the other choice. One without the variable is from an older hub, which
    /// always used the repository's settings.</summary>
    public static bool PendingRestart(SessionRecord record, V1Pod? pod)
    {
        if (pod?.Metadata?.DeletionTimestamp is not null || pod?.Status?.Phase is not ("Pending" or "Running")) return false;
        var live = pod.Spec?.Containers?.FirstOrDefault(c => c.Name == "agent")?.Env?
            .FirstOrDefault(v => v.Name == AgentPodSpecFactory.RepositorySettingsVariable)?.Value;
        return (live ?? AgentPodSpecFactory.RepositorySettingsValue(null)) != AgentPodSpecFactory.RepositorySettingsValue(record.RepositorySettings);
    }

    /// <summary>The pod was told to leave them out, runs for a while and has not said that it did.</summary>
    public static bool Unanswered(SessionRecord record, V1Pod? pod, DateTime now) =>
        record.RepositorySettings == false && record.RepositorySettingsReport is null && !PendingRestart(record, pod)
        && pod?.Status?.Phase == "Running" && pod.Metadata?.DeletionTimestamp is null
        && pod.Status.ContainerStatuses?.FirstOrDefault(c => c.Name == "agent")?.State?.Running?.StartedAt is { } started
        && now - started.ToUniversalTime() > AnswerTime;
}
