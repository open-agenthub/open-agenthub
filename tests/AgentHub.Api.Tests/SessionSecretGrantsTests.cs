using System.Text.Json;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

public class SessionSecretGrantsTests
{
    [Fact]
    public void ExistingRequestedGrantsDoNotGainInheritanceOnUpgrade()
    {
        var grant = Assert.Single(SessionSecretGrants.Parse("[\"secret-a\"]"));
        Assert.Equal("requested", grant.Source);
        Assert.False(grant.InheritToChildren);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("{\"SecretId\":\"a\"}")]
    [InlineData("broken")]
    public void UnreadableGrantStorageGivesNoAccess(string? json)
        => Assert.Empty(SessionSecretGrants.Parse(json));

    [Fact]
    public void PublicGrantCannotForgeProvenance()
    {
        var grant = JsonSerializer.Deserialize<SessionSecretAccess>(
            """{"secretId":"a","source":"inherited"}""", new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal(new SessionSecretAccess("a", false), grant);
    }

    [Fact]
    public void RestrictedTokenChecksGrantsEvenWhenSelectionFollowsProject()
    {
        Assert.Throws<CredentialScopeException>(() => CredentialScope.ApplySecrets(
            new CreateSessionRequest { Title = "t", SecretGrants = [new("outside")] },
            new ApiTokenScope { Secrets = ["allowed"] }, []));
    }
}

public class SessionSecretAncestryTests
{
    [Fact]
    public void ParentRevocationReachesDescendantsButDirectChildGrantsSurvive()
    {
        var parent = Record("parent", [new("a", true, "granted")]);
        var child = Record("child", [new("a", true, "inherited", "parent")]);
        var grandchild = Record("grandchild", [new("a", true, "inherited", "child")]);
        var direct = Record("direct", [new("a", false, "granted")]);
        var resolver = new SessionSecretAccessResolver(new[] {parent, child, grandchild, direct}.ToDictionary(s => s.Id),
            new Dictionary<string, IReadOnlyList<string>>(), ["a"]);
        Assert.Equal(["a"], resolver.Effective(grandchild));
        parent.SecretGrantIdsJson = "[]";
        Assert.Empty(resolver.Effective(child));
        Assert.Empty(resolver.Effective(grandchild));
        Assert.Empty(resolver.ActiveGrants(child));
        Assert.Equal(["a"], resolver.Effective(direct));
    }

    [Fact]
    public void InheritanceFollowsActiveGrants()
    {
        // The child holds "a" itself, next to an inheritable grant that came from its parent.
        var parent = Record("parent", []);
        var child = Record("child", [new("a", true, "inherited", "parent"), new("a", false, "granted")]);
        var grandchild = Record("grandchild", [new("a", true, "inherited", "child")]);
        var records = new[] {parent, child, grandchild}.ToDictionary(s => s.Id);
        var resolver = new SessionSecretAccessResolver(records, new Dictionary<string, IReadOnlyList<string>>(), ["a"]);
        Assert.Equal(["a"], resolver.Effective(child));
        Assert.Equal("granted", Assert.Single(resolver.ActiveGrants(child)).Source);
        Assert.Empty(resolver.Effective(grandchild));
        Assert.Empty(resolver.ActiveGrants(grandchild));
        parent.SecretGrantIdsJson = SessionSecretGrants.Serialize([new("a", true, "granted")]);
        Assert.Equal(["a"], resolver.Effective(grandchild));
    }

    [Fact]
    public void LongAncestryIsResolved()
    {
        const int length = 20_000;
        var records = new Dictionary<string, AgentHub.Api.Persistence.SessionRecord> { ["0"] = Record("0", [new("a", true, "granted")]) };
        for (var i = 1; i <= length; i++)
            records[$"{i}"] = Record($"{i}", [new("a", true, "inherited", $"{i - 1}"), new("a", true, "inherited", $"{Math.Max(0, i - 2)}")]);
        var resolver = new SessionSecretAccessResolver(records, new Dictionary<string, IReadOnlyList<string>>(), ["a"]);
        Assert.Equal(["a"], resolver.Effective(records[$"{length}"]));
        records["0"].SecretGrantIdsJson = "[]";
        Assert.Empty(resolver.Effective(records[$"{length}"]));
    }

