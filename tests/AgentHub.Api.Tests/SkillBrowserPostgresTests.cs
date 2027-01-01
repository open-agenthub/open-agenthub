using System.Reflection;
using System.Security.Claims;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Library;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Looking around in the skill libraries, on the real stores: what a page holds, and above all what it
/// does not tell people who may not know it (docs/skill-browser.md).</summary>
public class SkillBrowserPostgresTests
{
    [PostgreSqlFact]
    public async Task Each_library_has_its_skills_and_only_those_the_reader_may_read()
    {
        await using var rig = await Rig.CreateAsync();
        var shop = await rig.Projects.CreateAsync("alice", new("Web shop", null));
        await rig.Projects.CreateAsync("alice", new("Travel", null));
        await rig.SaveAsync("alice", "notes");
        await rig.SaveAsync("alice", "checkout", shop.Id);
        await rig.SaveAsync("alice", "left-behind", "gone");
        var release = await rig.SaveAsync("alice", "release");
        await rig.ShareAsync(release, all: true);
        await rig.ShareAsync(await rig.SaveAsync("carol", "for-alice"), users: ["alice"]);
        await rig.ShareAsync(await rig.SaveAsync("carol", "for-all"), all: true);
        await rig.SaveAsync("carol", "private-to-carol");

        var libraries = await rig.Browser().LibrariesAsync("alice");

        Assert.Equal(6, libraries.Total);
        Assert.False(libraries.SearchByMeaning);
        Assert.Equal(
            [("Web shop", 1), ("Travel", 0), (null, 1), ("personal", 2), ("everyone", 2), ("shared", 1)],
            libraries.Libraries.Select(l => (l.Name ?? (l.Key.StartsWith("project:") ? null : l.Key), l.Count)));
        Assert.Equal(["checkout", "for-alice", "for-all", "left-behind", "notes", "release"], await rig.NamesAsync("alice", new(Sort: "name")));
        Assert.Equal(["for-all", "release"], await rig.NamesAsync("alice", new("everyone", Sort: "name")));
        Assert.Equal(["left-behind"], await rig.NamesAsync("alice", new("project:gone")));
        Assert.Equal(["for-all", "release"], await rig.NamesAsync("bob", new(Sort: "name")));
        // Somebody else's project, and a library nobody has.
        Assert.Empty(await rig.NamesAsync("bob", new("project:" + shop.Id)));
        Assert.Empty(await rig.NamesAsync("bob", new("nonsense")));
    }

    [PostgreSqlFact]
    public async Task Without_a_license_nothing_shared_is_shown()
    {
        await using var rig = await Rig.CreateAsync();
        var release = await rig.SaveAsync("alice", "release");
        await rig.ShareAsync(release, all: true);

        Assert.Empty(await rig.NamesAsync("bob", new(), licensed: false));
        Assert.Equal(["personal"], (await rig.Browser(false).LibrariesAsync("alice")).Libraries.Select(l => l.Key));
    }

    [PostgreSqlFact]
    public async Task A_page_says_who_saved_the_newest_version_and_why()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SessionAsync("s1", "alice", "Two invoices");
        var id = await rig.SaveAsync("alice", "checkout", why: "first");
        await rig.Db.Skills.UpdateAsync("alice", id, new("checkout", "d", "# 2", Comment: "two payments", SavedBy: "session:s1", Files: [new("a.sh", "1"), new("b.sh", "2")]));
        await rig.ShareAsync(id, users: ["bob"]);

        var mine = Assert.Single((await rig.BrowseAsync("alice", new())).Items);
        Assert.Equal(("two payments", 2, 2), (mine.Comment, mine.FileCount, mine.Version));
        Assert.Equal(new SkillSaver("session", "Two invoices", "s1"), mine.SavedBy);

