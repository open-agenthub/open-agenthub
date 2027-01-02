using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// Reading the agent CLIs' own transcript files. The fixtures are the line shapes the pinned
/// CLIs write (checked against a real Claude Code project file and the Codex rollout format),
/// trimmed to the fields the reader looks at.
/// </summary>
public class NativeTranscriptTests
{
    private const string ClaudeJsonl =
        """
        {"type":"file-history-snapshot","messageId":"m0","snapshot":{}}
        {"type":"user","message":{"role":"user","content":"Fix the failing build"},"uuid":"u1","timestamp":"2026-10-10T07:30:08.959Z","cwd":"/workspace/repo","sessionId":"s"}
        {"type":"user","message":{"role":"user","content":"<local-command-caveat>Caveat: ...</local-command-caveat>"},"isMeta":true,"uuid":"u2","timestamp":"2026-10-10T07:30:09.000Z"}
        {"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"private"}]},"uuid":"a1","timestamp":"2026-10-10T07:30:12.712Z"}
        {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Looking at the tests."},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test"}}]},"uuid":"a2","timestamp":"2026-10-10T07:30:13.051Z"}
        {"type":"user","message":{"role":"user","content":[{"tool_use_id":"t1","type":"tool_result","content":"3 passing"}]},"uuid":"u3","timestamp":"2026-10-10T07:30:14.527Z"}
        {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Sub-agent chatter"}]},"isSidechain":true,"uuid":"a3"}
        {"type":"system","subtype":"turn_duration","durationMs":29793}
        {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"All green."}]},"uuid":"a4","timestamp":"2026-10-10T07:30:38.000Z"}
        {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"cut off mid-wr
        """;

    private const string CodexJsonl =
        """
        {"timestamp":"2026-10-10T10:00:00.000Z","type":"session_meta","payload":{"id":"11111111-1111-4111-8111-111111111111","cwd":"/workspace/repo","cli_version":"0.160.0"}}
        {"timestamp":"2026-10-10T10:00:00.100Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<user_instructions>\nBe terse.\n</user_instructions>"}]}}
        {"timestamp":"2026-10-10T10:00:00.200Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\n<cwd>/workspace/repo</cwd>\n</environment_context>"}]}}
        {"timestamp":"2026-10-10T10:00:01.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Triage the build"}]}}
        {"timestamp":"2026-10-10T10:00:01.000Z","type":"event_msg","payload":{"type":"user_message","message":"Triage the build"}}
        {"timestamp":"2026-10-10T10:00:02.000Z","type":"response_item","payload":{"type":"reasoning","summary":[]}}
        {"timestamp":"2026-10-10T10:00:03.000Z","type":"response_item","payload":{"type":"function_call","name":"shell","arguments":"{\"command\":[\"npm\",\"test\"]}","call_id":"c1"}}
        {"timestamp":"2026-10-10T10:00:04.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":{"content":"3 passing","success":true}}}
        {"timestamp":"2026-10-10T10:00:05.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"The build is green."}]}}
        {"timestamp":"2026-10-10T10:00:05.000Z","type":"event_msg","payload":{"type":"agent_message","message":"The build is green."}}
        """;

    [Fact]
    public void CallIdsAreShortPlainIdentifiersOrAbsent()
    {
        foreach (var id in new[] { "", "not an id", "<tag>", new string('a', 129) })
        {
            var entries = NativeTranscript.Parse(CodexJsonl.Replace("c1", id));
            Assert.All(entries, entry => Assert.Null(entry.CallId));
        }
    }

    [Fact]
    public void Codex_MidTurnInputIsAUserEntryEvenWithinTheSameNativeTurn()
    {
        var entries = NativeTranscript.Parse("""
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"begin work"}],"internal_chat_message_metadata_passthrough":{"turn_id":"same-turn"}}}
            {"type":"response_item","payload":{"type":"function_call_output","call_id":"sleep","output":"process running"}}
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"also\n  keep spacing"}],"internal_chat_message_metadata_passthrough":{"turn_id":"same-turn"}}}
            {"type":"event_msg","payload":{"type":"user_message","message":"also\n  keep spacing"}}
            """);
        Assert.Equal(new[] { "begin work", "also\n  keep spacing" }, entries.Where(e => e.Role == "user").Select(e => e.Text));
    }

