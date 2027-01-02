using System.Globalization;
using System.Text.Json;

namespace AgentHub.Api.Services;

// What Codex records under role "user" without a person having written it as a message. Its native kind
// says so, never the text: a prompt with the same markup pasted into it has the kind "user.text".
public static partial class NativeTranscript
{
    private const string ShellStart = "<user_shell_command>\n<command>\n", ShellMiddle = "\n</command>\n<result>\nExit code: ",
        ShellOutput = "Output:\n", ShellEnd = "\n</result>\n</user_shell_command>";

    /// <summary>
    /// The parts of a shell line as 0.180.0 writes it. Plain searches, each once over the text: the output may
    /// hold any of these tags, so it ends at the last one, and a pattern tried every pair of them.
    /// </summary>
    private static (string Command, int Code, string Output)? CodexShell(string text)
    {
        text = text.TrimEnd();
        if (!text.StartsWith(ShellStart, StringComparison.Ordinal) || !text.EndsWith(ShellEnd, StringComparison.Ordinal)) return null;
        var middle = text.IndexOf(ShellMiddle, ShellStart.Length, StringComparison.Ordinal);
        if (middle < 0) return null;
        var line = middle + ShellMiddle.Length;
        var next = text.IndexOf('\n', line) + 1;
        if (next == 0 || !int.TryParse(text.AsSpan(line, next - 1 - line), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var code)) return null;
        if (string.CompareOrdinal(text, next, "Duration: ", 0, "Duration: ".Length) == 0) next = text.IndexOf('\n', next) + 1;
        var start = next + ShellOutput.Length;
        var end = text.Length - ShellEnd.Length;
        if (next == 0 || start > end || string.CompareOrdinal(text, next, ShellOutput, 0, ShellOutput.Length) != 0) return null;
        return (text[ShellStart.Length..middle], code, text[start..end]);
    }

    /// <summary>
    /// The note the Workspace shows for a hidden Codex message, or null where it stays hidden: startup context and
    /// the text of a skill are for the model. Only for one <see cref="CodexContext"/> has recognised.
    /// </summary>
    private static WorkspaceView? CodexView(JsonElement payload, string text)
    {
        // Older versions name no kinds. Then only the text could tell, and people paste such text.
        if (!payload.TryGetProperty("internal_chat_message_metadata_passthrough", out var metadata) ||
            metadata.ValueKind != JsonValueKind.Object || !metadata.TryGetProperty("content_item_kinds", out var kinds) ||
            kinds.ValueKind != JsonValueKind.Array || kinds.GetArrayLength() != 1) return null;
        return kinds[0].GetString() switch
        {
            // Codex's own words here tell the model what may still be running; the person pressed the key.
            "generic.turn_aborted" => new("note", "Turn stopped", new("turn", "stopped")),
            "shell.user_command" => CodexShellView(text),
            _ => null
        };
    }

    private static WorkspaceView CodexShellView(string text)
    {
        if (CodexShell(text) is not { } run) return Note("command", "Shell command", null, text, MaxToolChars);
        var command = run.Command.Trim();
        var line = OneLine(command);
        var output = run.Output;
        // Escape is recorded as code -1, which no command returns by itself.
        var end = run.Code switch { 0 => "", -1 => " (stopped)", var code => $" (exit code {code})" };
        if (end == " (stopped)" && output.Trim() == "command aborted by user") output = "";
        // The line shows a command of several lines as one, and a long one cut.
        return Note("command", $"Shell: {line}{end}", null, line == command ? output : command + "\n\n" + output, MaxToolChars);
    }
}
