using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AgentHub.Api.Services;

public sealed record TranscriptAttachment(string Id, string Name);

/// <summary>
/// One turn of a conversation, read from the provider's own transcript file.
/// </summary>
/// <param name="Role"><c>user</c>, <c>assistant</c>, <c>tool</c> (a call, with <paramref name="Tool"/>
/// naming it), <c>result</c> (what the call returned), <c>boundary</c> (a cleared conversation or a
/// provider change) or <c>note</c> (something the CLI did on its own, such as switching the model).</param>
/// <param name="Text">The text of the turn; tool arguments and results are cut to
/// <see cref="NativeTranscript.MaxToolChars"/>.</param>
/// <param name="At">The provider's timestamp for the line, when it recorded one.</param>
/// <param name="Tool">The tool a <c>tool</c> entry called.</param>
public sealed record TranscriptEntry(string Role, string Text, DateTime? At, string? Tool = null)
{
    // Parallel tool replies can arrive in a different order than their calls.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? CallId { get; init; }
    public long? Generation { get; init; }
    public string? Agent { get; init; }
    public IReadOnlyList<TranscriptAttachment>? Attachments { get; init; }
    [System.Text.Json.Serialization.JsonIgnore]
    public string? PromptId { get; init; }
    [System.Text.Json.Serialization.JsonIgnore]
    public string? SourceId { get; init; }
    /// <summary>On an entry of <see cref="ForWorkspace"/>: what kind of note it is and the text behind its line.
    /// The line alone is complete, so a reader that does not know this shows it as it is.</summary>
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public TranscriptNotice? Notice { get; init; }

    // The entry itself stays what release 1.41 read out of the line. The plain text, positions in it, the
    // first turn of a handover, the bounds of a retained history and its rows in the database all
    // rest on that, and during an update both versions work on them (docs/design/claude-notices.md).
    // How the Workspace shows it is kept beside it.
    [System.Text.Json.Serialization.JsonIgnore]
    public WorkspaceView? View { get; init; }
    /// <summary>1.41 read nothing here. Only the Workspace shows it; everything else passes over it.</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public bool WorkspaceOnly { get; init; }
    /// <summary>The end of a task as recorded, to recognise the second record of the same one.</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public (string Text, bool DuringTurn)? Task { get; init; }

    /// <summary>The entry as the Workspace and the conversation API show it.</summary>
    public TranscriptEntry ForWorkspace() => View is null ? this : this with { Role = View.Role, Text = View.Text, Notice = View.Notice, View = null };
}

/// <summary>
/// Reads the JSONL files the agent CLIs write for themselves — Claude Code's project transcript,
/// Codex's rollout, and the stream-json a chat session's pipe carries — into role-tagged entries.
///
/// The formats are different but both are "one JSON object per line, a type tag, a message with
/// a role and content parts", so one reader with a per-line format switch is simpler than two
/// readers plus a dispatcher. A line that does not parse, or is a record type the reader does
/// not know (file snapshots, token counts, reasoning), is skipped: a transcript that trails off
/// mid-write must still render what it has.
/// </summary>
public static partial class NativeTranscript
{
    public const int MaxToolChars = 2_000;

    // Preserve the Workspace filter for legacy rollouts without native kinds.
    [GeneratedRegex(@"^<([a-z_]+)>[\s\S]*</\1>\s*$")]
    private static partial Regex WrappedInjection();

    // Claude Code records a collapsed paste in the prompt as <pasted_content id="1a2b">, newline,
    // the pasted text, newline, </pasted_content id="1a2b">, set off by up to two newlines on each
    // side. Its terminal shows the paste without them; left in, every pasted log or stack trace
    // reads as markup in the Workspace. The id is four hex digits and the closing tag repeats it,
    // so only a wrapper the CLI wrote matches, never angle brackets the person typed.
    [GeneratedRegex("""<(/?)pasted_content id="([0-9a-f]{4})">""")]
    private static partial Regex PasteTag();

