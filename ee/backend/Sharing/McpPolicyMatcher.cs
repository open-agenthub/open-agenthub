// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using System.Text.RegularExpressions;
using AgentHub.Api.Models;

namespace AgentHub.Api.Ee.Sharing;

public static partial class McpPolicyMatcher
{
    /// <summary>Whether the policy blocks anything at all; null is "no policy".</summary>
    public static bool Restricts(SessionMcpPolicy? policy) =>
        policy is not null && (policy.BlockedServers.Count > 0 || policy.BlockedTools.Count > 0);

    /// <summary>
    /// Whether a tool call, named as <paramref name="agent"/>'s runtime names it, is blocked by
    /// names as the owner typed them: configured server names, and tool names in the
    /// <c>mcp__server__tool</c> form. Both sides go through <see cref="NormalizeMcpName"/>, because
    /// a runtime does not hand the hook the configured spelling: Claude reports the server
    /// "ops.tools" as <c>mcp__ops_tools__…</c>.
    /// </summary>
    public static bool IsBlocked(
        AgentKind agent,
        string toolName,
        IReadOnlyCollection<string> blockedServers,
        IReadOnlyCollection<string> blockedTools)
    {
        ArgumentNullException.ThrowIfNull(toolName);
        ArgumentNullException.ThrowIfNull(blockedServers);
        ArgumentNullException.ThrowIfNull(blockedTools);

        // A longer name is none that Codex made, and the plain comparison below costs the same for every length.
        if (agent == AgentKind.Codex && toolName.Length <= CodexReportedLength)
            return IsBlockedForCodex(toolName, blockedServers, blockedTools);

        var tool = NormalizeMcpName(agent, toolName);
        if (blockedTools.Any(blocked => string.Equals(NormalizeMcpName(agent, blocked), tool, StringComparison.Ordinal)))
            return true;

        foreach (var server in blockedServers)
        {
            if (string.IsNullOrEmpty(server))
                continue;

            var serverTool = $"mcp__{NormalizeMcpName(agent, server)}";
            if (string.Equals(tool, serverTool, StringComparison.Ordinal)
                || tool.StartsWith(serverTool + "__", StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    // Codex 0.180.0 (codex-mcp/src/tools.rs, and verified with the real CLI): a tool name has at most
    // 128 characters, two of them for the separator, and a name that is taken or too long ends in
    // "_" and 12 hex digits of a hash.
    private const int CodexHashLength = 12;
    private const int CodexSuffixLength = CodexHashLength + 1;
    private const string CodexPrefix = "mcp__";

    /// <summary>Above every name Codex reports, with room for a later version that allows more.</summary>
    private const int CodexReportedLength = 256;

    /// <summary>A server name is compared up to here. Longer than a reported name, so what follows can
    /// only matter through the underscores that are dropped at its end.</summary>
    private const int CodexServerLength = CodexReportedLength + 44;

    /// <summary>The characters for server and tool together. The prefix is no part of them when a
    /// Codex feature leaves it out of the model's names; a hook gets it all the same.</summary>
    private static ReadOnlySpan<int> CodexNameLengths => [126, 126 + 5];

    /// <summary>
    /// Codex does not report one fixed spelling: the same tool is <c>mcp__x_y__ping</c>, or
    /// <c>mcp__x_y_bb9866f7ffcd__ping</c> once a server "x_y" stands beside "x-y", and a long name is
    /// cut. Every spelling a blocked name can have counts as blocked. The hash is that of the
    /// configured name, and the owner may have typed the name the session shows instead, so a block
    /// covers both servers: too much rather than too little. Only blocks are read this way. An allow
    /// rule stays an exact name.
    /// </summary>
    private static bool IsBlockedForCodex(
        string toolName, IReadOnlyCollection<string> blockedServers, IReadOnlyCollection<string> blockedTools)
    {
        var reported = NormalizeMcpName(AgentKind.Codex, toolName);
        foreach (var blocked in blockedTools)
        {
            var name = NormalizeMcpName(AgentKind.Codex, blocked);
            if (string.Equals(name, reported, StringComparison.Ordinal)) return true;
            if (!name.StartsWith(CodexPrefix, StringComparison.Ordinal)) continue;
            // A name may contain "__" itself, so every separator can be the one after the server. Past
            // the compared length they all give the same server, so the first one there is the last.
            for (var at = name.IndexOf("__", CodexPrefix.Length, StringComparison.Ordinal); at > 0 && at + 2 < name.Length;
                 at = name.IndexOf("__", at + 1, StringComparison.Ordinal))
            {
                if (MatchesCodexName(name.AsSpan(CodexPrefix.Length, at - CodexPrefix.Length), name.AsSpan(at + 2), reported))
                    return true;
                if (at > CodexPrefix.Length + CodexServerLength) break;
            }
        }

        foreach (var server in blockedServers)
        {
            // No tool: the whole server.
            if (!string.IsNullOrWhiteSpace(server)
                && MatchesCodexName(NormalizeMcpName(AgentKind.Codex, server), default, reported))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>Whether <paramref name="reported"/> is a spelling of this server and tool, or with an
    /// empty <paramref name="tool"/> of any tool of the server. Works on the stack: a policy may hold
    /// many names of any length, and every tool call of a session asks.</summary>
    private static bool MatchesCodexName(scoped ReadOnlySpan<char> server, ReadOnlySpan<char> tool, ReadOnlySpan<char> reported)
    {
        Span<char> compared = stackalloc char[CodexServerLength + 1];
        if (server.Length > CodexServerLength)
        {
            server[..CodexServerLength].CopyTo(compared);
            compared[CodexServerLength] = server.TrimEnd('_').Length > CodexServerLength ? 'x' : '_';
            server = compared;
        }

        Span<char> space = stackalloc char[CodexPrefix.Length + CodexHashLength + 2 + CodexServerLength + 1 + CodexSuffixLength];
        for (var form = 0; form < 3; form++)
        {
            int length;
            if (form == 0) length = Append(space, 0, CodexPrefix);
            else if (form == 1)
            {
                // Codex does not add its prefix to a name that has it already.
                if (!server.StartsWith(CodexPrefix, StringComparison.Ordinal)) continue;
                length = 0;
            }
            else
            {
                // A server of one of several environments has the hash of its environment in front.
                var environment = HexDigitsAt(reported, CodexPrefix.Length);
                if (environment.Length != CodexHashLength) continue;
                length = Append(space, Append(space, Append(space, 0, CodexPrefix), environment), "__");
            }
            length = Append(space, length, server);
            if (MatchesCodexSpace(space[..length], tool, reported)) return true;

            // The suffix goes before a "__" at the end, which "a.-" and "a--" have too.
            var ends = space[..length].EndsWith("__", StringComparison.Ordinal);
            if (ends) length -= 2;
            // The digits come from the reported name. Missing ones are filled up, because a long name
            // can be cut inside them.
            var digits = reported.StartsWith(space[..length], StringComparison.Ordinal)
                && reported.Length > length && reported[length] == '_' ? HexDigitsAt(reported, length + 1) : default;
            length = Append(space, Append(space, length, "_"), digits);
            space.Slice(length, CodexHashLength - digits.Length).Fill('0');
            length += CodexHashLength - digits.Length;
            if (ends) length = Append(space, length, "__");
            if (MatchesCodexSpace(space[..length], tool, reported)) return true;
        }

        return false;
    }

    private static int Append(Span<char> target, int length, ReadOnlySpan<char> text)
    {
        text.CopyTo(target[length..]);
        return length + text.Length;
    }

    private static ReadOnlySpan<char> HexDigitsAt(ReadOnlySpan<char> name, int start)
    {
        if (start >= name.Length) return default;
        name = name.Slice(start, Math.Min(CodexHashLength, name.Length - start));
        var end = name.IndexOfAnyExcept("0123456789abcdef");
        return end < 0 ? name : name[..end];
    }

    /// <summary>The same for one server part as Codex builds it, before it cuts anything.</summary>
    private static bool MatchesCodexSpace(ReadOnlySpan<char> space, ReadOnlySpan<char> tool, ReadOnlySpan<char> reported)
    {
        if (tool.IsEmpty && reported.SequenceEqual(space)) return true;
        // Codex drops underscores next to the separator in the name it gives to hooks.
        var rest = AfterSeparator(space, reported, out var found);
        if (found && (tool.IsEmpty || rest.SequenceEqual(tool.TrimStart('_')))) return true;
        if (reported.Length <= CodexSuffixLength || reported[^CodexSuffixLength] != '_'
            || HexDigitsAt(reported, reported.Length - CodexHashLength).Length != CodexHashLength) return false;

        foreach (var total in CodexNameLengths)
        {
            var room = total - CodexSuffixLength - space.Length;
            if (room < 0)
            {
                // Only the hash is left of the tool: it can be any tool of this server.
                var left = AfterSeparator(space[..(total - CodexSuffixLength)], reported, out var cut);
                if (cut && left.Length == CodexHashLength) return true;
            }
            else if (found && !tool.IsEmpty && IsSuffixedCodexTool(tool, rest, room)) return true;
        }

        return false;
    }

    private static ReadOnlySpan<char> AfterSeparator(ReadOnlySpan<char> space, ReadOnlySpan<char> reported, out bool found)
    {
        space = space.TrimEnd('_');
        found = reported.StartsWith(space, StringComparison.Ordinal)
            && reported[space.Length..].StartsWith("__", StringComparison.Ordinal);
        return found ? reported[(space.Length + 2)..] : default;
    }

    /// <summary>Whether <paramref name="rest"/>, which ends in a hash, is the tool with a suffix and at
    /// most <paramref name="room"/> characters before it.</summary>
    private static bool IsSuffixedCodexTool(ReadOnlySpan<char> tool, ReadOnlySpan<char> rest, int room)
    {
        var kept = tool[..Math.Min(room, tool.Length)];
        var visible = kept.TrimStart('_');
        // Nothing but underscores before the hash: they are dropped, and the one of the suffix too.
        if (visible.IsEmpty && rest.Length == CodexHashLength) return true;
        if (!visible.IsEmpty && rest.Length == visible.Length + CodexSuffixLength
            && rest.StartsWith(visible, StringComparison.Ordinal) && rest[visible.Length] == '_') return true;

        // Suffixed because another tool has the same name, and then cut inside that first suffix.
        var cut = room - tool.Length;
        if (cut is <= 0 or > CodexSuffixLength || rest.Length < CodexSuffixLength) return false;
        var before = rest[..^CodexSuffixLength];
        if (visible.IsEmpty)
            return before.Length == cut - 1 && HexDigitsAt(before, 0).Length == before.Length;
        return before.Length == visible.Length + cut && before.StartsWith(visible, StringComparison.Ordinal)
            && before[visible.Length] == '_' && HexDigitsAt(before, visible.Length + 1).Length == cut - 1;
    }

    /// <summary>
    /// Whether <paramref name="tool"/> is one of <paramref name="agent"/>'s built-in tools that
    /// read MCP resources. Those reach an MCP server under their own name, not as
    /// <c>mcp__server__tool</c>, and name the server in a "server" argument instead.
    /// Claude Code 2.1.318 (verified with the real CLI): ListMcpResourcesTool, ReadMcpResourceTool,
    /// ReadMcpResourceDirTool, and the aliases its binary carries for them.
    /// </summary>
    public static bool IsResourceTool(AgentKind agent, string tool) => agent switch
    {
        AgentKind.Claude => tool is "ListMcpResourcesTool" or "ReadMcpResourceTool" or "ReadMcpResourceDirTool"
            or "ListMcpResources" or "ReadMcpResource" or "ReadMcpResourceDir",
        AgentKind.Codex or AgentKind.OpenCode => tool is
            "read_mcp_resource" or "list_mcp_resources" or "list_mcp_resource_templates",
        _ => false
    };

    /// <summary>
    /// The decision for one tool call against a policy, resource tools included: a resource tool
    /// is a server-level read, so it is blocked when its <paramref name="server"/> is a blocked
    /// server. Without a server it would list every server's resources, the blocked ones among
    /// them, so it is blocked whenever any server is.
    /// </summary>
    public static bool IsBlocked(AgentKind agent, string toolName, string? server, SessionMcpPolicy? policy)
    {
        ArgumentNullException.ThrowIfNull(toolName);
        if (policy is null) return false;
        if (!IsResourceTool(agent, toolName))
            return IsBlocked(agent, toolName, policy.BlockedServers, policy.BlockedTools);
        if (!policy.BlockedServers.Any(blocked => !string.IsNullOrEmpty(blocked))) return false;
        return string.IsNullOrEmpty(server)
            || IsBlocked(agent, $"mcp__{server}", policy.BlockedServers, []);
    }

    /// <summary>
    /// A server name, or a whole <c>mcp__server__tool</c> name, spelled the way
    /// <paramref name="agent"/>'s runtime spells it in the tool names it reports. Idempotent, so
    /// a name the runtime already normalised passes unchanged.
    /// Claude Code (2.1.318, verified with the real CLI) replaces every character outside
    /// [A-Za-z0-9_-] with "_" and keeps case. OpenCode uses the same alphabet; Codex also
    /// replaces hyphens. Matching both sides keeps policy names in the runtime's namespace.
    /// </summary>
    public static string NormalizeMcpName(AgentKind agent, string name)
    {
        ArgumentNullException.ThrowIfNull(name);
        return agent switch
        {
            AgentKind.Claude or AgentKind.OpenCode => ToolNameInvalidChars().Replace(name, "_"),
            AgentKind.Codex => CodexInvalidChars().Replace(name, "_"),
            _ => name
        };
    }

    [GeneratedRegex("[^A-Za-z0-9_-]")]
    private static partial Regex ToolNameInvalidChars();

    // One character outside the basic plane is two here and one in Codex, which writes a single "_".
    [GeneratedRegex("[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[^A-Za-z0-9_]")]
    private static partial Regex CodexInvalidChars();
}
