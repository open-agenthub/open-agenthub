using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>A known app user (captured at login) plus their chat (Slack/Telegram/Signal) preferences.</summary>
public sealed record AppUser(
    string Owner, string? Email, string? DisplayName,
    bool SlackEnabled, string? SlackChannelOverride,
    string? TelegramChatId = null, bool TelegramForum = false, bool TelegramEnabled = true,
    string? SignalNumber = null, bool SignalVerified = false, bool SignalEnabled = true,
    bool? EmailVerified = null);

/// <summary>A user row for the admin seat/user overview.</summary>
public sealed record AdminUser(
    string Owner, string? Email, string? DisplayName,
    bool Licensed, DateTime FirstSeen, DateTime UpdatedAt, bool? EmailVerified = null);

/// <summary>
/// Directory of users who have signed in (owner = preferred_username), with their
/// email (for Slack lookup) and per-user Slack routing preferences. Populated from
/// the OIDC claims on authenticated requests.
/// </summary>
public sealed class UserDirectory : AgentHub.Api.Usage.IPersonalUsageLimitSource
{
    private readonly NpgsqlDataSource _db;

    public UserDirectory(IConfiguration cfg)
    {
        _db = PostgresDataSources.Shared(cfg);
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS app_users (
                owner              TEXT PRIMARY KEY,
                email              TEXT,
                display_name       TEXT,
                slack_enabled      BOOLEAN NOT NULL DEFAULT TRUE,
                slack_channel      TEXT,
                first_seen         TIMESTAMPTZ NOT NULL DEFAULT now(),
                updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            -- Seat/license flag: every user who signs in gets a seat by default; an
            -- admin can revoke it. Added via migration so existing tables pick it up.
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS licensed BOOLEAN NOT NULL DEFAULT TRUE;
            -- Community chat integrations: per-user Telegram/Signal routing preferences.
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS telegram_chat_id TEXT;
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS telegram_link_id uuid NOT NULL DEFAULT gen_random_uuid();
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS telegram_forum BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS telegram_enabled BOOLEAN NOT NULL DEFAULT TRUE;
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS signal_number TEXT;
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS signal_verified BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS signal_enabled BOOLEAN NOT NULL DEFAULT TRUE;
            -- A Telegram chat / Signal number can only ever be bound to one user.
            CREATE UNIQUE INDEX IF NOT EXISTS app_users_telegram_chat_key ON app_users (telegram_chat_id) WHERE telegram_chat_id IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS app_users_signal_number_key ON app_users (signal_number) WHERE signal_number IS NOT NULL;
            -- Self-set monthly API budget in USD (community feature); NULL = no limit.
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS usage_limit_usd DOUBLE PRECISION;
            -- What the sign-in provider says about the address; NULL = it says nothing.
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN;
            -- The address, in lower case, that email_verified is about. See VerifiedSql.
            ALTER TABLE app_users ADD COLUMN IF NOT EXISTS email_verified_for TEXT;
            """;
        await SchemaScript.ApplyAsync(_db, nameof(UserDirectory), ddl, ct);
    }

    /// <summary>
    /// The state of the address in the row; never read email_verified alone. During a rolling update an
    /// older hub changes email without touching the state, which would then count for the new address.
    /// </summary>
    private const string VerifiedSql = "(CASE WHEN email_verified_for = lower(email) THEN email_verified END)";

    private static string VerifiedOf(string row) =>
        $"(CASE WHEN {row}.email_verified_for = lower({row}.email) THEN {row}.email_verified END)";

    /// <summary>
    /// Whether the address in the app_users row <paramref name="row"/> is confirmed and this account's alone. Stricter
    /// than <see cref="GetUniqueByEmailAsync"/>, for messages about somebody else's session: "unknown" is not enough,
    /// unless the operator states that the organisation manages the addresses (Oidc:EmailsManaged).
    /// </summary>
    internal static string OwnAddressSql(string row, bool managed) => $"""
        (COALESCE({row}.email, '') <> '' AND {VerifiedOf(row)} {(managed ? "IS NOT FALSE" : "IS TRUE")} AND NOT EXISTS (
            SELECT FROM app_users other WHERE other.owner <> {row}.owner AND lower(other.email) = lower({row}.email)
              AND ({VerifiedOf("other")} IS TRUE OR ({VerifiedOf(row)} IS NOT TRUE AND {VerifiedOf("other")} IS NOT FALSE))))
        """;

    /// <summary>Why <see cref="OwnAddressSql"/> is false: <c>no-address</c>, <c>unconfirmed</c> or <c>shared</c>. Null
    /// when it is true.</summary>
    public async Task<string?> GetOwnAddressProblemAsync(AppUser user, bool managed, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(user.Email)) return "no-address";
        if (user.EmailVerified is false or null && !(managed && user.EmailVerified is null)) return "unconfirmed";
        await using var cmd = _db.CreateCommand($"SELECT {OwnAddressSql("u", managed)} FROM app_users u WHERE owner = @o");
        cmd.Parameters.AddWithValue("o", user.Owner);
        return await cmd.ExecuteScalarAsync(ct) is true ? null : "shared";
    }

    public async Task<IReadOnlyList<AppUser>> FindShareRecipientsAsync(string caller, string query,
        bool suggestions, CancellationToken ct = default)
    {
        // Prefixes use left(), so wildcard characters in an identifier cannot broaden the search.
        await using var cmd = _db.CreateCommand($"""
            SELECT {AppUserColumns} FROM app_users
            WHERE owner <> @caller AND (
                owner = @query OR (lower(email) = lower(@query) AND {VerifiedSql} IS NOT FALSE
                    AND ({VerifiedSql} OR NOT EXISTS (SELECT 1 FROM app_users
                        WHERE lower(email) = lower(@query) AND {VerifiedSql})))
                OR (@suggestions AND (lower(left(owner, length(@query))) = lower(@query)
                    OR lower(left(display_name, length(@query))) = lower(@query))))
            ORDER BY CASE WHEN owner = @query THEN 0 ELSE 1 END, owner
            LIMIT 8
            """);
        cmd.Parameters.AddWithValue("caller", caller);
        cmd.Parameters.AddWithValue("query", query);
        cmd.Parameters.AddWithValue("suggestions", suggestions && query.Length >= 2);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var result = new List<AppUser>();
        while (await reader.ReadAsync(ct)) result.Add(ReadAppUser(reader));
        return result;
    }

    /// <summary>
    /// Known users whose username, display name or email contains <paramref name="query"/>
    /// (case-insensitive), most recently active first; an empty query lists the most recently
    /// active. For admin pickers only: an admin already sees every user under Users &amp; seats,
    /// so substring matching discloses nothing new, whereas the share dialog's lookup
    /// (<see cref="FindShareRecipientsAsync"/>) answers non-admins and stays exact/prefix.
    /// strpos rather than LIKE, so % and _ in the query are plain characters.
    /// </summary>
    public async Task<IReadOnlyList<AdminUser>> SearchAsync(string query, int limit, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT owner, email, display_name, licensed, first_seen, updated_at, {VerifiedSql} FROM app_users
            WHERE @q = '' OR strpos(lower(owner), @q) > 0
               OR strpos(lower(coalesce(display_name, '')), @q) > 0
               OR strpos(lower(coalesce(email, '')), @q) > 0
            ORDER BY CASE WHEN lower(owner) = @q OR lower(coalesce(email, '')) = @q THEN 0 ELSE 1 END,
                     updated_at DESC, owner
            LIMIT @limit
            """);
        cmd.Parameters.AddWithValue("q", query.Trim().ToLowerInvariant());
        cmd.Parameters.AddWithValue("limit", Math.Clamp(limit, 1, 50));
        await using var r = await cmd.ExecuteReaderAsync(ct);
        var list = new List<AdminUser>();
        while (await r.ReadAsync(ct))
            list.Add(new AdminUser(
                r.GetString(0), r.IsDBNull(1) ? null : r.GetString(1), r.IsDBNull(2) ? null : r.GetString(2),
                r.GetBoolean(3), r.GetDateTime(4), r.GetDateTime(5), r.IsDBNull(6) ? null : r.GetBoolean(6)));
        return list;
    }

