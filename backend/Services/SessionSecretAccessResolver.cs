using AgentHub.Api.Models;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>Inherited access remains tied to its parent so revoking a grant cannot leave a
/// credential behind in an unattended descendant. A direct owner grant is independent.</summary>
public sealed class SessionSecretAccessResolver(
    IReadOnlyDictionary<string, SessionRecord> sessions,
    IReadOnlyDictionary<string, IReadOnlyList<string>> projects,
    IReadOnlyCollection<string> storedIds)
{
    public IReadOnlyList<string> Selected(SessionRecord session)
    {
        IReadOnlyList<string> project = session.ProjectId is { } id && projects.TryGetValue(id, out var ids) ? ids : [];
        var selected = SessionSecretSelection.Parse(session.SecretIdsJson) ?? (session.ProjectId is null ? [] : project);
        return selected.Where(id => storedIds.Contains(id) && (session.ProjectId is null || project.Contains(id))).ToList();
    }

    public IReadOnlyList<string> Effective(SessionRecord session)
    {
        var ids = Selected(session).Concat(ActiveGrants(session).Select(g => g.SecretId));
        if (Of(session).Ceiling is { } ceiling) ids = ids.Where(ceiling.Contains);
        return ids.Where(storedIds.Contains).Distinct().ToList();
    }

    public IReadOnlyList<StoredSessionSecretGrant> ActiveGrants(SessionRecord session)
        => Of(session).Grants.Where(g => g.Source != "inherited" || InheritedAllowed(session, g)).ToList();

    /// <summary>
    /// Whether the grant leads, through inheritable grants only, to one the owner gave directly. That
    /// an ancestor holds the secret for another reason (its project, a grant without inheritance) is
    /// not enough. Each ancestor is looked at once; a way that comes back to the session itself does
    /// not count.
    /// </summary>
    private bool InheritedAllowed(SessionRecord session, StoredSessionSecretGrant grant)
    {
        if (!storedIds.Contains(grant.SecretId)) return false;
        var seen = new HashSet<string> { session.Id };
        var open = new Stack<string?>([grant.SourceSessionId]);
        while (open.TryPop(out var id))
        {
            if (id is null || !seen.Add(id) || !sessions.TryGetValue(id, out var ancestor)) continue;
            var (grants, ceiling) = Of(ancestor);
            if (ceiling?.Contains(grant.SecretId) == false) continue;
            foreach (var above in grants.Where(g => g.SecretId == grant.SecretId && g.InheritToChildren))
            {
                if (above.Source != "inherited") return true;
                open.Push(above.SourceSessionId);
            }
        }
        return false;
    }

    // Parsed once per record.
    private readonly Dictionary<SessionRecord, (IReadOnlyList<StoredSessionSecretGrant> Grants, IReadOnlyList<string>? Ceiling, string? Json, string? CeilingJson)> _parsed = [];

    private (IReadOnlyList<StoredSessionSecretGrant> Grants, IReadOnlyList<string>? Ceiling) Of(SessionRecord session)
    {
        // The record is mutable, and callers change it before asking again.
        if (!_parsed.TryGetValue(session, out var parsed) || parsed.Json != session.SecretGrantIdsJson || parsed.CeilingJson != session.SecretCeilingJson)
            _parsed[session] = parsed = (SessionSecretGrants.Parse(session.SecretGrantIdsJson), SessionSecretSelection.Parse(session.SecretCeilingJson),
                session.SecretGrantIdsJson, session.SecretCeilingJson);
        return (parsed.Grants, parsed.Ceiling);
    }
}
