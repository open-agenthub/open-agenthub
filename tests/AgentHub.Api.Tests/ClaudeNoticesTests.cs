using System.Text.Json;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>What Claude Code writes into a conversation itself (#1000).</summary>
public class ClaudeNoticesTests
{
    // Written by the pinned CLI, 2.1.358: tests/ClaudeOwnMessagesProof.
    private static readonly string Recorded = File.ReadAllText(Path.Join(AppContext.BaseDirectory, "Fixtures", "claude-own-messages.jsonl"));

    /// <summary>As the Workspace shows it.</summary>
    private static TranscriptEntry[] Shown(string text) => [.. NativeTranscript.Parse(text).Select(entry => entry.ForWorkspace())];
    private static TranscriptEntry[] Parse(object line) => Shown(JsonSerializer.Serialize(line));

    private static object User(string content, string? origin = null, string? source = null) => new
    {
        type = "user", isSidechain = false, message = new { role = "user", content }, origin = origin is null ? null : new { kind = origin }, promptSource = source
    };

    private static object Task(string content) => User(content, "task-notification", "system");

    [Fact]
    public void ARecordedSessionShowsTheCliMessagesAsNotes()
    {
        var notes = Shown(Recorded).Where(entry => entry.Role == "note").ToList();

        Assert.Equal(
        [
            ("task", "finished", "Background task finished: Build <the> \"page\" & more"),
            ("task", "failed", "Background task failed: Run the checks (exit code 3)"),
            ("task", "stopped", "Background task stopped: Serve the preview (by the user)"),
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
        Assert.StartsWith("ready\n\nMonitor \"Wait for the build\" stream ended\nTask: ", notes[3].Notice!.Body);
        Assert.Equal("Scheduled hello", notes[10].Notice!.Body);
        Assert.StartsWith("This session is being continued from a previous conversation", notes[11].Notice!.Body);
        Assert.DoesNotContain(notes, entry => (entry.Text + entry.Notice?.Body).Contains('\u001b'));
    }

    [Fact]
    public void ARecordedSessionKeepsThePersonsWords()
    {
        var typed = Shown(Recorded).Where(entry => entry.Role == "user" && !entry.Text.StartsWith("DO ")).Select(entry => entry.Text);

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

    // Recordings and random mixtures of records, with what release 1.41.0 itself made of them: the plain text,
    // the first turn a handover is checked against, and the rows of a sealed history. During an update
    // both versions work on the same data, so all three have to be the same but for one heading.
    public static TheoryData<int> Of141 => [.. Enumerable.Range(0, File.ReadLines(Before).Count())];
    private static string Before => Path.Join(AppContext.BaseDirectory, "Fixtures", "claude-1.41.0.jsonl");
    private static string Headings(string text) => text.Replace("## Note\n", "## User\n");

    [Theory]
    [MemberData(nameof(Of141))]
    public void EverythingButTheWorkspaceIsWhat141MadeOfIt(int index)
    {
        using var before = JsonDocument.Parse(File.ReadLines(Before).ElementAt(index));
        string Of(string name) => before.RootElement.GetProperty(name).GetString()!;
        var entries = NativeTranscript.Parse(Of("text"));

        var plain = NativeTranscript.Render(entries);
        Assert.Equal(Of("plain").Length, plain.Length);
        Assert.Equal(Headings(Of("plain")), Headings(plain));
        Assert.Equal(before.RootElement.GetProperty("first").GetString(), NativeTranscript.FirstHandoverTurn(Of("text")));
        var (rows, extras) = StoredTranscript.Split(entries);
        Assert.Equal(before.RootElement.GetProperty("rows").EnumerateArray().Select(row => row.GetString()!),
            rows.Select(row => JsonSerializer.Serialize(row with { Generation = 0, Agent = "Claude" })));

        // And back from the database, with what the Workspace shows.
        var stored = rows.Select(row => JsonSerializer.Deserialize<TranscriptEntry>(JsonSerializer.Serialize(row))!).ToList();
        var kept = extras.Select(extra => JsonSerializer.Deserialize<WorkspaceExtra>(JsonSerializer.Serialize(extra))).ToList();
        var restored = StoredTranscript.Join(stored, kept);
        Assert.Equal(plain, NativeTranscript.Render(restored));
        if (rows.Count > 0) Assert.Equal(entries.Select(Seen), restored.Select(Seen));

        static (string, string, DateTime?, TranscriptNotice?) Seen(TranscriptEntry entry) => entry.ForWorkspace() is var shown ? (shown.Role, shown.Text, shown.At, shown.Notice) : default;
    }

    [Fact]
    public void ASwitchUnderWayKeepsItsEntriesAs141StoresThem()
    {
        var entries = NativeTranscript.Parse(Recorded);
        var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var progress = new AgentHub.Api.Persistence.ProviderSwitchProgress("prepared").WithSource(entries);
        var json = JsonSerializer.Serialize(progress, web);

        using var document = JsonDocument.Parse(json);
        Assert.Equal(StoredTranscript.Split(entries).Rows.Select(row => JsonSerializer.Serialize(row, web)),
            document.RootElement.GetProperty("sourceEntries").EnumerateArray().Select(row => row.GetRawText()));
        var read = JsonSerializer.Deserialize<AgentHub.Api.Persistence.ProviderSwitchProgress>(json, web)!;
        Assert.Equal(entries.Select(entry => entry.ForWorkspace().Notice), read.Source()!.Select(entry => entry.ForWorkspace().Notice));
        // The version before writes the progress back without what it does not know.
        Assert.Equal(StoredTranscript.Split(entries).Rows.Count, (read with { SourceWorkspace = null }).Source()!.Count);
    }

    [Theory]
    [InlineData("/clear")] [InlineData("/new")]
    public void WhatAPersonTypesAboutClearIsNeverLost(string command)
    {
        var text = $"<command-name>{command}</command-name> why?";
        object Typed(object content) => new { type = "user", isSidechain = false, message = new { role = "user", content }, origin = new { kind = "human" }, promptSource = "typed" };
        var image = new { type = "file", source = new { path = "/work/.agenthub/files/" + new string('a', 32) + "/a.png" } };

        Assert.Equal([("user", text)], Parse(Typed(text)).Select(entry => (entry.Role, entry.Text)));
        Assert.Equal([("user", text)], Parse(Typed(new object[] { new { type = "text", text } })).Select(entry => (entry.Role, entry.Text)));
        var withImage = Assert.Single(Parse(Typed(new object[] { new { type = "text", text }, image })));
        Assert.Equal(("user", text, 1), (withImage.Role, withImage.Text, withImage.Attachments!.Count));
        // As a list it is a turn, and the check at an agent change has to see it.
        Assert.Equal(text, NativeTranscript.FirstHandoverTurn(JsonSerializer.Serialize(Typed(new object[] { new { type = "text", text } })) + "\n" + JsonSerializer.Serialize(Typed("Hand over"))));
    }

    [Fact]
    public void AnOpenConversationIsReadAgainAfterTheUpdate()
    {
        // 1.41 sent null here for a conversation without a boundary; a client reloads when it changes.
        Assert.NotNull(ConversationPage.FromEntries("s", "Running", NativeTranscript.Parse(Recorded), 3, null).ConversationId);
    }

    [Theory]
    [InlineData("null")] [InlineData("7")] [InlineData("true")] [InlineData("[null]")] [InlineData("[7,[null],{}]")] [InlineData("{}")]
    [InlineData("{\"content\":null}")] [InlineData("[{\"type\":7,\"text\":null}]")] [InlineData("[{\"type\":\"text\",\"text\":{}}]")] [InlineData("[{\"type\":\"tool_use\",\"name\":3}]")]
    public void ABrokenLineCostsItselfAndNothingElse(string value)
    {
        string[] shapes =
        [
            """{"type":"attachment","attachment":{"type":"queued_command","commandMode":"task-notification","origin":{"kind":"task-notification"},"prompt":VALUE}}""",
            """{"type":"attachment","attachment":VALUE}""", """{"type":"user","isSidechain":false,"message":{"role":"user","content":VALUE}}""",
            """{"type":"user","message":VALUE}""", """{"type":"user","origin":VALUE,"message":{"role":"user","content":"x"}}""",
            """{"type":"user","origin":{"kind":VALUE},"promptSource":VALUE,"message":{"role":"user","content":"x"}}""",
            """{"type":"user","origin":{"kind":"task-notification"},"message":{"content":VALUE}}""",
            """{"type":"user","isCompactSummary":true,"message":{"content":VALUE}}""", """{"type":"user","isMeta":true,"turnOrigin":"scheduled","message":{"content":VALUE}}""",
            """{"type":"system","subtype":"local_command","content":VALUE}""", """{"type":VALUE,"payload":VALUE}""",
            """{"type":"assistant","timestamp":VALUE,"message":{"role":"assistant","content":VALUE}}""",
            """{"type":"response_item","payload":{"type":"message","role":"user","content":VALUE}}""", """{"type":"response_item","payload":{"type":"function_call_output","output":VALUE}}""",
        ];
        const string good = """{"type":"assistant","message":{"role":"assistant","content":"Still here."}}""";
        foreach (var shape in shapes)
        {
            var entries = NativeTranscript.Parse(good + "\n" + shape.Replace("VALUE", value) + "\n" + good);
            Assert.Equal(2, entries.Count(entry => entry.Text == "Still here."));
            _ = NativeTranscript.Render(entries);
        }
    }

    [Fact]
    public void ATaskRecordedBothWaysIsShownOnce_ButASecondEndIsNotLost()
    {
        const string text = "<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent \"Look\" completed</summary>\n</task-notification>";
        var during = new { type = "attachment", attachment = new { type = "queued_command", commandMode = "task-notification", prompt = text, origin = new { kind = "task-notification" } } };
        static bool Again(TranscriptEntry entry) => entry.ForWorkspace().Notice!.Repeated;
        string Lines(params object[] rows) => string.Join('\n', rows.Select(row => JsonSerializer.Serialize(row)));

        // The line keeps its place in the plain text and is marked for the Workspace.
        var both = NativeTranscript.Parse(Lines(during, Task(text)));
        Assert.Equal([false, true], both.Select(Again));
        Assert.Equal(NativeTranscript.Render(NativeTranscript.Parse(Lines(Task(text)))), NativeTranscript.Render(both));
        Assert.Equal([false, true], NativeTranscript.Append(NativeTranscript.Parse(Lines(Task(text))), Lines(during)).Select(Again));
        // One against one, however they are ordered.
        Assert.Equal([false, true, false], NativeTranscript.Parse(Lines(during, Task(text), Task(text))).Select(Again));
        Assert.Equal([false, false, true, true], NativeTranscript.Parse(Lines(during, during, Task(text), Task(text))).Select(Again));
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
    public void AStoredChatStreamReadsAsTheBrowserShowsIt()
    {
        // The hub falls back to the stream when there is no native file. The same list is in chat.test.js.
        using var rows = JsonDocument.Parse(File.ReadAllText(Path.Join(AppContext.BaseDirectory, "Fixtures", "claude-chat-stream.json")));
        var entries = Shown(string.Join('\n', rows.RootElement.EnumerateArray().Select(row => JsonSerializer.Serialize(row))));
        Assert.Equal(
        [
            ("task", "finished", "Background task finished: From chat mode"),
            ("task", "failed", "Background task failed: Fails in chat mode (exit code 4)"),
            ("compaction", null, "Earlier conversation was summarised"),
            ("command", null, "Command: /compact"),
        ], entries.Where(entry => entry.Role == "note").Select(entry => (entry.Notice!.Kind, entry.Notice.State, entry.Text)));
        Assert.DoesNotContain(entries, entry => entry.Role == "user");
    }

    [Fact]
    public void ANoteIsNotSkippedWhenAHandoverIsVerified()
    {
        string Lines(params object[] rows) => string.Join('\n', rows.Select(row => JsonSerializer.Serialize(row)));
        Assert.Equal("Hand over", NativeTranscript.FirstHandoverTurn(Lines(User("Hand over", "human", "typed"), Task("<task-notification><summary>x</summary></task-notification>"))));
        // Something else came first: it must be reported, not passed over in favour of the match behind it.
        Assert.Equal("<bash-input>ls</bash-input>", NativeTranscript.FirstHandoverTurn(Lines(User("<bash-input>ls</bash-input>"), User("Hand over", "human", "typed"))));
    }

    [Fact]
    public void AQueuedMessageOfThePersonIsNeverATask()
    {
        object Queued(string? origin) => new { type = "attachment", attachment = new { type = "queued_command", commandMode = "task-notification", humanTurn = true,
            prompt = "<task-notification><summary>x</summary></task-notification>", origin = origin is null ? null : new { kind = origin } } };
        Assert.Equal("task", Assert.Single(Parse(Queued(null))).Notice!.Kind);
        Assert.Empty(Parse(Queued("human")));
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
        Assert.Equal("command", Parse(new { type = "user", isReplay = true, local_command_run = new { command = "compact" },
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
    public void ANoteReachesTheBrowserWithoutTheRecordedBlock()
    {
        var page = ConversationPage.FromEntries("s", "Running", NativeTranscript.Parse(Recorded), null, null);
        var json = JsonSerializer.Serialize(page.Entries.First(entry => entry.Notice?.State == "failed"), new JsonSerializerOptions(JsonSerializerDefaults.Web));

        Assert.Contains("\"notice\":{\"kind\":\"task\",\"state\":\"failed\"", json);
        Assert.DoesNotContain("task-notification", json);
        Assert.DoesNotContain("notice", JsonSerializer.Serialize(page.Entries[0], new JsonSerializerOptions(JsonSerializerDefaults.Web)));
    }
}
