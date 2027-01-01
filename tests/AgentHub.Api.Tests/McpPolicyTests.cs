using AgentHub.Api.Models;
using AgentHub.Api.Ee.Sharing;
using Xunit;

namespace AgentHub.Api.Tests;

public class McpPolicyTests
{
    [Theory]
    [InlineData("mcp__slack", true)]
    [InlineData("mcp__slack__search", true)]
    [InlineData("mcp__slack_extra__search", false)]
    [InlineData("mcp__github__search", false)]
    [InlineData("slack", false)]
    public void BlockedServer_MatchesOnlyClaudeServerBoundary(string tool, bool expected)
        => Assert.Equal(expected, McpPolicyMatcher.IsBlocked(AgentKind.Codex, tool, ["slack"], []));

    [Theory]
    [InlineData("mcp__github__search", true)]
    [InlineData("mcp__github__search_more", false)]
    [InlineData("mcp__github__Search", false)]
    [InlineData("MCP__github__search", false)]
    public void BlockedTool_UsesOrdinalFullNameEquality(string tool, bool expected)
        => Assert.Equal(expected, McpPolicyMatcher.IsBlocked(
            AgentKind.Codex,
            tool,
            [],
            ["mcp__github__search"]));

    [Fact]
    public void EmptyPolicy_DoesNotBlock()
        => Assert.False(McpPolicyMatcher.IsBlocked(AgentKind.Codex, "mcp__github__search", [], []));

    // The names the real Claude Code 2.1.318 reported for servers "ops.tools" and "team-docs" and a
    // tool "get-data.v2", against the names an owner types into the sharing dialog.
    [Theory]
    [InlineData("mcp__ops_tools__search", true)]
    [InlineData("mcp__team-docs__search", true)]
    [InlineData("mcp__docs__get-data_v2", true)]
    [InlineData("mcp__docs__read", false)]
    [InlineData("mcp__ops_toolsx__search", false)]
    public void Claude_MatchesNamesAsTheCliSpellsThem(string tool, bool expected)
        => Assert.Equal(expected, McpPolicyMatcher.IsBlocked(
            AgentKind.Claude, tool, ["ops.tools", "team-docs"], ["mcp__docs__get-data.v2"]));

    [Theory]
    [InlineData("ops.tools", "ops_tools")]
    [InlineData("team-docs", "team-docs")]
    [InlineData("mcp__docs__get-data.v2", "mcp__docs__get-data_v2")]
    [InlineData("Docs Server", "Docs_Server")]
    [InlineData("mcp__ops_tools__search", "mcp__ops_tools__search")]
    public void NormalizeMcpName_ClaudeReplacesEverythingOutsideItsToolNameAlphabet(string name, string expected)
        => Assert.Equal(expected, McpPolicyMatcher.NormalizeMcpName(AgentKind.Claude, name));

    [Fact]
    public void NormalizeMcpName_CodexUsesTheUnderscoreAlphabet()
        => Assert.Equal("mcp__docs__get_data_v2", McpPolicyMatcher.NormalizeMcpName(AgentKind.Codex, "mcp__docs__get-data.v2"));

    // ReadMcpResourceTool and its siblings name the server in an argument; the decision is the
    // server-level block, and a call without a server would list every server's resources.
    [Theory]
    [InlineData("ReadMcpResourceTool", "ops.tools", true)]
    [InlineData("ReadMcpResourceTool", "ops_tools", true)]
    [InlineData("ReadMcpResourceDirTool", "ops.tools", true)]
    [InlineData("ListMcpResourcesTool", "ops.tools", true)]
    [InlineData("ListMcpResourcesTool", null, true)]
    [InlineData("ReadMcpResourceTool", "docs", false)]
    [InlineData("mcp__docs__search", null, true)]
    [InlineData("mcp__docs__read", null, false)]
    public void Claude_ResourceToolsAreDecidedByTheirServer(string tool, string? server, bool expected)
        => Assert.Equal(expected, McpPolicyMatcher.IsBlocked(AgentKind.Claude, tool, server,
            new SessionMcpPolicy(["ops.tools"], ["mcp__docs__search"], DateTime.UtcNow)));

