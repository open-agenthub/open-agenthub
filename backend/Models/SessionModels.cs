using System.Text.Json;
using System.Text.Json.Serialization;
using AgentHub.Api.Browser;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Models;

/// <summary>Operating mode of an agent session.</summary>
public enum SessionMode
{
    /// <summary>Interactive: Claude runs in the TUI; questions are answered in the web UI.</summary>
    Interactive,
    /// <summary>Autonomous: Claude works through a prompt without follow-up questions (limited by allowlist).</summary>
    Autonomous,
    /// <summary>Scheduled: creates a CronJob that starts the task on a schedule.</summary>
    Scheduled
}

public enum AgentKind { Claude, Codex, Cursor, OpenClaw, OpenCode }
/// <summary>
/// How a session's agent reaches its model. CustomEndpoint is a self-hosted, provider-compatible
/// server named per session (docs/custom-model-endpoints.md); it bills no provider and mounts no
/// provider login.
/// </summary>
public enum AgentAuthMode { Auto, Subscription, ApiKey, CustomEndpoint }
public enum OpenClawApiKeySource { Anthropic, OpenAI, Cursor }

public sealed record AgentPolicy
{
    public IReadOnlyList<string> AllowedTools { get; init; } = Array.Empty<string>();
    public IReadOnlyList<string> AllowedMcpTools { get; init; } = Array.Empty<string>();
    public IReadOnlyList<string> AllowedCommands { get; init; } = Array.Empty<string>();
}

public static class AgentConfiguration
{
    public static void ValidateForCreate(AgentKind agent, AgentAuthMode authMode,
        OpenClawApiKeySource? openClawApiKeySource = null)
    {
        ValidateAgent(agent);
        ValidateAuthMode(authMode);
        ValidateOpenClawApiKeySource(agent, authMode, openClawApiKeySource);
    }

    public static void ValidateForUpdate(AgentKind? agent, AgentAuthMode? authMode,
        OpenClawApiKeySource? openClawApiKeySource = null)
    {
        if (agent is { } selectedAgent) ValidateAgent(selectedAgent);
        if (authMode is { } selectedAuthMode) ValidateAuthMode(selectedAuthMode);
        if (agent is { } a && authMode is { } m)
            ValidateOpenClawApiKeySource(a, m, openClawApiKeySource);
        else if (openClawApiKeySource is not null)
            throw new ArgumentException("OpenClaw API key source is only valid for OpenClaw with ApiKey authentication.");
    }

    public static void ValidateForUpdate(AgentKind currentAgent, AgentAuthMode currentAuthMode,
        AgentKind? requestedAgent, AgentAuthMode? requestedAuthMode,
        OpenClawApiKeySource? currentOpenClawApiKeySource = null,
        OpenClawApiKeySource? requestedOpenClawApiKeySource = null)
    {
        // A migrated Claude+Auto record may remain untouched, but Auto is never a
        // valid result once the public PATCH supplies either agent/auth/source field.
        if (requestedAgent is null && requestedAuthMode is null && requestedOpenClawApiKeySource is null) return;

        var agent = requestedAgent ?? currentAgent;
        var authMode = requestedAuthMode ?? currentAuthMode;
        var openClawApiKeySource = agent == AgentKind.OpenClaw && authMode == AgentAuthMode.ApiKey
            ? requestedOpenClawApiKeySource ?? currentOpenClawApiKeySource
            : requestedOpenClawApiKeySource;

        // Source-only updates keep the current agent/auth pair (including migrated Auto).
        if (requestedAgent is not null || requestedAuthMode is not null)
        {
            ValidateAgent(agent);
            ValidateAuthMode(authMode);
        }

        ValidateOpenClawApiKeySource(agent, authMode, openClawApiKeySource);
    }

    public static void ValidateForDuplicatedSession(AgentKind agent, AgentAuthMode authMode,
        OpenClawApiKeySource? openClawApiKeySource = null)
    {
        ValidateAgent(agent);
        if (agent == AgentKind.Claude && authMode == AgentAuthMode.Auto) return;
        ValidateAuthMode(authMode);
        ValidateOpenClawApiKeySource(agent, authMode, openClawApiKeySource);
    }


    public static AgentPolicy ResolvePolicy(AgentPolicy? policy, IReadOnlyList<string> legacyAllowedTools) =>
        policy
        ?? (legacyAllowedTools.Count > 0
            ? new AgentPolicy { AllowedTools = legacyAllowedTools.ToArray() }
            : new AgentPolicy());

    private static void ValidateAgent(AgentKind agent)
    {
        if (agent is not AgentKind.Claude and not AgentKind.Codex and not AgentKind.Cursor
            and not AgentKind.OpenClaw and not AgentKind.OpenCode)
            throw new ArgumentException("Unsupported agent kind.");
    }

    private static void ValidateAuthMode(AgentAuthMode authMode)
    {
        if (authMode is not AgentAuthMode.Subscription and not AgentAuthMode.ApiKey and not AgentAuthMode.CustomEndpoint)
            throw new ArgumentException("Authentication mode must be Subscription, ApiKey or CustomEndpoint.");
    }

    /// <summary>
    /// Whether the session runs on a stored provider login. Several places used to read "not
    /// ApiKey" as "on an account"; a custom-endpoint session has no account either, and taking it
    /// for one would let a usage-limit report retire a login the session never used.
    /// </summary>
    public static bool UsesProviderAccount(AgentAuthMode authMode) =>
        authMode is AgentAuthMode.Subscription or AgentAuthMode.Auto;

    /// <summary>
    /// The agents whose CLI can be pointed at a custom endpoint and was verified against one:
    /// Claude Code speaks the Anthropic Messages API, Codex the OpenAI Responses API, OpenCode
    /// OpenAI Chat Completions. Cursor's CLI talks only to Cursor's own backend, and OpenClaw's
    /// provider config is not written by anything here yet.
    /// </summary>
    public static bool SupportsCustomEndpoint(AgentKind agent) =>
        agent is AgentKind.Claude or AgentKind.Codex or AgentKind.OpenCode;

    public const int MaxModelEndpointUrlLength = 500;
    public const int MaxModelNameLength = 200;

    /// <summary>
    /// Checks the endpoint fields against the effective agent and auth mode and returns them
    /// normalised, or both null when the mode is not CustomEndpoint. The URL is used only by the
    /// session pod and never fetched by the backend, so it is no SSRF surface here; what the pod
    /// may reach is the network policy's decision (docs/custom-model-endpoints.md).
    /// </summary>
    public static (string? Url, string? Model) ValidateModelEndpoint(AgentKind agent, AgentAuthMode authMode,
        string? url, string? model)
    {
        url = string.IsNullOrWhiteSpace(url) ? null : url.Trim();
        model = string.IsNullOrWhiteSpace(model) ? null : model.Trim();
        if (authMode != AgentAuthMode.CustomEndpoint)
        {
            if (url is not null)
                throw new ArgumentException("A model endpoint only applies to CustomEndpoint authentication.");
            // Optional on a provider account (#461): the model the session starts on, empty for
            // the CLI's default. OpenClaw picks its model from the provider key at start
            // (openclaw/select-model.js) and nothing here would pass a choice on.
            if (model is null) return (null, null);
            if (!SupportsModelChoice(agent))
                throw new ArgumentException($"{agent} sessions cannot choose a model at create yet; leave the model empty.");
            ValidateModelName(model);
            return (null, model);
        }

        if (!SupportsCustomEndpoint(agent))
            throw new ArgumentException(
                $"{agent} cannot use a custom model endpoint yet; choose Claude, Codex or OpenCode, or another authentication mode.");
        if (url is null)
            throw new ArgumentException("A model endpoint URL is required for CustomEndpoint authentication.");
        if (model is null)
            throw new ArgumentException("A model name is required for CustomEndpoint authentication.");
        if (url.Length > MaxModelEndpointUrlLength
            || !Uri.TryCreate(url, UriKind.Absolute, out var parsed)
            || parsed.Scheme is not ("http" or "https")
            || string.IsNullOrEmpty(parsed.Host))
            throw new ArgumentException("The model endpoint must be an absolute http:// or https:// URL.");
        // A key in the URL would be stored in the session row and shown to everyone who can read
        // the session; it belongs in the write-only credential instead.
        if (!string.IsNullOrEmpty(parsed.UserInfo))
            throw new ArgumentException("Store the endpoint's key as the custom endpoint API key, not in the URL.");
        if (!string.IsNullOrEmpty(parsed.Query) || !string.IsNullOrEmpty(parsed.Fragment))
            throw new ArgumentException("Give the endpoint's API base without query or fragment, e.g. https://llm.example.com/v1.");
        ValidateModelName(model);
        return (url.TrimEnd('/'), model);
    }

