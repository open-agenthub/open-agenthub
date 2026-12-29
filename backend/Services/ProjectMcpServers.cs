using System.Text.Json;
using System.Text.Json.Nodes;
using AgentHub.Api.Library;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using k8s;
using k8s.Models;

namespace AgentHub.Api.Services;

// The MCP servers a project gives to its sessions (docs/project-mcp-servers.md).
public sealed partial class KubernetesSessionService
{
    // A selection belongs to one project; the limit only keeps a request from growing without end.
    private const int MaxProjectMcpServers = 100;

    private const string EmptyMcpConfig = """{"mcpServers":{}}""";

    // Another request holds a session's lifecycle lock for the length of one change, rarely longer.
    private static readonly TimeSpan RoutineLockWait = TimeSpan.FromMilliseconds(300);
    private const int RoutineLockAttempts = 10;

    public async Task<IReadOnlyList<ProjectMcpServer>> SelectProjectMcpServersAsync(string owner,
        IReadOnlyCollection<string> ids, IReadOnlyList<ProjectMcpServer>? current = null, CancellationToken ct = default)
    {
        if (ids.Count > MaxProjectMcpServers)
            throw new ArgumentException($"A project can have at most {MaxProjectMcpServers} MCP servers.");
        var kept = (current ?? []).ToDictionary(s => s.Id, StringComparer.Ordinal);
        await _library.ResolveMcpServersAsync(owner, ids.Where(id => !kept.ContainsKey(id)).ToList(), strict: true, ct);
        // One that is selected already may be gone by now. It stays, marked, until the owner takes it out: refusing it
        // would block every other change, and dropping it would hide why sessions go without it.
        var usable = (await _library.ResolveMcpServersAsync(owner, ids, strict: false, ct)).ToDictionary(s => s.Id, StringComparer.Ordinal);
        return ids.Distinct(StringComparer.Ordinal)
            .Select(id => usable.TryGetValue(id, out var server) ? new ProjectMcpServer(id, server.Name) : kept[id] with { Problem = null }).ToList();
    }

    public async Task<IReadOnlyList<ProjectInfo>> WithMcpProblemsAsync(string owner, IReadOnlyList<ProjectInfo> projects,
        CancellationToken ct = default)
    {
        var state = await ProjectMcpStateAsync(owner, projects.SelectMany(p => p.McpServers ?? []), ct);
        return state.Count == 0 ? projects : projects.Select(p => p with {
            McpServers = (p.McpServers ?? []).Select(s => s with { Problem = state[s.Id].Problem }).ToList() }).ToList();
    }

    /// <summary>
    /// What the owner can use of these servers right now, and why not of the rest. One that cannot be used is left
    /// out instead of refusing the start as a session's own does: it would stop every session of the project, over a
    /// server that somebody else may have deleted.
    /// </summary>
    private async Task<IReadOnlyDictionary<string, (McpServerRecord? Server, string? Problem)>> ProjectMcpStateAsync(
        string owner, IEnumerable<ProjectMcpServer> selected, CancellationToken ct)
    {
        var ids = selected.Select(s => s.Id).Distinct(StringComparer.Ordinal).ToList();
        var state = new Dictionary<string, (McpServerRecord?, string?)>(StringComparer.Ordinal);
        if (ids.Count == 0) return state;
        var usable = (await _library.ResolveMcpServersAsync(owner, ids, strict: false, ct)).ToDictionary(s => s.Id, StringComparer.Ordinal);
        var missing = ids.Where(id => !usable.ContainsKey(id)).ToList();
        var existing = missing.Count == 0 ? []
            : (await _mcpServers.GetManyAsync(missing, ct)).Select(s => s.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var id in ids)
            state[id] = !usable.TryGetValue(id, out var server)
                ? (null, existing.Contains(id) ? ProjectMcpProblem.Unshared : ProjectMcpProblem.Deleted)
                : server.NeedsReentry ? (null, ProjectMcpProblem.Secret)
                : !HasUsableConfig(server) ? (null, ProjectMcpProblem.Config)
                : (server, null);
        return state;
    }

    private static bool HasUsableConfig(McpServerRecord server)
    {
        if (string.Equals(server.Kind, "api", StringComparison.OrdinalIgnoreCase)) return true;
        try { return JsonNode.Parse(server.ConfigJson) is JsonObject; }
        catch (JsonException) { return false; }
    }

