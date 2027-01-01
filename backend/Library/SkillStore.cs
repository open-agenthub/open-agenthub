using AgentHub.Api.Storage;
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Library;

/// <summary>Who saved one version of a skill, why, and how many files it has.</summary>
public sealed record SkillSaveInfo(string SkillId, string SavedBy, string Comment, int FileCount);

public sealed record SkillSave(string SkillId, int Version);

public sealed record SessionSave(SkillRecord Record, int? MatchedVersion = null);

public sealed class SkillConflict(string message) : ArgumentException(message)
{
    public static SkillConflict Missing(string name) =>
        new($"Skill '{name}' is no longer in this library, so keep your edit and upload it under a new name.");

    public static SkillConflict Newer(SkillRecord current) =>
        new($"Skill '{current.Name}' is now v{current.Version}, so use get_skill in another directory to compare before uploading.");

    public static void Check(SkillRecord current, SaveSkillRequest request, int? baseVersion)
    {
        if (current.Name != request.Name || current.ProjectId != request.ProjectId)
            throw Missing(request.Name);
        CheckVersion(current, baseVersion);
    }

    /// <summary>The only comparison of versions, for sessions and for the form. The form may rename a skill.</summary>
    public static void CheckVersion(SkillRecord current, int? baseVersion)
    {
        if (baseVersion != null && current.Version != baseVersion)
            throw Newer(current);
    }
}

public interface ISkillStore
{
    Task InitializeAsync(CancellationToken ct = default);
    Task<SkillRecord> CreateAsync(string owner, SaveSkillRequest request, CancellationToken ct = default);
    Task<SkillRecord> UpdateAsync(string owner, string id, SaveSkillRequest request, CancellationToken ct = default);
    Task<SessionSave> SaveFromSessionAsync(string owner, string id, SaveSkillRequest request,
        int? baseVersion, bool import, CancellationToken ct);
    Task DeleteAsync(string owner, string id, CancellationToken ct = default);
    Task<IReadOnlyList<SkillRecord>> ListByOwnerAsync(string owner, CancellationToken ct = default);
    /// <summary>Fetches records by id regardless of owner — access is the caller's concern.</summary>
    Task<IReadOnlyList<SkillRecord>> GetManyAsync(IReadOnlyCollection<string> ids, CancellationToken ct = default);
    /// <summary>Resolves the SKILL.md content from S3 or the fallback column.</summary>
    Task<string?> GetContentAsync(SkillRecord record, CancellationToken ct = default);

    /// <summary>Extra files (scripts, templates) of one skill version, content resolved.</summary>
    Task<IReadOnlyList<SkillFile>> GetFilesAsync(string id, int version, CancellationToken ct = default);

    /// <summary>Version history, newest first. Access is the caller's concern.</summary>
    Task<IReadOnlyList<SkillVersionRecord>> ListVersionsAsync(string id, CancellationToken ct = default);
    /// <summary>The save of each of these versions, without reading any content. By version and not "the newest": a
    /// skill may be saved again after the caller read it. Access is the caller's concern.</summary>
    Task<IReadOnlyList<SkillSaveInfo>> ListSaveInfosAsync(IReadOnlyCollection<SkillSave> versions, CancellationToken ct = default);
    /// <summary>Every version one saver wrote (see <see cref="SkillVersionRecord.CreatedBy"/>).</summary>
    Task<IReadOnlyList<SkillSave>> ListSavesAsync(string savedBy, CancellationToken ct = default);
    /// <summary>SKILL.md content of one specific version; null when the version is unknown.</summary>
    Task<string?> GetVersionContentAsync(string id, int version, CancellationToken ct = default);
    /// <summary>Re-publishes an old version's content as a new head version.</summary>
    Task<SkillRecord> RestoreVersionAsync(string owner, string id, int version, string? savedBy = null,
        CancellationToken ct = default);

    /// <summary>Full-text search restricted to the given accessible skill ids.
    /// Returns (record, rank) pairs ordered by rank descending.</summary>
    Task<IReadOnlyList<(SkillRecord Record, double Rank)>> SearchAsync(
        IReadOnlyCollection<string> ids, string query, int limit, CancellationToken ct = default);
}