    /// <summary>The pastes of a prompt: where each starts and ends with the newlines around it, and its text.</summary>
    private static List<(int Start, int End, string Body)> Pastes(string text)
    {
        // All tags are found first and the end of a paste is looked up, so the text is read once.
        var tags = PasteTag().Matches(text);
        var ends = new Dictionary<string, Queue<int>>();
        foreach (Match tag in tags)
            if (tag.Groups[1].Length > 0 && tag.Index > 0 && text[tag.Index - 1] == '\n')
            {
                if (!ends.TryGetValue(tag.Groups[2].Value, out var queue)) ends[tag.Groups[2].Value] = queue = new();
                queue.Enqueue(tag.Index - 1);
            }
        var found = new List<(int, int, string)>();
        var last = 0;
        foreach (Match tag in tags)
        {
            var body = tag.Index + tag.Length + 1;
            if (tag.Groups[1].Length > 0 || tag.Index < last || body > text.Length || text[body - 1] != '\n' ||
                !ends.TryGetValue(tag.Groups[2].Value, out var queue)) continue;
            while (queue.TryPeek(out var early) && early < body) queue.Dequeue();
            if (!queue.TryPeek(out var close)) continue;
            var start = tag.Index;
            while (start > last && tag.Index - start < 2 && text[start - 1] == '\n') start--;
            // The closing tag is one character longer than the opening one, and a newline stands before it.
            var after = close + 1 + tag.Length + 1;
            last = after;
            while (last < text.Length && last - after < 2 && text[last] == '\n') last++;
            found.Add((start, last, text[body..close]));
        }
        return found;
    }

    public static IReadOnlyList<TranscriptEntry> Parse(string? jsonl)
    {
        return Append([], jsonl);
    }

    // Workspace hides native notices. During replacement they must never let a later
    // matching prompt stand in for an unexpected first turn.
    public static string? FirstHandoverTurn(string? jsonl) =>
        Append([], jsonl, verifyingHandover: true).FirstOrDefault(entry => entry is { Role: "user", WorkspaceOnly: false })?.Text;

    public static IReadOnlyList<TranscriptEntry> Append(IReadOnlyList<TranscriptEntry> previous, string? jsonl) =>
        Append(previous, jsonl, verifyingHandover: false);

    private static IReadOnlyList<TranscriptEntry> Append(IReadOnlyList<TranscriptEntry> previous, string? jsonl, bool verifyingHandover)
    {
        var entries = previous.ToList();
        if (string.IsNullOrEmpty(jsonl)) return entries;
        var tasks = new TaskEnds(entries);
        // Line by line rather than Split: Split holds a second copy of the whole text, which
        // doubled what a long transcript cost the backend's heap (#620).
        foreach (var range in jsonl.AsSpan().Split('\n'))
        {
            var line = jsonl.AsMemory(range).TrimEnd('\r');
            if (line.Length == 0 || line.Span[0] != '{') continue;
            try
            {
                using var document = JsonDocument.Parse(line);
                var root = document.RootElement;
                if (root.ValueKind != JsonValueKind.Object) continue;
                if (root.TryGetProperty("type", out var kind) && kind.ValueKind == JsonValueKind.String && kind.GetString() == "agenthub_conversation")
                {
                    var id = root.TryGetProperty("id", out var identity) ? identity.GetString() : null;
                    var gap = root.TryGetProperty("gap", out var flag) && flag.ValueKind == JsonValueKind.True;
                    entries.Add(new TranscriptEntry("boundary", gap ? "Earlier messages could not be joined" : "Conversation cleared", null, id));
                }
                else if (root.TryGetProperty("payload", out var payload) && payload.ValueKind == JsonValueKind.Object)
                    ParseCodexLine(root, payload, entries, verifyingHandover);
                else
                {
                    var first = entries.Count;
                    ParseClaudeLine(root, entries);
                    AddClaudeView(root, first, entries, tasks);
                }
            }
            catch (Exception error) when (error is JsonException or InvalidOperationException or FormatException or ArgumentException)
            {
                // A truncated last line while the agent is still writing, or a cap cut that
                // landed inside a record: nothing to recover from it. The other three come from a
                // field of an unexpected type; one such line must not cost the conversation.
            }
        }
        return entries;
    }