    /// <summary>The agents whose runtime passes a chosen model to its CLI (docs/design/model-discovery.md).</summary>
    public static bool SupportsModelChoice(AgentKind agent) =>
        agent is AgentKind.Claude or AgentKind.Codex or AgentKind.Cursor or AgentKind.OpenCode;

    // The name lands in a TOML string, a JSON object key, a CLI argument and an environment
    // variable. The runtimes escape it, but no model id needs whitespace or control characters,
    // and refusing them here keeps a confusing pod failure from being the first report. A leading
    // "-" would read as an option on Cursor's command line.
    private static void ValidateModelName(string model)
    {
        if (!IsValidModelName(model))
            throw new ArgumentException($"The model name must be at most {MaxModelNameLength} characters, without spaces, and not start with '-'.");
    }

    public static bool IsValidModelName(string model) =>
        model.Length <= MaxModelNameLength && !model.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)) && !model.StartsWith('-');

    private static void ValidateOpenClawApiKeySource(AgentKind agent, AgentAuthMode authMode,
        OpenClawApiKeySource? openClawApiKeySource)
    {
        var openClawApiKey = agent == AgentKind.OpenClaw && authMode == AgentAuthMode.ApiKey;
        if (openClawApiKey)
        {
            if (openClawApiKeySource is null || !Enum.IsDefined(openClawApiKeySource.Value))
                throw new ArgumentException("OpenClaw API key source is required for OpenClaw ApiKey authentication.");
            return;
        }

        if (openClawApiKeySource is not null)
            throw new ArgumentException("OpenClaw API key source is only valid for OpenClaw with ApiKey authentication.");
    }
}

/// <summary>How the frontend renders a session: terminal (PTY) or chat (stream-json).</summary>
public static class SessionUiMode
{
    public const string Terminal = "terminal";
    public const string Chat = "chat";

    /// <summary>Normalizes the requested UI mode (case-insensitive, empty = terminal) and
    /// rejects unsupported values or agent/mode combinations.</summary>
    public static string NormalizeForCreate(string? uiMode, AgentKind agent, SessionMode mode)
    {
        var normalized = string.IsNullOrWhiteSpace(uiMode) ? Terminal : uiMode.Trim().ToLowerInvariant();
        if (normalized is not (Terminal or Chat))
            throw new ArgumentException("UI mode must be 'terminal' or 'chat'.");
        if (normalized == Chat && (agent != AgentKind.Claude || mode != SessionMode.Interactive))
            throw new ArgumentException("Chat UI mode is only supported for interactive Claude sessions.");
        return normalized;
    }
}

/// <summary>Normalizes the optional agent description (trimmed, empty → null, length-capped).</summary>
public static class SessionDescription
{
    public const int MaxLength = 500;

    public static string? Normalize(string? description)
    {
        var trimmed = description?.Trim();
        if (string.IsNullOrEmpty(trimmed)) return null;
        if (trimmed.Length > MaxLength)
            throw new ArgumentException($"The description is limited to {MaxLength} characters.");
        return trimmed;
    }
}

/// <summary>
/// Normalizes the optional extra system prompt (trimmed, empty → null, length-capped).
///
/// The cap is there because the value travels to the agent as a pod environment variable: a
/// megabyte of instructions would not be rejected by validation but by the Kubernetes API when it
/// refused the oversized pod spec, which surfaces as an opaque session that never starts.
/// </summary>
public static class SessionSystemPrompt
{
    public const int MaxLength = 20_000;

    public static string? Normalize(string? systemPrompt)
    {
        var trimmed = systemPrompt?.Trim();
        if (string.IsNullOrEmpty(trimmed)) return null;
        if (trimmed.Length > MaxLength)
            throw new ArgumentException($"The system prompt is limited to {MaxLength} characters.");
        return trimmed;
    }
}

/// <summary>
/// Validates the repository list a caller asked for.
///
/// None of this was checked before, which was tolerable while the only producers were a picker in
/// the browser and a chat command. An API or MCP caller composes the list itself, so the limits
/// have to live in the backend — the one cap that existed was <c>.max(32)</c> in the stdio server's
/// schema, which the REST API does not go through.
/// </summary>
public static class SessionRepos
{
    /// <summary>
    /// Each repository is one clone in a single init container, run in sequence. The cap is about
    /// the failure beyond it: a list of several hundred either runs for hours or is rejected by the
    /// Kubernetes API for pod-spec size, and both surface as a session that never starts for no
    /// visible reason.
    /// </summary>
    public const int MaxCount = 16;

    public const int MaxUrlLength = 2048;
    public const int MaxBranchLength = 256;

    /// <summary>
    /// Transports git can be asked for over the wire. <c>file://</c> and <c>ext::</c> are the
    /// notable omissions: <c>ext::</c> runs an arbitrary command as a transport helper, and
    /// <c>file://</c> would read paths inside the pod rather than a repository. Neither is
    /// something a caller naming a repository needs.
    /// </summary>
    private static readonly string[] AllowedSchemes = ["https://", "http://", "ssh://", "git://"];

    public static void Validate(IReadOnlyList<RepoRef> repos)
    {
        if (repos.Count > MaxCount)
            throw new ArgumentException($"A session is limited to {MaxCount} repositories.");

        foreach (var repo in repos)
        {
            var url = repo.Url?.Trim() ?? "";
            if (url.Length > MaxUrlLength)
                throw new ArgumentException($"A repository URL is limited to {MaxUrlLength} characters.");
            if ((repo.Branch?.Length ?? 0) > MaxBranchLength)
                throw new ArgumentException($"A branch name is limited to {MaxBranchLength} characters.");
            // A leading dash would reach `git clone` as an option rather than a URL. The script
            // quotes it, so this is not shell injection — but `--upload-pack=` is git's own.
            if (url.StartsWith('-'))
                throw new ArgumentException("A repository URL must not start with '-'.");
            if (!IsAcceptable(url))
                throw new ArgumentException(
                    $"Unsupported repository URL '{Truncate(url)}'. Use https, http, ssh or git, "
                    + "or scp-style user@host:path.");
        }
    }

    private static bool IsAcceptable(string url)
    {
        if (AllowedSchemes.Any(s => url.StartsWith(s, StringComparison.OrdinalIgnoreCase))) return true;
        // scp-style: user@host:path, which is how an SSH remote is usually written and what the
        // credentials dialog's own help text suggests. Rejecting a scheme-less string outright
        // would turn a working configuration into an error.
        var at = url.IndexOf('@');
        var colon = url.IndexOf(':');
        return at > 0 && colon > at + 1 && !url.Contains("://", StringComparison.Ordinal);
    }

