using AgentHub.Api.Models;
using AgentHub.Api.Services;

namespace AgentHub.Api.Chat;

/// <summary>Platform-neutral chat text helpers: session tags, headers, splitting.</summary>
public static class ChatFormatting
{
    /// <summary>Short session tag shown in chat (first 4 chars of the session id).</summary>
    public static string Tag(string sessionId) => sessionId.Length <= 4 ? sessionId : sessionId[..4];

    /// <summary>Accept the tag as displayed in chat, or its bare session-id prefix.</summary>
    public static string NormalizeTag(string tag)
    {
        var trimmed = tag.Trim();
        return trimmed.StartsWith('#') ? trimmed[1..].Trim() : trimmed;
    }

    /// <summary>True when <paramref name="tag"/> is a non-empty prefix of the session id.</summary>
    public static bool MatchesTag(string tag, string sessionId)
        => MatchesNormalizedTag(NormalizeTag(tag), sessionId);

    private static bool MatchesNormalizedTag(string tag, string sessionId)
        => tag.Length > 0 && sessionId.StartsWith(tag, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Finds the item whose session id matches <paramref name="tag"/> (see MatchesTag).
    /// Match is only non-null when it is UNIQUE; Count carries the number of matches so
    /// callers can tell "no such tag" (0) from "ambiguous — be more specific" (&gt;1).
    /// </summary>
    public static (T? Match, int Count) FindByTag<T>(string tag, IEnumerable<T> items, Func<T, string> sessionId)
    {
        tag = NormalizeTag(tag);
        T? match = default;
        var count = 0;
        foreach (var item in items)
        {
            if (!MatchesNormalizedTag(tag, sessionId(item))) continue;
            count++;
            match = item;
        }
        return (count == 1 ? match : default, count);
    }

    public static string SessionLabel(string sessionId, ChatTitle title)
    {
        var singleLine = new string((title.Text ?? "").Select(c => char.IsControl(c) ? ' ' : c).ToArray());
        var name = string.Join(" ", singleLine.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        if (name.Length == 0) return $"#{Tag(sessionId)}";
        if (name.Length > 80)
        {
            var cut = char.IsHighSurrogate(name[78]) ? 78 : 79;
            name = name[..cut] + "…";
        }
        return $"{name} (#{Tag(sessionId)})";
    }

    /// <summary>
    /// Longest /sessions answer. An account that drives many child sessions gathered about a
    /// hundred lines (#365), which no one reads in a chat and Telegram splits into several messages.
    /// </summary>
    public const int MaxListedSessions = 15;

    /// <summary>
    /// The /sessions answer: sessions that still exist, most recently used first, the active one
    /// marked and always shown. Callers drop deleted sessions before, so no row says "Unknown".
    /// </summary>
    public static string SessionList(IReadOnlyCollection<ChatSessionRow> rows, string usePrefix, int max = MaxListedSessions)
    {
        var ordered = rows.OrderByDescending(r => r.LastActivityAt).ThenBy(r => r.SessionId, StringComparer.Ordinal).ToList();
        var shown = ordered.Take(max).ToList();
        if (ordered.FirstOrDefault(r => r.Active) is { } active && !shown.Contains(active))
            shown[^1] = active;
        var lines = shown.Select(r => $"{SessionLabel(r.SessionId, r.Title)} · {r.Phase}{(r.Active ? " · active" : "")}").ToList();
        if (ordered.Count > shown.Count)
            lines.Add($"… and {ordered.Count - shown.Count} older. {usePrefix}use <tag> switches to any of them.");
        return string.Join("\n", lines);
    }

    /// <summary>
    /// Answer to a message aimed at a deleted session. Without it the reply was either dropped
    /// with a generic "no active session" or, before #365, typed at a session that no longer exists.
    /// </summary>
    public static string DeletedSessionAnswer(string sessionId, ChatTitle title, bool topic, string commandPrefix)
        => (topic
            ? $"🗑 {SessionLabel(sessionId, title)} was deleted. This topic stays as its history."
            : $"🗑 The active session {SessionLabel(sessionId, title)} was deleted.")
           + $" {commandPrefix}sessions lists the remaining ones, {commandPrefix}use <tag> picks one.";

    /// <summary>
    /// Answer to a plain message while the chat is pinned to a session that no longer exists.
    /// No fallback to another session: the user picked this one on purpose, and typing their
    /// message into whichever session spoke last is exactly what the pin is there to prevent.
    /// </summary>
    public static string PinnedSessionGoneAnswer(string sessionId, ChatTitle title, string commandPrefix)
        => $"🗑 The session you selected with {commandPrefix}use, {SessionLabel(sessionId, title)}, was deleted."
           + $" {commandPrefix}sessions lists the remaining ones, {commandPrefix}use <tag> picks one,"
           + $" {commandPrefix}unpin follows the newest session again.";

    /// <summary>Confirmation of /use: says that the choice now holds, and how to undo it.</summary>
    public static string PinnedAnswer(string sessionId, ChatTitle title, string commandPrefix)
        => $"✅ Plain replies now go to {SessionLabel(sessionId, title)} until you choose another."
           + $" Other sessions' messages no longer change this; {commandPrefix}unpin follows the newest session again.";

    /// <summary>True for the argument of "/use auto", the spelled-out form of /unpin.</summary>
    public static bool IsUnpinArgument(string arg) => arg.Trim().Equals("auto", StringComparison.OrdinalIgnoreCase);

    public static string UnpinnedAnswer(bool wasPinned)
        => wasPinned
            ? "✅ Plain replies follow the newest session again: the next session to send a message becomes the active one."
            : "Plain replies already follow the newest session.";

    public static string Header(string sessionId, ChatTitle title) => $"🤖 {SessionLabel(sessionId, title)}";

    // Repeat the origin after splitting: a forwarded continuation must stand on its own.
    public static IReadOnlyList<string> SessionMessages(string sessionId, ChatTitle title, string text, int maxLen = 4000)
    {
        var header = Header(sessionId, title) + "\n";
        return Split(text, maxLen - header.Length).Select(chunk => header + chunk).ToList();
    }

    public static IReadOnlyList<string> BuildAnswerMessages(string sessionId, ChatTitle title, string message)
    {
        var header = Header(sessionId, title) + "\n";
        // Reserve room for continuation counters before splitting the content, so a long
        // first line cannot leave the answer label in an otherwise empty message.
        var chunks = Split(message.Trim(), 4000 - header.Length - 48);
        return chunks.Select((chunk, i) => header +
            (i == 0 ? "💬 The agent says:\n" : $"… ({i + 1}/{chunks.Count})\n") + chunk).ToList();
    }

    /// <summary>
    /// Recognizes a "start a session" chat command ("/new &lt;prompt&gt;" or "!new &lt;prompt&gt;",
    /// case-insensitive) and extracts the prompt (may be empty — the caller answers with
    /// a usage hint then). Anything else is not a new-command.
    /// </summary>
    public static bool TryParseNewCommand(string text, out string prompt)
    {
        prompt = "";
        var trimmed = text.Trim();
        foreach (var prefix in new[] { "/new", "!new" })
        {
            if (!trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
            if (trimmed.Length > prefix.Length && !char.IsWhiteSpace(trimmed[prefix.Length])) continue;
            prompt = trimmed[prefix.Length..].Trim();
            return true;
        }
        return false;
    }

    /// <summary>
    /// Recognizes a "list git projects" chat command ("/repos [query]" or "!repos [query]",
    /// case-insensitive) and extracts the optional search query. Anything else is not a
    /// repos-command.
    /// </summary>
    public static bool TryParseReposCommand(string text, out string query)
    {
        query = "";
        var trimmed = text.Trim();
        foreach (var prefix in new[] { "/repos", "!repos", "/projects", "!projects" })
        {
            if (!trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
            if (trimmed.Length > prefix.Length && !char.IsWhiteSpace(trimmed[prefix.Length])) continue;
            query = trimmed[prefix.Length..].Trim();
            return true;
        }
        return false;
    }

    /// <summary>
    /// Splits leading "+repo" tokens off a /new prompt: "+name +group/name#branch fix it"
    /// → tokens ["name", "group/name#branch"], rest "fix it". Tokens are only recognized
    /// at the START of the prompt so a "+" later in normal prose is left alone. A bare
    /// "+" is not a token.
    /// </summary>
    public static (IReadOnlyList<string> RepoTokens, string Prompt) SplitRepoTokens(string prompt)
    {
        var tokens = new List<string>();
        var rest = prompt.Trim();
        while (rest.StartsWith('+') && rest.Length > 1 && !char.IsWhiteSpace(rest[1]))
        {
            var end = rest.IndexOfAny(new[] { ' ', '\t', '\n', '\r' });
            var token = end < 0 ? rest[1..] : rest[1..end];
            tokens.Add(token);
            rest = end < 0 ? "" : rest[(end + 1)..].TrimStart();
        }
        return (tokens, rest);
    }

    /// <summary>
    /// Derives a session title from a /new prompt: its first line, trimmed to ~48 chars
    /// at a word boundary. Falls back to a generic title for an all-whitespace prompt. Takes the prepared
    /// prompt, as a chat may show it.
    /// </summary>
    public static string TitleFromPrompt(ChatTitle prompt)
    {
        var line = (prompt.Text ?? "").Trim().Split('\n')[0].Trim();
        if (line.Length == 0) return "Chat session";
        if (line.Length <= 48) return line;
        var cut = line.LastIndexOf(' ', 47);
        return (cut > 20 ? line[..cut] : line[..47]).TrimEnd() + "…";
    }

    /// <summary>
    /// Splits text into chunks of at most maxLen, preferring line boundaries; a single
    /// line longer than maxLen is hard-split (never inside a surrogate pair). Blank lines
    /// at chunk boundaries and leading/trailing newlines may be dropped; content lines
    /// are preserved in order.
    /// </summary>
    public static IReadOnlyList<string> Split(string text, int maxLen)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxLen, 1);
        var chunks = new List<string>();
        if (string.IsNullOrEmpty(text)) return chunks;
        var current = new System.Text.StringBuilder();
        foreach (var rawLine in text.Split('\n'))
        {
            var line = rawLine;
            while (line.Length > maxLen) // hard split an overlong line
            {
                if (current.Length > 0) { chunks.Add(current.ToString()); current.Clear(); }
                var cut = maxLen;
                if (cut > 1 && char.IsHighSurrogate(line[cut - 1])) cut--; // keep surrogate pairs intact
                chunks.Add(line[..cut]);
                line = line[cut..];
            }
            if (current.Length + line.Length + 1 > maxLen && current.Length > 0)
            { chunks.Add(current.ToString()); current.Clear(); }
            if (current.Length > 0) current.Append('\n');
            current.Append(line);
        }
        if (current.Length > 0) chunks.Add(current.ToString());
        return chunks;
    }

    /// <summary>
    /// Builds the labeled chat messages for one agent answer (pure — exposed for tests):
    /// the text split into maxLen chunks, the first prefixed with a "The agent says"
    /// label, continuations with a counter. The text itself stays verbatim: no escaping,
    /// no quote prefixes — just a label line per chunk. Shared by the Telegram and
    /// Signal notifiers (both send plain text).
    /// </summary>
    public static IReadOnlyList<string> BuildAnswerMessages(string message, int maxLen = 4000)
    {
        var chunks = Split(message.Trim(), maxLen);
        return chunks.Select((c, i) =>
        {
            var label = i == 0 ? "💬 The agent says:\n" : $"… ({i + 1}/{chunks.Count})\n";
            return label + c;
        }).ToList();
    }

    /// <summary>Below the shortest part any chat sends at once, headers included, so that both answers stay in one message.</summary>
    public const int MaxJoinedAnswers = 3400;
    /// <summary>The longest text of an agent that goes to the chats; they split it into parts.</summary>
    public const int MaxAnswer = 12_000;
    private const string Shortened = "… (full answer in the session)";

    /// <summary>Shortens a long answer.</summary>
    public static string ShortenAnswer(string text, int max = MaxAnswer)
    {
        if (text.Length <= max) return text;
        var cut = Math.Max(0, max - Shortened.Length - 1);
        if (cut > 0 && char.IsHighSurrogate(text[cut - 1])) cut--;
        return (text[..cut].TrimEnd() + " " + Shortened).TrimStart();
    }

    /// <summary>
    /// Two answers as one text, the earlier first (#1090). Only the earlier one is shortened: the later is what the
    /// person has not seen yet, and a chat that refuses a second part must not be the reason it is missing. A later
    /// answer that fills the message on its own leaves only the hint of the earlier.
    /// </summary>
    public static string WithEarlier(string earlier, string later)
    {
        earlier = earlier.Trim();
        later = later.Trim();
        var room = MaxJoinedAnswers - later.Length - 2;
        // A few words say less than the hint alone.
        if (earlier.Length > room) earlier = ShortenAnswer(earlier, room < 110 ? 0 : room);
        return earlier + "\n\n" + later;
    }

    /// <summary>The last message of a delivery that was stopped between its parts (docs/chat-relay.md).</summary>
    public const string PartMissing = "A part of this answer may be missing. Full answer in the session.";

    /// <summary>
    /// Sends the parts of an answer one after the other. <paramref name="allowed"/> is asked before every part after the
    /// first: the chat may have been unlinked or the session deleted meanwhile. <paramref name="send"/> is false when a
    /// part did not arrive. The rest is then not sent, and the chat is told if it can still be reached: also when the
    /// hub shuts down in between.
    /// </summary>
    /// <returns>Whether every part arrived.</returns>
    public static Task<bool> SendPartsAsync(IReadOnlyList<string> parts, Func<CancellationToken, Task<bool>> allowed,
        Func<int, string, CancellationToken, Task<bool>> send, CancellationToken ct, int paceMs = 1100) =>
        SendPartsAsync(parts, allowed, (i, text, _, token) => send(i, text, token), ct, paceMs);

    /// <summary>The third argument distinguishes the fallback from an actual part with the same text.</summary>
    public static async Task<bool> SendPartsAsync(IReadOnlyList<string> parts, Func<CancellationToken, Task<bool>> allowed,
        Func<int, string, bool, CancellationToken, Task<bool>> send, CancellationToken ct, int paceMs = 1100)
    {
        for (var i = 0; i < parts.Count; i++)
        {
            var sent = false;
            try
            {
                if (i > 0)
                {
                    await Task.Delay(paceMs, ct); // The chats tolerate about one message per second.
                    if (!await allowed(ct)) return false;
                }
                sent = await send(i, parts[i], false, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
            if (sent) continue;
            if (i == 0) return false;
            using var last = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            if (await allowed(last.Token)) await send(i, PartMissing, true, last.Token);
            return false;
        }
        return true;
    }

    /// <summary>Answers a reply that was not typed because of a dialog or a draft (docs/chat-relay.md).</summary>
    public static string DialogAnswer(AgentDialogOpenException.Reply takes, string? link) =>
        takes == AgentDialogOpenException.Reply.Draft ? ChatFollowUps.PersonTyped + (link is null ? "" : " " + link) : "Your reply was not sent — " + takes switch
    {
        AgentDialogOpenException.Reply.Number => "reply with the number or exact text of one option, or open the session",
        AgentDialogOpenException.Reply.Unknown => "open the session to check what the agent is waiting for",
        _ => "answer this dialog in the session"
    } + (link is null ? "." : $": {link}");

    /// <summary>
    /// How a session's agent is named in chat text. Null (session gone) reads as "The agent":
    /// the relays serve every runtime, and naming one provider for all of them was wrong for
    /// three of the four.
    /// </summary>
    public static string AgentName(AgentKind? agent) => agent?.ToString() ?? "The agent";

    public static string StatusText(string phase, bool questionPending, string? pendingTool, string? link,
        AgentKind? agent = null)
    {
        var lines = new List<string> { $"Status: {phase}" };
        if (questionPending) lines.Add("💬 Waiting for your reply.");
        if (pendingTool is not null) lines.Add($"🔒 Permission pending: {pendingTool}");
        if (!questionPending && pendingTool is null && phase == "Running") lines.Add($"⏳ {AgentName(agent)} is working.");
        if (!string.IsNullOrEmpty(link)) lines.Add(link);
        return string.Join("\n", lines);
    }
}

/// <summary>One line of the /sessions answer.</summary>
public sealed record ChatSessionRow(string SessionId, ChatTitle Title, string Phase, DateTime LastActivityAt, bool Active);