/// <summary>
/// Postgres persistence for the skill library. The SKILL.md content is written
/// to S3 when object storage is configured; otherwise it falls back to the
/// content column, so the feature also works without S3. Every save writes an
/// immutable row into skill_versions (content archived per version), and a
/// capped copy of the head content is kept in search_text so full-text search
/// works regardless of where the content itself lives.
/// </summary>
public sealed class SkillStore : ISkillStore
{
    /// <summary>Head content is capped to this many chars for the FTS copy.</summary>
    public const int SearchTextChars = 8_000;

    // The expression of idx_skills_fts. Building it takes up to a millisecond per skill, which a search
    // over a large library spent on every hit (#1099).
    private const string SearchDocument = "to_tsvector('simple', name || ' ' || description || ' ' || search_text)";

    private readonly NpgsqlDataSource _db;
    private readonly IArtifactStore _artifacts;
    private readonly ILogger<SkillStore> _log;
    private volatile bool _searchVector;

    public SkillStore(IConfiguration cfg, IArtifactStore artifacts, ILogger<SkillStore> log)
    {
        _db = PostgresDataSources.Shared(cfg);
        _artifacts = artifacts;
        _log = log;
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        const string ddl = """
            CREATE TABLE IF NOT EXISTS skills (
                id            TEXT PRIMARY KEY,
                owner         TEXT NOT NULL,
                name          TEXT NOT NULL,
                description   TEXT NOT NULL DEFAULT '',
                content       TEXT,
                content_in_s3 BOOLEAN NOT NULL DEFAULT FALSE,
                created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
                updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
                UNIQUE (owner, name)
            );
            CREATE INDEX IF NOT EXISTS idx_skills_owner ON skills(owner);
            ALTER TABLE skills ADD COLUMN IF NOT EXISTS project_id TEXT;
            ALTER TABLE skills ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;
            ALTER TABLE skills ADD COLUMN IF NOT EXISTS search_text TEXT NOT NULL DEFAULT '';
            -- Uniqueness is per scope: the same name may exist personally and per project.
            ALTER TABLE skills DROP CONSTRAINT IF EXISTS skills_owner_name_key;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_owner_scope_name
                ON skills(owner, COALESCE(project_id, ''), name);
            CREATE INDEX IF NOT EXISTS idx_skills_fts ON skills
                USING GIN (to_tsvector('simple', name || ' ' || description || ' ' || search_text));
            -- Rows created before search_text existed: backfill from the fallback column.
            UPDATE skills SET search_text = left(content, 8000)
                WHERE search_text = '' AND content IS NOT NULL;

            CREATE TABLE IF NOT EXISTS skill_versions (
                skill_id      TEXT NOT NULL,
                version       INT NOT NULL,
                name          TEXT NOT NULL,
                description   TEXT NOT NULL DEFAULT '',
                content       TEXT,
                content_in_s3 BOOLEAN NOT NULL DEFAULT FALSE,
                created_by    TEXT NOT NULL DEFAULT '',
                comment       TEXT NOT NULL DEFAULT '',
                created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (skill_id, version)
            );

            ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS artifact_id TEXT;
            -- "What did this session save?", asked each time its files are opened.
            CREATE INDEX IF NOT EXISTS idx_skill_versions_created_by ON skill_versions(created_by);

            CREATE TABLE IF NOT EXISTS skill_files (
                skill_id      TEXT NOT NULL,
                version       INT NOT NULL,
                path          TEXT NOT NULL,
                content       TEXT,
                content_in_s3 BOOLEAN NOT NULL DEFAULT FALSE,
                PRIMARY KEY (skill_id, version, path)
            );
            """;
        await SchemaScript.ApplyAsync(_db, nameof(SkillStore), ddl, ct);
        await PrepareSearchVectorAsync(ct);
    }

