using AgentHub.Api.Otel;
using AgentHub.Api.Usage;
using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>Aggregated token/cost usage for a single session (owner-scoped).</summary>
public sealed class SessionUsage
{
    public required string SessionId { get; init; }
    public required string Owner { get; init; }
    /// <summary>Live title or a deletion label with the last known title.</summary>
    public string? Title { get; init; }
    public long InputTokens { get; init; }
    public long OutputTokens { get; init; }
    public long CacheReadTokens { get; init; }
    public long CacheCreationTokens { get; init; }
    /// <summary>Reasoning tokens — a part of <see cref="OutputTokens"/>, for CLIs that say so.</summary>
    public long ReasoningTokens { get; init; }
    /// <summary>Prompts the agent took on, for CLIs whose own record counts them (not Claude's OTLP).</summary>
    public long Turns { get; init; }
    /// <summary>
    /// The cost the CLI computed itself from its own price table — Claude Code, OpenCode and
    /// OpenClaw do this whatever the login, so it is spend only when <see cref="ApiBilled"/>.
    /// </summary>
    public double CostUsd { get; init; }
    /// <summary>False when the CLI computes no cost at all (Codex): 0 then means "not reported".</summary>
    public bool CostReported { get; init; }
    /// <summary>Reported cost of the API-billed part of the session: real spend.</summary>
    public double ApiCostUsd { get; init; }
    /// <summary>What the tokens would have cost on the Anthropic API, from the static price table (Claude only).</summary>
    public double EstimatedCostUsd { get; init; }
    /// <summary>"api" | "subscription" | "custom" | "unknown" (see <see cref="UsageBilling"/>); null for a row without token usage.</summary>
    public string? Billing { get; init; }
    /// <summary>Where the numbers come from: "claude-otel", "codex", "opencode" or "openclaw".</summary>
    public string? Source { get; init; }
    /// <summary>Session auth mode snapshot ("Subscription" | "ApiKey" | "Auto"); null for old rows.</summary>
    public string? AuthMode { get; init; }
    /// <summary>Total CPU time (seconds) consumed by the session's pods.</summary>
    public double CpuSeconds { get; init; }
    /// <summary>Memory footprint (bytes) at the last pod snapshot.</summary>
    public long MemoryBytes { get; init; }
    /// <summary>Highest memory footprint (bytes) seen across all snapshots.</summary>
    public long PeakMemoryBytes { get; init; }
    /// <summary>Total network bytes received/sent by the session's pods.</summary>
    public long RxBytes { get; init; }
    public long TxBytes { get; init; }
    public DateTime CreatedAt { get; init; }
    public DateTime UpdatedAt { get; init; }
    public long TotalTokens => InputTokens + OutputTokens + CacheReadTokens + CacheCreationTokens;
    /// <summary>True when this session billed against an API key (real spend).</summary>
    public bool ApiBilled => Billing == UsageBilling.Api;
}

/// <summary>Owner-wide totals over an optional time window (filtered on recording time).</summary>
public sealed class UsageSummary
{
    public required string Owner { get; init; }
    public int SessionCount { get; init; }
    public long InputTokens { get; init; }
    public long OutputTokens { get; init; }
    public long CacheReadTokens { get; init; }
    public long CacheCreationTokens { get; init; }
    public long ReasoningTokens { get; init; }
    public long Turns { get; init; }
    /// <summary>Real API spend: reported cost of API-billed usage only (see <see cref="UsageBilling"/>).</summary>
    public double CostUsd { get; init; }
    public int ApiSessionCount { get; init; }
    public int SubscriptionSessionCount { get; init; }
    /// <summary>Tokens billed against API keys / covered by subscriptions.</summary>
    public long ApiTokens { get; init; }
    public long SubscriptionTokens { get; init; }
    public long SubscriptionTurns { get; init; }
    /// <summary>Estimated API-equivalent cost of ALL tokens (api + subscription sessions).</summary>
    public double EstimatedCostUsd { get; init; }
    /// <summary>"Would have cost" — estimated cost of the subscription-covered sessions only.</summary>
    public double SubscriptionEstimatedCostUsd { get; init; }
    /// <summary>Pod resource totals (see <see cref="SessionUsage"/>).</summary>
    public double CpuSeconds { get; init; }
    public long RxBytes { get; init; }
    public long TxBytes { get; init; }
    public DateTime? From { get; init; }
    public DateTime? To { get; init; }
    public long TotalTokens => InputTokens + OutputTokens + CacheReadTokens + CacheCreationTokens;
    /// <summary>Alias for the real API spend, so the intent is explicit on the wire.</summary>
    public double ApiCostUsd => CostUsd;
}

public sealed record UsagePeriod(DateOnly Bucket, DateOnly Month, string SessionId, string? Title,
    string? Billing, string? Agent, string? Model, string? Project, bool CostReported, long PeakMemoryBytes,
    long InputTokens, long OutputTokens, long CacheReadTokens, long CacheCreationTokens,
    long ReasoningTokens, long Turns, double ApiCostUsd, double EstimatedCostUsd, double CpuSeconds,
    long RxBytes, long TxBytes, string? Source);

