using System.Text.Json;
using AgentHub.Api.Models;
using Npgsql;

namespace AgentHub.Api.Persistence;

public interface IProjectStore
{
    Task InitializeAsync(CancellationToken ct = default);
    Task<IReadOnlyList<ProjectInfo>> ListAsync(string owner, CancellationToken ct = default);
    Task<ProjectInfo?> GetAsync(string owner, string id, CancellationToken ct = default);
    Task<ProjectInfo> CreateAsync(string owner, CreateProjectRequest request, CancellationToken ct = default);
    Task<ProjectInfo?> UpdateAsync(string owner, string id, UpdateProjectRequest request, CancellationToken ct = default);
    /// <summary>Marks the project as being deleted. From then on no session can enter it. Returns the attempt, which
    /// <see cref="DeleteAsync"/> has to name; a later one takes over. Null when there is no such project.</summary>
    Task<string?> BeginDeleteAsync(string owner, string id, CancellationToken ct = default);
    /// <summary>Takes the mark away again. False when there is no such project.</summary>
    Task<bool> KeepAsync(string owner, string id, CancellationToken ct = default);
    /// <summary>Deletes the project, unless it was kept or another attempt took over since; false then.</summary>
    Task<bool> DeleteAsync(string owner, string id, string attempt, CancellationToken ct = default);
}

public static class ProjectSelection
{
    /// <summary>Refuses a selection made from an older one, and any for a project that is being deleted.</summary>
    public static void EnsureCurrent(ProjectInfo stored, UpdateProjectRequest request)
    {
        if (stored.Deleting) throw new ProjectDeletingException();
        if (request.SecretIds is not null && request.SecretsVersion is { } secrets && secrets != stored.SecretsVersion ||
            request.McpServers is not null && request.McpVersion is { } mcp && mcp != stored.McpVersion)
            throw new ProjectChangedException();
    }
}

public sealed class PostgresProjectStore : IProjectStore
{
    private readonly NpgsqlDataSource _db;

    public PostgresProjectStore(IConfiguration cfg)
    {
        _db = PostgresDataSources.Shared(cfg);
    }

    internal const string Ddl = """
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            name TEXT NOT NULL,
            color TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner);
        CREATE UNIQUE INDEX IF NOT EXISTS uq_projects_owner_name ON projects(owner, lower(name));
        ALTER TABLE projects ADD COLUMN IF NOT EXISTS secret_ids TEXT;
        ALTER TABLE projects ADD COLUMN IF NOT EXISTS mcp_servers TEXT;
        ALTER TABLE projects ADD COLUMN IF NOT EXISTS deletion TEXT;
        ALTER TABLE projects ADD COLUMN IF NOT EXISTS agent_controls BOOLEAN NOT NULL DEFAULT TRUE;
        """;

    public Task InitializeAsync(CancellationToken ct = default) =>
        SchemaScript.ApplyAsync(_db, nameof(PostgresProjectStore), Ddl, ct);