    /// <summary>
    /// The parsed text of a skill, kept next to it (docs/skill-search.md). A script of its own: it is
    /// optional, and a database that refuses it must start and search as before. Not a generated
    /// column, which rewrites the table under an exclusive lock.
    /// </summary>
    private async Task PrepareSearchVectorAsync(CancellationToken ct)
    {
        // A trigger and not the store writes the column, so a replica of an older version keeps it
        // right too, during an update and after a rollback.
        const string ddl = """
            ALTER TABLE skills ADD COLUMN IF NOT EXISTS search_vector tsvector;
            CREATE OR REPLACE FUNCTION skills_search_vector() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                NEW.search_vector := to_tsvector('simple', NEW.name || ' ' || NEW.description || ' ' || NEW.search_text);
                RETURN NEW;
            END $$;
            DROP TRIGGER IF EXISTS skills_search_vector ON skills;
            CREATE TRIGGER skills_search_vector BEFORE INSERT OR UPDATE OF name, description, search_text ON skills
                FOR EACH ROW EXECUTE FUNCTION skills_search_vector();
            """;
        try
        {
            // Little patience with a locked table: the next start tries again.
            await SchemaScript.ApplyAsync(_db, "SkillSearchVector", ddl, ct,
                SchemaScriptOptions.Default with { Budget = TimeSpan.FromSeconds(10) });
        }
        catch (Exception e) when (e is PostgresException or TimeoutException)
        {
            _log.LogWarning("The database did not take the column for faster skill searches ({Reason}). Searching works as before",
                (e as PostgresException)?.SqlState ?? "table locked");
        }
        // Asked for, not concluded: an administrator can have run the statements by hand, and without
        // a working trigger the column would answer with old text.
        await using var command = _db.CreateCommand(
            "SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('skills') AND tgname = 'skills_search_vector' AND tgenabled IN ('O', 'A'))");
        _searchVector = await command.ExecuteScalarAsync(ct) is true;
    }

    /// <summary>
    /// Fills the column for up to <paramref name="batch"/> skills saved before it existed. False once none
    /// is left. Rows another replica fills or somebody saves at this moment are skipped, not waited for.
    /// </summary>
    public async Task<bool> FillSearchVectorsAsync(int batch, CancellationToken ct = default)
    {
        if (!_searchVector) return false;
        await using var fill = _db.CreateCommand($"""
            UPDATE skills SET search_vector = {SearchDocument}
            WHERE id IN (SELECT id FROM skills WHERE search_vector IS NULL LIMIT @batch FOR UPDATE SKIP LOCKED)
            """);
        fill.Parameters.AddWithValue("batch", batch);
        if (await fill.ExecuteNonQueryAsync(ct) > 0) return true;
        await using var left = _db.CreateCommand("SELECT EXISTS (SELECT 1 FROM skills WHERE search_vector IS NULL)");
        if (await left.ExecuteScalarAsync(ct) is not true) return false;
        await Task.Delay(TimeSpan.FromSeconds(1), ct);
        return true;
    }

