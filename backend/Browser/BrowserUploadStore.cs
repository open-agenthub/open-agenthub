using System.Text.Json;
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Browser;

public sealed record UploadItem(string Name, long Size, string? FileId);
public sealed record UploadPart(string Name, long Size, string Sha256, string? FileId);
public sealed record UploadTarget(string ClientId, string Ticket, string Site, UploadPart[] Files);
public sealed record UploadCard(string Id, string SessionId, DateTime CreatedAt, string State,
    string Site, string Label, UploadItem[] Items, bool CanAllowSite, bool ByPermission, string? RunSummary = null);
public sealed record UploadSite(string Id, string Site);

/// <summary>One owner decision and one delivery attempt per selection, including across hub replicas.</summary>
public sealed class BrowserUploadStore(IConfiguration configuration)
{
    private readonly NpgsqlDataSource db = PostgresDataSources.Shared(configuration);
    private const string Live = """
        EXISTS (SELECT 1 FROM browser_leases b WHERE b.session_id=u.session_id
            AND b.lease_id=u.lease_id AND b.phase='Running')
        """;

    // Final rows retain only the same display data that the owner saw.
    private const string Clear = "manifest=NULL, ticket=NULL, client_id=NULL";
    private const string Active = "state IN ('pending','approved','sending')";