    private static string Truncate(string url) => url.Length <= 80 ? url : url[..80] + "…";
}

/// <summary>A repository to check out into the session workspace.</summary>
public record RepoRef
{
    /// <summary>Clone URL (SSH or HTTPS).</summary>
    public required string Url { get; init; }
    public string? Branch { get; init; }
    /// <summary>Id of the connected Git provider whose OAuth token authenticates the
    /// clone/push (null = anonymous, SSH key, or manual PAT).</summary>
    public string? ProviderId { get; init; }
}

/// <summary>Request to start a new session.</summary>
public record CreateSessionRequest
{
    [JsonIgnore] public StartFileSpec[]? InitialFiles { get; init; }
    [JsonIgnore] public bool OwnerSetsUploads { get; init; }
    public string[]? RoutineUploadSites { get; init; }
    public bool? AutoUpdateRuntimeImages { get; init; }
    public string Title { get; init; } = "Untitled";

    /// <summary>What this agent is for — shown in the UI and to other agents of the project.</summary>
    public string? Description { get; init; }

    public SessionMode Mode { get; init; } = SessionMode.Interactive;

    /// <summary>UI rendering mode: "terminal" (default) or "chat" (interactive Claude only).</summary>
    public string UiMode { get; init; } = SessionUiMode.Terminal;

    /// <summary>Repositories cloned at startup (each into /workspace/&lt;name&gt;).</summary>
    public List<RepoRef> Repos { get; init; } = new();

    /// <summary>Legacy single-repo fields; folded into Repos when Repos is empty.</summary>
    public string? RepoUrl { get; init; }
    public string? RepoBranch { get; init; }

    /// <summary>Initial prompt – required for Autonomous/Scheduled. An Interactive session is
    /// started on it too and then stays live, so a caller can create a session that is already
    /// working and hand its URL to a person later.</summary>
    public string? Prompt { get; init; }

    /// <summary>
    /// Extra instructions appended to the agent's own system prompt — the caller's standing rules
    /// for the session, as opposed to the task in <see cref="Prompt"/>.
    ///
    /// Appended, never substituted: every one of the four agent CLIs also offers a way to *replace*
    /// its system prompt, and each of those takes the CLI's own tool and environment instructions
    /// with it, so one line of persona would disable the agent. Each runtime reaches the appending
    /// path differently — see the <c>session-prompt</c> module under the runtime in question.
    /// </summary>
    public string? SystemPrompt { get; init; }

    /// <summary>Optional personal project that owns the session grouping.</summary>
    public string? ProjectId { get; init; }

    /// <summary>Optional parent session for orchestration (child sessions).</summary>
    public string? ParentSessionId { get; init; }

    /// <summary>Cron expression, only for Scheduled (e.g. "0 6 * * 1-5").</summary>
    public string? Schedule { get; init; }
    public string? TimeZone { get; init; }

    /// <summary>MCP configuration as a JSON string (.mcp.json format), mounted into the container.</summary>
    public string? McpConfigJson { get; init; }

    /// <summary>Ids of catalog MCP servers to include (own, org, or EE-shared).
    /// Merged with McpConfigJson into the effective .mcp.json; inline entries win.</summary>
    public List<string> McpServerIds { get; init; } = new();

    /// <summary>
    /// Session-scoped OpenAPI/GraphQL MCP sources registered on the gateway for this session only.
    /// Optional <see cref="EphemeralApiSource.SaveToLibrary"/> also creates a personal catalog entry.
    /// </summary>
    public List<EphemeralApiSource> EphemeralApiSources { get; init; } = new();

    public AgentKind Agent { get; init; } = AgentKind.Claude;
    public AgentAuthMode AuthMode { get; init; } = AgentAuthMode.Subscription;
    /// <summary>Which existing API key OpenClaw should use; required only for OpenClaw + ApiKey.</summary>
    public OpenClawApiKeySource? OpenClawApiKeySource { get; init; }
    /// <summary>API base of a self-hosted model server, e.g. <c>https://llm.example.com/v1</c>;
    /// required for, and only valid with, CustomEndpoint authentication.</summary>
    public string? ModelEndpointUrl { get; init; }
    /// <summary>The model id the endpoint serves; required with CustomEndpoint.</summary>
    public string? ModelName { get; init; }
    public string? ModelEffort { get; init; }
    /// <summary>
    /// Which stored provider login (account) a Subscription session mounts. Null means the
    /// default account, resolved at every start — so a default changed later applies to the next
    /// resume — while an explicit id pins the session to that login. Checked against the user's
    /// accounts when the session is created, so an unknown id fails the request, not the pod.
    /// </summary>
    public string? CredentialId { get; init; }
    /// <summary>
    /// Which stored git personal access tokens the session's credential store is built from
    /// (docs/credential-scopes.md). Null means every stored PAT, as before; an empty list means
    /// none; <c>["*"]</c> is accepted as a spelling of null. An unknown id fails the request.
    /// </summary>
    public List<string>? GitPatIds { get; init; }
    /// <summary>
    /// Which stored secrets the session receives (docs/session-secrets.md). Null follows the
    /// project's selection — nothing for a session outside a project; a list narrows it and must
    /// lie within it; <c>["*"]</c> is accepted as a spelling of null. An unknown id fails the request.
    /// </summary>
    public List<string>? SecretIds { get; init; }
    public List<SessionSecretAccess>? SecretGrants { get; init; }
    /// <summary>
    /// The most a secret request of this session may later be granted (docs/session-secrets.md):
    /// set by the hub for a session created by a restricted token or spawned by another session,
    /// never read from a request body — a caller could otherwise lift its own limit.
    /// </summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public List<string>? SecretCeiling { get; init; }
    [System.Text.Json.Serialization.JsonIgnore]
    public List<StoredSessionSecretGrant>? InheritedSecretGrants { get; init; }
    /// <summary>The library MCP servers a project may give this session; null = no limit. Set by the hub for a
    /// session another one started (docs/project-mcp-servers.md), never read from a request body.</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public List<string>? McpCeiling { get; init; }
    /// <summary>Structured policy. When supplied, including as an empty object, it supersedes AllowedTools.</summary>
    public AgentPolicy? Policy { get; init; }
    /// <summary>Deprecated compatibility input; used only when Policy is omitted.</summary>
    public List<string> AllowedTools { get; init; } = new();

    /// <summary>Custom container image (glibc-based, bash+git+curl recommended). Empty = default agent image.</summary>
    public string? Image { get; init; }

    public bool? CommitTrailer { get; init; }
    /// <summary>Whether the repository's own agent settings start with the session
    /// (docs/project-agent-settings.md): false leaves them out, null is "as before", which uses them.</summary>
    public bool? RepositorySettings { get; init; }

    /// <summary>Run as root inside the container so tools can be installed (apt, npm -g, …).
    /// The pod stays unprivileged (no privileged mode, no hostPath, NetworkPolicies apply).</summary>
    public bool RunAsRoot { get; init; }

    /// <summary>
    /// Approve every tool-permission request of this session automatically, without asking in
    /// the web app or the messengers.
    ///
    /// Omit to use the instance default at creation. An explicit choice applies to any mode.
    /// </summary>
    public bool? AutoApprove { get; init; }