    [Fact]
    public void ResourceTools_AreNotBlockedByToolLevelBlocksAlone()
        => Assert.False(McpPolicyMatcher.IsBlocked(AgentKind.Claude, "ListMcpResourcesTool", null,
            new SessionMcpPolicy([], ["mcp__docs__search"], DateTime.UtcNow)));

    [Fact]
    public void IsResourceTool_KnowsOnlyVerifiedNames()
    {
        Assert.True(McpPolicyMatcher.IsResourceTool(AgentKind.Claude, "ReadMcpResourceTool"));
        Assert.False(McpPolicyMatcher.IsResourceTool(AgentKind.Claude, "read_mcp_resource"));
        Assert.False(McpPolicyMatcher.IsResourceTool(AgentKind.Codex, "ReadMcpResourceTool"));
    }
    [Theory]
    [InlineData(AgentKind.Codex, "mcp__probe_srv__get_data_v2", "mcp__probe_srv__allowed")]
    [InlineData(AgentKind.OpenCode, "mcp__probe-srv__get-data_v2", "mcp__probe-srv__allowed")]
    public void RuntimeNames_UseTheSamePolicyNamespace(AgentKind agent, string blockedTool, string allowedTool)
    {
        Assert.True(McpPolicyMatcher.IsBlocked(agent, blockedTool, [], ["mcp__probe-srv__get-data.v2"]));
        Assert.True(McpPolicyMatcher.IsBlocked(agent, allowedTool, ["probe-srv"], []));
        Assert.False(McpPolicyMatcher.IsBlocked(agent, allowedTool, [], ["mcp__probe-srv__get-data.v2"]));
        var name = McpPolicyMatcher.NormalizeMcpName(agent, "mcp__probe-srv__get-data.v2");
        Assert.Equal(name, McpPolicyMatcher.NormalizeMcpName(agent, name));
    }

    [Theory]
    [InlineData(AgentKind.Codex)]
    [InlineData(AgentKind.OpenCode)]
    public void RuntimeResourceOperations_ApplyServerPolicy(AgentKind agent)
    {
        var policy = new SessionMcpPolicy(["probe-srv"], [], DateTime.UtcNow);
        foreach (var tool in new[] { "read_mcp_resource", "list_mcp_resources", "list_mcp_resource_templates" })
        {
            Assert.True(McpPolicyMatcher.IsBlocked(agent, tool, "probe-srv", policy));
            Assert.True(McpPolicyMatcher.IsBlocked(agent, tool, null, policy));
            Assert.False(McpPolicyMatcher.IsBlocked(agent, tool, "allowed", policy));
        }
    }

