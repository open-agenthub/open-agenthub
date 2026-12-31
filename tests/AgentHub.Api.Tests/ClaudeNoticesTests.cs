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
        type = "user", message = new { role = "user", content }, origin = origin is null ? null : new { kind = origin }, promptSource = source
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
    public void ReadersOfPlainTextGetTheLineWithoutTheFoldedText()
    {
        var text = NativeTranscript.Render(NativeTranscript.Parse(Recorded));

        Assert.Contains("## Note\nBackground task failed: Run the checks (exit code 3)\n", text);
        Assert.Contains("## Note\nEarlier conversation was summarised\n", text);
        Assert.DoesNotContain("This session is being continued", text);
        // The pasted one is the person's.
        Assert.Single(text.Split("<task-notification>").Skip(1));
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

    [Theory]
    [InlineData("completed", "Background command \"Build\" completed (exit code 0)", "finished", "Background task finished: Build")]
    [InlineData("failed", "Background command \"Build\" failed with exit code 137", "failed", "Background task failed: Build (exit code 137)")]
    [InlineData("stopped", "Background command \"Build\" was stopped", "stopped", "Background task stopped: Build")]
    [InlineData("killed", "Background command \"Build\" was stopped", "stopped", "Background task stopped: Build")]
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
    [InlineData("/compact")]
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

        Assert.Equal(entry, JsonSerializer.Deserialize<TranscriptEntry>(JsonSerializer.Serialize(entry)));
        Assert.Null(JsonSerializer.Deserialize<TranscriptEntry>("""{"Role":"note","Text":"Model switched","At":null,"Tool":null}""")!.Notice);
    }
}