    public string Cpu { get; init; } = "500m";
    public string Memory { get; init; } = "1Gi";
    /// <summary>The pod's CPU/memory limit (#215, docs/session-resources.md); null or empty =
    /// the instance default (agent.maxCpu / agent.maxMemory). At most the instance ceiling, and
    /// never below the request.</summary>
    public string? CpuLimit { get; init; }
    public string? MemoryLimit { get; init; }

    /// <summary>
    /// Delete the session on its own after this many seconds (300 to 365 days); null or 0 = never.
    /// Measured from the point <see cref="AutoDeleteFrom"/> names. See docs/session-expiry.md.
    /// </summary>
    public int? AutoDeleteAfterSeconds { get; init; }
    /// <summary><c>start</c> or <c>lastActivity</c> (default). A scheduled session only accepts
    /// <c>start</c>: nobody attaches to a CronJob, so "last activity" would be its creation.</summary>
    public string? AutoDeleteFrom { get; init; }

    /// <summary>
    /// <c>auto</c> (default): when the session's provider account hits a usage limit, the hub
    /// moves the running session to another available account of the same provider.
    /// <c>off</c> keeps it where it is (docs/account-limits.md).
    /// </summary>
    public string? AccountFailover { get; init; }

    /// <summary>Lets the runs of a scheduled session use the integrated browser (docs/scheduled-browser.md). Nobody
    /// watches them, so it is off unless the owner turns it on in the web app; agents and API tokens cannot.</summary>
    public bool ScheduledBrowser { get; init; }
    public const string BrowserIsForTheOwner = "Only the owner can let a routine use the browser, in the web app.";
}

/// <summary>The two spellings of <see cref="CreateSessionRequest.AccountFailover"/> and how they
/// are stored: null for the default, so a row from before the column reads as <c>auto</c>.</summary>
public static class AccountFailoverMode
{
    public const string Auto = "auto";
    public const string Off = "off";

    /// <summary>The stored form: null for auto. Throws for anything but the two words.</summary>
    public static string? Normalize(string? value)
    {
        var text = value?.Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(text) || text == Auto) return null;
        if (text == Off) return Off;
        throw new ArgumentException("accountFailover must be \"auto\" or \"off\".");
    }

    public static bool IsOff(string? stored) => string.Equals(stored, Off, StringComparison.OrdinalIgnoreCase);

    public static string Display(string? stored) => IsOff(stored) ? Off : Auto;
}

/// <summary>Session-scoped OpenAPI/GraphQL source registered on the in-process MCP gateway.</summary>
public sealed record EphemeralApiSource
{
    public string Name { get; init; } = "";
    public string SpecUrl { get; init; } = "";
    public string? SpecType { get; init; }
    public string? BaseUrl { get; init; }
    public JsonElement? Auth { get; init; }
    public string? Secret { get; init; }
    /// <summary>When true, also create a personal <c>kind=api</c> catalog entry.</summary>
    public bool SaveToLibrary { get; init; }
}

/// <summary>
/// Partial update of an existing session. Null = unchanged. Everything except
/// the title only takes effect the next time the session is (re)started.
/// </summary>
public record UpdateSessionRequest
{
    private bool? _autoUpdateRuntimeImages;
    [JsonIgnore]
    public bool AutoUpdateRuntimeImagesSpecified { get; private set; }
    public bool? AutoUpdateRuntimeImages
    {
        get => _autoUpdateRuntimeImages;
        init { _autoUpdateRuntimeImages = value; AutoUpdateRuntimeImagesSpecified = true; }
    }
    /// <summary>Cron expression; scheduled sessions only. Null leaves it unchanged.</summary>
    public string? Schedule { get; init; }
    public string? TimeZone { get; init; }
    public string? Title { get; init; }
    /// <summary>Agent description; null = unchanged, empty string clears it. Applies immediately.</summary>
    public string? Description { get; init; }
    /// <summary>
    /// Extra system-prompt instructions (see <see cref="CreateSessionRequest.SystemPrompt"/>);
    /// null = unchanged, empty string clears it. Same normalization and cap as on create.
    ///
    /// Takes effect on the next start or resume, not on the live pod: the value reaches the agent
    /// as a pod environment variable, and the resume path rebuilds the create request from the
    /// stored record, so the record is the only place that has to change.
    /// </summary>
    public string? SystemPrompt { get; init; }
    /// <summary>
    /// The task (see <see cref="CreateSessionRequest.Prompt"/>); null = unchanged. Scheduled
    /// sessions only, and never blank, as on create: every run of a schedule starts on it, so it
    /// is patched into the CronJob's template and reaches the next run, while a run in progress
    /// keeps the text it started with. Any other session has already been handed its prompt.
    /// </summary>
    public string? Prompt { get; init; }
    public string? ExpectedPrompt { get; init; }
    /// <summary>Custom container image; empty string resets to the default agent image.</summary>
    public string? Image { get; init; }
    public bool? CommitTrailer { get; init; }
    /// <summary>Whether the repository's own agent settings start with the session
    /// (docs/project-agent-settings.md): false leaves them out, null is "as before", which uses them.</summary>
    public bool? RepositorySettings { get; init; }
    public bool? RunAsRoot { get; init; }
    /// <summary>Auto-approve tool permissions. Unlike the other fields this takes effect
    /// immediately — the backend evaluates it per permission request, so it can be flipped
    /// on a running session without a restart.</summary>
    public bool? AutoApprove { get; init; }
    public string? Cpu { get; init; }
    public string? Memory { get; init; }
    /// <summary>The pod's limits; null = unchanged, empty string = back to the instance default.
    /// Like the requests they reach a running pod only through a restart, which
    /// <c>POST /api/sessions/{id}/apply-resources</c> does (docs/session-resources.md).</summary>
    public string? CpuLimit { get; init; }
    public string? MemoryLimit { get; init; }
    /// <summary>Inline MCP config (.mcp.json); null = unchanged, empty string clears inline
    /// config only (catalog <see cref="McpServerIds"/> are unchanged unless also sent).</summary>
    public string? McpConfigJson { get; init; }
    /// <summary>Catalog MCP servers; null = unchanged, empty list = none.</summary>
    public List<string>? McpServerIds { get; init; }
    /// <summary>
    /// Session-scoped OpenAPI/GraphQL MCP sources; null = unchanged, empty list clears,
    /// non-empty replaces all ephemerals for the session (then MCP secret is re-assembled).
    /// </summary>
    public List<EphemeralApiSource>? EphemeralApiSources { get; init; }
    public AgentKind? Agent { get; init; }
    public AgentAuthMode? AuthMode { get; init; }
    /// <summary>Which existing API key OpenClaw should use; only for OpenClaw + ApiKey.</summary>
    public OpenClawApiKeySource? OpenClawApiKeySource { get; init; }
    /// <summary>Endpoint for the next start; null = unchanged. Dropped when the session leaves
    /// CustomEndpoint authentication.</summary>
    public string? ModelEndpointUrl { get; init; }
    /// <summary>Model for the next start; null = unchanged.</summary>
    public string? ModelName { get; init; }
    public string? ModelEffort { get; init; }
    /// <summary>Provider account for the next start; null = unchanged, empty string = back to the
    /// default account. A running session is switched live through the credential endpoint instead.</summary>
    public string? CredentialId { get; init; }
    /// <summary>Git PATs for the next start; null = unchanged, empty = none, <c>["*"]</c> = all.
    /// The empty-string convention of the text fields cannot express "all" for a list, hence the
    /// wildcard.</summary>
    public List<string>? GitPatIds { get; init; }
    /// <summary>Secret selection; null = unchanged, <c>["*"]</c> = follow the project again. Files
    /// follow at once in a running session, variables at its next start.</summary>
    public List<string>? SecretIds { get; init; }
    public List<SessionSecretAccess>? SecretGrants { get; init; }
    /// <summary>Keeps only these of the secrets granted on request; null = unchanged, [] = revoke all.
    /// Nothing can be added this way (docs/session-secrets.md).</summary>
    public List<string>? SecretGrantIds { get; init; }
    public AgentPolicy? Policy { get; init; }
    /// <summary>Replacement repo list; null = unchanged.</summary>
    public List<RepoRef>? Repos { get; init; }
    /// <summary>
    /// Self-deletion deadline; null = unchanged, 0 = off (the basis is cleared with it). Like
    /// <see cref="AutoApprove"/> this is not a runtime field: nothing in the pod changes, so it
    /// applies at once and is allowed on a scheduled session.
    /// </summary>
    public int? AutoDeleteAfterSeconds { get; init; }
    /// <summary><c>start</c> or <c>lastActivity</c>; null = unchanged.</summary>
    public string? AutoDeleteFrom { get; init; }
    /// <summary><c>auto</c> or <c>off</c>; null = unchanged. Not a runtime field: the hub reads it
    /// when a limit is reported, so it applies to the running session.</summary>
    public string? AccountFailover { get; init; }
    /// <summary>See <see cref="CreateSessionRequest.ScheduledBrowser"/>; null = unchanged. Applies from the next run.</summary>
    public bool? ScheduledBrowser { get; init; }
    public string[]? ExpectedRoutineUploadSites { get; init; }
    public string[]? RoutineUploadSites { get; init; }
    /// <summary>Replacement project assignment; null removes the assignment when supplied.</summary>
    private string? _projectId;
    [JsonIgnore]
    public bool ProjectIdSpecified { get; private set; }
    public string? ProjectId
    {
        get => _projectId;
        init { _projectId = value; ProjectIdSpecified = true; }
    }
    /// <summary>The owner asked for this in the app. Only then does moving the session end the limit on its project's
    /// MCP servers (docs/project-mcp-servers.md, "Child sessions"). Set by the controller, never read from a request.</summary>
    [JsonIgnore]
    public bool OwnerMoves { get; init; }
}

