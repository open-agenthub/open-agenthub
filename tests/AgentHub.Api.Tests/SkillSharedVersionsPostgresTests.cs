using System.Security.Claims;
using System.Text.Json;
using System.Text.RegularExpressions;
using AgentHub.Api.Controllers;
using AgentHub.Api.Library;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>People a skill is shared with see its versions since then (docs/skill-version-sharing.md). Every way to
/// a version is asked each time, because each of them resolves the version on its own.</summary>
public class SkillSharedVersionsPostgresTests
{
    [PostgreSqlTheory]
    [InlineData("user")]
    [InlineData("group")]
    [InlineData("all")]
    public async Task A_reader_sees_the_versions_since_the_sharing_began(string how)
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SaveUpToAsync(3);
        Assert.Null(await rig.ReadableAsync("bob"));

        await rig.ShareAsync(how);
        await rig.ReadsAsync("bob", 3);

        await rig.SaveUpToAsync(5);
        await rig.ReadsAsync("bob", 3, 4, 5);
        await rig.ReadsAsync("alice", 1, 2, 3, 4, 5);
    }

    [PostgreSqlFact]
    public async Task Changing_the_list_keeps_the_start_of_those_who_stay()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SaveUpToAsync(2);
        await rig.ShareAsync("user");
        await rig.SaveUpToAsync(4);

        await rig.Db.Shares.SetSharesAsync(LibraryItemTypes.Skill, rig.Id, false, ["bob", "carol"], null, "alice");

        await rig.ReadsAsync("bob", 2, 3, 4);
        await rig.ReadsAsync("carol", 4);
    }

    [PostgreSqlFact]
    public async Task Sharing_again_after_a_stop_starts_anew()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SaveUpToAsync(2);
        await rig.ShareAsync("user");
        await rig.SaveUpToAsync(4);
        await rig.ShareAsync("nobody");
        Assert.Null(await rig.ReadableAsync("bob"));

        await rig.ShareAsync("user");
        await rig.ReadsAsync("bob", 4);
    }

    [PostgreSqlFact]
    public async Task The_oldest_of_several_shares_counts_as_long_as_it_lasts()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SaveUpToAsync(2);
        await rig.ShareAsync("group");
        await rig.SaveUpToAsync(4);
        await rig.Db.Shares.SetSharesAsync(LibraryItemTypes.Skill, rig.Id, true, ["bob"], ["devs"], "alice");
        await rig.ReadsAsync("bob", 2, 3, 4);

        await rig.Db.Shares.SetSharesAsync(LibraryItemTypes.Skill, rig.Id, true, ["bob"], [], "alice");
        await rig.ReadsAsync("bob", 4);
    }

    [PostgreSqlFact]
    public async Task A_restored_version_is_a_new_one_and_only_the_owner_restores()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SaveUpToAsync(3);
        await rig.ShareAsync("user");

        Assert.IsType<NotFoundResult>(await rig.Api("bob").Restore(rig.Id, new(1), default));
        Assert.IsType<NotFoundResult>(await rig.Api("bob").Restore(rig.Id, new(3), default));
        Assert.Contains("Only your own skills", await rig.McpAsync("bob", "restore_skill_version", 1));
        Assert.IsType<OkObjectResult>(await rig.Api("alice").Restore(rig.Id, new(1), default));

        await rig.ReadsAsync("bob", 3, 4);
    }

    [PostgreSqlFact]
    public async Task Search_returns_the_newest_version_only()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SaveUpToAsync(3);
        await rig.ShareAsync("user");

        Assert.Empty(await rig.SearchAsync("bob", "text-of-1"));
        Assert.Equal(3, Assert.Single(await rig.SearchAsync("bob", "text-of-3")).Version);
    }

    [PostgreSqlFact]
    public async Task Shares_from_before_the_update_begin_with_the_version_of_the_update()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SaveUpToAsync(3);
        // The table as released before, with a share in it.
        await rig.ExecAsync("ALTER TABLE library_shares DROP COLUMN since_version");
        await rig.ExecAsync("DELETE FROM schema_scripts");
        await rig.ExecAsync($"INSERT INTO library_shares (item_type, item_id, subject_type, subject, created_by) VALUES ('skill', '{rig.Id}', 'user', 'bob', 'alice')");

        await rig.Db.Shares.InitializeAsync();
        await rig.SaveUpToAsync(4);

        await rig.ReadsAsync("bob", 3, 4);
    }

    [PostgreSqlTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_share_without_a_start_begins_now_and_keeps_that(bool listSavedFirst)
    {
        await using var rig = await Rig.CreateAsync();
        await rig.SaveUpToAsync(2);
        // An older hub beside this one, during an update, does not know the column.
        await rig.ExecAsync($"INSERT INTO library_shares (item_type, item_id, subject_type, subject, created_by) VALUES ('skill', '{rig.Id}', 'user', 'bob', 'alice')");

        if (listSavedFirst) await rig.ShareAsync("user");
        else await rig.ReadsAsync("bob", 2);

        await rig.SaveUpToAsync(4);
        await rig.ReadsAsync("bob", 2, 3, 4);
    }

    [PostgreSqlFact]
    public async Task Everybody_added_by_one_save_of_the_list_begins_with_the_same_version()
    {
        await using var rig = await Rig.CreateAsync();
        await using var held = await rig.HoldShareWithDaveAsync();
        // Bob is written, then the save waits for dave's row, with carol still to come.
        var list = rig.Db.Shares.SetSharesAsync(LibraryItemTypes.Skill, rig.Id, false, ["bob", "dave", "carol"], null, "alice");
        await held.WaitingAsync(1);

        var save = rig.SaveUpToAsync(2);
        await held.WaitingAsync(2, unless: save);
        await held.ReleaseAsync();
        await Task.WhenAll(list, save);

        await rig.ReadsAsync("bob", 1, 2);
        await rig.ReadsAsync("dave", 1, 2);
        await rig.ReadsAsync("carol", 1, 2);
    }

    [PostgreSqlFact]
    public async Task Of_two_saves_of_the_list_at_the_same_time_the_later_one_stays()
    {
        await using var rig = await Rig.CreateAsync();
        await using var held = await rig.HoldShareWithDaveAsync();
        var first = rig.Db.Shares.SetSharesAsync(LibraryItemTypes.Skill, rig.Id, false, ["bob", "dave"], null, "alice");
        await held.WaitingAsync(1);
        var second = rig.Db.Shares.SetSharesAsync(LibraryItemTypes.Skill, rig.Id, false, ["carol", "dave"], null, "alice");
        await held.WaitingAsync(2);
        await held.ReleaseAsync();
        await Task.WhenAll(first, second);

        Assert.Equal(["carol", "dave"], (await rig.Db.Shares.GetSharesAsync(LibraryItemTypes.Skill, rig.Id)).Users);
    }

    /// <summary>An open transaction that has written dave's share, so that a save of the list stops at that row.</summary>
    private sealed class Held(NpgsqlConnection connection, NpgsqlTransaction transaction, string schema) : IAsyncDisposable
    {
        public Task ReleaseAsync() => transaction.RollbackAsync();

        /// <summary>Until this many statements on this test's tables wait for a lock, or the other task is done.</summary>
        public async Task WaitingAsync(int statements, Task? unless = null)
        {
            for (var i = 0; i < 400 && unless?.IsCompleted != true; i++)
            {
                await using var ask = new NpgsqlCommand("""
                    SELECT count(DISTINCT w.pid)::int FROM pg_locks w WHERE NOT w.granted AND EXISTS (
                        SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
                        JOIN pg_namespace n ON n.oid = c.relnamespace WHERE l.pid = w.pid AND n.nspname = @schema)
                    """, connection, transaction);
                ask.Parameters.AddWithValue("schema", schema);
                if ((int)(await ask.ExecuteScalarAsync())! >= statements) return;
                await Task.Delay(25);
            }
            Assert.True(unless?.IsCompleted, $"{statements} waiting statements never came.");
        }

        public async ValueTask DisposeAsync() { await transaction.DisposeAsync(); await connection.DisposeAsync(); }
    }

    private sealed class Rig : IAsyncDisposable
    {
        public required PostgresLibraryDatabase Db { get; init; }
        public required string Id { get; init; }
        private LibraryAccessService Access => new(Db.McpServers, Db.Skills, Db.Shares, new FakeEnterpriseLicense(true));
        private SkillSearchService Search => LibraryTest.SearchService(Db.Skills);
        private int _saved;

        public static async Task<Rig> CreateAsync()
        {
            var db = await PostgresLibraryDatabase.CreateAsync();
            foreach (var user in new[] { "alice", "bob", "carol", "dave" }) await db.EnsureUserAsync(user);
            await db.Groups.ReplaceGroupsAsync("bob", ["devs"]);
            var skill = await db.Skills.CreateAsync("alice", Text(1));
            return new Rig { Db = db, Id = skill.Id, _saved = 1 };
        }

        private static SaveSkillRequest Text(int version) =>
            new("deploy", "", $"# text-of-{version}", Comment: $"note-of-{version}", Files: [new("run.sh", $"file-of-{version}")]);

        public async Task SaveUpToAsync(int version)
        {
            while (_saved < version) await Db.Skills.UpdateAsync("alice", Id, Text(++_saved));
        }

        public Task ShareAsync(string how) => Db.Shares.SetSharesAsync(LibraryItemTypes.Skill, Id,
            how == "all", how == "user" ? ["bob"] : [], how == "group" ? ["devs"] : [], "alice");

        public async Task<Held> HoldShareWithDaveAsync()
        {
            var connection = await Db.OpenAsync();
            var transaction = await connection.BeginTransactionAsync();
            await using var write = new NpgsqlCommand("INSERT INTO library_shares (item_type, item_id, subject_type, subject, created_by) VALUES ('skill', @id, 'user', 'dave', 'alice')", connection, transaction);
            write.Parameters.AddWithValue("id", Id);
            await write.ExecuteNonQueryAsync();
            await using var schema = new NpgsqlCommand("SELECT current_schema()", connection, transaction);
            return new Held(connection, transaction, (string)(await schema.ExecuteScalarAsync())!);
        }

        public Task ExecAsync(string sql) => Db.ScalarAsync<object>(sql, Array.Empty<NpgsqlParameter>());

        public SkillsController Api(string user) => new(Db.Skills, Access, Db.Shares, Search, null!)
        {
            ControllerContext = new()
            {
                HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", user)], "test")) }
            }
        };

        private static SessionRecord Session(string user) => new()
        { Id = "s1", Owner = user, Title = "t", AgentSessionId = "a", CallbackToken = "token" };

        private SkillLibraryMcpService Mcp => new(Access, Db.Skills, Search);

        public async Task<string> McpAsync(string user, string tool, int? version = null, string? file = null)
        {
            var request = JsonSerializer.SerializeToElement(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new { name = tool, arguments = new Dictionary<string, object?> { ["name"] = Id, ["version"] = version, ["file"] = file }.Where(a => a.Value is not null).ToDictionary() }
            });
            return (await Mcp.HandleAsync(request, Session(user), default))!["result"]!["content"]![0]!["text"]!.GetValue<string>();
        }

        public async Task<IReadOnlyList<SkillSearchHit>> SearchAsync(string user, string query) =>
            Assert.IsAssignableFrom<IReadOnlyList<SkillSearchHit>>(Assert.IsType<OkObjectResult>(await Api(user).Search(query, null)).Value);

        public async Task ReadsAsync(string user, params int[] versions) => Assert.Equal(versions, await ReadableAsync(user));

        /// <summary>The versions this user can read, null without access. Fails when two ways disagree.</summary>
        public async Task<int[]?> ReadableAsync(string user)
        {
            if (await Api(user).Versions(Id, default) is not OkObjectResult { Value: List<SkillVersionInfo> listed })
            {
                Assert.IsType<NotFoundResult>(await Api(user).VersionContent(Id, _saved, default));
                return null;
            }
            var readable = listed.Select(v => v.Version).Order().ToArray();
            var history = await McpAsync(user, "list_skill_versions");
            Assert.Equal(readable, Regex.Matches(history, @"^  v(\d+)", RegexOptions.Multiline).Select(m => int.Parse(m.Groups[1].Value)).Order());
            var routes = new SkillLibraryMcpController(new InternalResourcesTests.SingleSessionStore(Session(user)), Mcp,
                new SkillImporter(Db.Skills, Search, NullLogger<SkillImporter>.Instance), Db.Skills)
            { ControllerContext = new() { HttpContext = new DefaultHttpContext() } };
            routes.Request.Headers["X-Agent-Token"] = "token";

            var newest = (await Db.Skills.GetManyAsync([Id])).Single().Version;
            for (var v = 1; v <= newest + 1; v++)
            {
                var may = readable.Contains(v);
                Assert.Equal(may, await Api(user).VersionContent(Id, v, default) is OkObjectResult);
                Assert.Equal(may, (await McpAsync(user, "get_skill", v)).Contains("# text-of-"));
                Assert.Equal(may, (await McpAsync(user, "get_skill", v, "run.sh")).Contains("file-of-"));
                Assert.Equal(may, await routes.SkillFile("s1", Id, "SKILL.md", v, default) is FileContentResult);
                Assert.Equal(may, await routes.SkillFile("s1", Id, "run.sh", v, default) is FileContentResult);
                Assert.Equal(may, await routes.SkillBundle("s1", Id, v, default) is FileContentResult);
            }
            return readable;
        }

        public ValueTask DisposeAsync() => Db.DisposeAsync();
    }
}
