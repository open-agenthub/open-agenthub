using AgentHub.Api.Models;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>Control follows current ownership and project settings, independently of read and message access.</summary>
public sealed class AgentControlPolicy(ISessionStore sessions, IProjectStore projects)
{
    public async Task<SessionRecord> TargetAsync(string owner, string? sourceId, string targetId, CancellationToken ct)
    {
        if (sourceId == targetId) throw new KeyNotFoundException();
        var target = await sessions.GetAsync(owner, targetId, ct) ?? throw new KeyNotFoundException();
        if (target.Mode == SessionMode.Scheduled) throw new KeyNotFoundException();
        if (sourceId is not null)
        {
            var source = await sessions.GetAsync(owner, sourceId, ct) ?? throw new KeyNotFoundException();
            if (string.IsNullOrEmpty(source.ProjectId) || source.ProjectId != target.ProjectId)
            {
                var parents = (await sessions.ListAsync(owner, ct)).ToDictionary(s => s.Id, s => s.ParentSessionId);
                if (!SessionDescent.IsDescendant(targetId, sourceId, id => parents.GetValueOrDefault(id)))
                    throw new KeyNotFoundException();
                await CheckProjectAsync(owner, source.ProjectId, ct);
            }
        }
        await CheckProjectAsync(owner, target.ProjectId, ct);
        return target;
    }

    private async Task CheckProjectAsync(string owner, string? id, CancellationToken ct)
    {
        if (id is not null && await projects.GetAsync(owner, id, ct) is not { Deleting: false, AgentControls: true })
            throw new ControlRefusedException("The project does not allow agents to pause or resume sessions. Ask the owner to check project settings.");
    }
}