    /// <summary>
    /// The session's own servers followed by those of its project. The session's own win on the same name, the API
    /// sources registered for it included: those are merged after the library's, so without this they would lose.
    /// </summary>
    private async Task<IReadOnlyList<McpServerRecord>> WithProjectMcpServersAsync(string owner, SessionRecord rec,
        IReadOnlyList<McpServerRecord> own, IEnumerable<EphemeralApiMcpEntry> ephemeral, CancellationToken ct)
    {
        if (rec.ProjectId is null) return own;
        var selected = (await _projects.GetAsync(owner, rec.ProjectId, ct))?.McpServers ?? [];
        if (selected.Count == 0) return own;
        var state = await ProjectMcpStateAsync(owner, selected, ct);
        var names = own.Select(s => s.Name).Concat(ephemeral.Select(e => e.Name)).ToHashSet(StringComparer.Ordinal);
        var result = own.ToList();
        foreach (var server in selected)
        {
            var (usable, problem) = state[server.Id];
            if (usable is null)
                _log.LogWarning("Session {Id} goes without MCP server {ServerId} of its project ({Problem})", rec.Id, server.Id, problem);
            else if (names.Add(usable.Name))
                result.Add(usable);
        }
        return result;
    }

    private static IReadOnlyList<ProjectMcpProblem> ProjectMcpProblems(SessionRecord rec, IReadOnlyList<ProjectMcpServer> selected,
        IReadOnlyDictionary<string, (McpServerRecord? Server, string? Problem)> state, V1PodSpec? scheduled)
    {
        if (selected.Count == 0) return [];
        var withoutPlace = rec.Mode == SessionMode.Scheduled && scheduled is not null && !MountsMcp(scheduled);
        return selected.Select(s => state[s.Id] is var found && found.Problem is { } problem ? new ProjectMcpProblem(s.Name, problem)
            : withoutPlace ? new ProjectMcpProblem(s.Name, ProjectMcpProblem.Schedule) : null).OfType<ProjectMcpProblem>().ToList();
    }

    private static bool MountsMcp(V1PodSpec spec) => spec.Volumes?.Any(v => v.Name == "mcp") == true;

    public async Task<IReadOnlyList<string>> ListProjectRoutinesAsync(string owner, string projectId, CancellationToken ct = default) =>
        (await _store.ListAsync(owner, ct)).Where(s => s.Mode == SessionMode.Scheduled && s.ProjectId == projectId).Select(s => s.Id).ToList();

    public async Task SyncRoutineMcpAsync(string owner, IReadOnlyCollection<string> sessionIds, CancellationToken ct = default,
        string? leaving = null)
    {
        var pending = 0;
        foreach (var id in sessionIds)
        {
            try { if (!await SyncRoutineMcpAsync(owner, id, leaving, ct)) pending++; }
            // One routine that cannot be written must not keep the others from it.
            catch (Exception e) when (e is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                pending++;
                _log.LogWarning("Could not write the MCP servers of routine {Id} ({Failure})", id, FailureKind(e));
            }
        }
        if (pending > 0) throw new RoutineMcpPendingException(pending);
    }

    private async Task<bool> SyncRoutineMcpAsync(string owner, string id, string? leaving, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            // The project is read under the lock, so of two changes at once the later write has the newer project.
            await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
            if (_runtimeUpdateLock is null || held is not null)
            {
                if (await _store.GetAsync(owner, id, ct) is not { } rec) return true;
                if (leaving is not null && rec.ProjectId == leaving) rec.ProjectId = null; // Read for this only, not stored.
                try
                {
                    var cron = await _k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{id}", _opts.Namespace, cancellationToken: ct);
                    await WriteRoutineMcpAsync(owner, rec, cron.Spec.JobTemplate.Spec.Template.Spec, ct);
                    return true;
                }
                catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound)
                {
                    // Being created right now, possibly with the project as it was before; or its schedule is lost.
                    if (attempt == RoutineLockAttempts) return true;
                }
            }
            else if (attempt == RoutineLockAttempts) return false;
            await Task.Delay(RoutineLockWait, ct);
        }
    }

    /// <summary>Its runs mount the secret by name and read it when they start. An empty configuration is written, not
    /// removed: a run whose secret is missing never starts.</summary>
    private async Task WriteRoutineMcpAsync(string owner, SessionRecord rec, V1PodSpec template, CancellationToken ct)
    {
        if (!MountsMcp(template)) return; // Shown as a problem of the session instead.
        await CreateMcpSecretAsync(owner, rec.Id, await BuildEffectiveMcpConfigAsync(owner, rec, ct) ?? EmptyMcpConfig, ct);
    }
}
