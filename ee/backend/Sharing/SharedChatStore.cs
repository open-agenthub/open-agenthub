// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Persistence;
using Npgsql;

namespace AgentHub.Api.Ee.Sharing;

public sealed record SharedTarget(string Session, string Owner, string Recipient, Guid Grant, Guid Link,
    string Chat, bool Introduced, string Platform, string? Address = null);
public sealed record SharedReceipt(SharedTarget Target, string Message, string? Decision, Guid? Question = null);

public sealed partial class SharedChatStore(IConfiguration configuration, ISessionAccessService access)
{
    private readonly NpgsqlDataSource _db = PostgresDataSources.Shared(configuration);
    private readonly bool _managed = EmailsManaged(configuration);

    internal static bool EmailsManaged(IConfiguration configuration) => configuration.GetValue("Oidc:EmailsManaged", false);

    // Where the person in the app_users row `u` can get copies now. A receipt keeps link_id, so it ends with the link:
    // in Telegram with the connected chat, in Slack with the address, in Signal with the number. Slack's conversation is not stored with the
    // person; the chat is asked for it by the address (SharedSlackChat).
    private static string Chats(bool managed) => $"""
        LATERAL (
            SELECT 'telegram' AS platform, u.telegram_link_id AS link_id, u.telegram_chat_id AS chat_id, NULL AS address
            WHERE u.telegram_enabled AND NOT u.telegram_forum AND u.telegram_chat_id ~ '^[1-9][0-9]*$'
            UNION ALL
            SELECT 'slack', left(encode(sha256(convert_to(lower(u.email), 'UTF8')), 'hex'), 32)::uuid, NULL, u.email
            WHERE u.slack_enabled AND {UserDirectory.OwnAddressSql("u", managed)}
            UNION ALL
            SELECT 'signal', left(encode(sha256(convert_to(u.signal_number, 'UTF8')), 'hex'), 32)::uuid, u.signal_number, NULL
            WHERE u.signal_enabled AND u.signal_verified AND u.signal_number IS NOT NULL
        ) c
        """;

    // Direct grants select subscribers. Effective access (including the licence)
    // still comes from the same resolver as an authenticated terminal connection.
    private string Targets => $"""
        SELECT d.session_id, s.owner, d.recipient_owner, d.message_grant, c.link_id, COALESCE(c.chat_id, ''),
               d.introduced AND EXISTS (SELECT FROM shared_chat_receipts r WHERE r.session_id = d.session_id
                   AND r.recipient_owner = d.recipient_owner AND r.platform = c.platform), c.platform, c.address
        FROM session_shares d
        JOIN sessions s ON s.id = d.session_id
        JOIN app_users u ON u.owner = d.recipient_owner
        CROSS JOIN {Chats(_managed)}
        WHERE d.session_id = $1 AND s.owner = $2 AND d.recipient_owner <> s.owner
          AND d.role = 'Collaborator' AND d.send_messages
        """;

    public async Task<List<SharedTarget>> CandidatesAsync(string session, string owner, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand(Targets);
        cmd.Parameters.AddWithValue(session);
        cmd.Parameters.AddWithValue(owner);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var result = new List<SharedTarget>();
        while (await reader.ReadAsync(ct)) result.Add(Read(reader));
        return result;
    }

    private static SharedTarget Read(NpgsqlDataReader r) => new(r.GetString(0), r.GetString(1),
        r.GetString(2), r.GetGuid(3), r.GetGuid(4), r.GetString(5), r.GetBoolean(6), r.GetString(7),
        r.IsDBNull(8) ? null : r.GetString(8));

    private async Task<bool> WriterAsync(string recipient, string id, string owner, CancellationToken ct) =>
        await access.ResolveUserAsync(recipient, id, ct) is { } current && current.Session.Owner == owner &&
        owner != recipient && SessionAccessRules.CanWriteTerminal(current.Level);

    public async Task<bool> CurrentAsync(SharedTarget t, CancellationToken ct) => await FindAsync(t, ct) is not null;

    /// <summary>The same person, grant and chat as they are now, or null when one of them ended.</summary>
    public async Task<SharedTarget?> FindAsync(SharedTarget t, CancellationToken ct)
    {
        if (!await WriterAsync(t.Recipient, t.Session, t.Owner, ct)) return null;
        await using var cmd = _db.CreateCommand(Targets + " AND d.recipient_owner=$3 AND d.message_grant=$4 AND " + SameChat);
        Bind(cmd, t);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? Read(reader) : null;
    }

    private const string SameChat = "c.platform=$7 AND c.link_id=$5 AND (c.chat_id IS NULL OR c.chat_id=$6)";

    private static void Bind(NpgsqlCommand cmd, SharedTarget t)
    {
        cmd.Parameters.AddWithValue(t.Session);
        cmd.Parameters.AddWithValue(t.Owner);
        cmd.Parameters.AddWithValue(t.Recipient);
        cmd.Parameters.AddWithValue(t.Grant);
        cmd.Parameters.AddWithValue(t.Link);
        cmd.Parameters.AddWithValue(t.Chat);
        cmd.Parameters.AddWithValue(t.Platform);
    }

