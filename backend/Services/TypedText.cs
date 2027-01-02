using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentHub.Api.Services;

/// <summary>
/// Somebody's text on its way into an agent CLI. In a terminal a control character is a key, whoever wrote it, so a
/// text keeps only its line breaks and tabs. Cleaned where a text is accepted and again where a pod gets it: rows
/// stored by an older hub wait in the database. The pod does the same (agent-runtime/common/typed-text.js).
/// </summary>
public static partial class TypedText
{
    private const int MaxName = 300;

    public static string Clean(string text)
    {
        var kept = new StringBuilder(text.Length);
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (c == '\r' && i + 1 < text.Length && text[i + 1] == '\n') continue;
            if (c is '\r' or '\v' or '\f' or '\u0085' or '\u2028' or '\u2029') c = '\n';
            if (!char.IsControl(c) || c is '\n' or '\t') kept.Append(c);
        }
        // Afterwards, like in the pod: only then are the characters next to each other that stay. Unseen at the start
        // of a line, format characters would hide where it begins or turn its reading direction. Some take two chars.
        text = kept.ToString();
        kept.Clear();
        for (var i = 0; i < text.Length; i++)
        {
            while ((kept.Length == 0 || kept[^1] == '\n') && Rune.TryGetRuneAt(text, i, out var rune)
                   && Rune.GetUnicodeCategory(rune) == UnicodeCategory.Format)
                if ((i += rune.Utf16SequenceLength) == text.Length) return kept.ToString();
            kept.Append(text[i]);
        }
        return kept.ToString();
    }

    /// <summary>The body of a message under a header of ours. A line in it that looks like such a header is indented, so
    /// that nobody can write in somebody else's name. Done on handover only: the page shows what was sent.</summary>
    public static string Body(string text) => OwnHeader().Replace(Clean(text), "    ");

    [GeneratedRegex(@"^(?! {4})(?=[^\S\n]*\[[^\S\n]*(?:AgentHub|Reply from))", RegexOptions.Multiline | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex OwnHeader();

    /// <summary>For a text typed as plain keys: there a tab is the key that completes or switches something.</summary>
    public static string Keys(string text) => Clean(text).Replace('\t', ' ');

    /// <summary>One bracketed paste. The text has no control character left that could end it early.</summary>
    public static string Paste(string text) => $"\e[200~{Clean(text)}\e[201~";

    /// <summary>A name inside a line of ours. It must not be able to end that line or what quotes it there.</summary>
    public static string? Name(string? name)
    {
        if (name is null) return null;
        var line = Keys(name).Replace('\n', ' ').Replace('[', '(').Replace(']', ')').Replace('"', '\'').Trim();
        return line.Length > MaxName ? line[..MaxName] : line;
    }

    /// <summary>A reply from a chat under the name of who wrote it. The further lines are indented, so that none of
    /// them looks like a line of ours with somebody else's name.</summary>
    public static string Reply(string name, string text) => $"[Reply from {name}] {Clean(text).Trim().Replace("\n", "\n    ")}";
}
