// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Library sharing (MCP catalog & skills).
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Library;
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Ee.Library;

/// <summary>
/// Postgres persistence for library item shares. Group subjects are the group
/// names of <c>UserGroupStore</c>: IdP groups and groups created in the admin area,
/// whose memberships both come through the <c>group_memberships</c> view.
/// </summary>
public sealed class LibraryShareStore : ILibraryShareStore
{
    private const string UserSkillPublishingKey = "user_skill_publishing";
    private readonly NpgsqlDataSource _db;

    public LibraryShareStore(IConfiguration cfg)
    {
        _db = PostgresDataSources.Shared(cfg);
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS library_shares (
                item_type    TEXT NOT NULL CHECK (item_type IN ('mcp', 'skill')),
                item_id      TEXT NOT NULL,
                subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'group', 'all')),
                subject      TEXT NOT NULL DEFAULT '',
                created_by   TEXT NOT NULL,
                created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (item_type, item_id, subject_type, subject)
            );
            CREATE INDEX IF NOT EXISTS idx_library_shares_subject
                ON library_shares(subject_type, subject);
            CREATE TABLE IF NOT EXISTS library_settings (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            -- Widens an older MCP-only check. It used to run separately with its errors ignored,
            -- for replicas initialising at the same time; SchemaMigrationLock serialises those now.
            ALTER TABLE library_shares DROP CONSTRAINT IF EXISTS library_shares_item_type_check;
            ALTER TABLE library_shares ADD CONSTRAINT library_shares_item_type_check
                CHECK (item_type IN ('mcp', 'skill'));
            -- The version that was current when the sharing began. created_at cannot say it for older rows: every
            -- save of the share list used to write all of them anew. Those begin with the version of today.
            ALTER TABLE library_shares ADD COLUMN IF NOT EXISTS since_version INT;
            UPDATE library_shares s SET since_version = k.version FROM skills k
                WHERE s.item_type = 'skill' AND k.id = s.item_id AND s.since_version IS NULL;
            """;
        await SchemaScript.ApplyAsync(_db, nameof(LibraryShareStore), ddl, ct);
    }

    public async Task<LibraryShares> GetSharesAsync(
        string itemType, string itemId, CancellationToken ct = default)
    {
        LibraryItemTypes.Validate(itemType);
        await using var cmd = _db.CreateCommand("""
            SELECT subject_type, subject FROM library_shares
            WHERE item_type = @type AND item_id = @id
            ORDER BY subject
            """);
        cmd.Parameters.AddWithValue("type", itemType);
        cmd.Parameters.AddWithValue("id", itemId);

        var all = false;
        var users = new List<string>();
        var groups = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            switch (reader.GetString(0))
            {
                case "all": all = true; break;
                case "user": users.Add(reader.GetString(1)); break;
                case "group": groups.Add(reader.GetString(1)); break;
            }
        }
        return new LibraryShares(all, users, groups);
    }

    public async Task<LibraryShares> SetSharesAsync(
        string itemType,
        string itemId,
        bool all,
        IReadOnlyCollection<string>? users,
        IReadOnlyCollection<string>? groups,
        string createdBy,
        CancellationToken ct = default)
    {
        LibraryItemTypes.Validate(itemType);
        var normalizedUsers = NormalizeSubjects(users ?? []);
        var normalizedGroups = NormalizeSubjects(groups ?? []);

        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);

        // Everybody added by one save begins with the same version, so it is read once, and the skill cannot be
        // saved until the list is. The lock also lets two saves of a list follow each other: side by side they
        // would leave a mix of both. A save of the skill takes this row first, too.
        int? sinceVersion = null;
        if (itemType == LibraryItemTypes.Skill)
        {
            await using var current = new NpgsqlCommand(
                "SELECT version FROM skills WHERE id = @id FOR UPDATE", connection, transaction);
            current.Parameters.AddWithValue("id", itemId);
            sinceVersion = await current.ExecuteScalarAsync(ct) as int?;
        }

        await EnsureUsersExistAsync(connection, transaction, normalizedUsers, ct);
        await EnsureGroupsExistAsync(connection, transaction, normalizedGroups, ct);

        // Only what was taken out is deleted: a share that stays keeps the version it began with.
        await using (var clear = new NpgsqlCommand("""
            DELETE FROM library_shares WHERE item_type = @type AND item_id = @id AND NOT (
                (subject_type = 'all' AND @all)
                OR (subject_type = 'user' AND subject = ANY(@users))
                OR (subject_type = 'group' AND subject = ANY(@groups)))
            """, connection, transaction))
        {
            clear.Parameters.AddWithValue("type", itemType);
            clear.Parameters.AddWithValue("id", itemId);
            clear.Parameters.AddWithValue("all", all);
            clear.Parameters.AddWithValue("users", normalizedUsers.ToArray());
            clear.Parameters.AddWithValue("groups", normalizedGroups.ToArray());
            await clear.ExecuteNonQueryAsync(ct);
        }

        async Task InsertAsync(string subjectType, string subject)
        {
            await using var insert = new NpgsqlCommand("""
                INSERT INTO library_shares AS s (item_type, item_id, subject_type, subject, created_by, since_version)
                VALUES (@type, @id, @subjectType, @subject, @createdBy, @sinceVersion)
                ON CONFLICT (item_type, item_id, subject_type, subject)
                    DO UPDATE SET since_version = coalesce(s.since_version, excluded.since_version)
                """, connection, transaction);
            insert.Parameters.AddWithValue("type", itemType);
            insert.Parameters.AddWithValue("id", itemId);
            insert.Parameters.AddWithValue("subjectType", subjectType);
            insert.Parameters.AddWithValue("subject", subject);
            insert.Parameters.AddWithValue("createdBy", createdBy);
            insert.Parameters.Add(new("sinceVersion", NpgsqlTypes.NpgsqlDbType.Integer) { Value = (object?)sinceVersion ?? DBNull.Value });
            await insert.ExecuteNonQueryAsync(ct);
        }

        if (all) await InsertAsync("all", "");
        foreach (var user in normalizedUsers) await InsertAsync("user", user);
        foreach (var group in normalizedGroups) await InsertAsync("group", group);

        await transaction.CommitAsync(ct);
        return new LibraryShares(all, normalizedUsers, normalizedGroups);
    }

    public async Task DeleteForItemAsync(
        string itemType, string itemId, CancellationToken ct = default)
    {
        LibraryItemTypes.Validate(itemType);
        await using var cmd = _db.CreateCommand(
            "DELETE FROM library_shares WHERE item_type = @type AND item_id = @id");
        cmd.Parameters.AddWithValue("type", itemType);
        cmd.Parameters.AddWithValue("id", itemId);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<IReadOnlyCollection<string>> ListAccessibleItemIdsAsync(
        string itemType, string owner, CancellationToken ct = default)
    {
        LibraryItemTypes.Validate(itemType);
        await using var cmd = _db.CreateCommand("""
            SELECT DISTINCT item_id FROM library_shares
            WHERE item_type = @type AND (
                subject_type = 'all'
                OR (subject_type = 'user' AND subject = @owner)
                OR (subject_type = 'group' AND subject IN (
                    SELECT group_name FROM group_memberships WHERE owner = @owner)))
            """);
        cmd.Parameters.AddWithValue("type", itemType);
        cmd.Parameters.AddWithValue("owner", owner);

        var ids = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            ids.Add(reader.GetString(0));
        return ids;
    }

    public async Task<IReadOnlyCollection<string>> ListSharedWithEveryoneAsync(
        string itemType, CancellationToken ct = default)
    {
        LibraryItemTypes.Validate(itemType);
        await using var cmd = _db.CreateCommand(
            "SELECT item_id FROM library_shares WHERE item_type = @type AND subject_type = 'all'");
        cmd.Parameters.AddWithValue("type", itemType);
        var ids = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            ids.Add(reader.GetString(0));
        return ids;
    }

    public async Task<int?> SkillSharedSinceVersionAsync(
        string skillId, string owner, CancellationToken ct = default)
    {
        // An older hub beside this one, during an update, writes rows without a start. Such a row begins with
        // the version of now, stored once: read as "the newest" each time, its start would move with every save.
        await using var cmd = _db.CreateCommand("""
            UPDATE library_shares s SET since_version = k.version FROM skills k
            WHERE s.item_type = 'skill' AND s.item_id = @id AND k.id = s.item_id AND s.since_version IS NULL;
            SELECT min(s.since_version) FROM library_shares s
            WHERE s.item_type = 'skill' AND s.item_id = @id AND (
                s.subject_type = 'all'
                OR (s.subject_type = 'user' AND s.subject = @owner)
                OR (s.subject_type = 'group' AND s.subject IN (
                    SELECT group_name FROM group_memberships WHERE owner = @owner)))
            """);
        cmd.Parameters.AddWithValue("id", skillId);
        cmd.Parameters.AddWithValue("owner", owner);
        return await cmd.ExecuteScalarAsync(ct) as int?;
    }

    public async Task<bool> GetUserSkillPublishingAsync(CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "SELECT value FROM library_settings WHERE key = @key");
        cmd.Parameters.AddWithValue("key", UserSkillPublishingKey);
        var value = await cmd.ExecuteScalarAsync(ct) as string;
        return string.Equals(value, "true", StringComparison.OrdinalIgnoreCase);
    }

    public async Task SetUserSkillPublishingAsync(bool enabled, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("""
            INSERT INTO library_settings (key, value) VALUES (@key, @value)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
            """);
        cmd.Parameters.AddWithValue("key", UserSkillPublishingKey);
        cmd.Parameters.AddWithValue("value", enabled ? "true" : "false");
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private static List<string> NormalizeSubjects(IReadOnlyCollection<string> values)
    {
        var result = new List<string>();
        foreach (var value in values)
        {
            var subject = value?.Trim();
            if (string.IsNullOrEmpty(subject))
                throw new ArgumentException("Empty entries are not allowed.");
            if (!result.Contains(subject, StringComparer.Ordinal))
                result.Add(subject);
        }
        return result;
    }

    private static async Task EnsureUsersExistAsync(
        NpgsqlConnection connection,
        NpgsqlTransaction transaction,
        IReadOnlyCollection<string> users,
        CancellationToken ct)
    {
        foreach (var user in users)
        {
            await using var cmd = new NpgsqlCommand(
                "SELECT 1 FROM app_users WHERE owner = @owner", connection, transaction);
            cmd.Parameters.AddWithValue("owner", user);
            if (await cmd.ExecuteScalarAsync(ct) is null)
                throw new ArgumentException($"'{user}' is not a known user.");
        }
    }

    private static async Task EnsureGroupsExistAsync(
        NpgsqlConnection connection,
        NpgsqlTransaction transaction,
        IReadOnlyCollection<string> groups,
        CancellationToken ct)
    {
        foreach (var group in groups)
        {
            await using var cmd = new NpgsqlCommand("""
                SELECT 1 WHERE EXISTS (
                    SELECT 1 FROM user_groups WHERE group_name = @g
                    UNION
                    SELECT 1 FROM managed_groups WHERE group_name = @g
                    UNION
                    SELECT 1 FROM group_roles WHERE group_name = @g)
                """, connection, transaction);
            cmd.Parameters.AddWithValue("g", group);
            if (await cmd.ExecuteScalarAsync(ct) is null)
                throw new ArgumentException($"Group '{group}' does not exist.");
        }
    }
}
