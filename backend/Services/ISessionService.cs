using AgentHub.Api.Models;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

public interface ISessionService
{
    Task StoreCredentialsAsync(string owner, UserCredentials creds, CancellationToken ct = default);
    /// <summary>Which credential fields have a stored value (never the values themselves).</summary>
    Task<CredentialStatus> GetCredentialStatusAsync(string owner, CancellationToken ct = default);
    /// <summary>Persists a user's provider CLI subscription credentials so new sessions
    /// can start without another login.</summary>
    Task StoreProviderCredentialsAsync(string owner, AgentKind agent, string json, CancellationToken ct = default);

    /// <summary>
    /// Forgets a stored provider login. Nothing else could: the runtimes capture these from a
    /// session's own state and upload them, so a credential that stopped working — a truncated
    /// paste, an expired token — was restored into every new session with no way to clear it
    /// short of deleting the Secret by hand.
    ///
    /// Idempotent: a caller should not have to check first, and the status code must not reveal
    /// whether a login existed.
    /// </summary>
    Task DeleteProviderCredentialsAsync(string owner, AgentKind agent, CancellationToken ct = default);

    /// <summary>Stores a git PAT for a host, or rotates the one already stored for that host.
    /// Throws <see cref="ArgumentException"/> for an invalid kind, host or token.</summary>
    Task<GitPatInfo> UpsertGitPatAsync(string owner, UpsertGitPatRequest request, CancellationToken ct = default)
        => throw new NotSupportedException();
    /// <summary>Removes a stored git PAT by id. Idempotent: an unknown id is not an error.</summary>
    Task DeleteGitPatAsync(string owner, string id, CancellationToken ct = default)
        => throw new NotSupportedException();