    // Names the real Codex 0.180.0 gave its PreToolUse hook. Left: the server and tool as configured.
    [Theory]
    [InlineData("x-y", "ping", "mcp__x_y__ping")]
    [InlineData("x-y", "ping", "mcp__x_y_bb9866f7ffcd__ping")]
    [InlineData("x_y", "ping", "mcp__x_y_9fedeacd0565__ping")]
    [InlineData("a.dot", "ping", "mcp__a_dot_fe9d886a6406__ping")]
    [InlineData("x-y", "do.it", "mcp__x_y__do_it_d2d77b71b6a5")]
    [InlineData("a.-", "ping", "mcp__a__ping")]
    [InlineData("a.-", "ping", "mcp__a_d94d2dd21d53__ping")]
    [InlineData("a--", "ping", "mcp__a_bb55b5977025__ping")]
    [InlineData("mcp--x", "ping", "mcp__x_81e3afdc2c68__ping")]
    [InlineData("end_", "ping", "mcp__end__ping")]
    [InlineData("x", "_ping", "mcp__x__ping")]
    [InlineData("server-with-a-rather-long-name-that-goes-on-and-on-for-a-while",
        "a-tool-with-a-very-long-name-that-describes-everything-it-does",
        "mcp__server_with_a_rather_long_name_that_goes_on_and_on_for_a_while__a_tool_with_a_very_long_name_that_describes_ev_7d739a6f96a5")]
    [InlineData("server-with-a-rather-long-name-that-goes-on-and-on-for-a-while",
        "a-tool-with-a-very-long-name-that-describes-everything-it-does",
        "mcp__server_with_a_rather_long_name_that_goes_on_and_on_for_a_while_7fb271aed8eb__a_tool_with_a_very_long_name_that_7d739a6f96a5")]
    [InlineData("long-server-name-long-server-name-long-server-name-long-server-name-long-server-name-long-server-name-long-server-name-long-server-name-",
        "ping",
        "mcp__long_server_name_long_server_name_long_server_name_long_server_name_long_server_name_long_server_name_long_s__b2476931e2c3")]
    public void Codex_EverySpellingOfABlockedNameIsBlocked(string server, string tool, string reported)
    {
        Assert.True(McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, [server], []));
        Assert.True(McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, [], [$"mcp__{server}__{tool}"]));
        Assert.False(McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, ["other"], ["mcp__other__ping"]));
    }

    [Theory]
    [InlineData("mcp__x_y_bb9866f7ffcd__other")]
    [InlineData("mcp__x_y_z__ping")]
    [InlineData("mcp__x_y_bb9866f7ffc__ping")]
    [InlineData("mcp__x_y_BB9866F7FFCD__ping")]
    [InlineData("mcp__x_y__pin_ca1274afe484")]
    [InlineData("mcp__x_y__ping_more")]
    public void Codex_ABlockedToolLeavesOtherNamesAlone(string reported)
        => Assert.False(McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, [], ["mcp__x-y__ping"]));

    [Fact]
    public void Codex_ASuffixedNameIsNotReadLikeThatForOtherAgents()
        => Assert.False(McpPolicyMatcher.IsBlocked(AgentKind.Claude, "mcp__x_y_bb9866f7ffcd__ping", ["x_y"], []));

    // An allow rule must not reach the second server through its suffix.
    [Fact]
    public void Codex_AnAllowRuleDoesNotCoverASuffixedName()
    {
        var policy = new AgentPolicy { AllowedMcpTools = ["mcp__x_y__ping", "mcp__x_y__*"] };
        var input = System.Text.Json.JsonSerializer.SerializeToElement(new { });
        Assert.True(AgentHub.Api.Services.AgentPolicyMatcher.Decide(policy, "mcp__x_y__ping", input).Decision == "allow");
        Assert.False(AgentHub.Api.Services.AgentPolicyMatcher.Decide(policy, "mcp__x_y_bb9866f7ffcd__ping", input).Decision == "allow");
    }

    // Every length at which Codex cuts, with its own naming rule next to ours. The ends matter: Codex
    // puts its suffix before a "__" at the end of a server name and drops underscores at the separator.
    [Theory]
    [InlineData("s")]
    [InlineData("-")]
    [InlineData(".-")]
    [InlineData("--.")]
    [InlineData("____")]
    public void Codex_BlocksHoldAtEveryLength(string end)
    {
        bool[] either = [false, true];
        foreach (var start in new[] { "", "mcp--" })
        foreach (var length in Enumerable.Range(1, 3).Concat(Enumerable.Range(80, 50)))
        foreach (var toolLength in new[] { 1, 2, 12, 13, 14, 60, 130 })
        foreach (var first in new[] { "t", "." })
        foreach (var twinServer in either)
        foreach (var twinTool in either)
        foreach (var environment in new[] { null, "remote" })
        foreach (var prefixed in either)
        {
            var server = start + new string('s', length) + end;
            var tool = first + new string('t', toolLength - 1);
            var reported = CodexName(server, tool, twinServer, twinTool, environment, prefixed);
            if (!McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, [server], []))
                Assert.Fail($"server {server}, tool {tool}: {reported}");
            if (!McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, [], [$"mcp__{server}__{tool}"]))
                Assert.Fail($"tool {tool} of {server}: {reported}");
        }
    }

    // The policy takes names of any length, and every tool call of a session asks the matcher.
    [Fact]
    public void Codex_LongBlockedNamesStayCheap()
    {
        string[] tools = [.. Enumerable.Range(0, 100).Select(i => "mcp__" + new string('_', 512 + i) + "x")];
        string[] servers = [.. Enumerable.Range(0, 100).Select(i => "s" + new string('-', 20_000 + i) + "x")];
        const string reported = "mcp__x_y_bb9866f7ffcd__ping";
        McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, servers, tools);
        var before = GC.GetAllocatedBytesForCurrentThread();
        Assert.False(McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, [], tools));
        Assert.InRange(GC.GetAllocatedBytesForCurrentThread() - before, 0, 64 * 1024);
        Assert.False(McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, servers, []));
    }

    [Theory]
    [InlineData(600, 1)]
    [InlineData(300, 2)]
    [InlineData(299, 400)]
    public void Codex_ALongBlockedNameStillBlocks(int server, int underscores)
    {
        var name = new string('s', server) + new string('-', underscores);
        var reported = CodexName(name, "ping", false, false);
        Assert.True(McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, [name], []));
        Assert.True(McpPolicyMatcher.IsBlocked(AgentKind.Codex, reported, [], [$"mcp__{name}__ping"]));
        // Underscores at its end are all that is left out of a short name.
        var padded = "s" + new string('-', underscores + 300);
        Assert.True(McpPolicyMatcher.IsBlocked(AgentKind.Codex, "mcp__s__ping", [padded], []));
        Assert.False(McpPolicyMatcher.IsBlocked(AgentKind.Codex, "mcp__s__ping", [padded + "x"], []));
        // Longer than any name of Codex: compared as it is.
        var full = $"mcp__{new string('s', 600)}__ping";
        Assert.True(McpPolicyMatcher.IsBlocked(AgentKind.Codex, full, [], [full]));
        Assert.True(McpPolicyMatcher.IsBlocked(AgentKind.Codex, full, [new string('s', 600)], []));
    }

    [Fact]
    public void CodexName_IsTheRuleOfTheRealCli()
    {
        Assert.Equal("mcp__x_y_bb9866f7ffcd__ping", CodexName("x-y", "ping", true, false));
        Assert.Equal("mcp__a_d94d2dd21d53__ping", CodexName("a.-", "ping", true, false));
        Assert.Equal("mcp__a_bb55b5977025__ping", CodexName("a--", "ping", true, false));
        Assert.Equal("mcp__x_81e3afdc2c68__ping", CodexName("mcp--x", "ping", true, false));
        Assert.Equal("mcp__" + new string('l', 100) + "_86f8640ea5ff__ping", CodexName(new string('l', 100) + ".-", "ping", true, false));
        Assert.Equal("mcp__x_y__do_it_d2d77b71b6a5", CodexName("x-y", "do.it", false, true));
        Assert.EndsWith("_describes_ev_7d739a6f96a5", CodexName(
            "server-with-a-rather-long-name-that-goes-on-and-on-for-a-while",
            "a-tool-with-a-very-long-name-that-describes-everything-it-does", false, false));
    }

    /// <summary>normalize_tools_for_model_with_prefix of Codex 0.180.0 for one tool, and the join for hooks.</summary>
    private static string CodexName(string server, string tool, bool twinServer, bool twinTool,
        string? environment = null, bool prefixed = true)
    {
        static string Hex(string text) => Convert.ToHexStringLower(
            System.Security.Cryptography.SHA1.HashData(System.Text.Encoding.UTF8.GetBytes(text)))[..12];
        static string Clean(string text) => string.Concat(text.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '_'));
        var key = environment is null ? server : $"[\"{environment}\",\"{server}\"]";
        var serverIdentity = $"{key}\0{server}\0";
        var toolIdentity = $"{serverIdentity}\0{tool}\0{tool}";
        var space = Clean(environment is null ? server : $"{Hex(environment)}__{server}");
        if (prefixed && !space.StartsWith("mcp__", StringComparison.Ordinal)) space = "mcp__" + space;
        if (twinServer)
        {
            space = space.EndsWith("__", StringComparison.Ordinal)
                ? $"{space[..^2]}_{Hex(serverIdentity)}__" : $"{space}_{Hex(serverIdentity)}";
        }
        var name = Clean(tool) + (twinTool ? "_" + Hex(toolIdentity) : "");
        if (space.Length + name.Length + 2 > 128)
        {
            var room = 126 - space.Length - 13;
            (space, name) = room >= 0
                ? (space, name[..Math.Min(room, name.Length)] + "_" + Hex(toolIdentity))
                : (space[..113], "_" + Hex(toolIdentity));
        }
        var joined = space.TrimEnd('_') + "__" + name.TrimStart('_');
        return joined.StartsWith("mcp__", StringComparison.Ordinal) ? joined : "mcp__" + joined;
    }
}