/// <summary>
/// The subset of <see cref="UpdateSessionRequest"/> the token-authenticated remote API accepts.
/// A separate type rather than the full request: the remote surface is for driving sessions,
/// and letting a token rewrite the image, root mode or repositories of a session would widen
/// what a leaked token can do far beyond what the feature needed.
/// </summary>
public sealed record RemoteUpdateSessionRequest
{
    public string? Schedule { get; init; }
    public string? TimeZone { get; init; }
    /// <summary>A scheduled session's task, like <see cref="UpdateSessionRequest.Prompt"/>. A token
    /// that may create a session with a task may also change the task of one it owns.</summary>
    public string? Prompt { get; init; }
    public string? ExpectedPrompt { get; init; }
    public List<SessionSecretAccess>? SecretGrants { get; init; }
    public string? Title { get; init; }
    public string? Description { get; init; }
    /// <summary>Null = unchanged, 0 = off. See <see cref="UpdateSessionRequest.AutoDeleteAfterSeconds"/>.</summary>
    public int? AutoDeleteAfterSeconds { get; init; }
    public string? AutoDeleteFrom { get; init; }
    /// <summary><c>auto</c> or <c>off</c>; null = unchanged (docs/account-limits.md).</summary>
    public string? AccountFailover { get; init; }

    public UpdateSessionRequest ToUpdate() => new()
    {
        Title = Title,
        Schedule = Schedule, TimeZone = TimeZone, Prompt = Prompt, ExpectedPrompt = ExpectedPrompt,
        Description = Description,
        AutoDeleteAfterSeconds = AutoDeleteAfterSeconds,
        AutoDeleteFrom = AutoDeleteFrom,
        AccountFailover = AccountFailover,
        SecretGrants = SecretGrants
    };
}

/// <summary>
/// Continues a finished or paused autonomous session as an interactive one, in the same
/// conversation where the runtime can (docs/session-mode-conversion.md).
/// </summary>
public record ConvertSessionRequest
{
    /// <summary>Target mode. Only "interactive" is accepted; null means the same.</summary>
    public string? Mode { get; init; }
    /// <summary>"terminal" (default) or "chat" (interactive Claude only), validated like on create.</summary>
    public string? UiMode { get; init; }
    /// <summary>
    /// Null takes the interactive default (off): the autonomous run approved everything because
    /// nobody was there to ask; now somebody is. True keeps the run's setting.
    /// </summary>
    public bool? AutoApprove { get; init; }
    /// <summary>Start the session right away (default). False only changes the record.</summary>
    public bool Resume { get; init; } = true;
}

/// <param name="Prompt">Replaces the copied task (#724); null copies the source's. Blank yields a
/// copy without one, which only an interactive copy may be (create refuses the other modes).</param>
/// <param name="SystemPrompt">Replaces the copied system prompt; null copies the source's, an
/// empty string yields a copy without one (create-side normalization turns it into null).</param>
/// <param name="AutoDeleteAfterSeconds">Replaces the copied self-deletion deadline; null copies
/// the source's setting, 0 yields a copy that never deletes itself.</param>
/// <param name="GitPatIds">Replaces the copied PAT selection; null copies the source's.</param>
/// <param name="SecretIds">Replaces the copied secret selection; null copies the source's when the
/// copy stays in the source's project, and follows the new project otherwise.</param>
public sealed record DuplicateSessionRequest(string Title, string? ProjectId, bool IncludeMcp,
    AgentKind? Agent = null, AgentAuthMode? AuthMode = null, AgentPolicy? Policy = null,
    OpenClawApiKeySource? OpenClawApiKeySource = null,
    List<string>? McpServerIds = null,
    string? SystemPrompt = null, string? CredentialId = null,
    int? AutoDeleteAfterSeconds = null, string? AutoDeleteFrom = null,
    List<string>? GitPatIds = null, string? AccountFailover = null,
    List<string>? SecretIds = null, List<SessionSecretAccess>? SecretGrants = null,
    string? Cpu = null, string? Memory = null, string? CpuLimit = null, string? MemoryLimit = null,
    string? Prompt = null, string? ModelName = null, string? ModelEffort = null, bool CopyModelEffort = false);

