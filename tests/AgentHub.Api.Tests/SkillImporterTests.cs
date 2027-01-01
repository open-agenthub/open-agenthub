using AgentHub.Api.Library;
using AgentHub.Api.Ee.Library;
using AgentHub.Api.Persistence;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public class SkillImporterTests
{
    private static (SkillImporter Importer, InMemorySkillStore Skills) Build()
    {
        var skills = new InMemorySkillStore();
        return (new SkillImporter(skills, LibraryTest.SearchService(skills),
            NullLogger<SkillImporter>.Instance), skills);
    }

    private static SessionRecord Session(string? projectId = null) => new()
    {
        Id = "s1", Owner = "alice", ProjectId = projectId, CallbackToken = "t"
    };

    [Fact]
    public async Task Import_CreatesSkillInSessionScope_WithFilesAndSessionAttribution()
    {
        var (importer, skills) = Build();
        var result = await importer.ImportAsync(Session("p1"),
            [new ImportedSkill("deploy", "Deploy helper", "# v1",
                [new SkillFile("scripts/run.sh", "#!/bin/sh\necho hi")])],
            CancellationToken.None);

        Assert.Equal(["deploy"], result.Created);
        var record = (await skills.ListByOwnerAsync("alice")).Single();
        Assert.Equal("p1", record.ProjectId);
        Assert.Equal("scripts/run.sh", (await skills.GetFilesAsync(record.Id, 1)).Single().Path);
        Assert.Equal("session:s1", (await skills.ListVersionsAsync(record.Id))[0].CreatedBy);
    }

    [Fact]
    public async Task Import_SkipsUnchangedSkills_SoRepeatedSyncsAddNoVersions()
    {
        var (importer, skills) = Build();
        var payload = new ImportedSkill("deploy", "d", "# same",
            [new SkillFile("check.sh", "true")]);
        await importer.ImportAsync(Session(), [payload], CancellationToken.None);

        var second = await importer.ImportAsync(Session(), [payload], CancellationToken.None);
        Assert.Equal(["deploy"], second.Unchanged);
        Assert.Equal(1, (await skills.ListByOwnerAsync("alice")).Single().Version);

        // A content change produces a new version again.
        var third = await importer.ImportAsync(Session(),
            [payload with { Content = "# changed" }], CancellationToken.None);
        Assert.Equal(["deploy"], third.Updated);
        Assert.Equal(2, (await skills.ListByOwnerAsync("alice")).Single().Version);
    }

    [Fact]
    public async Task Import_FileChangeAlone_TriggersAnUpdate()
    {
        var (importer, skills) = Build();
        var payload = new ImportedSkill("deploy", "d", "# same", [new SkillFile("check.sh", "true")]);
        await importer.ImportAsync(Session(), [payload], CancellationToken.None);

        var result = await importer.ImportAsync(Session(),
            [payload with { Files = [new SkillFile("check.sh", "false")] }], CancellationToken.None);
        Assert.Equal(["deploy"], result.Updated);
        var record = (await skills.ListByOwnerAsync("alice")).Single();
        Assert.Equal("false", (await skills.GetFilesAsync(record.Id, 2)).Single().Content);
    }

    [Fact]
    public async Task Import_ReportsInvalidSkills_AsSkipped_AndImportsTheRest()
    {
        var (importer, skills) = Build();
        var result = await importer.ImportAsync(Session(),
            [
                new ImportedSkill("Not Kebab", null, "# x", null),
                new ImportedSkill("fine", null, "# ok", null)
            ],
            CancellationToken.None);

        Assert.Equal(["Not Kebab"], result.Skipped);
        Assert.Equal(["fine"], result.Created);
        Assert.Single(await skills.ListByOwnerAsync("alice"));
    }

    [Fact]
    public async Task Import_DoesNotTouchSameNamedSkill_InAnotherScope()
    {
        var (importer, skills) = Build();
        skills.Add("alice", "deploy", "# personal");

        await importer.ImportAsync(Session("p1"),
            [new ImportedSkill("deploy", null, "# project version", null)], CancellationToken.None);

        var all = await skills.ListByOwnerAsync("alice");
        Assert.Equal(2, all.Count);
        Assert.Equal("# personal", await skills.GetContentAsync(all.Single(r => r.ProjectId is null)));
        Assert.Equal("# project version", await skills.GetContentAsync(all.Single(r => r.ProjectId == "p1")));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("project")]
    public async Task LegacyImportChecksNormalizedPathsAndBodiesAcrossHistory(string? project)
    {
        var (importer, skills) = Build();
        var session = Session(project);
        var original = new ImportedSkill("deploy", null, "# same",
            [new("scripts/run", "first"), new("notes", "info")]);
        await importer.ImportAsync(session, [original], default);
        var renamed = original with { Files = [new("scripts/start", "first"), new("notes", "info")] };
        Assert.Single((await importer.ImportAsync(session, [renamed], default)).Updated);
        await importer.ImportAsync(session, [original with { Content = "# latest" }], default);
        var old = original with { Files = [new("notes", "info"), new(@"scripts\run", "first")] };
        var match = await importer.ImportAsync(session, [old], default);
        Assert.Single(match.Unchanged);
        Assert.Equal(1, Assert.Single(match.Bases).Version);
        Assert.Equal(3, Assert.Single(await skills.ListByOwnerAsync("alice")).Version);
    }

    [Fact]
    public async Task SessionCreatedFolderNeedsItsOriginalIdentityAndVersion()
    {
        var (importer, skills) = Build();
        var folder = new ImportedSkill("deploy", null, "# first", [], BaseVersion: 0);
        async Task<ImportSkillsResult> Save(ImportedSkill skill) =>
            await importer.ImportAsync(Session(), [skill], default);
        var origin = Assert.Single((await Save(folder)).Bases);
        var edit = folder with { BaseId = origin.Id, BaseVersion = 1, Content = "# edited" };
        Assert.Single((await Save(edit)).Updated);
        Assert.Contains("v2", (await Save(edit with { Content = "# local" })).Conflicts["deploy"]);
        Assert.Contains("v2", (await Save(folder with { Content = "# unknown" })).Conflicts["deploy"]);
        await skills.DeleteAsync("alice", origin.Id);
        Assert.Single((await Save(edit)).Conflicts);
        Assert.Empty(await skills.ListByOwnerAsync("alice"));
        var replacement = skills.Add("alice", "deploy", "# replacement");
        Assert.Single((await Save(edit)).Conflicts);
        Assert.Equal("# replacement", await skills.GetContentAsync(replacement));
    }

    [Fact]
    public async Task RestoredSharedCopyDoesNotCreateAProjectOverride()
    {
        var skills = new InMemorySkillStore();
        var shares = new InMemoryLibraryShareStore();
        var shared = skills.Add("bob", "deploy", "# shared");
        await shares.SetSharesAsync(LibraryItemTypes.Skill, shared.Id, true, null, null, "bob");
        var library = new LibraryAccessService(new InMemoryMcpServerStore(), skills, shares,
            new FakeEnterpriseLicense(true));
        var importer = new SkillImporter(skills, LibraryTest.SearchService(skills),
            NullLogger<SkillImporter>.Instance, library);
        var copy = new ImportedSkill("deploy", null, "# shared", [], BaseVersion: 0);
        var match = await importer.ImportAsync(Session("p"), [copy], default);
        Assert.Equal(shared.Id, Assert.Single(match.Bases).Id);
        var edit = await importer.ImportAsync(Session("p"), [copy with { Content = "# local" }], default);
        Assert.Single(edit.Conflicts);
        Assert.Empty(await skills.ListByOwnerAsync("alice"));
    }

    [Fact]
    public async Task HistoricalMatchKeepsCurrentBaseForTheNextEdit()
    {
        var (importer, _) = Build();
        async Task<SkillBase> Save(string text, SkillBase? origin = null)
        {
            var folder = new ImportedSkill("deploy", null, text, [], origin?.Version ?? 0, origin?.Id);
            var result = await importer.ImportAsync(Session(), [folder], default);
            return Assert.Single(result.Bases);
        }
        var first = await Save("# one");
        var second = await Save("# two", first);
        var undo = await Save("# one", second);
        Assert.Equal(2, undo.Version);
        Assert.Equal(1, undo.EarlierVersion);
        Assert.Equal(3, (await Save("# next", undo)).Version);
    }
}
