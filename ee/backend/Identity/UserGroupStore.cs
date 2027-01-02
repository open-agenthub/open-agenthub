// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — User groups & group roles.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Ee.Identity;

/// <summary>
/// A group as shown in the admin area. <see cref="Name"/> is the key every share, role mapping
/// and limit refers to ("agenthub:finance" for a group created here, the plain IdP name
/// otherwise); <see cref="DisplayName"/> is what a person reads, and <see cref="Source"/> tells
/// the two "finance" groups apart.
/// </summary>
public sealed record GroupInfo(string Name, string? Role, int MemberCount)
{
    public const string AgentHubSource = "agenthub";
    public const string IdpSource = "idp";

    public string DisplayName => GroupClaims.DisplayName(Name);
    public string Source => GroupClaims.IsManaged(Name) ? AgentHubSource : IdpSource;
}

/// <summary>A member of a group created in the admin area.</summary>
public sealed record ManagedGroupMember(string Owner, string? Email, string? DisplayName);

/// <summary>
/// Persists the user→group memberships read from the identity provider (<c>user_groups</c>),
/// the groups an admin created in the admin area (<c>managed_groups</c>,
/// <c>managed_group_members</c>), and the group→role mapping ("admin" | "user").
/// IdP memberships are replaced on each sync so the IdP stays the source of truth for them;
/// managed memberships and role mappings change only in the admin area. A managed group's key
/// carries <see cref="GroupClaims.ManagedPrefix"/>, which IdP groups can never have, so the two
/// sources never share a group. Every reader of memberships goes through the
/// <c>group_memberships</c> view, the union of both, so a managed group works wherever an IdP
/// group does. See docs/enterprise-groups.md.
/// </summary>
public sealed class UserGroupStore
{
    public const string AdminRole = "admin";
    public const string UserRole = "user";

    private readonly NpgsqlDataSource _db;