public static class SessionDuplication
{
    public static CreateSessionRequest CopyableRequest(SessionRecord source, DuplicateSessionRequest request)
    {
        var agent = request.Agent ?? source.Agent;
        var authMode = request.AuthMode ?? source.AuthMode;
        return new()
        {
            // An account belongs to one provider, so the source's choice only carries over while
            // the copy keeps the agent; a copy switched to another agent falls back to its default.
            // It is dropped for an API-key copy too: creation rejects any account on one, so
            // carrying it over would turn "copy as API key" into a 400 about a field never shown.
            CredentialId = request.CredentialId
                ?? (agent == source.Agent && AgentConfiguration.UsesProviderAccount(authMode) ? source.CredentialId : null),
            // The PAT selection is configuration, not conversation, so a copy keeps it; the
            // stored form is a JSON array or null, which the create side reads back the same way.
            GitPatIds = request.GitPatIds ?? Services.GitPatSelection.Parse(source.GitPatIdsJson)?.ToList(),
            // A narrowed list is only meaningful inside the project it narrows: carried into
            // another project it would be refused there, or hand over a secret that project does
            // not select. A copy that moves follows its new project instead.
            SecretIds = request.SecretIds ?? (request.ProjectId == source.ProjectId
                ? Services.SessionSecretSelection.Parse(source.SecretIdsJson)?.ToList()
                : null),
            // A copy is not a move: it is held to what its source was, until its owner puts it into another project.
            McpCeiling = request.ProjectId == source.ProjectId && source.McpCeilingJson is { } ceiling
                ? Deserialize<List<string>>(ceiling) : null,
            SecretGrants = request.SecretGrants,
            Title = request.Title,
            Description = source.Description,
            ProjectId = request.ProjectId,
            Mode = source.Mode,
            // A copy is a new session, and new sessions run on the PTY (#114): copying a chat
            // session's headless transport would hand the copy a session without a terminal,
            // where the CLI's /login and menus cannot be reached.
            UiMode = SessionUiMode.Terminal,
            Repos = Deserialize<List<RepoRef>>(source.ReposJson),
            RepoUrl = source.RepoUrl,
            Prompt = request.Prompt is null ? source.Prompt
                : string.IsNullOrWhiteSpace(request.Prompt) ? null : request.Prompt,
            // The standing rules belong to the configuration being copied, unlike the
            // conversation they shaped; the duplicate dialog shows them so they can be edited.
            SystemPrompt = request.SystemPrompt ?? source.SystemPrompt,
            Schedule = source.Schedule, TimeZone = source.Mode == SessionMode.Scheduled ? source.TimeZone : null,
            McpConfigJson = request.IncludeMcp ? source.McpConfigJson : null,
            // An explicit list (from the duplicate dialog's picker) wins; otherwise the
            // catalog servers follow the IncludeMcp choice like the inline config does.
            McpServerIds = request.McpServerIds
                ?? (request.IncludeMcp ? Deserialize<List<string>>(source.McpServerIdsJson) : new List<string>()),
            Agent = agent,
            AuthMode = authMode,
            OpenClawApiKeySource = agent == AgentKind.OpenClaw && authMode == AgentAuthMode.ApiKey
                ? request.OpenClawApiKeySource ?? source.OpenClawApiKeySource
                : null,
            // Configuration like the agent itself, so a copy that stays on the endpoint keeps it;
            // one switched to another mode would be refused for carrying it.
            ModelEndpointUrl = authMode == AgentAuthMode.CustomEndpoint ? source.ModelEndpointUrl : null,
            // A chosen provider model follows the copy while agent and endpoint-ness stay; another
            // agent's or an endpoint's id would be wrong for the new configuration.
            ModelEffort = request.ModelEffort,
            ModelName = request.ModelName ?? ((authMode == AgentAuthMode.CustomEndpoint) == (source.AuthMode == AgentAuthMode.CustomEndpoint)
                && (authMode == AgentAuthMode.CustomEndpoint || agent == source.Agent) ? source.ModelName : null),
            Policy = request.Policy ?? DeserializeOptional<AgentPolicy>(source.AgentPolicyJson),
            // An explicit structured policy, including an empty default-deny policy,
            // supersedes legacy AllowedTools instead of rehydrating it later.
            AllowedTools = request.Policy is null ? Deserialize<List<string>>(source.AllowedToolsJson) : new List<string>(),
            Image = source.Image,
            CommitTrailer = source.CommitTrailer, RunAsRoot = source.RunAsRoot,
            // Said, because nothing would mean the administrator's default, and a copy does what its source does.
            RepositorySettings = source.RepositorySettings ?? (source.ReposJson is null && source.RepoUrl is null ? null : true),
            AutoApprove = source.AutoApprove,
            Cpu = request.Cpu ?? source.Cpu,
            Memory = request.Memory ?? source.Memory,
            // "" asks for the instance default, which create stores as null.
            CpuLimit = request.CpuLimit ?? source.CpuLimit,
            MemoryLimit = request.MemoryLimit ?? source.MemoryLimit,
            // The setting is configuration and copies; the timestamps are not, so the copy's
            // countdown starts from its own creation. An explicit 0 means "no deadline" here as
            // it does on PATCH; create-side normalization turns it into null.
            AutoDeleteAfterSeconds = request.AutoDeleteAfterSeconds ?? source.AutoDeleteAfterSeconds,
            AutoDeleteFrom = request.AutoDeleteFrom ?? source.AutoDeleteFrom,
            // Configuration, like the deadline: a copy keeps the source's choice unless told otherwise.
            AccountFailover = request.AccountFailover ?? source.AccountFailover,
            ScheduledBrowser = source.ScheduledBrowser
        };
    }

    private static T Deserialize<T>(string? json) where T : new()
    {
        if (string.IsNullOrWhiteSpace(json)) return new T();
        try { return System.Text.Json.JsonSerializer.Deserialize<T>(json, new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web)) ?? new T(); }
        catch (System.Text.Json.JsonException) { return new T(); }
    }

    private static T? DeserializeOptional<T>(string? json) where T : class
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        try { return System.Text.Json.JsonSerializer.Deserialize<T>(json,
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web)); }
        catch (System.Text.Json.JsonException) { return null; }
    }
}

/// <summary>View of a running or scheduled session.</summary>
/// <summary>
/// The session's pod was lost to the platform while its agent ran (docs/session-interruption-recovery.md).
/// <c>restarting</c>: the hub is bringing it back; <c>gaveUp</c>: it was left paused, <see cref="Reason"/> says why.
/// </summary>
public sealed record SessionInterruptionInfo(string State, int Attempts, DateTime InterruptedAt,
    DateTime? NextAttemptAt, string? Reason);

/// <summary>An MCP server the runtime left out or gave another name, and why.</summary>
/// <param name="As">For <c>renamed</c>: what the server is called in the session, because
/// <paramref name="Other"/> has its name already (docs/mcp-server-names.md).</param>
public record RuntimeMcpProblem(string Name, string Reason, string? As = null, string? Other = null);

/// <summary>What the runtime did with the repository's agent settings at this start: files it left out, files that stay
/// because of local changes, and files that are not from the repository. Empty lists mean there was nothing.</summary>
/// <param name="NotAllowed">What the repository allows for Cursor and the session does not (docs/cursor-permissions.md).
/// Also in a session that uses the repository's settings.</param>
/// <param name="SetAside">For a changed file that was renamed for the same reason: the command that undoes it.</param>
public record RepositorySettingsReport(string[] LeftOut, string[] Present, string[] Own, string[]? NotAllowed = null, string[]? SetAside = null);

/// <summary>A session an agent has started, with what it has to know about the texts it gave.</summary>
public sealed record SpawnedSessionInfo : SessionInfo
{
    [System.Diagnostics.CodeAnalysis.SetsRequiredMembers]
    public SpawnedSessionInfo(SessionInfo session) : base(session) { }
    public string? Note { get; init; }
}