    private async Task ExpireAsync(string owner, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"""
            UPDATE browser_uploads u SET state=CASE WHEN state='sending' THEN 'unconfirmed'
                WHEN created_at<=now()-interval '30 minutes' THEN 'expired' ELSE 'page_changed' END, {Clear}
            WHERE owner=@owner AND {Active} AND (NOT {Live} OR
                CASE WHEN state='sending' THEN COALESCE(sending_at,created_at)<=now()-interval '3 minutes'
                     ELSE created_at<=now()-interval '30 minutes' END)
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> BusyAsync(SessionRecord session, string client, CancellationToken ct)
    {
        await ExpireAsync(session.Owner, ct);
        // A restarted tool has no paths for the former client. Never replace
        // a selection the owner has already approved.
        await using var retire = db.CreateCommand($"""
            UPDATE browser_uploads SET state='cancelled', {Clear}
            WHERE owner=@owner AND session_id=@session AND state='pending' AND client_id<>@client
            """);
        retire.Parameters.AddWithValue("owner", session.Owner);
        retire.Parameters.AddWithValue("session", session.Id);
        retire.Parameters.AddWithValue("client", client);
        await retire.ExecuteNonQueryAsync(ct);
        await using var cmd = db.CreateCommand($"SELECT 1 FROM browser_uploads WHERE session_id=@session AND {Active}");
        cmd.Parameters.AddWithValue("session", session.Id);
        return await cmd.ExecuteScalarAsync(ct) is not null;
    }

    public async Task<string?> BeginAsync(SessionRecord session, string lease, UploadTarget target,
        string label, UploadItem[] items, CancellationToken ct, string? requestId = null, ScheduledRun? run = null)
    {
        await ExpireAsync(session.Owner, ct);
        if (run is not null && (target.Files.Length == 0 || target.Files.Any(f => f.FileId is not null))) return null;
        var id = requestId ?? Guid.NewGuid().ToString("N");
        await using var cmd = db.CreateCommand(run is null ? """
            INSERT INTO browser_uploads(id,session_id,owner,lease_id,state,site,label,items,client_id,ticket,manifest,grant_id,auto_allowed)
            SELECT @id,s.id,s.owner,b.lease_id,CASE WHEN g.id IS NULL THEN 'pending' ELSE 'approved' END,
                   @site,@label,@items::jsonb,@client,@ticket,@manifest::jsonb,g.id,g.id IS NOT NULL
            FROM sessions s JOIN browser_leases b ON b.session_id=s.id
            LEFT JOIN LATERAL (
                SELECT id FROM browser_upload_sites
                WHERE session_id=s.id AND owner=s.owner AND launch=s.model_launch AND site=@site
                    AND s.mode='Interactive' FOR SHARE
            ) g ON true
            WHERE s.id=@session AND s.owner=@owner AND b.lease_id=@lease AND b.phase='Running' AND s.mode<>'Scheduled' AND b.run_uid IS NULL
            ON CONFLICT DO NOTHING
            """ : """
            WITH permitted AS (
                SELECT s.routine_upload_sites->>@site AS grant_id FROM sessions s
                JOIN browser_leases b ON b.session_id=s.id AND b.run_uid=s.run_uid
                WHERE s.id=@session AND s.owner=@owner AND s.mode='Scheduled' AND s.scheduled_browser
                    AND s.run_uid=@run AND NOT s.run_ended AND b.agent_pod_uid=@pod
                    AND b.lease_id=@lease AND b.phase='Running' FOR SHARE OF s,b
            )
            INSERT INTO browser_uploads(id,session_id,owner,lease_id,state,site,label,items,client_id,ticket,manifest,
                                        grant_id,auto_allowed,run_uid,agent_pod_uid)
            SELECT @id,@session,@owner,@lease,'approved',@site,@label,@items::jsonb,@client,@ticket,@manifest::jsonb,
                   grant_id,true,@run,@pod FROM permitted WHERE grant_id=ANY(@grants) AND @site LIKE 'https://%'
            ON CONFLICT DO NOTHING
            """);
        if (run is not null) BindRun(cmd, run);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("session", session.Id);
        cmd.Parameters.AddWithValue("owner", session.Owner);
        cmd.Parameters.AddWithValue("lease", lease);
        cmd.Parameters.AddWithValue("site", target.Site);
        cmd.Parameters.AddWithValue("label", label);
        cmd.Parameters.AddWithValue("items", JsonSerializer.Serialize(items));
        cmd.Parameters.AddWithValue("client", target.ClientId);
        cmd.Parameters.AddWithValue("ticket", target.Ticket);
        cmd.Parameters.AddWithValue("manifest", JsonSerializer.Serialize(target.Files));
        return await cmd.ExecuteNonQueryAsync(ct) == 1 ? id : null;
    }

    public async Task<List<UploadCard>> ListAsync(string owner, string? session, CancellationToken ct)
    {
        await ExpireAsync(owner, ct);
        await using var cmd = db.CreateCommand("""
            SELECT id,session_id,created_at,
                CASE WHEN run_uid IS NOT NULL AND site='' THEN 'routine' ELSE state END,site,label,items,
                site LIKE 'https://%' AND EXISTS (
                    SELECT 1 FROM sessions s WHERE s.id=u.session_id AND s.owner=u.owner
                      AND s.mode='Interactive' AND NULLIF(s.model_launch,'') IS NOT NULL),
                auto_allowed,run_summary
            FROM browser_uploads u
            WHERE owner=@owner AND ((@session='' AND state='pending') OR session_id=@session)
            ORDER BY created_at DESC LIMIT 200
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("session", session ?? "");
        var cards = new List<UploadCard>();
        await using var rows = await cmd.ExecuteReaderAsync(ct);
        while (await rows.ReadAsync(ct))
            cards.Add(new(rows.GetString(0), rows.GetString(1), rows.GetDateTime(2), rows.GetString(3),
                rows.GetString(4), rows.GetString(5), JsonSerializer.Deserialize<UploadItem[]>(rows.GetString(6))!,
                rows.GetBoolean(7), rows.GetBoolean(8), rows.IsDBNull(9) ? null : rows.GetString(9)));
        return cards;
    }

    public async Task<List<UploadSite>> SitesAsync(string owner, string session, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT id,site FROM browser_upload_sites WHERE owner=@owner AND session_id=@session ORDER BY site
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("session", session);
        var sites = new List<UploadSite>();
        await using var rows = await cmd.ExecuteReaderAsync(ct);
        while (await rows.ReadAsync(ct)) sites.Add(new(rows.GetString(0), rows.GetString(1)));
        return sites;
    }

