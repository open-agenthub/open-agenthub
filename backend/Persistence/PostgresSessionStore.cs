using AgentHub.Api.Models;
using Npgsql;
using System.Text.Json;

namespace AgentHub.Api.Persistence;

public sealed record AgentMemory(long? Current, long? Peak, long? Anon, long? File,
    long? Max = null, long? Oom = null, long? OomKill = null, long? High = null,
    long? Low = null, long? OomGroupKill = null, long? Limit = null, long? Shmem = null, long? Slab = null);

/// <summary>Persistent session record (registry/status). The actual Claude state lives in S3.</summary>
public sealed class SessionRecord
{
    public long ExecutionGeneration { get; set; }
    public bool ProviderSwitchPending { get; set; }
    public bool WorkspacePersistent { get; set; }
    public required string Id { get; init; }
    public required string Owner { get; init; }
    public string Title { get; set; } = "";
    /// <summary>A copy for a message, which names the session differently than the row does.</summary>
    public SessionRecord Titled(string title)
    {
        var copy = (SessionRecord)MemberwiseClone();
        copy.Title = title;
        return copy;
    }
    /// <summary>What this agent is for — shown in the UI and the project agent directory.</summary>
    public string? Description { get; set; }
    public SessionMode Mode { get; set; }
    /// <summary>UI rendering mode: "terminal" or "chat".</summary>
    public string UiMode { get; set; } = SessionUiMode.Terminal;
    public string? RepoUrl { get; set; }
    public string? Schedule { get; set; }
    public string TimeZone { get; set; } = "Etc/UTC";
    public string? ProjectId { get; set; }
    /// <summary>Optional parent session id for orchestration; null = root. No FK cascade.</summary>
    public string? ParentSessionId { get; set; }
    public string? Prompt { get; set; }
    /// <summary>Extra system-prompt text appended to the agent's own; null = none. Persisted so a
    /// resumed pod is given the same instructions the session was created with.</summary>
    public string? SystemPrompt { get; set; }
    public AgentKind Agent { get; set; } = AgentKind.Claude;
    public AgentAuthMode AuthMode { get; set; } = AgentAuthMode.Auto;
    /// <summary>Which existing API key OpenClaw should use; set only for OpenClaw + ApiKey.</summary>
    public OpenClawApiKeySource? OpenClawApiKeySource { get; set; }
    /// <summary>API base of the self-hosted model server; set only for CustomEndpoint
    /// (docs/custom-model-endpoints.md). The key is in the owner's credential secret, not here.</summary>
    public string? ModelEndpointUrl { get; set; }
    /// <summary>The model id requested from <see cref="ModelEndpointUrl"/>.</summary>
    public string? ModelName { get; set; }
    public string? ModelEffort { get; set; }
    /// <summary>The provider account this session mounts (docs/provider-accounts.md); null = the
    /// default account at each start. Also where a writeback from the pod lands.</summary>
    public string? CredentialId { get; set; }
    /// <summary>
    /// The account the last start actually mounted (docs/account-limits.md). <see cref="CredentialId"/>
    /// is null for a session that follows the default, so without this an unpinned session that
    /// reports a usage limit could not say which login hit it. Written at every spawn.
    /// </summary>
    public string? ResolvedCredentialId { get; set; }
    /// <summary><c>off</c> to keep the session on its account when that hits a usage limit;
    /// null = <c>auto</c>, the hub moves it to another one (docs/account-limits.md).</summary>
    public string? AccountFailover { get; set; }
    /// <summary>JSON array of the git PAT ids the session is built with; null = every stored PAT
    /// (docs/credential-scopes.md). Read at every spawn, so a resume uses the same selection.</summary>
    public string? GitPatIdsJson { get; set; }
    /// <summary>JSON array of the secret ids the session receives; null = its project's selection
    /// (docs/session-secrets.md).</summary>
    public string? SecretIdsJson { get; set; }
    /// <summary>Secrets the owner granted this session by answering its own requests; added to
    /// whatever the selection gives, project or not (docs/session-secrets.md).</summary>
    public string? SecretGrantIdsJson { get; set; }
    /// <summary>The most a request of this session may be granted: the restricted token's secrets
    /// or the spawning parent's, recorded at creation; null = no limit.</summary>
    public string? SecretCeilingJson { get; set; }
    /// <summary>JSON array of the library MCP servers a project may give this session, recorded when another
    /// session started it; null = no limit. Only the owner's move of the session ends it.</summary>
    public string? McpCeilingJson { get; set; }
    public string? AgentPolicyJson { get; set; }
    public string? AllowedToolsJson { get; set; }
    /// <summary>Agent session ID assigned by us (used for --resume).</summary>
    public string AgentSessionId { get; set; } = "";
    /// <summary>Legacy compatibility input; not used by application mappings.</summary>
    public string? ClaudeSessionId { get; init; }
    /// <summary>Pending | Running | Succeeded | Failed | Scheduled.</summary>
    public string Status { get; set; } = "Pending";
    public DateTime? StartProblemAt { get; set; }
    public string? FailureReason { get; set; }
    public string? SaveWarning { get; set; }
    public DateTime? WarningSaveTime { get; set; }
    public DateTime? LastAgentActivityAt { get; set; }
    public DateTime? MaintenanceUntil { get; set; }
    // An edit writes back the ordinary flag only. Otherwise a read during an approval would
    // turn the temporary wait into a permanent "your turn", even after its lease expires.
    public bool QuestionPending { get; set; }
    public bool TerminalApprovalPending { get; set; }
    public bool NeedsAnswer => QuestionPending || TerminalApprovalPending;
    public bool DialogOpen => QuestionOpen || TerminalApprovalPending;
    public string? DialogTitle => QuestionOpen ? QuestionTitle : TerminalApprovalPending ? "Approval waiting in the terminal" : null;
    /// <summary>
    /// A question dialog (a question with choices) is open in the agent CLI (#361). Apart from
    /// <see cref="QuestionPending"/>, which also means "your turn" after a finished turn, a secret
    /// request or a permission notification, so the sidebar could not tell those from a question.
    /// Written only through <see cref="ISessionStore.SetQuestionDialogAsync"/>, never by an Upsert:
    /// an edit writes back a record read earlier and would restore a dialog answered meanwhile.
    /// </summary>
    public bool QuestionOpen { get; set; }
    /// <summary>The open dialog's question, short and masked; null when none is open.</summary>
    public string? QuestionTitle { get; set; }
    public bool? AutoUpdateRuntimeImages { get; set; }
    /// <summary>Custom container image (null = default agent image).</summary>
    public string? Image { get; set; }
    public bool? CommitTrailer { get; set; }
    /// <summary>False leaves the repository's own agent settings out; null is a session from before the choice.</summary>
    public bool? RepositorySettings { get; set; }
    public bool RunAsRoot { get; set; }
    /// <summary>Tool-permission requests are approved without asking. Read per request,
    /// so toggling it applies to an already running session.</summary>
    public bool AutoApprove { get; set; }
    /// <summary>Runs of this scheduled session may use the integrated browser.</summary>
    public bool ScheduledBrowser { get; set; }
    public StartFiles? StartFiles { get; init; }
    public Dictionary<string, string> RoutineUploadSites { get; set; } = [];
    internal bool EffortEdited { get; set; }
    internal bool UploadSitesEdited { get; set; }
    /// <summary>The mode the session had before it was converted to interactive; null = never
    /// converted. Display only (docs/session-mode-conversion.md).</summary>
    public SessionMode? ConvertedFrom { get; set; }
    public string Cpu { get; set; } = "500m";
    public string Memory { get; set; } = "1Gi";
    /// <summary>Null = the instance default limit (docs/session-resources.md).</summary>
    public string? CpuLimit { get; set; }
    public string? MemoryLimit { get; set; }
    /// <summary>MCP configuration (.mcp.json content); null/empty = no MCP servers.</summary>
    public string? McpConfigJson { get; set; }
    /// <summary>JSON array of catalog MCP server ids merged into the effective
    /// config at spawn time. Null = none.</summary>
    public string? McpServerIdsJson { get; set; }
    /// <summary>Repositories to check out, as a JSON array of {url,branch,providerId}. Null = none.
    /// (RepoUrl mirrors the first entry for display and backward compatibility.)</summary>
    public string? ReposJson { get; set; }
    /// <summary>Token the agent pod uses to authenticate against the internal callback.</summary>
    public required string CallbackToken { get; set; }
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    /// <summary>Seconds until the session deletes itself; null = never (docs/session-expiry.md).</summary>
    public int? AutoDeleteAfterSeconds { get; set; }
    /// <summary><c>start</c> or <c>lastActivity</c>: what the countdown is measured from. Null
    /// whenever <see cref="AutoDeleteAfterSeconds"/> is.</summary>
    public string? AutoDeleteFrom { get; set; }
    /// <summary>
    /// When somebody last used the session. Not <see cref="UpdatedAt"/>: the pod rewrites the
    /// row every 30 seconds with its scrollback, so that clock never shows a running session as
    /// idle. Rows older than the column read as <see cref="CreatedAt"/>.
    /// </summary>
    public DateTime LastActivityAt { get; set; } = DateTime.UtcNow;
    /// <summary>When the pod last reported that its agent works. Read only: written by
    /// <see cref="ISessionStore.SetAgentWorkingAsync"/> alone, never with the whole row.</summary>
    public DateTime? AgentWorkingAt { get; set; }
    public AgentMemory? MemorySample { get; set; }
    public DateTime? MemorySampleAt { get; set; }
    public string? ReportedModel { get; set; }
    public RuntimeMcpProblem[] RuntimeMcpProblems { get; set; } = [];
    public RunStop? RunStop { get; set; }
    public string[] RuntimeNotices { get; set; } = [];
    public RepositorySettingsReport? RepositorySettingsReport { get; set; }
}