    [Fact]
    public void Claude_MidTurnHumanAttachmentIsAUserEntryButQueueEventsAreNot()
    {
        // Captured from 2.1.287 during Bash. Use the structured prompt, not the rendered reminder,
        // so changes to the model-facing wrapper cannot alter the owner's exact words.
        var entries = NativeTranscript.Parse("""
            {"type":"queue-operation","operation":"enqueue","content":"also\n  keep spacing"}
            {"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn","content":"also\n  keep spacing"}
            {"type":"attachment","attachment":{"type":"queued_command","prompt":"also\n  keep spacing","commandMode":"prompt","origin":{"kind":"human"},"humanTurn":true},"timestamp":"2026-10-19T19:09:30.564Z","rendered":[{"content":"wrapper text"}],"renderedRole":"system"}
            """);
        var entry = Assert.Single(entries);
        Assert.Equal("user", entry.Role);
        Assert.Equal("also\n  keep spacing", entry.Text);
        Assert.Equal(new DateTime(2026, 10, 19, 19, 9, 30, 564, DateTimeKind.Utc), entry.At);
    }

    [Theory]
    [InlineData(true, "human", "prompt", true)]
    [InlineData(false, "plugin", "prompt", true)]
    [InlineData(false, "human", "command", true)]
    [InlineData(false, "human", "prompt", false)]
    public void Claude_OtherAttachmentsAreNotOwnerMessages(bool sidechain, string origin, string mode, bool human)
    {
        var line = System.Text.Json.JsonSerializer.Serialize(new
        {
            type = "attachment", isSidechain = sidechain,
            attachment = new { type = "queued_command", prompt = "keep pending", commandMode = mode,
                origin = new { kind = origin }, humanTurn = human }
        });
        Assert.Empty(NativeTranscript.Parse(line));
    }

    [Fact]
    public void Claude_ReadsPeopleTurnsToolCallsAndResultsAndSkipsTheRest()
    {
        var entries = NativeTranscript.Parse(ClaudeJsonl);
        Assert.Equal(["t1", "t1"], entries.Where(e => e.Role is "tool" or "result").Select(e => e.CallId));

        Assert.Equal(
        [
            ("user", "Fix the failing build", null),
            ("assistant", "Looking at the tests.", null),
            ("tool", """{"command":"npm test"}""", "Bash"),
            ("result", "3 passing", null),
            ("assistant", "All green.", null)
        ], entries.Select(e => (e.Role, e.Text, e.Tool)));
        Assert.Equal(new DateTime(2026, 10, 10, 7, 30, 8, 959, DateTimeKind.Utc), entries[0].At);
    }

    // Codex 0.180.0 rollout with both global and project instructions. Keep the two content
    // parts and their native kinds. Paths, timestamps and unrelated metadata are omitted.
    [Fact]
    public void Codex_StartupContextCannotDisplaceTheReviewedFirstTurn()
    {
        const string rollout = """
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for /workspace\n\n<INSTRUCTIONS>\nUse session rules.\n\n--- project-doc ---\n\nUse project conventions.\n</INSTRUCTIONS>"},{"type":"input_text","text":"<environment_context>\n  <cwd>/workspace</cwd>\n</environment_context>"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["agents_md.instructions","environments.environment_context"]}}}
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions\n<environment_context>reviewed</environment_context>  "}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["user.text"]}}}
            """;
        var first = Assert.Single(NativeTranscript.Parse(rollout));
        Assert.Equal(first.Text, NativeTranscript.FirstHandoverTurn(rollout));
        Assert.Equal("user", first.Role);
        Assert.Equal("# AGENTS.md instructions\n<environment_context>reviewed</environment_context>  ", first.Text);
    }

    [Fact]
    public void Codex_AnEarlierTaggedUserTurnStillBlocksAHandover()
    {
        var entries = NativeTranscript.Parse("""
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>typed</environment_context>"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["user.text"]}}}
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"reviewed handover"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["user.text"]}}}
            """);
        Assert.Equal("<environment_context>typed</environment_context>", entries.First(e => e.Role == "user").Text);
    }