    public UserGroupStore(IConfiguration cfg)
    {
        _db = PostgresDataSources.Shared(cfg);
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS user_groups (
                owner      TEXT NOT NULL,
                group_name TEXT NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (owner, group_name)
            );
            CREATE INDEX IF NOT EXISTS idx_user_groups_group ON user_groups(group_name);
            -- Whose identity-provider groups were dropped because it did not answer, not because they left them.
            CREATE TABLE IF NOT EXISTS user_groups_expired (owner TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS group_roles (
                group_name TEXT PRIMARY KEY,
                role       TEXT NOT NULL CHECK (role IN ('admin', 'user')),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            CREATE TABLE IF NOT EXISTS managed_groups (
                group_name TEXT PRIMARY KEY,
                created_by TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            CREATE TABLE IF NOT EXISTS managed_group_members (
                group_name TEXT NOT NULL REFERENCES managed_groups(group_name) ON DELETE CASCADE,
                owner      TEXT NOT NULL,
                added_by   TEXT NOT NULL,
                added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (group_name, owner)
            );
            CREATE INDEX IF NOT EXISTS idx_managed_group_members_owner ON managed_group_members(owner);
            -- Keys of the two sources never overlap (managed ones carry the "agenthub:" prefix,
            -- which IdP groups are stripped of), so this is a plain union of two disjoint sets.
            CREATE OR REPLACE VIEW group_memberships AS
                SELECT owner, group_name FROM user_groups
                UNION
                SELECT owner, group_name FROM managed_group_members;
            """;
        await SchemaScript.ApplyAsync(_db, nameof(UserGroupStore), ddl, ct);
    }

    /// <summary>Replaces the owner's IdP memberships with the groups from the current sync.
    /// Managed memberships are untouched.</summary>
    public async Task ReplaceGroupsAsync(string owner, IReadOnlyCollection<string> groups, CancellationToken ct = default)
    {
        await using var conn = await _db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);

        await using (var del = new NpgsqlCommand("DELETE FROM user_groups WHERE owner = @o; DELETE FROM user_groups_expired WHERE owner = @o", conn, tx))
        {
            del.Parameters.AddWithValue("o", owner);
            await del.ExecuteNonQueryAsync(ct);
        }
        foreach (var group in groups.Where(g => !string.IsNullOrWhiteSpace(g)).Distinct(StringComparer.Ordinal))
        {
            await using var ins = new NpgsqlCommand(
                "INSERT INTO user_groups (owner, group_name) VALUES (@o, @g) ON CONFLICT DO NOTHING", conn, tx);
            ins.Parameters.AddWithValue("o", owner);
            ins.Parameters.AddWithValue("g", group.Trim());
            await ins.ExecuteNonQueryAsync(ct);
        }
        await tx.CommitAsync(ct);
    }

    /// <summary>
    /// Drops the owner's IdP memberships when the last successful sync is older than
    /// <paramref name="maxAge"/>. Called when the group source cannot be read: keeping the last
    /// known groups for a while rides out a short provider outage, and dropping them after that
    /// keeps someone removed from a group at the provider from holding its access indefinitely
    /// just because the provider stopped answering. Returns the number of memberships dropped.
    /// </summary>
    public async Task<int> ExpireIdpGroupsAsync(string owner, TimeSpan maxAge, CancellationToken ct = default)
    {
        // Every successful sync rewrites all rows, so the newest updated_at is the last success.
        const string sql = """
            WITH dropped AS (
                DELETE FROM user_groups WHERE owner = @o
                  AND (SELECT max(updated_at) FROM user_groups WHERE owner = @o) < now() - @age
                RETURNING owner
            ), marked AS (
                INSERT INTO user_groups_expired SELECT DISTINCT owner FROM dropped ON CONFLICT DO NOTHING
            )
            SELECT count(*)::int FROM dropped
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("age", maxAge);
        return await cmd.ExecuteScalarAsync(ct) is int dropped ? dropped : 0;
    }

    /// <summary>The owner's groups from both sources.</summary>
    public async Task<IReadOnlyList<string>> GetGroupsAsync(string owner, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "SELECT group_name FROM group_memberships WHERE owner = @o ORDER BY group_name");
        cmd.Parameters.AddWithValue("o", owner);
        var list = new List<string>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) list.Add(r.GetString(0));
        return list;
    }

    /// <summary>All known groups (from both sources and role mappings) for the admin UI.</summary>
    public async Task<IReadOnlyList<GroupInfo>> ListGroupsAsync(CancellationToken ct = default)
    {
        const string sql = """
            SELECT g.group_name, gr.role, COALESCE(m.members, 0)
            FROM (SELECT group_name FROM user_groups
                  UNION SELECT group_name FROM managed_groups
                  UNION SELECT group_name FROM group_roles) g
            LEFT JOIN group_roles gr ON gr.group_name = g.group_name
            LEFT JOIN (SELECT group_name, COUNT(*)::int AS members FROM group_memberships GROUP BY group_name) m
                   ON m.group_name = g.group_name
            ORDER BY g.group_name
            """;
        await using var cmd = _db.CreateCommand(sql);
        var list = new List<GroupInfo>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct))
            list.Add(new GroupInfo(r.GetString(0), r.IsDBNull(1) ? null : r.GetString(1), r.GetInt32(2)));
        return list;
    }

    /// <summary>
    /// Group keys a share can name (#754), filtered by <paramref name="query"/> against the name a
    /// person reads (without the "agenthub:" prefix), case-insensitively. A group exists when it
    /// was created here or the identity provider reported it for somebody at their last sync; a
    /// name that is only mapped to a role is left out, because nobody is in it. With
    /// <paramref name="everyGroup"/> false only the owner's own groups qualify. The owner's own
    /// groups come first, so the likely pick is at the top. Names only: no member count or
    /// member list leaves this method.
    /// </summary>
    public async Task<IReadOnlyList<string>> SearchShareableAsync(string owner, string query, bool everyGroup,
        int limit, CancellationToken ct = default)
    {
        const string sql = """
            WITH known AS (SELECT group_name FROM managed_groups UNION SELECT group_name FROM user_groups),
            candidates AS (
                SELECT k.group_name,
                       CASE WHEN left(k.group_name, 9) = 'agenthub:' THEN substr(k.group_name, 10) ELSE k.group_name END AS label,
                       EXISTS (SELECT 1 FROM group_memberships m WHERE m.owner = @o AND m.group_name = k.group_name) AS own
                FROM known k)
            SELECT group_name FROM candidates
            WHERE (@every OR own) AND (@q = '' OR strpos(lower(label), @q) > 0)
            ORDER BY own DESC, lower(label), group_name
            LIMIT @limit
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("q", query.Trim().ToLowerInvariant());
        cmd.Parameters.AddWithValue("every", everyGroup);
        cmd.Parameters.AddWithValue("limit", Math.Clamp(limit, 1, 50));
        var list = new List<string>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) list.Add(r.GetString(0));
        return list;
    }

    /// <summary>True when the group was created here or has a member reported by the provider.</summary>
    public async Task<bool> GroupExistsAsync(string group, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("""
            SELECT EXISTS (SELECT 1 FROM managed_groups WHERE group_name = @g)
                OR EXISTS (SELECT 1 FROM user_groups WHERE group_name = @g)
            """);
        cmd.Parameters.AddWithValue("g", group);
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    /// <summary>True when the owner is in the group, from either source.</summary>
    public async Task<bool> IsMemberAsync(string owner, string group, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "SELECT EXISTS (SELECT 1 FROM group_memberships WHERE owner = @o AND group_name = @g)");
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("g", group);
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    // ---------------------------------------------------------------- Managed groups

    /// <summary>Creates a group in the admin area under its key (<see cref="GroupClaims.ManagedKey"/>);
    /// false when it exists already.</summary>
    public async Task<bool> CreateManagedGroupAsync(string group, string createdBy, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "INSERT INTO managed_groups (group_name, created_by) VALUES (@g, @b) ON CONFLICT DO NOTHING");
        cmd.Parameters.AddWithValue("g", group);
        cmd.Parameters.AddWithValue("b", createdBy);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    /// <summary>Deletes a managed group and its memberships; see <see cref="RevokeGrantsAsync"/>.</summary>
    public async Task<bool> DeleteManagedGroupAsync(string group, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("DELETE FROM managed_groups WHERE group_name = @g");
        cmd.Parameters.AddWithValue("g", group);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    /// <summary>
    /// Removes everything granted to a deleted managed group: its role mapping, usage limit,
    /// project, session and library shares. Without this a group created later under the same name would
    /// get the same key and silently inherit them, which is the inheritance separate identities
    /// exist to prevent. A table that is not there yet (its store never initialised) is skipped.
    /// </summary>
    public async Task RevokeGrantsAsync(string group, CancellationToken ct = default)
    {
        (string Table, string Sql)[] statements =
        [
            ("group_roles", "DELETE FROM group_roles WHERE group_name = @g"),
            ("usage_limits", "DELETE FROM usage_limits WHERE scope = 'group' AND target = @g"),
            ("project_shares", "DELETE FROM project_shares WHERE subject_type = 'group' AND subject = @g"),
            ("session_group_shares", "DELETE FROM session_group_shares WHERE group_name = @g"),
            ("library_shares", "DELETE FROM library_shares WHERE subject_type = 'group' AND subject = @g"),
        ];
        await using var conn = await _db.OpenConnectionAsync(ct);
        foreach (var (table, sql) in statements)
        {
            await using (var exists = new NpgsqlCommand("SELECT to_regclass(@t) IS NOT NULL", conn))
            {
                exists.Parameters.AddWithValue("t", table);
                if (await exists.ExecuteScalarAsync(ct) is not true) continue;
            }
            await using var cmd = new NpgsqlCommand(sql, conn);
            cmd.Parameters.AddWithValue("g", group);
            await cmd.ExecuteNonQueryAsync(ct);
        }
    }

    public async Task<bool> ManagedGroupExistsAsync(string group, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT EXISTS (SELECT 1 FROM managed_groups WHERE group_name = @g)");
        cmd.Parameters.AddWithValue("g", group);
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    /// <summary>Members added in the admin area (not the IdP's), with their directory details.</summary>
    public async Task<IReadOnlyList<ManagedGroupMember>> ListManagedMembersAsync(string group, CancellationToken ct = default)
    {
        const string sql = """
            SELECT m.owner, u.email, u.display_name FROM managed_group_members m
            LEFT JOIN app_users u ON u.owner = m.owner
            WHERE m.group_name = @g ORDER BY m.owner
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("g", group);
        var list = new List<ManagedGroupMember>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct))
            list.Add(new(r.GetString(0), r.IsDBNull(1) ? null : r.GetString(1), r.IsDBNull(2) ? null : r.GetString(2)));
        return list;
    }

    /// <summary>The owners the identity provider reported in this group at their last sync.</summary>
    public async Task<IReadOnlyList<string>> ListIdpMembersAsync(string group, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "SELECT owner FROM user_groups WHERE group_name = @g ORDER BY owner");
        cmd.Parameters.AddWithValue("g", group);
        var list = new List<string>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) list.Add(r.GetString(0));
        return list;
    }

    /// <summary>Adds a member to a managed group; false when the group does not exist.</summary>
    public async Task<bool> AddManagedMemberAsync(string group, string owner, string addedBy, CancellationToken ct = default)
    {
        const string sql = """
            INSERT INTO managed_group_members (group_name, owner, added_by)
            SELECT group_name, @o, @b FROM managed_groups WHERE group_name = @g
            ON CONFLICT DO NOTHING
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("g", group);
        cmd.Parameters.AddWithValue("o", owner);
        cmd.Parameters.AddWithValue("b", addedBy);
        await cmd.ExecuteNonQueryAsync(ct);
        return await ManagedGroupExistsAsync(group, ct);
    }

    /// <summary>Removes a member from a managed group; returns whether a row went.</summary>
    public async Task<bool> RemoveManagedMemberAsync(string group, string owner, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand(
            "DELETE FROM managed_group_members WHERE group_name = @g AND owner = @o");
        cmd.Parameters.AddWithValue("g", group);
        cmd.Parameters.AddWithValue("o", owner);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    /// <summary>Assigns a role to a group, or clears the mapping with null.</summary>
    public async Task SetGroupRoleAsync(string group, string? role, CancellationToken ct = default)
    {
        if (role is not (null or AdminRole or UserRole))
            throw new ArgumentException($"Unknown role '{role}'.");
        if (role is null)
        {
            await using var del = _db.CreateCommand("DELETE FROM group_roles WHERE group_name = @g");
            del.Parameters.AddWithValue("g", group);
            await del.ExecuteNonQueryAsync(ct);
            return;
        }
        const string sql = """
            INSERT INTO group_roles (group_name, role) VALUES (@g, @r)
            ON CONFLICT (group_name) DO UPDATE SET role = EXCLUDED.role, updated_at = now();
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("g", group);
        cmd.Parameters.AddWithValue("r", role);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>The owner's groups that carry a role mapping, as (group, role) pairs.</summary>
    public async Task<IReadOnlyList<(string Group, string Role)>> GetMappedGroupsAsync(string owner, CancellationToken ct = default)
    {
        const string sql = """
            SELECT ug.group_name, gr.role FROM group_memberships ug
            JOIN group_roles gr ON gr.group_name = ug.group_name
            WHERE ug.owner = @o
            ORDER BY ug.group_name
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        var list = new List<(string, string)>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) list.Add((r.GetString(0), r.GetString(1)));
        return list;
    }

    /// <summary>The role currently mapped to a group, or null.</summary>
    public async Task<string?> GetGroupRoleAsync(string group, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT role FROM group_roles WHERE group_name = @g");
        cmd.Parameters.AddWithValue("g", group);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    /// <summary>True when the owner belongs to a group mapped to the admin role.</summary>
    public async Task<bool> IsInAdminGroupAsync(string owner, CancellationToken ct = default)
    {
        const string sql = """
            SELECT EXISTS (
                SELECT 1 FROM group_memberships ug
                JOIN group_roles gr ON gr.group_name = ug.group_name
                WHERE ug.owner = @o AND gr.role = 'admin')
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("o", owner);
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    /// <summary>True when at least one group is mapped to the admin role (designates an admin).</summary>
    public async Task<bool> AnyAdminGroupAsync(CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT EXISTS (SELECT 1 FROM group_roles WHERE role = 'admin')");
        return await cmd.ExecuteScalarAsync(ct) is true;
    }
}
