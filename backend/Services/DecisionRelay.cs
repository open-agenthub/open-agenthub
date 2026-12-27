using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

/// <summary>
/// The button payload of a decision prompt in a chat relay: <c>dec:&lt;option index&gt;:&lt;id&gt;</c>
/// for an option, <c>dec:text:&lt;id&gt;</c> for "type an answer". Short enough for Telegram's
/// 64-byte callback data. Every relay (Telegram, Slack, and Teams later, #99) encodes and parses
/// it here, so a crafted payload is refused the same way everywhere.
/// </summary>
public static class DecisionAction
{
    public static string Option(int index, string id) => $"dec:{index}:{id}";
    public static string Text(string id) => $"dec:text:{id}";

    public static bool TryParse(string? value, out int? option, out string id)
    {
        option = null; id = "";
        if (string.IsNullOrEmpty(value)) return false;
        var p = value.Split(':');
        if (p.Length != 3 || p[0] != "dec" || p[2].Length is 0 or > 64) return false;
        id = p[2];
        if (p[1] == "text") return true;
        // An index only: the answer text is the request's own option, never the payload's.
        if (!int.TryParse(p[1], System.Globalization.NumberStyles.None, null, out var index)
            || index >= DecisionRequestService.MaxOptions) return false;
        option = index;
        return true;
    }
}

/// <summary>
/// What a relay posts for a decision request, as plain lines each platform formats itself. The
/// question and options are the agent's text, already cleaned to single lines by
/// <see cref="DecisionRequestService"/>; the context keeps its line breaks and is capped here, the
/// way a relay caps the agent's other messages.
/// </summary>
public static class DecisionRelayText
{
    public const int MaxContext = 1200;

    public static string Urgency(DecisionRequest r) => r.Urgency == DecisionUrgency.High ? "urgent " : "";

    public static string? Context(DecisionRequest r) => r.Context is null ? null
        : r.Context.Length <= MaxContext ? r.Context : r.Context[..MaxContext] + " …";

    public static string? Hint(DecisionRequest r, string howToType) => r.AllowText ? howToType : null;

    /// <summary>What a relay tells a person whose answer was refused.</summary>
    public static string Refused(string code) => code switch
    {
        "decision_closed" => "This request was already answered, withdrawn or expired.",
        "decision_not_allowed" or "not_found" => "Your account cannot decide for this session.",
        "option_required" => "The agent accepts only the listed options here. Please use the buttons.",
        "answer_too_long" => $"Your answer is too long (at most {DecisionRequestService.MaxText} characters). Nothing was sent.",
        _ => $"The answer was not accepted ({code})."
    };

    /// <summary>The line a closed request is replaced with, wherever it was posted.</summary>
    public static string Closed(DecisionRequest r) => r.Status switch
    {
        DecisionRequest.Answered => $"✅ {(r.AnswerOption is null ? "Answered in their own words" : "Decided")}: {Answer(r)} — by {r.AnsweredBy} via {Via(r.AnsweredVia)}",
        DecisionRequest.Expired => "⏰ Expired: nobody answered before the deadline.",
        DecisionRequest.Cancelled => "↩️ Withdrawn by the agent.",
        _ => ""
    };

    // A typed answer can be as long as a whole message; the edit that closes the prompt has to fit
    // into one together with the question, or the platform refuses it and the buttons stay.
    private static string? Answer(DecisionRequest r) => r.Answer is not { Length: > MaxContext } ? r.Answer : r.Answer[..MaxContext] + " …";

    private static string Via(string? via) => via switch
    {
        "web" => "the web app",
        null or "" => "AgentHub",
        _ => char.ToUpperInvariant(via[0]) + via[1..]
    };
}