    // Both 0.167.0 and 0.180.0 wrote these user-role items after a shell command,
    // a selected skill and Escape. Keep native text and kinds, omit run identifiers.
    [Fact]
    public void Codex_WorkspaceNoticesCannotBeSkippedToFindAMatchingHandover()
    {
        const string notices = """
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<user_shell_command>\n<command>\nprintf FRUIT\n</command>\n<result>\nExit code: 0\nDuration: 0.0051 seconds\nOutput:\nFRUIT\n</result>\n</user_shell_command>"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["shell.user_command"]}}}
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<skill>\n<name>fruit</name>\n<path>/home/agent/.codex/skills/fruit/SKILL.md</path>\n---\nname: fruit\ndescription: describe fruit\n---\nList three fruits.\n</skill>"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["skills.selected_skill_instructions"]}}}
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<turn_aborted>\nThe user interrupted the previous turn on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["generic.turn_aborted"]}}}
            """;
        const string prompt = """
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"reviewed"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["user.text"]}}}
            """;
        foreach (var notice in notices.Split('\n'))
        {
            var rollout = notice + "\n" + prompt;
            Assert.Equal("reviewed", Assert.Single(NativeTranscript.Parse(rollout), entry => !entry.WorkspaceOnly).Text);
            Assert.StartsWith("<", NativeTranscript.FirstHandoverTurn(rollout));
        }
    }

    [Theory]
    [InlineData("agents_md.instructions", true)]
    [InlineData("environments.environment_context", true)]
    [InlineData("multi_agent.subagent_notification", false)]
    public void Codex_OnlyStartupKindsCanBeSkippedForReplacement(string kind, bool startup)
    {
        var row = $$$$"""
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"context"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["{{{{kind}}}}"]}}}
            """;
        Assert.Empty(NativeTranscript.Parse(row));
        Assert.Equal(startup ? null : "context", NativeTranscript.FirstHandoverTurn(row));
    }

    [Fact]
    public void Codex_ReadsResponseItemsOnceAndDropsInjectedInstructions()
    {
        var entries = NativeTranscript.Parse(CodexJsonl);
        Assert.Equal(["c1", "c1"], entries.Where(e => e.Role is "tool" or "result").Select(e => e.CallId));

        Assert.Equal(
        [
            ("user", "Triage the build", null),
            ("tool", """{"command":["npm","test"]}""", "shell"),
            ("result", "3 passing", null),
            ("assistant", "The build is green.", null)
        ], entries.Select(e => (e.Role, e.Text, e.Tool)));
    }

    [Fact]
    public void ChatStreamJson_IsTheSameShapeAndReadsTheEchoedUserTurn()
    {
        // A chat session's scrollback is the stream-json the pipe carried, with the session
        // agent's own echo of what the person typed (the CLI never echoes it).
        const string stream =
            """
            {"type":"system","subtype":"init","model":"m"}
            {"type":"user","message":{"role":"user","content":[{"type":"text","text":"hello"}]},"agenthub_echo":true}
            {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}
            {"type":"result","is_error":false}
            """;

        var entries = NativeTranscript.Parse(stream);

        Assert.Equal([("user", "hello"), ("assistant", "hi")], entries.Select(e => (e.Role, e.Text)));
    }

    [Fact]
    public void Claude_ShowsAPasteWithoutTheWrapperTheCliRecordedAroundIt()
    {
        // The user line Claude Code 2.1.287 wrote after "see this <div> ", a bracketed paste of
        // three lines and " and reply" were typed into its prompt.
        const string jsonl =
            """
            {"type":"user","message":{"role":"user","content":"see this <div> \n\n<pasted_content id=\"d733\">\nline 0 <b>keep</b>\nline 1 <b>keep</b>\nline 2 <b>keep</b>\n</pasted_content id=\"d733\">\n\n and reply"},"uuid":"u1"}
            """;

        var entry = Assert.Single(NativeTranscript.Parse(jsonl));

        Assert.Equal("see this <div>\nline 0 <b>keep</b>\nline 1 <b>keep</b>\nline 2 <b>keep</b>\nand reply", entry.Text);
    }

