using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using AgentHub.Api.Agents;
using AgentHub.Api.Controllers;
using AgentHub.Api.Library;
using AgentHub.Api.Files;
using AgentHub.Api.Models;
using AgentHub.Api.Browser;
using AgentHub.Api.Persistence;
using AgentHub.Api.Storage;
using AgentHub.Api.Usage;
using k8s;
using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>
/// Implements sessions as native Kubernetes objects and keeps a registry in Postgres.
///   - Interactive/Autonomous => one pod per session
///   - Scheduled              => a CronJob
/// Resume works via Claude Code's own session state (.tgz in S3), no PVC.
/// Security: no root, no capabilities, read-only rootfs, dedicated namespace,
/// the agent pod gets no S3 creds (only presigned URLs) and no K8s token.
/// </summary>
public sealed partial class KubernetesSessionService : ISessionService, IExecutionConversationSource, IProviderLoginRepository, IGitSessionCredentials
{
    private readonly ISessionMessageStore? _switchMessages;
    private readonly SessionMessageDelivery? _switchDelivery;
    private readonly IExecutionUsageSnapshots? _executionUsage;
    private readonly IProviderSwitchStore? _providerSwitches;
    private readonly IModelCatalogStore? _switchCatalogs;
    private readonly AgentHub.Api.Permissions.PermissionStore? _switchPermissions;
    private readonly ISessionExecutionStore? _executions;
    private readonly SessionWorkspaceVolumes? _workspaceVolumes;
    private readonly Ee.Sharing.ISessionMcpPolicyReader? _mcpPolicies;
    private readonly Kubernetes _k8s;
    private readonly ISessionExpiryLock? _runtimeUpdateLock;
    private readonly ISessionInterruptionStore? _interruptions;
    private readonly SessionInterruptionOptions _interruptionOptions;
    private readonly SessionDefaultsStore? _defaults;
    private readonly ISessionStore _store;
    private readonly IProjectStore _projects;
    private readonly IArtifactStore _artifacts;
    private readonly IBrowserService _browsers;
    private readonly IGitAuthService _gitAuth;
    private readonly Usage.UsageLimitService _usageLimits;
    private readonly IAllowedAgentsProvider _allowedAgents;
    private readonly ILibraryAccess _library;
    private readonly IMcpServerStore _mcpServers;
    private readonly IEphemeralApiMcpStore _ephemeralApiMcps;
    private readonly IMcpGatewayTokenService _mcpGatewayTokens;
    private readonly ISessionFileCleanup? _fileCleanup;
    private readonly Network.INetworkSessionCleanup? _networkCleanup;
    private readonly IAgentCredentialPusher? _credentialPusher;
    private readonly IAgentPodRequests? _podRequests;
    private readonly Containers.ISessionContainerCleanup? _containerCleanup;
    private readonly ISecretRequestStore? _secretRequests;
    private readonly IDecisionRequestStore? _decisionRequests;
    private readonly Chat.IChatSessionCleanup? _chatCleanup;
    private readonly ISessionSecretCopyLock _secretCopyLock;
    private readonly ISessionStartMarker? _startMarker;
    private readonly IHostApplicationLifetime? _lifetime;
    private readonly ILogger<KubernetesSessionService> _log;
    private readonly AgentHubOptions _opts;
    private readonly string _callbackBaseUrl;
    private readonly string _mcpGatewayBaseUrl;
    private readonly bool _s3Insecure;
    private readonly bool _browserEnabled;
    private readonly bool _spawnMcpEnabled;
    private readonly bool _networkMcpEnabled;
    private readonly bool _containersEnabled;
    private readonly int _maxRunningSessionsPerOwner;
    private readonly string? _frontendOrigin;

    private const string OwnerLabel = "agenthub.dev/owner";
    private const string SessionLabel = "agenthub.dev/session";
    private const string ComponentLabel = "agenthub.dev/component";
    private static readonly TimeSpan PresignTtl = TimeSpan.FromHours(12);

    private readonly RepositorySettingsChoices? _settingsChoices;

    public KubernetesSessionService(IConfiguration cfg, ISessionStore store, IProjectStore projects,
        IArtifactStore artifacts, IBrowserService browsers, IGitAuthService gitAuth,
        Usage.UsageLimitService usageLimits, IAllowedAgentsProvider allowedAgents,
        ILibraryAccess library, IMcpServerStore mcpServers, IEphemeralApiMcpStore ephemeralApiMcps,
        IMcpGatewayTokenService mcpGatewayTokens, ILogger<KubernetesSessionService> log,
        ISessionFileCleanup? fileCleanup = null, Network.INetworkSessionCleanup? networkCleanup = null,
        IAgentCredentialPusher? credentialPusher = null,
        Containers.ISessionContainerCleanup? containerCleanup = null,
        ISessionExpiryLock? runtimeUpdateLock = null,
        ISecretRequestStore? secretRequests = null,
        Kubernetes? cluster = null,
        IAgentPodRequests? podRequests = null,
        Chat.IChatSessionCleanup? chatCleanup = null, ISessionExecutionStore? executions = null, ISessionWorkspaceStore? workspaceStore = null,
        IProviderSwitchStore? providerSwitches = null, IModelCatalogStore? switchCatalogs = null,
        AgentHub.Api.Permissions.PermissionStore? switchPermissions = null, IExecutionUsageSnapshots? executionUsage = null, ISessionMessageStore? switchMessages = null, SessionMessageDelivery? switchDelivery = null,
        Ee.Sharing.ISessionMcpPolicyReader? mcpPolicies = null, SessionDefaultsStore? defaults = null,
        ISessionInterruptionStore? interruptions = null,
        IDecisionRequestStore? decisionRequests = null,
        ISessionSecretCopyLock? secretCopyLock = null,
        ISessionStartMarker? startMarker = null,
        SessionInterruptionOptions? interruptionOptions = null,
        IHostApplicationLifetime? lifetime = null,
        RepositorySettingsChoices? settingsChoices = null)
    {
        _settingsChoices = settingsChoices;
        _lifetime = lifetime;
        _interruptionOptions = interruptionOptions ?? new();
        _startMarker = startMarker;
        _secretCopyLock = secretCopyLock ?? new LocalSessionSecretCopyLock();
        _interruptions = interruptions;
        _decisionRequests = decisionRequests;
        _defaults = defaults;
        _switchMessages = switchMessages; _switchDelivery = switchDelivery;
        _executionUsage = executionUsage;
        _providerSwitches = providerSwitches; _switchCatalogs = switchCatalogs; _switchPermissions = switchPermissions;
        _mcpPolicies = mcpPolicies;
        _executions = executions;
        _chatCleanup = chatCleanup;
        _podRequests = podRequests;
        _secretRequests = secretRequests;
        _log = log;
        _runtimeUpdateLock = runtimeUpdateLock;
        _containerCleanup = containerCleanup;
        _credentialPusher = credentialPusher;
        _store = store;
        _projects = projects;
        _artifacts = artifacts;
        _browsers = browsers;
        _gitAuth = gitAuth;
        _usageLimits = usageLimits;
        _allowedAgents = allowedAgents;
        _library = library;
        _mcpServers = mcpServers;
        _ephemeralApiMcps = ephemeralApiMcps;
        _mcpGatewayTokens = mcpGatewayTokens;
        _fileCleanup = fileCleanup;
        _networkCleanup = networkCleanup;
        _opts = cfg.GetSection("AgentHub").Get<AgentHubOptions>() ?? new AgentHubOptions();
        _callbackBaseUrl = cfg["AgentHub:CallbackBaseUrl"]
            ?? "http://agenthub-backend.agenthub.svc.cluster.local";
        // What agent pods use to reach the in-process OpenAPI MCP gateway.
        // Empty falls back to CallbackBaseUrl (same in-cluster backend service).
        var configuredGateway = cfg["McpGateway:BaseUrl"];
        _mcpGatewayBaseUrl = string.IsNullOrWhiteSpace(configuredGateway)
            ? _callbackBaseUrl.TrimEnd('/')
            : configuredGateway.TrimEnd('/');
        _s3Insecure = cfg.GetValue("S3:InsecureTls", false);
        _browserEnabled = cfg.GetValue("Browser:Enabled", true);
        _spawnMcpEnabled = cfg.GetValue("AgentHub:SpawnMcpEnabled", true);
        _networkMcpEnabled = cfg.GetValue("Network:Enabled", true);
        _containersEnabled = cfg.GetValue("SessionContainers:Enabled", false);
        _maxRunningSessionsPerOwner = SessionSoftLimit.NormalizeMax(
            cfg.GetValue("AgentHub:MaxRunningSessionsPerOwner", SessionSoftLimit.DefaultMax));
        // Origin of the session link returned to an API or MCP caller. See SessionUrl for why this
        // and not the request host.
        _frontendOrigin = cfg["FrontendOrigin"];

        _k8s = cluster ?? new Kubernetes(KubernetesClientConfiguration.IsInCluster()
            ? KubernetesClientConfiguration.InClusterConfig()
            : KubernetesClientConfiguration.BuildConfigFromConfigFile());
        _workspaceVolumes = workspaceStore is null ? null : new SessionWorkspaceVolumes(_k8s, workspaceStore, _opts.Namespace);
    }

    // ---------------------------------------------------------------- Credentials

    public static string CredentialKey(string propertyName) => CredentialSecretFactory.CredentialKey(propertyName);


    public async Task StoreCredentialsAsync(string owner, UserCredentials c, CancellationToken ct = default)
    {
        var name = CredsSecretName(owner);
        var existing = (await ReadSecretOrNullAsync(name, ct))?.Data;
        var secret = CredentialSecretFactory.CreateGeneralSecret(name, _opts.Namespace, Sanitize(owner), existing, c);
        await UpsertSecretAsync(secret, ct);
        _log.LogInformation("Stored credentials for {Owner} ({Keys} keys)", owner, secret.Data.Count);
    }

