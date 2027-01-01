using System.Text.Json;
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Browser;

public sealed record UploadItem(string Name, long Size, string? FileId);
public sealed record UploadPart(string Name, long Size, string Sha256, string? FileId);
public sealed record UploadTarget(string ClientId, string Ticket, string Site, UploadPart[] Files);
public sealed record UploadCard(string Id, string SessionId, DateTime CreatedAt, string State,
    string Site, string Label, UploadItem[] Items);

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
        string label, UploadItem[] items, CancellationToken ct, string? requestId = null)
    {
        await ExpireAsync(session.Owner, ct);
        var id = requestId ?? Guid.NewGuid().ToString("N");
        await using var cmd = db.CreateCommand("""
            INSERT INTO browser_uploads(id,session_id,owner,lease_id,state,site,label,items,client_id,ticket,manifest)
            SELECT @id,s.id,s.owner,b.lease_id,'pending',@site,@label,@items::jsonb,@client,@ticket,@manifest::jsonb
            FROM sessions s JOIN browser_leases b ON b.session_id=s.id
            WHERE s.id=@session AND s.owner=@owner AND b.lease_id=@lease AND b.phase='Running'
            ON CONFLICT DO NOTHING
            """);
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
            SELECT id,session_id,created_at,state,site,label,items FROM browser_uploads
            WHERE owner=@owner AND ((@session='' AND state='pending') OR session_id=@session)
            ORDER BY created_at DESC LIMIT 200
            """);
        cmd.Parameters.AddWithValue("owner", owner);
        cmd.Parameters.AddWithValue("session", session ?? "");
        var cards = new List<UploadCard>();
        await using var rows = await cmd.ExecuteReaderAsync(ct);
        while (await rows.ReadAsync(ct))
            cards.Add(new(rows.GetString(0), rows.GetString(1), rows.GetDateTime(2), rows.GetString(3),
                rows.GetString(4), rows.GetString(5), JsonSerializer.Deserialize<UploadItem[]>(rows.GetString(6))!));
        return cards;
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

    public async Task<string?> StatusAsync(SessionRecord session, string id, CancellationToken ct)
    {
        await ExpireAsync(session.Owner, ct);
        await using var cmd = db.CreateCommand("SELECT state FROM browser_uploads WHERE session_id=@session AND owner=@owner AND id=@id");
        Bind(cmd, session, id);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    public async Task CancelAsync(SessionRecord session, string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"""
            UPDATE browser_uploads SET state='cancelled', {Clear}
            WHERE session_id=@session AND owner=@owner AND id=@id AND state IN ('pending','approved')
            """);
        Bind(cmd, session, id);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<UploadTarget?> ClaimAsync(SessionRecord session, string id, string lease, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"""
            UPDATE browser_uploads u SET state='sending', sending_at=now()
            WHERE owner=@owner AND session_id=@session AND id=@id AND lease_id=@lease AND state='approved'
                AND created_at>now()-interval '30 minutes' AND {Live}
            RETURNING client_id,ticket,site,manifest
            """);
        Bind(cmd, session, id);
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
