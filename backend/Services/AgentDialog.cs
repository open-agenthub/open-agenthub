using System.Text.Json;
using AgentHub.Api.Models;

namespace AgentHub.Api.Services;

/// <summary>
/// What an agent CLI shows instead of its prompt while it waits for a person, as the session agent reports it on
/// the terminal connection (docs/chat-relay.md, "Replies to a dialog").
/// </summary>
public sealed record AgentDialog(string Reason, IReadOnlyList<AgentDialog.Question> Questions)
{
    /// <summary>One report of the pod. <paramref name="Guard"/> counts its questions; null is a pod from before 1.43,
    /// which writes whatever it gets.</summary>
    public sealed record Report(AgentDialog? Open, int? Guard, string? Launch = null, bool Idle = false);

    public sealed record Identity(string Launch, int Number);

    /// <summary>What the pod did with a guarded input. <paramref name="Draft"/>: somebody has used the prompt (#1210).</summary>
    public sealed record Answer(bool Accepted, bool Draft = false);

    public sealed record Question(bool MultiSelect, IReadOnlyList<string> Options);

    /// <summary>How a reply goes into the terminal. A choice is one key; an Enter after it would answer
    /// whatever the CLI shows next.</summary>
    public readonly record struct Keys(string Text, bool Enter);

    /// <summary>Whether <paramref name="agent"/> takes the number of an option as the answer to this dialog.</summary>
    public bool TakesNumber(AgentKind? agent) =>
        agent is AgentKind.Codex or AgentKind.OpenCode && Reason == "answer" && Questions is [{ MultiSelect: false, Options.Count: > 0 }];

    /// <summary>
    /// The keys that enter <paramref name="reply"/>, or null when it cannot be entered safely. Only what was seen to
    /// work with the real CLI is let through: other dialogs must be answered in the session.
    /// </summary>
    public static Keys? KeysFor(AgentKind? agent, AgentDialog? open, string reply)
    {
        if (open is null) return new(reply, true);
        // Its list has a field for free text: a text goes there, a number to its option.
        if (agent == AgentKind.Claude && open is { Reason: "answer", Questions: [{ MultiSelect: false }] }) return new(reply, true);
        if (!open.TakesNumber(agent)) return null;
        var options = open.Questions[0].Options;
        var text = reply.Trim();
        // An option can be called "2" and stand first. Then the reply names two of them.
        var named = Enumerable.Range(1, options.Count)
            .Where(number => text == number.ToString() || string.Equals(options[number - 1].Trim(), text, StringComparison.Ordinal)).ToList();
        return named is [<= 9 and var only] ? new(only.ToString(), false) : null;
    }

    /// <summary>Reads an activity frame into a <see cref="Report"/> and the pod's word on a guarded input into
    /// <paramref name="accepted"/>. False for everything else that comes over the connection.</summary>
    public static bool TryRead(ReadOnlySpan<byte> frame, out Report? report, out Answer? accepted)
    {
        (report, accepted) = (null, null);
        if (!frame.StartsWith("{\"type\":\"agenthub\""u8)) return false;
        try
        {
            var reader = new Utf8JsonReader(frame);
            using var json = JsonDocument.ParseValue(ref reader);
            var root = json.RootElement;
            if (Is(root, "subtype", "input")) accepted = new(root.GetProperty("accepted").GetBoolean(), Is(root, "reason", "person_typed"));
            if (!Is(root, "subtype", "activity")) return accepted is not null;
            int? guard = root.TryGetProperty("guard", out var number) ? number.GetInt32() : null;
            // An idle CLI can report unknown until its first turn. Only a ready prompt identifies that case.
            if (!Is(root, "state", "idle") && !Is(root, "state", "working") && !Is(root, "state", "waiting")
                && !(Is(root, "state", "unknown") && root.TryGetProperty("ready", out var ready) && ready.ValueKind == JsonValueKind.True))
            {
                report = new(new("unknown", []), guard);
                return true;
            }
            report = new(!Is(root, "state", "waiting") ? null : new(root.TryGetProperty("reason", out var reason) ? reason.GetString() ?? "" : "",
                root.TryGetProperty("questions", out var questions) && questions.ValueKind == JsonValueKind.Array
                    ? [.. questions.EnumerateArray().Select(Read)] : []), guard,
                root.TryGetProperty("launch", out var launch) ? launch.GetString() : null, Is(root, "state", "idle"));
            return true;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException or FormatException) { return false; }
    }

    private static bool Is(JsonElement json, string name, string value) =>
        json.TryGetProperty(name, out var found) && found.ValueKind == JsonValueKind.String && found.GetString() == value;

    private static Question Read(JsonElement question) =>
        new(question.GetProperty("multiSelect").GetBoolean(),
            [.. question.GetProperty("options").EnumerateArray().Select(option => option.GetProperty("label").GetString() ?? "")]);
}

/// <summary>The reply was not entered: the agent shows a dialog that it does not answer, or may show one, or its prompt
/// may hold a person's draft.</summary>
public sealed class AgentDialogOpenException(AgentDialogOpenException.Reply takes, bool firstWriteRefused = false) : Exception("The agent's open dialog cannot take this reply.")
{
    public enum Reply
    {
        /// <summary>Only the session can answer the dialog.</summary>
        None,
        /// <summary>The number of an option would have been taken.</summary>
        Number,
        /// <summary>The pod did not say whether a dialog is open.</summary>
        Unknown,
        /// <summary>No dialog: somebody has used the prompt and may have left a draft there.</summary>
        Draft
    }

    public bool FirstWriteRefused { get; } = firstWriteRefused;
    public Reply Takes { get; } = takes;
}