    public async Task<GitPatInfo> UpsertGitPatAsync(string owner, UpsertGitPatRequest request, CancellationToken ct = default)
    {
        var name = CredsSecretName(owner);
        var existing = await ReadSecretOrNullAsync(name, ct);
        var (secret, info) = CredentialSecretFactory.UpsertGitPat(name, _opts.Namespace, Sanitize(owner), existing?.Data, request);
        if (request.ExpectedId is null)
            await UpsertSecretAsync(secret, ct);
        else
        {
            // A competing write after the id check must never trigger the unconditional upsert fallback.
            try
            {
                if (existing is null)
                    await _k8s.CreateSecretAsync(secret, _opts.Namespace, ct);
                else
                {
                    secret.Metadata.ResourceVersion = existing.Metadata.ResourceVersion;
                    await _k8s.ReplaceSecretAsync(secret, _opts.Namespace, ct);
                }
            }
            catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.Conflict
                || existing is not null && e.Response.StatusCode == System.Net.HttpStatusCode.NotFound)
            {
                throw new GitPatConflictException();
            }
        }
        _log.LogInformation("Stored {Kind} token for {Host} for {Owner}", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(info.Kind), AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(info.Host), owner);
        return info;
    }

    public async Task DeleteGitPatAsync(string owner, string id, CancellationToken ct = default)
    {
        var name = CredsSecretName(owner);
        var existing = (await ReadSecretOrNullAsync(name, ct))?.Data;
        // Nothing stored at all: writing an empty secret would only create one for a user who has
        // never saved a credential.
        if (existing is null) return;
        await UpsertSecretAsync(CredentialSecretFactory.RemoveGitPat(name, _opts.Namespace, Sanitize(owner), existing, id), ct);
        // The id comes straight from the route and is never validated against a format, so it
        // stays out of the log line: a crafted value could forge extra log entries.
        _log.LogInformation("Removed a git token for {Owner}", owner);
    }

    // ---------------------------------------------------------------- Session secrets

    public async Task<IReadOnlyList<SessionSecretInfo>> ListSessionSecretsAsync(string owner, CancellationToken ct = default)
        => SessionSecretStore.Read((await ReadSecretOrNullAsync(UserSecretsName(owner), ct))?.Data)
            .Select(SessionSecretStore.Info).ToList();

    public async Task<SessionSecretInfo> UpsertSessionSecretAsync(string owner, UpsertSessionSecretRequest request,
        CancellationToken ct = default)
    {
        var (sessions, projects) = await SecretSelectionsAsync(owner, ct);
        // Checked inside the write, against the store it is about to replace: a rename that makes
        // two secrets of one session land in the same place is refused before it is stored.
        var entry = await ChangeUserSecretsAsync(owner, data =>
        {
            var written = SessionSecretStore.Upsert(data, request, DateTime.UtcNow);
            SessionSecretConflicts.EnsureNone(SessionSecretStore.Read(data), sessions, projects);
            return written;
        }, ct);
        // The id and nothing else: the name is the owner's text and the value never goes near a log.
        _log.LogInformation("Stored secret {Id} for {Owner}", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(entry.Id), AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(owner));
        await TrySyncSessionSecretsAsync(owner, ct);
        return SessionSecretStore.Info(entry);
    }

    public async Task DeleteSessionSecretAsync(string owner, string id, CancellationToken ct = default)
    {
        if (await ReadSecretOrNullAsync(UserSecretsName(owner), ct) is null) return;
        var removed = await ChangeUserSecretsAsync(owner, data => SessionSecretStore.Remove(data, id), ct);
        await _store.ForgetBrowserUseAsync(owner, id, CancellationToken.None);
        if (removed) _log.LogInformation("Removed a secret for {Owner}", owner);
        // Strict, unlike a store write (#303): success has to mean no copy still holds the value,
        // and a delete repeated after a failure — the id already gone from the store — runs the
        // sync again rather than answering success for copies nobody touched.
        await SyncSessionSecretsAsync(owner, ct);
    }

    // Not cancellable: the caller keeps answers and selections that would use the secret out until this is
    // done, and a request aborted on this side may still be applied.
    public async Task<bool> RemoveUnusedSecretAsync(string owner, string secretId)
    {
        var (sessions, projects) = await SecretSelectionsAsync(owner, CancellationToken.None);
        if (projects.Values.Any(p => p.SecretIds.Contains(secretId)) || sessions.Values.Any(s =>
                SessionSecretSelection.Parse(s.SecretIdsJson)?.Contains(secretId) == true || SessionSecretGrants.Ids(s.SecretGrantIdsJson).Contains(secretId)))
            return false;
        if (await ReadSecretOrNullAsync(UserSecretsName(owner), CancellationToken.None) is not null
            && await ChangeUserSecretsAsync(owner, data => SessionSecretStore.Remove(data, secretId), CancellationToken.None))
            _log.LogInformation("Removed the secret of an answer that did not stand");
        await _store.ForgetBrowserUseAsync(owner, secretId, CancellationToken.None);
        return true;
    }

    public async Task<IReadOnlyList<string>> ResolveSessionSecretIdsAsync(string owner, string? projectId,
        IReadOnlyList<string>? requested, CancellationToken ct = default)
    {
        var stored = SessionSecretStore.Read((await ReadSecretOrNullAsync(UserSecretsName(owner), ct))?.Data);
        var selected = requested is null || requested.Contains(SessionSecretSelection.FollowProject) ? null : requested;
        return SessionSecretSelection.Effective(selected, projectId, await ProjectSecretIdsAsync(owner, projectId, ct), stored);
    }

    private async Task<(Dictionary<string, SessionRecord> Sessions,
        Dictionary<string, (string Name, IReadOnlyList<string> SecretIds)> Projects)> SecretSelectionsAsync(
        string owner, CancellationToken ct)
    {
        var sessions = (await _store.ListAsync(owner, ct)).ToDictionary(r => r.Id);
        var projects = (await _projects.ListAsync(owner, ct)).ToDictionary(p => p.Id,
            p => (p.Name, p.SecretIds ?? []));
        return (sessions, projects);
    }

    /// <summary>Refuses a session record, as it is about to be stored, that would receive two
    /// secrets landing in the same place (#253).</summary>
    private async Task EnsureNoSecretConflictAsync(string owner, SessionRecord rec, CancellationToken ct)
    {
        var (sessions, projects) = await SecretSelectionsAsync(owner, ct);
        sessions[rec.Id] = rec;
        SessionSecretConflicts.EnsureNone(SessionSecretStore.Read((await ReadSecretOrNullAsync(UserSecretsName(owner), ct))?.Data),
            sessions, projects, onlySessions: [rec.Id], onlyProjects: [], selfSessionId: rec.Id);
    }

    public async Task EnsureProjectSecretsFitAsync(string owner, string? projectId, string projectName,
        IReadOnlyList<string> secretIds, CancellationToken ct = default)
    {
        var (sessions, projects) = await SecretSelectionsAsync(owner, ct);
        // A project being created has no sessions yet; its selection is checked on its own.
        var id = projectId ?? "";
        projects[id] = (projectName, secretIds);
        SessionSecretConflicts.EnsureNone(SessionSecretStore.Read((await ReadSecretOrNullAsync(UserSecretsName(owner), ct))?.Data),
            sessions, projects, onlySessions: sessions.Values.Where(s => s.ProjectId == id).Select(s => s.Id).ToList(),
            onlyProjects: [id]);
    }

    private async Task<SessionSecretAccessResolver> SecretAccessResolverAsync(string owner, CancellationToken ct)
        => await SecretAccessResolverAsync(owner, (await ReadSecretOrNullAsync(UserSecretsName(owner), ct))?.Data, ct);

    private async Task<SessionSecretAccessResolver> SecretAccessResolverAsync(string owner, IDictionary<string, byte[]>? store,
        CancellationToken ct)
    {
        var records = (await _store.ListAsync(owner, ct)).ToDictionary(r => r.Id);
        var projects = (await _projects.ListAsync(owner, ct)).ToDictionary(p => p.Id,
            p => p.SecretIds ?? []);
        return new(records, projects, SessionSecretStore.Read(store).Select(s => s.Id).ToList());
    }

    public async Task SyncSessionSecretsAsync(string owner, CancellationToken ct = default)
    {
        await PruneSecretGrantsAsync(owner, ct);
        var records = await _store.ListAsync(owner, ct);
        var pending = 0;
        try
        {
            // A first start may be about to create its copies; once it is done the lists below name them.
            await _secretCopyLock.WaitForHoldersAsync(records.Select(r => r.Id).ToList(), ct);
        }
        catch (Exception e) when (IsSecretCopyFailure(e, ct))
        {
            // The sessions that can be listed are still brought up to date; success is not claimed.
            _log.LogWarning("Could not wait for running secret copy writes ({Failure})", FailureKind(e));
            pending++;
        }
        // Every session that was ever spawned has copies, so the copies are the list of sessions to
        // bring up to date; a session that never ran has nothing to update. Both kinds are listed: a
        // removal that stopped between the two leaves only one. Sessions with a live pod and
        // scheduled sessions are added as well: a copy withdrawn below must come back with a later
        // sync, not only at the next spawn, which a running pod or a scheduled run never goes through.
        var sessionIds = (await ListSecretCopySessionIdsAsync(owner, SessionSecretDeliveryFactory.FilesComponent, ct))
            .Concat(await ListSecretCopySessionIdsAsync(owner, SessionSecretDeliveryFactory.EnvComponent, ct))
            .Concat(records.Where(r => r.Mode == SessionMode.Scheduled).Select(r => r.Id))
            .Concat((await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace,
                    labelSelector: $"{OwnerLabel}={Sanitize(owner)},{ComponentLabel}=agent", cancellationToken: ct)).Items
                .Where(IsLive)
                .Select(pod => pod.Metadata.Labels is { } labels && labels.TryGetValue(SessionLabel, out var id) ? id : null).OfType<string>())
            .Distinct().ToList();
        foreach (var sessionId in sessionIds)
        {
            var (outcome, _) = await UpdateSecretCopiesAsync(sessionId, onlyIfDelivered: false, ct);
            if (outcome == SecretCopyOutcome.Pending) pending++;
            // A run copies its pod from the template, so the copy alone changes only the values
            // behind names the template already lists (#301).
            if (outcome == SecretCopyOutcome.Written && records.Any(r => r.Id == sessionId && r.Mode == SessionMode.Scheduled))
                await TryRefreshScheduledSecretEnvAsync(sessionId, ct);
        }
        if (pending > 0) throw new SessionSecretCopiesPendingException(pending);
    }

    private async Task<IReadOnlyList<string>> ListSecretCopySessionIdsAsync(string owner, string component, CancellationToken ct) =>
        (await _k8s.CoreV1.ListNamespacedSecretAsync(_opts.Namespace,
            labelSelector: $"{OwnerLabel}={Sanitize(owner)},{ComponentLabel}={component}", cancellationToken: ct)).Items
        .Select(copy => copy.Metadata.Labels is { } labels && labels.TryGetValue(SessionLabel, out var id) ? id : null)
        .OfType<string>().ToList();

    private static bool IsLive(V1Pod pod) =>
        pod.Metadata?.DeletionTimestamp is null && pod.Status?.Phase is "Pending" or "Running";

    /// <summary>Prunes inherited grants whose source is gone, also of sessions that never spawned, so a
    /// later regrant on the parent does not revive them.</summary>
    private async Task PruneSecretGrantsAsync(string owner, CancellationToken ct)
    {
        var resolver = await SecretAccessResolverAsync(owner, ct);
        foreach (var session in (await _store.ListAsync(owner, ct)).Where(s => !AllGrantsActive(resolver, s)))
        {
            // Read again for the write: only the grant that lost its source goes, not one the owner
            // gave the session a moment ago.
            await ChangeSecretGrantsAsync(owner, session.Id, async record =>
            {
                var current = await SecretAccessResolverAsync(owner, ct);
                if (AllGrantsActive(current, record)) return false;
                record.SecretGrantIdsJson = SessionSecretGrants.Serialize(current.ActiveGrants(record));
                return true;
            }, ct);
        }

        static bool AllGrantsActive(SessionSecretAccessResolver resolver, SessionRecord session) =>
            resolver.ActiveGrants(session).Count == SessionSecretGrants.Parse(session.SecretGrantIdsJson).Count;
    }

    /// <summary>Applies <paramref name="change"/> to the session's grants as stored now and writes
    /// them only if nobody changed them meanwhile, otherwise again from a new read. Returns the
    /// record as stored, or null when the session is gone.</summary>
    /// <param name="change">Returns whether it changed the record's grants or ceiling.</param>
    private async Task<SessionRecord?> ChangeSecretGrantsAsync(string owner, string id,
        Func<SessionRecord, Task<bool>> change, CancellationToken ct, SecretAnswerClaim? claim = null)
    {
        for (var attempt = 1; attempt <= MaxStoreWriteAttempts; attempt++)
        {
            if (await _store.GetAsync(owner, id, ct) is not { } record) return null;
            var expected = SecretGrantColumns.Of(record);
            if (!await change(record)) return record;
            if (await _store.TryUpdateSecretGrantsAsync(owner, id, expected, SecretGrantColumns.Of(record), claim, ct)) return record;
            await Task.Delay(Random.Shared.Next(5, 20 * attempt), ct);
        }
        throw new InvalidOperationException("The session's secret grants keep changing. Try again.");
    }

    public async Task<SessionInfo> ResyncSessionSecretsAsync(string owner, string id, CancellationToken ct = default)
    {
        if (await _store.GetAsync(owner, id, ct) is null) throw new KeyNotFoundException($"Session {id} not found.");
        await SyncSessionSecretsAsync(owner, ct);
        return (await GetSessionAsync(owner, id, ct))!;
    }

    /// <summary>Masks with what the session's own copies hold — exactly the values the pod can
    /// see, rather than the whole store, whose other values the session never had.</summary>
    public async Task<string> MaskSessionSecretsAsync(string sessionId, string text, CancellationToken ct = default) =>
        (await MaskSessionTextsAsync(sessionId, [text], ct))[0];

    private readonly OwnerMasks _ownerMasks = new();

    public Task<Func<string, string>> OwnerMaskAsync(string owner, CancellationToken ct = default) => _ownerMasks.GetAsync(owner, async limit =>
    {
        var data = (await ReadSecretOrNullAsync(UserSecretsName(owner), limit))?.Data;
        var values = SessionSecretStore.Read(data).Select(e => new KeyValuePair<string, byte[]>(e.Name, SessionSecretStore.Value(data!, e.Id))).ToList();
        values.AddRange(SetupTokens((await ReadSecretOrNullAsync(ProviderSecretName(owner, AgentKind.Claude), limit))?.Data, null));
        return text => SecretMask.Apply(text, values);
    }, ct);

    /// <summary>Claude setup tokens as values to mask, all of an owner's or the one of an account.</summary>
    private static IEnumerable<KeyValuePair<string, byte[]>> SetupTokens(IDictionary<string, byte[]>? data, string? accountId) =>
        (data ?? new Dictionary<string, byte[]>())
            .Where(e => accountId is null || e.Key.StartsWith(accountId + ".", StringComparison.Ordinal))
            .Select(e => ClaudeSetupToken.ValueToMask(e.Value)).OfType<string>()
            .Select(token => new KeyValuePair<string, byte[]>("Claude setup token", Encoding.UTF8.GetBytes(token)));

    public async Task<IReadOnlyList<string>> MaskSessionTextsAsync(string sessionId, IReadOnlyList<string> texts, CancellationToken ct = default)
    {
        if (texts.All(string.IsNullOrEmpty)) return texts;
        var files = (await ReadSecretOrNullAsync(SessionSecretDeliveryFactory.FilesSecretName(sessionId), ct))?.Data;
        var env = (await ReadSecretOrNullAsync(SessionSecretDeliveryFactory.EnvSecretName(sessionId), ct))?.Data;
        var record = await _store.GetByIdAsync(sessionId, ct);
        // Use the delivered config rather than regenerating gateway credentials for a read.
        var mcp = (await ReadSecretOrNullAsync($"mcp-{sessionId}", ct))?.Data;
        var config = mcp is not null && mcp.TryGetValue("mcp.json", out var raw)
            ? Encoding.UTF8.GetString(raw) : record?.McpConfigJson;
        var values = (files ?? new Dictionary<string, byte[]>())
            .Concat(env ?? new Dictionary<string, byte[]>())
            .Concat(record is null ? [] : await SecretsWithoutCopyAsync(record, ct))
            .Concat(SecretMask.SessionCredentials(record?.CallbackToken, config))
            .Concat(record is { Agent: AgentKind.Claude, AuthMode: AgentAuthMode.Subscription or AgentAuthMode.Auto } && (record.CredentialId ?? record.ResolvedCredentialId) is { } account
                ? SetupTokens((await ReadSecretOrNullAsync(ProviderSecretName(record.Owner, AgentKind.Claude), ct))?.Data, account) : []).ToList();
        return texts.Select(text => SecretMask.Apply(text, values)).ToList();
    }

    public async Task<bool> HasBrowserGrantAsync(SessionRecord session, string name, CancellationToken ct)
    {
        var store = (await ReadSecretOrNullAsync(UserSecretsName(session.Owner), ct))?.Data;
        var grants = (await SecretAccessResolverAsync(session.Owner, store, ct)).Effective(session);
        return SessionSecretStore.Read(store).Count(entry => entry.Name == name &&
            entry.Delivery == SessionSecretDelivery.Browser && grants.Contains(entry.Id)) == 1;
    }

    public Task<bool> RememberBrowserUseAsync(SessionRecord session, string secretId)
        => _store.RecordBrowserUseAsync(session.Id, session.Owner, secretId, CancellationToken.None);

    public async Task<(bool Restricted, IReadOnlyList<BrowserSecret> Used)> PrepareBrowserAsync(SessionRecord session, CancellationToken ct)
    {
        var used = await _store.BrowserUsesAsync(session.Id, session.Owner, ct);
        var granted = await BrowserSecretsAsync(session, ct);
        // A routine always starts without cookies. It needs the access mode only.
        return (granted.Count != 0 || used.Count != 0, session.Mode == SessionMode.Scheduled
            ? [] : granted.Where(secret => used.Contains(secret.Id)).ToList());
    }

    public async Task<BrowserSecret?> BrowserSecretAsync(SessionRecord session, string name, CancellationToken ct = default)
        // Two of one name are refused wherever a session's set is decided. Should two edits at once have produced
        // them, neither is used, as in SessionSecretDeliveryFactory.
        => (await BrowserSecretsAsync(session, ct)).Where(s => s.Name == name).ToList() is [var only] ? only : null;

    // What the session's copies do not hold and its text can still contain: a browser secret, and a variable
    // whose name became reserved while the container that received it runs on.
    private async Task<IReadOnlyList<KeyValuePair<string, byte[]>>> SecretsWithoutCopyAsync(SessionRecord session, CancellationToken ct)
    {
        var store = (await ReadSecretOrNullAsync(UserSecretsName(session.Owner), ct))?.Data;
        var stored = SessionSecretStore.Read(store)
            .Where(e => e.Delivery == SessionSecretDelivery.Browser || SessionSecretStore.IsWithheld(e)).ToList();
        if (stored.Count == 0) return [];
        var allowed = (await SecretAccessResolverAsync(session.Owner, store, ct)).Effective(session);
        return stored.Where(e => allowed.Contains(e.Id))
            .Select(e => KeyValuePair.Create(e.Name, SessionSecretStore.Value(store, e.Id)!)).ToList();
    }

    // These have no copy per session: the pod never holds them, and a revoked one is gone with the next request.
    private async Task<IReadOnlyList<BrowserSecret>> BrowserSecretsAsync(SessionRecord session, CancellationToken ct)
    {
        var store = (await ReadSecretOrNullAsync(UserSecretsName(session.Owner), ct))?.Data;
        var stored = SessionSecretStore.Read(store).Where(e => e.Delivery == SessionSecretDelivery.Browser).ToList();
        if (stored.Count == 0) return [];
        var allowed = (await SecretAccessResolverAsync(session.Owner, store, ct)).Effective(session);
        return stored.Where(e => allowed.Contains(e.Id))
            .Select(e => new BrowserSecret(e.Id, e.Name, e.Sites ?? [], e.AnyField, SessionSecretStore.Value(store, e.Id)!)).ToList();
    }

    /// <summary>
    /// The store write is what the owner asked for and has happened; a session whose copy could
    /// not be rewritten gets it at its next start at the latest. Failing the request over it would
    /// tell the owner their secret was not saved when it was.
    /// </summary>
    private async Task TrySyncSessionSecretsAsync(string owner, CancellationToken ct)
    {
        try { await SyncSessionSecretsAsync(owner, ct); }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            _log.LogWarning("Could not bring the running sessions of {Owner} up to date with their secrets ({Failure})", owner, FailureKind(e));
        }
    }

    private enum SecretCopyOutcome
    {
        /// <summary>Both copies hold what the store, the selections and the grants give now.</summary>
        Written,
        /// <summary>The copies could not be written and are deleted: the session receives nothing.</summary>
        Withdrawn,
        /// <summary>The session does not exist for this owner; copies it left behind are deleted.</summary>
        Gone,
        /// <summary>Never delivered to, and the caller asked to leave such a session alone.</summary>
        NotDelivered,
        /// <summary>A copy may still hold a previous value.</summary>
        Pending
    }

    private sealed record WrittenSecretCopies(string Owner, IReadOnlyList<string> EnvNames, string? EnvVersion);

    /// <summary>Writers that do not take the lock (a replica of the previous version during an
    /// update) are the only ones who can still make a conditional write fail.</summary>
    private const int MaxCopyWriteAttempts = 5;

    /// <summary>
    /// The only place that writes or deletes a session's two secret copies, always as the holder of
    /// its lock and from sources read after the lock was taken. Whoever changes a source runs this
    /// afterwards. The kubelet carries a file change into the running pod by itself.
    /// </summary>
    /// <param name="onlyIfDelivered">Leave a session alone that has neither copies nor a pod; it
    /// gets them at its first start.</param>
    private async Task<(SecretCopyOutcome Outcome, WrittenSecretCopies? Copies)> UpdateSecretCopiesAsync(string sessionId,
        bool onlyIfDelivered, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            try { return await UpdateSecretCopiesOnceAsync(sessionId, onlyIfDelivered, ct); }
            catch (SessionSecretCopyLockLostException) when (attempt < MaxLockAttempts)
            {
                // Somebody else may have written in between. Every write of this pass has been answered,
                // so a pass under a new lock, from sources read again, puts the copies right.
                _log.LogWarning("Lost the lock on the secret copies of a session; writing them again");
            }
            catch (SessionSecretCopyLockLostException)
            {
                _log.LogWarning("Lost the lock on the secret copies of a session repeatedly");
                return (SecretCopyOutcome.Pending, null);
            }
        }
    }

    private const int MaxLockAttempts = 3;

    private async Task<(SecretCopyOutcome Outcome, WrittenSecretCopies? Copies)> UpdateSecretCopiesOnceAsync(string sessionId,
        bool onlyIfDelivered, CancellationToken ct)
    {
        ISessionSecretCopyLease lease;
        try { lease = await _secretCopyLock.AcquireAsync(sessionId, ct); }
        catch (Exception e) when (IsSecretCopyFailure(e, ct))
        {
            _log.LogWarning("Could not lock the secret copies of a session ({Failure})", FailureKind(e));
            return (SecretCopyOutcome.Pending, null);
        }
        await using (lease)
        {
            // Not cancellable from here on: the API server may still apply a request aborted on this
            // side, and the lock has to cover that.
            try { return await UpdateLockedSecretCopiesAsync(sessionId, onlyIfDelivered, lease); }
            catch (Exception e) when (IsSecretCopyFailure(e, CancellationToken.None))
            {
                // Fails closed (#303): a copy that kept a removed value would hand it to the running
                // pod's files and to every scheduled run. Without copies the session receives nothing
                // until they are written again; its references are optional, so nothing fails to start.
                _log.LogWarning("Could not rewrite the secret copies of a session ({Failure}); withdrawing them", FailureKind(e));
                var withdrawn = await TryDeleteSecretCopiesAsync(sessionId, lease);
                // Without an answer the write may still arrive after the withdrawal.
                return (withdrawn && !MayStillApply(e) ? SecretCopyOutcome.Withdrawn : SecretCopyOutcome.Pending, null);
            }
        }
    }

    private async Task<(SecretCopyOutcome, WrittenSecretCopies?)> UpdateLockedSecretCopiesAsync(string sessionId,
        bool onlyIfDelivered, ISessionSecretCopyLease lease)
    {
        for (var attempt = 1; ; attempt++)
        {
            // The copies before the sources: a writer without the lock that changed them since then
            // makes the conditional write below fail.
            var files = await ReadSecretOrNullAsync(SessionSecretDeliveryFactory.FilesSecretName(sessionId), CancellationToken.None);
            var env = await ReadSecretOrNullAsync(SessionSecretDeliveryFactory.EnvSecretName(sessionId), CancellationToken.None);
            if (await _store.GetByIdAsync(sessionId, CancellationToken.None) is not { } record)
            {
                // The copies outlived the session (a delete that failed half-way).
                if ((files is not null || env is not null) && !await TryDeleteSecretCopiesAsync(sessionId, lease))
                    return (SecretCopyOutcome.Pending, null);
                return (SecretCopyOutcome.Gone, null);
            }
            // The stored owner, not the caller's: a handover may have moved the session, and the labels
            // the caller found the copies by can be older than that.
            var owner = record.Owner;
            if (onlyIfDelivered && files is null && env is null
                && !(await TryReadPodAsync($"session-{sessionId}", CancellationToken.None) is { } pod && IsLive(pod)))
                return (SecretCopyOutcome.NotDelivered, null);

            var store = (await ReadSecretOrNullAsync(UserSecretsName(owner), CancellationToken.None))?.Data;
            var delivery = SessionSecretDeliveryFactory.Build(sessionId, _opts.Namespace,
                new Dictionary<string, string> { [OwnerLabel] = Sanitize(owner), [SessionLabel] = sessionId }, store,
                (await SecretAccessResolverAsync(owner, store, CancellationToken.None)).Effective(record));
            if (delivery.Withheld > 0)
                _log.LogWarning("Withheld {Count} secrets from session {Id}: they would land in the same place", delivery.Withheld, record.Id);
            try
            {
                await lease.EnsureHeldAsync();
                await WriteSecretCopyAsync(delivery.Files, files);
                await lease.EnsureHeldAsync();
                var written = await WriteSecretCopyAsync(delivery.Env, env);
                await lease.EnsureHeldAsync();
                // A handover changes the owner without this lock. One that committed since the read above
                // is followed here; one that commits later finds these copies when it updates them.
                if ((await _store.GetByIdAsync(sessionId, CancellationToken.None))?.Owner == owner)
                    return (SecretCopyOutcome.Written, new(owner, delivery.EnvNames, written.Metadata?.ResourceVersion));
                if (attempt < MaxCopyWriteAttempts) continue;
                return (await TryDeleteSecretCopiesAsync(sessionId, lease) ? SecretCopyOutcome.Withdrawn : SecretCopyOutcome.Pending, null);
            }
            catch (k8s.Autorest.HttpOperationException e) when (attempt < MaxCopyWriteAttempts
                && e.Response.StatusCode is System.Net.HttpStatusCode.Conflict or System.Net.HttpStatusCode.NotFound)
            {
                await Task.Delay(Random.Shared.Next(5, 20 * attempt));
            }
        }
    }

    private async Task<V1Secret> WriteSecretCopyAsync(V1Secret copy, V1Secret? read)
    {
        if (read is null) return await _k8s.CreateSecretAsync(copy, _opts.Namespace);
        copy.Metadata.ResourceVersion = read.Metadata.ResourceVersion;
        return await _k8s.ReplaceSecretAsync(copy, _opts.Namespace);
    }

    private async Task<bool> TryDeleteSecretCopiesAsync(string sessionId, ISessionSecretCopyLease lease)
    {
        try
        {
            // By name, whatever their version: as the holder nothing newer can be there.
            await lease.EnsureHeldAsync();
            await DeleteSecretIfPresentAsync(SessionSecretDeliveryFactory.EnvSecretName(sessionId), CancellationToken.None);
            await DeleteSecretIfPresentAsync(SessionSecretDeliveryFactory.FilesSecretName(sessionId), CancellationToken.None);
            return true;
        }
        catch (Exception e) when (IsSecretCopyFailure(e, CancellationToken.None))
        {
            _log.LogWarning("Could not remove the secret copies of a session ({Failure})", FailureKind(e));
            return false;
        }
    }

    /// <summary>The copies of a session that is about to start or whose schedule is being rebuilt.</summary>
    /// <param name="owner">Whom the caller prepares the start for. Its pod mounts that owner's logins, so
    /// it must not be combined with the copies of an owner the session was handed to meanwhile.</param>
    private async Task<WrittenSecretCopies> WriteSessionSecretsAsync(string owner, string sessionId, CancellationToken ct) =>
        await UpdateSecretCopiesAsync(sessionId, onlyIfDelivered: false, ct) switch
        {
            (SecretCopyOutcome.Written, { } copies) when copies.Owner == owner => copies,
            (SecretCopyOutcome.Written, _) => throw new InvalidOperationException("This session now belongs to another owner."),
            (SecretCopyOutcome.Gone, _) => throw new InvalidOperationException("The session was deleted."),
            _ => throw SecretCopiesNotWritten()
        };

    private static InvalidOperationException SecretCopiesNotWritten() =>
        new("The session's secrets could not be written. Try again.");

    /// <summary>Removes the session's copies and then, unless null, runs <paramref name="then"/>
    /// before anybody else may write them.</summary>
    private async Task RemoveSecretCopiesAsync(string sessionId, Func<Task>? then, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await using var lease = await _secretCopyLock.AcquireAsync(sessionId, ct);
                if (!await TryDeleteSecretCopiesAsync(sessionId, lease)) throw new SessionSecretCopiesPendingException(1);
                if (then is not null) await then();
                await lease.EnsureHeldAsync();
                return;
            }
            catch (SessionSecretCopyLockLostException) when (attempt < MaxLockAttempts)
            {
                _log.LogWarning("Lost the lock on the secret copies of a session; removing them again");
            }
            catch (SessionSecretCopyLockLostException) { throw new SessionSecretCopiesPendingException(1); }
        }
    }

    public Task WaitForSecretCopyWritersAsync(IReadOnlyCollection<string> sessionIds, CancellationToken ct = default) =>
        _secretCopyLock.WaitForHoldersAsync(sessionIds, ct);

    /// <summary>
    /// Brings the copies of every session that has or should have some up to date, for all owners.
    /// Returns how many owners and leftovers could not be finished; nothing is left out over one failure.
    /// </summary>
    public async Task<int> RepairSecretCopiesAsync(CancellationToken ct)
    {
        var labelled = new List<IDictionary<string, string>?>();
        foreach (var component in new[] { SessionSecretDeliveryFactory.FilesComponent, SessionSecretDeliveryFactory.EnvComponent })
            labelled.AddRange((await _k8s.CoreV1.ListNamespacedSecretAsync(_opts.Namespace,
                labelSelector: $"{ComponentLabel}={component}", cancellationToken: ct)).Items.Select(s => s.Metadata.Labels));
        var copies = labelled.Count;
        labelled.AddRange((await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace,
            labelSelector: $"{ComponentLabel}=agent", cancellationToken: ct)).Items.Where(IsLive).Select(p => p.Metadata.Labels));
        labelled.AddRange((await _k8s.BatchV1.ListNamespacedCronJobAsync(_opts.Namespace,
            labelSelector: $"{ComponentLabel}=cronjob", cancellationToken: ct)).Items.Select(c => c.Metadata.Labels));
        static string? SessionOf(IDictionary<string, string>? labels) =>
            labels is not null && labels.TryGetValue(SessionLabel, out var id) ? id : null;
        var withCopies = labelled.Take(copies).Select(SessionOf).OfType<string>().ToHashSet();

        var owners = new Dictionary<string, string>();
        var unfinished = 0;
        foreach (var id in labelled.Select(SessionOf).OfType<string>().Distinct())
        {
            ct.ThrowIfCancellationRequested();
            if (await _store.GetByIdAsync(id, ct) is { } record) { owners[id] = record.Owner; continue; }
            // Copies are only ever written for a stored session, so this one was deleted.
            if (!withCopies.Contains(id)) continue;
            try { await RemoveSecretCopiesAsync(id, then: null, ct); }
            catch (Exception e) when (e is SessionSecretCopiesPendingException || IsSecretCopyFailure(e, ct)) { unfinished++; }
        }
        foreach (var owner in owners.Values.Distinct())
        {
            ct.ThrowIfCancellationRequested();
            try { await SyncSessionSecretsAsync(owner, ct); }
            catch (Exception e) when (e is SessionSecretCopiesPendingException or InvalidOperationException || IsSecretCopyFailure(e, ct))
            {
                _log.LogWarning("Could not bring the secret copies of an owner up to date ({Failure})", FailureKind(e));
                unfinished++;
            }
        }
        // The sync above finds copies by the owner's label; these still have a previous owner's.
        foreach (var id in labelled.Take(copies).Where(l => SessionOf(l) is { } id && owners.TryGetValue(id, out var owner)
                     && (!l!.TryGetValue(OwnerLabel, out var label) || label != Sanitize(owner))).Select(l => SessionOf(l)!).Distinct())
        {
            ct.ThrowIfCancellationRequested();
            if ((await UpdateSecretCopiesAsync(id, onlyIfDelivered: true, ct)).Outcome == SecretCopyOutcome.Pending) unfinished++;
        }
        return unfinished;
    }

    private static bool IsSecretCopyFailure(Exception e, CancellationToken caller) =>
        e is k8s.Autorest.HttpOperationException or HttpRequestException or Npgsql.NpgsqlException or TimeoutException
            or IOException or System.Text.Json.JsonException
        || (e is OperationCanceledException && !caller.IsCancellationRequested);

    /// <summary>No answer, or a gateway's: the API server may still be working on the request.</summary>
    private static bool MayStillApply(Exception e) =>
        e is HttpRequestException or OperationCanceledException or IOException
        || e is k8s.Autorest.HttpOperationException { Response.StatusCode: System.Net.HttpStatusCode.BadGateway
            or System.Net.HttpStatusCode.GatewayTimeout };

    /// <summary>What is logged about a failed call: its kind and status, not the API server's answer.</summary>
    private static string FailureKind(Exception e) => e switch
    {
        k8s.Autorest.HttpOperationException http => $"{nameof(k8s.Autorest.HttpOperationException)} {(int)http.Response.StatusCode}",
        Npgsql.PostgresException postgres => $"{nameof(Npgsql.PostgresException)} {postgres.SqlState}",
        _ => e.GetType().Name
    };

    /// <summary>
    /// The pod annotation holding the resourceVersion of the variable copy the agent container
    /// started with. The API server leaves resourceVersion alone when a replace changes nothing,
    /// so it moves exactly when a variable was added, removed, renamed or given another value —
    /// the changes a running container cannot see (#255).
    /// Rejected: a hash of the variables in the annotation. Anyone who may read pods could test
    /// guesses of a short value against it.
    /// </summary>
    public const string SecretEnvVersionAnnotation = "agenthub.dev/secret-env-version";

    /// <summary>Whether the live pod's variables differ from its variable copy: they reach the agent
    /// at its next start. False without a live pod (the next start reads the copy anyway) and for a
    /// pod started before the annotation existed, whose version is unknown.</summary>
    public static bool SecretsPendingRestart(V1Pod? pod, string? envVersion)
    {
        if (pod?.Metadata?.DeletionTimestamp is not null || pod?.Status?.Phase is not ("Pending" or "Running")) return false;
        // A missing copy while the pod has a recorded start is a withdrawal (#303): the process
        // still holds whatever it started with, possibly a value that was deleted since.
        return pod.Metadata.Annotations?.TryGetValue(SecretEnvVersionAnnotation, out var started) == true
            && (envVersion is null || started != envVersion);
    }

    /// <summary>
    /// The session should have secret copies but has none: a failed rewrite withdrew them (#303).
    /// Its files and later runs receive nothing until a sync writes them again. A live pod that
    /// recorded its start, or a schedule whose template has the variable block, was started with
    /// copies, so "none" cannot be a session that never had any.
    /// </summary>
    public static bool SecretsWithdrawn(V1Pod? livePod, V1PodSpec? scheduledTemplate, bool copyExists)
    {
        if (copyExists) return false;
        var live = livePod?.Metadata?.DeletionTimestamp is null && livePod?.Status?.Phase is "Pending" or "Running"
            && livePod.Metadata?.Annotations?.ContainsKey(SecretEnvVersionAnnotation) == true;
        return live || (scheduledTemplate is not null && ScheduledTemplateSecrets.Names(scheduledTemplate) is not null);
    }

    public async Task<bool> SecretEnvironmentChangedAsync(string sessionId, CancellationToken ct = default)
        => await SecretsPendingRestartAsync(sessionId, await TryReadPodAsync($"session-{sessionId}", ct), ct);

    private async Task<bool> SecretsPendingRestartAsync(string id, V1Pod? pod, CancellationToken ct) =>
        pod is not null && SecretsPendingRestart(pod,
            (await ReadSecretOrNullAsync(SessionSecretDeliveryFactory.EnvSecretName(id), ct))?.Metadata?.ResourceVersion);

    public async Task<IReadOnlyList<string>> SessionSecretIdsAsync(string owner, SessionRecord session,
        CancellationToken ct = default)
    {
        return (await SecretAccessResolverAsync(owner, ct)).Effective(session);
    }

    public async Task EnsureSecretGrantFitsAsync(string owner, string sessionId, string secretId, UpsertSessionSecretRequest? change,
        CancellationToken ct = default) => await CheckSecretGrantAsync(owner, sessionId, secretId, change, ct);

    // Nothing is written here: the grant reads everything again and decides for itself.
    private async Task<(SessionRecord Record, SessionSecretStore.Entry Entry)> CheckSecretGrantAsync(string owner,
        string sessionId, string secretId, UpsertSessionSecretRequest? change, CancellationToken ct)
    {
        var rec = await _store.GetAsync(owner, sessionId, ct) ?? throw new KeyNotFoundException($"Session {sessionId} not found.");
        if (rec.Mode == SessionMode.Scheduled)
            throw new ArgumentException("Recreate a scheduled session to change its secrets.");
        var data = new Dictionary<string, byte[]>((await ReadSecretOrNullAsync(UserSecretsName(owner), ct))?.Data ?? new Dictionary<string, byte[]>());
        if (change is not null) SessionSecretStore.Upsert(data, change, DateTime.UtcNow);
        var stored = SessionSecretStore.Read(data);
        var entry = stored.FirstOrDefault(e => e.Id == secretId)
            ?? throw new ArgumentException($"No stored secret with id '{secretId}'.");
        // Nothing would arrive, and the agent asking for it would be told that it has it.
        if (SessionSecretStore.IsWithheld(entry)) throw new ArgumentException(SessionSecretStore.WithheldNotice);
        if (await AddAnswerAsync(owner, rec, secretId, null, ct) || change is not null)
        {
            var (sessions, projects) = await SecretSelectionsAsync(owner, ct);
            sessions[rec.Id] = rec;
            SessionSecretConflicts.EnsureNone(stored, sessions, projects, onlySessions: [rec.Id], onlyProjects: [], selfSessionId: rec.Id);
        }
        return (rec, entry);
    }

    /// <summary>Changes the record only. Only an answer to the session's own request reaches this; the
    /// ceiling grows by this one secret, see <see cref="SessionSecretGrants.AnswerRequest"/>.</summary>
    private async Task<bool> AddAnswerAsync(string owner, SessionRecord record, string secretId, string? answer, CancellationToken ct)
    {
        // An inherited grant whose source is gone gives nothing and goes with the next sync; left
        // in place it would look as if the session had the secret and swallow the answer.
        var before = record.SecretGrantIdsJson;
        record.SecretGrantIdsJson = SessionSecretGrants.Serialize((await SecretAccessResolverAsync(owner, ct)).ActiveGrants(record));
        if (SessionSecretGrants.AnswerRequest(record, secretId, answer)) return true;
        record.SecretGrantIdsJson = before;
        return false;
    }

    public async Task<SessionSecretGrant> GrantSessionSecretAsync(string owner, string sessionId, string secretId,
        SecretAnswerClaim? answer = null, CancellationToken ct = default)
    {
        var (_, entry) = await CheckSecretGrantAsync(owner, sessionId, secretId, null, ct);
        var rec = await ChangeSecretGrantsAsync(owner, sessionId, async record =>
        {
            if (!await AddAnswerAsync(owner, record, secretId, answer?.Claim, ct)) return false;
            await EnsureNoSecretConflictAsync(owner, record, ct);
            return true;
        }, ct, answer) ?? throw new KeyNotFoundException($"Session {sessionId} not found.");
        var (outcome, _) = await UpdateSecretCopiesAsync(rec.Id, onlyIfDelivered: true, ct);
        if (outcome is SecretCopyOutcome.Gone) throw new KeyNotFoundException($"Session {sessionId} not found.");
        if (outcome is SecretCopyOutcome.Withdrawn or SecretCopyOutcome.Pending) throw SecretCopiesNotWritten();
        // The copies follow the stored owner. After a handover since the grant they are the new owner's and
        // need not hold this secret, so the answer must not count as delivered.
        if (await _store.GetAsync(owner, rec.Id, ct) is null) throw new KeyNotFoundException($"Session {sessionId} not found.");
        // The stored id, not the one from the request body, which a caller could fill with log lines.
        _log.LogInformation("Granted secret {SecretId} to session {Id}", entry.Id, rec.Id);
        // A file arrives in the running pod on its own; a variable only with a container that
        // starts after this. Whether the running one already has it is the copy's version, not
        // whether the container references the name: it may reference it with another value.
        var restart = false;
        if (entry.Delivery == Models.SessionSecretDelivery.Env && await TryReadPodAsync($"session-{rec.Id}", ct) is { } pod)
            restart = pod.Metadata?.Annotations?.ContainsKey(SecretEnvVersionAnnotation) == true
                ? await SecretsPendingRestartAsync(rec.Id, pod, ct)
                : pod.Spec?.Containers?.FirstOrDefault()?.Env?.Any(e => e.Name == entry.Name) != true;
        return new SessionSecretGrant(entry.Id, entry.Name, entry.Delivery, restart);
    }

    public async Task<bool> WithdrawAnsweredSecretAsync(string owner, string sessionId, string secretId, string answer,
        CancellationToken ct = default)
    {
        var withdrew = false;
        var stored = await ChangeSecretGrantsAsync(owner, sessionId,
            record => Task.FromResult(withdrew = SessionSecretGrants.WithdrawAnswer(record, secretId, answer)), ct);
        // Handed to another owner meanwhile, the session still has the grant. The answer stays unfinished,
        // and the sweep takes it back for the owner the request has by then.
        if (stored is null && await _store.GetByIdAsync(sessionId, ct) is not null)
            throw new SessionOwnerChangedException();
        // Also when the record had no grant any more, or is gone: an earlier try can have stopped between
        // the two. Without copies (#303) the session has nothing of the answer either.
        var (outcome, _) = await UpdateSecretCopiesAsync(sessionId, onlyIfDelivered: true, ct);
        if (outcome is SecretCopyOutcome.Pending) throw new SessionSecretCopiesPendingException(1);
        if (withdrew) _log.LogInformation("Withdrew an answered secret from session {Id}", sessionId);
        return withdrew;
    }

    private async Task<IReadOnlyList<StoredSessionSecretGrant>> ValidateSecretGrantsAsync(string owner,
        IReadOnlyList<SessionSecretAccess> requested, IReadOnlyList<string>? ceiling,
        IReadOnlyList<StoredSessionSecretGrant> previous, CancellationToken ct)
    {
        if (requested.Any(g => g is null || string.IsNullOrWhiteSpace(g.SecretId) || g.SecretId != g.SecretId.Trim()))
            throw new ArgumentException("A grant must name a stored secret id without surrounding whitespace.");
        if (ceiling is not null && requested.Any(g => !ceiling.Contains(g.SecretId)))
            throw new CredentialScopeException(CredentialScopeException.SecretNotAllowed);
        var stored = await ListSessionSecretsAsync(owner, ct);
        SessionSecretSelection.NormalizeProject(requested.Select(g => g.SecretId), stored.Select(s => s.Id).ToList());
        // From here on the owner has given it, also if it began as an answer: without the answer's name nothing
        // takes it back when that answer turns out not to stand.
        return requested.DistinctBy(g => g.SecretId).Select(g => previous.FirstOrDefault(p => p.SecretId == g.SecretId) is { Source: "requested" } kept
            ? kept with { InheritToChildren = g.InheritToChildren, Answers = null, WidenedCeiling = false } : new StoredSessionSecretGrant(g.SecretId, g.InheritToChildren, "granted")).ToList();
    }

    private async Task<IReadOnlyList<string>> ProjectSecretIdsAsync(string owner, string? projectId, CancellationToken ct)
        => projectId is null
            ? Array.Empty<string>()
            : (await _projects.GetAsync(owner, projectId, ct))?.SecretIds ?? Array.Empty<string>();

    /// <summary>A requested selection checked against the store and the project; null passes as
    /// "follow the project" without reading anything.</summary>
    private async Task<IReadOnlyList<string>?> ValidateSecretIdsAsync(string owner, string? projectId,
        IReadOnlyList<string>? requested, CancellationToken ct)
    {
        if (requested is null) return null;
        var stored = requested.Count == 0
            ? Array.Empty<SessionSecretStore.Entry>()
            : SessionSecretStore.Read((await ReadSecretOrNullAsync(UserSecretsName(owner), ct))?.Data);
        var selected = SessionSecretSelection.Normalize(requested, stored);
        SessionSecretSelection.EnsureWithinProject(selected, projectId, await ProjectSecretIdsAsync(owner, projectId, ct));
        return selected;
    }

    /// <summary>
    /// Read, change, write with the version that was read, retried on a conflict. The secret
    /// request flow writes here while the owner may be editing the same store in another tab; a
    /// plain replace would let the later of two writes silently drop the other's secret.
    /// </summary>
    /// <summary>Five attempts without a pause were exhausted by eight writers at once against a real
    /// API server. Beyond this the request fails rather than retrying without bound.</summary>
    private const int MaxStoreWriteAttempts = 16;

    private async Task<T> ChangeUserSecretsAsync<T>(string owner, Func<Dictionary<string, byte[]>, T> change, CancellationToken ct)
    {
        var name = UserSecretsName(owner);
        for (var attempt = 1; ; attempt++)
        {
            var existing = await ReadSecretOrNullAsync(name, ct);
            var data = existing?.Data is null ? new Dictionary<string, byte[]>() : new Dictionary<string, byte[]>(existing.Data);
            var result = change(data);
            var secret = new V1Secret
            {
                Metadata = new V1ObjectMeta
                {
                    Name = name, NamespaceProperty = _opts.Namespace,
                    Labels = new Dictionary<string, string> { [OwnerLabel] = Sanitize(owner) },
                    ResourceVersion = existing?.Metadata.ResourceVersion
                },
                Type = "Opaque",
                Data = data
            };
            try
            {
                if (existing is null) await _k8s.CreateSecretAsync(secret, _opts.Namespace, ct);
                else await _k8s.ReplaceSecretAsync(secret, _opts.Namespace, ct);
                return result;
            }
            catch (k8s.Autorest.HttpOperationException e)
                when (e.Response.StatusCode == System.Net.HttpStatusCode.Conflict && attempt < MaxStoreWriteAttempts)
            {
                // Jittered, so writers that collided do not collide again on the next round.
                await Task.Delay(Random.Shared.Next(5, 20 * attempt), ct);
            }
            catch (k8s.Autorest.HttpOperationException e)
            {
                // The kind only, as in the log lines (FailureKind).
                throw new InvalidOperationException($"The secret store could not be written ({FailureKind(e)}). Try again.");
            }
            finally { _ownerMasks.Forget(owner); }
        }
    }

    /// <summary>Which credential fields have a stored value. Values are never returned.</summary>
    public async Task<CredentialStatus> GetCredentialStatusAsync(string owner, CancellationToken ct = default)
    {
        var data = (await ReadSecretOrNullAsync(CredsSecretName(owner), ct))?.Data ?? new Dictionary<string, byte[]>();
        var claude = (await ReadSecretOrNullAsync(ProviderSecretName(owner, AgentKind.Claude), ct))?.Data;
        var codex = (await ReadSecretOrNullAsync(ProviderSecretName(owner, AgentKind.Codex), ct))?.Data;
        var cursor = (await ReadSecretOrNullAsync(ProviderSecretName(owner, AgentKind.Cursor), ct))?.Data;
        var openclaw = (await ReadSecretOrNullAsync(ProviderSecretName(owner, AgentKind.OpenClaw), ct))?.Data;
        var opencode = (await ReadSecretOrNullAsync(ProviderSecretName(owner, AgentKind.OpenCode), ct))?.Data;
        return CredentialSecretFactory.CredentialStatus(data, claude, codex, cursor, openclaw, opencode);
    }

    /// <summary>
    /// Stores provider CLI subscription credentials in a dedicated secret.
    /// Separate secret so StoreCredentialsAsync (which fully replaces its secret) does not overwrite it.
    /// </summary>
    public Task StoreProviderCredentialsAsync(string owner, AgentKind agent, string json, CancellationToken ct = default)
        => StoreProviderLoginAsync(owner, agent, json, identity: null, mountedCredentialId: null, ct);

    public async Task<string?> StoreProviderLoginAsync(string owner, AgentKind agent, string json,
        ProviderAccountIdentity? identity, string? mountedCredentialId, CancellationToken ct = default)
    {
        if (!ProviderCredentialValidator.Validate(agent, json))
            throw new ArgumentException("Invalid provider credential document.", nameof(json));
        var attached = await MutateProviderAccountsAsync(owner, agent,
            set => ProviderAccountSecret.Attach(set, Encoding.UTF8.GetBytes(json), identity, mountedCredentialId, agent: agent), ct);
        _log.LogInformation("Saved {Agent} login for {Owner} into account {Account} ({Outcome})",
            agent, owner, attached.AccountId,
            attached.Created ? "new" : attached.Stale ? "older than the stored one, kept the stored one" : "updated");
        return attached.AccountId;
    }

    public async Task<IReadOnlyDictionary<string, IReadOnlyList<ProviderAccountInfo>>> ListProviderAccountsAsync(
        string owner, CancellationToken ct = default)
    {
        var result = new Dictionary<string, IReadOnlyList<ProviderAccountInfo>>();
        var now = DateTime.UtcNow;
        foreach (var agent in new[] { AgentKind.Claude, AgentKind.Codex, AgentKind.Cursor, AgentKind.OpenClaw, AgentKind.OpenCode })
        {
            var set = await ReadProviderAccountsAsync(owner, agent, ct);
            result[agent.ToString()] = set.Accounts.Select(a => ProviderAccountInfo.From(a, now, set.Files.GetValueOrDefault(a.Id))).ToList();
        }
        return result;
    }

    public async Task<ProviderAccountInfo?> UpdateProviderAccountAsync(string owner, AgentKind agent, string id,
        UpdateProviderAccountRequest req, CancellationToken ct = default)
    {
        var label = req.Label is null ? null : ProviderAccountSecret.NormalizeLabel(req.Label);
        byte[]? file = null;
        var account = await MutateProviderAccountsAsync(owner, agent, set =>
        {
            var found = set.Find(id);
            if (found is null) return null;
            file = set.Files.GetValueOrDefault(id);
            if (label is not null) { found.Label = label; set.Dirty = true; }
            if (req.IsDefault == true) ProviderAccountSecret.MakeDefault(set, id);
            if (req.ClearExhausted == true) ProviderAccountSecret.ClearExhausted(set, id);
            return found;
        }, ct);
        return account is null ? null : ProviderAccountInfo.From(account, file: file);
    }

    public async Task<ProviderAccountInfo?> MarkProviderAccountExhaustedAsync(string owner, AgentKind agent, string id,
        DateTime until, string? reason, CancellationToken ct = default)
    {
        var account = await MutateProviderAccountsAsync(owner, agent,
            set => ProviderAccountSecret.MarkExhausted(set, id, until, reason) ? set.Find(id) : null, ct);
        if (account is null) return null;
        _log.LogInformation("Marked {Agent} account {Account} of {Owner} as at its usage limit until {Until}",
            agent, id, owner, until);
        return ProviderAccountInfo.From(account);
    }

    public async Task<StoredSetupToken> StoreSetupTokenAsync(string owner, string? id, StoreSetupTokenRequest req, CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var file = ClaudeSetupToken.Create(req.Token, req.ExpiresAt, DateOnly.FromDateTime(now));
        var label = id is null || req.Label is not null ? ProviderAccountSecret.NormalizeLabel(req.Label) : null;
        var account = await MutateProviderAccountsAsync(owner, AgentKind.Claude, set => ProviderAccountSecret.StoreToken(set, id, label, file, now), ct);
        _ownerMasks.Forget(owner);
        _log.LogInformation("Stored a Claude setup token for {Owner} in account {Account} ({Outcome})", owner, account.Id, id is null ? "new" : "replaced");
        int restarted = 0, failed = 0;
        if (id is not null && _credentialPusher is not null)
            foreach (var session in await ListRunningSessionsAsync(ProviderSecretName(owner, AgentKind.Claude), AgentKind.Claude, account.Id, ct))
                try
                {
                    await _credentialPusher.PushAsync(session.SessionId, session.PodIp, session.CallbackToken, AgentKind.Claude, file, "The setup token was replaced", ct);
                    restarted++;
                }
                catch (Exception e) when (e is HttpRequestException or TaskCanceledException && !ct.IsCancellationRequested)
                {
                    // The token is stored, so the session gets it at its next start.
                    _log.LogWarning("Session {Id} did not take the replaced setup token ({Error})", session.SessionId, e.GetType().Name);
                    failed++;
                }
        return new StoredSetupToken(ProviderAccountInfo.From(account, now, file), restarted, failed);
    }

    public async Task<string?> MarkSetupTokenRefusedAsync(SessionRecord session, string fingerprint, CancellationToken ct = default)
    {
        if (session.Agent != AgentKind.Claude || (session.CredentialId ?? session.ResolvedCredentialId) is not { } id) return null;
        var label = await MutateProviderAccountsAsync(session.Owner, AgentKind.Claude,
            set => ProviderAccountSecret.MarkTokenRefused(set, id, fingerprint, DateTime.UtcNow) ? set.Find(id)!.Label : null, ct);
        if (label is not null) _log.LogInformation("Session {Id}: Claude no longer accepts the setup token of account {Account}", session.Id, id);
        return label;
    }

    public async Task DeleteProviderAccountAsync(string owner, AgentKind agent, string id, CancellationToken ct = default)
    {
        if (!await MutateProviderAccountsAsync(owner, agent, set => ProviderAccountSecret.Remove(set, id), ct)) return;
        _log.LogInformation("Deleted {Agent} account for {Owner}", agent, owner);
    }

    /// <summary>
    /// Reads the provider secret as accounts. Any read that had to normalise the layout — the
    /// lazy migration of a single-file secret, a reconciled index — is written back straight
    /// away, so a pod spec built a moment later projects a key that exists.
    /// </summary>
    private async Task<ProviderAccountSet> ReadProviderAccountsAsync(string owner, AgentKind agent, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            var secret = await ReadSecretOrNullAsync(ProviderSecretName(owner, agent), ct);
            var set = ProviderAccountSecret.Read(secret?.Data, agent);
            set.ResourceVersion = secret?.Metadata?.ResourceVersion;
            if (!set.Dirty || secret?.Data is null) return set;
            try
            {
                await WriteProviderAccountsAsync(owner, agent, set, ct);
                _log.LogInformation("Normalised the {Agent} login secret of {Owner} to the account layout", agent, owner);
                return set;
            }
            catch (ProviderSecretConflictException) when (attempt < MaxSecretWriteAttempts)
            {
                // Most likely the same normalisation from another request; the next read sees it.
                _log.LogDebug("The {Agent} login secret of {Owner} changed while it was normalised; reading again", agent, owner);
            }
        }
    }

    /// <summary>
    /// Read, change, write — again from the read if the secret changed in between. Several
    /// writers share one secret: every pod of the owner uploading its login, the background
    /// refresher, the user editing a label, a usage-limit mark. A plain replace lets the last of
    /// two concurrent writers drop the other's change without a trace, and when the dropped change
    /// is a rotated token, the account is left holding a refresh token that was already spent.
    /// </summary>
    private async Task<T> MutateProviderAccountsAsync<T>(string owner, AgentKind agent,
        Func<ProviderAccountSet, T> change, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            var set = await ReadProviderAccountsAsync(owner, agent, ct);
            var result = change(set);
            if (!set.Dirty) return result;
            try
            {
                await WriteProviderAccountsAsync(owner, agent, set, ct);
                return result;
            }
            catch (ProviderSecretConflictException) when (attempt < MaxSecretWriteAttempts)
            {
                _log.LogDebug("The {Agent} login secret of {Owner} changed concurrently; applying the change again", agent, owner);
            }
        }
    }

    private const int MaxSecretWriteAttempts = 5;

    private async Task WriteProviderAccountsAsync(string owner, AgentKind agent, ProviderAccountSet set, CancellationToken ct)
    {
        if (set.Accounts.Count == 0)
        {
            await DeleteProviderCredentialsAsync(owner, agent, ct);
            return;
        }
        await WriteProviderSecretAsync(ProviderSecretName(owner, agent), Sanitize(owner), agent, set, ct);
    }

    /// <summary>
    /// Writes the set only if the secret is still the version it was read at: a create when it was
    /// read as absent, a replace carrying the read's resourceVersion otherwise. The apiserver
    /// answers a mismatch with 409, surfaced as <see cref="ProviderSecretConflictException"/>.
    /// </summary>
    private async Task WriteProviderSecretAsync(string name, string ownerLabel, AgentKind agent, ProviderAccountSet set,
        CancellationToken ct)
    {
        var secret = CredentialSecretFactory.ProviderSecret(name, _opts.Namespace, ownerLabel, ProviderAccountSecret.Write(set, agent));
        V1Secret written;
        try
        {
            if (set.ResourceVersion is null)
            {
                written = await _k8s.CreateSecretAsync(secret, _opts.Namespace, ct);
            }
            else
            {
                secret.Metadata.ResourceVersion = set.ResourceVersion;
                written = await _k8s.ReplaceSecretAsync(secret, _opts.Namespace, ct);
            }
        }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.Conflict)
        {
            throw new ProviderSecretConflictException();
        }
        set.ResourceVersion = written.Metadata?.ResourceVersion;
        set.Dirty = false;
    }

    // ---------------------------------------------------------------- IProviderLoginRepository

    private static string ProviderSecretPrefix(AgentKind agent) => $"{agent.ToString().ToLowerInvariant()}-";

    public async Task<IReadOnlyList<string>> ListSecretNamesAsync(AgentKind agent, CancellationToken ct)
    {
        var prefix = ProviderSecretPrefix(agent);
        var secrets = await _k8s.CoreV1.ListNamespacedSecretAsync(_opts.Namespace, labelSelector: OwnerLabel,
            resourceVersion: "0", cancellationToken: ct);
        return secrets.Items
            .Select(s => s.Metadata?.Name)
            .Where(n => n is not null && n.StartsWith(prefix + "u-", StringComparison.Ordinal))
            .Select(n => n!)
            .ToList();
    }

    public async Task<ProviderLoginSnapshot?> ReadAsync(string secretName, AgentKind agent, CancellationToken ct)
    {
        if (!secretName.StartsWith(ProviderSecretPrefix(agent), StringComparison.Ordinal)) return null;
        var secret = await ReadSecretOrNullAsync(secretName, ct);
        if (secret?.Data is null) return null;
        var set = ProviderAccountSecret.Read(secret.Data, agent);
        set.ResourceVersion = secret.Metadata?.ResourceVersion;
        return new ProviderLoginSnapshot(secretName, set);
    }

    public async Task<bool> TryWriteAsync(ProviderLoginSnapshot snapshot, AgentKind agent, CancellationToken ct)
    {
        var prefix = ProviderSecretPrefix(agent);
        if (!snapshot.SecretName.StartsWith(prefix, StringComparison.Ordinal) || snapshot.Accounts.Accounts.Count == 0
            || snapshot.Accounts.ResourceVersion is null)
            return false;
        try
        {
            await WriteProviderSecretAsync(snapshot.SecretName, snapshot.SecretName[prefix.Length..], agent, snapshot.Accounts, ct);
            return true;
        }
        catch (ProviderSecretConflictException)
        {
            return false;
        }
    }

    public async Task<IReadOnlyList<ProviderLoginSession>> ListRunningSessionsAsync(string secretName, AgentKind agent,
        string accountId, CancellationToken ct)
    {
        var prefix = ProviderSecretPrefix(agent);
        if (!secretName.StartsWith(prefix, StringComparison.Ordinal)) return Array.Empty<ProviderLoginSession>();
        // The secret is named after the owner label, which is all that is needed to find the
        // owner's pods; the owner's name itself is not recoverable from it and not needed.
        var pods = await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace,
            labelSelector: $"{OwnerLabel}={secretName[prefix.Length..]},{ComponentLabel}=agent",
            resourceVersion: "0", cancellationToken: ct);
        var running = pods.Items
            .Where(pod => pod.Status?.Phase == "Running" && !string.IsNullOrEmpty(pod.Status.PodIP)
                && pod.Metadata?.Labels?.ContainsKey(SessionLabel) == true)
            .Select(pod => (Ip: pod.Status.PodIP, SessionId: pod.Metadata.Labels[SessionLabel]));
        var sessions = new List<ProviderLoginSession>();
        foreach (var (ip, sessionId) in running)
        {
            var record = await _store.GetByIdAsync(sessionId, ct);
            // The account a session is on: the one it is pinned to, else the one resolved at start.
            var onAccount = record is not null && record.Agent == agent && AgentConfiguration.UsesProviderAccount(record.AuthMode)
                && (record.CredentialId ?? record.ResolvedCredentialId) == accountId;
            if (onAccount) sessions.Add(new ProviderLoginSession(record!.Id, ip, record.CallbackToken));
        }
        return sessions;
    }

    /// <summary>Checks that a requested account exists for the agent; null passes through as "default".</summary>
    private async Task<string?> ValidateCredentialIdAsync(string owner, AgentKind agent, AgentAuthMode authMode,
        string? credentialId, CancellationToken ct, bool unchanged = false)
    {
        if (string.IsNullOrWhiteSpace(credentialId)) return null;
        if (!AgentConfiguration.UsesProviderAccount(authMode))
            throw new ArgumentException("A provider account only applies to Subscription sessions.");
        if (!ProviderAccountSecret.IsValidId(credentialId))
            throw new ArgumentException("Invalid provider account id.");
        var set = await ReadProviderAccountsAsync(owner, agent, ct);
        if (set.Find(credentialId) is not { } account)
            throw new ArgumentException($"No stored {agent} login with id '{credentialId}'.");
        // What already runs on it keeps its choice; nothing new is started on a token that cannot answer.
        if (!unchanged && set.IsRefusedToken(account)) throw new ArgumentException(RefusedToken(account));
        return credentialId;
    }

    private static string RefusedToken(ProviderAccount account) =>
        $"Claude no longer accepts the setup token “{account.Label}”. Replace it under Settings → Credentials, or choose another account.";

    /// <summary>
    /// Checks a requested PAT selection against what is stored; null and the wildcard pass
    /// through as "all". The secret is read only when there is something to check, so a request
    /// that says nothing about PATs costs no extra round trip.
    /// </summary>
    private async Task<IReadOnlyList<string>?> ValidateGitPatIdsAsync(string owner, IReadOnlyList<string>? requested,
        CancellationToken ct)
    {
        if (requested is null) return null;
        if (requested.Count == 0) return Array.Empty<string>();
        var stored = GitPatStore.Read((await ReadSecretOrNullAsync(CredsSecretName(owner), ct))?.Data);
        return GitPatSelection.Normalize(requested, stored);
    }

    public Task<SessionInfo> SwitchSessionCredentialAsync(string owner, string id, string credentialId,
        CancellationToken ct = default)
        => SwitchSessionCredentialAsync(owner, id, credentialId, reason: null, ct);

    /// <summary>
    /// Stores a new git token selection and, for a running pod, installs it there at once
    /// (docs/git-credentials.md, "Switching the token of a running session"). Unlike a provider
    /// account this needs no restart — git reads its store on every command — so the only reason to
    /// fall back to "next start" is a pod that cannot take it: not running, or an image from before
    /// the route. The selection is saved first either way, so the next start uses it regardless.
    /// </summary>
    public async Task<GitPatSwitchResult> SwitchSessionGitPatsAsync(string owner, string id,
        IReadOnlyList<string>? gitPatIds, CancellationToken ct = default)
    {
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null) throw new InvalidOperationException("Session maintenance is already in progress.");
        var rec = await _store.GetAsync(owner, id, ct)
            ?? throw new KeyNotFoundException($"Session {id} not found.");
        RefusePendingReplacement(rec);
        rec.GitPatIdsJson = GitPatSelection.Serialize(await ValidateGitPatIdsAsync(owner, gitPatIds, ct));
        await StoreChangeAsync(rec, ct, nameof(SessionRecord.GitPatIdsJson));

        var pod = await TryReadPodAsync($"session-{id}", ct);
        var appliedNow = false;
        try
        {
            appliedNow = await InstallGitCredentialsAsync(rec, pod, ct);
        }
        catch (Exception error) when (error is HttpRequestException or TaskCanceledException)
        {
            // The selection is stored and the next start uses it; failing the request would
            // tell the owner nothing changed when it did.
            _log.LogWarning(error, "Session {Id} did not take the new git credentials", rec.Id);
        }
        // A count rather than the ids: they arrive in the request body, and the record holds them anyway.
        _log.LogInformation("Session {Id} git tokens set ({Count}; applied now: {Now})",
            rec.Id, GitPatSelection.Parse(rec.GitPatIdsJson)?.Count.ToString() ?? "defaults", appliedNow);
        var info = await ToInfoAsync(rec, EffectivePhase(rec, pod), pod?.Status?.PodIP,
            await _browsers.GetSummaryAsync(id, ct), ct);
        return new GitPatSwitchResult(info, appliedNow);
    }

    /// <summary>
    /// Rebuilds the store of a running session from what is stored now and hands it to the pod.
    /// False when the pod is not running or predates the route; throws when it cannot be reached.
    /// </summary>
    private async Task<bool> InstallGitCredentialsAsync(SessionRecord rec, V1Pod? pod, CancellationToken ct)
    {
        if (pod?.Status?.Phase != "Running" || pod.Status.PodIP is not { Length: > 0 } podIp || _credentialPusher is null)
            return false;
        // The record's owner, never a caller's: the store is built from that owner's grants and
        // PATs, and a session must not get anyone else's.
        var git = await BuildGitCredentialsAsync(rec.Owner, rec, ParseRepos(rec), ct)
            ?? new SessionGitCredentials("", Array.Empty<GitAuthor>());
        // The mounted copy follows too: a container restart in the same pod copies the store
        // from the secret again and must not bring the previous token back.
        await UpsertSecretAsync(GitCredentialsSecret(rec.Owner, rec.Id, git), ct);
        return await _credentialPusher.PushGitCredentialsAsync(rec.Id, podIp, rec.CallbackToken, git.PodPayload(), ct);
    }

    public async Task<IReadOnlyList<GitSessionTarget>> ListTargetsAsync(string? owner, CancellationToken ct)
    {
        var selector = owner is null
            ? $"{ComponentLabel}=agent"
            : $"{OwnerLabel}={Sanitize(owner)},{ComponentLabel}=agent";
        var pods = await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace, labelSelector: selector,
            resourceVersion: "0", cancellationToken: ct);
        var targets = new List<GitSessionTarget>();
        var running = pods.Items
            .Where(pod => pod.Status?.Phase == "Running" && !string.IsNullOrEmpty(pod.Status.PodIP)
                && pod.Metadata?.Labels?.ContainsKey(SessionLabel) == true)
            .Select(pod => pod.Metadata.Labels[SessionLabel]);
        var schedules = await _k8s.BatchV1.ListNamespacedCronJobAsync(_opts.Namespace,
            labelSelector: owner is null ? $"{ComponentLabel}=cronjob" : $"{OwnerLabel}={Sanitize(owner)},{ComponentLabel}=cronjob",
            resourceVersion: "0", cancellationToken: ct);
        var scheduled = schedules.Items.Where(c => c.Metadata.Labels?.ContainsKey(SessionLabel) == true)
            .Select(c => c.Metadata.Labels[SessionLabel]);
        // A running Job and its CronJob share one store and must receive one update.
        foreach (var sessionId in running.Union(scheduled))
        {
            var record = await _store.GetByIdAsync(sessionId, ct);
            if (record is null || (owner is not null && record.Owner != owner)) continue;
            var providers = ParseRepos(record)
                .Select(r => r.ProviderId?.Trim())
                .OfType<string>()
                .Where(p => p.Length > 0 && _gitAuth.IsConfigured(p))
                .Distinct()
                .ToList();
            if (providers.Count > 0) targets.Add(new GitSessionTarget(record.Id, record.Owner, providers, record.Mode == SessionMode.Scheduled));
        }
        return targets;
    }

    public async Task<bool> ReinstallAsync(string sessionId, CancellationToken ct, bool repairOnly = false)
    {
        var rec = await _store.GetByIdAsync(sessionId, ct);
        if (rec is null) return false;
        if (rec.Mode != SessionMode.Scheduled)
            return await InstallGitCredentialsAsync(rec, await TryReadPodAsync($"session-{sessionId}", ct), ct);

        // Read before rebuilding so a concurrent rotation cannot be overwritten by an older
        // snapshot. Never recreate a secret while the schedule is being deleted.
        var existing = await ReadSecretOrNullAsync($"gitcreds-{sessionId}", ct);
        if (existing is null) return false;
        var git = await BuildGitCredentialsAsync(rec.Owner, rec, ParseRepos(rec), ct)
            ?? new SessionGitCredentials("", Array.Empty<GitAuthor>());
        var desired = GitCredentialsSecret(rec.Owner, sessionId, git);
        if (desired.Data.Any(pair => !existing.Data.TryGetValue(pair.Key, out var value) || !value.SequenceEqual(pair.Value)))
        {
            desired.Metadata.ResourceVersion = existing.Metadata.ResourceVersion;
            await _k8s.ReplaceSecretAsync(desired, _opts.Namespace, ct);
        }
        else if (repairOnly) return true;

        // Job pods have generated names. Their entrypoint already copied the mounted file,
        // so an active run needs the same live update as an interactive session.
        var pods = await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace,
            labelSelector: $"{SessionLabel}={sessionId},{ComponentLabel}=agent,{OwnerLabel}={Sanitize(rec.Owner)}",
            fieldSelector: "status.phase=Running", cancellationToken: ct);
        foreach (var pod in pods.Items)
        {
            if (pod.Status.PodIP is not { Length: > 0 } ip || _credentialPusher is null) return false;
            if (!await _credentialPusher.PushGitCredentialsAsync(sessionId, ip, rec.CallbackToken, git.PodPayload(), ct))
                return false;
        }
        return true;
    }

    public async Task<SessionInfo> SwitchSessionCredentialAsync(string owner, string id, string credentialId,
        string? reason, CancellationToken ct = default)
    {
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null) throw new InvalidOperationException("Session maintenance is already in progress.");
        var rec = await _store.GetAsync(owner, id, ct)
            ?? throw new KeyNotFoundException($"Session {id} not found.");
        RefusePendingReplacement(rec);
        var pod = await TryReadPodAsync($"session-{id}", ct);
        SessionCredentialSwitch.Validate(rec, pod?.Status?.Phase ?? rec.Status, pod?.Status?.PodIP, credentialId);
        if (_credentialPusher is null)
            throw new InvalidOperationException("Switching accounts on a running session is not available on this instance.");

        var set = await ReadProviderAccountsAsync(owner, rec.Agent, ct);
        var account = set.Find(credentialId)
            ?? throw new ArgumentException($"No stored {rec.Agent} login with id '{credentialId}'.");
        if (set.IsRefusedToken(account)) throw new ArgumentException(RefusedToken(account));
        var file = set.Files[account.Id];

        // Recorded before the push: the pod's watcher uploads the file it was just given as soon
        // as it changes again, and that upload has to land on the new account, not the old one.
        // The resolved id follows for the same reason the spawn writes it: a later limit report
        // from this pod must name the account that is now mounted.
        await _store.SetCredentialIdAsync(rec.Id, account.Id, ct);
        await _store.SetResolvedCredentialIdAsync(rec.Id, account.Id, ct);
        rec.CredentialId = account.Id;
        rec.ResolvedCredentialId = account.Id;
        try { await _credentialPusher.PushAsync(rec.Id, pod!.Status.PodIP, rec.CallbackToken, rec.Agent, file, reason, ct); }
        catch (HttpRequestException e) when (e.StatusCode == System.Net.HttpStatusCode.BadRequest && ClaudeSetupToken.Is(file))
        {
            throw new InvalidOperationException("This session runs an older agent image that does not know setup tokens. It uses this account after its next start.");
        }

        await MutateProviderAccountsAsync(owner, rec.Agent, latest =>
        {
            if (latest.Find(account.Id) is not { } current) return false;
            current.LastUsedAt = DateTime.UtcNow;
            latest.Dirty = true;
            return true;
        }, ct);
        _log.LogInformation("Switched session {Id} to {Agent} account {Account}", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id), rec.Agent, account.Id);
        return await ToInfoAsync(rec, pod.Status.Phase, pod.Status.PodIP, await _browsers.GetSummaryAsync(id, ct), ct);
    }

    public async Task DeleteProviderCredentialsAsync(string owner, AgentKind agent, CancellationToken ct = default)
    {
        try
        {
            await _k8s.CoreV1.DeleteNamespacedSecretAsync(
                ProviderSecretName(owner, agent), _opts.Namespace, cancellationToken: ct);
            _log.LogInformation("Deleted {Agent} login for {Owner}", agent, owner);
        }
        catch (k8s.Autorest.HttpOperationException error)
            when (error.Response.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            // Already gone. Swallowed rather than surfaced so the endpoint stays idempotent and
            // a caller cannot probe which logins exist by watching the status code.
            _log.LogDebug("No {Agent} login stored for {Owner}", agent, owner);
        }
    }

    // ---------------------------------------------------------------- Create / Resume

    public Task<SessionInfo> CreateSessionAsync(string owner, CreateSessionRequest req, CancellationToken ct = default)
        => CreateSessionCoreAsync(owner, req, allowMigratedClaudeAuto: false, ct);

    public async Task<SessionInfo> CreateSessionOnceAsync(string owner, CreateSessionRequest req, Guid key, CancellationToken ct = default)
    {
        var creation = SessionCreation.For(key, req);
        return (await AsTheKeySaysAsync(async () =>
        {
            if (await CreatedAsync(owner, creation, req, true, ct) is { } before) return before;
            try { return await CreateSessionCoreAsync(owner, req, allowMigratedClaudeAuto: false, ct, creation); }
            // The same request on another connection was faster. It may also have used up the limit this one ran into.
            catch (Exception e) when (e is SessionCreationTakenException or SessionLimitExceededException)
            {
                if (await CreatedAsync(owner, creation, req, true, ct) is { } meanwhile) return meanwhile;
                throw;
            }
        }))!;
    }

    /// <summary>Whoever finds the key changed under it begins again with reading it. Each time somebody else has got
    /// further, so a few turns are enough; after that the sender asks again.</summary>
    private static async Task<SessionInfo?> AsTheKeySaysAsync(Func<Task<SessionInfo?>> attempt)
    {
        for (var turn = 0; turn < 5; turn++)
        {
            try { return await attempt(); }
            catch (SessionCreationMovedException)
            {
                // Nothing to undo: the next turn reads the key again and answers with what it says.
            }
        }
        throw Unsettled();
    }

    public async Task<SessionInfo?> FindCreatedAsync(string owner, Guid key, CancellationToken ct = default) =>
        await CreatedAsync(owner, new SessionCreation(key, ""), null, false, ct);

    public async Task<SessionInfo?> CompleteCreatedAsync(string owner, Guid key, CancellationToken ct = default) =>
        await AsTheKeySaysAsync(() => CreatedAsync(owner, new SessionCreation(key, ""), null, true, ct));

    /// <param name="req">The repeated request; null when the sender has only its key.</param>
    /// <param name="complete">Whether a routine without a schedule is given one.</param>
    private async Task<SessionInfo?> CreatedAsync(string owner, SessionCreation creation, CreateSessionRequest? req, bool complete, CancellationToken ct)
    {
        if (await _store.FindCreationAsync(owner, creation.Key, ct) is not { } stored) return null;
        if (stored.State == StoredCreation.Withdrawn)
        {
            if (!complete) throw Unsettled();
            await FinishWithdrawalAsync(owner, stored.SessionId, creation.Key, ct);
            return null;
        }
        if (creation.Content.Length > 0 && stored.Content != creation.Content)
            throw new SessionCreationRefusedException(409, "creation_changed", "This request was already used for another task. Start the changed task as a new one.");
        // Deleted, or handed over to somebody else.
        var session = await GetSessionAsync(owner, stored.SessionId, ct)
            ?? throw new SessionCreationRefusedException(410, "creation_deleted", "This session was created and has been deleted since.");
        // Failed: its creation was answered with that, or it is being deleted.
        if (stored.State == StoredCreation.Confirmed || session.Mode != SessionMode.Scheduled || session.Phase == SessionStatus.Failed) return session;
        // Asking only reads. Even a schedule that is there is first confirmed by a request that may write.
        if (!complete) throw Unsettled();
        await EnsureScheduledAsync(owner, stored.SessionId, creation.Key, req, ct);
        return await GetSessionAsync(owner, stored.SessionId, ct) ?? throw Unsettled();
    }

    private const string UnconfirmedSchedule = "The cluster did not confirm the schedule of this routine, so it may not run. If this does not go away, delete the routine and create it again.";

    /// <summary>503: the sender keeps its key and asks or repeats, which goes on with the same session.</summary>
    private static SessionCreationRefusedException Unsettled(Exception? error = null) =>
        new(503, "creation_unsettled", error switch
        {
            null => "The cluster did not confirm the start yet.",
            // Written for the person, like the answers of a first start.
            ArgumentException or InvalidOperationException or AgentNotAllowedException => "The routine has no schedule yet: " + error.Message,
            _ when ClusterFailed(error) => "The cluster did not confirm the start yet: " + ClusterReason(error),
            _ => "The cluster did not confirm the start yet."
        });

    private async Task<bool> HasScheduleAsync(string id, CancellationToken ct)
    {
        try { return await _k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{id}", _opts.Namespace, cancellationToken: ct) is not null; }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return false; }
    }

    /// <summary>
    /// For a routine whose start was never confirmed. Without its CronJob it never runs, and unlike a session without
    /// a pod it cannot be resumed. So a creation that ended between the two can be finished for the same session: the
    /// CronJob's name comes from the session, and the cluster keeps one of that name even when the first request is
    /// carried out late. Nothing is ever taken back here: a schedule that is missing may have existed meanwhile.
    /// </summary>
    private async Task EnsureScheduledAsync(string owner, string id, Guid key, CreateSessionRequest? req, CancellationToken ct)
    {
        var waited = System.Diagnostics.Stopwatch.StartNew();
        while (true)
        {
            if (await _store.GetAsync(owner, id, ct) is not { } rec) throw new SessionCreationMovedException();
            if (rec.Status != "Scheduled") return;
            if (await HasScheduleAsync(id, ct)) { await ConfirmAsync(owner, key, rec); return; }
            // Held: the first request is still at work.
            await using (var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct))
                if (_runtimeUpdateLock is null || held is not null)
                {
                    // It may have finished, or given up, before the lock was free.
                    if (await _store.GetAsync(owner, id, ct) is not { } current || await _store.FindCreationAsync(owner, key, ct) is not { } creation
                        || creation.SessionId != id || creation.State == StoredCreation.Withdrawn) throw new SessionCreationMovedException();
                    if (creation.State == StoredCreation.Confirmed || current.Status != "Scheduled") return;
                    if (!await HasScheduleAsync(id, ct)) await ScheduleAgainAsync(owner, current, req, ct);
                    await ConfirmAsync(owner, key, current);
                    return;
                }
            // A sender without its request asks again by itself.
            if (req is null || waited.Elapsed > SettleLimit) throw Unsettled();
            await Task.Delay(250, ct);
        }
    }

    /// <summary>Before anybody is told that the start worked: from then on a repetition changes nothing.</summary>
    private async Task ConfirmAsync(string owner, Guid key, SessionRecord rec)
    {
        if (!await _store.ConfirmCreationAsync(owner, key, rec.Id, UnconfirmedSchedule, CancellationToken.None)) throw new SessionCreationMovedException();
        if (rec.FailureReason == UnconfirmedSchedule) rec.FailureReason = null;
    }

    /// <summary>An earlier attempt to take the session back broke off. Afterwards the same request is a new start.</summary>
    private async Task FinishWithdrawalAsync(string owner, string id, Guid key, CancellationToken ct)
    {
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null) throw Unsettled();
        // Somebody else may have finished it before the lock was free, and the key may belong to a new session.
        if (await _store.FindCreationAsync(owner, key, ct) is not { State: StoredCreation.Withdrawn } now || now.SessionId != id) throw new SessionCreationMovedException();
        if (!await TakeBackAsync(owner, id, key)) throw Unsettled();
    }

    private async Task<bool> TakeBackAsync(string owner, string id, Guid key)
    {
        using var limit = new CancellationTokenSource(SettleLimit);
        // What counts is the row: a step after it can fail as well.
        try { if (await _store.GetAsync(owner, id, limit.Token) is not null) await DeleteSessionCoreAsync(owner, id, limit.Token); }
        catch (Exception e) { _log.LogWarning("The session {Id} could not be taken back ({Failure})", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id), FailureKind(e)); }
        if (await _store.GetByIdAsync(id, CancellationToken.None) is not null) return false;
        if (!await _store.ForgetCreationAsync(owner, key, id, CancellationToken.None)) throw new SessionCreationMovedException();
        return true;
    }

    private async Task ScheduleAgainAsync(string owner, SessionRecord rec, CreateSessionRequest? req, CancellationToken ct)
    {
        var stored = _startMarker is not null && (await _startMarker.RoutinesAsync([rec.Id], ct)).GetValueOrDefault(rec.Id)?.SourcesPending == false;
        // Only the repeated request still has the API sources it brought.
        if (req is null && !stored) throw Unsettled();
        using var unattended = new CancellationTokenSource(UnattendedStart);
        await using var stopping = _lifetime?.ApplicationStopping.Register(() => unattended.CancelAfter(StoppingStart)) ?? default;
        try
        {
            // It is the same request, so what is complete stays as it is: writing it again could end halfway.
            if (req is not null && !stored)
            {
                await _store.NoteSourcesPendingAsync(rec.Id, true, unattended.Token);
                await ReplaceEphemeralSourcesAsync(owner, rec.Id, PrepareEphemeralSources(req.EphemeralApiSources), unattended.Token);
                await _store.NoteSourcesPendingAsync(rec.Id, false, unattended.Token);
            }
            // Rights and logins may have changed since the first request. Without the check a missing login would turn the
            // routine into "Failed", and nobody could give it its schedule any more.
            await EnsureMayStartAsync(owner, rec, unattended.Token);
            await SpawnAsync(owner, rec, RequestFromRecord(rec), resume: false, unattended.Token, refuseWithoutLogin: true);
        }
        catch (Exception e)
        {
            _log.LogWarning("The schedule of session {Id} could not be completed ({Failure})", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(rec.Id), FailureKind(e));
            using var limit = new CancellationTokenSource(SettleLimit);
            try { if (await HasScheduleAsync(rec.Id, limit.Token)) return; }
            catch (Exception again) when (ClusterFailed(again)) { _log.LogDebug("Could not look for a schedule ({Failure})", FailureKind(again)); }
            await _store.SetFailureReasonAsync(rec.Id, UnconfirmedSchedule, false, CancellationToken.None);
            throw Unsettled(e);
        }
    }

    /// <summary>
    /// After the first request of a creation broke off with its row stored, still under its lock: nobody was told of the
    /// session yet. The key goes only together with the session: forgotten while the session stays, the next try made a
    /// second one. And the session goes only when nothing asked for it can still arrive, or a schedule without a session
    /// would start agents nobody sees. Returns when it was started after all.
    /// </summary>
    private async Task SettleUnfinishedCreationAsync(string owner, SessionRecord rec, Guid key, Exception error)
    {
        var id = AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(rec.Id);
        _log.LogWarning("The creation of session {Id} broke off ({Failure})", id, FailureKind(error));
        var gone = false;
        try
        {
            using var limit = new CancellationTokenSource(SettleLimit);
            if (rec.Mode == SessionMode.Scheduled && await HasScheduleAsync(rec.Id, limit.Token)) return;
            var open = _startMarker is null ? ClusterFailed(error) : await _startMarker.OutcomeAsync(rec.Id, limit.Token) == SessionStartOutcome.Open;
            if (!open)
            {
                // Another hub has seen it work, or has settled it in another way.
                if (!await _store.WithdrawCreationAsync(owner, key, rec.Id, limit.Token)) throw new SessionCreationMovedException();
                gone = await TakeBackAsync(owner, rec.Id, key);
            }
        }
        catch (Exception e) when (e is not SessionCreationMovedException) { _log.LogWarning("The creation of session {Id} is not settled ({Failure})", id, FailureKind(e)); }
        if (gone)
        {
            // A definite answer. The cluster's own status would read like one of the hub's, or like no answer at all.
            if (ClusterFailed(error)) throw new SessionCreationRefusedException(422, "creation_failed",
                (rec.Mode == SessionMode.Scheduled ? "The routine was not saved: " : "The session was not created: ") + ClusterReason(error));
            System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(error);
        }
        if (rec.Mode == SessionMode.Scheduled) await _store.SetFailureReasonAsync(rec.Id, UnconfirmedSchedule, false, CancellationToken.None);
        throw Unsettled(error);
    }

    // What a sender without a connection still gets: the start it asked for, for as long as the hub gives a
    // cluster call, and a little less when the hub itself stops.
    private static readonly TimeSpan UnattendedStart = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan StoppingStart = TimeSpan.FromSeconds(20);

    private async Task<SessionInfo> CreateSessionCoreAsync(string owner, CreateSessionRequest req, bool allowMigratedClaudeAuto, CancellationToken ct, SessionCreation? once = null, SessionRecord? effortSource = null)
    {
        if (req.Mode is SessionMode.Autonomous or SessionMode.Scheduled && string.IsNullOrWhiteSpace(req.Prompt))
            throw new ArgumentException("A prompt is required for Autonomous/Scheduled sessions.");
        if (req.ScheduledBrowser) SessionUpdateValidator.ValidateBrowser(req.Mode);
        var uploadSites = RoutineUploadPolicy.Edit([], req.RoutineUploadSites, req.OwnerSetsUploads, req.Mode, req.ScheduledBrowser);
        var schedule = SessionSchedule.Normalize(req.Mode, req.Schedule);
        var timeZone = SessionSchedule.ValidateZone(req.Mode, req.TimeZone);
        if (allowMigratedClaudeAuto)
            AgentConfiguration.ValidateForDuplicatedSession(req.Agent, req.AuthMode, req.OpenClawApiKeySource);
        else
            AgentConfiguration.ValidateForCreate(req.Agent, req.AuthMode, req.OpenClawApiKeySource);
        var (modelEndpointUrl, modelName) =
            AgentConfiguration.ValidateModelEndpoint(req.Agent, req.AuthMode, req.ModelEndpointUrl, req.ModelName);
        var uiMode = SessionUiMode.NormalizeForCreate(req.UiMode, req.Agent, req.Mode);

        var image = string.IsNullOrWhiteSpace(req.Image) ? null : req.Image.Trim();
        if (image is not null)
        {
            if (!_opts.AllowCustomImage)
                throw new ArgumentException("Custom images are disabled on this instance.");
            if (image.Length > 300 || !System.Text.RegularExpressions.Regex.IsMatch(image, "^[A-Za-z0-9._/:@-]+$"))
                throw new ArgumentException("Invalid image reference.");
        }
        if (req.RunAsRoot && !_opts.AllowRootSessions)
            throw new ArgumentException("Root sessions are disabled on this instance.");
        var cpuLimit = SessionResources.ForCreate(req.Cpu, req.CpuLimit, ResourceBounds.Cpu(_opts));
        var memoryLimit = SessionResources.ForCreate(req.Memory, req.MemoryLimit, ResourceBounds.Memory(_opts));
        await ValidateProjectAsync(owner, req.ProjectId, ct);
        await EnsureAgentAllowedAsync(req.Agent, ct);
        await EnforceUsageLimitAsync(owner, req.Agent, req.AuthMode, req.Mode, ct);
        await SessionSoftLimit.EnsureCanCreateAsync(_store, owner, _maxRunningSessionsPerOwner, ct);
        var credentialId = await ValidateCredentialIdAsync(owner, req.Agent, req.AuthMode, req.CredentialId, ct);
        if (req.ModelEffort is not null && uiMode == SessionUiMode.Chat)
            throw new ArgumentException("Thinking effort is unavailable in chat mode.");
        var effort = await ValidateStartEffortAsync(owner, req.Agent, req.AuthMode, credentialId, modelName, req.ModelEffort, ct, effortSource);
        var gitPatIds = await ValidateGitPatIdsAsync(owner, req.GitPatIds, ct);
        var secretIds = await ValidateSecretIdsAsync(owner, req.ProjectId, req.SecretIds, ct);
        var secretGrants = await ValidateSecretGrantsAsync(owner, (req.SecretGrants ?? []).Concat(
            (req.InheritedSecretGrants ?? []).Select(g => new SessionSecretAccess(g.SecretId, g.InheritToChildren))).ToList(), req.SecretCeiling,
            req.InheritedSecretGrants ?? [], ct);

        var repos = NormalizeRepos(req);
        SessionRepos.Validate(repos);
        await ValidateRepoCredentialsAsync(owner, repos, ct);
        var mcp = string.IsNullOrWhiteSpace(req.McpConfigJson) ? null : req.McpConfigJson;
        // Strict resolve + assemble before Upsert so invalid inline shape or bad catalog
        // config fails closed — no half-created session row.
        var (mcpServerIds, _) = await SessionMcpConfig.ResolveAndAssembleAsync(
            _library, owner, mcp, req.McpServerIds, strict: true, ct);
        // Validate ephemeral sources before allocating a session id / writing a row.
        var preparedEphemeral = PrepareEphemeralSources(req.EphemeralApiSources);
        var policy = EffectivePolicy(req.Policy, req.AllowedTools);
        var (autoDeleteAfter, autoDeleteFrom) = SessionExpiry.ForCreate(req.AutoDeleteAfterSeconds, req.AutoDeleteFrom, req.Mode);

        var (repositorySettings, settingsReason) = await RepositorySettingsForAsync(owner, req, repos, ct);

        var id = Guid.NewGuid().ToString("n")[..12];
        var rec = new SessionRecord
        {
            Id = id, Owner = owner, Title = req.Title,
            Description = SessionDescription.Normalize(req.Description),
            Mode = req.Mode, UiMode = uiMode,
            RepoUrl = repos.FirstOrDefault()?.Url, ReposJson = SerializeRepos(repos),
            Schedule = schedule, TimeZone = timeZone, McpConfigJson = mcp,
            McpServerIdsJson = mcpServerIds.Count == 0 ? null : JsonSerializer.Serialize(mcpServerIds),
            ProjectId = req.ProjectId, ParentSessionId = req.ParentSessionId, Prompt = req.Prompt,
            SystemPrompt = SessionSystemPrompt.Normalize(req.SystemPrompt),
            Agent = req.Agent, AuthMode = req.AuthMode,
            OpenClawApiKeySource = req.Agent == AgentKind.OpenClaw && req.AuthMode == AgentAuthMode.ApiKey
                ? req.OpenClawApiKeySource
                : null,
            ModelEndpointUrl = modelEndpointUrl, ModelName = modelName, ModelEffort = effort,
            CredentialId = credentialId,
            GitPatIdsJson = GitPatSelection.Serialize(gitPatIds),
            SecretIdsJson = SessionSecretSelection.Serialize(secretIds),
            SecretCeilingJson = SessionSecretSelection.Serialize(req.SecretCeiling),
            McpCeilingJson = req.McpCeiling is null ? null : JsonSerializer.Serialize(req.McpCeiling),
            SecretGrantIdsJson = SessionSecretGrants.Serialize(secretGrants.Select(g =>
                req.InheritedSecretGrants?.FirstOrDefault(i => i.SecretId == g.SecretId) ?? g)),
            AgentPolicyJson = SerializePolicy(policy),
            AllowedToolsJson = SerializeAllowedTools(policy.AllowedTools),
            AutoUpdateRuntimeImages = req.AutoUpdateRuntimeImages,
            Image = image, CommitTrailer = req.CommitTrailer, RepositorySettings = repositorySettings, RunAsRoot = req.RunAsRoot,
            AutoApprove = req.AutoApprove ?? (_defaults is null || (await _defaults.ReadAsync(ct)).AutoApprove),
            StartFiles = req.InitialFiles is { } files ? StartFiles.New(files, DateTime.UtcNow) : null,
            ScheduledBrowser = req.ScheduledBrowser, RoutineUploadSites = uploadSites,
            Cpu = req.Cpu, Memory = req.Memory, CpuLimit = cpuLimit, MemoryLimit = memoryLimit,
            AgentSessionId = Guid.NewGuid().ToString(),
            CallbackToken = RandomToken(),
            Status = req.Mode == SessionMode.Scheduled ? "Scheduled" : "Pending",
            AutoDeleteAfterSeconds = autoDeleteAfter, AutoDeleteFrom = autoDeleteFrom,
            AccountFailover = AccountFailoverMode.Normalize(req.AccountFailover)
        };
        await EnsureNoSecretConflictAsync(owner, rec, ct);
        // Before the row exists: from the moment it can be seen until the pod is there, an owner handover
        // finds the session busy.
        await using var creation = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && creation is null) throw new InvalidOperationException("Session maintenance is already in progress.");
        // Persist session row before registering ephemerals so a failed Upsert
        // cannot leave orphaned session-scoped API sources.
        IReadOnlyCollection<string> selected = [.. secretIds ?? [], .. secretGrants.Select(g => g.SecretId)];
        try
        {
            if (once is null && rec.Mode == SessionMode.Scheduled && _startMarker is not null) await _store.AddRoutineAsync(rec, selected, preparedEphemeral.Count > 0, ct);
            else if (once is null) await _store.UpsertSelectingAsync(rec, selected, ct);
            else await _store.AddCreatedAsync(rec, selected, once, ct);
        }
        catch (SessionOwnerChangedException)
        {
            // Creation uses a generated id. No caller can resolve a collision by editing the existing session.
            throw new ArgumentException("Could not start this session. Please try again.");
        }
        // From here on there is a session. Its start does not end with the connection of the page that asked for it.
        using var unattended = new CancellationTokenSource(UnattendedStart);
        await using var stopping = _lifetime?.ApplicationStopping.Register(() => unattended.CancelAfter(StoppingStart)) ?? default;
        if (once is not null) ct = unattended.Token;
        // Both were checked before the write, which may have waited for a handover that moved them.
        if ((rec.ProjectId is not null && await _projects.GetAsync(owner, rec.ProjectId, ct) is null)
            || (rec.ParentSessionId is not null && await _store.GetByIdAsync(rec.ParentSessionId, ct) is { } parent && parent.Owner != owner))
        {
            if (await _store.DeleteAsync(rec, CancellationToken.None) && once is not null)
                await _store.ForgetCreationAsync(owner, once.Key, rec.Id, CancellationToken.None);
            throw new ArgumentException("The project or the parent session now belongs to another owner. The session was not created.");
        }

        try
        {
            if (_opts.WorkspaceVolumePersistent && _workspaceVolumes is not null && SessionWorkspaceVolumes.Supported(rec))
                await _workspaceVolumes.CreateAsync(rec, _opts.WorkspaceVolumeSize, _opts.WorkspaceVolumeStorageClass, ct);
            await RegisterEphemeralSourcesAsync(owner, id, preparedEphemeral, ct);
            if (preparedEphemeral.Count > 0 && _startMarker is not null) await _store.NoteSourcesPendingAsync(id, false, ct);
            await SpawnAsync(owner, rec, req, resume: false, ct);
        }
        // The session stays and can be resumed, so it keeps its sources.
        catch (Exception e) when (rec.Mode != SessionMode.Scheduled && ClusterFailed(e)) { await SettleFailedStartAsync(rec, e); }
        catch (Exception e) when (once is not null) { await SettleUnfinishedCreationAsync(owner, rec, once.Key, e); }
        // A routine stays in the list and can be given its schedule later, so it keeps its sources as well.
        catch when (rec.Mode != SessionMode.Scheduled)
        {
            await _ephemeralApiMcps.DeleteBySessionAsync(id, ct);
            throw;
        }
        if (once is not null) await ConfirmAsync(owner, once.Key, rec);
        // The start may have used up its time. What became of it is still to be told.
        using var answer = new CancellationTokenSource(SettleLimit);
        return (await ToInfoAsync(rec, phase: rec.Status, podIp: null, ct: once is null ? ct : answer.Token)) with { RepositorySettingsReason = settingsReason };
    }

    public async Task<SessionInfo> DuplicateSessionAsync(string owner, string id, DuplicateSessionRequest request, CancellationToken ct = default)
    {
        var source = await _store.GetAsync(owner, id, ct)
            ?? throw new KeyNotFoundException($"Session {id} not found.");
        await ValidateProjectAsync(owner, request.ProjectId, ct);
        if (source.StartFiles is { Started: false } or { Released: null })
            throw new InvalidOperationException("Finish uploading the task files before copying this session.");
        var copy = SessionDuplication.CopyableRequest(source, request);
        var allowMigratedClaudeAuto = copy.Agent == AgentKind.Claude && copy.AuthMode == AgentAuthMode.Auto;
        return await CreateSessionCoreAsync(owner, copy, allowMigratedClaudeAuto, ct,
            effortSource: request.CopyModelEffort ? source : null);
    }

    /// <summary>
    /// Fails a create whose repositories could not possibly be cloned, while the caller is still
    /// there to be told.
    ///
    /// Both checks replace the same failure: a credential that silently never materializes. An
    /// unknown or unconnected <c>ProviderId</c> is skipped by <c>BuildCredentialStoreAsync</c>, and
    /// an SSH remote without a stored known_hosts entry meets
    /// <c>StrictHostKeyChecking=yes</c>. Either way the clone fails with an authentication or host
    /// verification error inside an init container whose log an API caller never sees, leaving a
    /// session that is simply broken for no stated reason.
    /// </summary>
    private async Task ValidateRepoCredentialsAsync(
        string owner, IReadOnlyList<RepoRef> repos, CancellationToken ct)
    {
        foreach (var providerId in repos
                     .Select(r => r.ProviderId)
                     .Where(p => !string.IsNullOrWhiteSpace(p))
                     .Select(p => p!.Trim())
                     .Distinct())
        {
            if (!_gitAuth.IsConfigured(providerId))
                throw new ArgumentException($"Unknown Git provider '{providerId}'.");
            if (!await _gitAuth.IsConnectedAsync(owner, providerId, ct))
                throw new ArgumentException(
                    $"Git provider '{providerId}' is not connected for this account, or it refused the "
                    + "stored sign-in. Connect it (again) under Settings → Account first, or omit "
                    + "providerId to clone without credentials.");
        }

        if (!repos.Any(r => IsSshRemote(r.Url))) return;
        var creds = (await ReadSecretOrNullAsync(CredsSecretName(owner), ct))?.Data;
        if (creds?.ContainsKey("ssh_key") != true)
            throw new ArgumentException(
                "An SSH repository URL needs a stored SSH private key. Store one, or use an HTTPS "
                + "URL with a connected provider or a personal access token.");
        if (!creds.ContainsKey("known_hosts"))
            throw new ArgumentException(
                "An SSH repository URL needs a stored known_hosts entry — host key checking is "
                + "enforced, so the clone would fail without it.");
    }

    private static bool IsSshRemote(string? url)
    {
        var value = url?.Trim() ?? "";
        if (value.StartsWith("ssh://", StringComparison.OrdinalIgnoreCase)) return true;
        // scp-style user@host:path. Anything with a scheme is already handled above.
        var at = value.IndexOf('@');
        return at > 0 && value.IndexOf(':') > at + 1 && !value.Contains("://", StringComparison.Ordinal);
    }

    // Effective repo list: explicit Repos win; otherwise fold the legacy single-repo fields.
    private static List<RepoRef> NormalizeRepos(CreateSessionRequest req)
    {
        if (req.Repos.Count > 0)
            return req.Repos.Where(r => !string.IsNullOrWhiteSpace(r.Url)).ToList();
        return string.IsNullOrWhiteSpace(req.RepoUrl)
            ? new List<RepoRef>()
            : new List<RepoRef> { new() { Url = req.RepoUrl!, Branch = req.RepoBranch } };
    }

    private static string? SerializeRepos(List<RepoRef> repos) =>
        repos.Count == 0 ? null : JsonSerializer.Serialize(repos);

    private static string? SerializeAllowedTools(IReadOnlyList<string> tools) =>
        tools.Count == 0 ? null : JsonSerializer.Serialize(tools);

    private static AgentPolicy EffectivePolicy(AgentPolicy? policy, IReadOnlyList<string> allowedTools) =>
        AgentConfiguration.ResolvePolicy(policy, allowedTools);

    private static string SerializePolicy(AgentPolicy policy) => JsonSerializer.Serialize(policy);

    private static List<RepoRef> ParseRepos(SessionRecord rec) =>
        string.IsNullOrWhiteSpace(rec.ReposJson)
            ? (string.IsNullOrWhiteSpace(rec.RepoUrl) ? new() : new() { new() { Url = rec.RepoUrl! } })
            : JsonSerializer.Deserialize<List<RepoRef>>(rec.ReposJson) ?? new();

    private static AgentPolicy ParsePolicy(SessionRecord rec)
    {
        if (!string.IsNullOrWhiteSpace(rec.AgentPolicyJson))
            return JsonSerializer.Deserialize<AgentPolicy>(rec.AgentPolicyJson, new JsonSerializerOptions(JsonSerializerDefaults.Web)) ?? new();
        return new AgentPolicy { AllowedTools = ParseAllowedTools(rec) };
    }

    private static List<string> ParseAllowedTools(SessionRecord rec) =>
        string.IsNullOrWhiteSpace(rec.AllowedToolsJson)
            ? new()
            : JsonSerializer.Deserialize<List<string>>(rec.AllowedToolsJson) ?? new();

    private static List<string> ParseMcpServerIds(SessionRecord rec)
    {
        if (string.IsNullOrWhiteSpace(rec.McpServerIdsJson)) return new();
        try { return JsonSerializer.Deserialize<List<string>>(rec.McpServerIdsJson) ?? new(); }
        catch (JsonException) { return new(); }
    }

    /// <summary>Merges catalog servers (lenient: inaccessible ids drop out), the
    /// built-in skill-library MCP server, inline config, and ephemeral API sources
    /// into the effective .mcp.json.</summary>
    private async Task<string?> BuildEffectiveMcpConfigAsync(string owner, SessionRecord rec, CancellationToken ct)
    {
        var gateway = new McpGatewayAssembleOptions
        {
            BaseUrl = _mcpGatewayBaseUrl,
            SessionId = rec.Id,
            IssueToken = mcpServerId => _mcpGatewayTokens.Issue(rec.Id, mcpServerId, owner),
            IssueEphemeralToken = name => _mcpGatewayTokens.IssueEphemeral(rec.Id, name, owner)
        };
        var ephemeral = await _ephemeralApiMcps.ListBySessionAsync(rec.Id, ct);
        var servers = ParseMcpServerIds(rec).Count == 0
            ? (IReadOnlyList<McpServerRecord>)Array.Empty<McpServerRecord>()
            : await _library.ResolveMcpServersAsync(owner, ParseMcpServerIds(rec), strict: false, ct);
        // A routine's runs start without the hub, so nobody would be told that one server refuses the start; its
        // stored configuration would stay as it was, with a server that was taken away meanwhile.
        if (rec.Mode == SessionMode.Scheduled)
        {
            servers = servers.Where(s => !s.NeedsReentry && HasUsableConfig(s)).ToList();
            ephemeral = ephemeral.Where(e => !e.NeedsReentry).ToList();
        }
        servers = await WithProjectMcpServersAsync(owner, rec, servers, ephemeral, ct);
        if (_opts.SkillLibraryMcp)
            servers = servers.Append(SkillLibraryMcpConfig.BuildServer(_callbackBaseUrl, rec)).ToList();
        var policy = _mcpPolicies is null ? null : await _mcpPolicies.GetMcpPolicyAsync(rec.Id, ct);
        return McpConfigAssembler.Merge(rec.McpConfigJson, servers, gateway, ephemeral, policy?.BlockedServers);
    }

    private static List<(EphemeralApiSource Source, string ConfigJson, string? SecretJson)> PrepareEphemeralSources(
        IReadOnlyList<EphemeralApiSource> sources)
    {
        var prepared = new List<(EphemeralApiSource, string, string?)>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var source in sources)
        {
            var name = LibraryValidation.ValidateMcpServerName(source.Name);
            if (!seen.Add(name))
                throw new ArgumentException($"Duplicate ephemeral API source name '{name}'.");

            var configJson = McpServersController.BuildApiConfigJson(new CreateMcpFromApiRequest(
                name, Description: null, source.SpecUrl, source.SpecType, source.BaseUrl, source.Auth,
                source.Secret, Save: false));
            LibraryValidation.ValidateMcpServerConfig(configJson, "api");

            string? secretJson = null;
            if (!string.IsNullOrWhiteSpace(source.Secret))
            {
                var secret = source.Secret.Trim();
                secretJson = secret.StartsWith('{')
                    ? secret
                    : JsonSerializer.Serialize(new Dictionary<string, string> { ["token"] = secret });
            }

            prepared.Add((source with { Name = name }, configJson, secretJson));
        }

        return prepared;
    }

    private async Task RegisterEphemeralSourcesAsync(
        string owner,
        string sessionId,
        IReadOnlyList<(EphemeralApiSource Source, string ConfigJson, string? SecretJson)> prepared,
        CancellationToken ct)
    {
        foreach (var (source, configJson, secretJson) in prepared)
        {
            await _ephemeralApiMcps.RegisterAsync(new EphemeralApiMcpEntry(
                sessionId, source.Name, owner, configJson, secretJson), ct);

            if (!source.SaveToLibrary)
                continue;

            // Upsert by name so a pre-existing personal catalog entry does not
            // abort session create/update.
            await UpsertLibraryApiServerAsync(owner, source.Name, configJson, secretJson, ct);
        }
    }

    private async Task UpsertLibraryApiServerAsync(
        string owner, string name, string configJson, string? secretJson, CancellationToken ct)
    {
        var request = new SaveMcpServerRequest(name, Description: null, Kind: "api", configJson, secretJson);
        try
        {
            var existing = (await _mcpServers.ListByOwnerAsync(owner, ct))
                .FirstOrDefault(s => string.Equals(s.Name, name, StringComparison.OrdinalIgnoreCase));
            if (existing is not null)
                await _mcpServers.UpdateAsync(owner, existing.Id, request, ct);
            else
                await _mcpServers.CreateAsync(owner, request, ct);
        }
        catch (Exception ex)
        {
            // Catalog save is best-effort relative to the session row / ephemerals.
            _log.LogWarning(ex, "SaveToLibrary failed for MCP server {Name}; session continues", name);
        }
    }

    /// <summary>
    /// Replace session ephemerals after assemble validation. Snapshots the previous
    /// set and restores it if registration or a subsequent commit step fails.
    /// </summary>
    private async Task ReplaceEphemeralSourcesAsync(
        string owner,
        string sessionId,
        IReadOnlyList<(EphemeralApiSource Source, string ConfigJson, string? SecretJson)> prepared,
        CancellationToken ct)
    {
        var snapshot = await _ephemeralApiMcps.ListBySessionAsync(sessionId, ct);
        try
        {
            await _ephemeralApiMcps.DeleteBySessionAsync(sessionId, ct);
            await RegisterEphemeralSourcesAsync(owner, sessionId, prepared, ct);
        }
        catch
        {
            await RestoreEphemeralSnapshotAsync(snapshot, ct);
            throw;
        }
    }

    private async Task RestoreEphemeralSnapshotAsync(
        IReadOnlyList<EphemeralApiMcpEntry> snapshot, CancellationToken ct)
    {
        if (snapshot.Count == 0) return;
        var sessionId = snapshot[0].SessionId;
        try
        {
            await _ephemeralApiMcps.DeleteBySessionAsync(sessionId, ct);
            foreach (var entry in snapshot)
                await _ephemeralApiMcps.RegisterAsync(entry, ct);
        }
        catch (Exception ex)
        {
            _log.LogError(ex, "Failed to restore ephemeral API sources for session {SessionId}", sessionId);
        }
    }

    private static IReadOnlyList<EphemeralApiMcpEntry> ToEphemeralEntries(
        string owner,
        string sessionId,
        IReadOnlyList<(EphemeralApiSource Source, string ConfigJson, string? SecretJson)> prepared) =>
        prepared.Select(p => new EphemeralApiMcpEntry(
            sessionId, p.Source.Name, owner, p.ConfigJson, p.SecretJson)).ToList();

    private async Task ValidateProjectAsync(string owner, string? projectId, CancellationToken ct)
    {
        if (projectId is null) return;
        if (await _projects.GetAsync(owner, projectId, ct) is not { } project) throw new ArgumentException("Project not found.");
        // Said early. What decides is the statement that stores the session.
        if (project.Deleting) throw new ProjectDeletingException();
    }

    private Task EnsureAgentAllowedAsync(AgentKind agent, CancellationToken ct)
        => AllowedAgentsGuard.EnsureAgentAllowedAsync(_allowedAgents, agent, ct);

    // Monthly API-budget gate, with the classification usage reporting uses (UsageBilling.ForPod):
    // an unattended Auto run uses a stored API key even when a login is stored, so it is gated.
    private async Task EnforceUsageLimitAsync(string owner, AgentKind agent, AgentAuthMode authMode,
        SessionMode mode, CancellationToken ct)
    {
        if (!UsageBilling.ReportsCost(agent)) return;
        // Auto exists for Claude only; every other mode is settled by the auth mode alone.
        var hasSubscription = authMode == AgentAuthMode.Auto &&
            await ReadSecretOrNullAsync(ProviderSecretName(owner, AgentKind.Claude), ct) is not null;
        var hasApiKey = authMode == AgentAuthMode.Auto &&
            await HasSecretKeyAsync(CredsSecretName(owner), "anthropic_api_key", ct);
        await _usageLimits.EnsureCanStartAsync(owner, agent,
            UsageBilling.ForPod(authMode, mode, hasApiKey, hasSubscription), ct);
    }

    // Assigns each repo a workspace subdirectory. A single repo keeps the legacy
    // "/workspace/repo" path; multiple repos use their sanitized names (deduped).
    private static IEnumerable<(RepoRef repo, string dest)> DestFor(List<RepoRef> repos)
    {
        if (repos.Count == 1) { yield return (repos[0], "repo"); yield break; }
        var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var r in repos)
        {
            var baseName = RepoDirName(r.Url);
            var dest = baseName; var n = 1;
            while (!used.Add(dest)) dest = $"{baseName}-{n++}";
            yield return (r, dest);
        }
    }

    private static string RepoDirName(string url)
    {
        var s = url.TrimEnd('/');
        var slash = s.LastIndexOf('/');
        var name = slash >= 0 ? s[(slash + 1)..] : s;
        if (name.EndsWith(".git", StringComparison.OrdinalIgnoreCase)) name = name[..^4];
        name = System.Text.RegularExpressions.Regex.Replace(name, "[^A-Za-z0-9._-]", "-");
        return string.IsNullOrEmpty(name) ? "repo" : name;
    }

    private AgentRuntimeImages ConfiguredRuntimeImages => new(
        string.IsNullOrWhiteSpace(_opts.ClaudeAgentImage) ? _opts.AgentImage : _opts.ClaudeAgentImage,
        _opts.CodexAgentImage, _opts.CursorAgentImage, _opts.OpenClawAgentImage,
        _opts.OpenCodeAgentImage, _opts.AgentImagePullPolicy);

    private bool RuntimeImageOutdated(SessionRecord record, V1Pod? pod) =>
        string.IsNullOrWhiteSpace(record.Image) && pod?.Spec?.Containers?.FirstOrDefault(c => c.Name == "agent") is { } agent &&
        agent.Image != AgentPodSpecFactory.RuntimeImage(record.Agent, ConfiguredRuntimeImages);

    public async Task ExpireFileStartsAsync(StartFileStore starts, CancellationToken ct)
    {
        foreach (var (owner, id) in await starts.DueAsync(ct))
        {
            try
            {
                await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
                if (_runtimeUpdateLock is not null && held is null) continue;
                var expired = await starts.ChangeAsync(owner, id, (s, now) =>
                    s.CanExpire(now) && !s.Collected
                    ? s with { Expired = true } : null, ct);
                if (expired is null) continue;
                await EnsureLockKeptAsync(id, ct);
                await TryDeletePodAsync($"session-{id}", ct);
                if (await TryReadPodAsync($"session-{id}", ct) is null)
                    await starts.ChangeAsync(owner, id, (s, _) => s.Expired ? s with { Collected = true } : null, ct);
            }
            catch (Exception error) when (!ct.IsCancellationRequested && error is not OutOfMemoryException)
            {
                _log.LogWarning(error, "Could not expire task files for {SessionId}. The next pass will retry.", id);
            }
        }
    }

    public async Task ReconcileRuntimeImagesAsync(CancellationToken ct)
    {
        var pods = await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace,
            labelSelector: $"{ComponentLabel}=agent", cancellationToken: ct);
        var ids = pods.Items.Select(p => (p.Metadata?.Labels is { } labels && labels.TryGetValue(SessionLabel, out var sid) ? sid : null))
            .OfType<string>().Distinct();
        var cronJobs = await _k8s.BatchV1.ListNamespacedCronJobAsync(_opts.Namespace,
            labelSelector: $"{ComponentLabel}=cronjob", cancellationToken: ct);
        ids = ids.Concat(cronJobs.Items.Select(p => (p.Metadata?.Labels is { } labels && labels.TryGetValue(SessionLabel, out var sid) ? sid : null)))
            .OfType<string>().Distinct();
        var failed = new System.Collections.Concurrent.ConcurrentDictionary<string, TimeSpan>();
        // Last those that failed in the pass before, the slowest at the very end: a runtime that does not answer takes
        // its place for minutes, every time.
        await SessionMaintenance.ForEachAsync(ids.OrderBy(id => _failedRuntimeUpdates.GetValueOrDefault(id)), async id =>
        {
            var started = System.Diagnostics.Stopwatch.GetTimestamp();
            try
            {
                var record = await _store.GetByIdAsync(id, ct);
                if (record is null || !(record.AutoUpdateRuntimeImages ?? _opts.AutoUpdateRuntimeImages)) return;
                await UpdateRuntimeImageAsync(record.Owner, record.Id, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception exception) when (exception is not OutOfMemoryException)
            {
                failed[id] = System.Diagnostics.Stopwatch.GetElapsedTime(started);
                _log.Log(exception is InvalidOperationException ? LogLevel.Debug : LogLevel.Warning, exception, "Runtime update deferred for {SessionId}", id);
            }
        }, ct);
        _failedRuntimeUpdates = failed;
    }

    /// <summary>The automatic updates that failed in the last pass, and how long each took. Only for the order of the next.</summary>
    private IReadOnlyDictionary<string, TimeSpan> _failedRuntimeUpdates = new Dictionary<string, TimeSpan>();

    public async Task<SessionInfo> UpdateRuntimeImageAsync(string owner, string id, CancellationToken ct = default)
    {
        if (_runtimeUpdateLock is null) throw new InvalidOperationException("Runtime update lock is unavailable.");
        await using var held = await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (held is null) throw new InvalidOperationException("Session maintenance is already in progress.");
        var record = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException();
        RefusePendingReplacement(record);
        if (!string.IsNullOrWhiteSpace(record.Image))
            throw new InvalidOperationException("Custom runtime images are pinned.");
        var desired = AgentPodSpecFactory.RuntimeImage(record.Agent, ConfiguredRuntimeImages);
        if (record.Mode == SessionMode.Scheduled)
        {
            var cron = await _k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{id}", _opts.Namespace, cancellationToken: ct);
            var spec = cron.Spec.JobTemplate.Spec.Template.Spec;
            if (spec.Containers.All(c => c.Name != "agent")) throw new InvalidOperationException("Agent container is missing.");
            List<object> operations = [.. ScheduledTemplateUpdate.Operations(spec), .. ScheduledTemplateUpdate.ImageOperations(spec, desired)];
            if (operations.Count > 0)
            {
                // An optimistic patch changes future jobs without replacing active jobs or losing history.
                operations.Insert(0, new { op = "test", path = "/metadata/resourceVersion", value = cron.Metadata.ResourceVersion });
                var patch = new V1Patch(KubernetesJson.Serialize(operations), V1Patch.PatchType.JsonPatch);
                await _k8s.BatchV1.PatchNamespacedCronJobAsync(patch, cron.Metadata.Name, _opts.Namespace, cancellationToken: ct);
            }
            return (await GetSessionAsync(owner, id, ct))!;
        }
        var pod = await TryReadPodAsync($"session-{id}", ct);
        if (!RuntimeImageOutdated(record, pod)) return (await GetSessionAsync(owner, id, ct))!;
        if (record.Mode != SessionMode.Interactive || pod?.Status?.Phase != SessionStatus.Running)
            throw new InvalidOperationException("Runtime updates require a running interactive session.");
        if (!_artifacts.IsConfigured)
            throw new InvalidOperationException("This hub has no storage for conversations. The session cannot be restarted safely.");
        if (record.Agent != AgentKind.Claude || record.UiMode != SessionUiMode.Chat || record.NeedsAnswer ||
            string.IsNullOrEmpty(pod.Status.PodIP))
            throw new RuntimeUpdateConfirmationRequiredException(record.NeedsAnswer
                ? "The agent is waiting for an answer or approval, so the hub cannot confirm it is idle."
                : record.UiMode != SessionUiMode.Chat
                    ? "The hub cannot confirm whether a terminal session is idle."
                    : "This session cannot confirm that it is idle and ready for an automatic update.");
        await EnsureAgentAllowedAsync(record.Agent, ct);
        await EnforceUsageLimitAsync(owner, record.Agent, record.AuthMode, record.Mode, ct);
        return await CheckpointAndPauseAsync(record, pod, update: true, automatic: true, ct);
    }

    private static bool ArchiveChanged(ArtifactObjectInfo? previous, ArtifactObjectInfo? saved)
    {
        if (saved is not { Size: > 0 }) return false;
        if (previous is null || saved.LastModified > previous.LastModified) return true;
        // Object storage can report the same second for two different uploads.
        return !string.IsNullOrEmpty(saved.ETag) && saved.ETag != previous.ETag;
    }

    // Bind the accepted lower bound to this execution. A periodic upload can advance it while the owner reads.
    private static string ArchiveVersion(string key, string? uid, string token, long ticks, string fingerprint)
    {
        var digest = HMACSHA256.HashData(Encoding.UTF8.GetBytes(token),
            Encoding.UTF8.GetBytes($"{key}|{uid}|{ticks}|{fingerprint}"));
        return $"{ticks}.{fingerprint}.{Convert.ToHexString(digest)}";
    }

    private async Task<SessionInfo> CheckpointAndPauseAsync(SessionRecord record, V1Pod pod, bool update,
        bool automatic, CancellationToken ct, string? accepted = null, Func<CancellationToken, Task>? beforeStop = null)
    {
        // A locked phone or proxy timeout must not cancel a long upload. The caller has
        // already authorized the action and holds the session maintenance lock.
        ct.ThrowIfCancellationRequested();
        var limit = TimeSpan.FromSeconds(480 + _opts.PauseGracePeriodSeconds);
        using var operation = new CancellationTokenSource(limit);
        // A busy agent may decline the drain repeatedly. Keep its existing warning and
        // leave the page alone until the runtime has accepted the idle pause.
        var probing = automatic && beforeStop is not null;
        if (!probing) await _store.SetSaveStatusAsync(record.Id, null, null, DateTime.UtcNow.Add(limit), operation.Token);
        try
        {
            var result = await SaveAndPauseCoreAsync(record, pod, update, automatic, operation.Token, accepted, beforeStop);
            await _store.SetSaveStatusAsync(record.Id, result.SaveWarning, result.WarningSaveTime, null, operation.Token);
            return result with { MaintenanceInProgress = false };
        }
        catch (RuntimeUpdateConfirmationRequiredException) when (probing) { throw; }
        catch (Exception error)
        {
            using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            var reason = error switch
            {
                SaveConfirmationRequiredException refusal => refusal.Reason,
                RuntimeUpdateConfirmationRequiredException => record.SaveWarning,
                InvalidOperationException refusal => SessionStartupFailure.Redact(refusal.Message),
                AgentHub.Api.Persistence.DatabaseBusyException => "The database could not be reached. The action was stopped; check the session and try again.",
                OperationCanceledException => "Session maintenance timed out. Check the session status before retrying.",
                _ => "The session could not be saved or restarted. Check storage and runtime availability."
            };
            await _store.SetSaveStatusAsync(record.Id, reason, (error as SaveConfirmationRequiredException)?.Saved, null, cleanup.Token);
            if (error is OperationCanceledException) throw new InvalidOperationException(reason, error);
            throw;
        }
    }

    private async Task<SessionInfo> SaveAndPauseCoreAsync(SessionRecord record, V1Pod pod, bool update,
        bool automatic, CancellationToken ct, string? accepted, Func<CancellationToken, Task>? beforeStop)
    {
        var owner = record.Owner;
        var id = record.Id;
        var key = AgentSessionResourceOrchestrator.NativeStateKey(Sanitize(owner), record);
        var previous = _artifacts.IsConfigured ? await _artifacts.HeadAsync(key, ct) : null;
        string Version(long ticks, string fingerprint) => ArchiveVersion(key, pod.Metadata.Uid, record.CallbackToken, ticks, fingerprint);
        var version = Version(previous?.LastModified?.Ticks ?? 0,
            Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{previous?.ETag}|{previous?.Size}"))));
        InvalidOperationException Refuse(string reason, bool legacy = false)
        {
            var when = previous?.LastModified is DateTime time
                ? $"Last confirmed save: {time.ToUniversalTime():yyyy-MM-dd HH:mm:ss} UTC. Work after that {(legacy ? "may" : "will probably")} be lost."
                : "No verified save time is available. You may lose the entire conversation.";
            if (beforeStop is not null)
                return new ControlRefusedException("A fresh save could not be verified. Check the session and storage in AgentHub.");
            return automatic ? new InvalidOperationException(reason)
                : new SaveConfirmationRequiredException(reason, when, version, previous?.LastModified, legacy);
        }
        async Task<SessionInfo> Complete()
        {
            if (beforeStop is not null) await beforeStop(ct);
            return update ? await PauseAndResumeRuntimeCoreAsync(owner, id, pod.Metadata.Uid, automatic, ct)
                : await PauseSessionCoreAsync(owner, id, ct, pod.Metadata.Uid);
        }
        if (accepted is not null)
        {
            var newer = accepted.Split('.') is [var timestamp, var fingerprint, _] &&
                long.TryParse(timestamp, out var ticks) && accepted == Version(ticks, fingerprint) &&
                previous is { Size: > 0 } && previous.LastModified?.Ticks > ticks;
            if (version != accepted && !newer) throw Refuse("The session or saved state changed. Review the current save.");
            var result = await Complete();
            if (!update) await WaitForPodGoneCoreAsync(id, ct);
            var final = _artifacts.IsConfigured ? await _artifacts.HeadAsync(key, ct) : null;
            var arrived = ArchiveChanged(previous, final);
            return result with
            {
                SaveWarning = arrived ? null : "The runtime did not confirm a save on shutdown. Recent work may be missing.",
                WarningSaveTime = arrived ? null : final?.LastModified
            };
        }
        if (!_artifacts.IsConfigured) throw Refuse("This hub has no storage for conversations.");
        if (_podRequests is null || string.IsNullOrEmpty(pod.Status.PodIP))
            throw Refuse("The runtime or state storage is unavailable.");
        var drainUrl = new Uri($"http://{pod.Status.PodIP}:{_opts.AgentPort}/agenthub/runtime-drain");
        HttpRequestMessage Drain(HttpMethod method)
        {
            var request = new HttpRequestMessage(method, drainUrl);
            request.Headers.Add("X-Agent-Token", record.CallbackToken);
            return request;
        }
        try
        {
            using var admitRequest = Drain(HttpMethod.Post);
            if (automatic && !update) admitRequest.Headers.Add("X-Agent-Idle-Pause", "1");
            if (!automatic) admitRequest.Headers.Add("X-Agent-Confirmed-Pause", "1");
            HttpResponseMessage admission;
            try
            {
                admission = await _podRequests.SendAsync(id, admitRequest, HttpCompletionOption.ResponseContentRead,
                    TimeSpan.FromSeconds(260), ct);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            { throw Refuse("Saving timed out. The session is still running."); }
            catch (HttpRequestException) { throw Refuse("The runtime could not be reached to save the conversation."); }
            using var admitted = admission;
            if (!admitted.IsSuccessStatusCode)
            {
                if (automatic && (int)admitted.StatusCode is 404 or 409)
                    throw new RuntimeUpdateConfirmationRequiredException("The runtime cannot confirm it is idle.");
                if ((int)admitted.StatusCode is 404 or 409)
                    throw Refuse("This session's runtime cannot confirm a save before restarting. It normally saves when it stops.", legacy: true);
                throw Refuse((int)admitted.StatusCode switch
                {
                    503 => "The runtime could not safely upload the conversation. Check sign-in and storage.",
                    _ => $"The runtime refused the save (HTTP {(int)admitted.StatusCode})."
                });
            }
            var current = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException();
            if (current.ExecutionGeneration != record.ExecutionGeneration || current.CallbackToken != record.CallbackToken ||
                (await TryReadPodAsync($"session-{id}", ct))?.Metadata.Uid != pod.Metadata.Uid)
                throw new InvalidOperationException("The running session changed during the save.");
            if (automatic && current.NeedsAnswer) throw new RuntimeUpdateConfirmationRequiredException("The agent is waiting for an answer or approval.");
            var saved = await _artifacts.HeadAsync(key, ct);
            if (!ArchiveChanged(previous, saved))
                throw Refuse("Storage did not confirm a new conversation archive.");
            return await Complete();
        }
        finally
        {
            // A failed maintenance request must not leave a surviving runtime refusing all input.
            try
            {
                using var releaseDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                var surviving = await TryReadPodAsync($"session-{id}", releaseDeadline.Token);
                if (surviving is { Metadata: { DeletionTimestamp: null } metadata } && metadata.Uid == pod.Metadata.Uid)
                {
                    using var releaseRequest = Drain(HttpMethod.Delete);
                    using var released = await _podRequests.SendAsync(id, releaseRequest, HttpCompletionOption.ResponseContentRead,
                        TimeSpan.FromSeconds(5), releaseDeadline.Token);
                }
            }
            catch (HttpRequestException exception) { _log.LogDebug(exception, "Releasing runtime drain failed"); }
            catch (OperationCanceledException exception) { _log.LogDebug(exception, "Releasing runtime drain timed out"); }
            catch (k8s.Autorest.HttpOperationException exception) { _log.LogDebug(exception, "Reading runtime drain pod failed"); }
        }
    }

    public Task<SessionInfo> PauseAndResumeRuntimeImageAsync(string owner, string id, CancellationToken ct = default)
        => ConfirmedUpdateAsync(owner, id, null, ct);

    public Task<SessionInfo> AcceptSavedStateAsync(string owner, string id, string version, bool update, CancellationToken ct)
        => update ? ConfirmedUpdateAsync(owner, id, version, ct) : PauseWithSaveAsync(owner, id, version, ct);

    private async Task<SessionInfo> ConfirmedUpdateAsync(string owner, string id, string? accepted, CancellationToken ct)
    {
        if (_runtimeUpdateLock is null) throw new InvalidOperationException("Runtime update lock is unavailable.");
        await using var held = await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (held is null) throw new InvalidOperationException("Session maintenance is already in progress.");
        var record = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException();
        RefusePendingReplacement(record);
        if (!string.IsNullOrWhiteSpace(record.Image))
            throw new InvalidOperationException("Custom runtime images are pinned.");
        var pod = await TryReadPodAsync($"session-{id}", ct);
        if (record.Mode != SessionMode.Interactive || pod?.Status?.Phase != SessionStatus.Running)
            throw new InvalidOperationException("Pause and resume requires a running interactive session.");
        if (!_artifacts.IsConfigured)
            throw new InvalidOperationException("This hub has no storage for conversations. The session cannot be restarted safely.");
        if (!RuntimeImageOutdated(record, pod)) return (await GetSessionAsync(owner, id, ct))!;
        await EnsureAgentAllowedAsync(record.Agent, ct);
        await EnforceUsageLimitAsync(owner, record.Agent, record.AuthMode, record.Mode, ct);
        return await CheckpointAndPauseAsync(record, pod, true, false, ct, accepted);
    }

    /// <summary>
    /// Restarts a running interactive session so its pod gets the CPU/memory now stored for it
    /// (#215, docs/session-resources.md), through the same pause → wait for the old pod → check
    /// the archive → resume as the confirmed runtime update, so the conversation continues. A
    /// session whose pod already has them is left alone, so a repeated click restarts nothing.
    /// Changed secret variables (#255) are applied the same way: they too only reach a container
    /// that starts after the change, and a second restart path would be a second set of checks.
    /// </summary>
    public Task<SessionInfo> ApplyResourcesAsync(string owner, string id, CancellationToken ct = default)
        => ApplyResourcesWithSaveAsync(owner, id, null, ct);

    public async Task<SessionInfo> ApplyResourcesWithSaveAsync(string owner, string id, string? accepted, CancellationToken ct)
    {
        if (_runtimeUpdateLock is null) throw new InvalidOperationException("Runtime update lock is unavailable.");
        await using var held = await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (held is null) throw new InvalidOperationException("Session maintenance is already in progress.");
        var record = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException();
        RefusePendingReplacement(record);
        if (record.Mode == SessionMode.Scheduled)
        {
            // The owner's retry for a template a sync could not update; nothing is restarted.
            bool updated;
            try { updated = await RefreshScheduledSecretEnvAsync(id, ct); }
            // A refusal by the cluster (an admission policy, a conflict that outlasted the retries)
            // is the owner's answer here, not a server error: the copy and the record are fine.
            catch (k8s.Autorest.HttpOperationException e) when ((int)e.Response.StatusCode is >= 400 and < 500)
            {
                throw new InvalidOperationException("The cluster refused to update this schedule's template. It is retried at the next secret or project change.", e);
            }
            if (!updated)
                throw new InvalidOperationException("This schedule's template cannot be updated now. Finish its project move, or recreate it if it predates session secrets.");
            return (await GetSessionAsync(owner, id, ct))!;
        }
        var pod = await TryReadPodAsync($"session-{id}", ct);
        if (!ResourcesPendingRestart(record, pod) && !RepositorySettingsState.PendingRestart(record, pod) && !await SecretsPendingRestartAsync(id, pod, ct))
            return (await GetSessionAsync(owner, id, ct))!;
        // An autonomous task resumed from its prompt may repeat what it already did outside, as
        // docs/session-runtime-image-updates.md explains; it gets the values at its next start.
        if (record.Mode != SessionMode.Interactive || pod!.Status?.Phase != SessionStatus.Running)
            throw new InvalidOperationException("Only a running interactive session can be restarted to apply new resources or variables; this one gets them at its next start.");
        if (!_artifacts.IsConfigured)
            throw new InvalidOperationException("This hub has no storage for conversations. The session cannot be restarted safely.");
        await EnsureAgentAllowedAsync(record.Agent, ct);
        await EnforceUsageLimitAsync(owner, record.Agent, record.AuthMode, record.Mode, ct);
        await AdmitResourcesAsync(record, pod, ct);
        _log.LogInformation("Restarting session {Id} to apply new resources or secret variables", record.Id);
        return await CheckpointAndPauseAsync(record, pod, true, false, ct, accepted);
    }

    /// <summary>
    /// Asks the API server, in a dry run, whether it would admit the running pod with the new
    /// resources. A LimitRange maximum or a quota below them is refused here, while the session
    /// still runs; found only at the resume, the session would be paused into a pod that cannot
    /// start. The probe has its own name because the running pod still holds the real one.
    /// </summary>
    private async Task AdmitResourcesAsync(SessionRecord record, V1Pod live, CancellationToken ct)
    {
        var want = EffectiveResources(record.Cpu, record.CpuLimit, record.Memory, record.MemoryLimit);
        var spec = KubernetesJson.Deserialize<V1PodSpec>(KubernetesJson.Serialize(live.Spec));
        // Set by the scheduler and by `kubectl debug`; a create request may carry neither.
        spec.NodeName = null;
        spec.EphemeralContainers = null;
        var agent = spec.Containers.First(c => c.Name == "agent");
        agent.Resources = new V1ResourceRequirements
        {
            Requests = new Dictionary<string, ResourceQuantity> { ["cpu"] = new(want.CpuRequest), ["memory"] = new(want.MemoryRequest) },
            Limits = new Dictionary<string, ResourceQuantity> { ["cpu"] = new(want.CpuLimit), ["memory"] = new(want.MemoryLimit) }
        };
        var probe = new V1Pod
        {
            Metadata = new V1ObjectMeta
            {
                Name = $"session-{record.Id}-resources", NamespaceProperty = _opts.Namespace,
                Labels = live.Metadata.Labels, Annotations = live.Metadata.Annotations
            },
            Spec = spec
        };
        try { await _k8s.CoreV1.CreateNamespacedPodAsync(probe, _opts.Namespace, dryRun: "All", cancellationToken: ct); }
        catch (k8s.Autorest.HttpOperationException ex) when ((int)ex.Response.StatusCode is 400 or 403 or 422)
        {
            var answer = ex.Response.Content;
            // A webhook that cannot run in a dry run fails every one; that says nothing about the
            // resources, and refusing on it would make the restart impossible on such a cluster.
            if (KubernetesRefusal.IsUnsupportedDryRun(ex))
            {
                _log.LogInformation("Session {Id}: resource admission dry run unsupported by a webhook; restarting unchecked", record.Id);
                return;
            }
            // The running pod still counts against the quota during the dry run, so a quota
            // refusal may be one the restart itself would not hit.
            var quota = KubernetesRefusal.IsQuota(answer)
                ? " The running pod still counts against the namespace quota in this check; if the new values fit once it is gone, pause the session and resume it."
                : "";
            throw new InvalidOperationException(
                $"The cluster would not start this session with the new resources, so it keeps running unchanged: {KubernetesRefusal.Describe(ex)}{quota}");
        }
    }

    public async Task WaitForPodGoneAsync(string owner, string id, CancellationToken ct = default)
    {
        _ = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException($"Session {id} not found.");
        await WaitForPodGoneCoreAsync(id, ct);
    }

    /// <summary>Bounded by the grace period the pause gave the pod plus a margin; a pod still there
    /// after that is stuck, and waiting on it would hold the caller's request open indefinitely.</summary>
    private async Task WaitForPodGoneCoreAsync(string id, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(_opts.PauseGracePeriodSeconds + 30));
        while (await TryReadPodAsync($"session-{id}", deadline.Token) is not null)
            await Task.Delay(250, deadline.Token);
    }

    /// <param name="automatic">Nobody asked for this restart, so nobody is there to repeat it. The interruption
    /// recovery is told before the session leaves "running", and brings it back whatever becomes of this process.</param>
    private async Task<SessionInfo> PauseAndResumeRuntimeCoreAsync(string owner, string id, string uid, bool automatic, CancellationToken ct)
    {
        var recovery = automatic ? _interruptions : null;
        var before = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException();
        await RequireExecutionRepositoryCheckpointAsync(before, ct);
        var started = DateTime.UtcNow;
        var attempt = new SessionInterruption(id, SessionInterruption.Restarting, 0, started, null, null, null);
        await PauseSessionCoreAsync(owner, id, ct, uid, recovery is null ? null : attempt);
        if (recovery is null)
        {
            try { return await ResumeSavedAsync(owner, id, false, ct); }
            catch (Exception e) when (ClusterFailed(e) && e is not OperationCanceledException)
            { throw new InvalidOperationException("The session was stopped and its conversation is saved, but it was not started again: " + ClusterReason(e), e); }
        }
        try
        {
            // Counted before it is made, as in the recovery: it can end with this process.
            attempt = attempt with { Attempts = 1, LastAttemptAt = started, NextAttemptAt = started + SessionInterruptionPolicy.Delay(1, _interruptionOptions) };
            await recovery.UpsertAsync(attempt, ct);
            var info = await ResumeSavedAsync(owner, id, true, ct);
            await recovery.DeleteAsync(id, ct);
            return info;
        }
        catch (Exception e) when (ClusterFailed(e))
        {
            _log.LogWarning("Session {Id} was not started after its runtime update ({Failure})",
                AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id), FailureKind(e));
            attempt = attempt with { Reason = "The session was not started: " + ClusterReason(e), NextAttemptAt = DateTime.UtcNow + SessionInterruptionPolicy.Delay(1, _interruptionOptions) };
            // The operation's own time may be what ran out.
            using var limit = new CancellationTokenSource(SettleLimit);
            // With automatic restarts switched off nothing follows, so it ends here. If the pod may exist all the same,
            // the recovery looks again, and it starts nothing either.
            if (_interruptionOptions.MaxAttempts == 0 && await PauseFailedStartAsync(id, limit.Token))
                attempt = attempt with { State = SessionInterruption.GaveUp, NextAttemptAt = null, Reason = attempt.Reason + " Automatic restarts are switched off." };
            await recovery.UpsertAsync(attempt, limit.Token);
            var record = await _store.GetAsync(owner, id, limit.Token) ?? throw new KeyNotFoundException();
            return await ToInfoAsync(record, phase: record.Status, podIp: null, ct: limit.Token) with { Interruption = InterruptionInfo(attempt, record.Status) };
        }
    }

    private async Task<bool> PauseFailedStartAsync(string id, CancellationToken ct)
    {
        try { if (await TryReadPodAsync($"session-{id}", ct) is not null) return false; }
        catch (Exception e) when (ClusterFailed(e)) { return false; }
        await EnsureLockKeptAsync(id, ct);
        return await _store.PauseStartAsync(id, ct);
    }

    private async Task<SessionInfo> ResumeSavedAsync(string owner, string id, bool recovery, CancellationToken ct)
    {
        // The old runtime uploads on termination; starting sooner can restore stale state.
        await WaitForPodGoneCoreAsync(id, ct);
        var record = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException();
        // Archives are keyed by the hashed owner key, like every other session object; the raw
        // owner name never matches one, so the update stopped here with the session paused.
        if (await _artifacts.HeadAsync(AgentSessionResourceOrchestrator.NativeStateKey(Sanitize(owner), record), ct) is null)
            throw new InvalidOperationException("No saved conversation archive is available. The session remains paused.");
        return await ResumeSessionCoreAsync(owner, id, ct, recovery);
    }

    public async Task<SessionInfo> ResumeSessionAsync(string owner, string id, CancellationToken ct = default)
    {
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null)
            throw new InvalidOperationException("Session maintenance is already in progress.");
        return await ResumeSessionCoreAsync(owner, id, ct);
    }

    /// <param name="recovery">The interruption recovery restarts the session, not its owner
    /// (docs/session-interruption-recovery.md): its restart count stays, and the idle countdown is
    /// not reset by a start nobody asked for.</param>
    private async Task<SessionInfo> ResumeSessionCoreAsync(string owner, string id, CancellationToken ct, bool recovery = false, bool requireArchive = false,
        Func<CancellationToken, Task>? beforeResume = null)
    {
        var rec = await _store.GetAsync(owner, id, ct)
            ?? throw new KeyNotFoundException($"Session {id} not found.");
        if (rec.StartFiles?.CanExpire(DateTime.UtcNow) == true) throw new InvalidOperationException(StartFiles.TimeoutReason);
        RefusePendingReplacement(rec);
        if (rec.Mode == SessionMode.Scheduled)
            throw new ArgumentException("Scheduled sessions are not resumed; they run on their schedule.");
        // Refuse before deleting a surviving pod or updating status: a fresh replacement
        // conversation cannot reconstruct the already committed native generation.
        var archive = _artifacts.IsConfigured
            ? await _artifacts.HeadAsync(AgentSessionResourceOrchestrator.NativeStateKey(Sanitize(owner), rec), ct) : null;
        if (requireArchive && archive is not { Size: > 0 }) throw new InvalidOperationException("The saved conversation is missing.");
        if (rec.ExecutionGeneration > 0 && archive is null)
            throw new InvalidOperationException("The current generation's saved conversation archive is unavailable. Restore it before resuming; the workspace is retained.");
        await RequireExecutionRepositoryCheckpointAsync(rec, ct);
        await EnsureAgentAllowedAsync(rec.Agent, ct);
        await EnforceUsageLimitAsync(owner, rec.Agent, rec.AuthMode, rec.Mode, ct);

        await EnsureLockKeptAsync(id, ct);
        if (beforeResume is not null) await beforeResume(ct);
        await _browsers.StopAsync(id, ct);
        if (rec.WorkspacePersistent) await ProducerCleanup(id).DeleteAsync(id, ct);
        else
        {
            await EnsureLockKeptAsync(id, ct);
            await TryDeletePodAsync($"session-{id}", ct);
        }

        // A cleared or unavailable transcript says nothing about whether the task already ran.
        if (rec.StartFiles is { } files && (archive is null || files.Released is null || files.StartedLaunch != files.Released))
        {
            await _store.ReopenStartFilesAsync(owner, id, ct, archive is not null);
            rec = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException();
        }

        var saved = archive?.LastModified;
        var older = saved?.AddMinutes(5) < (rec.LastAgentActivityAt ?? rec.LastActivityAt);
        rec.SaveWarning = older ? "The restored conversation was saved before the last activity." : null;
        rec.WarningSaveTime = older ? saved : null;
        await _store.SetSaveStatusAsync(id, rec.SaveWarning, rec.WarningSaveTime, rec.MaintenanceUntil, ct);
        rec.Status = "Pending";
        rec.FailureReason = null;
        rec.QuestionPending = false;
        var fields = new List<string> { nameof(SessionRecord.Status), nameof(SessionRecord.FailureReason), nameof(SessionRecord.QuestionPending) };
        if (!recovery)
        {
            rec.StartProblemAt = null;
            fields.Add(nameof(SessionRecord.StartProblemAt));
        }
        await StoreChangeAsync(rec, ct, fields.ToArray());
        // The dialog went with the pod; the new one reports a question it asks again.
        rec.QuestionOpen = false;
        rec.TerminalApprovalPending = false;
        await _store.SetQuestionDialogAsync(id, false, null, ct);
        if (!recovery)
        {
            // Somebody wanted this session back: a resume restarts the idle countdown.
            await _store.TouchActivityAsync(id, ct);
            // The owner took over: a later loss is a new interruption with a fresh count, and a
            // start that fails for reasons of its own (a clone error) shows as that, not as a
            // restart the hub keeps retrying.
            if (_interruptions is not null) await _interruptions.DeleteAsync(id, ct);
        }

        var req = RequestFromRecord(rec);
        try { await SpawnAsync(owner, rec, req, resume: true, ct, requireArchive: requireArchive); }
        // The recovery counts the attempt and tries again.
        catch (Exception e) when (!recovery && ClusterFailed(e)) { await SettleFailedStartAsync(rec, e); }
        _log.LogInformation("Resuming session {Id} (claudeSessionId={Csid})", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id), rec.AgentSessionId);
        return await ToInfoAsync(rec, phase: rec.Status, podIp: null, ct: ct);
    }

    /// <summary>The create request a stored session amounts to; a resume and a rebuilt schedule start from it.</summary>
    private static CreateSessionRequest RequestFromRecord(SessionRecord rec) => new()
    {
        Title = rec.Title, Description = rec.Description, Mode = rec.Mode, UiMode = rec.UiMode,
        Repos = ParseRepos(rec), McpConfigJson = rec.McpConfigJson,
        McpServerIds = ParseMcpServerIds(rec),
        ProjectId = rec.ProjectId, Prompt = rec.Prompt, SystemPrompt = rec.SystemPrompt,
        Agent = rec.Agent, AuthMode = rec.AuthMode, OpenClawApiKeySource = rec.OpenClawApiKeySource,
        CredentialId = rec.CredentialId,
        GitPatIds = GitPatSelection.Parse(rec.GitPatIdsJson)?.ToList(),
        SecretIds = SessionSecretSelection.Parse(rec.SecretIdsJson)?.ToList(),
        Policy = ParsePolicy(rec),
        AllowedTools = ParseAllowedTools(rec),
        Image = rec.Image, CommitTrailer = rec.CommitTrailer, RepositorySettings = rec.RepositorySettings, RunAsRoot = rec.RunAsRoot, AutoApprove = rec.AutoApprove,
        Cpu = rec.Cpu, Memory = rec.Memory, CpuLimit = rec.CpuLimit, MemoryLimit = rec.MemoryLimit
    };

    /// <summary>
    /// Turns a finished or paused autonomous session into an interactive one and resumes it
    /// (docs/session-mode-conversion.md). The conversion is an edit of the record followed by
    /// the ordinary resume: the pod sees AGENTHUB_MODE=interactive and AGENTHUB_RESUME=1, and the
    /// drivers already continue the conversation on those two values where the CLI can.
    /// </summary>
    public async Task<SessionInfo> ConvertSessionAsync(string owner, string id, ConvertSessionRequest req,
        CancellationToken ct = default)
    {
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null) throw new InvalidOperationException("Session maintenance is already in progress.");
        return await ConvertSessionCoreAsync(owner, id, req, ct);
    }

    public Task<SessionInfo> ConvertHeldSessionAsync(string owner, string id, ConvertSessionRequest req, SessionLease held,
        CancellationToken ct = default)
    {
        held.EnsureHolds(id);
        return ConvertSessionCoreAsync(owner, id, req, ct);
    }

    private async Task<SessionInfo> ConvertSessionCoreAsync(string owner, string id, ConvertSessionRequest req, CancellationToken ct)
    {
        var rec = await _store.GetAsync(owner, id, ct)
            ?? throw new KeyNotFoundException($"Session {id} not found.");
        if (rec.StartFiles is { Released: null })
            throw new InvalidOperationException("Finish uploading the task files before converting this session.");
        RefusePendingReplacement(rec);
        var pod = await TryReadPodAsync($"session-{id}", ct);
        // The live pod's phase, as everywhere else: a record still saying Running for a pod that
        // has since finished must not refuse the conversion, and a stored Succeeded next to a pod
        // that is somehow still alive must not allow it.
        var phase = SessionStatus.ResolvePhase(pod?.Status?.Phase, rec.Status);
        var plan = SessionConversion.Validate(rec, phase, req);

        SessionConversion.Apply(rec, plan);
        await StoreChangeAsync(rec, ct, nameof(SessionRecord.ConvertedFrom), nameof(SessionRecord.Mode), nameof(SessionRecord.UiMode), nameof(SessionRecord.AutoApprove));
        _log.LogInformation("Converted session {Id} from {From} to interactive (ui={UiMode}, autoApprove={AutoApprove})",
            AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id), rec.ConvertedFrom, AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(rec.UiMode), rec.AutoApprove);

        // Persisted before the resume on purpose: if the resume is refused (agent no longer
        // allowed, usage limit), the session is still interactive and the ordinary Resume button
        // finishes the job, instead of a session that looks autonomous and resumes interactive.
        if (req.Resume) return await ResumeSessionCoreAsync(owner, id, ct);
        return await ToInfoAsync(rec, phase, podIp: null, await _browsers.GetSummaryAsync(id, ct), ct);
    }

    /// <summary>
    /// Pauses a session: deleting the pod sends SIGTERM, whereupon the agent uploads
    /// its Claude state + scrollback to S3 during the grace period (see server.js).
    /// The session is marked "Paused" and can later be resumed from that saved state.
    /// </summary>
    public Task<SessionInfo> PauseSessionAsync(string owner, string id, CancellationToken ct = default)
        => PauseWithSaveAsync(owner, id, null, ct);

    private async Task<SessionInfo> PauseWithSaveAsync(string owner, string id, string? accepted, CancellationToken ct)
    {
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null)
            throw new InvalidOperationException("Session maintenance is already in progress.");
        var record = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException();
        RefusePendingReplacement(record);
        if (record.Mode != SessionMode.Scheduled && await TryReadPodAsync($"session-{id}", ct) is { Status.Phase: SessionStatus.Running } pod)
            return await CheckpointAndPauseAsync(record, pod, false, false, ct, accepted);
        return await PauseSessionCoreAsync(owner, id, ct);
    }

    /// <summary>Stores what an operation changed and nothing else. The record was read some time ago, before a pod was
    /// removed for example: written back whole it would undo what others stored since, bring back a session that was
    /// deleted, or be refused for a project that is gone and leave the session as running without a pod.</summary>
    private async Task StoreChangeAsync(SessionRecord rec, CancellationToken ct, params string[] fields)
    {
        if (await _store.UpdateFieldsAsync(rec, fields, ct)) return;
        if (await _store.GetByIdAsync(rec.Id, ct) is not null) throw new SessionOwnerChangedException();
        throw new KeyNotFoundException($"Session {rec.Id} not found.");
    }

    /// <param name="savedPod">Uid of the pod whose conversation was saved. The save can take minutes; a newer
    /// pod of the same name carries work nobody saved, and stays.</param>
    /// <param name="comesBack">Set when the session is only stopped to be started again by itself.</param>
    private async Task<SessionInfo> PauseSessionCoreAsync(string owner, string id, CancellationToken ct, string? savedPod = null,
        SessionInterruption? comesBack = null)
    {
        var rec = await _store.GetAsync(owner, id, ct)
            ?? throw new KeyNotFoundException($"Session {id} not found.");
        RefusePendingReplacement(rec);
        if (rec.Mode == SessionMode.Scheduled)
            throw new ArgumentException("Scheduled sessions cannot be paused; they run on their schedule.");

        await EnsureLockKeptAsync(id, ct);
        if (savedPod is not null && await TryReadPodAsync($"session-{id}", ct) is { } now && now.Metadata.Uid != savedPod)
            throw new InvalidOperationException("The running session changed during the save.");
        await _browsers.StopAsync(id, ct);
        // Helpers do not survive a pause: their storage is emptyDir, and a paused session holding
        // a database's quota would keep it from every session that runs.
        if (_containerCleanup is not null)
        {
            await EnsureLockKeptAsync(id, ct);
            await _containerCleanup.CleanupSessionAsync(id, ct);
        }

        // Longer grace than a plain delete so the graceful state upload can finish
        // before the container is killed (the k8s default of 30s is plenty; the
        // agent uploads state, then exits).
        await EnsureLockKeptAsync(id, ct);
        if (comesBack is null) await NoteStopAsync(id, SessionInterruption.Pausing, ct);
        if (savedPod is null) await TryDeletePodAsync($"session-{id}", ct, _opts.PauseGracePeriodSeconds);
        else
        {
            try
            {
                await _k8s.CoreV1.DeleteNamespacedPodAsync($"session-{id}", _opts.Namespace, OnlyThis(savedPod),
                    gracePeriodSeconds: _opts.PauseGracePeriodSeconds, cancellationToken: ct);
            }
            catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.Conflict)
            { throw new InvalidOperationException("The running session changed during the save.", e); }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                // As TryDeletePodAsync above: a pod that is gone already is what is wanted.
            }
        }
        if (_fileCleanup is not null)
        {
            await _fileCleanup.ExpirePodFilesAsync(id, ct);
        }

        // First the interruption, then the status: a process that ends in between leaves "running" without a pod,
        // which the recovery takes up as well. "Paused" would mean that its owner stopped it.
        if (comesBack is not null) await _interruptions!.UpsertAsync(comesBack, ct);
        rec.Status = comesBack is null ? SessionStatus.Paused : SessionStatus.Pending;
        rec.QuestionPending = false;
        await StoreChangeAsync(rec, ct, nameof(SessionRecord.Status), nameof(SessionRecord.QuestionPending));
        // A pause during a recovery ends it: the owner asked for the session to be stopped.
        if (_interruptions is not null && comesBack is null) await _interruptions.DeleteAsync(id, ct);
        rec.QuestionOpen = false;
        rec.TerminalApprovalPending = false;
        await _store.SetQuestionDialogAsync(id, false, null, ct);
        _log.LogInformation("Paused session {Id} (pod removed, state uploaded to S3)", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id));
        return await ToInfoAsync(rec, phase: rec.Status, podIp: null, ct: ct);
    }

    /// <summary>Notes that the session is being stopped for good. If this process ends between its pod and its status,
    /// "running" without a pod would otherwise look like a loss, and the recovery would start it again.</summary>
    private async Task NoteStopAsync(string id, string state, CancellationToken ct)
    {
        if (_interruptions is not null)
            await _interruptions.UpsertAsync(new SessionInterruption(id, state, 0, DateTime.UtcNow, null, null, null), ct);
    }

    /// <summary>
    /// Updates stored session settings. The title applies immediately; everything
    /// else takes effect the next time the session is resumed (pod is rebuilt).
    /// </summary>
    public async Task<SessionInfo> UpdateSessionAsync(string owner, string id, UpdateSessionRequest req, CancellationToken ct = default)
    {
        // An edit must not change the agent or image between drain admission and resume.
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null)
            throw new InvalidOperationException("Session maintenance is already in progress.");
        return await UpdateSessionCoreAsync(owner, id, req, ct);
    }

    /// <summary>The CronJob's own <c>spec.suspend</c> from before a project move suspended it.
    /// Present only while a move is unfinished, so a retry completes it instead of mistaking the
    /// already-stored destination for "nothing to do" and leaving the schedule suspended.</summary>
    public const string ProjectMoveSuspendAnnotation = "agenthub.dev/project-move-suspend";

    /// <summary>The project the template's secret block was built for while a move is unfinished
    /// (empty = none). Rolling back is safe only while the record still names that project; once
    /// the record names the destination, unsuspending would run the old block with the new access.</summary>
    public const string ProjectMoveFromAnnotation = "agenthub.dev/project-move-from";

    private static string AnnotationPath(string key) => "/metadata/annotations/" + key.Replace("~", "~0").Replace("/", "~1");

    public async Task<SessionInfo> MoveScheduledSessionAsync(string owner, string id, string? projectId, bool stopActiveRun,
        CancellationToken ct = default)
    {
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null)
            throw new InvalidOperationException("Session maintenance is already in progress.");
        var rec = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException($"Session {id} not found.");
        if (rec.Mode != SessionMode.Scheduled) throw new ArgumentException("Only scheduled sessions move this way.");
        if (projectId is not null && await _projects.GetAsync(owner, projectId, ct) is null)
            throw new KeyNotFoundException("Project not found.");
        // Before the schedule is suspended for the move.
        if (projectId != rec.ProjectId) await ValidateProjectAsync(owner, projectId, ct);
        var name = $"session-{id}";
        V1CronJob cron;
        try { cron = await _k8s.BatchV1.ReadNamespacedCronJobAsync(name, _opts.Namespace, cancellationToken: ct); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound)
        { throw new InvalidOperationException("The schedule of this session is missing. Recreate it in the destination project."); }
        string? stored = null;
        var unfinished = cron.Metadata.Annotations?.TryGetValue(ProjectMoveSuspendAnnotation, out stored) == true;
        var originalProject = rec.ProjectId;
        var templateProject = unfinished && cron.Metadata.Annotations!.TryGetValue(ProjectMoveFromAnnotation, out var from)
            ? (from.Length == 0 ? null : from) : rec.ProjectId;
        if (!unfinished && rec.ProjectId == projectId)
            return (await GetSessionAsync(owner, id, ct))!;
        var wasSuspended = unfinished ? stored == "true" : cron.Spec.Suspend == true;
        // Checked before anything changes, so a schedule too old to update stays as it is.
        ScheduledTemplateSecrets.Replace(cron.Spec.JobTemplate.Spec.Template.Spec, id, []);

        if (!unfinished)
        {
            // Suspended first: a run the controller started between the active-run check and the
            // template replacement would get the destination's files and file access with the
            // source's variables. The resourceVersion makes the patch fail on a concurrent change.
            var suspend = new V1Patch(JsonSerializer.Serialize(new {
                metadata = new { resourceVersion = cron.Metadata.ResourceVersion,
                    annotations = new Dictionary<string, string> { [ProjectMoveSuspendAnnotation] = wasSuspended ? "true" : "false",
                        [ProjectMoveFromAnnotation] = rec.ProjectId ?? "" } },
                spec = new { suspend = true } }), V1Patch.PatchType.MergePatch);
            await _k8s.BatchV1.PatchNamespacedCronJobAsync(suspend, name, _opts.Namespace, cancellationToken: ct);
        }
        if (rec.ProjectId != projectId)
        {
            try
            {
                await EndActiveRunsAsync(id, name, stopActiveRun, ct);
                if (stopActiveRun) await _browsers.StopAsync(id, ct);
                rec.ProjectId = projectId;
                // Only the owner moves a routine, never its agent, so what its parent had no longer matters.
                rec.McpCeilingJson = null;
                await EnsureNoSecretConflictAsync(owner, rec, ct);
                // Checked once more right before the record changes: a run admitted from the
                // controller's cache just before the suspension reached it is caught here.
                await EndActiveRunsAsync(id, name, stopActiveRun, ct);
                await _store.UpsertAsync(rec, ct);
            }
            catch
            {
                // The record has not changed in this attempt. If it still matches the template, the
                // schedule goes back to how the owner left it; otherwise (an earlier attempt stored
                // the destination) it stays suspended and visibly unfinished until a retry succeeds.
                if (templateProject == originalProject)
                    await RestoreScheduleAsync(rec.Id, wasSuspended);
                throw;
            }
        }
        // From here the record names the destination. A failure leaves the schedule suspended and
        // annotated: no run starts with a mixed template, the session reports ScheduleMoveUnfinished,
        // and a retry finishes the move.
        var mcpMark = await _store.GetRoutineMcpMarkAsync(id, ct);
        var (_, envNames, _) = await WriteSessionSecretsAsync(owner, rec.Id, ct);
        cron = await _k8s.BatchV1.ReadNamespacedCronJobAsync(name, _opts.Namespace, cancellationToken: ct);
        await WriteRoutineMcpAsync(owner, rec, cron.Spec.JobTemplate.Spec.Template.Spec, mcpMark, ct);
        var (container, env) = ScheduledTemplateSecrets.Replace(cron.Spec.JobTemplate.Spec.Template.Spec, id, envNames);
        var operations = new List<object> {
            new { op = "test", path = "/metadata/resourceVersion", value = cron.Metadata.ResourceVersion },
            new { op = "replace", path = $"/spec/jobTemplate/spec/template/spec/containers/{container}/env", value = env },
            new { op = "replace", path = "/spec/suspend", value = wasSuspended },
            new { op = "remove", path = AnnotationPath(ProjectMoveSuspendAnnotation) },
            new { op = "remove", path = AnnotationPath(ProjectMoveFromAnnotation) }
        };
        await _k8s.BatchV1.PatchNamespacedCronJobAsync(new V1Patch(KubernetesJson.Serialize(operations), V1Patch.PatchType.JsonPatch),
            name, _opts.Namespace, cancellationToken: ct);
        _log.LogInformation("Moved scheduled session {Id} to another project", rec.Id);
        return (await GetSessionAsync(owner, id, ct))!;
    }

    /// <summary>Refuses, or with <paramref name="stop"/> ends, the session's runs that have not
    /// finished, and returns once their pods are gone. A terminating pod still holds the source
    /// project's variables and a valid callback token, so "deleted" is not enough.</summary>
    private async Task EndActiveRunsAsync(string id, string cronName, bool stop, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromMinutes(2));
        try
        {
            while (true)
            {
                var jobs = (await _k8s.BatchV1.ListNamespacedJobAsync(_opts.Namespace, cancellationToken: deadline.Token)).Items
                    .Where(job => job.Metadata.OwnerReferences?.Any(r => r.Kind == "CronJob" && r.Name == cronName) == true
                        && job.Status?.Conditions?.Any(c => c.Type is "Complete" or "Failed" && c.Status == "True") != true)
                    .ToList();
                var pods = (await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace,
                    labelSelector: $"{SessionLabel}={id},{ComponentLabel}=agent", cancellationToken: deadline.Token)).Items
                    .Where(pod => pod.Metadata.DeletionTimestamp is not null || pod.Status?.Phase is not ("Succeeded" or "Failed"))
                    .ToList();
                if (jobs.Count == 0 && pods.Count == 0) return;
                if (!stop)
                    throw new ScheduledRunActiveException("A scheduled run is in progress. Wait for it to finish, or stop it and move.");
                foreach (var job in jobs.Where(j => j.Metadata.DeletionTimestamp is null))
                    await IgnoreMissingAsync(() => _k8s.BatchV1.DeleteNamespacedJobAsync(job.Metadata.Name, _opts.Namespace,
                        propagationPolicy: "Foreground", cancellationToken: deadline.Token));
                foreach (var pod in pods.Where(p => p.Metadata.DeletionTimestamp is null))
                    await IgnoreMissingAsync(() => _k8s.CoreV1.DeleteNamespacedPodAsync(pod.Metadata.Name, _opts.Namespace,
                        cancellationToken: deadline.Token));
                await Task.Delay(TimeSpan.FromMilliseconds(500), deadline.Token);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new InvalidOperationException("The stopped run is still terminating. Retry the move once it has stopped.");
        }
    }

    private static async Task IgnoreMissingAsync(Func<Task> delete)
    {
        try { await delete(); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            // Already gone is the outcome the caller wants; the next poll confirms it.
            return;
        }
    }

    private async Task RestoreScheduleAsync(string sessionId, bool suspended)
    {
        // Not the request's token: a cancelled request must not leave the schedule suspended.
        try
        {
            var restore = new V1Patch(JsonSerializer.Serialize(new {
                metadata = new { annotations = new Dictionary<string, string?> { [ProjectMoveSuspendAnnotation] = null, [ProjectMoveFromAnnotation] = null } },
                spec = new { suspend = suspended } }), V1Patch.PatchType.MergePatch);
            await _k8s.BatchV1.PatchNamespacedCronJobAsync(restore, $"session-{sessionId}", _opts.Namespace);
        }
        // Logged, not thrown: the caller is already rethrowing the failure that made it roll back,
        // and the annotations left behind report the move as unfinished.
        catch (Exception e) when (e is k8s.Autorest.HttpOperationException or HttpRequestException or OperationCanceledException)
        {
            _log.LogWarning(e, "Could not restore the schedule of session {Id} after a refused move", sessionId);
        }
    }

    /// <summary>
    /// Brings a scheduled session's template up to the names its variable copy holds now. The
    /// names are read off the copy at patch time, not taken from the caller: two syncs that write
    /// the copy in one order and patch in the other still leave the template matching the copy
    /// that was written last. A run already started keeps its pod; only later runs change, which
    /// is why this needs no pause, unlike a project move, which also changes file access.
    /// Returns false when nothing could be applied; the session then reports
    /// <c>ScheduleSecretsOutdated</c> until a later sync or apply-resources succeeds.
    /// </summary>
    private async Task<bool> RefreshScheduledSecretEnvAsync(string id, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            V1CronJob cron;
            try { cron = await _k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{id}", _opts.Namespace, cancellationToken: ct); }
            catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return false; }
            // An unfinished move writes the block itself when it completes; patching under it would
            // also bump the resourceVersion its own final patch is tested against.
            if (cron.Metadata.Annotations?.ContainsKey(ProjectMoveSuspendAnnotation) == true) return false;
            var spec = cron.Spec.JobTemplate.Spec.Template.Spec;
            var names = (await ReadSecretOrNullAsync(SessionSecretDeliveryFactory.EnvSecretName(id), ct))?.Data?.Keys
                .Order(StringComparer.Ordinal).ToList() ?? [];
            if (ScheduledTemplateSecrets.Names(spec) is null) return false;
            if (!ScheduledTemplateSecrets.Outdated(spec, names)) return true;
            var (container, env) = ScheduledTemplateSecrets.Replace(spec, id, names);
            var operations = new List<object> {
                new { op = "test", path = "/metadata/resourceVersion", value = cron.Metadata.ResourceVersion },
                new { op = "replace", path = $"/spec/jobTemplate/spec/template/spec/containers/{container}/env", value = env }
            };
            try
            {
                await _k8s.BatchV1.PatchNamespacedCronJobAsync(new V1Patch(KubernetesJson.Serialize(operations), V1Patch.PatchType.JsonPatch),
                    cron.Metadata.Name, _opts.Namespace, cancellationToken: ct);
                _log.LogInformation("Updated the secret variables of schedule {Name}", cron.Metadata.Name);
                return true;
            }
            // A failed "test" is 422 on the API server; a concurrent writer is 409. Either way the
            // CronJob changed underneath: read it again.
            catch (k8s.Autorest.HttpOperationException e) when ((int)e.Response.StatusCode is 409 or 422 && attempt < 3)
            {
                continue;
            }
        }
    }

    private async Task<bool> RepositorySettingsOffUnlessChosenAsync(CancellationToken ct) =>
        _defaults is not null && (await _defaults.ReadAsync(ct)).RepositorySettings == RepositorySettingsDefault.OffUnlessChosen;

    /// <summary>However the session was created: an agent must not be the one that brings the settings in.</summary>
    private async Task<(bool? Value, string? Reason)> RepositorySettingsForAsync(string owner, CreateSessionRequest req, List<RepoRef> repos, CancellationToken ct)
    {
        if (req.ParentSessionId is not { Length: > 0 } id || await _store.GetByIdAsync(id, ct) is not { } parent || parent.Owner != owner)
            // Without a repository there is nothing to decide yet.
            return req.RepositorySettings is null && repos.Count > 0 && await RepositorySettingsOffUnlessChosenAsync(ct)
                ? (false, "The repository's own agent settings are left out, because this AgentHub leaves them out unless somebody chooses to use them.")
                : (req.RepositorySettings, null);
        var choices = _settingsChoices is null ? new Dictionary<string, bool>() : await _settingsChoices.ListAsync(owner, ct);
        return ChildRepositorySettings.Decide(parent.RepositorySettings, ParseRepos(parent), repos, req.RepositorySettings, choices);
    }

    /// <summary>
    /// Writes a scheduled session's new task (#724) or browser setting into its CronJob template. A variable's
    /// position is read from the template and pinned by its resourceVersion, so a secret sync that
    /// rewrote the variable block in between cannot make this replace another variable; the patch
    /// is then read and tried again, like <see cref="RefreshScheduledSecretEnvAsync"/>.
    /// </summary>
    private async Task PatchScheduledTemplateAsync(SessionRecord record, string? prompt, bool? browser, bool? repositorySettings, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            V1CronJob cron;
            try { cron = await _k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{record.Id}", _opts.Namespace, cancellationToken: ct); }
            catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound)
            { throw new InvalidOperationException("The schedule of this session is missing. Recreate the session to change it."); }
            var operations = new List<object> {
                new { op = "test", path = "/metadata/resourceVersion", value = cron.Metadata.ResourceVersion }
            };
            var spec = cron.Spec.JobTemplate.Spec.Template.Spec;
            // "add" rather than "replace": an empty value can be left out of the stored object,
            // and "replace" fails on a member that is not there.
            if (prompt is not null) operations.Add(new { op = "add", path = ScheduledTemplatePrompt.ValuePath(spec), value = prompt });
            if (repositorySettings is { } use) operations.Add(AgentPodSpecFactory.RepositorySettingsOperation(spec, use));
            if (browser is { } on) operations.AddRange(ScheduledTemplateBrowser.Operations(spec, on));
            if (record.EffortEdited) operations.AddRange(ScheduledTemplateUpdate.EffortOperations(spec, record.ModelEffort));
            if (record.UploadSitesEdited)
            {
                const string path = "/spec/jobTemplate/spec/template/metadata/annotations";
                if (cron.Spec.JobTemplate.Spec.Template.Metadata is null)
                    operations.Add(new { op = "add", path = "/spec/jobTemplate/spec/template/metadata", value = new { } });
                if (cron.Spec.JobTemplate.Spec.Template.Metadata?.Annotations is null)
                    operations.Add(new { op = "add", path, value = new Dictionary<string, string>() });
                operations.Add(new { op = "add", path = path + "/" + RoutineUploadPolicy.Annotation,
                    value = string.Join(",", record.RoutineUploadSites.Values) });
            }
            // An older runtime does not name its run, so the hub would refuse it the browser (BrowserRequestAuthorizer).
            // It also does not know how to leave a repository's settings out, and would start with them.
            var runtime = AgentPodSpecFactory.RuntimeImage(record.Agent, ConfiguredRuntimeImages);
            if (string.IsNullOrWhiteSpace(record.Image))
            {
                if (record.EffortEdited || browser == true || repositorySettings == false || (record.UploadSitesEdited && record.RoutineUploadSites.Count > 0))
                    operations.AddRange(ScheduledTemplateUpdate.ImageOperations(spec, runtime));
            }
            // An image of its own stays. The runtime that the pod copies into it is the hub's.
            else if (record.EffortEdited || repositorySettings == false) operations.AddRange(ScheduledTemplateUpdate.CopiedRuntimeOperations(spec, runtime));
            // A template of an older hub does not name its runs, and the runtime's answer would be ignored. The browser's
            // operations bring the same variables.
            if ((record.EffortEdited || repositorySettings == false) && browser is null) operations.AddRange(ScheduledTemplateUpdate.Operations(spec));
            try
            {
                await _k8s.BatchV1.PatchNamespacedCronJobAsync(new V1Patch(KubernetesJson.Serialize(operations), V1Patch.PatchType.JsonPatch),
                    cron.Metadata.Name, _opts.Namespace, cancellationToken: ct);
                _log.LogInformation("Updated the task or a setting of schedule {Name}", cron.Metadata.Name);
                return;
            }
            catch (k8s.Autorest.HttpOperationException e) when ((int)e.Response.StatusCode is 409 or 422 && attempt < 3)
            {
                continue;
            }
            // Nothing has been stored yet, so the owner can simply try again; a 500 would read as
            // a fault of the hub.
            catch (k8s.Autorest.HttpOperationException e) when ((int)e.Response.StatusCode is >= 400 and < 500)
            {
                throw new InvalidOperationException("The cluster refused to update this schedule. Nothing was changed; try again.", e);
            }
        }
    }

    private async Task TryRefreshScheduledSecretEnvAsync(string id, CancellationToken ct)
    {
        // Not thrown: the store or project change the owner made has happened, and failing it over
        // one schedule would hide that. The read-time comparison reports the drift instead.
        try { await RefreshScheduledSecretEnvAsync(id, ct); }
        catch (Exception e) when (e is k8s.Autorest.HttpOperationException or HttpRequestException)
        {
            _log.LogWarning("Could not update the secret variables of a scheduled session ({Failure})", FailureKind(e));
        }
    }

    private async Task<SessionInfo> UpdateSessionCoreAsync(string owner, string id, UpdateSessionRequest req, CancellationToken ct)
    {
        var rec = await _store.GetAsync(owner, id, ct)
            ?? throw new KeyNotFoundException($"Session {id} not found.");
        // Compare under the lifecycle lock before a combined edit can change the template or other settings.
        if (req.Prompt is not null && req.ExpectedPrompt is { } expected && expected != (rec.Prompt ?? ""))
            throw new TaskChangedException();
        RefusePendingReplacement(rec);
        if (req.ProjectIdSpecified && req.ProjectId != rec.ProjectId) {
            var projectPod = await TryReadPodAsync($"session-{id}", ct);
            if (rec.Mode == SessionMode.Scheduled)
                throw new InvalidOperationException("Move a scheduled session with the project move, which also replaces its schedule's template.");
            if (rec.Status is "Running" or "Pending" or "Scheduled" || projectPod?.Status?.Phase is "Running" or "Pending")
                throw new InvalidOperationException("Pause the session before moving it to another project. Resume afterwards to apply the new project secrets and settings.");
        }
        SessionUpdateValidator.Validate(rec, req);
        // Turning off always withdraws permission. An edited list must be based on the
        // current one so a stale tab cannot silently put a removed website back.
        var editedSites = req.ScheduledBrowser == false ? null : req.RoutineUploadSites;
        if (editedSites is not null && req.OwnerMoves &&
            (req.ExpectedRoutineUploadSites is not { } opened || !rec.RoutineUploadSites.Keys.ToHashSet().SetEquals(opened)))
            throw new UploadSitesChangedException(rec.RoutineUploadSites.Keys.Order().ToArray());
        var uploadSites = RoutineUploadPolicy.Edit(rec.RoutineUploadSites, editedSites,
            req.OwnerMoves, rec.Mode, req.ScheduledBrowser ?? rec.ScheduledBrowser);
        if (req.AutoUpdateRuntimeImagesSpecified) rec.AutoUpdateRuntimeImages = req.AutoUpdateRuntimeImages;
        if (req.Agent is { } requestedAgent)
            await EnsureAgentAllowedAsync(requestedAgent, ct);

        if (!string.IsNullOrWhiteSpace(req.Title))
            rec.Title = req.Title.Trim();
        // null = unchanged; an empty string clears the description.
        if (req.Description is not null)
            rec.Description = SessionDescription.Normalize(req.Description);
        // Same convention: null leaves the prompt alone, an empty string removes it. Normalize
        // applies the create-side cap, so an oversized prompt is a 400 here and not a pod spec
        // the API server refuses on the next resume.
        if (req.SystemPrompt is not null)
            rec.SystemPrompt = SessionSystemPrompt.Normalize(req.SystemPrompt);
        if (req.Image is not null)
        {
            // Empty string resets to the default agent image.
            var image = string.IsNullOrWhiteSpace(req.Image) ? null : req.Image.Trim();
            if (image is not null)
            {
                if (!_opts.AllowCustomImage)
                    throw new ArgumentException("Custom images are disabled on this instance.");
                if (image.Length > 300 || !System.Text.RegularExpressions.Regex.IsMatch(image, "^[A-Za-z0-9._/:@-]+$"))
                    throw new ArgumentException("Invalid image reference.");
            }
            rec.Image = image;
        }
        if (req.CommitTrailer is bool trailer) rec.CommitTrailer = trailer;
        if (req.RunAsRoot is { } asRoot)
        {
            if (asRoot && !_opts.AllowRootSessions)
                throw new ArgumentException("Root sessions are disabled on this instance.");
            rec.RunAsRoot = asRoot;
        }
        // Unlike the fields around it this needs no respawn: the permission endpoint reads
        // the flag off the record on every request, so it applies to the live session.
        if (req.AutoApprove is { } autoApprove) rec.AutoApprove = autoApprove;
        // Only a changed value is checked: the edit dialog sends the stored one back with every
        // edit, and a session stored before the bounds existed must stay editable. Its pod is
        // started with the clamped value anyway (SpawnAsync).
        (rec.Cpu, rec.CpuLimit) = SessionResources.ForUpdate(rec.Cpu, rec.CpuLimit, req.Cpu, req.CpuLimit, ResourceBounds.Cpu(_opts));
        (rec.Memory, rec.MemoryLimit) = SessionResources.ForUpdate(rec.Memory, rec.MemoryLimit, req.Memory, req.MemoryLimit, ResourceBounds.Memory(_opts));
        if (req.Repos is not null)
        {
            var repos = req.Repos.Where(r => !string.IsNullOrWhiteSpace(r.Url)).ToList();
            // Same checks as on create: an edited list takes effect on the next start, so an
            // unconnected provider or an SSH URL without a known_hosts entry would otherwise turn
            // a working session into one that fails to come back.
            SessionRepos.Validate(repos);
            await ValidateRepoCredentialsAsync(owner, repos, ct);
            // The first repository of a session that was created without one: as at a creation, nobody has decided yet.
            if (rec.RepositorySettings is null && req.RepositorySettings is null && repos.Count > 0 && ParseRepos(rec).Count == 0
                && await RepositorySettingsOffUnlessChosenAsync(ct)) rec.RepositorySettings = false;
            rec.ReposJson = SerializeRepos(repos);
            rec.RepoUrl = repos.FirstOrDefault()?.Url;
        }
        // Validate project before mutating ephemerals / MCP secret.
        if (req.ProjectIdSpecified)
        {
            if (req.ProjectId != rec.ProjectId)
            {
                await ValidateProjectAsync(owner, req.ProjectId, ct);
                if (req.OwnerMoves) rec.McpCeilingJson = null;
            }
            rec.ProjectId = req.ProjectId;
        }
        var mcpDirty = false;
        if (req.McpConfigJson is not null)
        {
            // Empty string clears inline MCP config; catalog ids are unchanged unless also sent.
            rec.McpConfigJson = string.IsNullOrWhiteSpace(req.McpConfigJson) ? null : req.McpConfigJson;
            mcpDirty = true;
        }
        if (req.McpServerIds is not null)
            mcpDirty = true;
        // null = leave session ephemerals alone; non-null replaces the full set (empty clears).
        // Validate/prepare first; mutate the store only after assemble succeeds.
        IReadOnlyList<(EphemeralApiSource Source, string ConfigJson, string? SecretJson)>? preparedEphemeral = null;
        if (req.EphemeralApiSources is not null)
        {
            preparedEphemeral = PrepareEphemeralSources(req.EphemeralApiSources);
            mcpDirty = true;
        }
        IReadOnlyList<EphemeralApiMcpEntry>? ephemeralSnapshot = null;
        if (mcpDirty)
        {
            // Strict resolve + assemble with the *proposed* ephemeral set before any
            // DeleteBySession so a bad catalog id / inline shape cannot wipe sources.
            var idsToResolve = req.McpServerIds ?? ParseMcpServerIds(rec);
            var gateway = new McpGatewayAssembleOptions
            {
                BaseUrl = _mcpGatewayBaseUrl,
                SessionId = rec.Id,
                IssueToken = mcpServerId => _mcpGatewayTokens.Issue(rec.Id, mcpServerId, owner),
                IssueEphemeralToken = name => _mcpGatewayTokens.IssueEphemeral(rec.Id, name, owner)
            };
            var ephemeral = preparedEphemeral is not null
                ? ToEphemeralEntries(owner, rec.Id, preparedEphemeral)
                : await _ephemeralApiMcps.ListBySessionAsync(rec.Id, ct);
            var servers = await _library.ResolveMcpServersAsync(owner, idsToResolve, strict: true, ct);
            var ids = servers.Select(s => s.Id).ToList();
            var sharingPolicy = _mcpPolicies is null ? null : await _mcpPolicies.GetMcpPolicyAsync(rec.Id, ct);
            // The project's servers join the config, not the session's own selection.
            var withProject = await WithProjectMcpServersAsync(owner, rec, servers, ephemeral, ct);
            var effective = McpConfigAssembler.Merge(rec.McpConfigJson, withProject, gateway, ephemeral, sharingPolicy?.BlockedServers);
            if (req.McpServerIds is not null)
                rec.McpServerIdsJson = ids.Count == 0 ? null : JsonSerializer.Serialize(ids);

            if (preparedEphemeral is not null)
            {
                ephemeralSnapshot = await _ephemeralApiMcps.ListBySessionAsync(rec.Id, ct);
                await ReplaceEphemeralSourcesAsync(owner, rec.Id, preparedEphemeral, ct);
            }

            try
            {
                if (effective is not null)
                    await CreateMcpSecretAsync(owner, id, effective, ct);
                else
                    try { await _k8s.CoreV1.DeleteNamespacedSecretAsync($"mcp-{id}", _opts.Namespace, cancellationToken: ct); } catch { }
            }
            catch
            {
                if (ephemeralSnapshot is not null)
                    await RestoreEphemeralSnapshotAsync(ephemeralSnapshot, ct);
                throw;
            }
        }
        var previousAgent = rec.Agent;
        var previousModel = (rec.AuthMode, rec.CredentialId, rec.ModelName);
        if (req.Agent is { } agent)
            rec.Agent = agent;
        if (req.AuthMode is { } authMode)
            rec.AuthMode = authMode;
        if (rec.Agent == AgentKind.OpenClaw && rec.AuthMode == AgentAuthMode.ApiKey)
        {
            if (req.OpenClawApiKeySource is { } source)
                rec.OpenClawApiKeySource = source;
        }
        else if (req.Agent is not null || req.AuthMode is not null)
        {
            rec.OpenClawApiKeySource = null;
        }
        // SessionUpdateValidator has already checked the merged values; this applies them, and
        // drops both when the session leaves CustomEndpoint.
        (rec.ModelEndpointUrl, rec.ModelName) = SessionUpdateValidator.ModelEndpointAfterUpdate(rec, req);
        // An account is bound to one provider: a change of agent drops the pin unless the
        // request names an account of the new agent in the same breath.
        if (req.CredentialId is not null)
            rec.CredentialId = await ValidateCredentialIdAsync(owner, rec.Agent, rec.AuthMode, req.CredentialId, ct, unchanged: req.CredentialId == rec.CredentialId);
        else if (rec.Agent != previousAgent || !AgentConfiguration.UsesProviderAccount(rec.AuthMode))
            rec.CredentialId = null;
        if (req.ModelEffort is not null)
        {
            if (rec.Mode != SessionMode.Scheduled)
                throw new ArgumentException("Use the model picker to change a session's thinking level.");
            var level = req.ModelEffort == "" ? null : req.ModelEffort;
            await ValidateStartEffortAsync(owner, rec.Agent, rec.AuthMode, rec.ResolvedCredentialId ?? rec.CredentialId, rec.ModelName, level, ct);
            rec.EffortEdited = rec.ModelEffort != level;
            rec.ModelEffort = level;
        }
        else if (previousAgent != rec.Agent || previousModel != (rec.AuthMode, rec.CredentialId, rec.ModelName))
        {
            rec.EffortEdited = true;
            rec.ModelEffort = null;
        }
        if (req.GitPatIds is not null)
            rec.GitPatIdsJson = GitPatSelection.Serialize(await ValidateGitPatIdsAsync(owner, req.GitPatIds, ct));
        // Checked against the project the session is in after this update, so moving a session and
        // narrowing its secrets in one request is judged by the project it ends up in.
        if (req.SecretIds is not null && !req.SecretIds.Contains(SessionSecretSelection.FollowProject)
            && SessionSecretSelection.Parse(rec.SecretCeilingJson) is { } selectionCeiling
            && req.SecretIds.Any(s => !selectionCeiling.Contains(s)))
            throw new CredentialScopeException(CredentialScopeException.SecretNotAllowed);
        if (req.SecretIds is not null)
            rec.SecretIdsJson = SessionSecretSelection.Serialize(
                await ValidateSecretIdsAsync(owner, rec.ProjectId, req.SecretIds, ct));
        rec.SecretGrantIdsJson = await RequestedSecretGrantsAsync(owner, rec, req, ct);
        if (req.SecretIds is not null || req.SecretGrants is not null || req.ProjectIdSpecified)
            await EnsureNoSecretConflictAsync(owner, rec, ct);
        if (req.Policy is { } policy)
        {
            rec.AgentPolicyJson = SerializePolicy(policy);
            rec.AllowedToolsJson = SerializeAllowedTools(policy.AllowedTools);
        }
        if (req.AutoDeleteAfterSeconds is not null || req.AutoDeleteFrom is not null)
            (rec.AutoDeleteAfterSeconds, rec.AutoDeleteFrom) =
                SessionExpiry.ForUpdate(rec, req.AutoDeleteAfterSeconds, req.AutoDeleteFrom);
        // Read off the record when a limit is reported, so it applies to the live session.
        if (req.AccountFailover is not null)
            rec.AccountFailover = AccountFailoverMode.Normalize(req.AccountFailover);

        // Before the schedule: a template the task cannot be written into refuses the whole edit
        // while nothing has changed yet.
        var newTask = req.Prompt is not null && req.Prompt != rec.Prompt ? req.Prompt : null;
        var newBrowser = req.ScheduledBrowser is { } wanted && wanted != rec.ScheduledBrowser ? req.ScheduledBrowser : null;
        rec.UploadSitesEdited = editedSites is not null || newBrowser == false;
        rec.RoutineUploadSites = uploadSites;
        // Only a routine has a template; any other session reads the record at its next start.
        var newSettings = req.RepositorySettings is { } use && use != rec.RepositorySettings ? req.RepositorySettings : null;
        var templateSettings = rec.Mode == SessionMode.Scheduled ? newSettings : null;
        if (newTask is not null || newBrowser is not null || templateSettings is not null || rec.UploadSitesEdited || (rec.Mode == SessionMode.Scheduled && rec.EffortEdited))
        {
            await PatchScheduledTemplateAsync(rec, newTask, newBrowser, templateSettings, ct);
            rec.Prompt = newTask ?? rec.Prompt;
            rec.ScheduledBrowser = newBrowser ?? rec.ScheduledBrowser;
        }

        rec.RepositorySettings = newSettings ?? rec.RepositorySettings;

        if (req.Schedule is not null || req.TimeZone is not null)
        {
            var schedule = SessionSchedule.Normalize(rec.Mode, req.Schedule ?? rec.Schedule)!;
            var timeZone = req.TimeZone ?? rec.TimeZone;
            // Patch the parent only: replacing a CronJob or its children could stop an active run
            // and lose its history. Persist only after the API server accepts the new schedule.
            var patch = new V1Patch(JsonSerializer.Serialize(new { spec = new { schedule, timeZone } }),
                V1Patch.PatchType.MergePatch);
            await _k8s.BatchV1.PatchNamespacedCronJobAsync(patch, $"session-{id}", _opts.Namespace, cancellationToken: ct);
            rec.Schedule = schedule;
            rec.TimeZone = timeZone;
        }

        try
        {
            await _store.UpsertSelectingAsync(rec, req.SecretIds is null ? [] : SessionSecretSelection.Parse(rec.SecretIdsJson) ?? [], ct);
        }
        catch
        {
            if (ephemeralSnapshot is not null)
                await RestoreEphemeralSnapshotAsync(ephemeralSnapshot, ct);
            throw;
        }
        // By a write of its own: the record's Upsert leaves grants alone.
        if (req.SecretGrants is not null || req.SecretGrantIds is not null)
        {
            var stored = await ChangeSecretGrantsAsync(owner, id, async record =>
            {
                record.SecretGrantIdsJson = await RequestedSecretGrantsAsync(owner, record, req, ct);
                return true;
            }, ct) ?? throw new KeyNotFoundException($"Session {id} not found.");
            rec.SecretGrantIdsJson = stored.SecretGrantIdsJson;
        }
        _log.LogInformation("Updated session {Id} settings", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id));
        // Files follow at once in a running session; variables are fixed when its container starts.
        if (req.SecretIds is not null || req.SecretGrants is not null || req.SecretGrantIds is not null || req.ProjectIdSpecified)
            await SyncSessionSecretsAsync(owner, ct);

        var pod = await TryReadPodAsync($"session-{id}", ct);
        await ObserveFailureAsync(rec, pod, ct);
        return await ToInfoAsync(rec, EffectivePhase(rec, pod), pod?.Status?.PodIP,
            await _browsers.GetSummaryAsync(id, ct), ct) with { ResourcesPendingRestart = ResourcesPendingRestart(rec, pod), RepositorySettingsPendingRestart = RepositorySettingsState.PendingRestart(rec, pod),
                RepositorySettingsUnanswered = RepositorySettingsState.Unanswered(rec, pod, DateTime.UtcNow),
                SecretsPendingRestart = await SecretsPendingRestartAsync(id, pod, ct) };
    }

    /// <summary>The record's grants as the request leaves them.</summary>
    private async Task<string?> RequestedSecretGrantsAsync(string owner, SessionRecord record, UpdateSessionRequest req, CancellationToken ct)
    {
        var grants = SessionSecretGrants.Parse(record.SecretGrantIdsJson);
        // Keep the older revoke-only field for clients that have not adopted grant metadata.
        // New grant writes below still enforce the immutable ceiling.
        if (req.SecretGrantIds is not null) grants = grants.Where(g => req.SecretGrantIds.Contains(g.SecretId)).ToList();
        if (req.SecretGrants is not null)
            grants = await ValidateSecretGrantsAsync(owner, req.SecretGrants,
                SessionSecretSelection.Parse(record.SecretCeilingJson), grants, ct);
        return req.SecretGrantIds is null && req.SecretGrants is null ? record.SecretGrantIdsJson : SessionSecretGrants.Serialize(grants);
    }

    /// <summary>
    /// The session's credential store and per-host authors: connected-provider lines for the
    /// repositories it names, then the stored PATs its selection keeps (one per host). Null when
    /// there is nothing to write. Shared by the spawn and the switch of a running session, so the
    /// pod gets the same content either way.
    /// </summary>
    private async Task<SessionGitCredentials?> BuildGitCredentialsAsync(string owner, SessionRecord rec,
        IReadOnlyList<RepoRef> repos, CancellationToken ct)
    {
        var oauthStore = await _gitAuth.BuildCredentialStoreAsync(owner, repos, ct);
        var manualCredentials = (await ReadSecretOrNullAsync(CredsSecretName(owner), ct))?.Data;
        var selectedPats = GitPatSelection.Apply(
            GitPatStore.Read(manualCredentials), GitPatSelection.Parse(rec.GitPatIdsJson));
        var store = ManualGitCredentials.ComposeStore(oauthStore, ManualGitCredentials.Lines(selectedPats));
        return store is null ? null : new SessionGitCredentials(store, ManualGitCredentials.Authors(selectedPats, oauthStore));
    }

    private V1Secret GitCredentialsSecret(string owner, string sessionId, SessionGitCredentials git) => new()
    {
        Metadata = new V1ObjectMeta
        {
            Name = $"gitcreds-{sessionId}", NamespaceProperty = _opts.Namespace,
            Labels = new Dictionary<string, string> { [OwnerLabel] = Sanitize(owner), [SessionLabel] = sessionId }
        },
        Type = "Opaque",
        Data = new Dictionary<string, byte[]>
        {
            ["credentials"] = Encoding.UTF8.GetBytes(git.Store),
            ["authors"] = JsonSerializer.SerializeToUtf8Bytes(git.Authors, SessionGitCredentials.Json)
        }
    };

    private async Task SpawnAsync(string owner, SessionRecord rec, CreateSessionRequest req, bool resume, CancellationToken ct, ProviderSwitchRequest? replacement = null, bool refuseWithoutLogin = false, bool requireArchive = false)
    {
        // Resolved fresh on every (re)start so catalog entries stay live:
        // an updated shared server lands in the pod on the next resume, and
        // entries that are no longer accessible (revoked share, lapsed license)
        // silently drop out. Own entries always survive.
        var effectiveMcp = await BuildEffectiveMcpConfigAsync(owner, rec, ct);
        // A routine's template is made once and decides whether its runs mount the configuration at all. With no place
        // for it now, servers its project gets later would never reach it.
        if (rec.Mode == SessionMode.Scheduled) effectiveMcp ??= EmptyMcpConfig;
        req = req with { McpConfigJson = effectiveMcp };
        // A session stored before the bounds existed (or before an operator moved them) keeps its
        // record; its pod asks for the nearest value inside them. Rewriting the record would
        // change what the owner set without telling them; this only changes what the node reserves.
        var effective = EffectiveResources(req.Cpu, req.CpuLimit, req.Memory, req.MemoryLimit);
        if (effective.CpuRequest != req.Cpu || effective.MemoryRequest != req.Memory
            || (req.CpuLimit is not null && effective.CpuLimit != req.CpuLimit.Trim())
            || (req.MemoryLimit is not null && effective.MemoryLimit != req.MemoryLimit.Trim()))
        {
            // The stored values are the owner's text and stay out of the log; which one was moved,
            // and the configured bounds, are enough to find the session and explain its pod.
            var cpuMoved = effective.CpuRequest != req.Cpu || (req.CpuLimit is not null && effective.CpuLimit != req.CpuLimit.Trim());
            var memoryMoved = effective.MemoryRequest != req.Memory || (req.MemoryLimit is not null && effective.MemoryLimit != req.MemoryLimit.Trim());
            var moved = cpuMoved && memoryMoved ? "cpu and memory" : cpuMoved ? "cpu" : "memory";
            _log.LogWarning("Session {Id} has a stored {Resources} request or limit outside {MinCpu}-{CpuCeiling} cpu / {MinMemory}-{MemoryCeiling} memory; its pod starts with the nearest bound",
                rec.Id, moved, _opts.MinCpu, ResourceBounds.Cpu(_opts).Ceiling, _opts.MinMemory, ResourceBounds.Memory(_opts).Ceiling);
        }
        // The pod factory reads the limits off the request, so they are always set from here on.
        req = req with { Cpu = effective.CpuRequest, Memory = effective.MemoryRequest,
            CpuLimit = effective.CpuLimit, MemoryLimit = effective.MemoryLimit };

        var context = await BuildPodContextAsync(owner, rec, resume, hasGitCredentials: false, ct);
        if (replacement is not null) context = context with { ProviderSwitchRequestId = replacement.RequestId.ToString("D"), InitialPromptOverride = replacement.Handover };
        var preparation = await AgentSessionResourceOrchestrator.PrepareAsync(
            rec,
            context,
            async (diagnostic, resourceCt) =>
            {
                // For a routine that exists: failed, it could not be given its schedule any more.
                if (refuseWithoutLogin) throw new InvalidOperationException(SessionStartupFailure.Redact(diagnostic.Replace("[agent] ", "")));
                rec.Status = "Failed";
                rec.FailureReason = SessionStartupFailure.Redact(diagnostic);
                await StoreChangeAsync(rec, resourceCt, nameof(SessionRecord.Status), nameof(SessionRecord.FailureReason));
                await _store.SetScrollbackAsync(rec.Id, rec.FailureReason, resourceCt);
                _log.LogWarning("Session {Id} failed credential preflight for {Agent}/{AuthMode}",
                    rec.Id, rec.Agent, rec.AuthMode);
            },
            async resourceCt =>
            {
                if (effectiveMcp is not null)
                    await CreateMcpSecretAsync(owner, rec.Id, effectiveMcp, resourceCt);
                else
                    try { await _k8s.CoreV1.DeleteNamespacedSecretAsync($"mcp-{rec.Id}", _opts.Namespace, cancellationToken: resourceCt); } catch { }

                // Connected Git-provider credentials are session-scoped and must only be
                // materialized after credential preflight succeeds.
                //
                // Manually stored PATs join the same store. They used to be installed in the pod as
                // a global credential helper, which offered the token to any host that answered
                // 401; a store entry is bound to one host. It also means the raw token no longer
                // has to be projected into the pod at all — see ManualGitCredentials.
                //
                // Which PATs is read from the record, not the request: a resume rebuilds the
                // request from the record anyway, and one source means a resumed session cannot
                // come back with a different selection than it was created with.
                var git = await BuildGitCredentialsAsync(owner, rec, NormalizeRepos(req), resourceCt);
                if (git is null) return false;
                await UpsertSecretAsync(GitCredentialsSecret(owner, rec.Id, git), resourceCt);
                return true;
            },
            ct);
        if (!preparation.ShouldSpawn) return;

        var (_, envNames, envVersion) = await WriteSessionSecretsAsync(owner, rec.Id, ct);
        context = context with { HasGitCredentials = preparation.HasGitCredentials,
            HasSessionSecrets = true, SecretEnvNames = envNames };
        context = context with { Workspace = _workspaceVolumes is null ? null : await _workspaceVolumes.EnsureAsync(rec, ct) };
        if (!rec.WorkspacePersistent && rec.ExecutionGeneration > 0)
        {
            var checkpoint = replacement?.Repositories ?? (_providerSwitches is null ? null
                : await _providerSwitches.RepositoryCheckpointAsync(owner, rec.Id, rec.ExecutionGeneration, ct));
            if (checkpoint is null) throw new ProviderReplacementRefusedException("The execution's repository checkpoint is missing; code restoration is held.");
            checkpoint.Validate();
            context = context with { RepositoryCheckpoint = checkpoint };
        }
        if (rec.ModelEffort is not null && _switchCatalogs is not null)
        {
            var storedCatalog = await _switchCatalogs.GetAsync(ModelCatalogKey.ForSession(rec), ct);
            context = context with { EffortDropped = ModelSwitchPolicy.DropEffort(rec, storedCatalog, DateTimeOffset.UtcNow) };
        }
        var podSpec = AgentPodSpecFactory.Build(rec, req, context);
        if (requireArchive)
        {
            if (string.IsNullOrEmpty(context.StateGetUrl)) throw new InvalidOperationException("The saved conversation is missing.");
            podSpec.Containers.Single(c => c.Name == "agent").Env.Single(e => e.Name == "AGENTHUB_REQUIRE_NATIVE_RESUME").Value = "1";
        }

        if (rec.Mode == SessionMode.Scheduled)
        {
            var schedule = new V1CronJob
            {
                Metadata = Meta($"session-{rec.Id}", owner, rec.Id, "cronjob", rec.Title),
                Spec = new V1CronJobSpec
                {
                    Schedule = rec.Schedule ?? throw new ArgumentException("Schedule is missing."),
                    TimeZone = rec.TimeZone,
                    ConcurrencyPolicy = "Forbid",
                    SuccessfulJobsHistoryLimit = 3, FailedJobsHistoryLimit = 3,
                    JobTemplate = new V1JobTemplateSpec
                    {
                        Spec = new V1JobSpec
                        {
                            BackoffLimit = 0, ActiveDeadlineSeconds = 60 * 60 * 6,
                            Template = new V1PodTemplateSpec
                            {
                                Metadata = Meta($"session-{rec.Id}", owner, rec.Id, "agent", rec.Title),
                                Spec = podSpec
                            }
                        }
                    }
                }
            };
            if (rec.RoutineUploadSites.Count > 0)
                (schedule.Spec.JobTemplate.Spec.Template.Metadata.Annotations ??= new Dictionary<string, string>())
                    [RoutineUploadPolicy.Annotation] = string.Join(",", rec.RoutineUploadSites.Values);
            var start = Guid.NewGuid().ToString("n");
            (schedule.Metadata.Annotations ??= new Dictionary<string, string>())[StartAnnotation] = start;
            await CreateMarkedAsync(owner, rec.Id, token => _k8s.BatchV1.CreateNamespacedCronJobAsync(schedule, _opts.Namespace, cancellationToken: token),
                created => _k8s.BatchV1.DeleteNamespacedCronJobAsync(created.Metadata.Name, _opts.Namespace, OnlyThis(created.Metadata.Uid), propagationPolicy: "Background"), ct,
                async token =>
                {
                    try
                    {
                        var there = await _k8s.BatchV1.ReadNamespacedCronJobAsync(schedule.Metadata.Name, _opts.Namespace, cancellationToken: token);
                        return there.Metadata.Annotations?.TryGetValue(StartAnnotation, out var by) == true && by == start ? there : null;
                    }
                    catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return null; }
                });
        }
        else
        {
            try
            {
                var meta = Meta($"session-{rec.Id}", owner, rec.Id, "agent", rec.Title);
                if (replacement is not null)
                {
                    (meta.Annotations ??= new Dictionary<string, string>())[ReplacementAnnotation] = replacement.RequestId.ToString("D");
                    meta.Annotations[ExecutionAnnotation] = rec.ExecutionGeneration.ToString(System.Globalization.CultureInfo.InvariantCulture);
                }
                if (envVersion is not null)
                    (meta.Annotations ??= new Dictionary<string, string>())[SecretEnvVersionAnnotation] = envVersion;
                var start = Guid.NewGuid().ToString("n");
                (meta.Annotations ??= new Dictionary<string, string>())[StartAnnotation] = start;
                podSpec.Containers.First(c => c.Name == "agent").Env.Add(new V1EnvVar { Name = "AGENTHUB_MODEL_LAUNCH", Value = start });
                await _store.BeginModelLaunchAsync(rec.Id, rec.CallbackToken, start, ct,
                    first: !resume && replacement is null && rec.ExecutionGeneration == 0);
                await CreateMarkedAsync(owner, rec.Id, token => _k8s.CoreV1.CreateNamespacedPodAsync(new V1Pod { Metadata = meta, Spec = podSpec },
                        _opts.Namespace, cancellationToken: token),
                    created => _k8s.CoreV1.DeleteNamespacedPodAsync(created.Metadata.Name, _opts.Namespace, OnlyThis(created.Metadata.Uid)), ct,
                    async token => await TryReadPodAsync(meta.Name, token) is { } there && there.Metadata.Annotations?.TryGetValue(StartAnnotation, out var by) == true && by == start
                        ? there : null);
            }
            catch (k8s.Autorest.HttpOperationException ex) when (!resume && replacement is null &&
                (int)ex.Response.StatusCode is 400 or 403 or 422 or 429)
            {
                // A definite refusal of this creation is different from a lost reply.
                if (podSpec.Containers.Single(c => c.Name == "agent").Env.FirstOrDefault(e => e.Name == "AGENTHUB_MODEL_LAUNCH")?.Value is { } launch)
                    await _store.NoteUnstartedAsync(rec.Id, launch, ct);
                throw;
            }
            // Everybody else settles a refusal like any other start without a pod. A provider switch looks for its pod next.
            catch (k8s.Autorest.HttpOperationException ex) when (replacement is not null && (int)ex.Response.StatusCode is (400 or 403 or 422))
            {
                await EnsureLockKeptAsync(rec.Id, ct);
                rec.FailureReason = SessionStartupFailure.Admission(ex.Response.Content, (int)ex.Response.StatusCode).Message;
                rec.Status = SessionStatus.Failed;
                await _store.SetFailureReasonAsync(rec.Id, rec.FailureReason, true, ct);
            }
        }
    }

    /// <summary>
    /// Right before every step that cannot be undone or that two replicas must not both take
    /// (<see cref="ISessionExpiryLock.EnsureKeptAsync"/>). A short outage of the database costs waiting here;
    /// a longer one ends the action with the session as it is, and it can be repeated.
    /// </summary>
    private Task EnsureLockKeptAsync(string sessionId, CancellationToken ct) =>
        _runtimeUpdateLock?.EnsureKeptAsync(sessionId, ct) ?? Task.CompletedTask;

    private static V1DeleteOptions OnlyThis(string uid) => new() { Preconditions = new V1Preconditions { Uid = uid } };

    /// <summary>As long as the API server works on one request by default. A test shortens it by reflection.</summary>
    private readonly TimeSpan _createLimit = TimeSpan.FromSeconds(60);

    /// <summary>
    /// Asks for the session's pod or CronJob with the start noted on its row (<see cref="ISessionStartMarker"/>).
    /// An owner handover waits for the outcome, whatever becomes of this process or its lock.
    /// </summary>
    /// <param name="remove">Deletes exactly the object that was created.</param>
    /// <param name="find">Looks for what this very request created, after its answer was lost.</param>
    private async Task CreateMarkedAsync<T>(string owner, string sessionId, Func<CancellationToken, Task<T>> create, Func<T, Task> remove, CancellationToken ct,
        Func<CancellationToken, Task<T?>>? find = null) where T : class
    {
        if (_startMarker is null) { await create(ct); return; }
        var marked = System.Diagnostics.Stopwatch.StartNew();
        var marker = await _startMarker.SetAsync(owner, sessionId, ct)
            ?? throw new InvalidOperationException("This session now belongs to another owner.");
        // Another replica may be pausing, deleting or starting the session by now.
        try { await EnsureLockKeptAsync(sessionId, ct); }
        catch { await ClearStartMarkerAsync(sessionId, marker); throw; }
        // A process that stood still or waited in between must not send what the marker no longer covers.
        if (marked.Elapsed > _createLimit)
        {
            await ClearStartMarkerAsync(sessionId, marker);
            throw new InvalidOperationException("The session could not be started in time. Try again.");
        }
        T created;
        using (var limit = CancellationTokenSource.CreateLinkedTokenSource(ct))
        {
            limit.CancelAfter(_createLimit);
            try { created = await create(limit.Token); }
            // These say that this request created nothing. After anything else, no answer included, it may
            // still be admitted, and the marker stays until that is over.
            catch (k8s.Autorest.HttpOperationException e) when ((int)e.Response.StatusCode is 400 or 403 or 404 or 409 or 422 or 429)
            {
                await ClearStartMarkerAsync(sessionId, marker);
                throw;
            }
            catch (Exception e) when (find is not null && ClusterFailed(e))
            {
                using var look = new CancellationTokenSource(SettleLimit);
                T? there = null;
                try { there = await find(look.Token); }
                catch (Exception again) when (ClusterFailed(again))
                { _log.LogDebug("Could not look for the pod of a session whose start was not answered ({Failure})", FailureKind(again)); }
                if (there is null) throw;
                created = there;
            }
        }
        // Not expected while the marker and the lock hold. The object carries the previous owner's logins, and without
        // a session it would start agents nobody sees.
        var current = await _store.GetByIdAsync(sessionId, CancellationToken.None);
        if (current is null || current.Owner != owner)
        {
            await remove(created);
            await ClearStartMarkerAsync(sessionId, marker);
            throw new InvalidOperationException(current is null ? "This session was deleted while it was starting." : "This session now belongs to another owner.");
        }
        await ClearStartMarkerAsync(sessionId, marker);
    }

    /// <summary>On every session pod and CronJob: the attempt that asked for it. The name is the same for all of them.</summary>
    private const string StartAnnotation = "agenthub.dev/start";

    /// <summary>For finding out what became of a start. The caller may have gone, or its time be up.</summary>
    private static readonly TimeSpan SettleLimit = TimeSpan.FromSeconds(20);

    /// <summary>The cluster refused, broke off or did not answer in time, or the caller stopped waiting for it.</summary>
    internal static bool ClusterFailed(Exception e) => e is k8s.Autorest.HttpOperationException or HttpRequestException or IOException or OperationCanceledException;

    internal static string ClusterReason(Exception e) => e is k8s.Autorest.HttpOperationException refusal
        ? KubernetesRefusal.Describe(refusal) : "the cluster did not answer. Try again later.";

    /// <summary>
    /// After a start the cluster did not carry out (docs/session-startup-failures.md). Left as it is, the row says
    /// "starting" for ever, and offers no Resume. Only a session that surely has no pod is failed; the others are
    /// left to the check for starts nobody finished (<see cref="SessionInterruptionRecoveryService"/>).
    /// </summary>
    private async Task SettleFailedStartAsync(SessionRecord rec, Exception error)
    {
        _log.LogWarning("The cluster did not start session {Id} ({Failure})", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(rec.Id), FailureKind(error));
        using var limit = new CancellationTokenSource(SettleLimit);
        string open;
        try
        {
            if (await TryReadPodAsync($"session-{rec.Id}", limit.Token) is null)
            {
                // Without the lock, "starting" can be another replica's start by now.
                await EnsureLockKeptAsync(rec.Id, limit.Token);
                var reason = error is k8s.Autorest.HttpOperationException { Response.StatusCode: var status } refused && (int)status is (400 or 403 or 422)
                    ? SessionStartupFailure.Admission(refused.Response.Content, (int)status).Message
                    : "The session was not started: " + ClusterReason(error);
                if (await _store.FailStartAsync(rec.Id, reason, limit.Token))
                {
                    rec.Status = SessionStatus.Failed;
                    rec.FailureReason = reason;
                }
                return;
            }
            // An earlier request's pod can have come up meanwhile. Then there is nothing to report.
            if (await _store.GetByIdAsync(rec.Id, limit.Token) is { } now && now.Status != SessionStatus.Pending)
            {
                (rec.Status, rec.FailureReason) = (now.Status, now.FailureReason);
                return;
            }
            open = "An earlier pod of this session still exists.";
        }
        catch (Exception e) when (ClusterFailed(e)) { open = "The cluster does not answer, so it is not known whether the session was started."; }
        rec.FailureReason = open + " This is checked again in a few minutes.";
        using var write = new CancellationTokenSource(SettleLimit);
        await EnsureLockKeptAsync(rec.Id, write.Token);
        await _store.SetFailureReasonAsync(rec.Id, rec.FailureReason, false, write.Token);
    }

    private async Task ClearStartMarkerAsync(string sessionId, SessionStart marker)
    {
        try { await _startMarker!.ClearAsync(sessionId, marker, CancellationToken.None); }
        catch (Exception e) when (e is Npgsql.NpgsqlException or TimeoutException)
        {
            // The start itself is decided. The marker stops counting by itself after a few minutes.
            _log.LogWarning("Could not clear the start marker of a session ({Failure})", FailureKind(e));
        }
    }

    /// <summary>
    /// Deletes agent pods and schedules made for an owner the session no longer has: a request that was
    /// admitted although its process was gone. Returns how many could not be dealt with.
    /// </summary>
    public async Task<int> RemoveMisplacedAsync(CancellationToken ct)
    {
        static (string? Session, string? Owner) Of(V1ObjectMeta meta) => (
            meta.Labels?.TryGetValue(SessionLabel, out var id) == true ? id : null, meta.Labels?.TryGetValue(OwnerLabel, out var label) == true ? label : null);
        async Task<SessionRecord?> MisplacedAsync(V1ObjectMeta meta) =>
            Of(meta) is ({ } id, { } label) && await _store.GetByIdAsync(id, ct) is { } record && Sanitize(record.Owner) != label ? record : null;

        var unfinished = 0;
        foreach (var cron in (await _k8s.BatchV1.ListNamespacedCronJobAsync(_opts.Namespace, labelSelector: $"{ComponentLabel}=cronjob", cancellationToken: ct)).Items)
        {
            if (await MisplacedAsync(cron.Metadata) is not { } record) continue;
            try
            {
                // Replaces it, or only removes it when the owner has no login for a new one.
                await RebuildScheduleAsync(record.Owner, record.Id, ct);
                _log.LogWarning("Replaced a schedule that was made for a previous owner of its session");
            }
            catch (Exception e) when (e is InvalidOperationException or KeyNotFoundException || IsSecretCopyFailure(e, ct)) { unfinished++; }
        }
        foreach (var pod in (await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace, labelSelector: $"{ComponentLabel}=agent", cancellationToken: ct)).Items)
        {
            if (pod.Metadata.DeletionTimestamp is not null || await MisplacedAsync(pod.Metadata) is null) continue;
            try
            {
                await _k8s.CoreV1.DeleteNamespacedPodAsync(pod.Metadata.Name, _opts.Namespace, OnlyThis(pod.Metadata.Uid), cancellationToken: ct);
                _log.LogWarning("Removed a pod that was started for a previous owner of its session");
            }
            catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode is System.Net.HttpStatusCode.NotFound or System.Net.HttpStatusCode.Conflict) { continue; }
            catch (Exception e) when (IsSecretCopyFailure(e, ct)) { unfinished++; }
        }
        return unfinished;
    }

    // ---------------------------------------------------------------- List / Get / Transcript / Delete

    public async Task<IReadOnlyList<SessionInfo>> ListSessionsAsync(string owner, CancellationToken ct = default)
    {
        var records = await _store.ListAsync(owner, ct);
        // resourceVersion "0" answers from the apiserver's watch cache. Left unset this is a
        // quorum read against etcd, and because etcd cannot index labels the apiserver fetches
        // every pod in the namespace before applying the selector — so the dashboard poll, which
        // repeats this every five seconds per open tab, scaled with the total pod count rather
        // than with the caller's sessions. The staleness that buys is milliseconds, and the phase
        // is already treated as advisory below: a missing pod falls back to the stored status.
        var pods = await _k8s.CoreV1.ListNamespacedPodAsync(_opts.Namespace,
            labelSelector: $"{OwnerLabel}={Sanitize(owner)},{ComponentLabel}=agent",
            resourceVersion: "0", cancellationToken: ct);
        var byId = new Dictionary<string, V1Pod>();
        foreach (var p in pods.Items)
            if (p.Metadata.Labels is { } labels && labels.TryGetValue(SessionLabel, out var sid))
                byId[sid] = p;

        var scheduledTemplates = new Dictionary<string, V1PodSpec>();
        var unfinishedMoves = new HashSet<string>();
        if (records.Any(r => r.Mode == SessionMode.Scheduled))
        {
            var schedules = await _k8s.BatchV1.ListNamespacedCronJobAsync(_opts.Namespace,
                labelSelector: $"{OwnerLabel}={Sanitize(owner)},{ComponentLabel}=cronjob",
                resourceVersion: "0", cancellationToken: ct);
            foreach (var cron in schedules.Items.Where(cron => cron.Metadata.Labels.ContainsKey(SessionLabel)))
            {
                scheduledTemplates[cron.Metadata.Labels[SessionLabel]] = cron.Spec.JobTemplate.Spec.Template.Spec;
                if (cron.Metadata.Annotations?.ContainsKey(ProjectMoveSuspendAnnotation) == true)
                    unfinishedMoves.Add(cron.Metadata.Labels[SessionLabel]);
            }
        }
        var missingSchedules = await ConfirmMissingAsync(records.Where(r => r.Mode == SessionMode.Scheduled && r.Status == "Scheduled"
            && !scheduledTemplates.ContainsKey(r.Id)).Select(r => r.Id).ToList(), ct);
        var browserSummaries = await _browsers.GetSummariesAsync(
            records.Select(record => record.Id).ToArray(), ct);
        var withEphemeralMcp = await _ephemeralApiMcps.ListSessionsWithEntriesAsync(
            records.Select(record => record.Id).ToArray(), ct);
        var storedSecrets = await ListSessionSecretsAsync(owner, ct);
        var secretResolver = await SecretAccessResolverAsync(owner, ct);
        var projects = await _projects.ListAsync(owner, ct);
        var projectSecrets = projects.ToDictionary(p => p.Id, p => p.SecretIds);
        var projectsById = projects.ToDictionary(p => p.Id);
        var mcpState = await ProjectMcpStateAsync(owner, McpIdsOf(records, projects), ct);
        // One list for every session's variable copy rather than a read per row; from the watch
        // cache like the pods above, for the same reason.
        var envCopies = (await _k8s.CoreV1.ListNamespacedSecretAsync(_opts.Namespace,
                labelSelector: $"{OwnerLabel}={Sanitize(owner)},{ComponentLabel}={SessionSecretDeliveryFactory.EnvComponent}",
                resourceVersion: "0", cancellationToken: ct)).Items
            .Where(s => s.Metadata.Labels?.ContainsKey(SessionLabel) == true)
            .ToDictionary(s => s.Metadata.Labels[SessionLabel]);
        var envVersions = envCopies.ToDictionary(c => c.Key, c => c.Value.Metadata.ResourceVersion);
        var interruptions = _interruptions is null ? new Dictionary<string, SessionInterruption>()
            : await _interruptions.GetManyAsync(records.Select(record => record.Id).ToArray(), ct);
        var result = new List<SessionInfo>();
        foreach (var r in records)
        {
            byId.TryGetValue(r.Id, out var pod);
            await ObserveFailureAsync(r, pod, ct);
            var phase = EffectivePhase(r, pod);
            result.Add(WithSchedule(ToInfo(r, phase, pod?.Status?.PodIP, browserSummaries[r.Id],
                withEphemeralMcp.Contains(r.Id)) with { Interruption = InterruptionInfo(interruptions.GetValueOrDefault(r.Id), phase),
                EffectiveSecrets = SecretProvenance(r, storedSecrets,
                    r.ProjectId is not null && projectSecrets.TryGetValue(r.ProjectId, out var selection) ? selection ?? [] : [])
                    .Where(s => secretResolver.Effective(r).Contains(s.Id)).ToList(),
                ProjectMcpProblems = ProjectMcpProblems(r, r.ProjectId is null ? null : projectsById.GetValueOrDefault(r.ProjectId),
                    mcpState, scheduledTemplates.GetValueOrDefault(r.Id)),
                ResourcesPendingRestart = ResourcesPendingRestart(r, pod), RepositorySettingsPendingRestart = RepositorySettingsState.PendingRestart(r, pod),
                RepositorySettingsUnanswered = RepositorySettingsState.Unanswered(r, pod, DateTime.UtcNow),
                SecretsPendingRestart = SecretsPendingRestart(pod, envVersions.GetValueOrDefault(r.Id)),
                ScheduleMoveUnfinished = unfinishedMoves.Contains(r.Id),
                ScheduleSecretsOutdated = !unfinishedMoves.Contains(r.Id) && envCopies.TryGetValue(r.Id, out var envCopy)
                    && scheduledTemplates.TryGetValue(r.Id, out var scheduled)
                    && ScheduledTemplateSecrets.Outdated(scheduled, envCopy.Data?.Keys),
                SecretsWithdrawn = SecretsWithdrawn(r.Mode == SessionMode.Scheduled ? null : pod,
                    r.Mode == SessionMode.Scheduled ? scheduledTemplates.GetValueOrDefault(r.Id) : null, envCopies.ContainsKey(r.Id)),
                OutdatedImage = RuntimeImageOutdated(r,
                    pod ?? (scheduledTemplates.TryGetValue(r.Id, out var template) ? new V1Pod { Spec = template } : null)) },
                missingSchedules.GetValueOrDefault(r.Id), scheduledTemplates.ContainsKey(r.Id)));
        }
        return result;
    }

    public async Task<SessionInfo?> GetSessionAsync(string owner, string id, CancellationToken ct = default)
    {
        var rec = await _store.GetAsync(owner, id, ct);
        if (rec is null) return null;
        var pod = await TryReadPodAsync($"session-{id}", ct);
        await ObserveFailureAsync(rec, pod, ct);
        var phase = EffectivePhase(rec, pod);
        var info = await ToInfoAsync(rec, phase, pod?.Status?.PodIP,
            await _browsers.GetSummaryAsync(id, ct), ct);
        // An update that is under way is shown as one.
        if (_interruptions is not null && !info.MaintenanceInProgress)
            info = info with { Interruption = InterruptionInfo(await _interruptions.GetAsync(id, ct), phase) };
        var moveUnfinished = false;
        var secretsOutdated = false;
        var livePod = pod;
        V1PodSpec? template = null;
        ScheduleCheck? schedule = null;
        var envCopy = await ReadSecretOrNullAsync(SessionSecretDeliveryFactory.EnvSecretName(id), ct);
        if (pod is null && rec.Mode == SessionMode.Scheduled)
        {
            try
            {
                var cron = await _k8s.BatchV1.ReadNamespacedCronJobAsync($"session-{id}", _opts.Namespace, cancellationToken: ct);
                template = cron.Spec.JobTemplate.Spec.Template.Spec;
                pod = new V1Pod { Spec = template };
                moveUnfinished = cron.Metadata.Annotations?.ContainsKey(ProjectMoveSuspendAnnotation) == true;
                secretsOutdated = !moveUnfinished && envCopy is not null && ScheduledTemplateSecrets.Outdated(pod.Spec, envCopy.Data?.Keys);
            }
            catch (k8s.Autorest.HttpOperationException ex) when (ex.Response.StatusCode == System.Net.HttpStatusCode.NotFound)
            {
                // A storage failure can retain the row after its schedule was removed; such a row says "Failed".
                schedule = (await ConfirmMissingAsync([id], ct)).GetValueOrDefault(id);
            }
        }
        var project = rec.ProjectId is null ? null : await _projects.GetAsync(owner, rec.ProjectId, ct);
        var mcpState = await ProjectMcpStateAsync(owner, McpIdsOf([rec], project is null ? [] : [project]), ct);
        return WithSchedule(info, schedule, template is not null) with { OutdatedImage = RuntimeImageOutdated(rec, pod),
            ProjectMcpProblems = ProjectMcpProblems(rec, project, mcpState, template), ResourcesPendingRestart = ResourcesPendingRestart(rec, pod), RepositorySettingsPendingRestart = RepositorySettingsState.PendingRestart(rec, pod),
                RepositorySettingsUnanswered = RepositorySettingsState.Unanswered(rec, pod, DateTime.UtcNow),
            ScheduleMoveUnfinished = moveUnfinished, ScheduleSecretsOutdated = secretsOutdated,
            SecretsWithdrawn = SecretsWithdrawn(livePod, template, envCopy is not null),
            SecretsPendingRestart = livePod is not null && SecretsPendingRestart(livePod, envCopy?.Metadata?.ResourceVersion) };
    }

    /// <summary>
    /// What the UI shows of an interruption: a restart in progress until the agent runs again (the
    /// row stays a while longer, to catch a node that fails again at once), and the reason a
    /// session was left paused.
    /// </summary>
    private static SessionInterruptionInfo? InterruptionInfo(SessionInterruption? row, string phase) => row switch
    {
        { State: SessionInterruption.Restarting } when phase != SessionStatus.Running => new SessionInterruptionInfo(
            "restarting", row.Attempts, row.InterruptedAt, row.NextAttemptAt, row.Reason),
        { State: SessionInterruption.GaveUp } when phase == SessionStatus.Paused => new SessionInterruptionInfo(
            "gaveUp", row.Attempts, row.InterruptedAt, null, row.Reason),
        _ => null
    };

    public async Task ClearQuestionAsync(string owner, string id, CancellationToken ct = default)
    {
        if (await _store.GetAsync(owner, id, ct) is null) return;
        await SessionQuestionFlag.ClearAsync(_store, _secretRequests, _decisionRequests, owner, id, ct);
    }

    public async Task TouchActivityAsync(string owner, string id, CancellationToken ct = default)
    {
        if (await _store.GetAsync(owner, id, ct) is not null)
            await _store.TouchActivityAsync(id, ct);
    }

    public async Task<string?> GetTranscriptAsync(string owner, string id, CancellationToken ct = default)
        => AgentTerminal.CleanTranscript(await GetScrollbackAsync(owner, id, ct));

    // The transcript's two copies for the current execution: the object (the provider's whole
    // file, as the pod uploaded it) and the database tail.
    private async Task<(string Key, Func<CancellationToken, Task<string?>> ReadTail)?> TranscriptSourcesAsync(
        string owner, string id, CancellationToken ct)
    {
        if (await _store.GetAsync(owner, id, ct) is null) return null;
        ExecutionHistory? history = null;
        try { if (_executions is not null) history = await _executions.ReadAsync(owner, id, ct); }
        catch (Exception error) when (!ct.IsCancellationRequested && ExecutionHistoryUnavailable(error))
        {
            _log.LogWarning(error, "Could not read execution history; using the existing transcript.");
        }
        if (history is { Current.Generation: > 0 })
            return (history.Current.TranscriptKey, _ => Task.FromResult<string?>(history.CurrentTranscript));
        return (IArtifactStore.TranscriptKey(Sanitize(owner), id), token => _store.GetTranscriptAsync(id, token));
    }

    // How the object and the database tail make up the transcript: the rule of
    // TranscriptReader.ReadTranscriptAsync, decided from the object's newest window. Keep says how
    // many of the object's bytes come first (null: all of them); Tail, if any, follows them.
    private sealed record TranscriptPlan(TranscriptTail? Window, long? Keep, byte[]? Tail);

    private async Task<TranscriptPlan?> PlanTranscriptAsync(string owner, string id, CancellationToken ct)
    {
        if (await TranscriptSourcesAsync(owner, id, ct) is not { } sources) return null;
        var key = sources.Key;
        var tail = await sources.ReadTail(ct);
        var window = await TranscriptTail.ReadAsync(_artifacts, key, TranscriptTail.Bytes(_opts.HistoryMaxMiB), ct);
        if (window is null || (window.Text.Length == 0 && !window.Cut))
            return tail is null ? new TranscriptPlan(null, 0, null) : new TranscriptPlan(null, 0, Encoding.UTF8.GetBytes(tail));
        if (string.IsNullOrEmpty(tail) || window.Text.Contains(tail, StringComparison.Ordinal))
            return new TranscriptPlan(window, null, null);
        var tailBytes = Encoding.UTF8.GetBytes(tail);
        var newline = tail.IndexOf('\n');
        var firstLine = newline < 0 ? tail : tail[..(newline + 1)];
        var join = window.Text.IndexOf(firstLine, StringComparison.Ordinal);
        if (join >= 0)
            return new TranscriptPlan(window, window.StartByte + Encoding.UTF8.GetByteCount(window.Text.AsSpan(0, join)), tailBytes);
        if (window.Cut)
        {
            // The database copy can be older than the window. The whole-file rule then found it in
            // the object; appending it after the window instead would put older turns after newer
            // ones, in the Workspace and in the file a resuming CLI continues.
            var earlier = await TranscriptTail.FindLineAsync(_artifacts, key, firstLine, window.StartByte, ct);
            if (earlier >= 0)
                return await ObjectHoldsAsync(key, earlier, tailBytes, ct)
                    ? new TranscriptPlan(window, null, null) : new TranscriptPlan(window, earlier, tailBytes);
        }
        return new TranscriptPlan(window, null, window.Text.EndsWith('\n') ? tailBytes : [(byte)'\n', .. tailBytes]);
    }

    /// <summary>
    /// The newest window of the transcript (AgentHub:HistoryMaxMiB), joined with the database tail
    /// as the whole-file rule joins them: all a reader is shown (#620). The object is never read whole.
    /// </summary>
    private async Task<TranscriptTail?> ReadTranscriptWindowAsync(string owner, string id, CancellationToken ct)
    {
        if (await PlanTranscriptAsync(owner, id, ct) is not { } plan) return null;
        var tail = plan.Tail is null ? "" : Encoding.UTF8.GetString(plan.Tail);
        if (plan.Window is not { } window) return plan.Tail is null ? null : new TranscriptTail(tail, 0);
        if (plan.Keep is not { } keep) return new TranscriptTail(window.Text + tail, window.StartByte);
        if (keep >= window.StartByte)
        {
            var kept = window.Text[..Encoding.UTF8.GetCharCount(Encoding.UTF8.GetBytes(window.Text), 0, (int)(keep - window.StartByte))];
            return new TranscriptTail(kept + tail, window.StartByte);
        }
        // The join lies before the window: the newest part before it, then the tail.
        var before = await TranscriptTail.ReadAsync(_artifacts, (await TranscriptSourcesAsync(owner, id, ct))!.Value.Key,
            TranscriptTail.Bytes(_opts.HistoryMaxMiB), ct, end: keep);
        return new TranscriptTail((before?.Text ?? "") + tail, before?.StartByte ?? 0);
    }

    /// <summary>
    /// The transcript file for a resuming pod (#146), streamed: the pod compares it with its
    /// restored file and appends what is newer, so it needs the whole file, but the backend must
    /// not hold it: a long session's file as one string exhausted the backend's heap (#620).
    /// The bytes are the ones <see cref="TranscriptReader.ReadTranscriptAsync"/> gives on whole
    /// strings: the object, or its part up to where the database tail joins, then that tail.
    /// </summary>
    public async Task<Stream?> OpenTranscriptFileAsync(string owner, string id, CancellationToken ct = default)
    {
        if (await PlanTranscriptAsync(owner, id, ct) is not { } plan) return null;
        if (plan.Window is null) return plan.Tail is null ? null : new MemoryStream(plan.Tail, writable: false);
        var key = (await TranscriptSourcesAsync(owner, id, ct))!.Value.Key;
        // A trimmed copy's first line is ours, not the CLI's: the pod must not write it into its file.
        var origin = await StartsWithTrimmedLineAsync(key, ct) ? TranscriptTail.TrimmedLineBytes : 0;
        var end = plan.Keep ?? (await _artifacts.HeadAsync(key, ct))?.Size;
        var head = end switch
        {
            null when origin == 0 => await OpenWholeAsync(key, ct),
            null => Stream.Null,
            { } stop when stop <= origin => Stream.Null,
            { } stop => await _artifacts.OpenReadRangeAsync(key, origin, stop - origin, ct) ?? Stream.Null,
        };
        return plan.Tail is null ? head : new ConcatenatedStream(head, plan.Tail);
    }

    private async Task<bool> StartsWithTrimmedLineAsync(string key, CancellationToken ct)
        => await ObjectHoldsAsync(key, 0, Encoding.UTF8.GetBytes(TranscriptTail.TrimmedLine), ct);

    private async Task<bool> ObjectHoldsAsync(string key, long at, byte[] expected, CancellationToken ct)
    {
        await using var stream = await _artifacts.OpenReadRangeAsync(key, at, expected.Length, ct);
        if (stream is null) return false;
        var actual = new byte[expected.Length];
        var read = 0;
        int count;
        while (read < actual.Length && (count = await stream.ReadAsync(actual.AsMemory(read), ct)) > 0) read += count;
        return read == expected.Length && actual.AsSpan().SequenceEqual(expected);
    }

    private async Task<Stream> OpenWholeAsync(string key, CancellationToken ct)
        => await _artifacts.OpenReadAsync(key, ct)
           ?? new MemoryStream(Encoding.UTF8.GetBytes(await _artifacts.GetTextAsync(key, ct) ?? ""), writable: false);

    public async Task<IReadOnlyList<TranscriptEntry>?> GetConversationAsync(string owner, string id, CancellationToken ct = default)
    {
        if (await _store.GetAsync(owner, id, ct) is not { } rec) return null;
        var window = await ReadTranscriptWindowAsync(owner, id, ct);
        var jsonl = window?.Text;
        // A chat session's scrollback *is* stream-json — the same line shape the native file
        // has — so a chat session from before native transcripts were uploaded still gets a
        // readable conversation instead of raw JSON on the remote API and the MCP tools.
        if (string.IsNullOrEmpty(jsonl) && string.Equals(rec.UiMode, "chat", StringComparison.OrdinalIgnoreCase))
            jsonl = await GetScrollbackAsync(owner, id, ct);
        IReadOnlyList<TranscriptEntry> parsed = NativeTranscript.Parse(jsonl);
        if (window is { Cut: true } && parsed.Count > 0)
            parsed = [TranscriptTail.Marker(TranscriptTail.FirstLine(window.Text)), .. parsed];
        var entries = await ComposeExecutionHistoryAsync(owner, id, parsed, ct);
        return entries.Count == 0 ? null : entries;
    }

    public async Task<IReadOnlyList<TranscriptEntry>> ComposeExecutionHistoryAsync(string owner, string id,
        IReadOnlyList<TranscriptEntry> current, CancellationToken ct = default)
    {
        if (_executions is null) return current;
        try
        {
            var history = await _executions.ReadAsync(owner, id, ct);
            if (history is null)
            {
                if (await _executions.EnsureLegacyAsync(owner, id, ct) is null) return [];
                return current;
            }
            if (history.Current.Generation == 0) return current;
            return ExecutionConversation.Compose(history, current);
        }
        catch (Exception error) when (!ct.IsCancellationRequested && ExecutionHistoryUnavailable(error))
        {
            // The ledger is a lazy addition to existing sessions, not a prerequisite for
            // reading a working native conversation during a schema or permissions rollout.
            _log.LogWarning(error, "Could not adapt execution history; keeping the current conversation.");
            return current;
        }
    }

    private static bool ExecutionHistoryUnavailable(Exception error) => error is
        Npgsql.NpgsqlException or InvalidOperationException or ArgumentException or JsonException or IOException or TimeoutException;

    public async Task<string?> GetScrollbackAsync(string owner, string id, CancellationToken ct = default)
    {
        var record = await _store.GetAsync(owner, id, ct);
        if (record is null) return null;
        if (record.ExecutionGeneration > 0 && _executions is not null)
        {
            var snapshot = await _executions.SnapshotAsync(owner, id, record.ExecutionGeneration, ct);
            return await TranscriptReader.ReadScrollbackAsync(
                token => _artifacts.GetTextAsync(IArtifactStore.ExecutionScrollbackKey(Sanitize(owner), id, record.ExecutionGeneration), token),
                _ => Task.FromResult<string?>(snapshot?.Scrollback), ct);
        }
        // Both copies, so an S3 copy frozen by an expired upload url does not hide the current
        // one; on instances without S3 the Postgres copy is all there is.
        var key = IArtifactStore.ScrollbackKey(Sanitize(owner), id);
        return await TranscriptReader.ReadScrollbackAsync(
            token => _artifacts.GetTextAsync(key, token),
            token => _store.GetScrollbackAsync(id, token),
            ct);
    }

    public async Task<Stream?> OpenStateArchiveAsync(string owner, string id, CancellationToken ct = default)
    {
        if (await _store.GetAsync(owner, id, ct) is not { } rec) return null;
        return await _artifacts.OpenReadAsync(
            (rec.ExecutionGeneration == 0 ? IArtifactStore.StateKey(Sanitize(owner), rec.Id, rec.Agent) : IArtifactStore.ExecutionStateKey(Sanitize(owner), rec.Id, rec.ExecutionGeneration, rec.Agent)), ct);
    }

    /// <summary>
    /// Replaces the saved state a resume unpacks into the pod. Refused while a pod is live:
    /// that pod writes its own state over the same key when it stops, so an upload accepted
    /// now would vanish at the next pause with nothing to show that it had been lost.
    /// </summary>
    public async Task<bool> ReplaceStateArchiveAsync(string owner, string id, Stream content,
        long? contentLength, CancellationToken ct = default)
    {
        var rec = await _store.GetAsync(owner, id, ct)
            ?? throw new KeyNotFoundException($"Session {id} not found.");
        RefusePendingReplacement(rec);
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null) throw new InvalidOperationException("Session maintenance is already in progress.");
        // The phase and generation may change while waiting for another lifecycle operation.
        rec = await _store.GetAsync(owner, id, ct) ?? throw new KeyNotFoundException($"Session {id} not found.");
        RefusePendingReplacement(rec);
        var pod = await TryReadPodAsync($"session-{id}", ct);
        var phase = SessionStatus.ResolvePhase(pod?.Status?.Phase, rec.Status);
        if (!SessionStatus.CanReplaceState(phase))
            throw new InvalidOperationException(
                "Pause the session before uploading its state; a running pod overwrites it on exit.");

        await EnsureLockKeptAsync(id, ct);
        var stored = await _artifacts.TryPutStreamAsync(
            (rec.ExecutionGeneration == 0 ? IArtifactStore.StateKey(Sanitize(owner), rec.Id, rec.Agent) : IArtifactStore.ExecutionStateKey(Sanitize(owner), rec.Id, rec.ExecutionGeneration, rec.Agent)),
            content, "application/gzip", contentLength, ct);
        if (stored) _log.LogInformation("Replaced stored state of session {Id} from an upload", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id));
        return stored;
    }

    public async Task<string?> MintArtifactUploadUrlAsync(string sessionId, string token, string name, CancellationToken ct = default)
    {
        var rec = await _store.GetByCallbackTokenAsync(token, ct);
        if (rec is null || rec.Id != sessionId) return null;
        var key = IArtifactStore.ArtifactKey(Sanitize(rec.Owner), rec.Id, name);
        return _artifacts.PresignPut(key, PresignTtl);
    }

    // The urls a pod got at start expire after PresignTtl, and a pod outlives that easily. Past
    // it every upload was refused with a 403 the pod could not act on: the state archive, the
    // scrollback and the transcript in object storage all froze at the twelve-hour mark (#111).
    public async Task<AgentSessionArtifactUrls?> RefreshArtifactUrlsAsync(string sessionId, string token, CancellationToken ct = default)
    {
        var rec = await _store.GetByCallbackTokenAsync(token, ct);
        if (rec is null || rec.Id != sessionId) return null;
        return AgentSessionResourceOrchestrator.PresignArtifactUrls(_artifacts, Sanitize(rec.Owner), rec, resume: false, PresignTtl);
    }

    public async Task DeleteSessionAsync(string owner, string id, CancellationToken ct = default)
    {
        // A delete racing the pause's upsert could otherwise recreate the deleted session.
        await using var held = _runtimeUpdateLock is null ? null : await _runtimeUpdateLock.TryAcquireAsync(id, ct);
        if (_runtimeUpdateLock is not null && held is null)
            throw new InvalidOperationException("Session maintenance is already in progress.");
        await DeleteSessionCoreAsync(owner, id, ct);
    }

    private SessionProducerCleanup ProducerCleanup(string id) =>
        new(_k8s, _opts.Namespace, ensureKept: token => EnsureLockKeptAsync(id, token));

    // A provider switch replaces the callback token as well, and leaves the owner.
    private static InvalidOperationException ChangedDuringDelete(SessionRecord? now, SessionRecord read) =>
        now is not null && now.Owner != read.Owner ? new SessionOwnerChangedException()
            : new InvalidOperationException("The session changed while it was being deleted. Try again.");

    internal async Task DeleteSessionCoreAsync(string owner, string id, CancellationToken ct)
    {
        var rec = await _store.GetAsync(owner, id, ct)
            ?? throw new KeyNotFoundException($"Session {id} not found.");
        await EnsureLockKeptAsync(id, ct);
        // Before anything is removed: a delete can stop halfway and keep the row.
        if (rec.Mode != SessionMode.Scheduled) await NoteStopAsync(id, SessionInterruption.Deleting, ct);
        if (_fileCleanup is not null)
        {
            var liveSession = await GetSessionAsync(owner, id, ct);
            await EnsureLockKeptAsync(id, ct);
            await _fileCleanup.DeleteSessionAsync(id, liveSession, ct);
        }
        await EnsureLockKeptAsync(id, ct);
        // Dynamic port-request NetworkPolicies (and their grant rows) die with the session.
        if (_networkCleanup is not null) await _networkCleanup.CleanupSessionAsync(id, ct);
        if (_containerCleanup is not null) await _containerCleanup.CleanupSessionAsync(id, ct);
        await ProducerCleanup(id).DeleteAsync(id, ct);
        // After the agent, which could otherwise start another browser in between.
        await EnsureLockKeptAsync(id, ct);
        await _browsers.StopAsync(id, ct);
        await EnsureLockKeptAsync(id, ct);
        await _browsers.DeleteStateAsync(rec, ct);
        // A retained row must show that its producers are stopped, including when storage
        // fails or the request is cancelled after this point. This does not touch idle time.
        await EnsureLockKeptAsync(id, ct);
        await _store.SetFailureReasonAsync(id, SessionInterruptionPolicy.DeletionPending, true, ct);
        if (_interruptions is not null) await _interruptions.DeleteAsync(id, ct);
        try { await _k8s.CoreV1.DeleteNamespacedSecretAsync($"mcp-{id}", _opts.Namespace, cancellationToken: ct); } catch { }
        try { await _k8s.CoreV1.DeleteNamespacedSecretAsync($"gitcreds-{id}", _opts.Namespace, cancellationToken: ct); } catch { }
        await RemoveSecretCopiesAsync(id, then: null, ct);
        if (_secretRequests is not null) await _secretRequests.DeleteBySessionAsync(id, ct);
        if (_decisionRequests is not null) await _decisionRequests.DeleteBySessionAsync(id, ct);
        await _ephemeralApiMcps.DeleteBySessionAsync(id, ct);
        // Every delete path (UI, API, MCP, child cleanup, expiry, account deletion) ends here.
        // Left behind, the bindings listed every deleted session as "Unknown" in /sessions and
        // kept a deleted session as the chat's active one (#365). Before the registry row goes,
        // so a failed delete that is retried runs this again.
        if (_chatCleanup is not null) await _chatCleanup.RemoveSessionAsync(id, rec.Title, ct);
        // The steps from here on cannot be undone. A handover that began and ended while the lock's
        // connection was down shows only in the row.
        await EnsureLockKeptAsync(id, ct);
        if (await _store.GetByIdAsync(id, ct) is { } now && (now.Owner != rec.Owner || now.CallbackToken != rec.CallbackToken))
            throw ChangedDuringDelete(now, rec);
        // Keep the registry row until storage confirms deletion: expiry retries it next pass,
        // and a failed manual delete can be retried without losing the owner/prefix mapping.
        if (_workspaceVolumes is not null) await _workspaceVolumes.DeleteAsync(rec, ct);
        await SessionStorageCleanup.DeleteAsync(_artifacts, owner, id, ct, token => EnsureLockKeptAsync(id, token));
        // Together with the row: a sync that runs after this finds no session and writes nothing.
        await RemoveSecretCopiesAsync(id, async () =>
        {
            await EnsureLockKeptAsync(id, CancellationToken.None);
            if (!await _store.DeleteAsync(rec, CancellationToken.None))
                throw ChangedDuringDelete(await _store.GetByIdAsync(id, CancellationToken.None), rec);
        }, ct);
        await SyncSessionSecretsAsync(owner, ct);
        _log.LogInformation("Deleted session {Id}", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id));
    }

    /// <summary>
    /// Deletes every secret labeled with the owner (creds-*, provider logins, gitauth-*, the
    /// session secret store, plus any leftover per-session secrets) — the Kubernetes part of an
    /// account purge.
    ///
    /// One delete per secret rather than a deletecollection: the chart's role grants get, list and
    /// delete on secrets but not deletecollection, and against a real API server the collection
    /// call was refused with 403, which stopped the purge before it reached object storage.
    /// </summary>
    public async Task DeleteUserSecretsAsync(string owner, CancellationToken ct = default)
    {
        var owned = await _k8s.CoreV1.ListNamespacedSecretAsync(_opts.Namespace,
            labelSelector: $"{OwnerLabel}={Sanitize(owner)}", cancellationToken: ct);
        foreach (var secret in owned.Items)
            await DeleteOwnedSecretAsync(secret, Sanitize(owner), ct);
        _log.LogInformation("Deleted per-user secrets for an account purge");
    }

    /// <summary>Deletes the secret only while it is labelled for this owner: a session's copies keep
    /// their name when an owner handover moves the session.</summary>
    private async Task DeleteOwnedSecretAsync(V1Secret? secret, string ownerLabel, CancellationToken ct)
    {
        for (var attempt = 1; secret?.Metadata.Labels?.TryGetValue(OwnerLabel, out var label) == true && label == ownerLabel; attempt++)
        {
            try
            {
                await _k8s.CoreV1.DeleteNamespacedSecretAsync(secret.Metadata.Name, _opts.Namespace, new V1DeleteOptions
                {
                    Preconditions = new V1Preconditions { Uid = secret.Metadata.Uid, ResourceVersion = secret.Metadata.ResourceVersion }
                }, cancellationToken: ct);
                return;
            }
            catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return; }
            catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.Conflict && attempt < MaxStoreWriteAttempts)
            {
                // Written meanwhile: decided again on what it is now.
                secret = await ReadSecretOrNullAsync(secret.Metadata.Name, ct);
            }
        }
    }

    /// <summary>Deletes a secret; one that is already gone is what was asked for. Any other failure
    /// is the caller's to see: a purge or delete that silently left a secret behind would claim
    /// to have removed something it did not.</summary>
    private async Task DeleteSecretIfPresentAsync(string name, CancellationToken ct)
    {
        try
        {
            await _k8s.CoreV1.DeleteNamespacedSecretAsync(name, _opts.Namespace, cancellationToken: ct);
        }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            // The name is built from a route id and stays out of the log line, where a crafted
            // value could forge entries.
            _log.LogDebug("A secret to delete was already gone");
        }
    }

    /// <summary>Stable, non-reversible owner key used in labels and S3 key prefixes.</summary>
    public static string OwnerKey(string owner) => Sanitize(owner);

    // ---------------------------------------------------------------- Pod-Spec

    /// <summary>
    /// Seeds AGENTHUB_MCP_POLICY. The policy itself is read live on every MCP call; this only
    /// decides what the Claude hook does when that read cannot reach the backend. A failed read
    /// here counts as restricted: a pod whose restriction is unknown must not hand a blocked
    /// tool to an approval a participant can grant.
    /// </summary>
    private async Task<bool> HasMcpRestrictionAsync(string sessionId, CancellationToken ct)
    {
        if (_mcpPolicies is null) return false;
        try
        {
            return Ee.Sharing.McpPolicyMatcher.Restricts(await _mcpPolicies.GetMcpPolicyAsync(sessionId, ct));
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log.LogWarning(ex, "Could not read the MCP policy of session {SessionId}; starting it as restricted", sessionId);
            return true;
        }
    }

    private async Task<PodBuildContext> BuildPodContextAsync(
        string owner, SessionRecord record, bool resume, bool hasGitCredentials, CancellationToken ct)
    {
        var hasApiKey = false;
        var hasSubscription = false;
        string? accountId = null;
        // The runtime starts the CLI without the API key then (docs/claude-setup-token.md), so nobody is billed for it.
        var onSetupToken = false;
        if (record.AuthMode is AgentAuthMode.Subscription or AgentAuthMode.Auto)
        {
            // Resolved at every start, so a session without a pinned account follows the default
            // and a pinned one that was removed since is reported, not silently swapped. An
            // unpinned session also steps around an account at its usage limit; a pinned one is
            // mounted as pinned (docs/account-limits.md).
            var accounts = await ReadProviderAccountsAsync(owner, record.Agent, ct);
            accountId = record.CredentialId is not null
                ? accounts.Find(record.CredentialId)?.Id
                : ProviderAccountSecret.ResolveId(accounts, null, DateTime.UtcNow);
            hasSubscription = accountId is not null;
            onSetupToken = accountId is not null && ClaudeSetupToken.Is(accounts.Files.GetValueOrDefault(accountId));
        }
        // What was mounted, pinned or not: the limit report from this pod names this account.
        if (record.ResolvedCredentialId != accountId)
        {
            record.ResolvedCredentialId = accountId;
            await _store.SetResolvedCredentialIdAsync(record.Id, accountId, ct);
        }
        if (AgentPodSpecFactory.ResolvesApiKey(record.Mode, record.AuthMode))
        {
            var apiKey = record.Agent switch
            {
                AgentKind.Codex => "openai_api_key",
                AgentKind.Cursor => "cursor_api_key",
                AgentKind.OpenClaw => AgentPodSpecFactory.TryOpenClawApiKeySecretKey(record.OpenClawApiKeySource),
                AgentKind.OpenCode => "opencode_api_key",
                _ => "anthropic_api_key"
            };
            hasApiKey = apiKey is not null && !onSetupToken && await HasSecretKeyAsync(CredsSecretName(owner), apiKey, ct);
        }

        // Who pays for this pod's tokens, kept on the session row for usage ingest. An interactive
        // Auto start does not resolve the key for the pod (ResolvesApiKey), so it is looked up here.
        var keyStored = hasApiKey || (!onSetupToken && record.Agent == AgentKind.Claude && record.AuthMode == AgentAuthMode.Auto &&
            await HasSecretKeyAsync(CredsSecretName(owner), "anthropic_api_key", ct));
        await _store.SetUsageBillingAsync(record.Id,
            UsageBilling.ForPod(record.AuthMode, record.Mode, keyStored, hasSubscription), ct);

        var mcpRestricted = await HasMcpRestrictionAsync(record.Id, ct);

        var ownerKey = Sanitize(owner);
        var claudeImage = string.IsNullOrWhiteSpace(_opts.ClaudeAgentImage) ? _opts.AgentImage : _opts.ClaudeAgentImage;
        var artifactUrls = AgentSessionResourceOrchestrator.PresignArtifactUrls(
            _artifacts, ownerKey, record, resume, PresignTtl);
        var mcpPolicy = _mcpPolicies is null ? null : await _mcpPolicies.GetMcpPolicyAsync(record.Id, ct);
        var blockedServers = mcpPolicy?.BlockedServers ?? [];
        return new PodBuildContext
        {
            Owner = owner,
            CredentialsSecretName = CredsSecretName(owner),
            ClaudeCredentialSecretName = ProviderSecretName(owner, AgentKind.Claude),
            CodexCredentialSecretName = ProviderSecretName(owner, AgentKind.Codex),
            CursorCredentialSecretName = ProviderSecretName(owner, AgentKind.Cursor),
            OpenClawCredentialSecretName = ProviderSecretName(owner, AgentKind.OpenClaw),
            OpenCodeCredentialSecretName = ProviderSecretName(owner, AgentKind.OpenCode),
            HasSelectedApiKey = hasApiKey,
            HasSelectedSubscriptionCredential = hasSubscription,
            SubscriptionAccountId = accountId,
            HasGitCredentials = hasGitCredentials,
            McpRestricted = mcpRestricted,
            CallbackUrl = $"{_callbackBaseUrl}/internal/sessions/{record.Id}",
            StatePutUrl = artifactUrls.StatePutUrl,
            StateGetUrl = artifactUrls.StateGetUrl,
            ScrollbackPutUrl = artifactUrls.ScrollbackPutUrl,
            TranscriptPutUrl = artifactUrls.TranscriptPutUrl,
            S3Insecure = _s3Insecure,
            RuntimeImages = new AgentRuntimeImages(
                claudeImage, _opts.CodexAgentImage, _opts.CursorAgentImage, _opts.OpenClawAgentImage,
                _opts.OpenCodeAgentImage, _opts.AgentImagePullPolicy),
            Runtime = new AgentPodRuntimeSettings
            {
                AgentPort = _opts.AgentPort,
                BlockedMcpServers = blockedServers,
                BrowserEnabled = _browserEnabled,
                SpawnMcpEnabled = _spawnMcpEnabled,
                NetworkMcpEnabled = _networkMcpEnabled,
                ContainersEnabled = _containersEnabled,
                GitCloneImage = _opts.GitCloneImage,
                ImagePullSecret = _opts.ImagePullSecret,
                RuntimeClassName = _opts.RuntimeClassName,
                TrustedCaConfigMap = _opts.TrustedCaConfigMap,
                MaxCpu = _opts.MaxCpu,
                MaxMemory = _opts.MaxMemory,
                TelemetryEnabled = _opts.TelemetryEnabled,
                TelemetryOtlpEndpoint = _opts.TelemetryOtlpEndpoint,
                AccountLimitThreshold = Math.Clamp(_opts.AccountLimitThreshold, 1, 100),
                StalledTurnNoticeMinutes = Math.Clamp(_opts.StalledTurnNoticeMinutes, 0, 1440),
                StalledTurnInterruptMinutes = Math.Clamp(_opts.StalledTurnInterruptMinutes, 0, 1440),
                HistoryMaxBytes = TranscriptTail.Bytes(_opts.HistoryMaxMiB)
            }
        };
    }

    private async Task<bool> HasSecretKeyAsync(string secretName, string key, CancellationToken ct) =>
        (await ReadSecretOrNullAsync(secretName, ct))?.Data?.ContainsKey(key) == true;

    // ---------------------------------------------------------------- Helpers
    private async Task CreateMcpSecretAsync(string owner, string id, string json, CancellationToken ct) =>
        await UpsertSecretAsync(new V1Secret
        {
            Metadata = new V1ObjectMeta
            {
                Name = $"mcp-{id}", NamespaceProperty = _opts.Namespace,
                Labels = new Dictionary<string, string> { [OwnerLabel] = Sanitize(owner), [SessionLabel] = id }
            },
            Type = "Opaque", Data = new Dictionary<string, byte[]> { ["mcp.json"] = Encoding.UTF8.GetBytes(json) }
        }, ct);

    private static string EffectivePhase(SessionRecord record, V1Pod? pod)
        => record.StartFiles?.Expired == true ? SessionStatus.Failed
            : LostByPlatform(record, pod) ? record.Status
            : SessionStartupFailure.FromPod(pod, ParseRepos(record), record: record)?.Terminal == true
            ? SessionStatus.Failed : pod?.Status?.Phase ?? record.Status;

    /// <summary>
    /// A pod that ended while its agent still said Running: the platform took it, and the
    /// interruption recovery restarts it (docs/session-interruption-recovery.md). Recording that as
    /// "Failed: agent start: Error" — what every list did after a node restart — made the session
    /// look broken and kept it from being restarted.
    /// </summary>
    private static bool LostByPlatform(SessionRecord record, V1Pod? pod)
        => pod is not null && record.Status == SessionStatus.Running && record.Mode != SessionMode.Scheduled
            && SessionInterruptionPolicy.Classify(pod, DateTime.UtcNow, TimeSpan.MaxValue) == PodCondition.Lost;

    private async Task ObserveFailureAsync(SessionRecord record, V1Pod? pod, CancellationToken ct)
    {
        if (record.StartFiles?.Expired == true) return;
        var failure = SessionStartupFailure.FromPod(pod, ParseRepos(record), ResourceBounds.Memory(_opts).Ceiling, record);
        // Keep the last diagnostic when a finished pod is collected, but discard a transient
        // image/scheduling warning once the same pod becomes healthy.
        if (pod is null || LostByPlatform(record, pod)) return;
        if (pod.Status?.Phase == "Failed" && pod.Metadata.Annotations?.TryGetValue(StartAnnotation, out var launch) == true &&
            NeverRan(pod)) await _store.NoteUnstartedAsync(record.Id, launch, ct);
        var reason = failure?.Message;
        if (reason == record.FailureReason) return;
        await _store.SetFailureReasonAsync(record.Id, reason, failure?.Terminal == true, ct);
        record.StartProblemAt = reason is null ? null : record.StartProblemAt ?? DateTime.UtcNow;
        record.FailureReason = reason;
        if (failure?.Terminal == true) record.Status = SessionStatus.Failed;
    }

    private async Task<bool> SessionHasEphemeralMcpAsync(string sessionId, CancellationToken ct) =>
        (await _ephemeralApiMcps.ListBySessionAsync(sessionId, ct)).Count > 0;

    private async Task<SessionInfo> ToInfoAsync(
        SessionRecord r, string phase, string? podIp, BrowserSummary? browser = null, CancellationToken ct = default) =>
        ToInfo(r, phase, podIp, browser, await SessionHasEphemeralMcpAsync(r.Id, ct)) with
        { EffectiveSecrets = await SecretProvenanceAsync(r, ct) };

    private async Task<IReadOnlyList<SessionSecretProvenance>> SecretProvenanceAsync(SessionRecord r, CancellationToken ct)
    {
        var effective = await SessionSecretIdsAsync(r.Owner, r, ct);
        return SecretProvenance(r, await ListSessionSecretsAsync(r.Owner, ct),
            await ProjectSecretIdsAsync(r.Owner, r.ProjectId, ct)).Where(s => effective.Contains(s.Id)).ToList();
    }

    private static IReadOnlyList<SessionSecretProvenance> SecretProvenance(SessionRecord r, IReadOnlyList<SessionSecretInfo> stored, IReadOnlyList<string> projectIds)
    {
        var selected = SessionSecretSelection.Parse(r.SecretIdsJson) ?? (r.ProjectId is null ? [] : projectIds);
        if (r.ProjectId is not null) selected = selected.Where(projectIds.Contains).ToList();
        var grants = SessionSecretGrants.Parse(r.SecretGrantIdsJson);
        var ids = selected.Concat(grants.Select(g => g.SecretId));
        if (SessionSecretSelection.Parse(r.SecretCeilingJson) is { } ceiling) ids = ids.Where(ceiling.Contains);
        return stored.Where(s => ids.Contains(s.Id)).Select(s =>
        {
            var grant = grants.FirstOrDefault(g => g.SecretId == s.Id);
            return new SessionSecretProvenance(s.Id, s.Name, s.Delivery, grant?.Source ?? "project",
                selected.Contains(s.Id) || grant?.InheritToChildren == true, s.Notice);
        }).ToList();
    }

    private SessionInfo ToInfo(
        SessionRecord r, string phase, string? podIp, BrowserSummary? browser = null, bool hasEphemeralMcp = false) => new()
    {
        ExecutionGeneration = r.ExecutionGeneration, ProviderSwitchPending = r.ProviderSwitchPending,
        Url = SessionUrl.For(_frontendOrigin, r.Id), SystemPrompt = r.SystemPrompt,
        Id = r.Id, Title = r.Title, Description = r.Description, Owner = r.Owner,
        Mode = r.Mode, UiMode = r.UiMode, RepoUrl = r.RepoUrl,
        Repos = ParseRepos(r),
        HasMcp = SessionMcpConfig.HasMcp(r.McpConfigJson, ParseMcpServerIds(r), hasEphemeralMcp),
        McpConfigJson = r.McpConfigJson, McpServerIds = ParseMcpServerIds(r),
        SaveWarning = r.SaveWarning, WarningSaveTime = r.WarningSaveTime,
        MaintenanceInProgress = r.MaintenanceUntil > DateTime.UtcNow,
        WaitingForFiles = r.StartFiles is { Released: null, Expired: false } start
            ? new(start.Files.Count(file => file.Id is null || file.Id == start.FailedId), start.Files.Length, start.Deadline, start.Confirmed, start.ReadFailed)
            : null,
        StartProblem = StartProblem.Describe(phase, r.StartFiles?.Expired == true ? StartFiles.TimeoutReason : r.FailureReason, r.StartProblemAt),
        FailureReason = r.StartFiles?.Expired == true ? StartFiles.TimeoutReason : string.IsNullOrEmpty(r.FailureReason) ? null : SessionStartupFailure.Redact(r.FailureReason),
        StoppedBy = r.RunStop?.StoppedBy,
        Phase = phase, PodIp = podIp, CreatedAt = r.CreatedAt, Schedule = r.Schedule,
        TimeZone = r.Mode == SessionMode.Scheduled ? r.TimeZone : null,
        NextRunAt = r.Mode == SessionMode.Scheduled ? SessionSchedule.NextRun(r.Schedule, DateTimeOffset.UtcNow, r.TimeZone) : null,
        ProjectId = r.ProjectId, ParentSessionId = r.ParentSessionId, Prompt = r.Prompt, AllowedTools = ParsePolicy(r).AllowedTools,
        Agent = r.Agent, AuthMode = r.AuthMode, OpenClawApiKeySource = r.OpenClawApiKeySource,
        ModelEndpointUrl = r.ModelEndpointUrl, ModelName = r.ModelName, ModelEffort = r.ModelEffort, ReportedModel = r.ReportedModel,
        RuntimeMcpProblems = r.RuntimeMcpProblems, RuntimeNotices = r.RuntimeNotices, RepositorySettingsReport = r.RepositorySettingsReport,
        CredentialId = r.CredentialId, ResolvedCredentialId = r.ResolvedCredentialId,
        GitPatIds = GitPatSelection.Parse(r.GitPatIdsJson),
        SecretIds = SessionSecretSelection.Parse(r.SecretIdsJson),
        SecretGrantIds = SessionSecretGrants.Ids(r.SecretGrantIdsJson),
        SecretGrants = SessionSecretGrants.Parse(r.SecretGrantIdsJson).Select(g => g with { Answers = null, WidenedCeiling = false }).ToList(),
        Policy = ParsePolicy(r),
        QuestionPending = r.NeedsAnswer,
        QuestionOpen = r.DialogOpen,
        QuestionTitle = r.DialogTitle,
        AutoUpdateRuntimeImages = r.AutoUpdateRuntimeImages,
        CanResume = SessionStatus.CanResume(r.Mode, phase),
        CanConvertToInteractive = SessionStatus.CanConvertToInteractive(r.Mode, phase),
        ConvertedFrom = r.ConvertedFrom,
        Image = r.Image, CommitTrailer = r.CommitTrailer, RepositorySettings = r.RepositorySettings, RunAsRoot = r.RunAsRoot, AutoApprove = r.AutoApprove, ScheduledBrowser = r.ScheduledBrowser, Cpu = r.Cpu, Memory = r.Memory,
        RoutineUploadSites = r.ScheduledBrowser ? r.RoutineUploadSites.Keys.Order().ToArray() : null,
        CpuLimit = r.CpuLimit, MemoryLimit = r.MemoryLimit,
        Resources = EffectiveResources(r.Cpu, r.CpuLimit, r.Memory, r.MemoryLimit),
        Browser = browser ?? BrowserSummary.Stopped,
        AutoDeleteAfterSeconds = r.AutoDeleteAfterSeconds, AutoDeleteFrom = r.AutoDeleteFrom,
        ExpiresAt = SessionExpiry.ExpiresAt(r), LastActivityAt = SessionActivity.Last(r),
        AccountFailover = AccountFailoverMode.Display(r.AccountFailover)
    };

    /// <summary>What a pod started now gets for these stored values (docs/session-resources.md).</summary>
    private EffectiveSessionResources EffectiveResources(string? cpu, string? cpuLimit, string? memory, string? memoryLimit)
    {
        var (cpuRequest, cpuMax) = SessionResources.EffectivePair(cpu, cpuLimit, ResourceBounds.Cpu(_opts));
        var (memoryRequest, memoryMax) = SessionResources.EffectivePair(memory, memoryLimit, ResourceBounds.Memory(_opts));
        return new EffectiveSessionResources(cpuRequest, cpuMax, memoryRequest, memoryMax);
    }

    /// <summary>
    /// Whether the live pod runs with other resources than the record now resolves to: an edit
    /// was saved without restarting, or the operator moved the bounds. False without a live pod,
    /// whose next start uses the record anyway. Compared as amounts, so "1" matches "1000m".
    /// </summary>
    private bool ResourcesPendingRestart(SessionRecord rec, V1Pod? pod)
    {
        if (pod?.Metadata?.DeletionTimestamp is not null || pod?.Status?.Phase is not ("Pending" or "Running")) return false;
        var agent = pod.Spec?.Containers?.FirstOrDefault(c => c.Name == "agent");
        if (agent?.Resources is not { } live) return false;
        var want = EffectiveResources(rec.Cpu, rec.CpuLimit, rec.Memory, rec.MemoryLimit);
        static string? Read(IDictionary<string, ResourceQuantity>? values, string key) =>
            values is not null && values.TryGetValue(key, out var quantity) ? quantity.ToString() : null;
        return !SessionResources.SameAmount(Read(live.Requests, "cpu"), want.CpuRequest)
            || !SessionResources.SameAmount(Read(live.Limits, "cpu"), want.CpuLimit)
            || !SessionResources.SameAmount(Read(live.Requests, "memory"), want.MemoryRequest)
            || !SessionResources.SameAmount(Read(live.Limits, "memory"), want.MemoryLimit);
    }

    private V1ObjectMeta Meta(string name, string owner, string id, string component,
        string? title = null)
    {
        var labels = new Dictionary<string, string>
        {
            [OwnerLabel] = Sanitize(owner), [SessionLabel] = id, [ComponentLabel] = component
        };
        return new V1ObjectMeta
        {
            Name = name, NamespaceProperty = _opts.Namespace, Labels = labels,
            Annotations = title is null ? null : new Dictionary<string, string>
            {
                ["agenthub.dev/title"] = title
            }
        };
    }

    private async Task<V1Pod?> TryReadPodAsync(string name, CancellationToken ct)
    {
        try { return await _k8s.CoreV1.ReadNamespacedPodAsync(name, _opts.Namespace, cancellationToken: ct); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return null; }
    }

    private async Task TryDeletePodAsync(string name, CancellationToken ct, int gracePeriodSeconds = 5)
    {
        try { await _k8s.CoreV1.DeleteNamespacedPodAsync(name, _opts.Namespace, gracePeriodSeconds: gracePeriodSeconds, cancellationToken: ct); } catch { }
    }

    private async Task<V1Secret?> ReadSecretOrNullAsync(string name, CancellationToken ct)
    {
        try { return await _k8s.CoreV1.ReadNamespacedSecretAsync(name, _opts.Namespace, cancellationToken: ct); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.NotFound) { return null; }
    }

    private async Task<V1Secret> UpsertSecretAsync(V1Secret secret, CancellationToken ct)
    {
        try { return await _k8s.CreateSecretAsync(secret, _opts.Namespace, ct); }
        catch (k8s.Autorest.HttpOperationException e) when (e.Response.StatusCode == System.Net.HttpStatusCode.Conflict)
        {
            return await _k8s.ReplaceSecretAsync(secret, _opts.Namespace, ct);
        }
    }

    private static string CredsSecretName(string owner) => $"creds-{Sanitize(owner)}";
    /// <summary>The owner's secret store; never mounted, see <see cref="SessionSecretStore"/>.</summary>
    private static string UserSecretsName(string owner) => $"usersecrets-{Sanitize(owner)}";
    public static string ProviderSecretName(string owner, AgentKind agent) => agent switch
    {
        AgentKind.Claude => $"claude-{Sanitize(owner)}",
        AgentKind.Codex => $"codex-{Sanitize(owner)}",
        AgentKind.Cursor => $"cursor-{Sanitize(owner)}",
        AgentKind.OpenClaw => $"openclaw-{Sanitize(owner)}",
        AgentKind.OpenCode => $"opencode-{Sanitize(owner)}",
        _ => throw new ArgumentException("Unsupported agent kind.", nameof(agent))
    };

    private static string Sanitize(string owner)
    {
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(owner)))[..16].ToLowerInvariant();
        return $"u-{hash}";
    }

    private static string RandomToken() => Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();

    private static string? Normalize(string? pem) => pem is null ? null : pem.Replace("\r\n", "\n").TrimEnd() + "\n";
}