public record SessionInfo
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? SignalNotice { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public StartProblem? StartProblem
    {
        get => Interruption is { State: "gaveUp" } stopped && Phase == Services.SessionStatus.Paused
            ? StartProblem.RecoveryStopped(stopped.InterruptedAt) : field;
        init;
    }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public WaitingForFiles? WaitingForFiles { get; init; }
    public string[]? RoutineUploadSites { get; init; }
    /// <summary>Display only. Never used as the model to launch.</summary>
    public string? ReportedModel { get; init; }
    public RuntimeMcpProblem[] RuntimeMcpProblems { get; init; } = [];
    /// <summary>"extension-missing", "setup-token-refused": what this start has to tell (docs/claude-setup-token.md).</summary>
    public string[] RuntimeNotices { get; init; } = [];
    /// <summary>Null until the runtime of this start has answered. One that does not know the setting never does.</summary>
    public RepositorySettingsReport? RepositorySettingsReport { get; init; }
    public SessionInterruptionInfo? Interruption { get; init; }
    public long ExecutionGeneration { get; init; }
    public bool ProviderSwitchPending { get; init; }
    public string? AccessRole { get; init; }
    public bool? CanWrite { get; init; }
    public bool? AutoUpdateRuntimeImages { get; init; }
    public required string Id { get; init; }
    public required string Title { get; init; }
    /// <summary>What this agent is for (null = none set).</summary>
    public string? Description { get; init; }
    public required string Owner { get; init; }
    public string? ProjectId { get; init; }
    /// <summary>Optional parent session for orchestration (null = root session).</summary>
    public string? ParentSessionId { get; init; }
    public required SessionMode Mode { get; init; }
    /// <summary>UI rendering mode: "terminal" or "chat".</summary>
    public string UiMode { get; init; } = SessionUiMode.Terminal;
    /// <summary>First repo URL (backward-compatible display field).</summary>
    public string? RepoUrl { get; init; }
    public List<RepoRef> Repos { get; init; } = new();
    /// <summary>Whether the session has an MCP configuration.</summary>
    public bool HasMcp { get; init; }
    /// <summary>MCP config JSON (returned so the edit dialog can prefill it).</summary>
    public string? McpConfigJson { get; init; }
    /// <summary>Catalog MCP servers included in this session.</summary>
    public IReadOnlyList<string> McpServerIds { get; init; } = Array.Empty<string>();
    public string? FailureReason { get; init; }
    public string? SaveWarning { get; init; }
    public DateTime? WarningSaveTime { get; init; }
    public bool MaintenanceInProgress { get; init; }
    public string? StoppedBy { get; init; }
    public required string Phase { get; init; }       // Pending | Running | Paused | Succeeded | Failed | Scheduled
    public string? PodIp { get; init; }
    public DateTime CreatedAt { get; init; }
    public string? Prompt { get; init; }
    /// <summary>Extra system-prompt text this session runs with (null = none).</summary>
    public string? SystemPrompt { get; init; }
    /// <summary>
    /// Where a person opens this session in the web app, e.g.
    /// <c>https://agenthub.example.com/s/ab12cd</c> — what an API or MCP caller hands over when a
    /// human is meant to take the session on.
    ///
    /// Null when <c>FrontendOrigin</c> is not configured. Deliberately not derived from the
    /// request: the link is handed to a user, and a forwarded Host header would point them at
    /// whatever host the forwarder claimed to be.
    /// </summary>
    public string? Url { get; init; }
    public IReadOnlyList<string> AllowedTools { get; init; } = Array.Empty<string>();
    public AgentKind Agent { get; init; } = AgentKind.Claude;
    public AgentAuthMode AuthMode { get; init; } = AgentAuthMode.Auto;
    /// <summary>Which existing API key OpenClaw uses; set only for OpenClaw + ApiKey.</summary>
    public OpenClawApiKeySource? OpenClawApiKeySource { get; init; }
    /// <summary>The self-hosted endpoint; set only for CustomEndpoint. Never carries the key.</summary>
    public string? ModelEndpointUrl { get; init; }
    public string? ModelName { get; init; }
    public string? ModelEffort { get; init; }
    /// <summary>The provider account this session is pinned to; null = the default account.</summary>
    public string? CredentialId { get; init; }
    /// <summary>The account the last start mounted — what an unpinned session actually runs on
    /// (docs/account-limits.md). Null before the first start and for API-key sessions.</summary>
    public string? ResolvedCredentialId { get; init; }
    /// <summary>The stored git PATs this session is built with; null = all of them.</summary>
    public IReadOnlyList<string>? GitPatIds { get; init; }
    /// <summary>The secret selection as stored; null = the project's. Ids and nothing else.</summary>
    public IReadOnlyList<string>? SecretIds { get; init; }
    /// <summary>Secrets the owner granted this session by answering its requests.</summary>
    public IReadOnlyList<string>? SecretGrantIds { get; init; }
    public IReadOnlyList<StoredSessionSecretGrant> SecretGrants { get; init; } = [];
    public IReadOnlyList<SessionSecretProvenance> EffectiveSecrets { get; init; } = [];
    /// <summary>MCP servers of the project this session starts without, for its owner only.</summary>
    public IReadOnlyList<ProjectMcpProblem> ProjectMcpProblems { get; init; } = [];
    public AgentPolicy Policy { get; init; } = new();
    public string? Schedule { get; init; }
    public string? TimeZone { get; init; }
    public DateTimeOffset? NextRunAt { get; init; }
    public bool QuestionPending { get; init; }
    /// <summary>A question dialog is open in the agent CLI (#361); <see cref="QuestionPending"/> also means "your turn".</summary>
    public bool QuestionOpen { get; init; }
    /// <summary>The open dialog's question, for the sidebar's tooltip; null when none is open.</summary>
    public string? QuestionTitle { get; init; }
    public bool OutdatedImage { get; init; }
    /// <summary>A finished session with saved state can be resumed.</summary>
    public bool CanResume { get; init; }
    /// <summary>A finished or paused autonomous session can be continued interactively.</summary>
    public bool CanConvertToInteractive { get; init; }
    /// <summary>The mode this session was converted from, or null if it never was.</summary>
    public SessionMode? ConvertedFrom { get; init; }
    /// <summary>Custom image of the session (null = default agent image).</summary>
    public string? Image { get; init; }
    public bool? CommitTrailer { get; init; }
    /// <summary>Whether the repository's own agent settings start with the session
    /// (docs/project-agent-settings.md): false leaves them out, null is "as before", which uses them.</summary>
    public bool? RepositorySettings { get; init; }
    /// <summary>Only in the answer to a creation: why a child session leaves them out although it did not ask for that, so
    /// that the agent that started it can tell its owner.</summary>
    public string? RepositorySettingsReason { get; init; }
    public bool RunAsRoot { get; init; }
    /// <summary>Runs of this scheduled session may use the integrated browser.</summary>
    public bool ScheduledBrowser { get; init; }
    /// <summary>Tool permissions are approved automatically for this session.</summary>
    public bool AutoApprove { get; init; }
    public string Cpu { get; init; } = "500m";
    public string Memory { get; init; } = "1Gi";
    /// <summary>The limits as set for this session; null = the instance default.</summary>
    public string? CpuLimit { get; init; }
    public string? MemoryLimit { get; init; }
    /// <summary>What the pod requests and is limited to once the instance bounds are applied:
    /// the values above, or the defaults and clamps they resolve to (docs/session-resources.md).</summary>
    public Services.EffectiveSessionResources? Resources { get; init; }
    /// <summary>The running pod was started with other resources than <see cref="Resources"/>;
    /// they apply at its next start, or now through apply-resources.</summary>
    public bool ResourcesPendingRestart { get; init; }
    /// <summary>The choice about the repository's agent settings was changed and applies at the next start.</summary>
    public bool RepositorySettingsPendingRestart { get; init; }
    /// <summary>They were to be left out, and the runtime never said that it did: it may not know the choice.</summary>
    public bool RepositorySettingsUnanswered { get; init; }
    /// <summary>The running pod started with other secret variables than the session has now
    /// (a grant, a revoke, a new value or a rename since its start): they reach the agent at its
    /// next start, or now through apply-resources. Files are not counted; they update live (#255).</summary>
    public bool SecretsPendingRestart { get; init; }
    /// <summary>A project move of this scheduled session stopped after the record changed: the
    /// schedule stays suspended, so no run starts with half of each project, until the move is
    /// retried (docs/session-organization.md).</summary>
    public bool ScheduleMoveUnfinished { get; init; }
    /// <summary>"missing": the cluster has no schedule for this routine, so it never runs. "unknown": it did not
    /// answer. Null when all is well (docs/missing-schedules.md).</summary>
    public string? ScheduleState { get; init; }
    /// <summary>With a missing schedule: "lost" when the API sources that came with the routine were never stored, so
    /// that it has to be created anew; "unknown" when the hub cannot tell.</summary>
    public string? ScheduleSources { get; init; }
    /// <summary>This scheduled session's next run would start with other secret variables than
    /// its variable copy holds: an update of its template failed and is retried at the next sync
    /// or through apply-resources (#301).</summary>
    public bool ScheduleSecretsOutdated { get; init; }
    /// <summary>This session's secret copies were withdrawn after a failed rewrite (#303): its files
    /// and later runs receive no secrets until a sync writes them again (resync-secrets).</summary>
    public bool SecretsWithdrawn { get; init; }
    public BrowserSummary Browser { get; init; } = BrowserSummary.Stopped;
    /// <summary>Self-deletion deadline in seconds; null = the session is kept.</summary>
    public int? AutoDeleteAfterSeconds { get; init; }
    /// <summary><c>start</c> or <c>lastActivity</c>; null when there is no deadline.</summary>
    public string? AutoDeleteFrom { get; init; }
    /// <summary>When the sweep will delete the session, computed from the two fields above and
    /// the timestamps, so no client repeats the arithmetic. Null = never.</summary>
    public DateTime? ExpiresAt { get; init; }
    /// <summary>When the session was last used or its agent last worked (docs/session-expiry.md says what counts).</summary>
    public DateTime LastActivityAt { get; init; }
    /// <summary><c>auto</c> or <c>off</c>: whether the hub moves this session to another account
    /// when its own hits a usage limit (docs/account-limits.md).</summary>
    public string AccountFailover { get; init; } = AccountFailoverMode.Auto;
}