public interface IUsageStore
{
    Task InitializeAsync(CancellationToken ct = default);

    /// <summary>
    /// Adds one OTLP export's deltas to the session's aggregate row (created on first sight).
    /// The owner is resolved from the sessions table by <c>session.id</c>; the telemetry-supplied
    /// <c>user.id</c> is only a fallback. Returns false when no owner can be determined (row skipped).
    /// </summary>
    Task<bool> AddDeltaAsync(SessionUsageDelta delta, CancellationToken ct = default);

    /// <summary>
    /// Records the cumulative totals a session agent read from its CLI's own files
    /// (POST /internal/sessions/{id}/usage). Only the difference to the previous report is added,
    /// so a repeated report adds nothing; totals that went down mean the CLI's record started
    /// over (state lost) and count in full. The owner and billing come from the session record.
    /// </summary>
    Task AddReportedUsageAsync(string sessionId, string owner, string source, string billing,
        AgentUsageReport report, CancellationToken ct = default);

    /// <summary>
    /// Records a pod resource snapshot (cumulative counters + memory gauge) on the session's
    /// aggregate row. The owner comes from the already-authorized session record, so no lookup
    /// happens here. Counter resets (new pod after a resume) are handled as full deltas.
    /// </summary>
    Task AddResourceSampleAsync(string sessionId, string owner, SessionResourceSample sample, CancellationToken ct = default);

    Task<IReadOnlyList<SessionUsage>> ListByOwnerAsync(string owner, CancellationToken ct = default);
    Task<SessionUsage?> GetAsync(string owner, string sessionId, CancellationToken ct = default);
    Task<IReadOnlyList<UsagePeriod>> PeriodsAsync(string owner, DateOnly start, DateOnly end, string zone, string unit, CancellationToken ct)
        => throw new NotSupportedException();

    Task<UsageSummary> SummaryAsync(string owner, DateTime? from, DateTime? to, CancellationToken ct = default);

    /// <summary>Real API spend (reported cost) of the owner in the current calendar month (UTC).</summary>
    Task<double> MonthToDateApiCostAsync(string owner, CancellationToken ct = default);
}

/// <summary>
/// Persists per-session token/cost aggregates in Postgres. One row per session; each incoming
/// OTLP export adds its (delta) values. Owner-level views are derived by grouping on owner.
/// A per-owner monthly rollup (usage_monthly) attributes cost deltas to the month they arrive
/// in, so monthly usage limits stay exact even when a session spans a month boundary.
/// Independent NpgsqlDataSource, mirroring <see cref="ApiTokenStore"/>.
/// </summary>
public interface IExecutionUsageStore
{
    Task AddReportedExecutionUsageAsync(string sessionId, string owner, long generation, string source, string billing, AgentUsageReport report, CancellationToken ct = default);
}

public sealed class PostgresUsageStore : IUsageStore, IExecutionUsageStore
{
    private readonly NpgsqlDataSource _db;

