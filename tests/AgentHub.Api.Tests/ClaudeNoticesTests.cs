using System.Text.Json;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>What Claude Code writes into a conversation itself (#1000).</summary>
public class ClaudeNoticesTests
{
    // Written by the pinned CLI, 2.1.358: tests/ClaudeOwnMessagesProof.
    private static readonly string Recorded = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "claude-own-messages.jsonl"));

    private static TranscriptEntry[] Parse(object line) => [.. NativeTranscript.Parse(JsonSerializer.Serialize(line))];

    private static object User(string content, string? origin = null, string? source = null) => new
    {
        type = "user", isSidechain = false, message = new { role = "user", content }, origin = origin is null ? null : new { kind = origin }, promptSource = source
    };

    private static object Task(string content) => User(content, "task-notification", "system");

    [Fact]
    public void ARecordedSessionShowsTheCliMessagesAsNotes()
    {
        var notes = NativeTranscript.Parse(Recorded).Where(entry => entry.Role == "note").ToList();

        Assert.Equal(
        [
            ("task", "finished", "Background task finished: Build <the> \"page\" & more"),
            ("task", "failed", "Background task failed: Run the checks (exit code 3)"),
            ("task", "finished", "Monitor finished: Wait for the build"),
            ("task", "finished", "Background task finished: Finish during a turn"),
            (null, null, "Model switched to Sonnet 5.5"),
            ("command", null, "Command: /context"),
            ("output", null, "Command output: Context usage"),
            ("command", null, "Shell: echo from the shell line"),
            ("output", null, "Command output: from the shell line"),
            ("scheduled", null, "Scheduled prompt"),
            ("compaction", null, "Earlier conversation was summarised"),
            ("command", null, "Command: /compact"),
            ("output", null, "Command output: Compacted (ctrl+o to see full summary)"),
        ], notes.Select(entry => (entry.Notice?.Kind, entry.Notice?.State, entry.Text)));
        Assert.All(notes, entry => Assert.NotNull(entry.At));
        Assert.StartsWith("ready\n\nMonitor \"Wait for the build\" stream ended\nTask: ", notes[2].Notice!.Body);
        Assert.Equal("Scheduled hello", notes[9].Notice!.Body);
        Assert.StartsWith("This session is being continued from a previous conversation", notes[10].Notice!.Body);
        Assert.DoesNotContain(notes, entry => (entry.Text + entry.Notice?.Body).Contains('\u001b'));
    }

    [Fact]
    public void ARecordedSessionKeepsThePersonsWords()
    {
        var typed = NativeTranscript.Parse(Recorded).Where(entry => entry.Role == "user" && !entry.Text.StartsWith("DO ")).Select(entry => entry.Text);

        Assert.Equal(["Hello", "/say-it hello there",
            "<task-notification>\n<task-id>pasted</task-id>\n<status>completed</status>\n<summary>Pasted by a person</summary>\n</task-notification>",
            "And after the compaction?"], typed);
    }

    [Fact]
    public void ReadersOfPlainTextGetTheRecordedTextUnderNote()
    {
        var text = NativeTranscript.Render(NativeTranscript.Parse(Recorded));

        Assert.Contains("## Note\nThis session is being continued from a previous conversation", text);
        Assert.Contains("<status>failed</status>", text);
        // Only the one the person pasted is under their name.
        Assert.Equal("pasted", Assert.Single(text.Split("## User\n<task-notification>\n<task-id>").Skip(1))[..6]);
    }

    // Callers of the remote API and the MCP tools keep a character position between two polls. The
    // file is what release 1.41 printed for the same recording.
    [Fact]
    public void APositionFromBeforeTheUpdateNeverSkipsText()
    {
        var before = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "claude-own-messages.1.41.txt"));
        var after = NativeTranscript.Render(NativeTranscript.Parse(Recorded));
        string[] Blocks(string text) => text.Split("\n\n## ").Select(block => block[(block.IndexOf('\n') + 1)..].TrimEnd()).ToArray();
        var old = Blocks(before);
        Assert.True(old.Length > 40);
        Assert.True(after.Length > before.Length);

        for (var position = 0; position <= before.Length; position++)
        {
            // What the poller has not seen yet, as whole blocks, must all come in the next pages.
            var unseen = before[position..].Split("\n\n## ").Skip(1).Select(block => block[(block.IndexOf('\n') + 1)..].TrimEnd());
            var page = TranscriptPage.From("s", "Running", after, position, null);
            var at = 0;
            foreach (var block in unseen)
            {
                var found = page.Text.IndexOf(block, at, StringComparison.Ordinal);
                Assert.True(found >= 0, $"skipped from {position}: {block}");
                at = found + block.Length;
            }
        }
    }

    [Fact]
    public void AnOpenConversationIsReadAgainAfterTheUpdate()
    {
        // 1.41 sent null here for a conversation without a boundary; a client reloads when it changes.
        Assert.NotNull(ConversationPage.FromEntries("s", "Running", NativeTranscript.Parse(Recorded), 3, null).ConversationId);
    }

    [Fact]
    public void ATaskRecordedBothWaysIsShownOnce_ButASecondEndIsNotLost()
    {
        const string text = "<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent \"Look\" completed</summary>\n</task-notification>";
        var during = new { type = "attachment", attachment = new { type = "queued_command", commandMode = "task-notification", prompt = text, origin = new { kind = "task-notification" } } };
        string Lines(params object[] rows) => string.Join('\n', rows.Select(row => JsonSerializer.Serialize(row)));

        Assert.Single(NativeTranscript.Parse(Lines(during, Task(text))));
        Assert.Single(NativeTranscript.Append(NativeTranscript.Parse(Lines(Task(text))), Lines(during)));
        // An agent sent on its way again ends twice under one id.
        Assert.Equal(2, NativeTranscript.Parse(Lines(Task(text), Task(text))).Count);
        Assert.Equal(2, NativeTranscript.Parse(Lines(during, Task(text.Replace("completed</status>", "failed</status>")))).Count);
    }

    [Theory]
    // Typed or pasted by a person, in the terminal, in chat mode and as the prompt of an unattended run.
    [InlineData("human", "typed")]
    [InlineData(null, "sdk")]
    public void TheSameTextFromAPersonStaysTheirs(string? origin, string source)
    {
        foreach (var text in new[]
        {
            "<task-notification>\n<summary>x</summary>\n</task-notification>", "<bash-input>ls</bash-input>",
            "<command-name>/usage</command-name>\n<command-message>usage</command-message>\n<command-args></command-args>",
            "<local-command-stdout>hi</local-command-stdout>", "This session is being continued from a previous conversation",
        })
        {
            var entry = Assert.Single(Parse(User(text, origin, source)));
            Assert.Equal(("user", text, null), (entry.Role, entry.Text, entry.Notice));
        }
    }

    [Fact]
    public void AChatStreamKeepsThePersonsWordsAndFoldsTheClisOwn()
    {
        // The session agent's copy of a message sent in chat mode: no origin, no source.
        const string pasted = "<bash-input>ls</bash-input>";
        Assert.Equal(("user", pasted), Parse(new { type = "user", agenthub_echo = true, isSidechain = false, message = new { role = "user", content = pasted } }).Select(e => (e.Role, e.Text)).Single());
        Assert.Equal("compaction", Parse(new { type = "user", isSynthetic = true, message = new { role = "user",
            content = "This session is being continued from a previous conversation that ran out of context." } }).Single().Notice!.Kind);
        Assert.Equal("system", Parse(new { type = "user", isSynthetic = true, message = new { role = "user", content = "Anything else" } }).Single().Notice!.Kind);
        Assert.Equal("output", Parse(new { type = "user", isReplay = true, local_command_run = new { command = "compact" },
            message = new { role = "user", content = "<local-command-stdout>Compacted </local-command-stdout>" } }).Single().Notice!.Kind);
    }

    [Theory]
    [InlineData("completed", "Background command \"Build\" completed (exit code 0)", "finished", "Background task finished: Build")]
    [InlineData("failed", "Background command \"Build\" failed with exit code 137", "failed", "Background task failed: Build (exit code 137)")]
    [InlineData("stopped", "Background command \"Build\" was stopped", "stopped", "Background task stopped: Build")]
    // Found in long sessions of older versions: a limit, not a person, and an end without a name.
    [InlineData("killed", "Background command \"Build\" was stopped after reaching its background time limit", "stopped", "Background task stopped: Build (after reaching its background time limit)")]
    [InlineData("stopped", "Background shell command didn't finish before the previous session ended", "stopped", "Background task stopped: Background shell command didn't finish before the previous session ended")]
    [InlineData("completed", "Agent \"Look around\" completed", "finished", "Agent finished: Look around")]
    [InlineData(null, "Monitor event: \"Deploy\"", null, "Monitor event: Deploy")]
    [InlineData("completed", "Something else ended", "finished", "Background task finished: Something else ended")]
    [InlineData("paused", "Something else", null, "Background task: Something else")]
    public void ATaskSaysHowItEnded(string? status, string summary, string? state, string line)
    {
        var entry = Assert.Single(Parse(Task($"<task-notification>\n<task-id>b1</task-id>\n{(status is null ? "" : $"<status>{status}</status>\n")}<summary>{summary}</summary>\n</task-notification>")));

        Assert.Equal(("note", line, "task", state), (entry.Role, entry.Text, entry.Notice!.Kind, entry.Notice.State));
        Assert.Equal(summary + "\nTask: b1", entry.Notice.Body);
    }

    [Theory]
    [InlineData("")]
    [InlineData("<task-notification>")]
    [InlineData("<task-notification><summary>cut off")]
    [InlineData("<task-notification><summary></summary><status>completed</status></task-notification>")]
    [InlineData("no markup at all")]
    public void ABrokenTaskMessageLeavesAReadableLine(string text)
    {
        var entry = Assert.Single(Parse(Task(text)));

        Assert.Equal(("note", "Background task", "task"), (entry.Role, entry.Text, entry.Notice!.Kind));
        Assert.Equal(text.Length == 0 ? null : text, entry.Notice.Body);
    }

    [Fact]
    public void LongAndHostileTextIsCutAndStaysText()
    {
        var name = "<img src=x onerror=alert(1)> " + new string('a', 199) + "\n\u001b[31mred" + string.Concat(Enumerable.Repeat("😀", 40));
        var entry = Assert.Single(Parse(Task($"<task-notification><status>failed</status><summary>Background command \"{name}\" failed with exit code 2</summary><result>{string.Concat(Enumerable.Repeat("😀", 3000))}</result></task-notification>")));

        Assert.StartsWith("Background task failed: <img src=x onerror=alert(1)> aaa", entry.Text);
        Assert.EndsWith("… (exit code 2)", entry.Text);
        Assert.True(entry.Text.Length < 260);
        Assert.DoesNotContain('\n', entry.Text);
        Assert.True(entry.Notice!.Body!.Length <= NativeTranscript.MaxToolChars + 1);
        // No half of an emoji left at a cut.
        Assert.Equal(entry.Notice.Body, JsonSerializer.Deserialize<string>(JsonSerializer.Serialize(entry.Notice.Body)));

        var summary = Assert.Single(Parse(new { type = "user", isCompactSummary = true, message = new { role = "user", content = new string('s', 30_000) } }));
        Assert.Equal(NativeTranscript.MaxSummaryChars + 1, summary.Notice!.Body!.Length);
    }

    [Fact]
    public void AnUnknownSourceIsNeverShownAsThePerson()
    {
        var entry = Assert.Single(Parse(User("Something a later version writes", "brand-new", "system")));

        Assert.Equal(("note", "System message", "system", "Something a later version writes"), (entry.Role, entry.Text, entry.Notice!.Kind, entry.Notice.Body));
        // Without a named source, or typed after all, it stays the person's, as older CLIs recorded it.
        Assert.Equal("user", Assert.Single(Parse(User("Hello"))).Role);
        Assert.Equal("user", Assert.Single(Parse(User("Hello", "brand-new", "typed"))).Role);
        Assert.Equal("user", Assert.Single(Parse(new { type = "user", isSidechain = false, origin = new { producer = "x" }, message = new { role = "user", content = "Hello" } })).Role);
    }

    [Fact]
    public void MessagesOfOtherAgentsStayAsTheyWere()
    {
        const string text = "The agenthub-fleet plugin sent a message:\n[AgentHub message from agent \"lead\" (a1)]\nHello";
        Assert.Equal(("user", text), Parse(User(text, "plugin", "system")).Select(entry => (entry.Role, entry.Text)).Single());
    }

    [Theory]
    [InlineData("/clear")]
    [InlineData("/new")]
    public void CommandsWithABoundaryOfTheirOwnAddNothing(string command)
    {
        var text = $"<command-name>{command}</command-name>\n<command-message>x</command-message>\n<command-args></command-args>";
        Assert.Empty(Parse(User(text)));
        Assert.Empty(Parse(User(text, "human")));
        Assert.Empty(Parse(new { type = "system", subtype = "local_command", content = text }));
    }

    [Fact]
    public void HookFeedbackAndOtherGuidanceStayHidden()
        => Assert.Empty(Parse(new { type = "user", isMeta = true, message = new { role = "user", content = "Stop hook feedback: go on" } }));

    [Fact]
    public void ANoteSurvivesTheStoredHistoryAndOldRowsStillRead()
    {
        var entry = NativeTranscript.Parse(Recorded).First(e => e.Notice?.State == "failed");

        var read = JsonSerializer.Deserialize<TranscriptEntry>(JsonSerializer.Serialize(entry))!;
        Assert.Equal((entry.Role, entry.Text, entry.At, entry.Notice), (read.Role, read.Text, read.At, read.Notice));
        // The folded text goes to the browser once, not a second time as the recorded block.
        Assert.DoesNotContain("task-notification", JsonSerializer.Serialize(entry));
        Assert.Null(JsonSerializer.Deserialize<TranscriptEntry>("""{"Role":"note","Text":"Model switched","At":null,"Tool":null}""")!.Notice);
    }
}