/// <summary>
/// Per-user credentials. These are written to a per-user Kubernetes secret
/// rather than being stored in plaintext in the database.
/// </summary>
public record UserCredentials
{
    public string? SshPrivateKey { get; init; }
    // Git personal access tokens are not part of this record. They live in a list keyed by host
    // (see GitPatStore) and have their own endpoints, because a merge-style PUT with one fixed
    // slot per provider cannot express "a second GitLab host".
    public string? AnthropicApiKey { get; init; }
    public string? OpenAiApiKey { get; init; }
    public string? CursorApiKey { get; init; }
    /// <summary>OpenCode API key from the opencode.ai console. One key serves both the OpenCode Go
    /// subscription and Zen pay-as-you-go; OpenCode reads it as OPENCODE_API_KEY.</summary>
    public string? OpenCodeApiKey { get; init; }
    /// <summary>Bearer key for the owner's self-hosted model endpoint (CustomEndpoint sessions).
    /// One key for every endpoint the owner uses; an endpoint without auth needs none.</summary>
    public string? CustomEndpointApiKey { get; init; }
    /// <summary>known_hosts entry of the git server (protects against MITM on the first clone).</summary>
    public string? GitKnownHosts { get; init; }
    public string? GitUserName { get; init; }
    public string? GitUserEmail { get; init; }
    /// <summary>Field names (camelCase, e.g. "gitlabToken") whose stored value should be removed.
    /// Empty fields are otherwise left unchanged (merge semantics).</summary>
    public List<string> Clear { get; init; } = new();
}

/// <summary>Which credential fields currently have a stored value (values are never returned).</summary>
public record CredentialStatus
{
    public bool SshPrivateKey { get; init; }
    /// <summary>Stored git personal access tokens — kind and host only, never the token.</summary>
    public IReadOnlyList<GitPatInfo> GitPats { get; init; } = Array.Empty<GitPatInfo>();
    public bool AnthropicApiKey { get; init; }
    public bool GitKnownHosts { get; init; }
    public bool OpenAiApiKey { get; init; }
    public bool CursorApiKey { get; init; }
    public bool OpenCodeApiKey { get; init; }
    public bool CustomEndpointApiKey { get; init; }
    public bool GitUserName { get; init; }
    public bool GitUserEmail { get; init; }
    public bool ClaudeSubscription { get; init; }
    public bool CodexSubscription { get; init; }
    public bool CursorSubscription { get; init; }
    public bool OpenclawSubscription { get; init; }
    public bool OpencodeSubscription { get; init; }
}

/// <summary>
/// One stored git personal access token as the API reports it. <c>Kind</c> is
/// <c>gitlab</c> or <c>github</c> (see <see cref="GitPatKind"/>); the token itself is never
/// included. A host can carry several tokens; <c>IsDefault</c> marks the one a session gets for
/// that host unless it chose another (docs/git-credentials.md). The author, when set, is the git
/// identity commits to that host are made with in a session using this token.
/// </summary>
public record GitPatInfo(string Id, string Kind, string Host, string? Label = null, bool IsDefault = false,
    string? AuthorName = null, string? AuthorEmail = null);

/// <summary>The kinds of PAT a session knows how to use; the kind decides the user part of
/// the store line so runtimes can distinguish credentials by provider.</summary>
public static class GitPatKind
{
    public const string GitLab = "gitlab";
    public const string GitHub = "github";
    public const string Forgejo = "forgejo";

    public static bool IsValid(string? kind) => kind is GitLab or GitHub or Forgejo;

    public static string CredentialUser(string kind) => kind switch
    {
        GitHub => "x-access-token",
        GitLab => "oauth2",
        Forgejo => "forgejo",
        _ => throw new ArgumentException("Unknown Git provider kind.")
    };
}

/// <summary>
/// Stores, rotates or edits a PAT; see <see cref="Services.GitPatStore.Upsert"/> for which entry a
/// request means. Rotation keeps the id rather than appending a line, because git's store helper
/// answers with the first entry matching the host and a stale one in front would keep winning.
/// </summary>
public record UpsertGitPatRequest
{
    /// <summary>Require this entry id, or "none" for creation. Omit for unconditional writes.</summary>
    public string? ExpectedId { get; init; }

    /// <summary>Edits this stored entry; kind and host may then be omitted, and so may the token
    /// when only the label, author or default changes.</summary>
    public string? Id { get; init; }
    public string? Kind { get; init; }
    /// <summary>Hostname with an optional port, e.g. <c>gitlab.example.com</c>. Required for a new
    /// token: it is only ever sent to this host, and defaulting to the public instance would be
    /// silently wrong for a self-hosted one.</summary>
    public string? Host { get; init; }
    public string? Token { get; init; }
    /// <summary>What the owner calls it ("personal", "group: platform"). Without an id, the host and
    /// label together pick the entry a request rotates.</summary>
    public string? Label { get; init; }
    /// <summary>True makes this the host's default; false is ignored (mark another token instead).</summary>
    public bool? Default { get; init; }
    public string? AuthorName { get; init; }
    public string? AuthorEmail { get; init; }
}

/// <summary>Body of <c>PATCH /api/sessions/{id}/git-pats</c>: the same values as
/// <see cref="UpdateSessionRequest.GitPatIds"/>, except that null here means "the defaults"
/// (there is nothing to leave unchanged).</summary>
public record SwitchSessionGitPatsRequest(List<string>? GitPatIds);

/// <summary>The session after a git token switch, and whether its running pod already uses the new
/// tokens (<c>AppliedNow</c>) or gets them at the next start.</summary>
public record GitPatSwitchResult(SessionInfo Session, bool AppliedNow);
