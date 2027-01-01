using System.Text.Json;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Files;
using AgentHub.Api.Persistence;
using AgentHub.Api.Storage;
using Npgsql;

namespace AgentHub.Api.Browser;

public sealed record DownloadInfo(string Name, long Size, string Site, int Discarded);
public sealed record BrowserDownload(string TransferId, DateTime CreatedAt, bool Viewer, string State,
    string? Reason, string? Site, int Discarded, string? FileId, string? Name, long? Size, long? LimitBytes);

/// <summary>One ticket per click. The browser streams bytes, but only the hub chooses a Files ID.</summary>
public sealed class BrowserDownloads(IConfiguration configuration, ISessionAccessService access,
    ISessionFileService files, IArtifactStore artifacts, IBrowserRuntimeClient runtime, SessionFileOptions options)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);
    public const long Limit = 50L * 1024 * 1024;

    public async Task<string?> BeginAsync(SessionRecord session, string lease, string principal, bool viewer,
        CancellationToken ct, bool missed = false)
    {
        if (session.Mode == Models.SessionMode.Scheduled && !artifacts.IsConfigured) return null;
        // A reminder has no transfer ticket. Reuse its row even across replicas.
        var id = missed ? "missed-" + session.Id : Guid.NewGuid().ToString("N");
        await using var cmd = _db.CreateCommand("""
            WITH prune AS (
              DELETE FROM browser_downloads WHERE session_id=@session AND id IN (
                SELECT id FROM browser_downloads WHERE session_id=@session AND created_at < now()-interval '5 minutes'
                ORDER BY created_at DESC OFFSET 200)
            )
            INSERT INTO browser_downloads(id,session_id,owner,lease_id,principal,viewer,state)
            SELECT @id,s.id,s.owner,b.lease_id,@principal,@viewer,@state
              FROM sessions s JOIN browser_leases b ON b.session_id=s.id
              WHERE s.id=@session AND s.owner=@owner AND b.lease_id=@lease AND b.phase='Running'
            ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at, lease_id=excluded.lease_id,
                principal=excluded.principal WHERE browser_downloads.state='missed'
                AND excluded.state='missed' AND browser_downloads.created_at<=excluded.created_at
            """);
        Bind(cmd, session, lease, id);
        cmd.Parameters.AddWithValue("principal", principal);
        cmd.Parameters.AddWithValue("viewer", viewer);
        cmd.Parameters.AddWithValue("state", missed ? "missed" : "armed");
        return await cmd.ExecuteNonQueryAsync(ct) == 1 ? id : null;
    }

    private static void Bind(NpgsqlCommand cmd, SessionRecord session, string lease, string id)
    {
        cmd.Parameters.AddWithValue("session", session.Id);
        cmd.Parameters.AddWithValue("owner", session.Owner);
        cmd.Parameters.AddWithValue("lease", lease);
        cmd.Parameters.AddWithValue("id", id);
    }

    public async Task<byte[]> ArmAsync(SessionRecord session, BrowserTarget target, string lease, string principal,
        string? clientId, string? reference, CancellationToken ct)
    {
        var viewer = clientId is null;
        var id = await BeginAsync(session, lease, principal, viewer, ct);
        if (id is null) return JsonSerializer.SerializeToUtf8Bytes(new { error = "browser_files_unavailable" });
        var request = JsonSerializer.SerializeToElement(new {
            action = viewer ? "armDownload" : "downloadClick", transferId = id, clientId, @ref = reference
        });
        var rejected = false;
        try
        {
            var reply = await runtime.PageAsync(target, lease, request, ct);
            using var json = JsonDocument.Parse(reply);
            // An absent reply can race the callback that delivers the file.
            rejected = json.RootElement.TryGetProperty("error", out _);
            return reply;
        }
        finally
        {
            if (rejected) await FailAsync(session, lease, id, "not_armed", CancellationToken.None);
        }
    }

    private long Maximum(string name) => Math.Min(Limit, SessionFileValidator.MaximumBytes(options,
        SessionFileValidator.MimeForName(name), artifacts.IsConfigured ? SessionFileStorageKind.S3 : SessionFileStorageKind.Pod));

    public async Task StartedAsync(SessionRecord session, string lease, string id, DownloadInfo info, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE browser_downloads SET state='receiving',name=@name,site=@site,limit_bytes=@limit
            WHERE id=@id AND session_id=@session AND owner=@owner AND lease_id=@lease AND state='armed'
            """);
        Bind(cmd, session, lease, id);
        cmd.Parameters.AddWithValue("name", info.Name);
        cmd.Parameters.AddWithValue("site", info.Site);
        cmd.Parameters.AddWithValue("limit", Maximum(info.Name));
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task FailAsync(SessionRecord session, string lease, string id, string reason, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE browser_downloads SET state='failed', reason=@reason WHERE id=@id AND session_id=@session
              AND owner=@owner AND lease_id=@lease AND state IN ('armed','receiving','saving')
              AND (@reason <> 'not_armed' OR state='armed')
            """);
        Bind(cmd, session, lease, id);
        cmd.Parameters.AddWithValue("reason", reason);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<IReadOnlyList<BrowserDownload>> RecentAsync(SessionRecord session, string? lease, string? id, CancellationToken ct)
    {
        // Ready in Files is authoritative even when the response to the browser was lost.
        await using var cmd = _db.CreateCommand("""
            SELECT d.id,d.created_at,d.viewer,
              CASE WHEN f.state='Ready' THEN 'complete'
                   WHEN d.state='failed' THEN 'failed'
                   WHEN f.state IN ('Deleted','Expired') THEN 'removed'
                   WHEN d.state IN ('armed','receiving','saving') AND (b.lease_id IS NULL OR d.created_at<now()-interval '4 minutes') THEN 'interrupted'
                   ELSE d.state END,CASE WHEN f.state='Ready' THEN NULL ELSE d.reason END,d.site,d.discarded,
              CASE WHEN f.state='Ready' THEN f.id END, COALESCE(f.name,d.name),f.size,d.limit_bytes
            FROM browser_downloads d LEFT JOIN browser_leases b ON b.lease_id=d.lease_id AND b.phase='Running'
              LEFT JOIN session_files f ON f.id=d.file_id AND f.owner=d.owner AND f.session_id=d.session_id
            WHERE d.session_id=@session AND d.owner=@owner AND (@lease='' OR d.lease_id=@lease)
              AND (@id='' OR d.id=@id) AND (f.state='Ready' OR d.reason IS DISTINCT FROM 'not_armed')
            ORDER BY d.created_at DESC LIMIT 25
            """);
        Bind(cmd, session, lease ?? "", id ?? "");
        var rows = new List<BrowserDownload>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        string? Text(int i) => reader.IsDBNull(i) ? null : reader.GetString(i);
        while (await reader.ReadAsync(ct))
            rows.Add(new(reader.GetString(0), reader.GetDateTime(1), reader.GetBoolean(2), reader.GetString(3),
                Text(4), Text(5), reader.GetInt32(6), Text(7), Text(8), reader.IsDBNull(9) ? null : reader.GetInt64(9),
                reader.IsDBNull(10) ? null : reader.GetInt64(10)));
        return rows;
    }

    private async Task<SessionFileActor?> ActorAsync(SessionRecord session, string principal, CancellationToken ct)
    {
        if (principal == session.Owner) return new(session.Id, session.Owner, principal, true, true);
        var current = await access.ResolveUserAsync(principal, session.Id, ct);
        return current?.Session.Owner == session.Owner && SessionAccessRules.CanWriteTerminal(current.Level)
            && SessionAccessRules.CanWriteFiles(current.Level) ? SessionFileApi.Actor(current, principal) : null;
    }

    public async Task<bool> SaveAsync(SessionRecord session, string lease, string id, DownloadInfo info, Stream bytes, CancellationToken ct)
    {
        // Only one replica may reserve a file, even if a callback is repeated.
        await using var claim = _db.CreateCommand("""
            UPDATE browser_downloads SET state='saving',site=@site,discarded=@discarded,name=@name,limit_bytes=@limit
            WHERE id=@id AND session_id=@session AND owner=@owner AND lease_id=@lease AND state IN ('armed','receiving')
              AND created_at>now()-interval '4 minutes' AND EXISTS (
                SELECT 1 FROM browser_leases WHERE session_id=@session AND lease_id=@lease AND phase='Running')
            RETURNING principal
            """);
        Bind(claim, session, lease, id);
        claim.Parameters.AddWithValue("name", info.Name);
        claim.Parameters.AddWithValue("limit", Maximum(info.Name));
        claim.Parameters.AddWithValue("site", info.Site);
        claim.Parameters.AddWithValue("discarded", info.Discarded);
        if (await claim.ExecuteScalarAsync(ct) is not string principal) return false;
        SessionFileActor? actor = null;
        string? fileId = null;
        var failure = "interrupted";
        var complete = false;
        try
        {
            actor = await ActorAsync(session, principal, ct);
            if (actor is null) return false;
            var reservation = await files.ReserveAsync(actor,
                new(info.Name, SessionFileValidator.MimeForName(info.Name), info.Size, null, "browser"), ct);
            fileId = reservation.File.Id;
            await using var link = _db.CreateCommand("""
                UPDATE browser_downloads SET file_id=@file WHERE id=@id AND session_id=@session AND owner=@owner
                  AND lease_id=@lease AND state='saving' AND EXISTS (
                    SELECT 1 FROM browser_leases WHERE session_id=@session AND lease_id=@lease AND phase='Running')
                """);
            Bind(link, session, lease, id);
            link.Parameters.AddWithValue("file", fileId);
            if (await link.ExecuteNonQueryAsync(ct) != 1) return false;
            await files.PutPodContentAsync(actor, fileId, bytes, info.Size, ct);
            if (await ActorAsync(session, principal, ct) is null || await link.ExecuteNonQueryAsync(ct) != 1) return false;
            await files.CompleteAsync(actor, fileId, ct);
            complete = true;
            return true;
        }
        catch (SessionFileException error)
        {
            failure = error.Code;
            return false;
        }
        finally
        {
            if (!complete)
            {
                await FailAsync(session, lease, id, failure, CancellationToken.None);
                if (actor is not null && fileId is not null)
                    await files.CancelUploadAsync(actor, fileId, CancellationToken.None);
            }
        }
    }
}