    public async Task<SkillRecord> CreateAsync(
        string owner, SaveSkillRequest request, CancellationToken ct = default)
    {
        var id = Guid.NewGuid().ToString("n")[..12];
        var name = LibraryValidation.ValidateSkillName(request.Name);
        var description = LibraryValidation.ValidateDescription(request.Description);
        var content = LibraryValidation.ValidateSkillContent(request.Content);
        var comment = LibraryValidation.ValidateComment(request.Comment);
        var files = LibraryValidation.ValidateSkillFiles(request.Files) ?? [];
        var inS3 = await PutContentAsync(id, 1, content, ct);
        var filesInS3 = await PutFilesAsync(id, 1, files, ct);

        // One command = one implicit transaction: a failure in any INSERT rolls all back.
        const string sql = """
            INSERT INTO skills (id, owner, name, description, content, content_in_s3, project_id, version, search_text)
            VALUES (@id, @owner, @name, @description, @content, @inS3, @project, 1, @searchText)
            RETURNING created_at, updated_at;
            INSERT INTO skill_versions (skill_id, version, name, description, content, content_in_s3, created_by, comment)
            VALUES (@id, 1, @name, @description, @content, @inS3, @savedBy, @comment);
            INSERT INTO skill_files (skill_id, version, path, content, content_in_s3)
            SELECT @id, 1, u.path, u.content, u.in_s3
            FROM unnest(@filePaths, @fileContents, @fileInS3) AS u(path, content, in_s3)
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("name", name);
        cmd.Parameters.AddWithValue("description", description);
        cmd.Parameters.AddWithValue("content", inS3 ? DBNull.Value : content);
        cmd.Parameters.AddWithValue("inS3", inS3);
        cmd.Parameters.AddWithValue("project", (object?)request.ProjectId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("searchText", content[..Math.Min(content.Length, SearchTextChars)]);
        cmd.Parameters.AddWithValue("savedBy", request.SavedBy ?? owner);
        cmd.Parameters.AddWithValue("comment", comment);
        AddFileParameters(cmd, files, filesInS3);
        try
        {
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            return new SkillRecord
            {
                Id = id, Owner = owner, Name = name, Description = description, ContentInS3 = inS3,
                ProjectId = request.ProjectId, Version = 1,
                CreatedAt = reader.GetDateTime(0), UpdatedAt = reader.GetDateTime(1)
            };
        }
        catch (PostgresException e) when (e.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            if (inS3)
            {
                await _artifacts.DeleteAsync(IArtifactStore.SkillKey(id), CancellationToken.None);
                await _artifacts.DeleteAsync(IArtifactStore.SkillVersionKey(id, 1), CancellationToken.None);
            }
            if (filesInS3.Any(f => f))
                await DeleteFileObjectsAsync(id, 1, files.Select(f => f.Path), CancellationToken.None);
            throw new ArgumentException("A skill with this name already exists in this scope.");
        }
    }

    public async Task<SkillRecord> UpdateAsync(
        string owner, string id, SaveSkillRequest request, CancellationToken ct = default)
        => (await SaveNewVersionAsync(owner, id, request, ct)).Record;

    public Task<SessionSave> SaveFromSessionAsync(string owner, string id, SaveSkillRequest request,
        int? baseVersion, bool import, CancellationToken ct) =>
        SaveNewVersionAsync(owner, id, request, ct, new SessionEdit(baseVersion, import));

    private sealed record SessionEdit(int? BaseVersion, bool Import);

    public async Task<SkillRecord> RestoreVersionAsync(
        string owner, string id, int version, string? savedBy = null, CancellationToken ct = default)
    {
        var versions = await ListVersionsAsync(id, ct);
        var target = versions.FirstOrDefault(v => v.Version == version)
            ?? throw new KeyNotFoundException();
        var content = await GetVersionContentAsync(id, version, ct)
            ?? throw new KeyNotFoundException();
        var files = await GetFilesAsync(id, version, ct);
        return await UpdateAsync(owner, id, new SaveSkillRequest(target.Name, target.Description, content,
            SavedBy: savedBy ?? owner, Comment: $"Restored version {version}.", Files: files), ct);
    }

    private async Task<SessionSave> SaveNewVersionAsync(
        string owner, string id, SaveSkillRequest request, CancellationToken ct, SessionEdit? session = null)
    {
        var name = LibraryValidation.ValidateSkillName(request.Name);
        var description = LibraryValidation.ValidateDescription(request.Description);
        var content = LibraryValidation.ValidateSkillContent(request.Content);
        var comment = LibraryValidation.ValidateComment(request.Comment);
        var files = LibraryValidation.ValidateSkillFiles(request.Files);
        var savedBy = request.SavedBy ?? owner;
        var current = (await GetManyAsync([id], ct)).SingleOrDefault(r => r.Owner == owner);
        if (current is null)
        {
            if (session != null) throw SkillConflict.Missing(name);
            throw new KeyNotFoundException();
        }
        var next = current.Version + 1;
        files ??= await GetFilesAsync(id, current.Version, ct);
        if (session != null)
        {
            SkillConflict.Check(current, request, null);
            if (session.Import)
            {
                var match = await SkillImporter.MatchAsync(this, current, content, files, ct);
                if (match != null) return new SessionSave(current, match);
            }
            SkillConflict.Check(current, request, session.BaseVersion);
        }
        else SkillConflict.CheckVersion(current, request.BaseVersion);
        // A replica that loses the compare-and-swap must never write the winner's keys.
        // History is immutable, so checking its head in the UPDATE validates the entire
        // comparison without keeping a database lock during object storage I/O.
        var artifactId = $"{id}/{Guid.NewGuid():N}";
        var inS3 = await _artifacts.TryPutTextAsync(IArtifactStore.SkillVersionKey(artifactId, next), content, ct);
        var filesInS3 = await PutFilesAsync(artifactId, next, files, ct);

        async Task DiscardAsync()
        {
            try
            {
                if (inS3)
                    await _artifacts.DeleteAsync(IArtifactStore.SkillVersionKey(artifactId, next), CancellationToken.None);
                await DeleteFileObjectsAsync(artifactId, next,
                    files.Where((_, i) => filesInS3[i]).Select(f => f.Path), CancellationToken.None);
            }
            catch (Exception e)
            {
                _log.LogWarning(e, "Could not remove unpublished skill files");
            }
        }

        const string sql = """
            WITH saved AS (
                UPDATE skills
                SET name = @name, description = @description, content = @content,
                    content_in_s3 = @inS3, version = @version, search_text = @searchText, updated_at = now()
                WHERE id = @id AND owner = @owner AND version = @prevVersion
                RETURNING project_id, created_at, updated_at
            ), archived AS (
                INSERT INTO skill_versions (skill_id, version, name, description, content, content_in_s3,
                                            created_by, comment, artifact_id)
                SELECT @id, @version, @name, @description, @content, @inS3, @savedBy, @comment, @artifactId FROM saved
            ), attached AS (
                INSERT INTO skill_files (skill_id, version, path, content, content_in_s3)
                SELECT @id, @version, u.path, u.content, u.in_s3
                FROM saved CROSS JOIN unnest(@filePaths, @fileContents, @fileInS3) AS u(path, content, in_s3)
            )
            SELECT * FROM saved
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("artifactId", artifactId);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("name", name);
        cmd.Parameters.AddWithValue("description", description);
        cmd.Parameters.AddWithValue("content", inS3 ? DBNull.Value : content);
        cmd.Parameters.AddWithValue("inS3", inS3);
        cmd.Parameters.AddWithValue("version", next);
        cmd.Parameters.AddWithValue("prevVersion", current.Version);
        cmd.Parameters.AddWithValue("searchText", content[..Math.Min(content.Length, SearchTextChars)]);
        cmd.Parameters.AddWithValue("savedBy", savedBy);
        cmd.Parameters.AddWithValue("comment", comment);
        AddFileParameters(cmd, files, filesInS3);
        SkillRecord? saved = null;
        try
        {
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            if (await reader.ReadAsync(ct))
                saved = new SkillRecord
                {
                    Id = id, Owner = owner, Name = name, Description = description, ContentInS3 = inS3,
                    ProjectId = reader.IsDBNull(0) ? null : reader.GetString(0),
                    Version = next, CreatedAt = reader.GetDateTime(1), UpdatedAt = reader.GetDateTime(2)
                };
        }
        catch (PostgresException e)
        {
            await DiscardAsync();
            if (e.SqlState == PostgresErrorCodes.UniqueViolation)
                throw new ArgumentException("A skill with this name already exists in this scope.");
            throw;
        }
        if (saved == null)
        {
            await DiscardAsync();
            var latest = (await GetManyAsync([id], ct)).SingleOrDefault(r => r.Owner == owner);
            if (session != null)
            {
                if (latest == null) throw SkillConflict.Missing(name);
                SkillConflict.Check(latest, request, current.Version);
            }
            if (latest == null) throw new KeyNotFoundException();
            SkillConflict.CheckVersion(latest, request.BaseVersion);
            throw new ArgumentException("The skill changed concurrently — retry the save.");
        }
        if (inS3 || filesInS3.Any(stored => stored))
            await MirrorForOlderHubsAsync(id, next, inS3 ? content : null, files, filesInS3);
        return new SessionSave(saved);
    }

