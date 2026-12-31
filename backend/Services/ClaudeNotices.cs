using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AgentHub.Api.Services;

/// <summary>What the CLI itself put into the conversation, for a reader that can fold it.</summary>
/// <param name="Kind"><c>task</c>, <c>compaction</c>, <c>command</c>, <c>output</c>,
/// <c>scheduled</c> or <c>system</c>.</param>
/// <param name="State">Of a background task: <c>finished</c>, <c>failed</c> or <c>stopped</c>.</param>
/// <param name="Body">Plain text behind the entry's one line; untrusted, never markup.</param>
/// <param name="Repeated">The same end of a task was shown before; a reader leaves this one out.</param>
public sealed record TranscriptNotice(string Kind, string? State = null, string? Body = null, bool Repeated = false);

// Claude Code records its own messages as lines of type "user" (#1000, docs/design/claude-notices.md).
// Which of them a person wrote is decided by what the CLI recorded beside the text, never by the
// text: people paste such blocks to ask about them.
public static partial class NativeTranscript
{
    public const int MaxSummaryChars = 20_000;
    private const int MaxTitleChars = 200;

    [GeneratedRegex(@"^(Background command|Task|Agent|Monitor event|Monitor):? ""([\s\S]+)""([\s\S]*)$")]
    private static partial Regex TaskSummary();

    [GeneratedRegex(@"\bexit code (-?\d{1,10})\b")]
    private static partial Regex ExitCode();

    [GeneratedRegex(@"^\s*(?:<command-message>[^<]*</command-message>\s*)?<command-name>(/[^<\s]+)</command-name>\s*(?:<command-message>[^<]*</command-message>\s*)?(?:<command-args>([\s\S]*)</command-args>)?\s*$")]
    private static partial Regex CommandLine();

    /// <summary>
    /// Adds what a line the CLI wrote on its own says, and returns true when it was one, including
    /// those that say nothing worth showing. False: a person's or the agent's words.
    /// </summary>
    private static bool ParseClaudeNotice(JsonElement root, string? type, List<TranscriptEntry> entries)
    {
        // The session agent's copy of what a person sent in chat mode is theirs whatever it contains.
        if (type is not ("user" or "system" or "attachment") || IsTrue(root, "isSidechain") || IsTrue(root, "agenthub_echo")) return false;
        var at = Timestamp(root, "timestamp");
        if (type == "attachment")
        {
            // A task that ends while the agent works is delivered beside the next tool result.
            if (!root.TryGetProperty("attachment", out var queued) || StringOr(queued, "type") != "queued_command") return false;
            // A task stopped in /tasks is recorded without an origin; its mode names it then. A person's
            // own message never is one.
            if ((OriginKind(queued) ?? StringOr(queued, "commandMode")) != "task-notification") return false;
            AddTask(ContentText(queued, "prompt"), at, entries, duringTurn: true);
            return true;
        }
        if (type == "system")
        {
            var first = entries.Count;
            switch (StringOr(root, "subtype"))
            {
                case "local_command":
                    AddCommandNotice(StringOr(root, "content") ?? "", at, entries);
                    break;
                // Chat mode's stream, which is read here when there is no native file, says it in fields.
                case "task_notification":
                    entries.Add(TaskNotice(StringOr(root, "summary") ?? "", StringOr(root, "status"), StringOr(root, "task_id"),
                        StringOr(root, "output_file"), "", "", at));
                    break;
            }
            for (var index = first; index < entries.Count; index++) entries[index] = entries[index] with { WorkspaceOnly = true };
            return true;
        }
        if (!root.TryGetProperty("message", out var message) || message.ValueKind != JsonValueKind.Object) return false;
        if (IsTrue(root, "isMeta"))
        {
            // Without a line for it the agent seems to start working by itself. Other meta lines are
            // guidance for the model, a hook's answer among them, and stay hidden.
            if (StringOr(root, "turnOrigin") != "scheduled") return false;
            entries.Add(Notice("scheduled", "Scheduled prompt", null, ContentText(message, "content"), MaxToolChars, at) with { WorkspaceOnly = true });
            return true;
        }
        if (message.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.Array &&
            content.EnumerateArray().Any(part => StringOr(part, "type") == "tool_result")) return false;

        var text = ContentText(message, "content");
        // Clear commands are CLI bookkeeping; the Workspace renders its own readable boundary.
        if (text.StartsWith("<command-name>/clear</command-name>", StringComparison.Ordinal) ||
            text.StartsWith("<command-name>/new</command-name>", StringComparison.Ordinal)) return true;
        // Chat mode's stream marks its own lines "isSynthetic" and a summary not otherwise. The mark says
        // who wrote it, the text only which of them it is.
        if (IsTrue(root, "isSynthetic") && !text.StartsWith("This session is being continued from a previous conversation", StringComparison.Ordinal))
        {
            entries.Add(Notice("system", "System message", null, text, MaxToolChars, at));
            return true;
        }
        if (IsTrue(root, "isCompactSummary") || IsTrue(root, "isSynthetic"))
        {
            entries.Add(Notice("compaction", "Earlier conversation was summarised", null, text, MaxSummaryChars, at));
            return true;
        }
        if (root.TryGetProperty("origin", out var origin) && origin.ValueKind == JsonValueKind.Object)
        {
            switch (StringOr(origin, "kind"))
            {
                case "task-notification":
                    AddTask(text, at, entries, duringTurn: false);
                    return true;
                case "human":
                    // A command or skill of the person's own. Typed text carries a promptSource, so
                    // the same markup written or pasted by hand is left alone.
                    if (StringOr(root, "promptSource") is null && CommandLine().Match(text) is { Success: true } own)
                    {
                        AddText(entries, "user", CommandText(own), at, recorded: text);
                        return true;
                    }
                    return false;
                case "plugin":
                    // A plugin submits what somebody sent: messages from other agents arrive this way.
                    return false;
                case null:
                    return false;
                // A source this version does not know is still not the person, unless the prompt was typed
                // or sent. A line that names no source at all stays theirs, as older CLIs wrote it.
                case var _ when StringOr(root, "promptSource") is null or "system":
                    entries.Add(Notice("system", "System message", null, text, MaxToolChars, at));
                    return true;
                default:
                    return false;
            }
        }
        if (root.TryGetProperty("local_command_run", out var run) && run.ValueKind == JsonValueKind.Object)
        {
            var output = Whole(text.Trim(), "local-command-stdout") ?? Whole(text.Trim(), "local-command-stderr") ?? text;
            entries.Add(Notice("command", "Command: " + OneLine($"/{StringOr(run, "command")} {StringOr(run, "args")}"), null, output, MaxToolChars, at, text));
            return true;
        }
        // Chat mode and unattended runs record a prompt without an origin, but with its source. A line
        // without what the CLI puts on every one of its own is not taken for one either.
        return StringOr(root, "promptSource") is null && root.TryGetProperty("isSidechain", out _) &&
               AddCommandNotice(text, at, entries);
    }