    /// <summary>
    /// The transcript as plain text, for callers that read rather than render: the remote API,
    /// the MCP tools and the chat relays. Append-only in the same way the entries are, so a
    /// character offset into it stays valid as the session goes on.
    /// </summary>
    public static string Render(IReadOnlyList<TranscriptEntry> entries)
    {
        var sb = new StringBuilder();
        foreach (var entry in entries.Where(entry => !entry.WorkspaceOnly))
        {
            if (sb.Length > 0) sb.Append('\n');
            sb.Append("## ").Append(entry.Role switch
            {
                // As long as "User": a caller's position in the text stays right.
                "user" when entry.View?.Role == "note" => "Note",
                "user" => "User",
                "assistant" => "Assistant",
                "tool" => "Tool: " + (entry.Tool ?? "?"),
                "result" => "Result",
                "note" => "Note",
                _ => entry.Role
            }).Append('\n').Append(entry.Text.TrimEnd()).Append('\n');
        }
        return sb.ToString();
    }

    /// <summary>
    /// The last <paramref name="maxChars"/> characters, cut forward to a line boundary so the
    /// first line kept is a whole record. Same rule the session agent applies before uploading.
    /// </summary>
    public static string TrimToLineCap(string jsonl, int maxChars)
    {
        if (jsonl.Length <= maxChars) return jsonl;
        var cut = jsonl[^maxChars..];
        var newline = cut.IndexOf('\n');
        return newline < 0 ? cut : cut[(newline + 1)..];
    }

    // ------------------------------------------------------------------ Claude Code

    private static void ParseClaudeLine(JsonElement root, List<TranscriptEntry> entries)
    {
        var type = root.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
        // A mid-turn human prompt is delivered beside the next tool result as an attachment.
        // Queue operations describe scheduling and can be cancelled; they do not prove delivery.
        if (type == "attachment" && !IsTrue(root, "isSidechain") &&
            root.TryGetProperty("attachment", out var attachment) && attachment.ValueKind == JsonValueKind.Object &&
            StringOr(attachment, "type") == "queued_command" && StringOr(attachment, "commandMode") == "prompt" &&
            IsTrue(attachment, "humanTurn") && attachment.TryGetProperty("origin", out var origin) &&
            StringOr(origin, "kind") == "human")
        {
            AddText(entries, "user", UnwrapPastes(ContentText(attachment, "prompt")), Timestamp(root, "timestamp"));
            return;
        }
        if (type is not ("user" or "assistant")) return;
        // Meta lines are the CLI talking to itself (command caveats, injected tool guidance);
        // sidechains are sub-agents whose turns the main conversation already summarises.
        if (IsTrue(root, "isSidechain")) return;
        if (IsTrue(root, "isMeta"))
        {
            // The CLI keeps source paths in a companion with the same prompt identity. It can
            // arrive in the next HTTP chunk; matching against previous entries avoids a lost image.
            if (IsTrue(root, "turnCompanion") && StringOr(root, "promptId") is { } promptId &&
                root.TryGetProperty("message", out var companion))
            {
                var attachments = PathAttachments(ContentText(companion, "content"));
                var index = entries.FindLastIndex(entry => entry.Role == "user" && entry.PromptId == promptId);
                if (index >= 0 && attachments.Count > 0)
                    entries[index] = WithAttachments(entries[index], attachments);
            }
            return;
        }
        if (!root.TryGetProperty("message", out var message) || message.ValueKind != JsonValueKind.Object) return;
        var at = Timestamp(root, "timestamp");

        if (!message.TryGetProperty("content", out var content)) return;
        if (content.ValueKind == JsonValueKind.String)
        {
            var value = content.GetString();
            // Clear commands are CLI bookkeeping; the Workspace renders its own readable boundary.
            if (type == "user" && value is not null &&
                (value.StartsWith("<command-name>/clear</command-name>", StringComparison.Ordinal) ||
                 value.StartsWith("<command-name>/new</command-name>", StringComparison.Ordinal))) return;
            if (type == "user" && value is not null && !TypedByPerson(root) && ModelCommand(value, out var note))
            {
                if (note is not null) entries.Add(new TranscriptEntry("note", note, at));
                return;
            }
            AddText(entries, type, type == "user" ? UnwrapPastes(value) : value, at);
            return;
        }
        if (content.ValueKind != JsonValueKind.Array) return;

        var first = entries.Count;
        var hasImage = false;
        var files = new List<TranscriptAttachment>();
        var text = new StringBuilder();
        foreach (var part in content.EnumerateArray())
        {
            var partType = StringOr(part, "type");
            switch (partType)
            {
                case "file":
                    if (type == "user" && part.TryGetProperty("source", out var source) &&
                        StringOr(source, "path") is { } sourcePath)
                        files.AddRange(PathAttachments(sourcePath));
                    hasImage = true;
                    break;
                case "image":
                    hasImage = true;
                    break;
                case "text":
                    if (part.TryGetProperty("text", out var textValue) && textValue.ValueKind == JsonValueKind.String)
                    {
                        if (text.Length > 0) text.Append('\n');
                        var value = textValue.GetString();
                        text.Append(type == "user" ? UnwrapPastes(value) : value);
                    }
                    break;
                case "tool_use":
                    Flush(entries, type, text, at);
                    entries.Add(new TranscriptEntry("tool",
                        Clip(part.TryGetProperty("input", out var input) ? input.GetRawText() : ""), at,
                        part.TryGetProperty("name", out var name) ? name.GetString() : null) { CallId = CallId(part, "id") });
                    break;
                case "tool_result":
                    Flush(entries, type, text, at);
                    entries.Add(new TranscriptEntry("result", Clip(ContentText(part, "content")), at)
                    { CallId = CallId(part, "tool_use_id") });
                    break;
            }
        }
        Flush(entries, type, text, at);
        if (type == "user")
        {
            if (hasImage && entries.Count == first) entries.Add(new TranscriptEntry("user", "", at));
            for (var index = first; index < entries.Count; index++)
                if (entries[index].Role == "user")
                    entries[index] = WithAttachments(entries[index] with { PromptId = StringOr(root, "promptId") },
                        PathAttachments(entries[index].Text).Concat(files).ToArray());
        }
    }