    /// <summary>The owner's stored secrets (docs/session-secrets.md): names, delivery and
    /// description, never a value. Default empty for test doubles that store none.</summary>
    Task<IReadOnlyList<SessionSecretInfo>> ListSessionSecretsAsync(string owner, CancellationToken ct = default)
        => Task.FromResult<IReadOnlyList<SessionSecretInfo>>(Array.Empty<SessionSecretInfo>());
    /// <summary>The pod snapshots all variables together. A changed copy cannot identify which one changed.</summary>
    Task<bool> SecretEnvironmentChangedAsync(string sessionId, CancellationToken ct = default)
        => Task.FromResult(false);
    /// <summary>Stores a secret or updates the one with the same name, then brings every running
    /// session that receives it up to date. Throws <see cref="ArgumentException"/> for an invalid
    /// name, delivery or value.</summary>
    Task<SessionSecretInfo> UpsertSessionSecretAsync(string owner, UpsertSessionSecretRequest request,
        CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>Removes a secret, from the store and from every running session. Idempotent.</summary>
    Task DeleteSessionSecretAsync(string owner, string id, CancellationToken ct = default)
        => throw new NotSupportedException();
    /// <summary>
    /// The secret ids a session in <paramref name="projectId"/> with the given selection receives
    /// right now — what a token scope and a spawning parent are checked against. Lenient, like a
    /// spawn: removed ids and ids outside the project drop out rather than throw, because it also
    /// answers for stored selections; a create request is validated strictly on its own. Default
    /// empty, so a test double without secrets hands none on.
    /// </summary>
    Task<IReadOnlyList<string>> ResolveSessionSecretIdsAsync(string owner, string? projectId,
        IReadOnlyList<string>? requested, CancellationToken ct = default)
        => Task.FromResult<IReadOnlyList<string>>(Array.Empty<string>());
    /// <summary>Rewrites the secret copies of the owner's sessions from the current store, project
    /// and session selections — after a project's selection changed. Default no-op.</summary>
    Task SyncSessionSecretsAsync(string owner, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>The owner's retry for withdrawn copies (#303): runs the strict sync and returns the
    /// session. Throws <see cref="SessionSecretCopiesPendingException"/> while copies stay unwritable.</summary>
    Task<SessionInfo> ResyncSessionSecretsAsync(string owner, string id, CancellationToken ct = default)
        => throw new NotSupportedException();
    /// <summary>The library MCP servers <paramref name="ids"/> names, for a project to select. Throws
    /// <see cref="ArgumentException"/> for one the owner cannot use, unless <paramref name="current"/> has it already.</summary>
    Task<IReadOnlyList<ProjectMcpServer>> SelectProjectMcpServersAsync(string owner, IReadOnlyCollection<string> ids,
        IReadOnlyList<ProjectMcpServer>? current = null, CancellationToken ct = default)
        => throw new NotSupportedException();
    /// <summary>The projects with <see cref="ProjectMcpServer.Problem"/> filled in. Default: as they are.</summary>
    Task<IReadOnlyList<ProjectInfo>> WithMcpProblemsAsync(string owner, IReadOnlyList<ProjectInfo> projects, CancellationToken ct = default)
        => Task.FromResult(projects);
    /// <summary>The scheduled sessions of a project.</summary>
    Task<IReadOnlyList<string>> ListProjectRoutinesAsync(string owner, string projectId, CancellationToken ct = default)
        => Task.FromResult<IReadOnlyList<string>>([]);
    /// <summary>Writes the MCP configuration the next runs of these routines mount. A run in progress goes on.
    /// Throws <see cref="RoutineMcpPendingException"/> when one could not be written.</summary>
    Task SyncRoutineMcpAsync(string owner, IReadOnlyCollection<string> sessionIds, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>The same for every routine, whoever owns it, that has this library MCP server, after the entry was
    /// changed, deleted or shared with fewer people. Only ordinary edits can skip unrelated pending repairs.</summary>
    Task SyncMcpServerAsync(string serverId, CancellationToken ct = default, bool includePending = true) => Task.CompletedTask;
    /// <summary>The request of a session another one starts, held to the MCP servers <paramref name="parent"/> has
    /// (docs/project-mcp-servers.md, "Child sessions"). Naming another library server is refused with
    /// <see cref="CredentialScopeException.McpServerNotAllowed"/>.</summary>
    Task<CreateSessionRequest> LimitChildMcpAsync(Persistence.SessionRecord parent, CreateSessionRequest child, CancellationToken ct = default)
        => Task.FromResult(child);
    /// <summary>Refuses a project selection under which the project, or one of its sessions, would
    /// receive two secrets landing in the same place (#253). <paramref name="projectId"/> is null
    /// for a project being created. Default no-op, for test doubles without secrets.</summary>
    Task EnsureProjectSecretsFitAsync(string owner, string? projectId, string projectName,
        IReadOnlyList<string> secretIds, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>The text with the values of the secrets this session holds masked, for messages a
    /// hook sends on to the chat relays. Default unchanged, for test doubles without secrets.</summary>
    Task<string> MaskSessionSecretsAsync(string sessionId, string text, CancellationToken ct = default)
        => Task.FromResult(text);
    Task<bool> HasBrowserGrantAsync(Persistence.SessionRecord session, string name, CancellationToken ct)
        => throw new NotSupportedException();
    Task<bool> RememberBrowserUseAsync(Persistence.SessionRecord session, string secretId)
        => throw new NotSupportedException();
    Task<(bool Restricted, IReadOnlyList<BrowserSecret> Used)> PrepareBrowserAsync(Persistence.SessionRecord session, CancellationToken ct)
        => throw new NotSupportedException();
    /// <summary>The secret of that name the session may have typed into its browser, with its value for the browser
    /// pod alone. Null when it has none, or one that is delivered another way.</summary>
    Task<BrowserSecret?> BrowserSecretAsync(Persistence.SessionRecord session, string name, CancellationToken ct = default)
        => Task.FromResult<BrowserSecret?>(null);
    /// <summary>The same with everything the owner stored, whichever session holds it: for texts about several
    /// sessions, or about deleted ones. Kept for a short time.</summary>
    Task<Func<string, string>> OwnerMaskAsync(string owner, CancellationToken ct = default) => Task.FromResult<Func<string, string>>(text => text);
    /// <summary>The same for several texts of one session, which share one look at its copies.</summary>
    async Task<IReadOnlyList<string>> MaskSessionTextsAsync(string sessionId, IReadOnlyList<string> texts, CancellationToken ct = default)
    {
        var masked = new List<string>(texts.Count);
        foreach (var text in texts) masked.Add(await MaskSessionSecretsAsync(sessionId, text, ct));
        return masked;
    }
    /// <summary>What the session receives right now, grants included — the ceiling a spawned child
    /// is held to. Default: the selection alone, for test doubles without grants.</summary>
    Task<IReadOnlyList<string>> SessionSecretIdsAsync(string owner, Persistence.SessionRecord session,
        CancellationToken ct = default)
        => ResolveSessionSecretIdsAsync(owner, session.ProjectId, SessionSecretSelection.Parse(session.SecretIdsJson), ct);
    /// <summary>Whether <see cref="GrantSessionSecretAsync"/> would accept this secret, with the same
    /// exceptions. Writes nothing.</summary>
    /// <param name="change">What the secret is about to become, checked together with the grant.</param>
    Task EnsureSecretGrantFitsAsync(string owner, string sessionId, string secretId, UpsertSessionSecretRequest? change,
        CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>
    /// Gives a session a stored secret in answer to its own request, and delivers it at once where
    /// that is possible. The session's ceiling, if it has one, grows by this secret: the owner
    /// answered for this session alone. Throws <see cref="KeyNotFoundException"/> (no such
    /// session) or <see cref="ArgumentException"/> (no such secret, a name clash, a scheduled session).
    /// Returns once the session's copies hold the secret as it is stored now; throws when they could not be written.
    /// </summary>
    /// <param name="answer">The answer's claim, checked and stored in the same write as the grant. Its name is what
    /// <see cref="WithdrawAnsweredSecretAsync"/> looks for. Throws <see cref="Persistence.SecretAnswerClaimLostException"/>.</param>
    Task<SessionSecretGrant> GrantSessionSecretAsync(string owner, string sessionId, string secretId,
        Persistence.SecretAnswerClaim? answer = null, CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>Takes back what that answer added when it did not stand (#827), the ceiling included, and brings
    /// the session's copies up to date. False when there was nothing of it. Idempotent, and strict: it
    /// throws while a copy may still hold the value.</summary>
    Task<bool> WithdrawAnsweredSecretAsync(string owner, string sessionId, string secretId, string answer,
        CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>Removes the secret an answer had stored from the store, unless a session or a project was given it
    /// meanwhile; false then. Leaves the sessions' copies to <see cref="SyncSessionSecretsAsync"/>.</summary>
    async Task<bool> RemoveUnusedSecretAsync(string owner, string secretId)
    {
        await DeleteSessionSecretAsync(owner, secretId);
        return true;
    }

    /// <summary>
    /// Stores a login a session pod uploaded, into the account it belongs to — the one the session
    /// had mounted, one with the same identity, or a new one (docs/provider-accounts.md). Returns
    /// the account id the session should be attached to from now on. The default forwards to
    /// <see cref="StoreProviderCredentialsAsync"/> so a test double without accounts keeps working.
    /// </summary>
    async Task<string?> StoreProviderLoginAsync(string owner, AgentKind agent, string json,
        ProviderAccountIdentity? identity, string? mountedCredentialId, CancellationToken ct = default)
    {
        await StoreProviderCredentialsAsync(owner, agent, json, ct);
        return mountedCredentialId;
    }

    /// <summary>Every stored provider account of the owner, keyed by agent name. Never the files.</summary>
    Task<IReadOnlyDictionary<string, IReadOnlyList<ProviderAccountInfo>>> ListProviderAccountsAsync(
        string owner, CancellationToken ct = default) => throw new NotSupportedException();

    /// <summary>Renames an account or makes it the default. Null when the account does not exist.</summary>
    Task<ProviderAccountInfo?> UpdateProviderAccountAsync(string owner, AgentKind agent, string id,
        UpdateProviderAccountRequest req, CancellationToken ct = default) => throw new NotSupportedException();

    /// <summary>Stores a Claude setup token: as a new account, or with <paramref name="id"/> in place of the token of that
    /// one, whose running sessions then restart on it. Throws <see cref="ArgumentException"/> for what is no setup token
    /// and <see cref="KeyNotFoundException"/> for an unknown account.</summary>
    Task<StoredSetupToken> StoreSetupTokenAsync(string owner, string? id, StoreSetupTokenRequest req, CancellationToken ct = default)
        => throw new NotSupportedException();

    /// <summary>A session's setup token was refused. Returns the account's name the first time, else null.</summary>
    Task<string?> MarkSetupTokenRefusedAsync(SessionRecord session, string fingerprint, CancellationToken ct = default)
        => Task.FromResult<string?>(null);

    /// <summary>Forgets one account. Idempotent, like <see cref="DeleteProviderCredentialsAsync"/>.</summary>
    Task DeleteProviderAccountAsync(string owner, AgentKind agent, string id, CancellationToken ct = default)
        => throw new NotSupportedException();

    /// <summary>
    /// Records that an account hit its usage limit until <paramref name="until"/>
    /// (docs/account-limits.md). Null when the account does not exist. Default throws so the
    /// test doubles that never see a limit keep compiling.
    /// </summary>
    Task<ProviderAccountInfo?> MarkProviderAccountExhaustedAsync(string owner, AgentKind agent, string id,
        DateTime until, string? reason, CancellationToken ct = default) => throw new NotSupportedException();

    /// <summary>
    /// Moves a running Subscription session to another of the owner's accounts: records the choice
    /// and hands the file to the pod, which restarts its agent with resume. Throws
    /// <see cref="KeyNotFoundException"/> (no such session), <see cref="ArgumentException"/> (no
    /// such account, or a session this does not apply to), <see cref="InvalidOperationException"/>
    /// (not running) or <see cref="HttpRequestException"/> (the pod did not take the file).
    /// </summary>
    Task<SessionInfo> SwitchSessionCredentialAsync(string owner, string id, string credentialId,
        CancellationToken ct = default) => throw new NotSupportedException();

    /// <summary>
    /// The same switch with a reason the pod shows in place of its generic "account switched"
    /// line — what the automatic failover passes (docs/account-limits.md). Default forwards to
    /// the plain switch so a test double implementing that one still serves both.
    /// </summary>
    Task<SessionInfo> SwitchSessionCredentialAsync(string owner, string id, string credentialId, string? reason,
        CancellationToken ct = default) => SwitchSessionCredentialAsync(owner, id, credentialId, ct);

    /// <summary>
    /// Stores which git tokens a session uses and installs them in its pod when it is running
    /// (docs/git-credentials.md). Throws <see cref="KeyNotFoundException"/> (no such session) or
    /// <see cref="ArgumentException"/> (unknown id, two tokens for one host).
    /// </summary>
    Task<GitPatSwitchResult> SwitchSessionGitPatsAsync(string owner, string id, IReadOnlyList<string>? gitPatIds,
        CancellationToken ct = default) => throw new NotSupportedException();

    Task<SessionInfo> CreateSessionAsync(string owner, CreateSessionRequest req, CancellationToken ct = default);
    /// <summary>The same for a sender that may have to ask again because it got no answer: one key, one session
    /// (docs/session-creation.md). Goes on when the sender's connection ends after the session was stored.</summary>
    Task<SessionInfo> CreateSessionOnceAsync(string owner, CreateSessionRequest req, Guid key, CancellationToken ct = default) =>
        CreateSessionAsync(owner, req, ct);
    /// <summary>The session of a creation request, or null when none is stored for it.</summary>
    Task<SessionInfo?> FindCreatedAsync(string owner, Guid key, CancellationToken ct = default) => Task.FromResult<SessionInfo?>(null);
    /// <summary>Of these sessions, the routines whose schedule the cluster does not have, or did not answer about.</summary>
    Task<IReadOnlyDictionary<string, ScheduleCheck>> CheckSchedulesAsync(IReadOnlyCollection<string> ids, CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyDictionary<string, ScheduleCheck>>(new Dictionary<string, ScheduleCheck>());
    Task<SessionInfo> CreateScheduleAgainAsync(string owner, string id, CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>The same, and gives a routine whose schedule was never confirmed its schedule.</summary>
    Task<SessionInfo?> CompleteCreatedAsync(string owner, Guid key, CancellationToken ct = default) => FindCreatedAsync(owner, key, ct);
    Task<SessionInfo> DuplicateSessionAsync(string owner, string id, DuplicateSessionRequest request, CancellationToken ct = default);
    Task<SessionInfo> UpdateRuntimeImageAsync(string owner, string id, CancellationToken ct = default)
        => throw new NotSupportedException();
    Task<SessionInfo> AcceptSavedStateAsync(string owner, string id, string version, bool update, CancellationToken ct)
        => throw new NotSupportedException();
    Task<SessionInfo> PauseAndResumeRuntimeImageAsync(string owner, string id, CancellationToken ct = default)
        => throw new NotSupportedException();
    /// <summary>Restarts a running interactive session (pause, resume) so its pod gets the stored
    /// CPU/memory; a no-op when it already has them (docs/session-resources.md).</summary>
    Task<SessionInfo> ApplyResourcesWithSaveAsync(string owner, string id, string? accepted, CancellationToken ct)
        => throw new NotSupportedException();
    Task<SessionInfo> ApplyResourcesAsync(string owner, string id, CancellationToken ct = default)
        => throw new NotSupportedException();
    Task<SessionInfo> ResumeSessionAsync(string owner, string id, CancellationToken ct = default);
    /// <summary>Pauses a running session: uploads its state, removes the pod and marks it "Paused".
    /// A paused session is resumable via the normal resume path.</summary>
    Task<SessionInfo> PauseSessionAsync(string owner, string id, CancellationToken ct = default);
    /// <summary>
    /// Waits until the session's pod is gone, so the state archive it uploads while stopping is
    /// final. A pause returns as soon as the pod is told to stop. Default: nothing to wait for,
    /// for test doubles without pods.
    /// </summary>
    Task WaitForPodGoneAsync(string owner, string id, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>
    /// Continues a finished or paused autonomous session as an interactive one, by rewriting the
    /// record and resuming it (docs/session-mode-conversion.md). Throws
    /// <see cref="KeyNotFoundException"/> (no such session), <see cref="ArgumentException"/>
    /// (unknown target mode, UI mode the agent does not support) or
    /// <see cref="InvalidOperationException"/> (not autonomous, or not finished/paused). Default
    /// throws so the many test doubles that never convert keep compiling.
    /// </summary>
    Task<SessionInfo> ConvertSessionAsync(string owner, string id, ConvertSessionRequest req,
        CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>The same for a caller that already holds the session's <see cref="ISessionExpiryLock"/> and passes it as
    /// <paramref name="held"/>, which is checked. The lock cannot be taken twice, not even by its holder, so the ordinary conversion
    /// would refuse such a caller every time.</summary>
    Task<SessionInfo> ConvertHeldSessionAsync(string owner, string id, ConvertSessionRequest req, SessionLease held,
        CancellationToken ct = default) => ConvertSessionAsync(owner, id, req, ct);
    /// <summary>Partial update of session settings; non-title changes apply on the next resume.</summary>
    Task<SessionInfo> UpdateSessionAsync(string owner, string id, UpdateSessionRequest req, CancellationToken ct = default);
    /// <summary>
    /// Moves a scheduled session to another project (null = none) and replaces the project-bound
    /// part of its workload template, so its next run receives the destination's secrets only
    /// (docs/session-organization.md). An active run is refused with
    /// <see cref="ScheduledRunActiveException"/> unless <paramref name="stopActiveRun"/> is set.
    /// </summary>
    Task<SessionInfo> MoveScheduledSessionAsync(string owner, string id, string? projectId, bool stopActiveRun,
        CancellationToken ct = default) => throw new NotSupportedException();
    Task<IReadOnlyList<SessionInfo>> ListSessionsAsync(string owner, CancellationToken ct = default);
    Task<SessionInfo?> GetSessionAsync(string owner, string id, CancellationToken ct = default);
    /// <summary>Clears the "waiting for reply" flag (e.g. once the user opens the terminal).</summary>
    Task ClearQuestionAsync(string owner, string id, CancellationToken ct = default);
    /// <summary>
    /// Records that the owner (or someone acting for them) used the session, for the idle
    /// countdown of docs/session-expiry.md. Owner-checked like <see cref="ClearQuestionAsync"/>;
    /// a no-op for an unknown session. Default no-op for test doubles.
    /// </summary>
    Task TouchActivityAsync(string owner, string id, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>The terminal scrollback as plain text, control sequences stripped — what people read.</summary>
    Task<string?> GetTranscriptAsync(string owner, string id, CancellationToken ct = default);
    /// <summary>
    /// The terminal scrollback exactly as the agent uploaded it, for a resuming pod to seed its
    /// buffer with. Separate from <see cref="GetTranscriptAsync"/> because the resume used to be
    /// fed the stripped text and re-persist it as raw, degrading the history on every restart.
    /// Default null for test doubles that never resume anything.
    /// </summary>
    Task<string?> GetScrollbackAsync(string owner, string id, CancellationToken ct = default)
        => Task.FromResult<string?>(null);
    /// <summary>
    /// The conversation as the provider recorded it — user, assistant, tool turns — read from
    /// the native transcript the session agent uploads. Null when the session is unknown or no
    /// native transcript exists (a session older than this feature, or a runtime without one),
    /// in which case callers fall back to <see cref="GetTranscriptAsync"/>. Default null for
    /// test doubles.
    /// </summary>
    Task<IReadOnlyList<TranscriptEntry>?> GetConversationAsync(string owner, string id, CancellationToken ct = default)
        => Task.FromResult<IReadOnlyList<TranscriptEntry>?>(null);
    /// <summary>
    /// The provider's transcript file as the agent uploaded it (the S3 copy joined with the newer
    /// Postgres tail), for a resuming pod whose restored file may be older (#146). Default null
    /// for test doubles that never resume anything.
    /// </summary>
    Task<string?> GetTranscriptFileAsync(string owner, string id, CancellationToken ct = default)
        => Task.FromResult<string?>(null);
    /// <summary>
    /// The same file as a stream, which is what the resume endpoint sends: a long session's file
    /// does not fit the backend's memory as one string (#620). Null for an unknown session. The
    /// default wraps <see cref="GetTranscriptFileAsync"/> for test doubles.
    /// </summary>
    async Task<Stream?> OpenTranscriptFileAsync(string owner, string id, CancellationToken ct = default)
        => await GetTranscriptFileAsync(owner, id, ct) is { } text
            ? new MemoryStream(System.Text.Encoding.UTF8.GetBytes(text), writable: false) : null;
    /// <summary>Opens the stored provider state archive — the same tar.gz a resuming pod unpacks
    /// into its home directory, and therefore the conversation history an agent CLI needs to
    /// continue the session off-cluster. Null when the session is unknown or nothing is stored.</summary>
    Task<Stream?> OpenStateArchiveAsync(string owner, string id, CancellationToken ct = default)
        => Task.FromResult<Stream?>(null);
    /// <summary>Overwrites the stored state archive so the next resume continues a conversation
    /// that ran elsewhere. False when no object storage is configured.</summary>
    Task<bool> ReplaceStateArchiveAsync(string owner, string id, Stream content,
        long? contentLength, CancellationToken ct = default) => Task.FromResult(false);
    Task<string?> MintArtifactUploadUrlAsync(string sessionId, string token, string name, CancellationToken ct = default);
    /// <summary>Fresh upload urls for the state archive, scrollback and transcript, for a pod whose
    /// start-time urls are about to expire. Null when the token does not belong to the session.</summary>
    Task<AgentSessionArtifactUrls?> RefreshArtifactUrlsAsync(string sessionId, string token, CancellationToken ct = default)
        => Task.FromResult<AgentSessionArtifactUrls?>(null);
    Task DeleteSessionAsync(string owner, string id, CancellationToken ct = default);
    /// <summary>Returns once every write to these sessions' secret copies that was running when it
    /// was called is done (docs/session-secrets.md, "One writer per session").</summary>
    Task WaitForSecretCopyWritersAsync(IReadOnlyCollection<string> sessionIds, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>Deletes every per-user Kubernetes secret (credentials, provider logins,
    /// git OAuth tokens) — part of the account purge. Default no-op for test doubles.</summary>
    Task DeleteUserSecretsAsync(string owner, CancellationToken ct = default) => Task.CompletedTask;
}