public sealed class AgentHubOptions
{
    public bool WorkspaceVolumePersistent { get; set; }
    public bool RepositoryProviderSwitchEnabled { get; set; }
    public string WorkspaceVolumeSize { get; set; } = "10Gi";
    public string? WorkspaceVolumeStorageClass { get; set; }

    public string Namespace { get; set; } = "agenthub-sessions";
    /// <summary>Legacy Claude image option; used when ClaudeAgentImage is unset.</summary>
    public string AgentImage { get; set; } = "";
    public string ClaudeAgentImage { get; set; } = "";
    public string CodexAgentImage { get; set; } = "";
    public string CursorAgentImage { get; set; } = "";
    public string OpenClawAgentImage { get; set; } = "";
    public string OpenCodeAgentImage { get; set; } = "";
    public int AgentPort { get; set; } = 7681;
    public string GitCloneImage { get; set; } = "alpine/git:2.45.2";
    /// <summary>Pull policy for the agent/runtime image. Set "Always" when the agent
    /// image uses a moving tag (e.g. :latest) so nodes don't serve a stale cache.</summary>
    public string AgentImagePullPolicy { get; set; } = "IfNotPresent";
    public string ImagePullSecret { get; set; } = "";
    public string RuntimeClassName { get; set; } = "";
    public string TrustedCaConfigMap { get; set; } = "";
    public string MaxCpu { get; set; } = "2";
    public string MaxMemory { get; set; } = "4Gi";
    /// <summary>Smallest request a session may ask for (docs/session-resources.md): below it the
    /// pod reserves next to nothing on its node and is among the first evicted.</summary>
    public string MinCpu { get; set; } = "50m";
    public string MinMemory { get; set; } = "256Mi";
    /// <summary>The most CPU/memory a session may set as its own limit (#215); empty = MaxCpu /
    /// MaxMemory, the limit of every session that sets none. Raising it lets an owner give one
    /// session more without raising the limit of all of them.</summary>
    public string CpuLimitCeiling { get; set; } = "";
    public string MemoryLimitCeiling { get; set; } = "";
    /// <summary>Users may specify a custom container image for their session.</summary>
    public bool AllowCustomImage { get; set; } = true;
    public bool AutoUpdateRuntimeImages { get; set; }
    /// <summary>Users may run their session as root (namespace needs PSA "baseline").</summary>
    public bool AllowRootSessions { get; set; } = true;
    /// <summary>Grace period (seconds) when pausing a session, so the agent can upload
    /// its state to S3 before the container is killed.</summary>
    public int PauseGracePeriodSeconds { get; set; } = 30;
    /// <summary>Inject the built-in skill-library MCP server into every session, so the
    /// agent can search, upload and version skills. An inline server entry with the
    /// same name ("skill-library") overrides the injected one.</summary>
    public bool SkillLibraryMcp { get; set; } = true;
    /// <summary>Enable Claude Code OpenTelemetry metrics export (token/cost usage) from session pods.</summary>
    public bool TelemetryEnabled { get; set; } = true;
    /// <summary>Optional OTLP endpoint base override. Empty = derive from CallbackBaseUrl
    /// (the internal backend service); the OTEL SDK appends "/v1/metrics".</summary>
    public string TelemetryOtlpEndpoint { get; set; } = "";
    /// <summary>Max concurrent non-terminal sessions per owner (Pending|Running|Paused|Scheduled).
    /// Values &lt;= 0 are treated as the default (20).</summary>
    public int MaxRunningSessionsPerOwner { get; set; } = SessionSoftLimit.DefaultMax;
    /// <summary>Inject the in-pod agenthub_sessions MCP and allow internal spawn.</summary>
    public bool SpawnMcpEnabled { get; set; } = true;
    /// <summary>Percent of a provider rate-limit window at which a Claude session reports its
    /// account as at its limit (docs/account-limits.md). 100 reports the limit itself; lower
    /// values switch accounts early and spend a second window on work the first could still do.</summary>
    public int AccountLimitThreshold { get; set; } = 100;
    /// <summary>Minutes a session's turn may go without progress before the Workspace shows it as
    /// possibly stuck, with Interrupt (docs/stalled-turns.md); 0 turns the notice off.</summary>
    public int StalledTurnNoticeMinutes { get; set; } = 20;
    /// <summary>Minutes without progress after which the runtime interrupts an Autonomous or
    /// Scheduled run, which nobody watches; 0 turns it off. Never applies to Interactive sessions.</summary>
    public int StalledTurnInterruptMinutes { get; set; } = 60;
    /// <summary>MiB of a session's transcript kept for its readable history: read from storage,
    /// followed live and uploaded by the pod (docs/transcripts.md, #620). Clamped to
    /// <see cref="TranscriptTail.MinMiB"/>..<see cref="TranscriptTail.MaxMiB"/>.</summary>
    public int HistoryMaxMiB { get; set; } = TranscriptTail.DefaultMiB;
}

public sealed class TaskChangedException() : InvalidOperationException("The task changed elsewhere.");