    [Fact]
    public void Claude_ShowsALiveModelSwitchAsANoteWithoutTheCommandMarkup()
    {
        // The lines Claude Code 2.1.318 wrote for `/model claude-sonnet-5-5` while ANTHROPIC_MODEL
        // was set, trimmed to the fields the reader looks at: the caveat, the command, and its
        // confirmation with the SGR codes it styles the hint with.
        const string jsonl =
            """
            {"type":"user","message":{"role":"user","content":"<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request.</local-command-caveat>"},"isMeta":true,"promptId":"p1","uuid":"u1","timestamp":"2026-11-07T13:56:06.595Z"}
            {"type":"user","message":{"role":"user","content":"<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>claude-sonnet-5-5</command-args>"},"promptId":"p1","uuid":"u2","timestamp":"2026-11-07T13:56:06.595Z"}
            {"type":"user","message":{"role":"user","content":"<local-command-stdout>Set model to `Sonnet 5.5` and saved as your default for new sessions\u001b[2m\u001b[22m\n\u001b[2m     ANTHROPIC_MODEL is set to \u001b[22m`Opus 5.5`\u001b[2m — new sessions use that while it is set\u001b[22m</local-command-stdout>"},"promptId":"p1","uuid":"u3","timestamp":"2026-11-07T13:56:06.595Z"}
            {"type":"user","message":{"role":"user","content":"Which word?"},"origin":{"kind":"human"},"promptSource":"typed","uuid":"u4","timestamp":"2026-11-07T13:56:10.000Z"}
            """;

        var entries = NativeTranscript.Parse(jsonl);

        Assert.Equal([("note", "Model switched to Sonnet 5.5"), ("user", "Which word?")], entries.Select(e => (e.Role, e.Text)));
        Assert.Equal(new DateTime(2026, 11, 7, 13, 56, 6, 595, DateTimeKind.Utc), entries[0].At);
        Assert.Contains("## Note\nModel switched to Sonnet 5.5\n", NativeTranscript.Render(entries));
    }

    [Theory]
    // Without backticks or the "saved" tail, and the answer to a picker closed on the current model.
    [InlineData("<local-command-stdout>\u001b[1mSet model to Haiku 5.5\u001b[22m</local-command-stdout>", "note", "Model switched to Haiku 5.5")]
    [InlineData("<local-command-stdout>Kept model as `Opus 5.5`</local-command-stdout>", null, null)]
    [InlineData("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>", null, null)]
    // Other local commands, and text that only contains the markup, stay as they were.
    [InlineData("<local-command-stdout>Total cost: $0.01</local-command-stdout>", "user", "<local-command-stdout>Total cost: $0.01</local-command-stdout>")]
    [InlineData("<command-name>/model</command-name> typed by hand", "user", "<command-name>/model</command-name> typed by hand")]
    [InlineData("Why does <local-command-stdout>Set model to `X`</local-command-stdout> appear?", "user", "Why does <local-command-stdout>Set model to `X`</local-command-stdout> appear?")]
    public void Claude_RecognisesOnlyTheModelCommandsOwnLines(string content, string? role, string? text)
    {
        var line = System.Text.Json.JsonSerializer.Serialize(new { type = "user", message = new { role = "user", content } });

        var entries = NativeTranscript.Parse(line);

        Assert.Equal(role is null ? [] : [(role, text!)], entries.Select(e => (e.Role, e.Text)));
    }

    [Fact]
    public void Claude_KeepsTheExactCommandMarkupWhenThePersonTypedIt()
    {
        // Claude Code 2.1.318 records a typed prompt with origin.kind "human" even when it is the
        // exact markup its own command lines carry; the person's words stay a user turn.
        const string typed = "<local-command-stdout>Set model to `Haiku`</local-command-stdout>";
        var line = System.Text.Json.JsonSerializer.Serialize(new
        {
            type = "user", message = new { role = "user", content = typed }, origin = new { kind = "human" }, promptSource = "typed"
        });

        var entry = Assert.Single(NativeTranscript.Parse(line));

        Assert.Equal(("user", typed), (entry.Role, entry.Text));
    }

    [Theory]
    [InlineData("a\n\n<pasted_content id=\"00ff\">\none\n</pasted_content id=\"00ff\">\n\n b", "a one b")]
    [InlineData("<pasted_content id=\"0a0a\">\nx\ny\n</pasted_content id=\"0a0a\">\n\n<pasted_content id=\"0b0b\">\nz\n</pasted_content id=\"0b0b\">", "x\ny\nz")]
    [InlineData("<pasted_content id=\"0a0a\">\nx\ny\n</pasted_content id=\"0a0a\">", "x\ny")]
    // What the person typed stays: a different closing id, a non-hex id, and the bare tag name.
    [InlineData("<pasted_content id=\"0a0a\">\nx\n</pasted_content id=\"0b0b\">", "<pasted_content id=\"0a0a\">\nx\n</pasted_content id=\"0b0b\">")]
    [InlineData("<pasted_content id=\"zzzz\">\nx\n</pasted_content id=\"zzzz\">", "<pasted_content id=\"zzzz\">\nx\n</pasted_content id=\"zzzz\">")]
    [InlineData("<pasted_content>x</pasted_content>", "<pasted_content>x</pasted_content>")]
    public void UnwrapPastes_RemovesOnlyTheCliWrapper(string recorded, string shown)
        => Assert.Equal(shown, NativeTranscript.UnwrapPastes(recorded));