    // A live model switch (#478) types `/model <id>` into Claude Code, which records the command
    // and its confirmation as two user lines of exactly this shape. Shown as they are, the
    // Workspace put a markup block, ANSI escapes and all, under "User" as if the person had
    // written it. Anchored on the whole message, so a prompt that merely mentions the tags
    // stays the person's words.
    [GeneratedRegex(@"^<command-name>/model</command-name>\s*<command-message>model</command-message>\s*<command-args>[^<]*</command-args>$")]
    private static partial Regex ModelCommandLine();

    [GeneratedRegex(@"^<local-command-stdout>([\s\S]*)</local-command-stdout>$")]
    private static partial Regex LocalCommandStdout();

    // The confirmation names the model as the CLI labels it, in backticks, and styles the rest of
    // the line with SGR codes (a dim hint when ANTHROPIC_MODEL is set, for one). "Kept model as"
    // is the same command changing nothing.
    [GeneratedRegex(@"^(?:Set model to (?:`([^`\n]+)`|([^\n]+?))(?: and saved\b|\n|$)|Kept model as\b)")]
    private static partial Regex ModelOutcome();

    [GeneratedRegex(@"\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])")]
    private static partial Regex AnsiEscape();

    // Claude Code marks what the person typed with origin.kind "human"; the lines it records for
    // a local command carry no origin. Typing the exact command markup by hand stays a prompt.
    private static bool TypedByPerson(JsonElement root)
        => root.TryGetProperty("origin", out var origin) && StringOr(origin, "kind") == "human";

    /// <summary>
    /// Whether <paramref name="value"/> is one of the lines Claude Code records for <c>/model</c>.
    /// The command line and a "kept" answer are dropped (<paramref name="note"/> null); a switch
    /// becomes the note "Model switched to …". What the Workspace shows for other local commands is decided in
    /// <see cref="AddClaudeView"/>.
    /// </summary>
    private static bool ModelCommand(string value, out string? note)
    {
        note = null;
        if (ModelCommandLine().IsMatch(value)) return true;
        var stdout = LocalCommandStdout().Match(value);
        if (!stdout.Success) return false;
        var outcome = ModelOutcome().Match(AnsiEscape().Replace(stdout.Groups[1].Value, "").TrimStart());
        if (!outcome.Success) return false;
        if (!outcome.Value.StartsWith("Set model to ", StringComparison.Ordinal)) return true;
        var model = (outcome.Groups[1].Success ? outcome.Groups[1].Value : outcome.Groups[2].Value).Trim();
        note = model.Length == 0 ? "Model switched" : "Model switched to " + model;
        return true;
    }