    public async Task<IReadOnlyList<ProjectInfo>> ListAsync(string owner, CancellationToken ct = default)
    {
        var projects = new List<ProjectInfo>();
        await using var cmd = _db.CreateCommand("""
            SELECT id, name, color, sort_order, secret_ids, mcp_servers, deletion, agent_controls FROM projects
            WHERE owner = @owner ORDER BY sort_order, name, id
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) projects.Add(Map(reader));
        return projects;
    }

    public async Task<ProjectInfo?> GetAsync(string owner, string id, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("""
            SELECT id, name, color, sort_order, secret_ids, mcp_servers, deletion, agent_controls FROM projects WHERE owner = @owner AND id = @id
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("id", id);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? Map(reader) : null;
    }

    public async Task<ProjectInfo> CreateAsync(string owner, CreateProjectRequest request, CancellationToken ct = default)
    {
        var id = Guid.NewGuid().ToString("n")[..12];
        var name = request.Name.Trim();
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await RemovedAnswerSecrets.EnsurePresentAsync(transaction, request.SecretIds ?? [], ct);
        await using var cmd = new NpgsqlCommand("""
            INSERT INTO projects (id, owner, name, color, sort_order, secret_ids, mcp_servers)
            VALUES (@id, @owner, @name, @color,
                (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM projects WHERE owner = @owner), @secretIds, @mcpServers)
            RETURNING id, name, color, sort_order, secret_ids, mcp_servers, deletion, agent_controls
            """, connection, transaction);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("name", name);
        cmd.Parameters.AddWithValue("secretIds", (object?)Services.SessionSecretSelection.Serialize(request.SecretIds) ?? DBNull.Value);
        cmd.Parameters.AddWithValue("mcpServers", (object?)(request.McpServers is null ? null : JsonSerializer.Serialize(request.McpServers)) ?? DBNull.Value);
        cmd.Parameters.AddWithValue("color", (object?)request.Color ?? DBNull.Value);
        ProjectInfo created;
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
        {
            await reader.ReadAsync(ct);
            created = Map(reader);
        }
        await transaction.CommitAsync(ct);
        return created;
    }

    public async Task<ProjectInfo?> UpdateAsync(string owner, string id, UpdateProjectRequest request, CancellationToken ct = default)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await RemovedAnswerSecrets.EnsurePresentAsync(transaction, request.SecretIds ?? [], ct);
        if (request.SecretIds is not null || request.McpServers is not null || request.AgentControls is not null)
        {
            // Compared under the row's lock: of two windows saving at once, the second has to find the first's change.
            await using var read = new NpgsqlCommand("""
                SELECT id, name, color, sort_order, secret_ids, mcp_servers, deletion, agent_controls FROM projects
                WHERE owner = @owner AND id = @id FOR UPDATE
                """, connection, transaction);
            read.Parameters.AddWithValue("owner", owner);
            read.Parameters.AddWithValue("id", id);
            await using var stored = await read.ExecuteReaderAsync(ct);
            if (!await stored.ReadAsync(ct)) return null;
            ProjectSelection.EnsureCurrent(Map(stored), request);
        }
        await using var cmd = new NpgsqlCommand("""
            UPDATE projects SET
                name = COALESCE(@name, name),
                color = CASE WHEN @clearColor THEN NULL ELSE COALESCE(@color, color) END,
                sort_order = COALESCE(@sortOrder, sort_order),
                secret_ids = COALESCE(@secretIds, secret_ids),
                agent_controls = COALESCE(@agentControls, agent_controls),
                mcp_servers = COALESCE(@mcpServers, mcp_servers),
                updated_at = now()
            WHERE owner = @owner AND id = @id
            RETURNING id, name, color, sort_order, secret_ids, mcp_servers, deletion, agent_controls
            """, connection, transaction);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("name", (object?)(request.Name?.Trim()) ?? DBNull.Value);
        cmd.Parameters.AddWithValue("color", (object?)request.Color ?? DBNull.Value);
        cmd.Parameters.AddWithValue("clearColor", request.ClearColor);
        cmd.Parameters.AddWithValue("sortOrder", (object?)request.SortOrder ?? DBNull.Value);
        cmd.Parameters.AddWithValue("secretIds", (object?)Services.SessionSecretSelection.Serialize(request.SecretIds) ?? DBNull.Value);
        cmd.Parameters.AddWithValue("mcpServers", (object?)(request.McpServers is null ? null : JsonSerializer.Serialize(request.McpServers)) ?? DBNull.Value);
        cmd.Parameters.AddWithValue("agentControls", NpgsqlTypes.NpgsqlDbType.Boolean, (object?)request.AgentControls ?? DBNull.Value);
        ProjectInfo? updated;
        await using (var reader = await cmd.ExecuteReaderAsync(ct)) updated = await reader.ReadAsync(ct) ? Map(reader) : null;
        if (request.McpServers is not null) await PostgresSessionStore.MarkRoutineMcpAsync(connection, transaction, owner, id, ct);
        await transaction.CommitAsync(ct);
        return updated;
    }

    public async Task<string?> BeginDeleteAsync(string owner, string id, CancellationToken ct = default)
    {
        var attempt = Guid.NewGuid().ToString("n");
        return await MarkAsync(owner, id, attempt, ct) ? attempt : null;
    }

    public Task<bool> KeepAsync(string owner, string id, CancellationToken ct = default) => MarkAsync(owner, id, null, ct);

    private async Task<bool> MarkAsync(string owner, string id, string? attempt, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("UPDATE projects SET deletion = @attempt, updated_at = now() WHERE owner = @owner AND id = @id");
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("attempt", NpgsqlTypes.NpgsqlDbType.Text, (object?)attempt ?? DBNull.Value);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    public async Task<bool> DeleteAsync(string owner, string id, string attempt, CancellationToken ct = default)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // First the project, as storing a session does: the other order could lock both against each other.
        await using (var delete = new NpgsqlCommand("DELETE FROM projects WHERE owner = @owner AND id = @id AND deletion = @attempt", connection, transaction))
        {
            delete.Parameters.AddWithValue("owner", owner);
            delete.Parameters.AddWithValue("id", id);
            delete.Parameters.AddWithValue("attempt", attempt);
            if (await delete.ExecuteNonQueryAsync(ct) == 0) return false;
        }
        await using (var clear = new NpgsqlCommand("""
            UPDATE sessions SET project_id = NULL, updated_at = now()
            WHERE owner = @owner AND project_id = @id
            """, connection, transaction))
        {
            clear.Parameters.AddWithValue("owner", owner);
            clear.Parameters.AddWithValue("id", id);
            await clear.ExecuteNonQueryAsync(ct);
        }
        await transaction.CommitAsync(ct);
        return true;
    }

    private static ProjectInfo Map(NpgsqlDataReader reader) => new(
        reader.GetString(0),
        reader.GetString(1),
        reader.IsDBNull(2) ? null : reader.GetString(2),
        reader.GetInt32(3),
        Services.SessionSecretSelection.ParseProject(reader.IsDBNull(4) ? null : reader.GetString(4)),
        reader.IsDBNull(5) ? [] : JsonSerializer.Deserialize<List<ProjectMcpServer>>(reader.GetString(5)) ?? [],
        !reader.IsDBNull(6), reader.GetBoolean(7));
}