    private static string? OriginKind(JsonElement element)
        => element.TryGetProperty("origin", out var origin) ? StringOr(origin, "kind") : null;

    private static bool AddCommandNotice(string text, DateTime? at, List<TranscriptEntry> entries)
    {
        if (ModelCommand(text, out var model))
        {
            if (model is not null) entries.Add(new TranscriptEntry("note", model, at));
            return true;
        }
        if (CommandLine().Match(text) is { Success: true } command)
        {
            if (command.Groups[1].Value is not ("/clear" or "/new"))
                entries.Add(new TranscriptEntry("note", "Command: " + OneLine(CommandText(command)), at) { Notice = new("command"), Recorded = text });
            return true;
        }
        var trimmed = text.Trim();
        if (Whole(trimmed, "bash-input") is { } shell)
        {
            entries.Add(new TranscriptEntry("note", "Shell: " + OneLine(shell), at) { Notice = new("command"), Recorded = text });
            return true;
        }
        string? output = null;
        if (Whole(trimmed, "local-command-stdout") is { } stdout) output = stdout;
        else if (Whole(trimmed, "local-command-stderr") is { } stderr) output = stderr;
        else if (trimmed.StartsWith("<bash-stdout>", StringComparison.Ordinal) && trimmed.EndsWith("</bash-stderr>", StringComparison.Ordinal))
            output = Between(trimmed, "bash-stdout") + "\n" + Between(trimmed, "bash-stderr");
        if (output is null) return false;
        output = AnsiEscape().Replace(output, "").Trim();
        entries.Add(Notice("output", "Command output: " + (output.Length == 0 ? "none" : OneLine(output.Split('\n', 2)[0])), null, output, MaxToolChars, at, text));
        return true;
    }

    private static string CommandText(Match command)
        => (command.Groups[1].Value + " " + command.Groups[2].Value.Trim()).TrimEnd();

    // The CLI records a task's end either beside a tool result or as a line of its own. Should it do
    // both, one is shown. The whole text decides, not the task's id: an agent that is sent on its
    // way again ends a second time under the same id. The second one stays in the list, marked: the
    // plain text prints a line where 1.41 did.
    private static void AddTask(string text, DateTime? at, List<TranscriptEntry> entries, bool duringTurn)
    {
        var entry = TaskNotice(text, at) with { SourceKind = duringTurn ? "attachment" : "line", WorkspaceOnly = duringTurn };
        // One against one: a second line needs a second attachment to be a repetition.
        var open = 0;
        foreach (var other in entries.Where(other => other.SourceKind is not null && other.Recorded == entry.Recorded))
            open += other.SourceKind != entry.SourceKind && !other.Notice!.Repeated ? 1 : other.SourceKind == entry.SourceKind && other.Notice!.Repeated ? -1 : 0;
        if (open > 0) entry = entry with { Notice = entry.Notice! with { Repeated = true } };
        entries.Add(entry);
    }