    public PostgresUsageStore(IConfiguration cfg)
    {
        _db = PostgresDataSources.Shared(cfg);
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS session_usage (
                session_id            TEXT PRIMARY KEY,
                owner                 TEXT NOT NULL,
                input_tokens          BIGINT NOT NULL DEFAULT 0,
                output_tokens         BIGINT NOT NULL DEFAULT 0,
                cache_read_tokens     BIGINT NOT NULL DEFAULT 0,
                cache_creation_tokens BIGINT NOT NULL DEFAULT 0,
                cost_usd              DOUBLE PRECISION NOT NULL DEFAULT 0,
                created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
                updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            -- API-equivalent estimate from the static price table (ClaudePricing).
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS deleted_title TEXT;
            -- Capture renames in the deletion transaction, even for sessions with no recent usage.
            CREATE OR REPLACE FUNCTION remember_usage_title() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                UPDATE session_usage SET deleted_title = OLD.title WHERE session_id = OLD.id AND owner = OLD.owner;
                RETURN OLD;
            END;
            $$;
            CREATE OR REPLACE TRIGGER remember_usage_title AFTER DELETE ON sessions
                FOR EACH ROW EXECUTE FUNCTION remember_usage_title();
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS estimated_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS auth_mode TEXT;
            -- Pod resource consumption (fed by POST /internal/sessions/{id}/resources).
            -- cpu/rx/tx are session totals; the last_* columns hold the previous pod counter
            -- snapshot so each report only adds its positive delta (resume = counter reset).
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS cpu_seconds       DOUBLE PRECISION NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS memory_bytes      BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS peak_memory_bytes BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS rx_bytes          BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS tx_bytes          BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS last_cpu_seconds  DOUBLE PRECISION NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS last_rx_bytes     BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS last_tx_bytes     BIGINT NOT NULL DEFAULT 0;
            -- Who pays (UsageBilling), decided per report from the session record, and the reported
            -- cost of the API-billed part. cost_usd stays what the CLI computed: Claude Code reports
            -- it for a subscription login as well, so it is no evidence of spend on its own.
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS billing          TEXT;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS api_cost_usd     DOUBLE PRECISION NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS cost_reported    BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS usage_source     TEXT;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS reasoning_tokens BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS turns            BIGINT NOT NULL DEFAULT 0;
            -- The previous cumulative report of a session agent (AddReportedUsageAsync).
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS rep_generation BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS rep_input_tokens          BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS rep_output_tokens         BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS rep_cache_read_tokens     BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS rep_cache_creation_tokens BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS rep_reasoning_tokens      BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS rep_turns                 BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE session_usage ADD COLUMN IF NOT EXISTS rep_cost_usd              DOUBLE PRECISION NOT NULL DEFAULT 0;
            -- Rows from before the split: only an ApiKey session's cost was spend. Old Auto rows
            -- cannot be told apart any more and stay "unknown". Runs once per row (billing IS NULL);
            -- a row the resource snapshot created without tokens gets a classification, nothing else.
            UPDATE session_usage SET
                billing       = CASE auth_mode WHEN 'ApiKey' THEN 'api' WHEN 'Subscription' THEN 'subscription'
                                               WHEN 'CustomEndpoint' THEN 'custom' ELSE 'unknown' END,
                api_cost_usd  = CASE WHEN auth_mode = 'ApiKey' THEN cost_usd ELSE 0 END,
                cost_reported = cost_usd > 0,
                usage_source  = CASE WHEN input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens > 0
                                     THEN 'claude-otel' END
            WHERE billing IS NULL
              AND input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens + cost_usd > 0;

            -- Tie retention and ownership to the lifetime row, including after deletion or handover.
            CREATE TABLE IF NOT EXISTS usage_events (
                session_id text NOT NULL REFERENCES session_usage(session_id) ON DELETE CASCADE,
                recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                billing text, source text, agent text, model text, project_id text, reported boolean,
                peak_memory_bytes bigint,
                input_tokens bigint NOT NULL,
                output_tokens bigint NOT NULL,
                cache_read_tokens bigint NOT NULL,
                cache_creation_tokens bigint NOT NULL,
                reasoning_tokens bigint NOT NULL,
                turns bigint NOT NULL,
                api_cost_usd double precision NOT NULL,
                estimated_cost_usd double precision NOT NULL,
                cpu_seconds double precision NOT NULL,
                rx_bytes bigint NOT NULL,
                tx_bytes bigint NOT NULL
            );
            CREATE INDEX IF NOT EXISTS usage_events_session_time ON usage_events(session_id, recorded_at);

            -- The locked lifetime counters already incorporate retries and execution resets.
            CREATE OR REPLACE FUNCTION record_usage_change() RETURNS trigger LANGUAGE plpgsql AS $$
            DECLARE
                delta usage_events%ROWTYPE;
                bucket timestamptz;
            BEGIN
                IF NEW.input_tokens <> coalesce(OLD.input_tokens, 0)
                   OR NEW.output_tokens <> coalesce(OLD.output_tokens, 0)
                   OR NEW.cache_read_tokens <> coalesce(OLD.cache_read_tokens, 0)
                   OR NEW.cache_creation_tokens <> coalesce(OLD.cache_creation_tokens, 0)
                   OR NEW.reasoning_tokens <> coalesce(OLD.reasoning_tokens, 0)
                   OR NEW.turns <> coalesce(OLD.turns, 0)
                   OR NEW.api_cost_usd <> coalesce(OLD.api_cost_usd, 0)
                   OR NEW.estimated_cost_usd <> coalesce(OLD.estimated_cost_usd, 0)
                   OR NEW.cpu_seconds <> coalesce(OLD.cpu_seconds, 0)
                   OR NEW.rx_bytes <> coalesce(OLD.rx_bytes, 0)
                   OR NEW.tx_bytes <> coalesce(OLD.tx_bytes, 0) THEN
                    -- The session_usage row orders writers. Keep the actual first report time
                    -- so older rows need neither a rewrite nor a new unique index.
                    delta.session_id := NEW.session_id;
                    delta.recorded_at := clock_timestamp();
                    bucket := date_bin(interval '15 minutes', delta.recorded_at, timestamptz '2000-01-01 00:00:00+00');
                    delta.billing := NEW.billing;
                    delta.source := NEW.usage_source;
                    delta.reported := NEW.cost_reported;
                    delta.peak_memory_bytes := NEW.memory_bytes;
                    SELECT agent, model_name, project_id INTO delta.agent, delta.model, delta.project_id
                        FROM sessions WHERE id = NEW.session_id AND owner = NEW.owner;
                    delta.input_tokens := NEW.input_tokens - coalesce(OLD.input_tokens, 0);
                    delta.output_tokens := NEW.output_tokens - coalesce(OLD.output_tokens, 0);
                    delta.cache_read_tokens := NEW.cache_read_tokens - coalesce(OLD.cache_read_tokens, 0);
                    delta.cache_creation_tokens := NEW.cache_creation_tokens - coalesce(OLD.cache_creation_tokens, 0);
                    delta.reasoning_tokens := NEW.reasoning_tokens - coalesce(OLD.reasoning_tokens, 0);
                    delta.turns := NEW.turns - coalesce(OLD.turns, 0);
                    delta.api_cost_usd := NEW.api_cost_usd - coalesce(OLD.api_cost_usd, 0);
                    delta.estimated_cost_usd := NEW.estimated_cost_usd - coalesce(OLD.estimated_cost_usd, 0);
                    delta.cpu_seconds := NEW.cpu_seconds - coalesce(OLD.cpu_seconds, 0);
                    delta.rx_bytes := NEW.rx_bytes - coalesce(OLD.rx_bytes, 0);
                    delta.tx_bytes := NEW.tx_bytes - coalesce(OLD.tx_bytes, 0);

                    -- Several pre-release rows can match. Add to exactly one in this statement.
                    UPDATE usage_events e SET
                        input_tokens = e.input_tokens + delta.input_tokens,
                        output_tokens = e.output_tokens + delta.output_tokens,
                        cache_read_tokens = e.cache_read_tokens + delta.cache_read_tokens,
                        cache_creation_tokens = e.cache_creation_tokens + delta.cache_creation_tokens,
                        reasoning_tokens = e.reasoning_tokens + delta.reasoning_tokens,
                        turns = e.turns + delta.turns,
                        api_cost_usd = e.api_cost_usd + delta.api_cost_usd,
                        estimated_cost_usd = e.estimated_cost_usd + delta.estimated_cost_usd,
                        cpu_seconds = e.cpu_seconds + delta.cpu_seconds,
                        rx_bytes = e.rx_bytes + delta.rx_bytes,
                        tx_bytes = e.tx_bytes + delta.tx_bytes,
                        peak_memory_bytes = greatest(e.peak_memory_bytes, delta.peak_memory_bytes)
                    WHERE e.ctid = (
                        SELECT u.ctid FROM usage_events u
                        WHERE u.session_id = delta.session_id
                          AND u.recorded_at >= bucket AND u.recorded_at < bucket + interval '15 minutes'
                          AND (u.billing, u.source, u.agent, u.model, u.project_id, u.reported)
                              IS NOT DISTINCT FROM
                              (delta.billing, delta.source, delta.agent, delta.model, delta.project_id, delta.reported)
                        ORDER BY u.recorded_at DESC LIMIT 1
                    );
                    IF NOT FOUND THEN
                        INSERT INTO usage_events SELECT delta.*;
                    END IF;
                END IF;
                RETURN NEW;
            END;
            $$;
            CREATE OR REPLACE TRIGGER usage_change AFTER INSERT OR UPDATE ON session_usage
                FOR EACH ROW EXECUTE FUNCTION record_usage_change();
            CREATE INDEX IF NOT EXISTS idx_session_usage_owner ON session_usage(owner);
            CREATE INDEX IF NOT EXISTS idx_session_usage_updated ON session_usage(updated_at);
            -- Monthly rollup: deltas are attributed to the month they arrive in, so limits are
            -- exact per calendar month (session aggregates only carry updated_at).
            CREATE TABLE IF NOT EXISTS usage_monthly (
                owner              TEXT NOT NULL,
                month              DATE NOT NULL,
                cost_usd           DOUBLE PRECISION NOT NULL DEFAULT 0,
                estimated_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
                updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (owner, month)
            );
            """;
        await SchemaScript.ApplyAsync(_db, nameof(PostgresUsageStore), ddl, ct);
    }

    public async Task<bool> AddDeltaAsync(SessionUsageDelta delta, CancellationToken ct = default)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        var (owner, authMode, storedBilling) = await ResolveSessionAsync(conn, tx, delta.SessionId, ct);
        owner ??= delta.UserId;
        if (string.IsNullOrEmpty(owner)) return false;

        var estimated = ClaudePricing.EstimateUsd(delta);
        var billing = UsageBilling.Classify(authMode, storedBilling);
        var apiCost = billing == UsageBilling.Api ? delta.CostUsd : 0;

        const string sql = """
            INSERT INTO session_usage
                (session_id, owner, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                 cost_usd, estimated_cost_usd, auth_mode, billing, api_cost_usd, cost_reported, usage_source, updated_at)
            VALUES (@sid, @owner, @in, @out, @cr, @cc, @cost, @est, @auth, @billing, @api, @cost > 0, 'claude-otel', now())
            ON CONFLICT (session_id) DO UPDATE SET
                owner                 = EXCLUDED.owner,
                input_tokens          = session_usage.input_tokens          + EXCLUDED.input_tokens,
                output_tokens         = session_usage.output_tokens         + EXCLUDED.output_tokens,
                cache_read_tokens     = session_usage.cache_read_tokens     + EXCLUDED.cache_read_tokens,
                cache_creation_tokens = session_usage.cache_creation_tokens + EXCLUDED.cache_creation_tokens,
                cost_usd              = session_usage.cost_usd              + EXCLUDED.cost_usd,
                estimated_cost_usd    = session_usage.estimated_cost_usd    + EXCLUDED.estimated_cost_usd,
                auth_mode             = COALESCE(EXCLUDED.auth_mode, session_usage.auth_mode),
                billing               = COALESCE(NULLIF(EXCLUDED.billing, 'unknown'), session_usage.billing, 'unknown'),
                api_cost_usd          = session_usage.api_cost_usd          + EXCLUDED.api_cost_usd,
                cost_reported         = session_usage.cost_reported OR EXCLUDED.cost_reported,
                usage_source          = EXCLUDED.usage_source,
                updated_at            = now();

            -- Only API-billed cost counts against the monthly budget.
            INSERT INTO usage_monthly (owner, month, cost_usd, estimated_cost_usd, updated_at)
            VALUES (@owner, date_trunc('month', now())::date, @api, @est, now())
            ON CONFLICT (owner, month) DO UPDATE SET
                cost_usd           = usage_monthly.cost_usd           + EXCLUDED.cost_usd,
                estimated_cost_usd = usage_monthly.estimated_cost_usd + EXCLUDED.estimated_cost_usd,
                updated_at         = now();
            """;
        await using var cmd = new NpgsqlCommand(sql, conn, tx);
        cmd.Parameters.AddWithValue("sid", delta.SessionId);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("in", delta.InputTokens);
        cmd.Parameters.AddWithValue("out", delta.OutputTokens);
        cmd.Parameters.AddWithValue("cr", delta.CacheReadTokens);
        cmd.Parameters.AddWithValue("cc", delta.CacheCreationTokens);
        cmd.Parameters.AddWithValue("cost", delta.CostUsd);
        cmd.Parameters.AddWithValue("est", estimated);
        cmd.Parameters.AddWithValue("auth", (object?)authMode ?? DBNull.Value);
        cmd.Parameters.AddWithValue("billing", billing);
        cmd.Parameters.AddWithValue("api", apiCost);
        await cmd.ExecuteNonQueryAsync(ct);
        await tx.CommitAsync(ct);
        return true;
    }

    public Task AddReportedUsageAsync(string sessionId, string owner, string source, string billing,
        AgentUsageReport report, CancellationToken ct = default)
        => AddReportedExecutionUsageAsync(sessionId, owner, 0, source, billing, report, ct);

    public async Task AddReportedExecutionUsageAsync(string sessionId, string owner, long generation, string source, string billing,
        AgentUsageReport report, CancellationToken ct = default)
    {
        if (generation < 0) throw new ArgumentException("Invalid execution generation.");
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);

        owner = (await ResolveSessionAsync(conn, tx, sessionId, ct)).Owner ?? owner;

        // Row lock: two reports racing (a tick and the exit report) must not both add the same
        // difference against the same previous totals.
        await using (var ensure = new NpgsqlCommand("""
            INSERT INTO session_usage (session_id, owner) VALUES (@sid, @owner) ON CONFLICT (session_id) DO NOTHING;
            """, conn, tx))
        {
            ensure.Parameters.AddWithValue("sid", sessionId);
            ensure.Parameters.AddWithValue("owner", owner);
            await ensure.ExecuteNonQueryAsync(ct);
        }
        AgentUsageReport previous;
        await using (var read = new NpgsqlCommand("""
            SELECT rep_input_tokens, rep_output_tokens, rep_cache_read_tokens, rep_cache_creation_tokens,
                   rep_reasoning_tokens, rep_turns, rep_cost_usd, rep_generation
            FROM session_usage WHERE session_id = @sid FOR UPDATE
            """, conn, tx))
        {
            read.Parameters.AddWithValue("sid", sessionId);
            await using var r = await read.ExecuteReaderAsync(ct);
            await r.ReadAsync(ct);
            if (r.GetInt64(7) > generation) throw new InvalidOperationException("Usage report belongs to a retired execution.");
            // A larger first counter from a new execution must not subtract the old provider's
            // totals. Native resume keeps its generation and retains ordinary deduplication.
            previous = r.GetInt64(7) == generation
                ? new AgentUsageReport(r.GetInt64(0), r.GetInt64(1), r.GetInt64(2), r.GetInt64(3), r.GetInt64(4), r.GetInt64(5), r.GetDouble(6))
                : new AgentUsageReport(0, 0, 0, 0, 0, 0, 0);
        }

        var d = report.Since(previous);
        var cost = d.CostUsd ?? 0;
        var apiCost = billing == UsageBilling.Api ? cost : 0;
        await using (var write = new NpgsqlCommand("""
            UPDATE session_usage SET
                owner                     = @owner,
                input_tokens              = input_tokens          + @in,
                output_tokens             = output_tokens         + @out,
                cache_read_tokens         = cache_read_tokens     + @cr,
                cache_creation_tokens     = cache_creation_tokens + @cc,
                reasoning_tokens          = reasoning_tokens      + @rt,
                turns                     = turns                 + @turns,
                cost_usd                  = cost_usd              + @cost,
                api_cost_usd              = api_cost_usd          + @api,
                cost_reported             = cost_reported OR @reported,
                billing                   = COALESCE(NULLIF(@billing, 'unknown'), billing, 'unknown'),
                usage_source              = @source,
                rep_generation            = @generation,
                rep_input_tokens          = @rin,
                rep_output_tokens         = @rout,
                rep_cache_read_tokens     = @rcr,
                rep_cache_creation_tokens = @rcc,
                rep_reasoning_tokens      = @rrt,
                rep_turns                 = @rturns,
                rep_cost_usd              = @rcost,
                updated_at                = now()
            WHERE session_id = @sid;

            INSERT INTO usage_monthly (owner, month, cost_usd, estimated_cost_usd, updated_at)
            VALUES (@owner, date_trunc('month', now())::date, @api, 0, now())
            ON CONFLICT (owner, month) DO UPDATE SET
                cost_usd   = usage_monthly.cost_usd + EXCLUDED.cost_usd,
                updated_at = now();
            """, conn, tx))
        {
            var p = write.Parameters;
            p.AddWithValue("sid", sessionId);
            p.AddWithValue("owner", owner);
            p.AddWithValue("in", d.InputTokens);
            p.AddWithValue("out", d.OutputTokens);
            p.AddWithValue("cr", d.CacheReadTokens);
            p.AddWithValue("cc", d.CacheCreationTokens);
            p.AddWithValue("rt", d.ReasoningTokens);
            p.AddWithValue("turns", d.Turns);
            p.AddWithValue("cost", cost);
            p.AddWithValue("api", apiCost);
            p.AddWithValue("reported", report.CostUsd is not null);
            p.AddWithValue("billing", billing);
            p.AddWithValue("source", source);
            p.AddWithValue("generation", generation);
            p.AddWithValue("rin", report.InputTokens);
            p.AddWithValue("rout", report.OutputTokens);
            p.AddWithValue("rcr", report.CacheReadTokens);
            p.AddWithValue("rcc", report.CacheCreationTokens);
            p.AddWithValue("rrt", report.ReasoningTokens);
            p.AddWithValue("rturns", report.Turns);
            p.AddWithValue("rcost", report.CostUsd ?? 0);
            await write.ExecuteNonQueryAsync(ct);
        }
        await tx.CommitAsync(ct);
    }

    public async Task AddResourceSampleAsync(string sessionId, string owner, SessionResourceSample sample, CancellationToken ct = default)
    {
        // Counters are cumulative per pod: add only the positive delta against the previous
        // snapshot. A counter that went backwards means a fresh pod (resume), whose full
        // value is the delta. Memory is a gauge — keep the latest value and the peak.
        const string sql = """
            INSERT INTO session_usage
                (session_id, owner, cpu_seconds, memory_bytes, peak_memory_bytes, rx_bytes, tx_bytes,
                 last_cpu_seconds, last_rx_bytes, last_tx_bytes, updated_at)
            VALUES (@sid, @owner, @cpu, @mem, @mem, @rx, @tx, @cpu, @rx, @tx, now())
            ON CONFLICT (session_id) DO UPDATE SET
                owner             = EXCLUDED.owner,
                cpu_seconds       = session_usage.cpu_seconds +
                                    CASE WHEN @cpu >= session_usage.last_cpu_seconds
                                         THEN @cpu - session_usage.last_cpu_seconds ELSE @cpu END,
                rx_bytes          = session_usage.rx_bytes +
                                    CASE WHEN @rx >= session_usage.last_rx_bytes
                                         THEN @rx - session_usage.last_rx_bytes ELSE @rx END,
                tx_bytes          = session_usage.tx_bytes +
                                    CASE WHEN @tx >= session_usage.last_tx_bytes
                                         THEN @tx - session_usage.last_tx_bytes ELSE @tx END,
                memory_bytes      = @mem,
                peak_memory_bytes = GREATEST(session_usage.peak_memory_bytes, @mem),
                last_cpu_seconds  = @cpu,
                last_rx_bytes     = @rx,
                last_tx_bytes     = @tx,
                updated_at        = now();
            """;
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        owner = (await ResolveSessionAsync(conn, tx, sessionId, ct)).Owner ?? owner;
        await using var cmd = new NpgsqlCommand(sql, conn, tx);
        cmd.Parameters.AddWithValue("sid", sessionId);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("cpu", sample.CpuSeconds);
        cmd.Parameters.AddWithValue("mem", sample.MemoryBytes);
        cmd.Parameters.AddWithValue("rx", sample.RxBytes);
        cmd.Parameters.AddWithValue("tx", sample.TxBytes);
        await cmd.ExecuteNonQueryAsync(ct);
        await tx.CommitAsync(ct);
    }

    // Handover writes sessions, session_usage and usage_monthly in that order. FOR SHARE
    // permits concurrent reports but holds the owner stable until the accounting write commits.
    private static async Task<(string? Owner, string? AuthMode, string? Billing)> ResolveSessionAsync(
        NpgsqlConnection conn, NpgsqlTransaction tx, string sessionId, CancellationToken ct)
    {
        var session = await ReadAsync("SELECT owner, auth_mode, usage_billing FROM sessions WHERE id = @id FOR SHARE");
        if (session.Owner is not null) return session;

        // Once the session is gone only the accounting row can classify late telemetry.
        return await ReadAsync("SELECT owner, auth_mode, billing FROM session_usage WHERE session_id = @id FOR UPDATE");

        async Task<(string? Owner, string? AuthMode, string? Billing)> ReadAsync(string sql)
        {
            await using var cmd = new NpgsqlCommand(sql, conn, tx);
            cmd.Parameters.AddWithValue("id", sessionId);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) return (null, null, null);
            return (r.GetString(0), r.IsDBNull(1) ? null : r.GetString(1), r.IsDBNull(2) ? null : r.GetString(2));
        }
    }

    private const string SelectBase = """
        SELECT u.session_id, u.owner,
               CASE WHEN s.id IS NULL THEN concat('Deleted session', ' · ' || nullif(trim(u.deleted_title), ''))
                    ELSE s.title END,
               u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_creation_tokens,
               u.cost_usd, u.estimated_cost_usd, u.auth_mode, u.created_at, u.updated_at,
               u.cpu_seconds, u.memory_bytes, u.peak_memory_bytes, u.rx_bytes, u.tx_bytes,
               u.reasoning_tokens, u.turns, u.api_cost_usd, u.cost_reported, u.billing, u.usage_source
        FROM session_usage u
        LEFT JOIN sessions s ON s.id = u.session_id
        """;

    public async Task<IReadOnlyList<SessionUsage>> ListByOwnerAsync(string owner, CancellationToken ct = default)
    {
        var list = new List<SessionUsage>();
        await using var cmd = _db.CreateCommand($"{SelectBase} WHERE u.owner = @owner ORDER BY u.updated_at DESC");
        cmd.Parameters.AddWithValue("owner", owner);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) list.Add(Map(r));
        return list;
    }

    public async Task<SessionUsage?> GetAsync(string owner, string sessionId, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"{SelectBase} WHERE u.owner = @owner AND u.session_id = @sid");
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("sid", sessionId);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? Map(r) : null;
    }

    public async Task<IReadOnlyList<UsagePeriod>> PeriodsAsync(string owner, DateOnly start, DateOnly end,
        string zone, string unit, CancellationToken ct)
    {
        // Split weeks crossing a month so both views reconcile from one snapshot.
        await using var cmd = _db.CreateCommand("""
            SELECT date_trunc(@unit, e.recorded_at AT TIME ZONE @zone)::date,
                   date_trunc('month', e.recorded_at AT TIME ZONE @zone)::date,
                   e.session_id, CASE WHEN s.id IS NULL THEN concat('Deleted session', ' · ' || nullif(trim(u.deleted_title), ''))
                                      ELSE s.title END,
                   e.billing, e.agent, e.model, coalesce(p.name, e.project_id), bool_or(e.reported), max(e.peak_memory_bytes),
                   sum(e.input_tokens)::bigint,
                sum(e.output_tokens)::bigint,
                sum(e.cache_read_tokens)::bigint,
                sum(e.cache_creation_tokens)::bigint,
                sum(e.reasoning_tokens)::bigint,
                sum(e.turns)::bigint,
                sum(e.api_cost_usd)::double precision,
                sum(e.estimated_cost_usd)::double precision,
                sum(e.cpu_seconds)::double precision,
                sum(e.rx_bytes)::bigint,
                sum(e.tx_bytes)::bigint, max(e.source)
            FROM session_usage u JOIN usage_events e USING (session_id)
            LEFT JOIN sessions s ON s.id=u.session_id AND s.owner=u.owner
            LEFT JOIN projects p ON p.id=e.project_id AND p.owner=u.owner
            WHERE u.owner=@owner
              -- The local date decides, as in the buckets above. Local midnight as an instant does not: where clocks go
              -- back at midnight it comes twice. The days around it in UTC are for the index.
              AND (e.recorded_at AT TIME ZONE @zone)::date BETWEEN @start AND @end
              AND e.recorded_at >= ((@start - 1)::timestamp AT TIME ZONE 'UTC')
              AND e.recorded_at < ((@end + 2)::timestamp AT TIME ZONE 'UTC')
            GROUP BY 1,2,3,4,5,6,7,8 ORDER BY 1,2
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("start", start);
        cmd.Parameters.AddWithValue("end", end);
        cmd.Parameters.AddWithValue("unit", unit);
        cmd.Parameters.AddWithValue("zone", zone);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        var rows = new List<UsagePeriod>();
        string? Read(int i) => r.IsDBNull(i) ? null : r.GetString(i);
        while (await r.ReadAsync(ct))
            rows.Add(new(r.GetFieldValue<DateOnly>(0), r.GetFieldValue<DateOnly>(1), r.GetString(2),
                Read(3), Read(4), Read(5), Read(6), Read(7), r.GetBoolean(8), r.GetInt64(9),
                r.GetInt64(10), r.GetInt64(11), r.GetInt64(12), r.GetInt64(13), r.GetInt64(14), r.GetInt64(15),
                r.GetDouble(16), r.GetDouble(17), r.GetDouble(18), r.GetInt64(19), r.GetInt64(20), Read(21)));
        return rows;
    }

    public async Task<UsageSummary> SummaryAsync(string owner, DateTime? from, DateTime? to, CancellationToken ct = default)
    {
        var source = from is null && to is null ? "session_usage" :
            "(SELECT e.*, u.owner FROM usage_events e JOIN session_usage u USING (session_id)) history";
        var where = "WHERE owner = @owner";
        // A row holds a whole quarter hour under the time of its first report, so its start counts.
        if (from is not null) where += " AND recorded_at >= date_bin(interval '15 minutes', @from, timestamptz '2000-01-01 00:00:00+00')";
        if (to is not null) where += " AND recorded_at <= @to";
        var sql = $"""
            SELECT COUNT(DISTINCT session_id),
                   COALESCE(SUM(input_tokens), 0),
                   COALESCE(SUM(output_tokens), 0),
                   COALESCE(SUM(cache_read_tokens), 0),
                   COALESCE(SUM(cache_creation_tokens), 0),
                   COALESCE(SUM(api_cost_usd), 0),
                   COALESCE(SUM(estimated_cost_usd), 0),
                   COALESCE(SUM(estimated_cost_usd) FILTER (WHERE billing = 'subscription'), 0),
                   COALESCE(SUM(cpu_seconds), 0),
                   COALESCE(SUM(rx_bytes), 0),
                   COALESCE(SUM(tx_bytes), 0),
                   COALESCE(SUM(reasoning_tokens), 0),
                   COALESCE(SUM(turns), 0),
                   COUNT(DISTINCT session_id) FILTER (WHERE billing = 'api'),
                   COUNT(DISTINCT session_id) FILTER (WHERE billing = 'subscription'),
                   COALESCE(SUM({Tokens}) FILTER (WHERE billing = 'api'), 0),
                   COALESCE(SUM({Tokens}) FILTER (WHERE billing = 'subscription'), 0),
                   COALESCE(SUM(turns) FILTER (WHERE billing = 'subscription'), 0)
            FROM {source} {where}
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("owner", owner);
        if (from is not null) cmd.Parameters.AddWithValue("from", from.Value);
        if (to is not null) cmd.Parameters.AddWithValue("to", to.Value);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        await r.ReadAsync(ct);
        return new UsageSummary
        {
            Owner = owner,
            SessionCount = (int)r.GetInt64(0),
            InputTokens = r.GetInt64(1),
            OutputTokens = r.GetInt64(2),
            CacheReadTokens = r.GetInt64(3),
            CacheCreationTokens = r.GetInt64(4),
            CostUsd = r.GetDouble(5),
            EstimatedCostUsd = r.GetDouble(6),
            SubscriptionEstimatedCostUsd = r.GetDouble(7),
            CpuSeconds = r.GetDouble(8),
            RxBytes = r.GetInt64(9),
            TxBytes = r.GetInt64(10),
            ReasoningTokens = r.GetInt64(11),
            Turns = r.GetInt64(12),
            ApiSessionCount = (int)r.GetInt64(13),
            SubscriptionSessionCount = (int)r.GetInt64(14),
            ApiTokens = r.GetInt64(15),
            SubscriptionTokens = r.GetInt64(16),
            SubscriptionTurns = r.GetInt64(17),
            From = from, To = to
        };
    }

    public async Task<double> MonthToDateApiCostAsync(string owner, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "SELECT cost_usd FROM usage_monthly WHERE owner = @owner AND month = date_trunc('month', now())::date");
        cmd.Parameters.AddWithValue("owner", owner);
        return await cmd.ExecuteScalarAsync(ct) is double d ? d : 0;
    }

    private const string Tokens = "input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens";

    private static SessionUsage Map(NpgsqlDataReader r) => new()
    {
        SessionId = r.GetString(0),
        Owner = r.GetString(1),
        Title = r.IsDBNull(2) ? null : r.GetString(2),
        InputTokens = r.GetInt64(3),
        OutputTokens = r.GetInt64(4),
        CacheReadTokens = r.GetInt64(5),
        CacheCreationTokens = r.GetInt64(6),
        CostUsd = r.GetDouble(7),
        EstimatedCostUsd = r.GetDouble(8),
        AuthMode = r.IsDBNull(9) ? null : r.GetString(9),
        CreatedAt = r.GetDateTime(10),
        UpdatedAt = r.GetDateTime(11),
        CpuSeconds = r.GetDouble(12),
        MemoryBytes = r.GetInt64(13),
        PeakMemoryBytes = r.GetInt64(14),
        RxBytes = r.GetInt64(15),
        TxBytes = r.GetInt64(16),
        ReasoningTokens = r.GetInt64(17),
        Turns = r.GetInt64(18),
        ApiCostUsd = r.GetDouble(19),
        CostReported = r.GetBoolean(20),
        Billing = r.IsDBNull(21) ? null : r.GetString(21),
        Source = r.IsDBNull(22) ? null : r.GetString(22)
    };
}
