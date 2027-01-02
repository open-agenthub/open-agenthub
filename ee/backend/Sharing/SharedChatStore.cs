// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Npgsql;

namespace AgentHub.Api.Ee.Sharing;

public sealed record SharedTarget(string Session, string Owner, string Recipient, Guid Grant, Guid Link,
    string Chat, bool Introduced, string Platform, string? Address = null, string Source = SharedChatStore.FromShare, string? Project = null, Guid? QuestionId = null, string? DecisionId = null, bool Fallback = false);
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

    // Whether the person in `who` may write to the session in `session`, by the grants the access rule reads. In the
    // statement itself, because a group or a project can end between the rule's own answer and an UPDATE.
    private static string MayWrite(string session, string who) => $"""
        EXISTS (
            WITH RECURSIVE {SessionShareStore.AncestorChain}
            SELECT FROM chain JOIN session_shares g ON g.session_id = chain.id AND g.recipient_owner = @principal AND g.role = 'Collaborator'
            UNION ALL
            SELECT FROM chain JOIN ({SessionShareStore.GroupGrants}) g ON g.session_id = chain.id AND g.role = 'Collaborator'
            UNION ALL
            SELECT FROM chain JOIN ({SessionShareStore.ProjectGrants}) g ON g.project_id = chain.project AND g.owner = chain.owner AND g.role = 'Collaborator')
        """.Replace("@session", session).Replace("@principal", who).Replace("@maxDepth", $"{SessionDescent.MaxHops}");

    private static string MayWriteProject(string project, string who) =>
        $"EXISTS (SELECT FROM ({SessionShareStore.ProjectGrants.Replace("@principal", who)}) g WHERE g.project_id = {project} AND g.role = 'Collaborator')";

    private static string Direct(string session, string who) =>
        $"EXISTS (SELECT FROM session_shares x WHERE x.session_id = {session} AND x.recipient_owner = {who} AND x.role = 'Collaborator')";

    /// <summary>Who gets messages about a session, one row for each person. The choice for the session comes first, then a
    /// direct share (on until switched off), then the choice for the project. Every place that asks uses this text.
    /// A direct share keeps its own switch, because a hub of the version before reads and writes only that.</summary>
    internal static readonly string Subscriptions = $"""
        (SELECT s.id AS session_id, s.owner AS session_owner, x.recipient_owner, x.message_grant, x.introduced, '{FromShare}' AS source, NULL::text AS project
         FROM session_shares x JOIN sessions s ON s.id = x.session_id
         WHERE x.role = 'Collaborator' AND x.send_messages AND x.recipient_owner <> s.owner
           AND NOT EXISTS (SELECT FROM session_message_choices o WHERE o.session_id = s.id AND o.recipient_owner = x.recipient_owner AND NOT o.enabled)
         UNION ALL
         SELECT s.id, s.owner, o.recipient_owner, o.message_grant, true, '{FromSession}', NULL
         FROM session_message_choices o JOIN sessions s ON s.id = o.session_id
         WHERE o.enabled AND o.recipient_owner <> s.owner AND NOT {Direct("s.id", "o.recipient_owner")} AND {MayWrite("s.id", "o.recipient_owner")}
         UNION ALL
         SELECT s.id, s.owner, p.recipient_owner, p.message_grant, true, '{FromProject}', projects.name
         FROM project_message_choices p JOIN projects ON projects.id = p.project_id
         JOIN sessions s ON s.project_id = p.project_id AND s.owner = projects.owner
         WHERE p.enabled AND p.recipient_owner <> s.owner AND NOT {Direct("s.id", "p.recipient_owner")}
           AND NOT EXISTS (SELECT FROM session_message_choices o WHERE o.session_id = s.id AND o.recipient_owner = p.recipient_owner)
           AND {MayWriteProject("p.project_id", "p.recipient_owner")})
        """;

    public const string FromShare = "share", FromSession = "session", FromProject = "project";

    // Effective access (including the licence) still comes from the same resolver as an authenticated terminal connection.
    private string Targets => $"""
        SELECT d.session_id, d.session_owner, d.recipient_owner, d.message_grant, c.link_id, COALESCE(c.chat_id, ''),
               d.introduced AND EXISTS (SELECT FROM shared_chat_receipts r WHERE r.session_id = d.session_id
                   AND r.recipient_owner = d.recipient_owner AND r.platform = c.platform
                   AND (d.source = '{FromShare}' OR r.message_grant = d.message_grant)), c.platform, c.address, d.source, d.project
        FROM {Subscriptions} d
        JOIN app_users u ON u.owner = d.recipient_owner
        CROSS JOIN {Chats(_managed)}
        WHERE d.session_id = $1 AND d.session_owner = $2
        """;

    /// <param name="everything">False for a question, a decision or a failure, which a switched-on project sends too.</param>
    public async Task<List<SharedTarget>> CandidatesAsync(string session, string owner, CancellationToken ct, bool everything = false)
    {
        await ForgetAsync(session, null, ct);
        await using var cmd = _db.CreateCommand(Targets + (everything ? $" AND d.source <> '{FromProject}'" : ""));
        cmd.Parameters.AddWithValue(session);
        cmd.Parameters.AddWithValue(owner);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var result = new List<SharedTarget>();
        while (await reader.ReadAsync(ct)) result.Add(Read(reader));
        return result;
    }

    /// <summary>Deletes the choices of people who may not write any more, so that coming back does not revive them. It
    /// reads the grants itself: a missing licence, or groups that only went stale while the identity provider did not
    /// answer, are no such end. A choice against messages stays: it can do no harm, and is still what the person wants.</summary>
    private async Task ForgetAsync(string session, string? recipient, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            WITH gone AS (
                DELETE FROM session_message_choices o WHERE o.session_id = $1 AND o.enabled AND ($2 IS NULL OR o.recipient_owner = $2)
                  AND NOT {MayWrite("o.session_id", "o.recipient_owner")}
                  AND NOT EXISTS (SELECT FROM user_groups_expired e WHERE e.owner = o.recipient_owner))
            DELETE FROM project_message_choices p WHERE p.project_id = (SELECT project_id FROM sessions WHERE id = $1)
              AND p.enabled AND ($2 IS NULL OR p.recipient_owner = $2)
              AND NOT {MayWriteProject("p.project_id", "p.recipient_owner")}
              AND NOT EXISTS (SELECT FROM user_groups_expired e WHERE e.owner = p.recipient_owner)
            """);
        cmd.Parameters.AddWithValue(session);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)recipient ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private static SharedTarget Read(NpgsqlDataReader r) => new(r.GetString(0), r.GetString(1),
        r.GetString(2), r.GetGuid(3), r.GetGuid(4), r.GetString(5), r.GetBoolean(6), r.GetString(7),
        r.IsDBNull(8) ? null : r.GetString(8), r.GetString(9), r.IsDBNull(10) ? null : r.GetString(10));

    private async Task<bool> WriterAsync(string recipient, string id, string owner, CancellationToken ct) =>
        await access.ResolveUserAsync(recipient, id, ct) is { } current && current.Session.Owner == owner &&
        owner != recipient && SessionAccessRules.CanWriteTerminal(current.Level);

    public async Task<bool> CurrentAsync(SharedTarget t, CancellationToken ct) => await FindAsync(t, ct) is not null;

    /// <summary>The same person, grant and chat as they are now, or null when one of them ended.</summary>
    public async Task<SharedTarget?> FindAsync(SharedTarget t, CancellationToken ct)
    {
        if (await WriterAsync(t.Recipient, t.Session, t.Owner, ct))
        {
            await using var cmd = _db.CreateCommand(Targets + " AND d.recipient_owner=$3 AND d.message_grant=$4 AND " + SameChat);
            Bind(cmd, t);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            if (await reader.ReadAsync(ct)) return Read(reader);
        }
        await ForgetAsync(t.Session, t.Recipient, ct);
        return null;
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
        // Switching off invalidates outstanding buttons even if messages are later enabled again, also when the session
        // then follows its project again: the copies lose the grant they were sent under. Switched on alone, a session of
        // a switched-on project keeps it, so an open question can still be answered.
        await using var cmd = _db.CreateCommand($"""
            WITH now AS (
                SELECT d.message_grant, d.source FROM {Subscriptions} d WHERE d.session_id=$1 AND d.recipient_owner=$2
            ), chosen AS (
                INSERT INTO session_message_choices AS o (session_id, recipient_owner, enabled, message_grant)
                SELECT s.id, $2, $3, COALESCE((SELECT message_grant FROM now WHERE $3 AND source='{FromProject}'), gen_random_uuid())
                FROM sessions s WHERE s.id=$1 AND s.owner=$4 AND ($5 IS NULL OR EXISTS (SELECT FROM now WHERE message_grant=$5))
                ON CONFLICT (session_id, recipient_owner) DO UPDATE SET enabled=$3,
                    message_grant=CASE WHEN $3 AND o.enabled THEN o.message_grant ELSE gen_random_uuid() END
                RETURNING 1
            ), direct AS (
                UPDATE session_shares d SET send_messages=$3,
                    message_grant=CASE WHEN $3 THEN message_grant ELSE gen_random_uuid() END
                WHERE d.session_id=$1 AND d.recipient_owner=$2 AND d.role='Collaborator' AND EXISTS (SELECT FROM chosen)
            ), ended AS (
                UPDATE shared_chat_receipts r SET message_grant=gen_random_uuid()
                WHERE NOT $3 AND r.session_id=$1 AND r.recipient_owner=$2 AND EXISTS (SELECT FROM chosen)
            )
            SELECT count(*) FROM chosen
            """);
        cmd.Parameters.AddWithValue(session);
        cmd.Parameters.AddWithValue(recipient);
        cmd.Parameters.AddWithValue(enabled);
        cmd.Parameters.AddWithValue(current.Session.Owner);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Uuid, (object?)expected?.Grant ?? DBNull.Value);
        return await cmd.ExecuteScalarAsync(ct) is 1L;
    }

    /// <summary>Lets the session follow its project again.</summary>
    public async Task ResetAsync(string recipient, string session, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand("DELETE FROM session_message_choices WHERE session_id=$1 AND recipient_owner=$2");
        cmd.Parameters.AddWithValue(session);
        cmd.Parameters.AddWithValue(recipient);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>The projects of other people this person may write to, also those without a session yet.</summary>
    public async Task<IReadOnlyList<SharedProjectMessages>> ProjectsAsync(string recipient, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT DISTINCT g.project_id, g.name, g.owner, COALESCE(p.enabled, false)
            FROM ({SessionShareStore.ProjectGrants}) g
            LEFT JOIN project_message_choices p ON p.project_id = g.project_id AND p.recipient_owner = @principal
            WHERE g.role = 'Collaborator' AND g.owner <> @principal ORDER BY g.name, g.project_id
            """);
        cmd.Parameters.AddWithValue("principal", recipient);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var projects = new List<SharedProjectMessages>();
        while (await reader.ReadAsync(ct)) projects.Add(new(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetBoolean(3)));
        return projects;
    }

    public async Task<bool> SetProjectAsync(string recipient, string project, bool enabled, CancellationToken ct)
    {
        await using var cmd = _db.CreateCommand($"""
            INSERT INTO project_message_choices AS p (project_id, recipient_owner, enabled)
            SELECT id, @principal, @enabled FROM projects WHERE id = @project AND owner <> @principal AND {MayWriteProject("projects.id", "@principal")}
            ON CONFLICT (project_id, recipient_owner) DO UPDATE SET enabled = @enabled,
                message_grant = CASE WHEN @enabled THEN p.message_grant ELSE gen_random_uuid() END
            """);
        cmd.Parameters.AddWithValue("principal", recipient);
        cmd.Parameters.AddWithValue("project", project);
        cmd.Parameters.AddWithValue("enabled", enabled);
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }

    public async Task RecordAsync(SharedTarget t, string message, string? decision, CancellationToken ct, Guid? question = null)
    {
        // Revocation during the network call must not attach a delivery to a later grant.
        await using var cmd = _db.CreateCommand($"""
            WITH sent AS (
                SELECT d.session_id FROM {Subscriptions} d JOIN app_users u ON u.owner=d.recipient_owner CROSS JOIN {Chats(_managed)}
                WHERE d.session_id=$1 AND d.session_owner=$2 AND d.recipient_owner=$3 AND d.message_grant=$4 AND {SameChat}
            ), introduced AS (
                UPDATE session_shares d SET introduced=true
                WHERE d.session_id=$1 AND d.recipient_owner=$3 AND d.message_grant=$4 AND EXISTS (SELECT FROM sent)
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
            JOIN {Subscriptions} d USING(session_id, session_owner, recipient_owner, message_grant)
            JOIN app_users u ON u.owner=r.recipient_owner
            {Linked(managed)}
            WHERE r.decision_id=decision_requests.id AND r.session_id=decision_requests.session_id
              AND r.session_owner=decision_requests.owner AND r.recipient_owner=@by
              AND r.chat_id=@chat AND r.message_id=@message)
        """;

    // For a receipt `r`: its person still has the chat it was sent to.
    private static string Linked(bool managed) =>
        $"JOIN {Chats(managed)} ON c.platform=r.platform AND c.link_id=r.link_id AND (c.chat_id IS NULL OR c.chat_id=r.chat_id)";

    public async Task<List<SharedReceipt>> ReceiptsAsync(string? decision, string? chat, string? message, CancellationToken ct, Guid? question = null)
    {
        await using var cmd = _db.CreateCommand($"""
            SELECT session_id, session_owner, recipient_owner, message_grant, link_id, chat_id, true, platform, NULL, '{FromShare}', NULL, message_id, decision_id, question_id
            FROM shared_chat_receipts WHERE decision_id=$1 OR (chat_id=$2 AND message_id=$3) OR question_id=$4
            """);
        foreach (var value in new[] { decision, chat, message })
            cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Text, (object?)value ?? DBNull.Value);
        cmd.Parameters.AddWithValue(NpgsqlTypes.NpgsqlDbType.Uuid, (object?)question ?? DBNull.Value);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var result = new List<SharedReceipt>();
        while (await reader.ReadAsync(ct)) result.Add(new(Read(reader), reader.GetString(11), reader[12] as string, reader[13] as Guid?));
        return result;
    }
}
