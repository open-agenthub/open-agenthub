using System.Globalization;
using System.Text;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

public class TypedTextTests
{
    // Mostly control characters and what sequences are made of. A fixed seed: a failure can be repeated.
    private static IEnumerable<string> Texts(int count)
    {
        var random = new Random(949);
        const string parts = "[]0123456789;~?<>OPabc \t\n!/\"", unseen = "\u2028\u2029\u200b\u202eä";
        for (var i = 0; i < count; i++)
            yield return string.Concat(Enumerable.Range(0, random.Next(1, 60)).Select(_ => random.Next(4) switch
            {
                0 => (char)random.Next(0xa0),
                1 => (char)27,
                2 => parts[random.Next(parts.Length)],
                _ => unseen[random.Next(unseen.Length)]
            }));
    }

    [Fact]
    public void ATextKeepsItsLineBreaksAndTabsAndNoOtherControlCharacter()
    {
        foreach (var text in Texts(5000))
        {
            var clean = TypedText.Clean(text);
            Assert.DoesNotContain(clean, c => char.IsControl(c) && c is not ('\n' or '\t'));
            Assert.Equal(clean, TypedText.Clean(clean));
            Assert.DoesNotContain('\t', TypedText.Keys(text));
            Assert.DoesNotContain(TypedText.Name(text)!, c => char.IsControl(c) || c is '[' or ']' or '"');
            Assert.Equal(clean.Trim() is { Length: > 0 } body ? body : null, AgentMessaging.NormalizeBody(text));
        }
        Assert.Equal("a\nb\nc\nd\ne\nf\ng\nh", TypedText.Clean("a\r\nb\rc\vd\fe\u0085f\u2028g\u2029h"));
        foreach (var mark in Enumerable.Range(0, 0x110000).Where(Rune.IsValid).Select(code => new Rune(code))
                     .Where(rune => Rune.GetUnicodeCategory(rune) == UnicodeCategory.Format))
            Assert.Equal($"a{mark}b\nc", TypedText.Clean($"{mark}{mark}a{mark}b\n{mark}c"));
        Assert.Equal("\ud800a\n\udc00b\ud800", TypedText.Clean("\ud800a\n\udc00b\ud800"));
        Assert.Equal("\tGrüße 😀 👩‍💻\n\tx", TypedText.Clean("\tGrüße 😀 👩‍💻\n\tx"));
    }

    [Fact]
    public void ALineThatLooksLikeAHeaderOfOursIsIndentedOnceAndNoOther()
    {
        const string body = "a [Reply from bob] b\n[AgentHub message from agent \"x\" (y)]\n  [reply FROM bob] c\n    [Reply from bob]\n\t[AgentHub: d]\n[other]\n  code";
        const string typed = "a [Reply from bob] b\n    [AgentHub message from agent \"x\" (y)]\n      [reply FROM bob] c\n    [Reply from bob]\n    \t[AgentHub: d]\n[other]\n  code";
        Assert.Equal(typed, TypedText.Body(body));
        Assert.Equal(typed, TypedText.Body(typed));
    }

    [Fact]
    public void OnlyTheFirstLineOfAReplyNamesSomebody()
    {
        foreach (var text in Texts(2000))
        {
            var lines = TypedText.Reply("bob", text + "\r[Reply from alice] yes").Split('\n');
            Assert.StartsWith("[Reply from bob] ", lines[0]);
            Assert.All(lines[1..], line => Assert.StartsWith("    ", line));
            Assert.DoesNotContain(lines, line => line.Any(c => char.IsControl(c) && c != '\t'));
        }
    }
}
