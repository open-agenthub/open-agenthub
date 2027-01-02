using Npgsql;

namespace AgentHub.Api.Files;

public sealed record FileDeletion(Guid Batch, DateTime At, string[] Ids, string[] Names);
public sealed record AgentFileRemoval(string? Reason, params SessionFileRecord[] Removed);
public sealed record FileRemovalResult(string Id, string? Name, bool Deleted, string? Reason);

public sealed partial class PostgresSessionFileRegistry
{
    /// <summary>Locks the source and its preview before checking what another hub is presenting.</summary>
    public async Task<AgentFileRemoval> RemoveAgentFileAsync(
        string sessionId, string owner, string id, Guid batch, CancellationToken ct)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);

        async Task<SessionFileRecord?> Lock(string fileId)
        {
            await using var select = new NpgsqlCommand($"""
                SELECT {FileColumns} FROM session_files
                WHERE session_id = @session AND owner = @owner AND id = @id FOR UPDATE
                """, connection, transaction);
            select.Parameters.AddWithValue("session", sessionId);
            select.Parameters.AddWithValue("owner", owner);
            select.Parameters.AddWithValue("id", fileId);
            await using var reader = await select.ExecuteReaderAsync(ct);
            return await reader.ReadAsync(ct) ? MapFile(reader) : null;
        }

        var file = await Lock(id);
        if (file is null || file.State is SessionFileState.Expired or SessionFileState.Deleted)
            return new("File not found in this session.");
        if (file is not { Source: "agent", Creator: "agent" })
            return new("Only files uploaded by this session’s agent can be deleted.");
        if (file.State is not (SessionFileState.Ready or SessionFileState.Failed))
            return new("Upload still in progress.");
        if (file.PreviewState == SessionFilePreviewState.Converting)
            return new("Preview in progress. Try again later.");
        var preview = file.PreviewFileId is { } previewId ? await Lock(previewId) : null;
        var removePreview = preview is { Source: "office-preview", State: SessionFileState.Ready };

        // A separate statement gets a fresh snapshot after a concurrent presentation commits.
        await using var update = new NpgsqlCommand("""
            UPDATE session_files f SET state = 'Deleted',
                agent_deleted_at = CASE WHEN id = @id THEN now() END,
                agent_delete_batch = CASE WHEN id = @id THEN @batch END
            WHERE session_id = @session AND id = ANY(@ids)
              AND NOT EXISTS (SELECT FROM session_file_presentations p
                  WHERE p.session_id = @session AND p.file_id = ANY(@ids))
            """, connection, transaction);
        update.Parameters.AddWithValue("id", file.Id);
        update.Parameters.AddWithValue("session", sessionId);
        update.Parameters.AddWithValue("batch", batch);
        update.Parameters.AddWithValue("ids", removePreview ? new[] { file.Id, preview!.Id } : new[] { file.Id });
        if (await update.ExecuteNonQueryAsync(ct) == 0)
            return new("This file is being shown. Call dismiss_presentation first.");
        await transaction.CommitAsync(ct);
        return removePreview ? new(null, file, preview!) : new(null, file);
    }

    /// <summary>One receipt per tool call. Names are plain text and limited to the first ten files.</summary>
    public async Task<IReadOnlyList<FileDeletion>> DeletionsAsync(string sessionId, CancellationToken ct)
    {
        await using var command = _db.CreateCommand("""
            SELECT agent_delete_batch, min(agent_deleted_at),
                array_agg(id ORDER BY agent_deleted_at, id),
                (array_agg(name ORDER BY agent_deleted_at, id))[1:10]
            FROM session_files WHERE session_id = @session AND agent_delete_batch IS NOT NULL
            GROUP BY agent_delete_batch ORDER BY min(agent_deleted_at) DESC
            """);
        command.Parameters.AddWithValue("session", sessionId);
        var rows = new List<FileDeletion>();
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            rows.Add(new(reader.GetGuid(0), reader.GetDateTime(1), reader.GetFieldValue<string[]>(2),
                reader.GetFieldValue<string[]>(3).Select(DisplayName).ToArray()));
        return rows;
    }

    private static string DisplayName(string name)
    {
        var clean = string.Concat(name.EnumerateRunes().Where(r => System.Text.Rune.GetUnicodeCategory(r) is not
            (System.Globalization.UnicodeCategory.Control or System.Globalization.UnicodeCategory.Format or
             System.Globalization.UnicodeCategory.LineSeparator or System.Globalization.UnicodeCategory.ParagraphSeparator))
            .Take(49));
        return clean.EnumerateRunes().Count() <= 48 ? clean : string.Concat(clean.EnumerateRunes().Take(47)) + "…";
    }
}