    // Only the committed winner may write the old versioned keys. Unlike a mutable
    // head copy, these stay correct when v3 finishes mirroring before v2.
    private async Task MirrorForOlderHubsAsync(string id, int version, string? content,
        IReadOnlyList<SkillFile> files, bool[] filesInS3)
    {
        var copies = new List<(string Key, string Text)>();
        if (content != null) copies.Add((IArtifactStore.SkillVersionKey(id, version), content));
        for (var i = 0; i < files.Count; i++)
            if (filesInS3[i])
                copies.Add((IArtifactStore.SkillFileKey(id, version, files[i].Path), files[i].Content));

        // A cancelled request cannot roll back a committed version. Finish the
        // compatibility writes and clean up even if the caller has disconnected.
        try
        {
            foreach (var (key, text) in copies)
                if (!await _artifacts.TryPutTextAsync(key, text, CancellationToken.None))
                    _log.LogWarning("Could not mirror skill version {Version} for older hubs", version);
        }
        catch (Exception e)
        {
            _log.LogWarning(e, "Could not mirror skill version {Version} for older hubs", version);
        }

        try
        {
            // Delete also removes these keys. If it already ran before our last
            // write, the missing head tells us to remove what we just recreated.
            if ((await GetManyAsync([id], CancellationToken.None)).Count == 0)
                foreach (var (key, _) in copies)
                    await _artifacts.DeleteAsync(key, CancellationToken.None);
        }
        catch (Exception e)
        {
            _log.LogWarning(e, "Could not check compatibility objects after saving skill version {Version}", version);
        }
    }