public interface ISessionStore
{
    Task InitializeAsync(CancellationToken ct = default);
    Task UpsertAsync(SessionRecord r, CancellationToken ct = default);
    /// <summary>The same, for a record that was just given <paramref name="secretIds"/>. Throws
    /// <see cref="ArgumentException"/> when one of them was removed since it was checked.</summary>
    Task UpsertSelectingAsync(SessionRecord r, IReadOnlyCollection<string> secretIds, CancellationToken ct = default) => UpsertAsync(r, ct);
    /// <summary>Adds a session together with the request it comes from. Throws <see cref="SessionCreationTakenException"/>,
    /// with nothing written, when that request has a session.</summary>
    Task AddCreatedAsync(SessionRecord r, IReadOnlyCollection<string> secretIds, SessionCreation creation, CancellationToken ct = default) => throw new NotSupportedException();
    Task<StoredCreation?> FindCreationAsync(string owner, Guid key, CancellationToken ct = default) => throw new NotSupportedException();
    // Each of these means the key as it was made for one session, and changes nothing when the key belongs to a newer one
    // by now. False is never an outcome by itself: the caller reads the key again (docs/session-creation.md, transitions).
    /// <summary>The start has worked: also takes <paramref name="doubt"/> off the session.</summary>
    Task<bool> ConfirmCreationAsync(string owner, Guid key, string sessionId, string doubt, CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>Before its session is taken back. Not once it was confirmed.</summary>
    Task<bool> WithdrawCreationAsync(string owner, Guid key, string sessionId, CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>After its session was taken back: the same request may try again. Not while the session's row is there,
    /// and not once it was confirmed.</summary>
    Task<bool> ForgetCreationAsync(string owner, Guid key, string sessionId, CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>Adds a routine whose start has no key, with the note whether API sources came with it.</summary>
    Task AddRoutineAsync(SessionRecord r, IReadOnlyCollection<string> secretIds, bool sources, CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>False once the API sources that came with the session are all stored, true before they are written again:
    /// they are written one by one, and a hub can end in between.</summary>
    Task NoteSourcesPendingAsync(string sessionId, bool pending, CancellationToken ct = default) => throw new NotSupportedException();
    Task<bool> IsBeingWithdrawnAsync(string sessionId, CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>The start of this session has worked, whatever its key: its owner had the schedule created again.</summary>
    Task ConfirmCreationOfAsync(string sessionId, string doubt, CancellationToken ct = default) => throw new NotSupportedException();
    /// <summary>Writes only the named fields of a session that is still its owner's, and gives the record the project the
    /// row has now. False, with nothing written, when the session is gone or belongs to somebody else.</summary>
    async Task<bool> UpdateFieldsAsync(SessionRecord r, IReadOnlyCollection<string> fields, CancellationToken ct = default)
    {
        await UpsertAsync(r, ct);
        return true;
    }
    Task<SessionRecord?> GetAsync(string owner, string id, CancellationToken ct = default);
    Task<SessionRecord?> GetByIdAsync(string id, CancellationToken ct = default) => Task.FromResult<SessionRecord?>(null);
    Task<SessionRecord?> GetByCallbackTokenAsync(string token, CancellationToken ct = default);
    Task<IReadOnlyList<SessionRecord>> ListAsync(string owner, CancellationToken ct = default);
    /// <summary>The routines of every owner that select this library MCP server, themselves or through their project, and
    /// optionally marked routines whose stored configuration may still contain a removed server.</summary>
    Task<IReadOnlyList<(string Owner, string Id)>> ListRoutinesUsingMcpServerAsync(string serverId, CancellationToken ct = default, bool includePending = true)
        => Task.FromResult<IReadOnlyList<(string, string)>>([]);
    /// <summary>The mark of a routine whose stored MCP configuration is older than its selection; null when it has none.</summary>
    Task<string?> GetRoutineMcpMarkAsync(string id, CancellationToken ct = default) => Task.FromResult<string?>(null);
    /// <summary>Takes away this mark once the configuration is written, but not one that a later change set.</summary>
    Task ClearRoutineMcpMarkAsync(string id, string mark, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>The routines of every owner that select any, for the regular check.</summary>
    Task<IReadOnlyList<(string Owner, string Id)>> ListRoutinesWithMcpServersAsync(CancellationToken ct = default)
        => Task.FromResult<IReadOnlyList<(string, string)>>([]);
    Task UpdateStatusAsync(string id, string status, CancellationToken ct = default);
    Task SetSaveStatusAsync(string id, string? warning, DateTime? saved, DateTime? until, CancellationToken ct)
        => Task.CompletedTask;
    Task SetFailureReasonAsync(string id, string? reason, bool terminal, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>Sets a session that is still "starting" to failed. False when it is not any more.</summary>
    async Task<bool> FailStartAsync(string id, string reason, CancellationToken ct = default)
    {
        await SetFailureReasonAsync(id, reason, true, ct);
        return true;
    }
    /// <summary>Sets a session that is still "starting" to paused. False when it is not any more.</summary>
    async Task<bool> PauseStartAsync(string id, CancellationToken ct = default)
    {
        await UpdateStatusAsync(id, AgentHub.Api.Services.SessionStatus.Paused, ct);
        return true;
    }
    Task SetTerminalApprovalAsync(string id, string owner, Guid waitId, bool open, CancellationToken ct = default) => Task.CompletedTask;
    Task<bool> RecordBrowserUseAsync(string session, string owner, string secret, CancellationToken ct)
        => throw new NotSupportedException();
    Task<IReadOnlySet<string>> BrowserUsesAsync(string session, string owner, CancellationToken ct)
        => throw new NotSupportedException();
    Task ForgetBrowserUseAsync(string owner, string secret, CancellationToken ct) => Task.CompletedTask;
    Task SetQuestionPendingAsync(string id, bool pending, CancellationToken ct = default);
    Task AskAsync(string id, Guid question, CancellationToken ct) => SetQuestionPendingAsync(id, true, ct);
    /// <summary>Records whether a question dialog is open, and its question (#361).</summary>
    Task SetQuestionDialogAsync(string id, bool open, string? title, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>
    /// Attaches the session to a provider account. A column update rather than an Upsert of the
    /// whole record: the caller is the pod's writeback, which runs while the owner may be editing
    /// the session, and a full Upsert from a record read moments earlier would undo that edit.
    /// </summary>
    Task SetCredentialIdAsync(string id, string? credentialId, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>
    /// Records which account a start mounted. A column update for the same reason as
    /// <see cref="SetCredentialIdAsync"/>: the spawn runs while the row may be edited elsewhere.
    /// </summary>
    Task SetResolvedCredentialIdAsync(string id, string? accountId, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>
    /// Records who pays for the tokens of the pod a start creates (UsageBilling.ForPod). Hub-side
    /// state on purpose: usage ingest reads it from here, never from anything the pod sends.
    /// </summary>
    Task SetUsageBillingAsync(string id, string billing, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>
    /// Records the model a session runs on after a switch from the Workspace (#478). A column
    /// update for the same reason as <see cref="SetCredentialIdAsync"/>: a collaborator switches
    /// while the owner may be editing the session.
    /// </summary>
    Task SetModelNameAsync(string id, string? model, CancellationToken ct = default, string? effort = null) => Task.CompletedTask;
    /// <summary>Stores the terminal scrollback so transcripts work without S3.</summary>
    Task SetScrollbackAsync(string id, string text, CancellationToken ct = default);
    Task<string?> GetScrollbackAsync(string id, CancellationToken ct = default);
    /// <summary>
    /// The provider's own transcript (JSONL), capped like the scrollback, so the role-based
    /// conversation works without S3 too. Default no-ops for the many test doubles that never
    /// see a transcript.
    /// </summary>
    Task RecordTurnAsync(string id, CancellationToken ct = default) => Task.CompletedTask;
    Task SetTranscriptAsync(string id, string jsonl, CancellationToken ct = default) => Task.CompletedTask;
    Task<string?> GetTranscriptAsync(string id, CancellationToken ct = default) => Task.FromResult<string?>(null);
    /// <summary>
    /// Records that somebody used the session: sets <c>last_activity_at</c> and nothing else —
    /// not <c>updated_at</c>, so a touch is never mistaken for an edit. Default no-op for the test
    /// doubles that never expire anything.
    /// </summary>
    Task TouchActivityAsync(string id, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>
    /// The agent works, or stopped working just now. By the hub's clock, and only for the pod that has this
    /// <paramref name="callbackToken"/>: a late report from before a handover says nothing about the session. Sets
    /// <c>agent_working_at</c> and the optional memory reading together.
    /// </summary>
    Task SetAgentWorkingAsync(string id, string callbackToken, CancellationToken ct = default, AgentMemory? memory = null, string? launch = null, bool firstTurn = false) => Task.CompletedTask;
    Task ReopenStartFilesAsync(string owner, string id, CancellationToken ct, bool saved = false) => throw new NotSupportedException();
    Task NoteUnstartedAsync(string id, string launch, CancellationToken ct) => Task.CompletedTask;
    Task BeginModelLaunchAsync(string id, string callbackToken, string launch, CancellationToken ct = default, bool first = false) => Task.CompletedTask;
    Task SetRuntimeMcpProblemsAsync(string id, string callbackToken, string? run, string launch, RuntimeMcpProblem[] problems, CancellationToken ct = default) => Task.CompletedTask;
    Task SetRuntimeNoticesAsync(string id, string callbackToken, string? run, string launch, string[] notices, CancellationToken ct = default) => Task.CompletedTask;
    Task SetRepositorySettingsReportAsync(string id, string callbackToken, string? run, string launch, RepositorySettingsReport report, CancellationToken ct = default) => Task.CompletedTask;
    Task SetReportedModelAsync(string id, string callbackToken, string? run, string? launch, string? model, CancellationToken ct = default) => Task.CompletedTask;
    /// <summary>
    /// Sessions whose self-deletion deadline has passed, across every owner — the one query on
    /// the table that is not owner-scoped, which is why it is its own method rather than a filter
    /// on <see cref="ListAsync"/>. Oldest deadline first, at most <paramref name="limit"/>.
    /// </summary>
    Task<IReadOnlyList<SessionRecord>> ListExpiredAsync(DateTime now, int limit, CancellationToken ct = default)
        => Task.FromResult<IReadOnlyList<SessionRecord>>(Array.Empty<SessionRecord>());
    Task DeleteAsync(string id, CancellationToken ct = default);
    /// <summary>
    /// Deletes the session if it is still the one that was read: same owner, same callback token, which an
    /// owner handover replaces. False when it is not; a session already gone counts as deleted. The default
    /// is for test doubles.
    /// </summary>
    async Task<bool> DeleteAsync(SessionRecord read, CancellationToken ct = default)
    {
        await DeleteAsync(read.Id, ct);
        return true;
    }
    /// <summary>
    /// Replaces the session's secret grants and ceiling if they are still <paramref name="expected"/>;
    /// false when they changed or the session is gone. The only way to change them on a stored
    /// session: a full Upsert leaves both alone, since its record may have been read earlier. The
    /// default is for test doubles.
    /// </summary>
    /// <param name="claim">The answer that adds the grant. Its claim is checked in the same transaction, so a
    /// takeover either comes first and nothing is written, or finds the grant. Throws
    /// <see cref="SecretAnswerClaimLostException"/> when the claim no longer stands.</param>
    async Task<bool> TryUpdateSecretGrantsAsync(string owner, string id, SecretGrantColumns expected, SecretGrantColumns next,
        SecretAnswerClaim? claim = null, CancellationToken ct = default)
    {
        if (claim is not null) throw new NotSupportedException();
        if (await GetAsync(owner, id, ct) is not { } current || SecretGrantColumns.Of(current) != expected) return false;
        current.SecretGrantIdsJson = next.Grants;
        current.SecretCeilingJson = next.Ceiling;
        await UpsertAsync(current, ct);
        return true;
    }
}

/// <summary>The two columns a grant change reads and writes together, as stored.</summary>
public sealed record SecretGrantColumns(string? Grants, string? Ceiling)
{
    public static SecretGrantColumns Of(SessionRecord record) => new(record.SecretGrantIdsJson, record.SecretCeilingJson);
}

public sealed class PostgresSessionStore : ISessionStore
{
    private readonly NpgsqlDataSource _db;

    public PostgresSessionStore(IConfiguration cfg)
    {
        _db = PostgresDataSources.Shared(cfg);
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS commit_trailer_settings (
                scope TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL
            );
            CREATE TABLE IF NOT EXISTS repository_settings_choices (
                owner TEXT NOT NULL, repository TEXT NOT NULL, used BOOLEAN NOT NULL,
                PRIMARY KEY (owner, repository)
            );
            CREATE TABLE IF NOT EXISTS session_defaults (
                singleton BOOLEAN PRIMARY KEY CHECK (singleton),
                auto_approve BOOLEAN NOT NULL
            );
            -- Each default has its own "nobody set it": without the other, a row has to be possible.
            ALTER TABLE session_defaults ALTER COLUMN auto_approve DROP NOT NULL;
            ALTER TABLE session_defaults ADD COLUMN IF NOT EXISTS repository_settings TEXT;
            CREATE TABLE IF NOT EXISTS sessions (
                id                TEXT PRIMARY KEY,
                owner             TEXT NOT NULL,
                title             TEXT NOT NULL DEFAULT '',
                mode              TEXT NOT NULL,
                repo_url          TEXT,
                schedule          TEXT,
                claude_session_id TEXT NOT NULL,
                status            TEXT NOT NULL DEFAULT 'Pending',
                question_pending  BOOLEAN NOT NULL DEFAULT FALSE,
                callback_token    TEXT NOT NULL,
                created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
                updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner);
            CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(callback_token);
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS image TEXT;
            -- The current run of a scheduled session, written by RunReports only and left out of every upsert.
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS run_uid TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS run_ended BOOLEAN NOT NULL DEFAULT FALSE;
            -- The run that cannot go on, and why. Written by RunBlocks only.
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS run_blocked_uid TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS run_blocked_reason TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS commit_trailer BOOLEAN;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS repository_settings BOOLEAN;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS run_as_root BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cpu TEXT NOT NULL DEFAULT '500m';
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS memory TEXT NOT NULL DEFAULT '1Gi';
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mcp_config TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS repos TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS scrollback TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS project_id TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS prompt TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS allowed_tools TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS execution_generation BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS provider_switch_pending BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS workspace_persistent BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS agent TEXT NOT NULL DEFAULT 'Claude';
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auth_mode TEXT NOT NULL DEFAULT 'Auto';
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS openclaw_api_key_source TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS agent_policy JSONB;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS agent_session_id TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ui_mode TEXT NOT NULL DEFAULT 'terminal';
            UPDATE sessions SET agent_session_id = claude_session_id WHERE agent_session_id IS NULL;
            ALTER TABLE sessions ALTER COLUMN agent_session_id SET NOT NULL;
            ALTER TABLE sessions ALTER COLUMN claude_session_id DROP NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(owner, project_id);
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS parent_session_id TEXT;
            CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(owner, parent_session_id);
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mcp_server_ids TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auto_approve BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS transcript TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS description TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS system_prompt TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS credential_id TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auto_delete_after_seconds INT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auto_delete_from TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ;
            CREATE INDEX IF NOT EXISTS idx_sessions_auto_delete ON sessions(auto_delete_after_seconds)
                WHERE auto_delete_after_seconds IS NOT NULL;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS converted_from TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS git_pat_ids TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS resolved_credential_id TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS usage_billing TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS account_failover TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS failure_reason TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS save_warning TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS warning_save_time TIMESTAMPTZ;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_agent_activity_at TIMESTAMPTZ;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS maintenance_until TIMESTAMPTZ;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS secret_ids TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auto_update_runtime_images BOOLEAN;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS secret_grant_ids TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS secret_ceiling TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mcp_ceiling TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mcp_pending TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_endpoint_url TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_name TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_effort TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cpu_limit TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS memory_limit TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS question_open BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS question_title TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS time_zone TEXT NOT NULL DEFAULT 'Etc/UTC';
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS agent_working_at TIMESTAMPTZ;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS memory_sample JSONB, ADD COLUMN IF NOT EXISTS memory_sample_at TIMESTAMPTZ;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS scheduled_browser BOOLEAN NOT NULL DEFAULT FALSE;
            """;
        await SchemaScript.ApplyAsync(_db, nameof(PostgresSessionStore), ddl, ct);
        await SchemaScript.ApplyAsync(_db, "BrowserUploads", """
            CREATE TABLE IF NOT EXISTS browser_uploads (
                id text PRIMARY KEY, session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                owner text NOT NULL, lease_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
                state text NOT NULL, site text NOT NULL, label text NOT NULL, items jsonb NOT NULL,
                client_id text, ticket text, manifest jsonb
            );
            ALTER TABLE browser_uploads ADD COLUMN IF NOT EXISTS sending_at timestamptz;
            CREATE UNIQUE INDEX IF NOT EXISTS browser_upload_active ON browser_uploads(session_id)
                WHERE state IN ('pending','approved','sending');
            CREATE INDEX IF NOT EXISTS browser_upload_owner ON browser_uploads(owner,created_at DESC);
            CREATE OR REPLACE FUNCTION clear_browser_uploads() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                DELETE FROM browser_uploads WHERE session_id=OLD.id;
                RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER clear_browser_uploads AFTER UPDATE OF owner ON sessions
                FOR EACH ROW WHEN (OLD.owner IS DISTINCT FROM NEW.owner) EXECUTE FUNCTION clear_browser_uploads();
            """, ct);
        await SchemaScript.ApplyAsync(_db, "BrowserDownloads", """
            CREATE TABLE IF NOT EXISTS browser_downloads (
                id text PRIMARY KEY, session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                owner text NOT NULL, lease_id text NOT NULL, principal text NOT NULL, viewer boolean NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now(), state text NOT NULL, reason text,
                site text, file_id text, discarded integer NOT NULL DEFAULT 0
            );
            ALTER TABLE browser_downloads ADD COLUMN IF NOT EXISTS name text;
            ALTER TABLE browser_downloads ADD COLUMN IF NOT EXISTS limit_bytes bigint;
            CREATE INDEX IF NOT EXISTS browser_download_history ON browser_downloads(session_id,created_at DESC);
            CREATE OR REPLACE FUNCTION clear_browser_downloads() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                DELETE FROM browser_downloads WHERE session_id=OLD.id;
                RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER clear_browser_downloads AFTER UPDATE OF owner ON sessions
                FOR EACH ROW WHEN (OLD.owner IS DISTINCT FROM NEW.owner) EXECUTE FUNCTION clear_browser_downloads();
            """, ct);
        await SchemaScript.ApplyAsync(_db, "BrowserUses", """
            CREATE TABLE IF NOT EXISTS browser_uses (
                session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                owner text NOT NULL,
                secret_id text NOT NULL,
                PRIMARY KEY(session_id,owner,secret_id)
            );
            CREATE INDEX IF NOT EXISTS browser_uses_secret ON browser_uses(owner,secret_id);
            CREATE OR REPLACE FUNCTION clear_browser_uses() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                DELETE FROM browser_uses WHERE session_id=OLD.id;
                RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER clear_browser_uses AFTER UPDATE OF owner ON sessions
                FOR EACH ROW WHEN (OLD.owner IS DISTINCT FROM NEW.owner) EXECUTE FUNCTION clear_browser_uses();
            """, ct);
        // A report belongs to one launch. Clear it also when an older hub starts the next pod.
        await SchemaScript.ApplyAsync(_db, "ReportedModel", """
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reported_model TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_launch TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS chat_question uuid;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cleared_chat_question uuid;

            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS runtime_mcp_problems TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS runtime_notices TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS repository_settings_report TEXT;
            CREATE OR REPLACE FUNCTION reset_reported_model() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                NEW.reported_model := NULL;
                NEW.runtime_mcp_problems := NULL;
                NEW.runtime_notices := NULL;
                NEW.repository_settings_report := NULL;
                NEW.model_launch := NULL;
                NEW.chat_question := NULL;
                RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER reset_reported_model BEFORE UPDATE OF callback_token, run_uid, agent, status, execution_generation ON sessions
                FOR EACH ROW WHEN (OLD.callback_token IS DISTINCT FROM NEW.callback_token OR OLD.run_uid IS DISTINCT FROM NEW.run_uid
                    OR OLD.agent IS DISTINCT FROM NEW.agent OR OLD.execution_generation IS DISTINCT FROM NEW.execution_generation
                    OR (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('Paused','Pending')))
                EXECUTE FUNCTION reset_reported_model();
            """, ct);
        await SchemaScript.ApplyAsync(_db, "RunStop", """
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS run_stop jsonb;
            -- Run identity changes outside full session writes, including on an older replica.
            CREATE OR REPLACE FUNCTION clear_run_stop() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                NEW.run_stop := NULL;
                RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER z_clear_run_stop BEFORE UPDATE ON sessions
                FOR EACH ROW WHEN (OLD.callback_token IS DISTINCT FROM NEW.callback_token
                    OR OLD.run_uid IS DISTINCT FROM NEW.run_uid OR OLD.model_launch IS DISTINCT FROM NEW.model_launch
                    OR OLD.mode IS DISTINCT FROM NEW.mode OR OLD.execution_generation IS DISTINCT FROM NEW.execution_generation)
                EXECUTE FUNCTION clear_run_stop();
            """, ct);
        await SchemaScript.ApplyAsync(_db, "BrowserUploadSites", """
            ALTER TABLE browser_uploads ADD COLUMN IF NOT EXISTS grant_id text,
                ADD COLUMN IF NOT EXISTS auto_allowed boolean NOT NULL DEFAULT false;
            CREATE TABLE IF NOT EXISTS browser_upload_sites (
                id text PRIMARY KEY, session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                owner text NOT NULL, launch text NOT NULL, site text NOT NULL CHECK (site LIKE 'https://%'),
                UNIQUE(session_id,site)
            );
            CREATE OR REPLACE FUNCTION reset_browser_upload_sites() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                DELETE FROM browser_upload_sites WHERE session_id=OLD.id;
                UPDATE browser_uploads SET state='cancelled', manifest=NULL, ticket=NULL, client_id=NULL
                    WHERE session_id=OLD.id AND state IN ('pending','approved');
                RETURN NEW;
            END $$;
            -- A BEFORE trigger can reset model_launch even when it is absent from the SET list.
            CREATE OR REPLACE TRIGGER reset_browser_upload_sites AFTER UPDATE ON sessions
                FOR EACH ROW WHEN (OLD.owner IS DISTINCT FROM NEW.owner OR OLD.mode IS DISTINCT FROM NEW.mode
                    OR OLD.model_launch IS DISTINCT FROM NEW.model_launch)
                EXECUTE FUNCTION reset_browser_upload_sites();
            """, ct);
        await SchemaScript.ApplyAsync(_db, "RoutineUploadSites", """
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS routine_upload_sites jsonb NOT NULL DEFAULT '{}';
            ALTER TABLE browser_uploads ADD COLUMN IF NOT EXISTS run_uid text, ADD COLUMN IF NOT EXISTS agent_pod_uid text,
                ADD COLUMN IF NOT EXISTS run_summary text;
            CREATE OR REPLACE FUNCTION reset_routine_upload_sites() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF OLD.owner IS DISTINCT FROM NEW.owner OR OLD.mode IS DISTINCT FROM NEW.mode OR NOT NEW.scheduled_browser THEN
                    NEW.routine_upload_sites := '{}';
                END IF;
                IF OLD.routine_upload_sites IS DISTINCT FROM NEW.routine_upload_sites THEN
                    UPDATE browser_uploads SET state='cancelled', manifest=NULL, ticket=NULL, client_id=NULL
                        WHERE session_id=OLD.id AND run_uid IS NOT NULL AND state='approved'
                        AND grant_id NOT IN (SELECT value FROM jsonb_each_text(NEW.routine_upload_sites));
                END IF;
                RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER reset_routine_upload_sites BEFORE UPDATE OF owner, mode, scheduled_browser, routine_upload_sites ON sessions
                FOR EACH ROW EXECUTE FUNCTION reset_routine_upload_sites();
            """, ct);
        await SchemaScript.ApplyAsync(_db, "TerminalApproval", """
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS terminal_approvals JSONB NOT NULL DEFAULT '{}';
            CREATE OR REPLACE FUNCTION reset_terminal_approvals() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                NEW.terminal_approvals := '{}';
                RETURN NEW;
            END $$;
            CREATE OR REPLACE TRIGGER reset_terminal_approvals BEFORE UPDATE OF owner, status, callback_token ON sessions
                FOR EACH ROW WHEN (OLD.owner IS DISTINCT FROM NEW.owner OR OLD.callback_token IS DISTINCT FROM NEW.callback_token
                    OR NEW.status IN ('Paused','Failed','Succeeded'))
                EXECUTE FUNCTION reset_terminal_approvals();
            """, ct);
        await SchemaScript.ApplyAsync(_db, nameof(RemovedAnswerSecrets), RemovedAnswerSecrets.Ddl, ct);
        // Storing a session reads its project's row.
        await SchemaScript.ApplyAsync(_db, nameof(PostgresProjectStore), PostgresProjectStore.Ddl, ct);
        await SchemaScript.ApplyAsync(_db, nameof(SessionCreation), SessionCreation.Ddl, ct);
        await SchemaScript.ApplyAsync(_db, nameof(PostgresSessionStartMarker), PostgresSessionStartMarker.Ddl, ct);
        await AgentControlStore.InitializeAsync(_db, ct);
        await StartProblemStore.InitializeAsync(_db, ct);
        await StoredFailureReasons.RewriteSessionsAsync(_db, ct);
    }

    public Task UpsertAsync(SessionRecord r, CancellationToken ct = default) => UpsertSelectingAsync(r, [], ct);

    public Task UpsertSelectingAsync(SessionRecord r, IReadOnlyCollection<string> secretIds, CancellationToken ct = default) =>
        WriteAsync(r, secretIds, null, null, ct);

    public Task AddRoutineAsync(SessionRecord r, IReadOnlyCollection<string> secretIds, bool sources, CancellationToken ct = default) =>
        WriteAsync(r, secretIds, null, sources, ct);

    public Task AddCreatedAsync(SessionRecord r, IReadOnlyCollection<string> secretIds, SessionCreation creation, CancellationToken ct = default) =>
        WriteAsync(r, secretIds, creation, creation.Sources, ct);

    public async Task<StoredCreation?> FindCreationAsync(string owner, Guid key, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT content, session_id, state FROM session_creations WHERE owner = @owner AND key = @key");
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("key", key);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? new(r.GetString(0), r.GetString(1), r.GetString(2)) : null;
    }

    public async Task<bool> ConfirmCreationAsync(string owner, Guid key, string sessionId, string doubt, CancellationToken ct = default)
    {
        // One statement with what the session says about it. The row's lock decides against a withdrawal elsewhere.
        await using var cmd = Creation("""
            WITH creation AS (UPDATE session_creations SET state = 'confirmed' WHERE owner = @owner AND key = @key AND session_id = @id AND state <> 'withdrawn' RETURNING session_id),
                 doubt AS (UPDATE sessions s SET failure_reason = NULL FROM creation c WHERE s.id = c.session_id AND s.failure_reason = @doubt)
            SELECT count(*) > 0 FROM creation
            """, owner, key, sessionId);
        cmd.Parameters.AddWithValue("doubt", doubt);
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    public async Task<bool> WithdrawCreationAsync(string owner, Guid key, string sessionId, CancellationToken ct = default)
    {
        await using var cmd = Creation("UPDATE session_creations SET state = 'withdrawn' WHERE owner = @owner AND key = @key AND session_id = @id AND state <> 'confirmed'", owner, key, sessionId);
        return await cmd.ExecuteNonQueryAsync(ct) > 0;
    }

    public async Task<bool> ForgetCreationAsync(string owner, Guid key, string sessionId, CancellationToken ct = default)
    {
        await using var cmd = Creation("""
            DELETE FROM session_creations WHERE owner = @owner AND key = @key AND session_id = @id AND state <> 'confirmed'
                AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = @id)
            """, owner, key, sessionId);
        return await cmd.ExecuteNonQueryAsync(ct) > 0;
    }

    public async Task NoteSourcesPendingAsync(string sessionId, bool pending, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET api_sources_pending = @pending WHERE id = @id");
        cmd.Parameters.AddWithValue("pending", pending);
        cmd.Parameters.AddWithValue("id", sessionId);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> IsBeingWithdrawnAsync(string sessionId, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT EXISTS (SELECT 1 FROM session_creations WHERE session_id = @id AND state = 'withdrawn')");
        cmd.Parameters.AddWithValue("id", sessionId);
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    public async Task ConfirmCreationOfAsync(string sessionId, string doubt, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("""
            WITH creation AS (UPDATE session_creations SET state = 'confirmed' WHERE session_id = @id AND state <> 'withdrawn')
            UPDATE sessions SET failure_reason = NULL WHERE id = @id AND failure_reason = @doubt
            """);
        cmd.Parameters.AddWithValue("id", sessionId);
        cmd.Parameters.AddWithValue("doubt", doubt);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private NpgsqlCommand Creation(string sql, string owner, Guid key, string sessionId)
    {
        var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("key", key);
        cmd.Parameters.AddWithValue("id", sessionId);
        return cmd;
    }

    private async Task WriteAsync(SessionRecord r, IReadOnlyCollection<string> secretIds, SessionCreation? creation, bool? sourcesPending, CancellationToken ct)
    {
        // The project's row is locked in the statement that enters it: a deletion marks the row first, so it either
        // finds this session among the project's or this statement finds the mark. A session that is in the project
        // already may still be written.
        const string sql = """
            WITH entered AS MATERIALIZED (
                SELECT 1 FROM projects WHERE id = @project AND deletion IS NULL FOR SHARE)
            INSERT INTO sessions (id, owner, title, description, mode, ui_mode, repo_url, schedule, time_zone, agent_session_id, agent, auth_mode,
                                  openclaw_api_key_source, agent_policy,
                                  status, question_pending, callback_token, image, run_as_root, cpu, memory,
                                  mcp_config, mcp_server_ids, repos, project_id, parent_session_id, prompt, system_prompt, allowed_tools, auto_approve, credential_id, created_at, updated_at,
                                  auto_delete_after_seconds, auto_delete_from, last_activity_at, converted_from, git_pat_ids,
                                  resolved_credential_id, account_failover, failure_reason, secret_ids, auto_update_runtime_images,
                                  secret_grant_ids, secret_ceiling, mcp_ceiling,
                                  model_endpoint_url, model_name, model_effort, cpu_limit, memory_limit, commit_trailer, scheduled_browser, repository_settings, routine_upload_sites, start_files)
            SELECT @id, @owner, @title, @description, @mode, @uiMode, @repo, @sched, @zone, @agentSessionId, @agent, @authMode,
                    @openClawApiKeySource, @policy,
                    @status, @qp, @tok, @image, @root, @cpu, @memory,
                    @mcp, @mcpServerIds, @repos, @project, @parent, @prompt, @systemPrompt, @allowedTools, @autoApprove, @credentialId, @created, now(),
                    @autoDeleteAfter, @autoDeleteFrom, @lastActivity, @convertedFrom, @gitPatIds,
                    @resolvedCredentialId, @accountFailover, @failureReason, @secretIds, @autoUpdateRuntimeImages,
                    @secretGrantIds, @secretCeiling, @mcpCeiling,
                    @modelEndpointUrl, @modelName, @modelEffort, @cpuLimit, @memoryLimit, @trailer, @browser, @repositorySettings, @uploadSites::jsonb, @startFiles::jsonb
            WHERE @project IS NULL OR EXISTS (SELECT 1 FROM entered)
                OR EXISTS (SELECT 1 FROM sessions WHERE id = @id AND project_id = @project)
            ON CONFLICT (id) DO UPDATE SET
                resolved_credential_id = EXCLUDED.resolved_credential_id,
                account_failover = EXCLUDED.account_failover,
                failure_reason = EXCLUDED.failure_reason,
                auto_update_runtime_images = EXCLUDED.auto_update_runtime_images,
                auto_delete_after_seconds = EXCLUDED.auto_delete_after_seconds,
                auto_delete_from = EXCLUDED.auto_delete_from,
                -- The stored touch wins: an edit reads the record, changes a field and writes it
                -- back, and a touch that landed in between must not be undone by the stale copy.
                last_activity_at = COALESCE(sessions.last_activity_at, EXCLUDED.last_activity_at),
                title = EXCLUDED.title, description = EXCLUDED.description,
                mode = EXCLUDED.mode, ui_mode = EXCLUDED.ui_mode, repo_url = EXCLUDED.repo_url,
                schedule = EXCLUDED.schedule, time_zone = EXCLUDED.time_zone, status = EXCLUDED.status,
                question_pending = EXCLUDED.question_pending,
                agent_session_id = EXCLUDED.agent_session_id,
                agent = EXCLUDED.agent, auth_mode = EXCLUDED.auth_mode,
                openclaw_api_key_source = EXCLUDED.openclaw_api_key_source,
                model_endpoint_url = EXCLUDED.model_endpoint_url, model_name = EXCLUDED.model_name,
                model_effort = CASE WHEN @effortEdited THEN EXCLUDED.model_effort
                    WHEN sessions.model_name IS NOT DISTINCT FROM EXCLUDED.model_name
                    AND sessions.agent = EXCLUDED.agent THEN sessions.model_effort END,
                credential_id = EXCLUDED.credential_id,
                git_pat_ids = EXCLUDED.git_pat_ids,
                secret_ids = EXCLUDED.secret_ids,
                -- secret_grant_ids and secret_ceiling are left out: TryUpdateSecretGrantsAsync.
                mcp_ceiling = EXCLUDED.mcp_ceiling,
                -- As MarkRoutineMcpAsync does for a change of the project.
                mcp_pending = CASE WHEN sessions.mode = 'Scheduled' AND (sessions.project_id IS DISTINCT FROM EXCLUDED.project_id
                    OR sessions.mcp_server_ids IS DISTINCT FROM EXCLUDED.mcp_server_ids)
                    THEN md5(random()::text || clock_timestamp()::text) ELSE sessions.mcp_pending END,
                agent_policy = EXCLUDED.agent_policy,
                repository_settings = EXCLUDED.repository_settings,
                commit_trailer = EXCLUDED.commit_trailer, image = EXCLUDED.image, run_as_root = EXCLUDED.run_as_root,
                cpu = EXCLUDED.cpu, memory = EXCLUDED.memory,
                cpu_limit = EXCLUDED.cpu_limit, memory_limit = EXCLUDED.memory_limit,
                mcp_config = EXCLUDED.mcp_config, mcp_server_ids = EXCLUDED.mcp_server_ids,
                repos = EXCLUDED.repos,
                project_id = EXCLUDED.project_id, parent_session_id = EXCLUDED.parent_session_id,
                prompt = EXCLUDED.prompt, system_prompt = EXCLUDED.system_prompt,
                allowed_tools = EXCLUDED.allowed_tools, auto_approve = EXCLUDED.auto_approve, scheduled_browser = EXCLUDED.scheduled_browser,
                routine_upload_sites = CASE WHEN @sitesEdited THEN EXCLUDED.routine_upload_sites ELSE sessions.routine_upload_sites END,
                converted_from = EXCLUDED.converted_from, updated_at = now()
            WHERE sessions.owner = EXCLUDED.owner;
            """;
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // While an owner handover counts and moves the sessions, none is added: it waits here and is
        // then written for the owner it was made for.
        await using (var gate = new NpgsqlCommand($"SELECT pg_advisory_xact_lock_shared({AgentHub.Api.Services.PostgresSessionExpiryLock.HandoverGateKey})", connection, transaction))
            await gate.ExecuteNonQueryAsync(ct);
        // After the gate: whoever holds a secret here never waits for a handover.
        if (secretIds.Count > 0) await RemovedAnswerSecrets.EnsurePresentAsync(transaction, secretIds, ct);
        if (creation is not null)
        {
            // Waits for another transaction with the same key; one of the two writes nothing. A page asks
            // again within minutes, so a week is plenty. Unsettled ones of sessions that exist stay: without its key
            // such a routine could no longer be completed, and a repetition would make a second one.
            await using var once = new NpgsqlCommand("""
                WITH old AS (DELETE FROM session_creations WHERE owner = @owner AND created_at < now() - interval '7 days'
                                 AND (state = 'confirmed' OR NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = session_id)))
                INSERT INTO session_creations (owner, key, content, session_id, state) VALUES (@owner, @key, @content, @id, 'open') ON CONFLICT DO NOTHING
                """, connection, transaction);
            once.Parameters.AddWithValue("owner", r.Owner);
            once.Parameters.AddWithValue("key", creation.Key);
            once.Parameters.AddWithValue("content", creation.Content);
            once.Parameters.AddWithValue("id", r.Id);
            if (await once.ExecuteNonQueryAsync(ct) == 0) throw new SessionCreationTakenException();
        }
        await using var cmd = new NpgsqlCommand(sql, connection, transaction);
        Bind(cmd, r);
        if (await cmd.ExecuteNonQueryAsync(ct) == 0)
        {
            // Both the project guard and the conflict predicate can leave the row untouched.
            await using var check = new NpgsqlCommand("SELECT owner FROM sessions WHERE id = @id", connection, transaction);
            check.Parameters.AddWithValue("id", r.Id);
            if (await check.ExecuteScalarAsync(ct) is string owner && owner != r.Owner)
                throw new Services.SessionOwnerChangedException();
            throw new ProjectDeletingException();
        }
        if (sourcesPending is { } pending)
        {
            await using var sources = new NpgsqlCommand("UPDATE sessions SET api_sources_pending = @pending WHERE id = @id", connection, transaction);
            sources.Parameters.AddWithValue("pending", pending);
            sources.Parameters.AddWithValue("id", r.Id);
            await sources.ExecuteNonQueryAsync(ct);
        }
        await transaction.CommitAsync(ct);
    }

    private static readonly Dictionary<string, string> FieldAssignments = new()
    {
        [nameof(SessionRecord.Status)] = "status = @status",
        // Only a requested resume clears the previous incident when going back to Pending.
        [nameof(SessionRecord.StartProblemAt)] = "start_problem_at = NULL, start_notice = NULL",
        [nameof(SessionRecord.FailureReason)] = "failure_reason = @failureReason",
        [nameof(SessionRecord.QuestionPending)] = "question_pending = @qp",
        [nameof(SessionRecord.GitPatIdsJson)] = "git_pat_ids = @gitPatIds",
        [nameof(SessionRecord.Mode)] = "mode = @mode",
        [nameof(SessionRecord.UiMode)] = "ui_mode = @uiMode",
        [nameof(SessionRecord.AutoApprove)] = "auto_approve = @autoApprove",
        [nameof(SessionRecord.ConvertedFrom)] = "converted_from = @convertedFrom",
    };

    public async Task<bool> UpdateFieldsAsync(SessionRecord r, IReadOnlyCollection<string> fields, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"UPDATE sessions SET {string.Join(", ", fields.Select(f => FieldAssignments[f]))}, "
            + "updated_at = now() WHERE id = @id AND owner = @owner RETURNING project_id");
        Bind(cmd, r);
        if (await cmd.ExecuteScalarAsync(ct) is not { } project) return false;
        r.ProjectId = project as string;
        return true;
    }

    public async Task<SessionRecord?> GetAsync(string owner, string id, CancellationToken ct = default)
        => await QuerySingle("WHERE id = @p1 AND owner = @p2", ct, id, owner);

    public Task<SessionRecord?> GetByIdAsync(string id, CancellationToken ct = default)
        => QuerySingle("WHERE id = @p1", ct, id);

    public async Task<SessionRecord?> GetByCallbackTokenAsync(string token, CancellationToken ct = default)
        => await QuerySingle("WHERE callback_token = @p1", ct, token);

    public async Task<IReadOnlyList<SessionRecord>> ListAsync(string owner, CancellationToken ct = default)
    {
        var list = new List<SessionRecord>();
        await using var cmd = _db.CreateCommand($"{SelectBase} WHERE owner = @p1 ORDER BY created_at DESC");
        cmd.Parameters.AddWithValue("p1", owner);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) list.Add(Map(r));
        return list;
    }

    public Task<IReadOnlyList<(string Owner, string Id)>> ListRoutinesUsingMcpServerAsync(string serverId, CancellationToken ct = default, bool includePending = true) =>
        // Ids are quoted in both columns, so one cannot match inside another.
        RoutinesAsync("strpos(s.mcp_server_ids, @quoted) > 0 OR strpos(p.mcp_servers, @quoted) > 0"
            + (includePending ? " OR s.mcp_pending IS NOT NULL" : ""), $"\"{serverId}\"", ct);

    public Task<IReadOnlyList<(string Owner, string Id)>> ListRoutinesWithMcpServersAsync(CancellationToken ct = default) =>
        RoutinesAsync("s.mcp_server_ids IS NOT NULL OR COALESCE(p.mcp_servers, '[]') <> '[]' OR s.mcp_pending IS NOT NULL", "", ct);

    /// <summary>Marks routines in the transaction that changes what they select. Only their configuration in the cluster
    /// still names a server that was taken out, so without the mark nothing would find them once a rewrite failed.</summary>
    internal static async Task MarkRoutineMcpAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        string owner, string projectId, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand($"""
            UPDATE sessions SET mcp_pending = md5(random()::text || clock_timestamp()::text)
            WHERE owner = @owner AND project_id = @project AND mode = '{nameof(SessionMode.Scheduled)}'
            """, connection, transaction);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("project", projectId);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<string?> GetRoutineMcpMarkAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT mcp_pending FROM sessions WHERE id = @id");
        cmd.Parameters.AddWithValue("id", id);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    public async Task ClearRoutineMcpMarkAsync(string id, string mark, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET mcp_pending = NULL WHERE id = @id AND mcp_pending = @mark");
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("mark", mark);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private async Task<IReadOnlyList<(string Owner, string Id)>> RoutinesAsync(string condition, string quoted, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT s.owner, s.id FROM sessions s LEFT JOIN projects p ON p.id = s.project_id AND p.owner = s.owner
            WHERE s.mode = '{nameof(SessionMode.Scheduled)}' AND ({condition}) ORDER BY s.id
            """);
        cmd.Parameters.AddWithValue("quoted", quoted);
        var routines = new List<(string, string)>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) routines.Add((reader.GetString(0), reader.GetString(1)));
        return routines;
    }

    // Separate from UpsertAsync so an unrelated settings write cannot erase an in-flight
    // restart or restore the warning that a later save already cleared.
    public async Task SetSaveStatusAsync(string id, string? warning, DateTime? saved, DateTime? until, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE sessions SET save_warning=@warning, warning_save_time=@saved, maintenance_until=@until
            WHERE id=@id
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("warning", NpgsqlTypes.NpgsqlDbType.Text, (object?)warning ?? DBNull.Value);
        cmd.Parameters.AddWithValue("saved", NpgsqlTypes.NpgsqlDbType.TimestampTz, (object?)saved?.ToUniversalTime() ?? DBNull.Value);
        cmd.Parameters.AddWithValue("until", NpgsqlTypes.NpgsqlDbType.TimestampTz, (object?)until ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetFailureReasonAsync(string id, string? reason, bool terminal, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET failure_reason=@reason, status=CASE WHEN @terminal THEN 'Failed' ELSE status END WHERE id=@id");
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("reason", (object?) (reason is null ? null : AgentHub.Api.Services.SessionStartupFailure.Redact(reason)) ?? DBNull.Value);
        cmd.Parameters.AddWithValue("terminal", terminal);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> FailStartAsync(string id, string reason, CancellationToken ct = default)
    {
        // One statement: the pod may report "running" at this moment.
        await using var cmd = _db.CreateCommand("UPDATE sessions SET failure_reason=@reason, status='Failed' WHERE id=@id AND status='Pending'");
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("reason", AgentHub.Api.Services.SessionStartupFailure.Redact(reason));
        return await cmd.ExecuteNonQueryAsync(ct) > 0;
    }

    public async Task<bool> PauseStartAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET status='Paused' WHERE id=@id AND status='Pending'");
        cmd.Parameters.AddWithValue("id", id);
        return await cmd.ExecuteNonQueryAsync(ct) > 0;
    }

    public async Task UpdateStatusAsync(string id, string status, CancellationToken ct = default)
    {
        // A phase change is the pod doing something on the session's behalf; it counts as
        // activity so a session that just finished is not swept away by a short idle window.
        await using var cmd = _db.CreateCommand(
            "UPDATE sessions SET status=@s, updated_at=now(), last_activity_at=now() WHERE id=@id");
        cmd.Parameters.AddWithValue("s", status);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    // A terminal can disappear without a final callback. The agent renews every ten seconds.
    // An old close cannot dismiss a different dialog, and a heartbeat is not user activity.
    public async Task SetTerminalApprovalAsync(string id, string owner, Guid waitId, bool open, CancellationToken ct = default)
    {
        // Merge on the locked row so concurrent permission hooks retain one another. Discard
        // abandoned leases on renewal so a long-lived session never accumulates a wait history.
        await using var cmd = _db.CreateCommand(open ? """
            UPDATE sessions SET terminal_approvals =
                coalesce((SELECT jsonb_object_agg(key,value) FROM jsonb_each_text(terminal_approvals)
                    WHERE value::timestamptz > now()), '{}'::jsonb)
                || jsonb_build_object(@wait, now()+interval '30 seconds')
            WHERE id=@id AND owner=@owner AND status NOT IN ('Paused','Failed','Succeeded')
                AND ((terminal_approvals ->> @wait)::timestamptz > now() OR
                     (SELECT count(*) FROM jsonb_each_text(terminal_approvals) WHERE value::timestamptz > now()) < 16)
            """ : "UPDATE sessions SET terminal_approvals=terminal_approvals - @wait WHERE id=@id AND owner=@owner");
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("wait", waitId.ToString("N"));
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> RecordBrowserUseAsync(string session, string owner, string secret, CancellationToken ct)
    {
        // Serialize with ownership changes, including transfers on another hub.
        await using var cmd = _db.CreateCommand("""
            WITH current_session AS (
                SELECT id,owner FROM sessions WHERE id=$1 AND owner=$2 FOR UPDATE
            ), recorded AS (
                INSERT INTO browser_uses(session_id,owner,secret_id)
                SELECT id,owner,$3 FROM current_session
                ON CONFLICT DO NOTHING
            )
            SELECT EXISTS (SELECT FROM current_session)
            """);
        cmd.Parameters.AddWithValue(session);
        cmd.Parameters.AddWithValue(owner);
        cmd.Parameters.AddWithValue(secret);
        // An existing receipt is fine. A missing owner match is not.
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    public async Task<IReadOnlySet<string>> BrowserUsesAsync(string session, string owner, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("SELECT secret_id FROM browser_uses WHERE session_id=$1 AND owner=$2");
        cmd.Parameters.AddWithValue(session);
        cmd.Parameters.AddWithValue(owner);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var ids = new HashSet<string>(StringComparer.Ordinal);
        while (await reader.ReadAsync(ct)) ids.Add(reader.GetString(0));
        return ids;
    }

    public async Task ForgetBrowserUseAsync(string owner, string secret, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("DELETE FROM browser_uses WHERE owner=$1 AND secret_id=$2");
        cmd.Parameters.AddWithValue(owner);
        cmd.Parameters.AddWithValue(secret);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    // Stamp the hook's question in the same write as the pending flag. A delayed
    // notification must not reopen it after a web answer or a newer hook.
    public async Task AskAsync(string id, Guid question, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE sessions SET question_pending=true,chat_question=$2,updated_at=now() WHERE id=$1");
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(question);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetQuestionPendingAsync(string id, bool pending, CancellationToken ct = default)
    {
        // Opening a session clears the hint but must not retire the chat's answer claim.
        // Another reason to wait (such as a secret request) can set the same flag again.
        await using var cmd = _db.CreateCommand("""
            UPDATE sessions SET question_pending=@p, updated_at=now(),
                cleared_chat_question=CASE WHEN @p THEN cleared_chat_question ELSE chat_question END
            WHERE id=@id
            """);
        cmd.Parameters.AddWithValue("p", pending);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetQuestionDialogAsync(string id, bool open, string? title, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET question_open=@o, question_title=@t, updated_at=now() WHERE id=@id");
        cmd.Parameters.AddWithValue("o", open);
        cmd.Parameters.AddWithValue("t", (object?)(open ? title ?? "" : null) ?? DBNull.Value);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetCredentialIdAsync(string id, string? credentialId, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET credential_id=@c, updated_at=now() WHERE id=@id");
        cmd.Parameters.AddWithValue("c", (object?)credentialId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetUsageBillingAsync(string id, string billing, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET usage_billing=@b WHERE id=@id");
        cmd.Parameters.AddWithValue("b", billing);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetModelNameAsync(string id, string? model, CancellationToken ct = default, string? effort = null)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET model_name=@m, model_effort=@effort, updated_at=now() WHERE id=@id");
        cmd.Parameters.AddWithValue("effort", (object?)effort ?? DBNull.Value);
        cmd.Parameters.AddWithValue("m", (object?)model ?? DBNull.Value);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetResolvedCredentialIdAsync(string id, string? accountId, CancellationToken ct = default)
    {
        // Not updated_at: the mount is the pod's doing, not an edit, and the idle clock has its own column.
        await using var cmd = _db.CreateCommand("UPDATE sessions SET resolved_credential_id=@c WHERE id=@id");
        cmd.Parameters.AddWithValue("c", (object?)accountId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetScrollbackAsync(string id, string text, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET scrollback=@s, updated_at=now() WHERE id=@id");
        cmd.Parameters.AddWithValue("s", text);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<string?> GetScrollbackAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT scrollback FROM sessions WHERE id=@id");
        cmd.Parameters.AddWithValue("id", id);
        var v = await cmd.ExecuteScalarAsync(ct);
        return v is string s ? s : null;
    }

    // The turn's start or end. Apart from last_activity_at, which a viewer sets too, for the warning about a
    // conversation saved before the agent's last turn.
    public async Task RecordTurnAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET last_agent_activity_at=now(), last_activity_at=now() WHERE id=@id");
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetTranscriptAsync(string id, string jsonl, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET transcript=@t, updated_at=now(), last_agent_activity_at=now() WHERE id=@id AND transcript IS DISTINCT FROM @t");
        cmd.Parameters.AddWithValue("t", jsonl);
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<string?> GetTranscriptAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT transcript FROM sessions WHERE id=@id");
        cmd.Parameters.AddWithValue("id", id);
        var v = await cmd.ExecuteScalarAsync(ct);
        return v is string s ? s : null;
    }

    public async Task TouchActivityAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("UPDATE sessions SET last_activity_at=now() WHERE id=@id");
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task ReopenStartFilesAsync(string owner, string id, CancellationToken ct, bool saved = false)
    {
        // Invalidate a late acknowledgement from the retired pod before another launch can read the set.
        await using var cmd = _db.CreateCommand("""
            UPDATE sessions SET model_launch = NULL,
                start_files = CASE WHEN ($4 AND start_files->>'StartedLaunch' = start_files->>'Released') OR start_files->>'Released' IS NULL THEN start_files
                    ELSE start_files || jsonb_build_object('Released', NULL, 'Revision', $3::uuid,
                        'Deadline', clock_timestamp() + interval '30 minutes') END
            WHERE owner = $1 AND id = $2 AND start_files IS NOT NULL
            """);
        cmd.Parameters.AddWithValue(owner);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(Guid.NewGuid());
        cmd.Parameters.AddWithValue(saved);
        if (await cmd.ExecuteNonQueryAsync(ct) != 1) throw new InvalidOperationException("The task changed. Refresh and retry.");
    }

    public async Task NoteUnstartedAsync(string id, string launch, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE sessions SET control_never_started = true WHERE id = $1 AND control_first_launch = $2
                AND model_launch = $2 AND status IN ('Pending','Failed') AND NOT control_never_started
            """);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(launch);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task BeginModelLaunchAsync(string id, string callbackToken, string launch, CancellationToken ct = default, bool first = false)
    {
        // The callback token survives an ordinary resume. Only the new pod may report its model.
        await using var cmd = _db.CreateCommand(
            "UPDATE sessions SET model_launch = $1, control_first_launch = CASE WHEN $4 AND model_launch IS NULL THEN $1 END, reported_model = NULL, runtime_mcp_problems = NULL, runtime_notices = NULL, repository_settings_report = NULL, memory_sample = NULL, memory_sample_at = NULL WHERE id = $2 AND callback_token = $3");
        cmd.Parameters.AddWithValue(launch);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(callbackToken);
        cmd.Parameters.AddWithValue(first);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public Task SetRuntimeMcpProblemsAsync(string id, string callbackToken, string? run, string launch, RuntimeMcpProblem[] problems, CancellationToken ct = default) =>
        SetStartReportAsync("runtime_mcp_problems", JsonSerializer.Serialize(problems), id, callbackToken, run, launch, ct);

    public Task SetRuntimeNoticesAsync(string id, string callbackToken, string? run, string launch, string[] notices, CancellationToken ct = default) =>
        SetStartReportAsync("runtime_notices", JsonSerializer.Serialize(notices), id, callbackToken, run, launch, ct);

    public Task SetRepositorySettingsReportAsync(string id, string callbackToken, string? run, string launch, RepositorySettingsReport report, CancellationToken ct = default) =>
        SetStartReportAsync("repository_settings_report", JsonSerializer.Serialize(report), id, callbackToken, run, launch, ct);

    private async Task SetStartReportAsync(string column, string report, string id, string callbackToken, string? run, string launch, CancellationToken ct)
    {
        // The next run can take over between the cluster check and this write.
        await using var cmd = _db.CreateCommand($"""
            UPDATE sessions SET {column} = @report WHERE id = @id AND callback_token = @token
              AND ((@run IS NULL AND model_launch = @launch) OR (run_uid = @run AND NOT run_ended))
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("token", callbackToken);
        cmd.Parameters.AddWithValue("report", report);
        cmd.Parameters.AddWithValue("run", NpgsqlTypes.NpgsqlDbType.Text, (object?)run ?? DBNull.Value);
        cmd.Parameters.AddWithValue("launch", NpgsqlTypes.NpgsqlDbType.Text, (object?)launch ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetReportedModelAsync(string id, string callbackToken, string? run, string? launch, string? model, CancellationToken ct = default)
    {
        // The next run can take over between the cluster check and this write.
        await using var cmd = _db.CreateCommand("""
            UPDATE sessions SET reported_model = @model WHERE id = @id AND callback_token = @token
              AND ((@run IS NULL AND model_launch = @launch) OR (run_uid = @run AND NOT run_ended))
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("token", callbackToken);
        cmd.Parameters.AddWithValue("model", NpgsqlTypes.NpgsqlDbType.Text, (object?)model ?? DBNull.Value);
        cmd.Parameters.AddWithValue("run", NpgsqlTypes.NpgsqlDbType.Text, (object?)run ?? DBNull.Value);
        cmd.Parameters.AddWithValue("launch", NpgsqlTypes.NpgsqlDbType.Text, (object?)launch ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetAgentWorkingAsync(string id, string callbackToken, CancellationToken ct = default, AgentMemory? memory = null, string? launch = null, bool firstTurn = false)
    {
        // A report without counters must not make an older reading look fresh.
        await using var cmd = _db.CreateCommand("""
            UPDATE sessions SET agent_working_at=now(),
                start_files=CASE WHEN @first AND model_launch=@launch AND start_files->>'Released'=@launch
                    AND start_files->>'Expired' IS DISTINCT FROM 'true'
                    AND start_files->>'StartedLaunch' IS DISTINCT FROM @launch
                    THEN start_files || jsonb_build_object('Started', true, 'StartedLaunch', @launch) ELSE start_files END,
                memory_sample=CASE WHEN model_launch=@launch THEN COALESCE(@sample, memory_sample) ELSE memory_sample END,
                memory_sample_at=CASE WHEN @sample IS NOT NULL AND model_launch=@launch THEN now() ELSE memory_sample_at END
            WHERE id=@id AND callback_token=@token
            """);
        cmd.Parameters.AddWithValue("launch", NpgsqlTypes.NpgsqlDbType.Text, (object?)launch ?? DBNull.Value);
        cmd.Parameters.AddWithValue("first", firstTurn);
        cmd.Parameters.AddWithValue("sample", NpgsqlTypes.NpgsqlDbType.Jsonb,
            memory is null ? DBNull.Value : JsonSerializer.Serialize(memory));
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("token", callbackToken);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<IReadOnlyList<SessionRecord>> ListExpiredAsync(DateTime now, int limit, CancellationToken ct = default)
    {
        const string deadline = $"""
            (CASE auto_delete_from WHEN 'start' THEN created_at ELSE {SessionActivity.LastSql} END)
                + auto_delete_after_seconds * interval '1 second'
            """;
        var list = new List<SessionRecord>();
        await using var cmd = _db.CreateCommand(
            $"{SelectBase} WHERE auto_delete_after_seconds IS NOT NULL AND {deadline} < @now ORDER BY {deadline} LIMIT @limit");
        cmd.Parameters.AddWithValue("now", now);
        cmd.Parameters.AddWithValue("limit", limit);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) list.Add(Map(r));
        return list;
    }

    public async Task<bool> TryUpdateSecretGrantsAsync(string owner, string id, SecretGrantColumns expected, SecretGrantColumns next,
        SecretAnswerClaim? claim = null, CancellationToken ct = default)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        if (claim is not null)
        {
            // Locked until the commit: whoever takes the claim over waits for it and then reads the grant.
            await using var held = new NpgsqlCommand("""
                SELECT 1 FROM secret_requests
                WHERE id = @request AND session_id = @id AND status = 'providing' AND claim = @claim AND NOT gave_up FOR UPDATE
                """, connection, transaction);
            held.Parameters.AddWithValue("request", claim.RequestId);
            held.Parameters.AddWithValue("id", id);
            held.Parameters.AddWithValue("claim", claim.Claim);
            if (await held.ExecuteScalarAsync(ct) is null) throw new SecretAnswerClaimLostException();
        }
        // An answer needs no such check: its claim already keeps the secret from being removed.
        else await RemovedAnswerSecrets.EnsurePresentAsync(transaction,
            Services.SessionSecretGrants.Ids(next.Grants).Except(Services.SessionSecretGrants.Ids(expected.Grants)), ct);
        // An UPDATE, never an insert: the session has to exist.
        await using var cmd = new NpgsqlCommand("""
            UPDATE sessions SET secret_grant_ids = @grants, secret_ceiling = @ceiling, updated_at = now()
            WHERE id = @id AND owner = @owner
              AND secret_grant_ids IS NOT DISTINCT FROM @expectedGrants AND secret_ceiling IS NOT DISTINCT FROM @expectedCeiling
            """, connection, transaction);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        foreach (var (name, value) in new[] { ("grants", next.Grants), ("ceiling", next.Ceiling),
                     ("expectedGrants", expected.Grants), ("expectedCeiling", expected.Ceiling) })
            cmd.Parameters.AddWithValue(name, NpgsqlTypes.NpgsqlDbType.Text, (object?)value ?? DBNull.Value);
        var changed = await cmd.ExecuteNonQueryAsync(ct) == 1;
        await transaction.CommitAsync(ct);
        return changed;
    }

    public async Task DeleteAsync(string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("DELETE FROM sessions WHERE id=@id");
        cmd.Parameters.AddWithValue("id", id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> DeleteAsync(SessionRecord read, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("DELETE FROM sessions WHERE id=@id AND owner=@owner AND callback_token=@token");
        cmd.Parameters.AddWithValue("id", read.Id);
        cmd.Parameters.AddWithValue("owner", read.Owner);
        cmd.Parameters.AddWithValue("token", read.CallbackToken);
        return await cmd.ExecuteNonQueryAsync(ct) > 0 || await GetByIdAsync(read.Id, ct) is null;
    }

    // ---- helpers ----
    private const string SelectBase =
        "SELECT id, owner, title, mode, repo_url, schedule, agent_session_id, agent, auth_mode, openclaw_api_key_source, agent_policy, status, question_pending, callback_token, created_at, updated_at, image, run_as_root, cpu, memory, mcp_config, repos, project_id, parent_session_id, prompt, allowed_tools, ui_mode, mcp_server_ids, auto_approve, description, system_prompt, credential_id, auto_delete_after_seconds, auto_delete_from, last_activity_at, converted_from, git_pat_ids, resolved_credential_id, account_failover, failure_reason, secret_ids, auto_update_runtime_images, secret_grant_ids, secret_ceiling, model_endpoint_url, model_name, cpu_limit, memory_limit, question_open, question_title, execution_generation, provider_switch_pending, workspace_persistent, time_zone, commit_trailer, save_warning, warning_save_time, maintenance_until, last_agent_activity_at, mcp_ceiling, EXISTS (SELECT 1 FROM jsonb_each_text(sessions.terminal_approvals) WHERE value::timestamptz > now()), agent_working_at, reported_model, scheduled_browser, memory_sample, memory_sample_at, runtime_mcp_problems, repository_settings, repository_settings_report, routine_upload_sites, start_files, start_problem_at, runtime_notices, run_stop, model_effort FROM sessions";

    private async Task<SessionRecord?> QuerySingle(string where, CancellationToken ct, params object[] ps)
    {
        await using var cmd = _db.CreateCommand($"{SelectBase} {where}");
        for (int i = 0; i < ps.Length; i++) cmd.Parameters.AddWithValue($"p{i + 1}", ps[i]);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? Map(r) : null;
    }

    private static void Bind(NpgsqlCommand cmd, SessionRecord r)
    {
        cmd.Parameters.AddWithValue("autoUpdateRuntimeImages", NpgsqlTypes.NpgsqlDbType.Boolean, (object?)r.AutoUpdateRuntimeImages ?? DBNull.Value);
        cmd.Parameters.AddWithValue("id", r.Id);
        cmd.Parameters.AddWithValue("owner", r.Owner);
        cmd.Parameters.AddWithValue("title", r.Title);
        cmd.Parameters.AddWithValue("description", (object?)r.Description ?? DBNull.Value);
        cmd.Parameters.AddWithValue("mode", r.Mode.ToString());
        cmd.Parameters.AddWithValue("uiMode", r.UiMode);
        cmd.Parameters.AddWithValue("repo", (object?)r.RepoUrl ?? DBNull.Value);
        cmd.Parameters.AddWithValue("zone", r.TimeZone);
        cmd.Parameters.AddWithValue("sched", (object?)r.Schedule ?? DBNull.Value);
        cmd.Parameters.AddWithValue("agentSessionId", r.AgentSessionId);
        cmd.Parameters.AddWithValue("agent", r.Agent.ToString());
        cmd.Parameters.AddWithValue("authMode", r.AuthMode.ToString());
        cmd.Parameters.AddWithValue("openClawApiKeySource", (object?)r.OpenClawApiKeySource?.ToString() ?? DBNull.Value);
        cmd.Parameters.AddWithValue("policy", NpgsqlTypes.NpgsqlDbType.Jsonb, (object?)r.AgentPolicyJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("status", r.Status);
        cmd.Parameters.AddWithValue("failureReason", (object?)(r.FailureReason is null ? null : AgentHub.Api.Services.SessionStartupFailure.Redact(r.FailureReason)) ?? DBNull.Value);
        cmd.Parameters.AddWithValue("qp", r.QuestionPending);
        cmd.Parameters.AddWithValue("tok", r.CallbackToken);
        cmd.Parameters.AddWithValue("image", (object?)r.Image ?? DBNull.Value);
        cmd.Parameters.AddWithValue("trailer", NpgsqlTypes.NpgsqlDbType.Boolean, (object?)r.CommitTrailer ?? DBNull.Value);
        cmd.Parameters.AddWithValue("repositorySettings", NpgsqlTypes.NpgsqlDbType.Boolean, (object?)r.RepositorySettings ?? DBNull.Value);
        cmd.Parameters.AddWithValue("root", r.RunAsRoot);
        cmd.Parameters.AddWithValue("autoApprove", r.AutoApprove);
        cmd.Parameters.AddWithValue("browser", r.ScheduledBrowser);
        cmd.Parameters.AddWithValue("startFiles", NpgsqlTypes.NpgsqlDbType.Text,
            r.StartFiles is null ? DBNull.Value : JsonSerializer.Serialize(r.StartFiles));
        cmd.Parameters.AddWithValue("uploadSites", JsonSerializer.Serialize(r.RoutineUploadSites));
        cmd.Parameters.AddWithValue("sitesEdited", r.UploadSitesEdited);
        cmd.Parameters.AddWithValue("cpu", r.Cpu);
        cmd.Parameters.AddWithValue("memory", r.Memory);
        cmd.Parameters.AddWithValue("cpuLimit", (object?)r.CpuLimit ?? DBNull.Value);
        cmd.Parameters.AddWithValue("memoryLimit", (object?)r.MemoryLimit ?? DBNull.Value);
        cmd.Parameters.AddWithValue("mcp", (object?)r.McpConfigJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("mcpServerIds", (object?)r.McpServerIdsJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("repos", (object?)r.ReposJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("project", (object?)r.ProjectId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("parent", (object?)r.ParentSessionId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("prompt", (object?)r.Prompt ?? DBNull.Value);
        cmd.Parameters.AddWithValue("systemPrompt", (object?)r.SystemPrompt ?? DBNull.Value);
        cmd.Parameters.AddWithValue("allowedTools", (object?)r.AllowedToolsJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("credentialId", (object?)r.CredentialId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("convertedFrom", (object?)r.ConvertedFrom?.ToString() ?? DBNull.Value);
        cmd.Parameters.AddWithValue("gitPatIds", (object?)r.GitPatIdsJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("resolvedCredentialId", (object?)r.ResolvedCredentialId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("accountFailover", (object?)r.AccountFailover ?? DBNull.Value);
        cmd.Parameters.AddWithValue("secretIds", (object?)r.SecretIdsJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("secretGrantIds", (object?)r.SecretGrantIdsJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("secretCeiling", (object?)r.SecretCeilingJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("mcpCeiling", (object?)r.McpCeilingJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("modelEndpointUrl", (object?)r.ModelEndpointUrl ?? DBNull.Value);
        cmd.Parameters.AddWithValue("modelEffort", (object?)r.ModelEffort ?? DBNull.Value);
        cmd.Parameters.AddWithValue("effortEdited", r.EffortEdited);
        cmd.Parameters.AddWithValue("modelName", (object?)r.ModelName ?? DBNull.Value);
        cmd.Parameters.AddWithValue("created", r.CreatedAt);
        cmd.Parameters.AddWithValue("autoDeleteAfter", (object?)r.AutoDeleteAfterSeconds ?? DBNull.Value);
        cmd.Parameters.AddWithValue("autoDeleteFrom", (object?)r.AutoDeleteFrom ?? DBNull.Value);
        cmd.Parameters.AddWithValue("lastActivity", r.LastActivityAt);
    }

    private static SessionRecord Map(NpgsqlDataReader r) => new()
    {
        Id = r.GetString(0),
        Owner = r.GetString(1),
        Title = r.GetString(2),
        Mode = Enum.Parse<SessionMode>(r.GetString(3)),
        RepoUrl = r.IsDBNull(4) ? null : r.GetString(4),
        TimeZone = r.GetString(53), CommitTrailer = r.IsDBNull(54) ? null : r.GetBoolean(54),
        RepositorySettings = r.IsDBNull(67) ? null : r.GetBoolean(67),
        RepositorySettingsReport = r.IsDBNull(68) ? null : JsonSerializer.Deserialize<RepositorySettingsReport>(r.GetString(68)),
        Schedule = r.IsDBNull(5) ? null : r.GetString(5),
        // Older or partially migrated rows can lack a native ID; history reads need no resume target.
        AgentSessionId = r.IsDBNull(6) ? "" : r.GetString(6),
        Agent = Enum.Parse<AgentKind>(r.GetString(7)),
        AuthMode = Enum.Parse<AgentAuthMode>(r.GetString(8)),
        OpenClawApiKeySource = r.IsDBNull(9) ? null : Enum.Parse<OpenClawApiKeySource>(r.GetString(9)),
        AgentPolicyJson = r.IsDBNull(10) ? null : r.GetString(10),
        Status = r.GetString(11),
        QuestionPending = r.GetBoolean(12),
        TerminalApprovalPending = r.GetBoolean(60),
        CallbackToken = r.GetString(13),
        CreatedAt = r.GetDateTime(14),
        UpdatedAt = r.GetDateTime(15),
        Image = r.IsDBNull(16) ? null : r.GetString(16),
        RunAsRoot = r.GetBoolean(17),
        Cpu = r.GetString(18),
        Memory = r.GetString(19),
        McpConfigJson = r.IsDBNull(20) ? null : r.GetString(20),
        ReposJson = r.IsDBNull(21) ? null : r.GetString(21),
        ProjectId = r.IsDBNull(22) ? null : r.GetString(22),
        ParentSessionId = r.IsDBNull(23) ? null : r.GetString(23),
        Prompt = r.IsDBNull(24) ? null : r.GetString(24),
        AllowedToolsJson = r.IsDBNull(25) ? null : r.GetString(25),
        UiMode = r.GetString(26),
        McpServerIdsJson = r.IsDBNull(27) ? null : r.GetString(27),
        StartProblemAt = r.IsDBNull(71) ? null : r.GetDateTime(71),
        StartFiles = r.IsDBNull(70) ? null : JsonSerializer.Deserialize<StartFiles>(r.GetString(70)),
        RoutineUploadSites = JsonSerializer.Deserialize<Dictionary<string, string>>(r.GetString(69))!,
        AutoApprove = r.GetBoolean(28), ScheduledBrowser = r.GetBoolean(63),
        Description = r.IsDBNull(29) ? null : r.GetString(29),
        SystemPrompt = r.IsDBNull(30) ? null : r.GetString(30),
        CredentialId = r.IsDBNull(31) ? null : r.GetString(31),
        AutoDeleteAfterSeconds = r.IsDBNull(32) ? null : r.GetInt32(32),
        AutoDeleteFrom = r.IsDBNull(33) ? null : r.GetString(33),
        LastActivityAt = r.IsDBNull(34) ? r.GetDateTime(14) : r.GetDateTime(34),
        ConvertedFrom = r.IsDBNull(35) ? null : Enum.Parse<SessionMode>(r.GetString(35)),
        GitPatIdsJson = r.IsDBNull(36) ? null : r.GetString(36),
        ResolvedCredentialId = r.IsDBNull(37) ? null : r.GetString(37),
        AccountFailover = r.IsDBNull(38) ? null : r.GetString(38),
        FailureReason = r.IsDBNull(39) ? null : AgentHub.Api.Services.SessionStartupFailure.Stored(r.GetString(39)),
        SecretIdsJson = r.IsDBNull(40) ? null : r.GetString(40),
        AutoUpdateRuntimeImages = r.IsDBNull(41) ? null : r.GetBoolean(41),
        SecretGrantIdsJson = r.IsDBNull(42) ? null : r.GetString(42),
        SecretCeilingJson = r.IsDBNull(43) ? null : r.GetString(43),
        McpCeilingJson = r.IsDBNull(59) ? null : r.GetString(59),
        ModelEndpointUrl = r.IsDBNull(44) ? null : r.GetString(44),
        ModelEffort = r.IsDBNull(74) ? null : r.GetString(74),
        ModelName = r.IsDBNull(45) ? null : r.GetString(45),
        CpuLimit = r.IsDBNull(46) ? null : r.GetString(46),
        MemoryLimit = r.IsDBNull(47) ? null : r.GetString(47),
        QuestionOpen = r.GetBoolean(48),
        QuestionTitle = r.IsDBNull(49) ? null : r.GetString(49),
        ExecutionGeneration = r.GetInt64(50), ProviderSwitchPending = r.GetBoolean(51), WorkspacePersistent = r.GetBoolean(52),
        SaveWarning = r.IsDBNull(55) ? null : r.GetString(55),
        WarningSaveTime = r.IsDBNull(56) ? null : r.GetDateTime(56),
        LastAgentActivityAt = r.IsDBNull(58) ? null : r.GetDateTime(58),
        MaintenanceUntil = r.IsDBNull(57) ? null : r.GetDateTime(57),
        MemorySample = r.IsDBNull(64) ? null : JsonSerializer.Deserialize<AgentMemory>(r.GetString(64)),
        MemorySampleAt = r.IsDBNull(65) ? null : r.GetDateTime(65),
        AgentWorkingAt = r.IsDBNull(61) ? null : r.GetDateTime(61),
        RuntimeMcpProblems = r.IsDBNull(66) ? [] : JsonSerializer.Deserialize<RuntimeMcpProblem[]>(r.GetString(66)) ?? [],
        RunStop = r.IsDBNull(73) ? null : JsonSerializer.Deserialize<RunStop>(r.GetString(73)),
        RuntimeNotices = r.IsDBNull(72) ? [] : JsonSerializer.Deserialize<string[]>(r.GetString(72)) ?? [],
        ReportedModel = r.IsDBNull(62) ? null : r.GetString(62)
    };
}