    [Fact]
    public void RandomTreesFollowTheDefinition()
    {
        // The definition, spelled out: an inherited grant counts if some way up, over sessions that are
        // there, visits none twice, uses inheritable grants within each one's ceiling, and ends at a
        // grant the owner gave.
        static bool Reaches(IReadOnlyDictionary<string, AgentHub.Api.Persistence.SessionRecord> all, string? id, string secret, HashSet<string> way) =>
            id is not null && !way.Contains(id) && all.TryGetValue(id, out var session)
            && SessionSecretSelection.Parse(session.SecretCeilingJson)?.Contains(secret) != false
            && SessionSecretGrants.Parse(session.SecretGrantIdsJson).Any(g => g.SecretId == secret && g.InheritToChildren
                && (g.Source != "inherited" || Reaches(all, g.SourceSessionId, secret, [.. way, id])));

        string[] secrets = ["a", "b"];
        for (var seed = 0; seed < 5000; seed++)
        {
            var random = new Random(seed);
            var count = random.Next(1, 7);
            var records = new Dictionary<string, AgentHub.Api.Persistence.SessionRecord>();
            for (var i = 0; i < count; i++)
            {
                var grants = secrets.SelectMany(s => Enumerable.Range(0, random.Next(0, 3)).Select(_ => random.Next(3) == 0
                    ? new StoredSessionSecretGrant(s, random.Next(2) == 0, "granted")
                    // Any source: a parent, a deleted one, the session itself or a circle.
                    : new StoredSessionSecretGrant(s, random.Next(4) > 0, "inherited", $"{random.Next(0, count + 1)}"))).ToList();
                records[$"{i}"] = Record($"{i}", grants);
                if (random.Next(4) == 0) records[$"{i}"].SecretCeilingJson = SessionSecretSelection.Serialize(secrets.Where(_ => random.Next(2) == 0).ToList());
            }
            var resolver = new SessionSecretAccessResolver(records, new Dictionary<string, IReadOnlyList<string>>(), secrets);
            foreach (var session in records.Values)
            {
                var expected = SessionSecretGrants.Parse(session.SecretGrantIdsJson)
                    .Where(g => g.Source != "inherited" || Reaches(records, g.SourceSessionId, g.SecretId, [session.Id])).ToList();
                Assert.Equal(expected, resolver.ActiveGrants(session));
                var ceiling = SessionSecretSelection.Parse(session.SecretCeilingJson);
                Assert.Equal(expected.Select(g => g.SecretId).Distinct().Where(s => ceiling?.Contains(s) != false), resolver.Effective(session));
            }
        }
    }

    [Fact]
    public void AGrantThatLeadsInACircleGivesNothing_UnlessOneWayLeavesIt()
    {
        var a = Record("a", [new("x", true, "inherited", "b")]);
        var b = Record("b", [new("x", true, "inherited", "a")]);
        var records = new Dictionary<string, AgentHub.Api.Persistence.SessionRecord> { ["a"] = a, ["b"] = b, ["root"] = Record("root", [new("x", true, "granted")]) };
        var resolver = new SessionSecretAccessResolver(records, new Dictionary<string, IReadOnlyList<string>>(), ["x"]);
        Assert.Empty(resolver.Effective(a));
        b.SecretGrantIdsJson = SessionSecretGrants.Serialize([new("x", true, "inherited", "a"), new("x", true, "inherited", "root")]);
        Assert.Equal(["x"], resolver.Effective(a));
        // A ceiling on the way stops it.
        b.SecretCeilingJson = "[]";
        Assert.Empty(resolver.Effective(a));
    }

    [Fact]
    public void DisabledInheritanceOrMissingParentGivesNoAccess()
    {
        var parent = Record("parent", [new("a", false, "granted")]);
        var child = Record("child", [new("a", true, "inherited", "parent")]);
        var records = new Dictionary<string, AgentHub.Api.Persistence.SessionRecord> { [parent.Id] = parent, [child.Id] = child };
        var resolver = new SessionSecretAccessResolver(records, new Dictionary<string, IReadOnlyList<string>>(), ["a"]);
        Assert.Empty(resolver.Effective(child));
        records.Remove(parent.Id);
        Assert.Empty(resolver.Effective(child));
    }

    private static AgentHub.Api.Persistence.SessionRecord Record(string id, List<StoredSessionSecretGrant> grants)
        => new() { Id = id, Owner = "alice", Title = id, CallbackToken = "synthetic-token", SecretGrantIdsJson = SessionSecretGrants.Serialize(grants) };
}