    /// <summary>All known users, most recently active first — for the admin overview.</summary>
    public async Task<IReadOnlyList<AdminUser>> ListAsync(CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            $"SELECT owner, email, display_name, licensed, first_seen, updated_at, {VerifiedSql} FROM app_users ORDER BY updated_at DESC");
        await using var r = await cmd.ExecuteReaderAsync(ct);
        var list = new List<AdminUser>();
        while (await r.ReadAsync(ct))
            list.Add(new AdminUser(
                r.GetString(0), r.IsDBNull(1) ? null : r.GetString(1), r.IsDBNull(2) ? null : r.GetString(2),
                r.GetBoolean(3), r.GetDateTime(4), r.GetDateTime(5), r.IsDBNull(6) ? null : r.GetBoolean(6)));
        return list;
    }

    /// <summary>Number of users currently holding a seat (licensed = true).</summary>
    public async Task<int> CountLicensedAsync(CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT COUNT(*) FROM app_users WHERE licensed");
        return Convert.ToInt32(await cmd.ExecuteScalarAsync(ct));
    }

    /// <summary>Grants or revokes a user's seat. Returns false if the user is unknown.</summary>
    public async Task<bool> SetLicensedAsync(string owner, bool licensed, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE app_users SET licensed = @l, updated_at = now() WHERE owner = @o");
        cmd.Parameters.AddWithValue("l", licensed);
        cmd.Parameters.AddWithValue("o", owner);
        return await cmd.ExecuteNonQueryAsync(ct) > 0;
    }

    /// <summary>True if the user holds a seat (unknown users are treated as unlicensed).</summary>
    public async Task<bool> IsLicensedAsync(string owner, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT licensed FROM app_users WHERE owner = @o");
        cmd.Parameters.AddWithValue("o", owner);
        return await cmd.ExecuteScalarAsync(ct) is bool b && b;
    }

    /// <summary>The user's self-set monthly API budget in USD; null = no limit or unknown user.</summary>
    public async Task<double?> GetUsageLimitAsync(string owner, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT usage_limit_usd FROM app_users WHERE owner = @o");
        cmd.Parameters.AddWithValue("o", owner);
        return await cmd.ExecuteScalarAsync(ct) is double d ? d : null;
    }

    /// <summary>Sets (or clears, with null) the user's own monthly API budget.</summary>
    public async Task SetUsageLimitAsync(string owner, double? limitUsd, CancellationToken ct = default)
    {
        const string sql = """
            INSERT INTO app_users (owner, usage_limit_usd)
            VALUES (@o, @l)
            ON CONFLICT (owner) DO UPDATE SET
                usage_limit_usd = EXCLUDED.usage_limit_usd,
                updated_at = now();
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("l", (object?)limitUsd ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>
    /// Upsert the identity seen at login. Keeps existing Slack prefs.
    /// <paramref name="emailVerified"/> belongs to the address: a new address starts with what its own
    /// token says. The same address without a statement keeps the last one, because a token of another
    /// client at the same provider may lack the claim and must not turn a "false" into "unknown". A
    /// token without an address changes neither: those of the MCP sign-in never carry one.
    /// With <paramref name="nameIsUsername"/> the name is only a stand-in: it is stored only where the name
    /// is NULL, and never replaces one from the identity provider.
    /// </summary>
    public async Task RecordLoginAsync(string owner, string? email, string? displayName,
        bool? emailVerified = null, bool nameIsUsername = false, CancellationToken ct = default)
    {
        const string sql = """
            INSERT INTO app_users (owner, email, display_name, email_verified, email_verified_for)
            VALUES (@o, @e, @d, @v, lower(@e::text))
            ON CONFLICT (owner) DO UPDATE SET
                email = COALESCE(EXCLUDED.email, app_users.email),
                email_verified = CASE
                    WHEN EXCLUDED.email IS NULL THEN app_users.email_verified
                    WHEN EXCLUDED.email_verified IS NULL AND EXCLUDED.email_verified_for = app_users.email_verified_for
                        THEN app_users.email_verified
                    ELSE EXCLUDED.email_verified END,
                email_verified_for = COALESCE(EXCLUDED.email_verified_for, app_users.email_verified_for),
                display_name = CASE WHEN @u THEN COALESCE(app_users.display_name, EXCLUDED.display_name)
                                    ELSE COALESCE(EXCLUDED.display_name, app_users.display_name) END,
                updated_at = now();
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("e", (object?)email ?? DBNull.Value);
        cmd.Parameters.AddWithValue("d", (object?)displayName ?? DBNull.Value);
        cmd.Parameters.AddWithValue("u", nameIsUsername);
        // Typed: an untyped NULL reaches the CASE as text and the statement fails.
        cmd.Parameters.Add(new NpgsqlParameter("v", NpgsqlTypes.NpgsqlDbType.Boolean)
            { Value = (object?)(email is null ? null : emailVerified) ?? DBNull.Value });
        await cmd.ExecuteNonQueryAsync(ct);
    }

    // Shared column list + row mapping for all single-user lookups.
    private const string AppUserColumns =
        "owner, email, display_name, slack_enabled, slack_channel, " +
        "telegram_chat_id, telegram_forum, telegram_enabled, signal_number, signal_verified, signal_enabled, " + VerifiedSql;

    private static AppUser ReadAppUser(NpgsqlDataReader r) => new(
        r.GetString(0), r.IsDBNull(1) ? null : r.GetString(1), r.IsDBNull(2) ? null : r.GetString(2),
        r.GetBoolean(3), r.IsDBNull(4) ? null : r.GetString(4),
        r.IsDBNull(5) ? null : r.GetString(5), r.GetBoolean(6), r.GetBoolean(7),
        r.IsDBNull(8) ? null : r.GetString(8), r.GetBoolean(9), r.GetBoolean(10),
        r.IsDBNull(11) ? null : r.GetBoolean(11));

    private async Task<AppUser?> GetOneAsync(string where, string paramName, string paramValue, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand(
            $"SELECT {AppUserColumns} FROM app_users WHERE {where} LIMIT 1");
        cmd.Parameters.AddWithValue(paramName, paramValue);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? ReadAppUser(r) : null;
    }

    public Task<AppUser?> GetAsync(string owner, CancellationToken ct = default)
        => GetOneAsync("owner = @o", "o", owner, ct);

    /// <summary>The user a Telegram chat is linked to, if any.</summary>
    public Task<AppUser?> GetByTelegramChatAsync(string chatId, CancellationToken ct = default)
        => GetOneAsync("telegram_chat_id = @c", "c", chatId, ct);

    /// <summary>The user a Signal number belongs to, if any.</summary>
    public Task<AppUser?> GetBySignalNumberAsync(string number, CancellationToken ct = default)
        => GetOneAsync("signal_number = @n", "n", number, ct);

    /// <summary>
    /// The user with this email (case-insensitive) — ONLY when it is unambiguous.
    /// Emails carry no unique constraint, and callers use this to map an external
    /// identity (e.g. a Slack account) to an owner: a duplicate email must yield
    /// nobody rather than an arbitrary account. An address the sign-in provider reports as not
    /// confirmed is no address here. A confirmed one wins over accounts where the provider says nothing:
    /// an account nobody uses any more, left by a renamed username, would otherwise keep it ambiguous.
    /// </summary>
    public async Task<AppUser?> GetUniqueByEmailAsync(string email, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            $"SELECT {AppUserColumns} FROM app_users WHERE lower(email) = lower(@e) AND {VerifiedSql} IS NOT FALSE " +
            $"ORDER BY ({VerifiedSql} IS TRUE) DESC LIMIT 2");
        cmd.Parameters.AddWithValue("e", email);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        if (!await r.ReadAsync(ct)) return null;
        var user = ReadAppUser(r);
        if (!await r.ReadAsync(ct)) return user;
        // Sorted, so the second is confirmed only if both are.
        return user.EmailVerified == true && ReadAppUser(r).EmailVerified != true ? user : null; // ambiguous — refuse to guess
    }

    /// <summary>
    /// Why a Slack user with this address is not recognised as this user: <c>unconfirmed</c>, or
    /// <c>shared</c> with another account. Null when they are, or when there is no address.
    /// </summary>
    public async Task<string?> GetEmailProblemAsync(AppUser user, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(user.Email)) return null;
        if (user.EmailVerified == false) return "unconfirmed";
        return (await GetUniqueByEmailAsync(user.Email, ct))?.Owner == user.Owner ? null : "shared";
    }

    public async Task SetSlackPrefsAsync(string owner, bool enabled, string? channelOverride, CancellationToken ct = default)
    {
        const string sql = """
            INSERT INTO app_users (owner, slack_enabled, slack_channel)
            VALUES (@o, @en, @ch)
            ON CONFLICT (owner) DO UPDATE SET
                slack_enabled = EXCLUDED.slack_enabled,
                slack_channel = EXCLUDED.slack_channel,
                updated_at = now();
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("en", enabled);
        cmd.Parameters.AddWithValue("ch", string.IsNullOrWhiteSpace(channelOverride) ? DBNull.Value : channelOverride);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>
    /// Links a Telegram chat (private chat or forum group) to the user. A chat binds to at
    /// most one user — the last /link wins. Returns true when the chat was taken over from
    /// another user (so the caller can mention the takeover in its reply).
    /// </summary>
    public async Task<bool> SetTelegramLinkAsync(string owner, string chatId, bool isForum, CancellationToken ct = default)
    {
        // Unlink-from-other + upsert in one transaction so a concurrent /link cannot
        // race us into the partial unique index.
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);

        await using var steal = new NpgsqlCommand(
            "UPDATE app_users SET telegram_chat_id = NULL, telegram_forum = FALSE, updated_at = now() " +
            "WHERE telegram_chat_id = @c AND owner <> @o", conn, tx);
        steal.Parameters.AddWithValue("c", chatId);
        steal.Parameters.AddWithValue("o", owner);
        var stolen = await steal.ExecuteNonQueryAsync(ct) > 0;

        const string sql = """
            INSERT INTO app_users (owner, telegram_chat_id, telegram_forum)
            VALUES (@o, @c, @f)
            ON CONFLICT (owner) DO UPDATE SET
                telegram_chat_id = EXCLUDED.telegram_chat_id,
                telegram_link_id = CASE WHEN app_users.telegram_chat_id IS DISTINCT FROM EXCLUDED.telegram_chat_id THEN gen_random_uuid() ELSE app_users.telegram_link_id END,
                telegram_forum = EXCLUDED.telegram_forum,
                updated_at = now();
            """;
        await using var upsert = new NpgsqlCommand(sql, conn, tx);
        upsert.Parameters.AddWithValue("o", owner);
        upsert.Parameters.AddWithValue("c", chatId);
        upsert.Parameters.AddWithValue("f", isForum);
        await upsert.ExecuteNonQueryAsync(ct);

        await tx.CommitAsync(ct);
        return stolen;
    }

    /// <summary>Unlinks the user's Telegram chat. No-op for unknown users.</summary>
    public async Task ClearTelegramLinkAsync(string owner, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE app_users SET telegram_chat_id = NULL, telegram_forum = FALSE, updated_at = now() WHERE owner = @o");
        cmd.Parameters.AddWithValue("o", owner);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> IsTelegramTargetAsync(string owner, string chat, CancellationToken ct)
        => await GetAsync(owner, ct) is { TelegramEnabled: true } user && user.TelegramChatId == chat;

    public async Task SetTelegramEnabledAsync(string owner, bool enabled, CancellationToken ct = default)
    {
        const string sql = """
            INSERT INTO app_users (owner, telegram_enabled)
            VALUES (@o, @en)
            ON CONFLICT (owner) DO UPDATE SET
                telegram_enabled = EXCLUDED.telegram_enabled,
                updated_at = now();
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("en", enabled);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>
    /// Sets (or clears, with null) the user's Signal number. Changing the number invalidates
    /// verification; re-saving the same number keeps it. A number is exclusive to one user —
    /// returns false when another user already claimed it (caller maps this to 409).
    /// </summary>
    public async Task<bool> SetSignalNumberAsync(string owner, string? number, CancellationToken ct = default)
    {
        const string sql = """
            INSERT INTO app_users (owner, signal_number)
            VALUES (@o, @n)
            ON CONFLICT (owner) DO UPDATE SET
                signal_number = EXCLUDED.signal_number,
                signal_verified = CASE
                    WHEN app_users.signal_number IS DISTINCT FROM EXCLUDED.signal_number THEN FALSE
                    ELSE app_users.signal_verified END,
                updated_at = now();
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("n", string.IsNullOrWhiteSpace(number) ? DBNull.Value : number);
        try
        {
            await cmd.ExecuteNonQueryAsync(ct);
            return true;
        }
        catch (PostgresException e) when (e.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            return false; // number already claimed by another user
        }
    }

    /// <summary>Marks the user's Signal number as (un)verified. No-op for unknown users.</summary>
    public async Task SetSignalVerifiedAsync(string owner, bool verified, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "UPDATE app_users SET signal_verified = @v, updated_at = now() WHERE owner = @o");
        cmd.Parameters.AddWithValue("v", verified);
        cmd.Parameters.AddWithValue("o", owner);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task SetSignalEnabledAsync(string owner, bool enabled, CancellationToken ct = default)
    {
        const string sql = """
            INSERT INTO app_users (owner, signal_enabled)
            VALUES (@o, @en)
            ON CONFLICT (owner) DO UPDATE SET
                signal_enabled = EXCLUDED.signal_enabled,
                updated_at = now();
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("en", enabled);
        await cmd.ExecuteNonQueryAsync(ct);
    }
}
