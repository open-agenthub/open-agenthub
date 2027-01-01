using AgentHub.Api.Models;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>Whether a session that another one started uses its repositories' own agent settings
/// (docs/project-agent-settings.md). The agent names the repository, so its word does not count for one the parent
/// does not have: only what the owner chose for that repository does.</summary>
public static class ChildRepositorySettings
{
    private const int MaxNames = 5;

    public static (bool? Value, string? Reason) Decide(bool? parentValue, IEnumerable<RepoRef> parentRepos, IEnumerable<RepoRef> repos,
        bool? asked, IReadOnlyDictionary<string, bool> choices)
    {
        // First, so that the agent is told even when it asked for the same.
        if (parentValue == false)
            return (false, "The repository's own agent settings are left out, because the session that started this one leaves them out.");
        if (asked == false) return (false, null);
        var known = parentRepos.Select(repo => RepositorySettingsChoices.Key(repo.Url)).Where(key => key.Length > 0).ToHashSet();
        // An address without a name cannot be compared, so nobody can have allowed it. It may also hold a credential.
        var missing = repos.Select(repo => RepositorySettingsChoices.Key(repo.Url))
            .Where(key => key.Length == 0 || !known.Contains(key) && !choices.GetValueOrDefault(key))
            .Select(key => key.Length == 0 ? "a repository whose address could not be read" : key).Distinct().ToList();
        // Said, because nothing would mean the administrator's default, and that never decides about a child.
        if (missing.Count == 0) return (repos.Any() ? true : asked, null);
        var names = string.Join(", ", missing.Take(MaxNames)) + (missing.Count > MaxNames ? $" and {missing.Count - MaxNames} more" : "");
        return (false, $"The repository's own agent settings (MCP servers, hooks, plugins, skills) are left out, because the owner has not allowed them for {names}. "
            + "AGENTS.md and CLAUDE.md are still read. If the task needs the settings, tell the owner: they can allow them on the page of the new session.");
    }
}
