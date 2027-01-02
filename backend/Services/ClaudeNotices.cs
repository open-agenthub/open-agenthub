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

/// <summary>What the Workspace shows for an entry instead of its own role and text.</summary>
public sealed record WorkspaceView(string Role, string Text, TranscriptNotice? Notice = null);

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

    // (?>\s*) takes the space between two parts as a whole.
    [GeneratedRegex(@"^(?>\s*)(?:<command-message>[^<]*</command-message>(?>\s*))?<command-name>(/[^<\s]+)</command-name>(?>\s*)(?:<command-message>[^<]*</command-message>(?>\s*))?(?:<command-args>([\s\S]*)</command-args>)?(?>\s*)$")]
    private static partial Regex CommandLine();

    /// <summary>
    /// Says how the Workspace shows what a line just became, <paramref name="first"/> being its first entry,
    /// and adds an entry for what 1.41 passed over. Never changes what the entries themselves say.
    /// </summary>
    private static void AddClaudeView(JsonElement root, int first, List<TranscriptEntry> entries, TaskEnds tasks)
    {
        // The session agent's copy of what a person sent in chat mode is theirs whatever it contains.
        if (IsTrue(root, "isSidechain") || IsTrue(root, "agenthub_echo") || ClaudeView(root, tasks.Until(first)) is not { } found) return;
        var at = Timestamp(root, "timestamp");
        // One line of the CLI is one message, so one entry. More, and it is something else.
        if (entries.Count == first + 1 && entries[first].Role is "user" or "note") entries[first] = entries[first] with { View = found.View, Task = found.Task };
        else if (entries.Count == first)
            entries.Add(new TranscriptEntry(found.View.Role, found.View.Text, at) { View = found.View, Task = found.Task, WorkspaceOnly = true });
    }

    private static (WorkspaceView View, (string, bool)? Task)? ClaudeView(JsonElement root, TaskEnds tasks)
    {
        switch (StringOr(root, "type"))
        {
            // A task that ends while the agent works is delivered beside the next tool result. One stopped in
            // /tasks is recorded without an origin; its mode names it then. A person's own message never is one.
            case "attachment" when root.TryGetProperty("attachment", out var queued) && StringOr(queued, "type") == "queued_command" &&
                                   (OriginKind(queued) ?? StringOr(queued, "commandMode")) == "task-notification":
                return Task(ContentText(queued, "prompt"), duringTurn: true, tasks);
            case "system" when StringOr(root, "subtype") == "local_command":
                return Only(Command(StringOr(root, "content") ?? ""));
            // Chat mode's stream, which is read here when there is no native file, says it in fields.
            case "system" when StringOr(root, "subtype") == "task_notification":
                return Only(TaskView(StringOr(root, "summary") ?? "", StringOr(root, "status"), StringOr(root, "task_id"), StringOr(root, "output_file"), "", ""));
            case "user" when root.TryGetProperty("message", out var message) && message.ValueKind == JsonValueKind.Object:
                return User(root, message, tasks);
            default:
                return null;
        }
    }

    private static (WorkspaceView, (string, bool)?)? Only(WorkspaceView? view) => view is null ? null : (view, null);

    private static (WorkspaceView, (string, bool)?)? User(JsonElement root, JsonElement message, TaskEnds tasks)
    {
        if (IsTrue(root, "isMeta"))
            // Without a line for it the agent seems to start working by itself. Other meta lines are
            // guidance for the model, a hook's answer among them, and stay hidden.
            return StringOr(root, "turnOrigin") == "scheduled" ? Only(Note("scheduled", "Scheduled prompt", null, ContentText(message, "content"), MaxToolChars)) : null;
        if (!message.TryGetProperty("content", out var content) || content.ValueKind is not (JsonValueKind.String or JsonValueKind.Array)) return null;
        // An image or a file is a person's; so is anything that is no plain text.
        if (content.ValueKind == JsonValueKind.Array && content.EnumerateArray().Any(part => StringOr(part, "type") != "text")) return null;

        var text = ContentText(message, "content");
        var origin = OriginKind(root);
        var source = StringOr(root, "promptSource");
        if (origin == "human" || source is not (null or "system"))
        {
            // A command or skill of the person's own. Typed text carries a promptSource, so the same
            // markup written or pasted by hand is left alone. 1.41 took a typed text for the CLI's when
            // it was one of its lines about /clear or /model; it is shown as written.
            if (source is null && CommandLine().Match(text) is { Success: true } own)
                return own.Groups[1].Value is "/clear" or "/new" ? null : Only(new("user", CommandText(own)));
            return content.ValueKind == JsonValueKind.String && (Clears(text) || ModelCommand(text, out _)) ? Only(new("user", text)) : null;
        }
        // Chat mode's stream marks its own lines "isSynthetic" and a summary not otherwise. The mark says
        // who wrote it, the text only which of them it is.
        if (IsTrue(root, "isCompactSummary") || IsTrue(root, "isSynthetic") && text.StartsWith("This session is being continued from a previous conversation", StringComparison.Ordinal))
            return Only(Note("compaction", "Earlier conversation was summarised", null, text, MaxSummaryChars));
        if (IsTrue(root, "isSynthetic")) return Only(Note("system", "System message", null, text, MaxToolChars));
        if (origin == "task-notification") return Task(text, duringTurn: false, tasks);
        // A plugin submits what somebody sent: messages from other agents arrive this way.
        if (origin == "plugin") return null;
        // A source this version does not know is still not the person. A line that names no source at all
        // stays theirs, as older CLIs wrote it.
        if (origin is not null) return Only(Note("system", "System message", null, text, MaxToolChars));
        if (root.TryGetProperty("local_command_run", out var run) && run.ValueKind == JsonValueKind.Object)
        {
            var output = Whole(text.Trim(), "local-command-stdout") ?? Whole(text.Trim(), "local-command-stderr") ?? text;
            return Only(Note("command", "Command: " + OneLine($"/{StringOr(run, "command")} {StringOr(run, "args")}"), null, output, MaxToolChars));
        }
        // A line without what the CLI puts on every one of its own is not taken for one either.
        return source is null && root.TryGetProperty("isSidechain", out _) ? Only(Command(text)) : null;
    }

    private static string? OriginKind(JsonElement element)
        => element.TryGetProperty("origin", out var origin) ? StringOr(origin, "kind") : null;

    private static bool Clears(string text)
        => text.StartsWith("<command-name>/clear</command-name>", StringComparison.Ordinal) || text.StartsWith("<command-name>/new</command-name>", StringComparison.Ordinal);

    private static WorkspaceView? Command(string text)
    {
        // Clear commands are CLI bookkeeping; the Workspace renders its own readable boundary.
        if (Clears(text)) return null;
        if (ModelCommand(text, out var model)) return model is null ? null : new("note", model);
        if (CommandLine().Match(text) is { Success: true } command) return new("note", "Command: " + OneLine(CommandText(command)), new("command"));
        var trimmed = text.Trim();
        if (Whole(trimmed, "bash-input") is { } shell) return new("note", "Shell: " + OneLine(shell), new("command"));
        string? output = null;
        if (Whole(trimmed, "local-command-stdout") is { } stdout) output = stdout;
        else if (Whole(trimmed, "local-command-stderr") is { } stderr) output = stderr;
        else if (trimmed.StartsWith("<bash-stdout>", StringComparison.Ordinal) && trimmed.EndsWith("</bash-stderr>", StringComparison.Ordinal))
            output = Between(trimmed, "bash-stdout") + "\n" + Between(trimmed, "bash-stderr");
        if (output is null) return null;
        output = AnsiEscape().Replace(output, "").Trim();
        return Note("output", "Command output: " + (output.Length == 0 ? "none" : OneLine(output.Split('\n', 2)[0])), null, output, MaxToolChars);
    }

    private static string CommandText(Match command)
        => (command.Groups[1].Value + " " + command.Groups[2].Value.Trim()).TrimEnd();

    // The CLI records a task's end either beside a tool result or as a line of its own. Should it do
    // both, one is shown. The whole text decides, not the task's id: an agent that is sent on its
    // way again ends a second time under the same id. One against one: a second line needs a second
    // attachment to be a repetition.
    private static (WorkspaceView, (string, bool)?) Task(string text, bool duringTurn, TaskEnds tasks)
    {
        var view = TaskView(text);
        return (tasks.Open(text, duringTurn) > 0 ? view with { Notice = view.Notice! with { Repeated = true } } : view, (text, duringTurn));
    }

    /// <summary>The ends of tasks read so far, counted by their text, so that each entry is read once.</summary>
    private sealed class TaskEnds(List<TranscriptEntry> entries)
    {
        private readonly Dictionary<(string Text, bool DuringTurn, bool Repeated), int> _count = [];
        private int _read;

        /// <summary>Counts the entries before <paramref name="first"/>; those of the line being read are not finished yet.</summary>
        public TaskEnds Until(int first)
        {
            for (; _read < first; _read++)
                if (entries[_read] is { Task: { } task, View.Notice: { } notice })
                    _count[(task.Text, task.DuringTurn, notice.Repeated)] = _count.GetValueOrDefault((task.Text, task.DuringTurn, notice.Repeated)) + 1;
            return this;
        }

        public int Open(string text, bool duringTurn)
            => _count.GetValueOrDefault((text, !duringTurn, false)) - _count.GetValueOrDefault((text, duringTurn, true));
    }

    // <task-notification> with the parts id, output-file, status, summary and, depending on the task,
    // note, event and result. Every part can be missing; what is not understood stays in the body.
    private static WorkspaceView TaskView(string text)
    {
        var parts = new[] { "note", "event", "result" }.Select(part => Decoded(Between(text, part))?.Trim()).Where(value => !string.IsNullOrEmpty(value));
        return TaskView(Decoded(Between(text, "summary")) ?? "", Between(text, "status"), Between(text, "task-id"),
            Decoded(Between(text, "output-file")), string.Join("\n\n", parts), text);
    }

    private static WorkspaceView TaskView(string summaryText, string? status, string? id, string? file, string details, string text)
    {
        var summary = OneLine(summaryText, MaxToolChars);
        if (summary.Length == 0) return Note("task", "Background task", null, text, MaxToolChars);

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
        return Note("task", title, state, body.ToString(), MaxToolChars);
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

    private static WorkspaceView Note(string kind, string title, string? state, string body, int limit)
    {
        // A NUL cannot be stored as JSON in Postgres.
        body = AnsiEscape().Replace(body, "").Replace("\0", "").Trim();
        if (body.Length > limit) body = Cut(body, limit) + "…";
        return new("note", title, new(kind, state, body.Length == 0 ? null : body));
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
