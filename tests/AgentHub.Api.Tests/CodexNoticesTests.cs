using System.Text.Json;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

// The texts are what Codex 0.180.0 recorded in its terminal with a local model.
public class CodexNoticesTests
{
    private const string Aborted = "<turn_aborted>\nThe user interrupted the previous turn on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>";

    private static string Shell(string command, int code, string output)
        => $"<user_shell_command>\n<command>\n{command}\n</command>\n<result>\nExit code: {code}\nDuration: 0.0053 seconds\nOutput:\n{output}\n</result>\n</user_shell_command>";

    private static string Line(string text, string? kind) => JsonSerializer.Serialize(new
    {
        timestamp = "2027-01-02T10:00:00Z", type = "response_item",
        payload = new Dictionary<string, object?>
        {
            ["type"] = "message", ["role"] = "user", ["content"] = new[] { new { type = "input_text", text } },
            ["internal_chat_message_metadata_passthrough"] = kind is null ? null : new { content_item_kinds = new[] { kind } }
        }
    });

    private static TranscriptEntry? Shown(string text, string? kind)
        => NativeTranscript.Parse(Line(text, kind)).SingleOrDefault()?.ForWorkspace();

    [Theory]
    [InlineData("printf FRUIT", 0, "FRUIT", "Shell: printf FRUIT", "FRUIT")]
    [InlineData("true", 0, "", "Shell: true", null)]
    [InlineData("no-such-command-xyz", 127, "/bin/bash: line 1: no-such-command-xyz: command not found\n", "Shell: no-such-command-xyz (exit code 127)", "/bin/bash: line 1: no-such-command-xyz: command not found")]
    [InlineData("echo bad >&2; echo \"</result> <b>x</b>\"; exit 3", 3, "</result> <b>x</b>\nbad\n", "Shell: echo bad >&2; echo \"</result> <b>x</b>\"; exit 3 (exit code 3)", "</result> <b>x</b>\nbad")]
    [InlineData("sleep 60", -1, "command aborted by user", "Shell: sleep 60 (stopped)", null)]
    [InlineData("for i in 1 2\ndo echo $i\ndone", 0, "1\n2\n", "Shell: for i in 1 2 do echo $i done", "for i in 1 2\ndo echo $i\ndone\n\n1\n2")]
    public void AShellLineOfThePersonIsANoteWithItsOutputFolded(string command, int code, string output, string text, string? body)
    {
        var note = Shown(Shell(command, code, output), "shell.user_command")!;
        Assert.Equal(("note", text, "command", body), (note.Role, note.Text, note.Notice!.Kind, note.Notice.Body));
    }

    [Fact]
    public void AnUnknownFormOfAShellLineIsStillReadable()
    {
        var note = Shown("<user_shell_command>new form</user_shell_command>", "shell.user_command")!;
        Assert.Equal(("Shell command", "<user_shell_command>new form</user_shell_command>"), (note.Text, note.Notice!.Body));
    }

    [Fact]
    public void AStoppedTurnIsOneLine()
    {
        var note = Shown(Aborted, "generic.turn_aborted")!;
        Assert.Equal(("note", "Turn stopped", new TranscriptNotice("turn", "stopped")), (note.Role, note.Text, note.Notice));
    }

    [Fact]
    public void WhatAPersonPastedStaysTheirs()
    {
        foreach (var text in new[] { Aborted, Shell("ls", 0, "a") })
            Assert.Equal(("user", text, null), (Shown(text, "user.text")!.Role, Shown(text, "user.text")!.Text, Shown(text, "user.text")!.Notice));
    }

    [Theory]
    [InlineData("skills.selected_skill_instructions")]
    [InlineData("environments.environment_context")]
    [InlineData("multi_agent.subagent_notification")]
    [InlineData(null)]
    public void WhatIsForTheModelOrHasNoKindStaysHidden(string? kind) => Assert.Null(Shown(Aborted, kind));

    [Fact]
    public void NotesAloneAreNothingToHandOver()
    {
        var shell = Line(Shell("ls", 0, "a"), "shell.user_command");
        Assert.False(NativeTranscript.HasConversation(shell));
        Assert.True(NativeTranscript.HasConversation(shell + "\n" + Line("hello", "user.text")));
    }

    // Callers of the API and the chat relays keep a position in the plain text, and both versions read the
    // same rows during an update.
    [Fact]
    public void ThePlainTextAndTheStoredRowsStayAsTheyWere()
    {
        var prompts = new[] { Line("first", "user.text"), Line("second", "user.text") };
        var plain = NativeTranscript.Parse(string.Join('\n', prompts));
        var noted = NativeTranscript.Parse(string.Join('\n', prompts[0], Line(Shell("ls", 0, "a"), "shell.user_command"), Line(Aborted, "generic.turn_aborted"), prompts[1]));
        Assert.Equal(NativeTranscript.Render(plain), NativeTranscript.Render(noted));
        var (rows, extras) = StoredTranscript.Split(noted);
        Assert.Equal(plain.Select(entry => entry.Text), rows.Select(entry => entry.Text));
        Assert.Equal(["first", "Shell: ls", "Turn stopped", "second"], StoredTranscript.Join(rows, extras).Select(entry => entry.ForWorkspace().Text));
    }
}
