using System.Text.Json;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

public static class SessionSecretGrants
{
    public static IReadOnlyList<StoredSessionSecretGrant> Parse(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return [];
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) return [];
            // Existing request grants were strings; migrating on write keeps their origin and
            // prevents old grants from silently becoming inheritable after an upgrade.
            return doc.RootElement.EnumerateArray().Select(e => e.ValueKind == JsonValueKind.String
                ? new StoredSessionSecretGrant(e.GetString()!, false, "requested")
                : e.Deserialize<StoredSessionSecretGrant>()!).Where(g => g is not null).ToList();
        }
        catch (JsonException) { return []; }
    }

    public static IReadOnlyList<string> Ids(string? json) => Parse(json).Select(g => g.SecretId).ToList();
    public static string Serialize(IEnumerable<StoredSessionSecretGrant> grants) => JsonSerializer.Serialize(grants);

    /// <summary>
    /// An answer to this session's own secret request, by its owner or a collaborator: a non-inheritable "requested"
    /// grant, and the secret added to the session's ceiling when it has one. Returns whether the
    /// record changed.
    /// </summary>
    /// <remarks>
    /// A ceiling keeps a restricted token or a spawning parent from handing a session more than
    /// it held itself. Every session an agent spawns has one, and a secret typed in to answer a
    /// request is new, so it was never inside it: before #330 the answer was refused with
    /// secret_not_allowed and no session started by another one could ever get what it asked
    /// for. Only the signed-in owner answers with a secret already stored; a collaborator can add
    /// nothing but the value they typed (#827). Either way it is this session and this secret alone;
    /// widening the ceiling by exactly that keeps every other limit where it was, and a session
    /// this one spawns later still gets at most what it holds.
    /// </remarks>
    /// <param name="answer">Names the answer, so that <see cref="WithdrawAnswer"/> can take back this one's part.</param>
    public static bool AnswerRequest(SessionRecord session, string secretId, string? answer = null)
    {
        var grants = Parse(session.SecretGrantIdsJson).ToList();
        var at = grants.FindIndex(g => g.SecretId == secretId);
        var before = at < 0 ? null : grants[at];
        var grant = before ?? new(secretId, false, "requested") { Answers = answer };
        // A grant that is there for another answer only would go with that one.
        if (answer is not null && grant.Answers is { } others && !others.Split(' ').Contains(answer))
            grant = grant with { Answers = $"{others} {answer}" };
        var ceiling = SessionSecretSelection.Parse(session.SecretCeilingJson);
        var widen = ceiling is not null && !ceiling.Contains(secretId);
        if (widen)
        {
            session.SecretCeilingJson = SessionSecretSelection.Serialize([.. ceiling!, secretId]);
            if (grant.Answers is not null) grant = grant with { WidenedCeiling = true };
        }
        if (grant == before) return widen;
        if (at < 0) grants.Add(grant); else grants[at] = grant;
        session.SecretGrantIdsJson = Serialize(grants);
        return true;
    }

    /// <summary>Undoes what <see cref="AnswerRequest"/> did for this answer, and nothing else: a grant that was there
    /// before, that the owner gave meanwhile, or that another answer needs stays.</summary>
    public static bool WithdrawAnswer(SessionRecord session, string secretId, string answer)
    {
        var grants = Parse(session.SecretGrantIdsJson).ToList();
        var at = grants.FindIndex(g => g.SecretId == secretId && g.Answers?.Split(' ').Contains(answer) == true);
        if (at < 0) return false;
        var grant = grants[at];
        var others = grant.Answers!.Split(' ').Where(a => a != answer).ToList();
        if (others.Count > 0) grants[at] = grant with { Answers = string.Join(' ', others) };
        else
        {
            grants.RemoveAt(at);
            if (grant.WidenedCeiling && SessionSecretSelection.Parse(session.SecretCeilingJson) is { } ceiling)
                session.SecretCeilingJson = SessionSecretSelection.Serialize([.. ceiling.Where(id => id != secretId)]);
        }
        session.SecretGrantIdsJson = Serialize(grants);
        return true;
    }
}