    public async Task<bool> SetAsync(string recipient, string session, bool enabled, CancellationToken ct, SharedTarget? expected = null)
    {
        if (await access.ResolveUserAsync(recipient, session, ct) is not { } current ||
            current.Session.Owner == recipient || !SessionAccessRules.CanWriteTerminal(current.Level)) return false;
        if (expected is not null && !await CurrentAsync(expected, ct)) return false;
        // Switching off invalidates outstanding buttons even if messages are later enabled again.
        await using var cmd = _db.CreateCommand("""
            UPDATE session_shares d SET send_messages=$3,
                message_grant=CASE WHEN $3 THEN message_grant ELSE gen_random_uuid() END
            FROM sessions s WHERE s.id=d.session_id AND s.owner=$4 AND d.session_id=$1
              AND d.recipient_owner=$2 AND role='Collaborator' AND ($5 IS NULL OR message_grant=$5)
            """);
        cmd.Parameters.AddWithValue(session);
        cmd.Parameters.AddWithValue(recipient);
        cmd.Parameters.AddWithValue(enabled);
        cmd.Parameters.AddWithValue(current.Session.Owner);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Uuid, (object?)expected?.Grant ?? DBNull.Value);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    public async Task RecordAsync(SharedTarget t, string message, string? decision, CancellationToken ct, Guid? question = null)
    {
        // Revocation during the network call must not attach a delivery to a later grant.
        await using var cmd = _db.CreateCommand($"""
            WITH sent AS (
                UPDATE session_shares d SET introduced=true FROM sessions s, app_users u CROSS JOIN {Chats(_managed)}
                WHERE s.id=d.session_id AND s.owner=$2 AND d.session_id=$1 AND d.recipient_owner=$3
                  AND d.message_grant=$4 AND u.owner=$3 AND {SameChat}
                RETURNING d.session_id
            ), delivered AS (
                INSERT INTO shared_chat_receipts(session_id,session_owner,recipient_owner,message_grant,link_id,chat_id,platform,message_id,decision_id,question_id)
                SELECT session_id,$2,$3,$4,$5,$6,$7,$8,$9,$10 FROM sent ON CONFLICT DO NOTHING
                RETURNING question_id
            )
            UPDATE shared_questions SET copied=true WHERE id IN (SELECT question_id FROM delivered)
            """);
        Bind(cmd, t);
        cmd.Parameters.AddWithValue(message);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)decision ?? DBNull.Value);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Uuid, (object?)question ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>True for the first caller who tells this person in this chat what became of the question.</summary>
    public async Task<bool> TellAsync(SharedReceipt copy, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("""
            UPDATE shared_chat_receipts r SET told=true
            WHERE r.chat_id=$1 AND r.platform=$2 AND (r.decision_id=$3 OR r.question_id=$4) AND NOT r.told
              AND NOT EXISTS (SELECT FROM shared_chat_receipts t WHERE t.chat_id=$1 AND t.platform=$2
                  AND (t.decision_id=$3 OR t.question_id=$4) AND t.told)
            """);
        cmd.Parameters.AddWithValue(copy.Target.Chat);
        cmd.Parameters.AddWithValue(copy.Target.Platform);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)copy.Decision ?? DBNull.Value);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Uuid, (object?)copy.Question ?? DBNull.Value);
        return await cmd.ExecuteNonQueryAsync(ct) > 0;
    }

    // A grant can change after the service's access check. Test the actual delivery
    // in the same statement that elects the first answer across replicas.
    internal static string AnswerCondition(bool managed) => $"""
        AND EXISTS (
            SELECT FROM shared_chat_receipts r
            JOIN session_shares d USING(session_id, recipient_owner, message_grant)
            JOIN app_users u ON u.owner=d.recipient_owner
            {Linked(managed)}
            JOIN sessions s ON s.id=r.session_id AND s.owner=r.session_owner
            WHERE r.decision_id=decision_requests.id AND r.session_id=decision_requests.session_id
              AND r.session_owner=decision_requests.owner AND r.recipient_owner=@by
              AND r.chat_id=@chat AND r.message_id=@message
              AND d.role='Collaborator' AND d.send_messages)
        """;

    // For a receipt `r`: its person still has the chat it was sent to.
    private static string Linked(bool managed) =>
        $"JOIN {Chats(managed)} ON c.platform=r.platform AND c.link_id=r.link_id AND (c.chat_id IS NULL OR c.chat_id=r.chat_id)";

    public async Task<List<SharedReceipt>> ReceiptsAsync(string? decision, string? chat, string? message, CancellationToken ct, Guid? question = null)
    {
        await using var cmd = _db.CreateCommand("""
            SELECT session_id, session_owner, recipient_owner, message_grant, link_id, chat_id, true, platform, NULL, message_id, decision_id, question_id
            FROM shared_chat_receipts WHERE decision_id=$1 OR (chat_id=$2 AND message_id=$3) OR question_id=$4
            """);
        foreach (var value in new[] { decision, chat, message })
            cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)value ?? DBNull.Value);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Uuid, (object?)question ?? DBNull.Value);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var result = new List<SharedReceipt>();
        while (await reader.ReadAsync(ct)) result.Add(new(Read(reader), reader.GetString(9), reader[10] as string, reader[11] as Guid?));
        return result;
    }
}
