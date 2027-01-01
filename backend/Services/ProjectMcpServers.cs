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
        var state = await ProjectMcpStateAsync(owner, McpIdsOf([], projects), ct);
        return state.Count == 0 ? projects : projects.Select(p => p with {
            McpServers = (p.McpServers ?? []).Select(s => s with { Problem = state[s.Id].Problem }).ToList() }).ToList();
    }

    /// <summary>
    /// What the owner can use of these servers right now, and why not of the rest. One that cannot be used is left
    /// out instead of refusing the start as a session's own does: it would stop every session of the project, over a
    /// server that somebody else may have deleted.
    /// </summary>
    private async Task<IReadOnlyDictionary<string, (McpServerRecord? Server, string? Problem)>> ProjectMcpStateAsync(
        string owner, IEnumerable<string> selected, CancellationToken ct)
    {
        var ids = selected.Distinct(StringComparer.Ordinal).ToList();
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
        // One being deleted gives nothing any more, whoever asks: a session that starts now would keep it for good.
        if (await _projects.GetAsync(owner, rec.ProjectId, ct) is not { Deleting: false } project) return own;
        var ceiling = McpCeiling(rec);
        var selected = (project.McpServers ?? []).Where(s => ceiling?.Contains(s.Id) != false).ToList();
        if (selected.Count == 0) return own;
        var state = await ProjectMcpStateAsync(owner, selected.Select(s => s.Id), ct);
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

    /// <summary>What a session may start another one with: the library servers it has itself, its own and its project's,
    /// without those its sharing settings block.</summary>
    private async Task<IReadOnlyList<McpServerRecord>> EffectiveLibraryServersAsync(SessionRecord rec, CancellationToken ct)
    {
        var own = (await _library.ResolveMcpServersAsync(rec.Owner, ParseMcpServerIds(rec), strict: false, ct)).Where(s => !s.NeedsReentry).ToList();
        var servers = await WithProjectMcpServersAsync(rec.Owner, rec, own, await _ephemeralApiMcps.ListBySessionAsync(rec.Id, ct), ct);
        var blocked = await BlockedMcpServersAsync(rec.Id, ct);
        return servers.Where(s => !blocked.Contains(s.Name)).ToList();
    }

    private async Task<IReadOnlyList<string>> BlockedMcpServersAsync(string sessionId, CancellationToken ct) =>
        (_mcpPolicies is null ? null : await _mcpPolicies.GetMcpPolicyAsync(sessionId, ct))?.BlockedServers ?? [];

    public async Task<CreateSessionRequest> LimitChildMcpAsync(SessionRecord parent, CreateSessionRequest child, CancellationToken ct = default)
    {
        var blocked = await BlockedMcpServersAsync(parent.Id, ct);
        var effective = (await EffectiveLibraryServersAsync(parent, ct)).Select(s => s.Id).ToList();
        // The parent's own stay as they are, also when unusable: creating the child names what is wrong with them.
        var fromProject = child.McpServerIds?.Except(ParseMcpServerIds(parent)).ToList() ?? [];
        if (fromProject.Count > 0)
        {
            // One the parent has only through its project comes to the child through the child's project, or not at all:
            // as the child's own it would outlast the project's selection. Refused, not left out: a child without a
            // server it was meant to have would fail later with nothing pointing here.
            var given = child.ProjectId is null ? null : (await _projects.GetAsync(parent.Owner, child.ProjectId, ct))?.McpServers;
            if (fromProject.Any(id => !effective.Contains(id) || given?.Any(s => s.Id == id) != true))
                throw new CredentialScopeException(CredentialScopeException.McpServerNotAllowed);
            child = child with { McpServerIds = child.McpServerIds!.Except(fromProject).ToList() };
        }
        if (blocked.Count > 0)
        {
            var named = await _library.ResolveMcpServersAsync(parent.Owner, child.McpServerIds ?? [], strict: false, ct);
            var refused = named.Where(s => blocked.Contains(s.Name)).Select(s => s.Id).ToHashSet(StringComparer.Ordinal);
            child = child with { McpServerIds = child.McpServerIds?.Where(id => !refused.Contains(id)).ToList(),
                McpConfigJson = McpConfigAssembler.Merge(child.McpConfigJson, [], blockedServers: blocked) };
        }
        // In the parent's own project the child follows the project like the parent, as long as nothing limits that one.
        if (child.ProjectId == parent.ProjectId && parent.McpCeilingJson is null && blocked.Count == 0) return child;
        return child with { McpCeiling = effective };
    }

    private static HashSet<string>? McpCeiling(SessionRecord rec)
    {
        if (rec.McpCeilingJson is null) return null;
        try { return (JsonSerializer.Deserialize<List<string>>(rec.McpCeilingJson) ?? []).ToHashSet(StringComparer.Ordinal); }
        catch (JsonException) { return []; } // A limit that cannot be read must not become none.
    }

    private static IReadOnlyList<ProjectMcpProblem> ProjectMcpProblems(SessionRecord rec, ProjectInfo? project,
        IReadOnlyDictionary<string, (McpServerRecord? Server, string? Problem)> state, V1PodSpec? scheduled)
    {
        var problems = new List<ProjectMcpProblem>();
        // Any other session refuses to start without a server it selected itself. A routine's runs start on their own.
        if (rec.Mode == SessionMode.Scheduled)
            problems.AddRange(ParseMcpServerIds(rec).Select(id => state.GetValueOrDefault(id).Problem).OfType<string>()
                .Select(problem => new ProjectMcpProblem("", problem, Own: true)));
        if (project is null or { Deleting: true }) return problems;
        var ceiling = McpCeiling(rec);
        var withoutPlace = rec.Mode == SessionMode.Scheduled && scheduled is not null && !MountsMcp(scheduled);
        problems.AddRange((project.McpServers ?? []).Select(s => ceiling?.Contains(s.Id) == false ? new ProjectMcpProblem(s.Name, ProjectMcpProblem.Limited)
            : state[s.Id].Problem is { } problem ? new ProjectMcpProblem(s.Name, problem)
            : withoutPlace ? new ProjectMcpProblem(s.Name, ProjectMcpProblem.Schedule) : null).OfType<ProjectMcpProblem>());
        return problems;
    }

    /// <summary>The servers a list of sessions is checked against: their projects' and what the routines selected.</summary>
    private static IEnumerable<string> McpIdsOf(IEnumerable<SessionRecord> records, IEnumerable<ProjectInfo> projects) =>
        projects.SelectMany(p => p.McpServers ?? []).Select(s => s.Id)
            .Concat(records.Where(r => r.Mode == SessionMode.Scheduled).SelectMany(ParseMcpServerIds));

    private static bool MountsMcp(V1PodSpec spec) => spec.Volumes?.Any(v => v.Name == "mcp") == true;

    public async Task<IReadOnlyList<string>> ListProjectRoutinesAsync(string owner, string projectId, CancellationToken ct = default) =>
        (await _store.ListAsync(owner, ct)).Where(s => s.Mode == SessionMode.Scheduled && s.ProjectId == projectId).Select(s => s.Id).ToList();

    public async Task SyncRoutineMcpAsync(string owner, IReadOnlyCollection<string> sessionIds, CancellationToken ct = default)
    {
        if (await WriteRoutinesMcpAsync(sessionIds.Select(id => (owner, id)), ct) is not (> 0 and var pending)) return;
        _routineMcpPending = true;
        throw new RoutineMcpPendingException(pending);
    }

    public async Task SyncMcpServerAsync(string serverId, CancellationToken ct = default, bool includePending = false)
    {
        if (await WriteRoutinesMcpAsync(await _store.ListRoutinesUsingMcpServerAsync(serverId, ct, includePending), ct) is not (> 0 and var pending)) return;
        _routineMcpPending = true;
        throw new RoutineMcpPendingException(pending, library: true);
    }

    // Set when a change did not reach every routine: nobody can repeat the deletion of an entry that is gone.
    private volatile bool _routineMcpPending;
    public bool RoutineMcpPending => _routineMcpPending;

    /// <summary>Writes the configuration of every routine that selects a server. Besides what
    /// <see cref="SyncMcpServerAsync"/> could not write this covers access that ends without a change to the library:
    /// a group somebody left, a licence that ran out, an account that was removed.</summary>
    public async Task<int> RepairRoutineMcpAsync(CancellationToken ct)
    {
        _routineMcpPending = false;
        var pending = await WriteRoutinesMcpAsync(await _store.ListRoutinesWithMcpServersAsync(ct), ct);
        if (pending > 0) _routineMcpPending = true;
        return pending;
    }

    private async Task<int> WriteRoutinesMcpAsync(IEnumerable<(string Owner, string Id)> routines, CancellationToken ct)
    {
        var pending = 0;
        foreach (var (owner, id) in routines)
        {
            try { if (!await WriteRoutineMcpAsync(owner, id, ct)) pending++; }
            // One routine that cannot be written must not keep the others from it.
            catch (Exception e) when (e is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                pending++;
                _log.LogWarning("Could not write the MCP servers of routine {Id} ({Failure})", id, FailureKind(e));
            }
        }
        return pending;
    }

    private async Task<bool> WriteRoutineMcpAsync(string owner, string id, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            // The project is read under the lock, so of two changes at once the later write has the newer project.
            await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
            if (_runtimeUpdateLock is null || held is not null)
            {
                // Before the selection is read: a change that comes later sets another mark, and that one stays.
                var mark = await _store.GetRoutineMcpMarkAsync(id, ct);
                if (await _store.GetAsync(owner, id, ct) is not { } rec) return true;
                try
                {
                    var cron = await _k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{id}", _opts.Namespace, cancellationToken: ct);
                    await WriteRoutineMcpAsync(owner, rec, cron.Spec.JobTemplate.Spec.Template.Spec, mark, ct);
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
    private async Task WriteRoutineMcpAsync(string owner, SessionRecord rec, V1PodSpec template, string? mark, CancellationToken ct)
    {
        // Without a place for it there is nothing to write; that is shown as a problem of the session.
        if (MountsMcp(template))
            await CreateMcpSecretAsync(owner, rec.Id, await BuildEffectiveMcpConfigAsync(owner, rec, ct) ?? EmptyMcpConfig, ct);
        if (mark is not null) await _store.ClearRoutineMcpMarkAsync(rec.Id, mark, ct);
    }
}