        // Bob may read the skill, not the session.
        Assert.Equal(new SkillSaver("session"), Assert.Single((await rig.BrowseAsync("bob", new())).Items).SavedBy);
        await rig.Sessions.UpsertDirectAsync("alice", "s1", "bob", ShareRole.Viewer);
        Assert.Equal("Two invoices", Assert.Single((await rig.BrowseAsync("bob", new())).Items).SavedBy.Name);
    }

    [PostgreSqlFact]
    public async Task The_versions_name_people_and_sessions_only_to_those_who_may_know_them()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SessionAsync("s1", "alice", "Two invoices");
        var id = await rig.SaveAsync("alice", "checkout");
        await rig.ShareAsync(id, users: ["bob"]);
        foreach (var by in new[] { "session:s1", "session:deleted", "carol" })
            await rig.Db.Skills.UpdateAsync("alice", id, new("checkout", "d", "# " + by, SavedBy: by));

        Assert.Equal([new("person"), new("session"), new("session", "Two invoices", "s1"), new("you")], await rig.VersionSaversAsync("alice", id));
        var bob = await rig.VersionSaversAsync("bob", id);
        Assert.Equal(4, bob.Count);
        Assert.Equal(new SkillSaver("person"), bob[0]);
        Assert.All(bob.Where(s => s.Kind == "session"), s => Assert.Equal(new SkillSaver("session"), s));
        Assert.All(bob.Where(s => s.Name is not null), s => Assert.Equal("alice", s.Name));

        // The older field and the MCP tool must not give away what savedBy keeps.
        Assert.Equal(["carol", "session:deleted", "session:s1", "alice"], await rig.CreatedByAsync("alice", id));
        Assert.DoesNotContain(await rig.CreatedByAsync("bob", id), by => by is not ("another person" or "session" or "alice"));
        Assert.Contains("session:s1", await rig.McpVersionsAsync("alice", id));
        var told = await rig.McpVersionsAsync("bob", id);
        Assert.Contains("another person", told);
        Assert.DoesNotContain("session:", told);
        Assert.DoesNotContain("carol", told);
    }

    [PostgreSqlFact]
    public async Task A_session_shows_what_it_can_use_and_what_it_saved()
    {
        await using var rig = await Rig.CreateAsync();
        var shop = (await rig.Projects.CreateAsync("alice", new("Web shop", null))).Id;
        await rig.SessionAsync("s1", "alice", "Two invoices", shop);
        var checkout = await rig.SaveAsync("alice", "checkout", shop);
        await rig.Db.Skills.UpdateAsync("alice", checkout, new("checkout", "d", "# 2", SavedBy: "session:s1"));
        await rig.Db.Skills.UpdateAsync("alice", checkout, new("checkout", "d", "# 3"));
        await rig.SaveAsync("alice", "checkout");
        await rig.SaveAsync("alice", "notes");
        await rig.SaveAsync("alice", "app", "other");

        var usable = await rig.BrowseAsync("alice", new(Session: "s1", Sort: "name"));
        // The project's "checkout" stands before the personal one of the same name, as in the session itself.
        Assert.Equal([("checkout", "project:" + shop), ("notes", "personal")], usable.Items.Select(i => (i.Name, i.Library)));
        Assert.Equal(new SessionSkillCounts("s1", "Two invoices", 2, 1), usable.Session);
        Assert.Equal(checkout, Assert.Single((await rig.BrowseAsync("alice", new(Session: "s1", Saved: true))).Items).Id);
    }

    [PostgreSqlFact]
    public async Task Somebody_a_session_is_shared_with_sees_only_the_skills_they_may_read()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SessionAsync("s1", "alice", "Two invoices");
        Assert.Null(await rig.Browser().BrowseAsync("bob", new(Session: "s1")));
        Assert.Null(await rig.Browser().BrowseAsync("alice", new(Session: "missing")));
        await rig.Sessions.UpsertDirectAsync("alice", "s1", "bob", ShareRole.Viewer);

        await rig.SaveAsync("alice", "private-notes");
        var old = await rig.SaveAsync("alice", "release", by: "session:s1");
        await rig.Db.Skills.UpdateAsync("alice", old, new("release", "d", "# 2"));
        var newest = await rig.SaveAsync("alice", "checkout", by: "session:s1");
        await rig.ShareAsync(old, all: true);
        await rig.ShareAsync(newest, all: true);

        var page = await rig.BrowseAsync("bob", new(Session: "s1", Sort: "name"));
        Assert.Equal(["checkout", "release"], page.Items.Select(i => i.Name));
        // Of somebody else's skill only the newest version counts, and that of "release" is not from the session.
        Assert.Equal((2, 1), (page.Session!.Usable, page.Session.Saved));
    }

    [PostgreSqlFact]
    public async Task Search_covers_all_libraries_or_exactly_one()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SaveAsync("alice", "invoice-shop", "shop");
        await rig.SaveAsync("alice", "invoice-notes");
        await rig.SaveAsync("alice", "holiday");
        await rig.ShareAsync(await rig.SaveAsync("carol", "invoice-all"), all: true);
        await rig.SaveAsync("carol", "invoice-secret");

        var all = await rig.BrowseAsync("alice", new(Text: "invoice"));
        Assert.Equal([("invoice-all", "everyone"), ("invoice-notes", "personal"), ("invoice-shop", "project:shop")],
            all.Items.Select(i => (i.Name, i.Library)).Order());
        // Shared skills do not come along with a project, as they do in the older search.
        Assert.Equal(["invoice-shop"], await rig.NamesAsync("alice", new("project:shop", "invoice")));
    }

    [PostgreSqlFact]
    public async Task Pages_together_hold_every_skill_once_also_when_saved_in_the_same_moment()
    {
        await using var rig = await Rig.CreateAsync();
        for (var i = 0; i < 25; i++) await rig.SaveAsync("alice", $"skill-{i:00}");
        await rig.Db.ScalarAsync<object>("UPDATE skills SET updated_at = now()");

        foreach (var sort in new[] { "recent", "name" })
        {
            var seen = new List<string>();
            int? offset = 0;
            while (offset is { } at)
            {
                var page = await rig.BrowseAsync("alice", new(Sort: sort, Offset: at, Limit: 10));
                Assert.Equal(25, page.Total);
                Assert.True(page.Items.Count <= 10);
                seen.AddRange(page.Items.Select(i => i.Name));
                offset = page.NextOffset;
            }
            Assert.Equal(25, seen.Distinct().Count());
            Assert.Equal(25, seen.Count);
        }
    }

    [PostgreSqlFact]
    public async Task A_save_while_a_page_is_read_does_not_mix_two_versions()
    {
        await using var rig = await Rig.CreateAsync();
        var id = await rig.SaveAsync("alice", "checkout", why: "first");
        var store = BeforeCall.On(rig.Db.Skills, nameof(ISkillStore.ListSaveInfosAsync), () => rig.Db.Skills.UpdateAsync("alice", id,
            new("checkout", "changed", "# 2", Comment: "second", SavedBy: "session:s1", Files: [new("a.sh", "1")])));

        var item = Assert.Single((await rig.Browser(skills: store).BrowseAsync("alice", new()))!.Items);

        Assert.Equal((1, "d", "first", 0, "you"), (item.Version, item.Description, item.Comment, item.FileCount, item.SavedBy.Kind));
        Assert.Equal(2, Assert.Single((await rig.BrowseAsync("alice", new())).Items).Version);
    }

    [PostgreSqlFact]
    public async Task Search_hits_of_equal_rank_keep_their_order_over_the_pages()
    {
        await using var rig = await Rig.CreateAsync();
        var ids = new List<string>();
        for (var i = 0; i < 12; i++) ids.Add(await rig.SaveAsync("alice", $"same-{(char)('a' + i)}"));
        await rig.Db.ScalarAsync<object>("UPDATE skills SET updated_at = now(), search_text = 'same words'");

        var seen = new List<string>();
        for (var at = 0; at < 12; at += 5)
            seen.AddRange((await rig.BrowseAsync("alice", new(Text: "words", Offset: at, Limit: 5))).Items.Select(i => i.Id));

        Assert.Equal(ids.Order(StringComparer.Ordinal), seen);
    }

    /// <summary>A store that lets something happen right before one of its methods.</summary>
    public class BeforeCall : DispatchProxy
    {
        private ISkillStore _inner = null!;
        private string _method = "";
        private Func<Task>? _first;

        public static ISkillStore On(ISkillStore inner, string method, Func<Task> first)
        {
            var proxy = Create<ISkillStore, BeforeCall>();
            var self = (BeforeCall)(object)proxy;
            (self._inner, self._method, self._first) = (inner, method, first);
            return proxy;
        }

        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            if (method!.Name == _method && _first is { } first) { _first = null; Task.Run(first).GetAwaiter().GetResult(); }
            return method.Invoke(_inner, args);
        }
    }

    [PostgreSqlTheory]
    [InlineData("recent", 0, 0)]
    [InlineData("recent", 0, 101)]
    [InlineData("recent", -1, 50)]
    [InlineData("random", 0, 50)]
    public async Task A_page_has_limits(string sort, int offset, int limit)
    {
        await using var rig = await Rig.CreateAsync();
        Assert.IsType<BadRequestObjectResult>(await rig.As(new SkillBrowserController(rig.Browser()), "alice").Browse(null, null, null, sort: sort, offset: offset, limit: limit));
    }

    private sealed class Rig : IAsyncDisposable
    {
        public required PostgresLibraryDatabase Db { get; init; }
        public required SessionShareStore Sessions { get; init; }
        public required PostgresProjectStore Projects { get; init; }
        private PostgresSessionStore _sessionStore = null!;

        public static async Task<Rig> CreateAsync()
        {
            var db = await PostgresLibraryDatabase.CreateAsync();
            var sessionStore = new PostgresSessionStore(db.Configuration);
            var rig = new Rig
            {
                Db = db, _sessionStore = sessionStore, Projects = new(db.Configuration),
                Sessions = new(db.Configuration, NullLogger<SessionShareStore>.Instance)
            };
            await sessionStore.InitializeAsync();
            await rig.Projects.InitializeAsync();
            await rig.Sessions.InitializeAsync();
            foreach (var user in new[] { "alice", "bob", "carol" }) await db.EnsureUserAsync(user);
            return rig;
        }

        private LibraryAccessService Access(bool licensed) => new(Db.McpServers, Db.Skills, Db.Shares, new FakeEnterpriseLicense(licensed));
        private SkillSearchService Search => LibraryTest.SearchService(Db.Skills);

        public SkillBrowser Browser(bool licensed = true, ISkillStore? skills = null) => new(Access(licensed), skills ?? Db.Skills, Search, Projects,
            new SessionAccessService(Sessions, new FakeEnterpriseLicense(licensed)), _sessionStore);

        public Task SessionAsync(string id, string owner, string title, string? projectId = null) => _sessionStore.UpsertAsync(new SessionRecord
        { Id = id, Owner = owner, Title = title, ProjectId = projectId, CallbackToken = id, AgentSessionId = id, Mode = SessionMode.Interactive });

        public async Task<string> SaveAsync(string owner, string name, string? projectId = null, string? by = null, string why = "") =>
            (await Db.Skills.CreateAsync(owner, new(name, "d", "# " + name, projectId, why, by))).Id;

        public Task ShareAsync(string id, bool all = false, string[]? users = null) =>
            Db.Shares.SetSharesAsync(LibraryItemTypes.Skill, id, all, users, null, "admin");

        public async Task<SkillPage> BrowseAsync(string reader, SkillBrowseQuery query, bool licensed = true) =>
            (await Browser(licensed).BrowseAsync(reader, query))!;

        public async Task<IEnumerable<string>> NamesAsync(string reader, SkillBrowseQuery query, bool licensed = true) =>
            (await BrowseAsync(reader, query, licensed)).Items.Select(i => i.Name);

        public T As<T>(T controller, string user) where T : ControllerBase
        {
            controller.ControllerContext = new()
            { HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", user)], "test")) } };
            return controller;
        }

        public async Task<IReadOnlyList<SkillSaver>> VersionSaversAsync(string user, string id) =>
            (await VersionsAsync(user, id)).Select(v => v.SavedBy!).ToList();

        public async Task<IReadOnlyList<string>> CreatedByAsync(string user, string id) =>
            (await VersionsAsync(user, id)).Select(v => v.CreatedBy).ToList();

        public async Task<string> McpVersionsAsync(string user, string id)
        {
            var request = System.Text.Json.JsonSerializer.SerializeToElement(new
            { jsonrpc = "2.0", id = 1, method = "tools/call", @params = new { name = "list_skill_versions", arguments = new { name = id } } });
            var session = new SessionRecord { Id = "x", Owner = user, Title = "t", AgentSessionId = "x", CallbackToken = "x" };
            var answer = await new SkillLibraryMcpService(Access(true), Db.Skills, Search).HandleAsync(request, session, default);
            return answer!["result"]!["content"]![0]!["text"]!.GetValue<string>();
        }

        private async Task<List<SkillVersionInfo>> VersionsAsync(string user, string id)
        {
            var api = As(new SkillsController(Db.Skills, Access(true), Db.Shares, Search, Projects, Browser()), user);
            return Assert.IsType<List<SkillVersionInfo>>(Assert.IsType<OkObjectResult>(await api.Versions(id, default)).Value);
        }

        public ValueTask DisposeAsync() => Db.DisposeAsync();
    }
}
