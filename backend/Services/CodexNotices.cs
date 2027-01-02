using System.Text.Json;
using System.Text.RegularExpressions;

namespace AgentHub.Api.Services;

// What Codex records under role "user" without a person having written it as a message. Its native kind
// says so, never the text: a prompt with the same markup pasted into it has the kind "user.text".
public static partial class NativeTranscript
{
    // As 0.180.0 writes it. The output is free text and may hold any of these tags, so it ends at the last one.
    [GeneratedRegex(@"^<user_shell_command>\n<command>\n([\s\S]*?)\n</command>\n<result>\nExit code: (-?\d{1,10})\n(?:Duration: [^\n]*\n)?Output:\n([\s\S]*)\n</result>\n</user_shell_command>\s*$")]
    private static partial Regex CodexShell();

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
        if (CodexShell().Match(text) is not { Success: true } run) return Note("command", "Shell command", null, text, MaxToolChars);
        var command = run.Groups[1].Value.Trim();
        var line = OneLine(command);
        var output = run.Groups[3].Value;
        // Escape is recorded as code -1, which no command returns by itself.
        var end = run.Groups[2].Value switch { "0" => "", "-1" => " (stopped)", var code => $" (exit code {code})" };
        if (end == " (stopped)" && output.Trim() == "command aborted by user") output = "";
        // The line shows a command of several lines as one, and a long one cut.
        return Note("command", $"Shell: {line}{end}", null, line == command ? output : command + "\n\n" + output, MaxToolChars);
    }
}
