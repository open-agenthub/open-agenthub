using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentHub.Api.Chat;

/// <summary>
/// Recognises a message from chat among the prompts that an agent says are still waiting (#1121). Keyed with the
/// session's callback token, because the plain hash of a short message can be guessed. Kept only with the row of the
/// message, and never logged. The same rule is in agent-runtime/common/waiting-prompts.js; one fixture holds both to it.
/// </summary>
public static partial class ChatPromptKey
{
    // Written out: \s and \b mean different characters in the two languages.
    [GeneratedRegex("</?pasted_content(?: [^>]*)?>", RegexOptions.CultureInvariant)]
    private static partial Regex Wrapper();
    [GeneratedRegex("[ \\t\\r\\n\\f\\v]+", RegexOptions.CultureInvariant)]
    private static partial Regex Space();

    public static string Text(string prompt) => Space().Replace(Wrapper().Replace(prompt, " "), " ").Trim(' ');

    public static string For(string prompt, string callbackToken) =>
        Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes(callbackToken), Encoding.UTF8.GetBytes(Text(prompt))))[..32];
}