    // <task-notification> with the parts id, output-file, status, summary and, depending on the task,
    // note, event and result. Every part can be missing; what is not understood stays in the body.
    private static TranscriptEntry TaskNotice(string text, DateTime? at)
    {
        var parts = new[] { "note", "event", "result" }.Select(part => Decoded(Between(text, part))?.Trim()).Where(value => !string.IsNullOrEmpty(value));
        return TaskNotice(Decoded(Between(text, "summary")) ?? "", Between(text, "status"), Between(text, "task-id"),
            Decoded(Between(text, "output-file")), string.Join("\n\n", parts), text, at);
    }

    private static TranscriptEntry TaskNotice(string summaryText, string? status, string? id, string? file, string details, string text, DateTime? at)
    {
        var summary = OneLine(summaryText, MaxToolChars);
        if (summary.Length == 0) return Notice("task", "Background task", null, text, MaxToolChars, at);

        var state = status?.Trim() switch
        {
            "completed" => "finished",
            "failed" => "failed",
            "stopped" or "killed" or "cancelled" or "canceled" => "stopped",
            _ => null
        };
        string title;
        var known = TaskSummary().Match(summary);
        if (known.Success && state is not null)
        {
            var name = known.Groups[1].Value is "Background command" or "Task" ? "Background task" : known.Groups[1].Value;
            title = $"{name} {state}: {OneLine(known.Groups[2].Value)}{Why(state, known.Groups[3].Value)}";
        }
        else if (known.Success) title = $"{known.Groups[1].Value}: {OneLine(known.Groups[2].Value)}";
        else title = (state is null ? "Background task: " : $"Background task {state}: ") + OneLine(summary);

        var body = new StringBuilder(details);
        if (details.Length > 0) body.Append("\n\n");
        body.Append(summary);
        if (id?.Trim() is { Length: > 0 }) body.Append("\nTask: ").Append(OneLine(id));
        if (file?.Trim() is { Length: > 0 }) body.Append("\nOutput: ").Append(OneLine(file));
        return Notice("task", title, state, body.ToString(), MaxToolChars, at, text);
    }

    // What a person looks for first: the exit code, or that a limit and not somebody stopped it. A
    // success needs neither, its code is always 0.
    private static string? Why(string state, string rest)
    {
        if (state == "finished") return null;
        if (ExitCode().Match(rest) is { Success: true } exit) return $" (exit code {exit.Groups[1].Value})";
        return StoppedBecause().Match(rest) is { Success: true } reason ? $" ({OneLine(reason.Groups[1].Value)})" : null;
    }

    [GeneratedRegex(@"^\s*was (?:stopped|killed) (\S.*)$")]
    private static partial Regex StoppedBecause();

    private static TranscriptEntry Notice(string kind, string title, string? state, string body, int limit, DateTime? at, string? recorded = null)
    {
        recorded ??= body;
        body = AnsiEscape().Replace(body, "").Trim();
        if (body.Length > limit) body = Cut(body, limit) + "…";
        return new("note", title, at) { Notice = new(kind, state, body.Length == 0 ? null : body), Recorded = UnwrapPastes(recorded) };
    }

    // Plain searches instead of an XML parser: the block is not XML, its values are free text that a
    // command or another agent produced, and a broken one must still leave a readable line.
    private static string? Between(string text, string tag)
    {
        var open = $"<{tag}>";
        var start = text.IndexOf(open, StringComparison.Ordinal);
        if (start < 0) return null;
        start += open.Length;
        var end = text.IndexOf($"</{tag}>", start, StringComparison.Ordinal);
        return end < 0 ? null : text[start..end];
    }

    private static string? Whole(string text, string tag)
        => text.StartsWith($"<{tag}>", StringComparison.Ordinal) && text.EndsWith($"</{tag}>", StringComparison.Ordinal)
            ? text[(tag.Length + 2)..^(tag.Length + 3)] : null;

    private static string? Decoded(string? text) => WebUtility.HtmlDecode(text);

    private static string OneLine(string? text, int limit = MaxTitleChars)
    {
        var line = Spaces().Replace(AnsiEscape().Replace(text ?? "", ""), " ").Trim();
        return line.Length <= limit ? line : Cut(line, limit) + "…";
    }

    [GeneratedRegex(@"[\s\x00-\x1F\x7F]+")]
    private static partial Regex Spaces();

    // Never between the two halves of an emoji: a lone half is not valid text for Postgres or JSON.
    private static string Cut(string text, int length)
        => text[..(char.IsHighSurrogate(text[length - 1]) ? length - 1 : length)];
}