    // Only the stored origin from the browser can be approved. Lock the launch
    // so a simultaneous restart either precedes this decision or clears it.
    public async Task<bool> AllowSiteAsync(string owner, string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"""
            WITH current_session AS (
                SELECT s.id,s.model_launch FROM sessions s JOIN browser_uploads u ON s.id=u.session_id
                WHERE u.id=@id AND s.owner=@owner AND u.owner=@owner AND s.mode='Interactive'
                    AND NULLIF(s.model_launch,'') IS NOT NULL FOR UPDATE OF s
            ), allowed AS (
                UPDATE browser_uploads u SET state='approved', grant_id=@grant
                FROM current_session s WHERE u.id=@id AND u.session_id=s.id AND u.state='pending'
                    AND u.site LIKE 'https://%' AND u.created_at>now()-interval '30 minutes' AND {Live}
                RETURNING u.session_id,u.site,s.model_launch
            )
            INSERT INTO browser_upload_sites(id,session_id,owner,launch,site)
            SELECT @grant,session_id,@owner,model_launch,site FROM allowed
            """);
        cmd.Parameters.AddWithValue("id", id);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("grant", Guid.NewGuid().ToString("N"));
        // A conflicting grant must roll back the decision in the same statement.
        try { return await cmd.ExecuteNonQueryAsync(ct) == 1; }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation) { return false; }
    }

    // Cancellation and delivery compete on the same row. Deleting a grant
    // by ID also makes a stale Remove button harmless after a new grant.
    public async Task<bool> RevokeAsync(string owner, string id, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var remove = new NpgsqlCommand(
            "DELETE FROM browser_upload_sites WHERE id=@id AND owner=@owner", connection, transaction);
        remove.Parameters.AddWithValue("id", id);
        remove.Parameters.AddWithValue("owner", owner);
        if (await remove.ExecuteNonQueryAsync(ct) == 0) return false;
        // A registration may have held FOR SHARE when DELETE began. A new
        // statement sees its newly committed selection on this replica too.
        await using var cancel = new NpgsqlCommand($"""
            UPDATE browser_uploads SET state='cancelled', {Clear}
            WHERE grant_id=@id AND state='approved'
            """, connection, transaction);
        cancel.Parameters.AddWithValue("id", id);
        await cancel.ExecuteNonQueryAsync(ct);
        await transaction.CommitAsync(ct);
        return true;
    }

    public async Task<bool> DecideAsync(string owner, string id, bool allow, CancellationToken ct)
    {
        var change = allow ? "state='approved'" : $"state='declined', {Clear}";
        await using var cmd = db.CreateCommand($"""
            UPDATE browser_uploads u SET {change}
            WHERE owner=@owner AND id=@id AND state='pending' AND created_at>now()-interval '30 minutes' AND {Live}
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("id", id);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    private static void BindRun(NpgsqlCommand cmd, ScheduledRun? run)
    {
        cmd.Parameters.AddWithValue("run", run?.JobUid ?? "");
        cmd.Parameters.AddWithValue("pod", run?.PodUid ?? "");
        cmd.Parameters.AddWithValue("grants", run?.UploadGrants ?? []);
    }

    public async Task RefuseAsync(SessionRecord session, string lease, ScheduledRun run, string id, CancellationToken ct, string reason = "routine")
    {
        // Even a selection rejected locally counts in the report. It has no trusted destination.
        await using var cmd = db.CreateCommand("""
            INSERT INTO browser_uploads(id,session_id,owner,lease_id,state,site,label,items,run_uid,agent_pod_uid)
            SELECT @id,s.id,s.owner,@lease,@reason,'','','[]',@run,@pod
            FROM sessions s JOIN browser_leases b ON b.session_id=s.id AND b.run_uid=s.run_uid
            WHERE s.id=@session AND s.owner=@owner AND s.run_uid=@run AND NOT s.run_ended
                AND b.agent_pod_uid=@pod AND b.lease_id=@lease AND b.phase='Running'
            ON CONFLICT DO NOTHING
            """);
        Bind(cmd, session, id);
        BindRun(cmd, run);
        cmd.Parameters.AddWithValue("reason", reason);
        cmd.Parameters.AddWithValue("lease", lease);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private const string Scope = "run_uid IS NOT DISTINCT FROM NULLIF(@run,'') AND agent_pod_uid IS NOT DISTINCT FROM NULLIF(@pod,'')";

    public async Task<string?> StatusAsync(SessionRecord session, string id, CancellationToken ct, ScheduledRun? run = null)
    {
        await ExpireAsync(session.Owner, ct);
        await using var cmd = db.CreateCommand("SELECT state FROM browser_uploads WHERE session_id=@session AND owner=@owner AND id=@id AND " + Scope);
        Bind(cmd, session, id);
        BindRun(cmd, run);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    public async Task CancelAsync(SessionRecord session, string id, CancellationToken ct, ScheduledRun? run = null)
    {
        await using var cmd = db.CreateCommand($"""
            UPDATE browser_uploads SET state='cancelled', {Clear}
            WHERE session_id=@session AND owner=@owner AND id=@id AND {Scope} AND state IN ('pending','approved')
            """);
        Bind(cmd, session, id);
        BindRun(cmd, run);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<UploadTarget?> ClaimAsync(SessionRecord session, string id, string lease, CancellationToken ct, ScheduledRun? run = null)
    {
        await using var cmd = db.CreateCommand($"""
            WITH permitted AS (
                SELECT s.routine_upload_sites FROM sessions s
                JOIN browser_leases b ON b.session_id=s.id AND b.run_uid=s.run_uid
                WHERE s.id=@session AND s.owner=@owner AND s.mode='Scheduled' AND s.scheduled_browser
                    AND s.run_uid=@run AND NOT s.run_ended AND b.agent_pod_uid=@pod
                    AND b.lease_id=@lease AND b.phase='Running' FOR SHARE OF s,b
            )
            UPDATE browser_uploads u SET state='sending', sending_at=now()
            WHERE owner=@owner AND session_id=@session AND id=@id AND lease_id=@lease AND state='approved'
                AND created_at>now()-interval '30 minutes' AND {Live}
                AND {Scope}
                AND ((run_uid IS NOT NULL AND grant_id=ANY(@grants) AND EXISTS (
                    SELECT 1 FROM permitted WHERE routine_upload_sites->>u.site=u.grant_id))
                OR (run_uid IS NULL AND (grant_id IS NULL OR EXISTS (
                    SELECT 1 FROM browser_upload_sites g JOIN sessions s ON s.id=g.session_id
                    WHERE g.id=u.grant_id AND g.session_id=u.session_id AND g.owner=u.owner
                        AND s.owner=g.owner AND s.mode='Interactive' AND s.model_launch=g.launch AND g.site=u.site))))
            RETURNING client_id,ticket,site,manifest
            """);
        Bind(cmd, session, id);
        BindRun(cmd, run);
        cmd.Parameters.AddWithValue("lease", lease);
        await using var row = await cmd.ExecuteReaderAsync(ct);
        if (!await row.ReadAsync(ct)) return null;
        return new(row.GetString(0), row.GetString(1), row.GetString(2),
            JsonSerializer.Deserialize<UploadPart[]>(row.GetString(3))!);
    }

    public async Task FinishAsync(SessionRecord session, string id, string state, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"""
            UPDATE browser_uploads SET state=@state, {Clear}
            WHERE owner=@owner AND session_id=@session AND id=@id AND state='sending'
            """);
        Bind(cmd, session, id);
        cmd.Parameters.AddWithValue("state", state);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private static void Bind(NpgsqlCommand cmd, SessionRecord session, string id)
    {
        cmd.Parameters.AddWithValue("owner", session.Owner);
        cmd.Parameters.AddWithValue("session", session.Id);
        cmd.Parameters.AddWithValue("id", id);
    }
}