    /// <summary>
    /// The prompt as the CLI's terminal shows it once submitted: a paste of several lines on lines
    /// of its own, a one-line paste inline where it was inserted.
    /// </summary>
    public static string? UnwrapPastes(string? text)
    {
        if (text is null || !text.Contains("<pasted_content id=\"", StringComparison.Ordinal)) return text;
        var sb = new StringBuilder();
        var last = 0;
        var previousMultiline = false;
        foreach (var (start, end, body) in Pastes(text))
        {
            var multiline = body.Contains('\n');
            var typed = text[last..start];
            Join(sb, typed, previousMultiline, typed: true);
            Join(sb, body, multiline || (typed.Length == 0 && previousMultiline), typed: false);
            last = end;
            previousMultiline = multiline;
        }
        Join(sb, text[last..], previousMultiline, typed: true);
        return sb.ToString();
    }

    // The regex took the newlines the CLI put around the paste; what joins the pieces instead is
    // a line break next to a paste of several lines, else a space where two words would touch.
    private static void Join(StringBuilder sb, string piece, bool lineBreak, bool typed)
    {
        if (piece.Length == 0) return;
        if (sb.Length > 0 && lineBreak)
        {
            while (sb.Length > 0 && char.IsWhiteSpace(sb[^1])) sb.Length--;
            if (typed) piece = piece.TrimStart();
            if (piece.Length == 0) return;
            sb.Append('\n');
        }
        else if (sb.Length > 0 && !char.IsWhiteSpace(sb[^1]) && !char.IsWhiteSpace(piece[0])) sb.Append(' ');
        sb.Append(piece);
    }

    // ------------------------------------------------------------------ Codex

    private static bool CodexContext(JsonElement payload, string text, bool verifyingHandover)
    {
        // The CLI labels startup instructions and environment as a user message. A real user
        // can paste exactly the same text, so trust the ordered native kinds over the spelling.
        if (!payload.TryGetProperty("internal_chat_message_metadata_passthrough", out var metadata) ||
            metadata.ValueKind != JsonValueKind.Object || !metadata.TryGetProperty("content_item_kinds", out var kinds))
            return !verifyingHandover && WrappedInjection().IsMatch(text.Trim());

        if (kinds.ValueKind != JsonValueKind.Array || kinds.GetArrayLength() is not (1 or 2) ||
            !payload.TryGetProperty("content", out var content) || content.ValueKind != JsonValueKind.Array ||
            content.GetArrayLength() != kinds.GetArrayLength()) return false;
        foreach (var part in content.EnumerateArray())
            if (part.ValueKind != JsonValueKind.Object || !part.TryGetProperty("type", out var type) ||
                type.ValueKind != JsonValueKind.String || !type.ValueEquals("input_text")) return false;

        if (kinds[0].ValueKind != JsonValueKind.String) return false;
        if (kinds.GetArrayLength() == 2)
            return kinds[0].ValueEquals("agents_md.instructions") && kinds[1].ValueKind == JsonValueKind.String &&
                kinds[1].ValueEquals("environments.environment_context");

        return kinds[0].GetString() switch
        {
            "agents_md.instructions" or "environments.environment_context" => true,
            "shell.user_command" or "skills.selected_skill_instructions" or "generic.turn_aborted"
                or "multi_agent.subagent_notification" => !verifyingHandover,
            _ => false
        };
    }

    private static void ParseCodexLine(JsonElement root, JsonElement payload, List<TranscriptEntry> entries, bool verifyingHandover)
    {
        var lineType = root.TryGetProperty("type", out var lt) ? lt.GetString() : null;
        // event_msg lines repeat what response_item lines already carry; keeping both would
        // show every message twice.
        if (lineType != "response_item") return;
        var at = Timestamp(root, "timestamp");
        var itemType = payload.TryGetProperty("type", out var it) ? it.GetString() : null;
        switch (itemType)
        {
            case "message":
            {
                var role = payload.TryGetProperty("role", out var r) ? r.GetString() : null;
                if (role is not ("user" or "assistant")) return;
                var text = ContentText(payload, "content");
                if (role == "user" && CodexContext(payload, text, verifyingHandover)) return;
                AddText(entries, role, text, at);
                return;
            }
            case "function_call":
            case "custom_tool_call":
                entries.Add(new TranscriptEntry("tool",
                    Clip(StringOr(payload, "arguments") ?? StringOr(payload, "input") ?? ""), at,
                    StringOr(payload, "name")) { CallId = CallId(payload, "call_id") });
                return;
            case "local_shell_call":
                entries.Add(new TranscriptEntry("tool", Clip(ShellCommand(payload)), at, "shell") { CallId = CallId(payload, "call_id") });
                return;
            case "function_call_output":
            case "custom_tool_call_output":
                entries.Add(new TranscriptEntry("result", Clip(ContentText(payload, "output")), at)
                { CallId = CallId(payload, "call_id") });
                return;
        }
    }