    public async Task DeleteAsync(string owner, string id, CancellationToken ct = default)
    {
        var keys = await DeleteRowsAsync(owner, id, ct);
        try
        {
            foreach (var key in keys) await _artifacts.DeleteAsync(key, ct);
        }
        catch (Exception e)
        {
            _log.LogWarning(e, "Could not delete S3 content of skill {Id}", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(id));
        }
    }

    private async Task<List<string>> DeleteRowsAsync(string owner, string id, CancellationToken ct)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // A single DELETE statement keeps its pre-wait snapshot. Take the row
        // lock first, so the next statement sees the save that just committed.
        await using var head = new NpgsqlCommand(
            "SELECT id FROM skills WHERE id = @id AND owner = @owner FOR UPDATE", connection, transaction);
        head.Parameters.AddWithValue("id", id);
        head.Parameters.AddWithValue("owner", owner);
        if (await head.ExecuteScalarAsync(ct) == null) throw new KeyNotFoundException();

        const string sql = """
            WITH removed AS (
                DELETE FROM skills WHERE id = @id AND owner = @owner RETURNING id
            ), versions AS (
                DELETE FROM skill_versions WHERE skill_id IN (SELECT id FROM removed)
                RETURNING version, coalesce(artifact_id, skill_id) AS prefix, content_in_s3
            ), files AS (
                DELETE FROM skill_files WHERE skill_id IN (SELECT id FROM removed)
                RETURNING version, path, content_in_s3
            )
            SELECT prefix, version, NULL::text FROM versions WHERE content_in_s3
            UNION ALL SELECT prefix, version, path FROM files JOIN versions USING (version) WHERE files.content_in_s3
            UNION ALL SELECT id, 0, NULL FROM removed
            """;
        await using var cmd = new NpgsqlCommand(sql, connection, transaction);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        List<string> keys = [];
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
        {
            while (await reader.ReadAsync(ct))
            {
                var prefix = reader.GetString(0);
                var version = reader.GetInt32(1);
                if (version == 0)
                {
                    keys.Add(IArtifactStore.SkillKey(id));
                    continue;
                }
                string Key(string storageId) => reader.IsDBNull(2)
                    ? IArtifactStore.SkillVersionKey(storageId, version)
                    : IArtifactStore.SkillFileKey(storageId, version, reader.GetString(2));
                keys.Add(Key(prefix));
                if (prefix != id) keys.Add(Key(id));
            }
        }
        if (keys.Count == 0) throw new KeyNotFoundException();
        await transaction.CommitAsync(ct);
        return keys;
    }

    public async Task<IReadOnlyList<SkillRecord>> ListByOwnerAsync(
        string owner, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand($"{SelectBase} WHERE owner = @owner ORDER BY name");
        cmd.Parameters.AddWithValue("owner", owner);
        return await QueryAsync(cmd, ct);
    }

    /// <summary>Fetches records by id regardless of owner — access is the caller's concern.</summary>
    public async Task<IReadOnlyList<SkillRecord>> GetManyAsync(
        IReadOnlyCollection<string> ids, CancellationToken ct = default)
    {
        if (ids.Count == 0) return [];
        await using var cmd = _db.CreateCommand($"{SelectBase} WHERE id = ANY(@ids) ORDER BY name");
        cmd.Parameters.AddWithValue("ids", ids.ToArray());
        return await QueryAsync(cmd, ct);
    }

    /// <summary>Resolves the SKILL.md content from S3 or the fallback column.</summary>
    public async Task<string?> GetContentAsync(SkillRecord record, CancellationToken ct = default)
    {
        // Pin both the body and its files to the version the caller observed.
        var content = await GetVersionContentAsync(record.Id, record.Version, ct);
        if (content != null || record.Version != 1) return content;
        if (record.ContentInS3)
            return await _artifacts.GetTextAsync(IArtifactStore.SkillKey(record.Id), ct);
        await using var cmd = _db.CreateCommand("SELECT content FROM skills WHERE id = @id AND version = 1");
        cmd.Parameters.AddWithValue("id", record.Id);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    public async Task<IReadOnlyList<SkillFile>> GetFilesAsync(
        string id, int version, CancellationToken ct = default)
    {
        const string sql = """
            SELECT path, f.content, f.content_in_s3, coalesce(v.artifact_id, skill_id)
            FROM skill_files f LEFT JOIN skill_versions v USING (skill_id, version)
            WHERE skill_id = @id AND version = @version ORDER BY path
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("version", version);
        var rows = new List<(string Path, string? Content, bool InS3, string Prefix)>();
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
        {
            while (await reader.ReadAsync(ct))
                rows.Add((reader.GetString(0), reader.IsDBNull(1) ? null : reader.GetString(1), reader.GetBoolean(2), reader.GetString(3)));
        }
        var files = new List<SkillFile>(rows.Count);
        foreach (var (path, content, inS3, prefix) in rows)
        {
            var text = inS3
                ? await _artifacts.GetTextAsync(IArtifactStore.SkillFileKey(prefix, version, path), ct)
                : content;
            if (text is not null)
                files.Add(new SkillFile(path, text));
        }
        return files;
    }

    public async Task<IReadOnlyList<SkillVersionRecord>> ListVersionsAsync(
        string id, CancellationToken ct = default)
    {
        const string sql = """
            SELECT version, name, description, content_in_s3, created_by, comment, created_at
            FROM skill_versions WHERE skill_id = @id ORDER BY version DESC
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("id", id);
        var list = new List<SkillVersionRecord>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            list.Add(new SkillVersionRecord
            {
                SkillId = id,
                Version = reader.GetInt32(0),
                Name = reader.GetString(1),
                Description = reader.GetString(2),
                ContentInS3 = reader.GetBoolean(3),
                CreatedBy = reader.GetString(4),
                Comment = reader.GetString(5),
                CreatedAt = reader.GetDateTime(6)
            });
        }
        return list;
    }

    public async Task<IReadOnlyList<SkillSaveInfo>> ListSaveInfosAsync(
        IReadOnlyCollection<SkillSave> versions, CancellationToken ct = default)
    {
        if (versions.Count == 0) return [];
        await using var cmd = _db.CreateCommand("""
            SELECT v.skill_id, v.created_by, v.comment,
                   (SELECT count(*) FROM skill_files f WHERE f.skill_id = v.skill_id AND f.version = v.version)::int
            FROM unnest(@ids, @versions) AS asked(id, version)
            JOIN skill_versions v ON v.skill_id = asked.id AND v.version = asked.version
            """);
        cmd.Parameters.AddWithValue("ids", versions.Select(v => v.SkillId).ToArray());
        cmd.Parameters.AddWithValue("versions", versions.Select(v => v.Version).ToArray());
        var list = new List<SkillSaveInfo>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            list.Add(new(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetInt32(3)));
        return list;
    }

    public async Task<IReadOnlyList<SkillSave>> ListSavesAsync(string savedBy, CancellationToken ct = default)
    {
        await using var cmd = _db.CreateCommand("SELECT skill_id, version FROM skill_versions WHERE created_by = @by");
        cmd.Parameters.AddWithValue("by", savedBy);
        var list = new List<SkillSave>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            list.Add(new(reader.GetString(0), reader.GetInt32(1)));
        return list;
    }

    public async Task<string?> GetVersionContentAsync(
        string id, int version, CancellationToken ct = default)
    {
        const string sql = "SELECT content, content_in_s3, coalesce(artifact_id, skill_id) FROM skill_versions WHERE skill_id = @id AND version = @version";
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("version", version);
        string prefix;
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
        {
            if (!await reader.ReadAsync(ct)) return null;
            if (!reader.GetBoolean(1))
                return reader.IsDBNull(0) ? null : reader.GetString(0);
            prefix = reader.GetString(2);
        }
        return await _artifacts.GetTextAsync(IArtifactStore.SkillVersionKey(prefix, version), ct);
    }

    public async Task<IReadOnlyList<(SkillRecord Record, double Rank)>> SearchAsync(
        IReadOnlyCollection<string> ids, string query, int limit, CancellationToken ct = default)
    {
        if (ids.Count == 0 || string.IsNullOrWhiteSpace(query)) return [];
        // FTS over name/description/search_text plus a substring fallback, so short
        // fragments ("kube") still match even without a full lexeme.
        // A skill that is not filled yet is parsed here, so the hits are complete from the first start.
        var document = _searchVector ? $"COALESCE(search_vector, {SearchDocument})" : SearchDocument;
        var sql = $"""
            SELECT id, owner, name, description, content_in_s3, project_id, version, created_at, updated_at,
                   ts_rank({document}, plainto_tsquery('simple', @q)) AS rank
            FROM skills
            WHERE id = ANY(@ids)
              AND ({document} @@ plainto_tsquery('simple', @q)
                   OR name ILIKE @like OR description ILIKE @like)
            ORDER BY rank DESC, updated_at DESC, id
            LIMIT @limit
            """;
        await using var cmd = _db.CreateCommand(sql);
        cmd.Parameters.AddWithValue("ids", ids.ToArray());
        cmd.Parameters.AddWithValue("q", query);
        cmd.Parameters.AddWithValue("like", $"%{EscapeLike(query)}%");
        cmd.Parameters.AddWithValue("limit", limit);
        var list = new List<(SkillRecord, double)>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            list.Add((MapRecord(reader), reader.GetDouble(9)));
        }
        return list;
    }

    private static string EscapeLike(string value) =>
        value.Replace(@"\", @"\\").Replace("%", @"\%").Replace("_", @"\_");

    /// <summary>Writes head + versioned copy; false when no object storage is configured.</summary>
    private async Task<bool> PutContentAsync(string id, int version, string content, CancellationToken ct)
    {
        var inS3 = await _artifacts.TryPutTextAsync(IArtifactStore.SkillVersionKey(id, version), content, ct);
        if (inS3)
            await _artifacts.TryPutTextAsync(IArtifactStore.SkillKey(id), content, ct);
        return inS3;
    }

    /// <summary>Uploads each file to S3 when configured; the flags mirror the file list.</summary>
    private async Task<bool[]> PutFilesAsync(
        string id, int version, IReadOnlyList<SkillFile> files, CancellationToken ct)
    {
        var flags = new bool[files.Count];
        for (var i = 0; i < files.Count; i++)
        {
            flags[i] = await _artifacts.TryPutTextAsync(
                IArtifactStore.SkillFileKey(id, version, files[i].Path), files[i].Content, ct);
        }
        return flags;
    }

    private static void AddFileParameters(NpgsqlCommand cmd, IReadOnlyList<SkillFile> files, bool[] inS3)
    {
        cmd.Parameters.AddWithValue("filePaths", files.Select(f => f.Path).ToArray());
        cmd.Parameters.AddWithValue("fileContents",
            files.Select((f, i) => inS3[i] ? null : f.Content).ToArray());
        cmd.Parameters.AddWithValue("fileInS3", inS3);
    }

    private async Task DeleteFileObjectsAsync(
        string id, int version, IEnumerable<string> paths, CancellationToken ct)
    {
        foreach (var path in paths)
            await _artifacts.DeleteAsync(IArtifactStore.SkillFileKey(id, version, path), ct);
    }

    private const string SelectBase =
        "SELECT id, owner, name, description, content_in_s3, project_id, version, created_at, updated_at FROM skills";

    private static SkillRecord MapRecord(NpgsqlDataReader reader) => new()
    {
        Id = reader.GetString(0),
        Owner = reader.GetString(1),
        Name = reader.GetString(2),
        Description = reader.GetString(3),
        ContentInS3 = reader.GetBoolean(4),
        ProjectId = reader.IsDBNull(5) ? null : reader.GetString(5),
        Version = reader.GetInt32(6),
        CreatedAt = reader.GetDateTime(7),
        UpdatedAt = reader.GetDateTime(8)
    };

    private static async Task<IReadOnlyList<SkillRecord>> QueryAsync(
        NpgsqlCommand cmd, CancellationToken ct)
    {
        var list = new List<SkillRecord>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            list.Add(MapRecord(reader));
        return list;
    }
}