    [Fact]
    public void AssistantTextKeepsAWrapperItQuotes()
    {
        const string jsonl =
            """
            {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"<pasted_content id=\"0a0a\">\nx\n</pasted_content id=\"0a0a\">"}]}}
            """;

        Assert.StartsWith("<pasted_content", Assert.Single(NativeTranscript.Parse(jsonl)).Text);
    }

    [Fact]
    public void ToolArgumentsAndResultsAreClipped()
    {
        var huge = new string('x', NativeTranscript.MaxToolChars + 50);
        var jsonl = "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"content\":\"" + huge + "\"}]}}";

        var entry = Assert.Single(NativeTranscript.Parse(jsonl));

        Assert.Equal(NativeTranscript.MaxToolChars + 1, entry.Text.Length);
        Assert.EndsWith("…", entry.Text);
    }

    [Fact]
    public void Render_IsReadableTextWithRoleHeadings()
    {
        var text = NativeTranscript.Render(NativeTranscript.Parse(ClaudeJsonl));

        Assert.Equal(
            "## User\nFix the failing build\n\n" +
            "## Assistant\nLooking at the tests.\n\n" +
            "## Tool: Bash\n{\"command\":\"npm test\"}\n\n" +
            "## Result\n3 passing\n\n" +
            "## Assistant\nAll green.\n", text);
    }

    [Fact]
    public void Render_IsAppendOnlyAsTheTranscriptGrows()
    {
        // The remote API and the MCP tools page the rendered text by character offset; a
        // longer transcript must start with the shorter one's rendering or every cursor breaks.
        var lines = ClaudeJsonl.Split('\n');
        var shorter = NativeTranscript.Render(NativeTranscript.Parse(string.Join('\n', lines.Take(6))));
        var longer = NativeTranscript.Render(NativeTranscript.Parse(ClaudeJsonl));

        Assert.StartsWith(shorter, longer);
    }

    [Fact]
    public void TrimToLineCap_KeepsWholeRecordsFromTheTail()
    {
        var line = "{\"n\":" + new string('1', 40) + "}\n";
        var jsonl = line + line + "{\"last\":true}\n";

        var trimmed = NativeTranscript.TrimToLineCap(jsonl, 70);

        Assert.True(trimmed.Length <= 70);
        Assert.StartsWith("{\"", trimmed);
        Assert.EndsWith("{\"last\":true}\n", trimmed);
        Assert.Equal(jsonl, NativeTranscript.TrimToLineCap(jsonl, jsonl.Length));
    }

    [Fact]
    public void EmptyAndGarbageInputProduceNoEntries()
    {
        Assert.Empty(NativeTranscript.Parse(null));
        Assert.Empty(NativeTranscript.Parse(""));
        Assert.Empty(NativeTranscript.Parse("plain terminal text\nwith no json"));
        Assert.Empty(NativeTranscript.Parse("{\"type\":\"user\"}\n{not json"));
    }

    [Fact]
    public void Page_CountsEntriesAndFlagsWhatIsLeft()
    {
        var entries = NativeTranscript.Parse(ClaudeJsonl);

        var first = ConversationPage.FromEntries("s1", "Running", entries, null, 2);
        Assert.Equal(ConversationPage.NativeSource, first.Source);
        Assert.Equal(2, first.Entries.Count);
        Assert.Equal(2, first.NextOffset);
        Assert.Equal(5, first.Length);
        Assert.True(first.Truncated);
        Assert.True(first.Running);

        var rest = ConversationPage.FromEntries("s1", "Succeeded", entries, first.NextOffset, null);
        Assert.Equal(3, rest.Entries.Count);
        Assert.False(rest.Truncated);
        Assert.False(rest.Running);
        Assert.Equal("", rest.Text);

        // A cursor past the end (the poll that finds nothing new) stays where it is.
        var empty = ConversationPage.FromEntries("s1", "Running", entries, 5, null);
        Assert.Empty(empty.Entries);
        Assert.Equal(5, empty.NextOffset);
    }

    [Fact]
    public void Page_FromScrollback_CarriesTheTextPage()
    {
        var page = ConversationPage.FromScrollback("s1", "Running", "abcdef", 2, 3);

        Assert.Equal(ConversationPage.ScrollbackSource, page.Source);
        Assert.Equal("cde", page.Text);
        Assert.Empty(page.Entries);
        Assert.Equal(5, page.NextOffset);
        Assert.Equal(6, page.Length);
        Assert.True(page.Truncated);
    }
}