    private static string ShellCommand(JsonElement payload)
    {
        if (!payload.TryGetProperty("action", out var action) || action.ValueKind != JsonValueKind.Object) return "";
        if (action.TryGetProperty("command", out var command) && command.ValueKind == JsonValueKind.Array)
            return string.Join(' ', command.EnumerateArray().Select(c => c.GetString() ?? ""));
        return action.GetRawText();
    }

    // ------------------------------------------------------------------ shared

    private static void AddText(List<TranscriptEntry> entries, string role, string? text, DateTime? at)
    {
        if (!string.IsNullOrWhiteSpace(text))
            entries.Add(role == "user" ? WithAttachments(new TranscriptEntry(role, text, at), PathAttachments(text))
                : new TranscriptEntry(role, text, at));
    }

    private static void Flush(List<TranscriptEntry> entries, string role, StringBuilder text, DateTime? at)
    {
        if (text.Length == 0) return;
        AddText(entries, role, text.ToString(), at);
        text.Clear();
    }

    /// <summary>A content part that is either a string or an array of typed text parts.</summary>
    private static string ContentText(JsonElement element, string property)
    {
        if (!element.TryGetProperty(property, out var value)) return "";
        switch (value.ValueKind)
        {
            case JsonValueKind.String:
                return value.GetString() ?? "";
            case JsonValueKind.Array:
                return string.Join('\n', value.EnumerateArray()
                    .Select(part => part.ValueKind == JsonValueKind.String
                        ? part.GetString()
                        : part.ValueKind == JsonValueKind.Object && part.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null)
                    .Where(s => !string.IsNullOrEmpty(s)));
            case JsonValueKind.Object:
                // Codex wraps a tool's output as {content, success}.
                return ContentText(value, "content");
            default:
                return "";
        }
    }

    private static string? CallId(JsonElement item, string key)
        => StringOr(item, key) is { Length: > 0 and <= 128 } id &&
           id.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-') ? id : null;

    private static string? StringOr(JsonElement element, string property)
        => element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static bool IsTrue(JsonElement element, string property)
        => element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var v) && v.ValueKind == JsonValueKind.True;

    private static DateTime? Timestamp(JsonElement element, string property)
        => element.TryGetProperty(property, out var v) && v.ValueKind == JsonValueKind.String
           && DateTime.TryParse(v.GetString(), null, System.Globalization.DateTimeStyles.AdjustToUniversal
               | System.Globalization.DateTimeStyles.AssumeUniversal, out var at)
            ? at : null;

    // The id is part of the materializer's canonical path, not inferred from a basename or a
    // neighbouring turn. Content still goes through the session Files API's access checks.
    [GeneratedRegex(@"(?:^|[\s\[\""'])/[A-Za-z0-9._/-]*/\.agenthub/files/([a-f0-9]{32})/([A-Za-z0-9._-]+)(?=$|[\s\]\""'])")]
    private static partial Regex UploadedImagePath();

    private static IReadOnlyList<TranscriptAttachment> PathAttachments(string text) =>
        UploadedImagePath().Matches(text).Cast<Match>()
            .Where(match => new[] { ".png", ".jpg", ".jpeg", ".webp", ".gif" }
                .Contains(System.IO.Path.GetExtension(match.Groups[2].Value), StringComparer.OrdinalIgnoreCase))
            .Select(match => new TranscriptAttachment(match.Groups[1].Value, match.Groups[2].Value))
            .DistinctBy(file => file.Id).Take(5).ToArray();

    private static TranscriptEntry WithAttachments(TranscriptEntry entry, IReadOnlyList<TranscriptAttachment> files)
    {
        var all = (entry.Attachments ?? []).Concat(files).DistinctBy(file => file.Id).Take(5).ToArray();
        return all.Length == 0 ? entry : entry with { Attachments = all };
    }

    private static string Clip(string text)
        => text.Length <= MaxToolChars ? text : text[..MaxToolChars] + "…";
}
