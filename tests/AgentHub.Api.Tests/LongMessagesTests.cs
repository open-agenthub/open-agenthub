using System.Diagnostics;
using System.Text.Json;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

// Long messages are read in linear time. The limit is far above what that takes, also on a busy runner.
public class LongMessagesTests
{
    private static readonly TimeSpan Limit = TimeSpan.FromSeconds(30);

    private static string Line(string text, string? origin = null) => JsonSerializer.Serialize(new Dictionary<string, object?>
    {
        ["type"] = "user", ["isSidechain"] = false, ["message"] = new { role = "user", content = text },
        ["origin"] = origin is null ? null : new { kind = origin }
    });

    private static IReadOnlyList<TranscriptEntry> Read(string jsonl)
    {
        var watch = Stopwatch.StartNew();
        var entries = NativeTranscript.Parse(jsonl);
        Assert.True(watch.Elapsed < Limit, watch.Elapsed.ToString());
        return entries;
    }

    [Fact]
    public void ALongMessageWithManyPastes()
    {
        var pastes = Enumerable.Range(0, 60_000).Select(i => $"See\n<pasted_content id=\"{i & 0xffff:x4}\">\nline {i}\n</pasted_content id=\"{i & 0xffff:x4}\">\n");
        var text = Assert.Single(Read(Line(string.Concat(pastes)))).Text;
        Assert.DoesNotContain("pasted_content", text);
        Assert.StartsWith("See line 0 See line 1 ", text);
        Assert.EndsWith("line 59999", text);
    }

    [Fact]
    public void ALongMessageAboutPastes()
    {
        var text = "How is this shown?\n" + string.Concat(Enumerable.Repeat("<pasted_content id=\"1a2b\">\n", 150_000)) + "Thanks";
        Assert.Equal(text, Assert.Single(Read(Line(text, "human"))).Text);
    }

    [Fact]
    public void ALongMessageWithMuchSpace()
    {
        var text = "<command-name>/deploy</command-name>" + new string(' ', 1_000_000) + "is the command";
        Assert.Equal("user", Assert.Single(Read(Line(text))).ForWorkspace().Role);
    }

    [Fact]
    public void AConversationWithManyTasks()
    {
        var lines = Enumerable.Range(0, 60_000).Select(i => Line($"<task-notification><status>completed</status><summary>Task \"build {i}\"</summary></task-notification>", "task-notification"));
        var entries = Read(string.Join('\n', lines));
        Assert.Equal(60_000, entries.Count);
        Assert.DoesNotContain(entries, entry => entry.View!.Notice!.Repeated);
    }

    [Theory]
    [InlineData("a\n\n\n<pasted_content id=\"1a2b\">\n\n</pasted_content id=\"1a2b\">\n\n\nb", "a\n\nb")]
    [InlineData("<pasted_content id=\"1a2b\">\n<pasted_content id=\"ffff\">\nx\n</pasted_content id=\"ffff\">\n</pasted_content id=\"1a2b\">", "<pasted_content id=\"ffff\">\nx\n</pasted_content id=\"ffff\">")]
    [InlineData("<pasted_content id=\"ffff\">\n<pasted_content id=\"1a2b\">\nx\n</pasted_content id=\"1a2b\">", "<pasted_content id=\"ffff\"> x")]
    [InlineData("<pasted_content id=\"1a2b\">\n</pasted_content id=\"1a2b\">", "<pasted_content id=\"1a2b\">\n</pasted_content id=\"1a2b\">")]
    public void APasteEndsAtItsOwnTag(string text, string shown) => Assert.Equal(shown, NativeTranscript.UnwrapPastes(text));
}
