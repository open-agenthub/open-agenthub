using System.Text.Json;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using k8s;
using k8s.Models;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Whether a repository's own agent settings start with a session (docs/project-agent-settings.md).</summary>
[Collection("ScheduleClusterRig on Postgres")] // They lock the same session id, for the whole database.
public class RepositorySettingsTests
{
    private const string Variable = AgentPodSpecFactory.RepositorySettingsVariable;

    [Theory]
    [InlineData(null, "1")]
    [InlineData(true, "1")]
    [InlineData(false, "0")]
    public void OnlyAnExplicitNoLeavesThemOut(bool? setting, string value) =>
        Assert.Equal(value, AgentPodSpecFactory.RepositorySettingsValue(setting));

    [Theory]
    [InlineData("""{"title":"x"}""", null)]
    [InlineData("""{"title":"x","repositorySettings":false}""", false)]
    public void ARequestWithoutTheField_MeansAsBefore(string json, bool? expected) =>
        Assert.Equal(expected, JsonSerializer.Deserialize<CreateSessionRequest>(json, JsonSerializerOptions.Web)!.RepositorySettings);

    [Theory]
    // One from before the choice uses them, and so does its copy, whatever the administrator's default is.
    [InlineData(null, true, true)]
    [InlineData(null, false, null)]
    [InlineData(true, true, true)]
    [InlineData(false, true, false)]
    public void ACopyDoesWhatItsSourceDoes(bool? setting, bool repository, bool? expected)
    {
        var source = new SessionRecord { Id = "s", Owner = "o", Title = "t", CallbackToken = "x", RepositorySettings = setting, RepoUrl = repository ? "https://example.com/a" : null };
        Assert.Equal(expected, SessionDuplication.CopyableRequest(source, new DuplicateSessionRequest("copy", null, false, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null)).RepositorySettings);
    }

    [Fact]
    public async Task ARoutineGetsTheValueInItsTemplate_AndARuntimeThatKnowsIt()
    {
        await using var rig = await ScheduleClusterRig.Start();
        await rig.Service.UpdateRuntimeImageAsync("owner", "sid");
        var current = (await AgentAsync(rig)).Image;
        await SetImageAsync(rig, "example.com/claude:old");
        var names = rig.TemplateEnvNames.Where(name => name != Variable).ToList();

        await rig.Service.UpdateSessionAsync("owner", "sid", new() { RepositorySettings = false });
        Assert.Equal("0", rig.TemplateEnvValue(Variable));
        Assert.Equal(current, (await AgentAsync(rig)).Image);
        Assert.False(rig.Record.RepositorySettings);

        await SetImageAsync(rig, "example.com/claude:old");
        await rig.Service.UpdateSessionAsync("owner", "sid", new() { RepositorySettings = true });
        Assert.Equal("1", rig.TemplateEnvValue(Variable));
        Assert.Equal("example.com/claude:old", (await AgentAsync(rig)).Image);
        Assert.Single(rig.TemplateEnvNames, Variable);
        Assert.Equal(names, rig.TemplateEnvNames.Where(name => name != Variable));
    }

    [Theory]
    [InlineData("1", false, "Running", true)]
    [InlineData("0", false, "Running", false)]
    [InlineData("0", null, "Running", true)]
    [InlineData(null, null, "Running", false)]
    [InlineData(null, false, "Running", true)]
    [InlineData("1", false, "Failed", false)]
    public void AChangedChoiceWaitsForARestartOfALivePod(string? live, bool? stored, string phase, bool pending)
    {
        var pod = new V1Pod { Metadata = new(), Status = new() { Phase = phase },
            Spec = new() { Containers = [new() { Name = "agent", Env = live is null ? [] : [new() { Name = Variable, Value = live }] }] } };
        var record = new SessionRecord { Id = "s", Owner = "o", Title = "t", CallbackToken = "x", RepositorySettings = stored };
        Assert.Equal(pending, RepositorySettingsState.PendingRestart(record, pod));
        Assert.False(RepositorySettingsState.PendingRestart(record, null));
    }

    [Fact]
    public void OnlyALongSilenceOfARuntimeThatWasTold_CountsAsNoAnswer()
    {
        var now = DateTime.UtcNow;
        SessionRecord Record(bool? setting, RepositorySettingsReport? report = null) =>
            new() { Id = "s", Owner = "o", Title = "t", CallbackToken = "x", RepositorySettings = setting, RepositorySettingsReport = report };
        V1Pod Pod(double minutes, string value = "0", string phase = "Running") => new() { Metadata = new(),
            Spec = new() { Containers = [new() { Name = "agent", Env = [new() { Name = Variable, Value = value }] }] },
            Status = new() { Phase = phase, ContainerStatuses = [new() { Name = "agent", State = new() { Running = new() { StartedAt = now.AddMinutes(-minutes) } } }] } };

        Assert.True(RepositorySettingsState.Unanswered(Record(false), Pod(4), now));
        Assert.False(RepositorySettingsState.Unanswered(Record(false), Pod(2), now));
        Assert.False(RepositorySettingsState.Unanswered(Record(false, new([], [], [])), Pod(60), now));
        Assert.False(RepositorySettingsState.Unanswered(Record(null), Pod(60, "1"), now));
        // Changed since: this pod was never asked.
        Assert.False(RepositorySettingsState.Unanswered(Record(false), Pod(60, "1"), now));
        Assert.False(RepositorySettingsState.Unanswered(Record(false), Pod(60, phase: "Failed"), now));
        Assert.False(RepositorySettingsState.Unanswered(Record(false), null, now));
    }

    [Fact]
    public void AScheduleWithAnImageOfItsOwn_KeepsIt_AndGetsTheCurrentRuntime()
    {
        V1PodSpec Spec(params V1Container[] init) => new() { Containers = [new() { Name = "agent", Image = "example.com/own:1" }], InitContainers = init };
        var operations = ScheduledTemplateUpdate.CopiedRuntimeOperations(Spec(
            new() { Name = "prepare-tmp", Image = "example.com/claude:old" }, new() { Name = "git-clone", Image = "example.com/git:1" },
            new() { Name = "copy-runtime", Image = "example.com/claude:old" }), "example.com/claude:new").Select(o => KubernetesJson.Serialize(o)).ToList();
        Assert.Equal(2, operations.Count);
        Assert.All(operations, o => Assert.Contains("example.com/claude:new", o));
        Assert.Contains(operations, o => o.Contains("/initContainers/0/image")); Assert.Contains(operations, o => o.Contains("/initContainers/2/image"));
        Assert.Empty(ScheduledTemplateUpdate.CopiedRuntimeOperations(Spec(new V1Container { Name = "copy-runtime", Image = "example.com/claude:new" }), "example.com/claude:new"));
        Assert.Empty(ScheduledTemplateUpdate.CopiedRuntimeOperations(new V1PodSpec { Containers = [] }, "x"));
    }

    [Theory]
    [InlineData(null, null)]
    [InlineData(null, true)]
    [InlineData("example.com/own:1", null)]
    [InlineData("example.com/own:1", true)]
    public async Task ARoutineOfAnOlderHub_NamesItsRuns_SoThatTheAnswerCounts(string? own, bool? browser)
    {
        // Without AGENTHUB_RUN_UID the hub cannot tell which run an answer is from, and ignores it.
        await using var rig = await ScheduleClusterRig.Start();
        rig.Record.Image = own;
        Assert.DoesNotContain("AGENTHUB_RUN_UID", rig.TemplateEnvNames);
        await rig.Service.UpdateSessionAsync("owner", "sid", new() { RepositorySettings = false, ScheduledBrowser = browser });
        foreach (var name in new[] { Variable, "AGENTHUB_RUN_UID", "AGENTHUB_POD_UID" }) Assert.Single(rig.TemplateEnvNames, name);
        Assert.Equal("0", rig.TemplateEnvValue(Variable));
    }

    [Fact]
    public async Task AnEditWithoutTheField_ChangesNeitherTheValueNorTheTemplate()
    {
        await using var rig = await ScheduleClusterRig.Start();
        rig.Record.RepositorySettings = false;
        var version = await VersionAsync(rig);
        await rig.Service.UpdateSessionAsync("owner", "sid", new() { Title = "new", RepositorySettings = null });
        await rig.Service.UpdateSessionAsync("owner", "sid", new() { Title = "new", RepositorySettings = false });
        Assert.False(rig.Record.RepositorySettings);
        Assert.Equal(version, await VersionAsync(rig));
    }

    [Fact]
    public void ARepositoryHasOneName_TheSameAsOnThePage()
    {
        // The page reads the same file (repository-settings.test.js), so that the two cannot drift apart.
        var table = JsonSerializer.Deserialize<string?[][]>(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "repository-keys.json")))!;
        Assert.True(table.Length > 20);
        Assert.Equal(table.Select(row => (row[0], row[1])), table.Select(row => (row[0], (string?)RepositorySettingsChoices.Key(row[0]))));
    }

    [PostgreSqlFact]
    public async Task TheLastChoiceIsRememberedPerPersonAndRepository()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var choices = new RepositorySettingsChoices(db.Configuration);
        await choices.RememberAsync("one", ["https://git.example.com/a/b.git", "git@git.example.com:a/b", "", "https://git.example.com/c/d"], false, default);
        await choices.RememberAsync("one", ["https://git.example.com/c/d"], true, default);
        await choices.RememberAsync("two", ["https://git.example.com/a/b"], true, default);
        Assert.Equal(new Dictionary<string, bool> { ["git.example.com/a/b"] = false, ["git.example.com/c/d"] = true }, await choices.ListAsync("one", default));
        Assert.Equal(new Dictionary<string, bool> { ["git.example.com/a/b"] = true }, await choices.ListAsync("two", default));
        Assert.Empty(await choices.ListAsync("three", default));
    }

    private const string Own = "https://git.example.com/team/shop.git", Allowed = "https://git.example.com/team/docs", Refused = "https://git.example.com/team/old",
        Unknown = "https://elsewhere.example.com/x/y", Broken = "https://user:secret@example.com/a%zz";

    [Theory]
    // The parent's repository, also in another spelling: the parent's value.
    [InlineData(null, null, true, null, "git@git.example.com:team/shop")]
    [InlineData(true, true, true, null, Own)]
    [InlineData(null, false, false, null, Own)]
    [InlineData(false, true, false, "leaves them out", Own)]
    [InlineData(false, null, false, "leaves them out", Allowed)]
    // No repository: nothing that could be brought in.
    [InlineData(null, null, null, null)]
    // Another one: only what the owner chose for it, whatever the agent says.
    [InlineData(null, null, true, null, Allowed)]
    [InlineData(null, true, true, null, Own, Allowed)]
    [InlineData(null, true, false, "team/old", Refused)]
    [InlineData(true, true, false, "elsewhere.example.com/x/y", Unknown)]
    [InlineData(null, null, false, "elsewhere.example.com/x/y", Own, Allowed, Unknown)]
    [InlineData(null, true, false, "could not be read", Broken)]
    public void AChildGetsThemOnlyForWhatTheParentHasOrTheOwnerAllowed(bool? parent, bool? asked, bool? expected, string? reason, params string[] repos)
    {
        var choices = new Dictionary<string, bool> { ["git.example.com/team/docs"] = true, ["git.example.com/team/old"] = false };
        var (value, why) = ChildRepositorySettings.Decide(parent, [new RepoRef { Url = Own }], repos.Select(url => new RepoRef { Url = url, ProviderId = "git" }), asked, choices);
        Assert.Equal(expected, value);
        if (reason is null) Assert.Null(why); else Assert.Contains(reason, why);
        Assert.DoesNotContain("secret", why ?? "");
    }

    [PostgreSqlFact]
    public async Task AChildOnAnotherRepository_StartsWithoutThem_UntilTheOwnerAllowedIt()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start();
        rig.Record.ProjectId = null;
        rig.Record.ReposJson = JsonSerializer.Serialize(new[] { new RepoRef { Url = Own } });
        await db.Sessions.UpsertAsync(rig.Record);
        var choices = new RepositorySettingsChoices(db.Configuration);
        var hub = rig.CreateService(db, settingsChoices: choices);
        await hub.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
        async Task<(bool?, bool, string)> StartAsync(string? parent, string url)
        {
            var info = await hub.CreateSessionAsync("owner", new() { Title = "child", Prompt = "Go", Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Scheduled,
                Schedule = "0 6 * * *", ParentSessionId = parent, Repos = [new RepoRef { Url = url }], RepositorySettings = true });
            Assert.Equal(info.RepositorySettings, (await db.Sessions.GetByIdAsync(info.Id))!.RepositorySettings);
            // What the agent's container is really started with.
            var env = System.Text.Json.Nodes.JsonNode.Parse(rig.CreatedSchedules[$"session-{info.Id}"])!["spec"]!["jobTemplate"]!["spec"]!["template"]!["spec"]!["containers"]!.AsArray()
                .Single(c => c!["name"]!.GetValue<string>() == "agent")!["env"]!.AsArray().Single(e => e!["name"]!.GetValue<string>() == Variable)!["value"]!.GetValue<string>();
            return (info.RepositorySettings, info.RepositorySettingsReason is not null, env);
        }
        Assert.Equal((true, false, "1"), await StartAsync("sid", "https://GIT.example.com:443/team/shop/"));
        Assert.Equal((false, true, "0"), await StartAsync("sid", Unknown));
        // Somebody else's choice does not count, the owner's does. A session without a parent is as before.
        await choices.RememberAsync("other", [Unknown], true, default);
        Assert.Equal((false, true, "0"), await StartAsync("sid", Unknown));
        Assert.Equal((true, false, "1"), await StartAsync(null, Unknown));
        await choices.RememberAsync("owner", [Unknown + ".git"], true, default);
        Assert.Equal((true, false, "1"), await StartAsync("sid", Unknown));
    }

    [PostgreSqlFact]
    public async Task OffUnlessChosen_IsForNewSessionsWithoutAChoice_AndNeverDecidesAboutAChild()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start();
        (rig.Record.ProjectId, rig.Record.ReposJson) = (null, JsonSerializer.Serialize(new[] { new RepoRef { Url = Own } }));
        await db.Sessions.UpsertAsync(rig.Record);
        var (choices, defaults) = (new RepositorySettingsChoices(db.Configuration), new SessionDefaultsStore(db.Configuration));
        var hub = rig.CreateService(db, settingsChoices: choices, defaults: defaults);
        await hub.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
        Task<SessionInfo> StartAsync(bool? asked, string? parent, params string[] repos) => hub.CreateSessionAsync("owner", new() { Title = "new", Prompt = "Go", Agent = AgentKind.Claude,
            AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Scheduled, Schedule = "0 6 * * *", ParentSessionId = parent, Repos = [.. repos.Select(url => new RepoRef { Url = url })], RepositorySettings = asked });
        async Task<bool?> ValueAsync(bool? asked, string? parent, params string[] repos) => (await StartAsync(asked, parent, repos)).RepositorySettings;

        var before = await StartAsync(null, null, Own);
        Assert.Null(before.RepositorySettings);
        await defaults.SetRepositorySettingsAsync(RepositorySettingsDefault.OffUnlessChosen, default);

        var off = await StartAsync(null, null, Own);
        Assert.False(off.RepositorySettings);
        Assert.Contains("unless somebody chooses", off.RepositorySettingsReason);
        Assert.True(await ValueAsync(true, null, Own));
        Assert.Null(await ValueAsync(null, null));
        // What was there before keeps its value: the routine itself, its copy, and what it starts.
        Assert.Null((await db.Sessions.GetByIdAsync(before.Id))!.RepositorySettings);
        Assert.True((await hub.DuplicateSessionAsync("owner", before.Id, new DuplicateSessionRequest("copy", null, false))).RepositorySettings);
        Assert.True(await ValueAsync(null, before.Id, Own));
        // A child follows its parent and the owner's choice, and stores what came out of it.
        Assert.True(await ValueAsync(null, "sid", Own));
        Assert.False(await ValueAsync(null, off.Id, Own));
        Assert.False(await ValueAsync(null, "sid", Allowed));
        await choices.RememberAsync("owner", [Allowed], true, default);
        Assert.True(await ValueAsync(null, "sid", Allowed));
        // Back again: only for what is created from now on.
        await defaults.SetRepositorySettingsAsync(RepositorySettingsDefault.AsToday, default);
        Assert.Null(await ValueAsync(null, null, Own));
        Assert.False((await db.Sessions.GetByIdAsync(off.Id))!.RepositorySettings);
    }

    [PostgreSqlFact]
    public async Task TheFirstRepositoryOfASession_IsDecidedLikeANewOne()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start();
        var defaults = new SessionDefaultsStore(db.Configuration);
        await defaults.SetRepositorySettingsAsync(RepositorySettingsDefault.OffUnlessChosen, default);
        var hub = rig.CreateService(db, defaults: defaults);
        foreach (var (had, asked, expected) in new (string?, bool?, bool?)[] { (null, null, false), (null, true, true), (Own, null, null) })
        {
            (rig.Record.Mode, rig.Record.ProjectId, rig.Record.Status, rig.Record.RepoUrl, rig.Record.ReposJson, rig.Record.RepositorySettings) = (SessionMode.Interactive, null, "Paused", had, null, null);
            await db.Sessions.UpsertAsync(rig.Record);
            await hub.UpdateSessionAsync("owner", "sid", new() { Repos = [new RepoRef { Url = Own }, new RepoRef { Url = Allowed }], RepositorySettings = asked });
            Assert.Equal(expected, (await db.Sessions.GetByIdAsync("sid"))!.RepositorySettings);
        }
    }

    [PostgreSqlFact]
    public async Task OnlyAnAdministratorSetsTheDefault_AndOnlyToAKnownValue()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["Ee:Admins"] = "alice" }).Build();
        var access = new AgentHub.Api.Admin.AdminAccess(config, Microsoft.Extensions.Logging.Abstractions.NullLogger<AgentHub.Api.Admin.AdminAccess>.Instance, []);
        async Task<Microsoft.AspNetCore.Mvc.IActionResult> SaveAsync(string user, RepositorySettingsDefault value) =>
            await new AgentHub.Api.Controllers.SessionDefaultsController(new SessionDefaultsStore(db.Configuration), access)
            {
                ControllerContext = new() { HttpContext = new Microsoft.AspNetCore.Http.DefaultHttpContext { User = new(new System.Security.Claims.ClaimsIdentity([new("preferred_username", user)], "test")) } }
            }.SaveRepositorySettings(new() { Value = value }, default);
        Assert.IsType<Microsoft.AspNetCore.Mvc.ForbidResult>(await SaveAsync("bob", RepositorySettingsDefault.OffUnlessChosen));
        Assert.IsType<Microsoft.AspNetCore.Mvc.BadRequestObjectResult>(await SaveAsync("alice", (RepositorySettingsDefault)7));
        Assert.Equal(RepositorySettingsDefault.AsToday, (await new SessionDefaultsStore(db.Configuration).ReadAsync(default)).RepositorySettings);
        var saved = Assert.IsType<Microsoft.AspNetCore.Mvc.OkObjectResult>(await SaveAsync("alice", RepositorySettingsDefault.OffUnlessChosen));
        Assert.Equal(RepositorySettingsDefault.OffUnlessChosen, Assert.IsType<SessionDefaults>(saved.Value).RepositorySettings);
    }

    [PostgreSqlFact]
    public async Task TheTwoDefaultsDoNotTouchEachOther()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        var defaults = new SessionDefaultsStore(db.Configuration);
        await defaults.SetRepositorySettingsAsync(RepositorySettingsDefault.OffUnlessChosen, default);
        Assert.Equal(new SessionDefaults(true, true, false, RepositorySettingsDefault.OffUnlessChosen), await defaults.ReadAsync(default));
        await defaults.SetAsync(false, default);
        await defaults.SetAsync(null, default);
        Assert.Equal(new SessionDefaults(true, true, false, RepositorySettingsDefault.OffUnlessChosen), await defaults.ReadAsync(default));
        // From a newer version: never more than what this one can leave out.
        await using var source = Npgsql.NpgsqlDataSource.Create(db.Configuration["ConnectionStrings:Postgres"]!);
        await using (var cmd = source.CreateCommand("UPDATE session_defaults SET repository_settings = 'Later'")) await cmd.ExecuteNonQueryAsync();
        Assert.Equal(RepositorySettingsDefault.OffUnlessChosen, (await defaults.ReadAsync(default)).RepositorySettings);
    }

    [PostgreSqlFact]
    public async Task ANewTriggerLeavesThemOut_AnOldOneKeepsUsingThem()
    {
        await using var database = await WebhookTriggerDatabase.CreateAsync();
        CreateWebhookTriggerRequest Request(bool use) => new() { Name = "t", PromptTemplate = "p", RepositorySettings = use };
        Assert.False((await database.Store.CreateAsync("alice", new() { Name = "t", PromptTemplate = "p" }, "protected:x")).RepositorySettings);
        var created = await database.Store.CreateAsync("alice", Request(true), "protected:x");
        Assert.True((await database.Store.GetByIdAsync(created.Id))!.Info.RepositorySettings);
        Assert.Equal("protected:x", (await database.Store.GetByIdAsync(created.Id))!.SecretProtected);
    }

    private static Task<V1CronJob> CronAsync(ScheduleClusterRig rig) => rig.Cluster.BatchV1.ReadNamespacedCronJobAsync("session-sid", "proof");
    private static async Task<string> VersionAsync(ScheduleClusterRig rig) => (await CronAsync(rig)).Metadata.ResourceVersion;
    private static async Task<V1Container> AgentAsync(ScheduleClusterRig rig) =>
        (await CronAsync(rig)).Spec.JobTemplate.Spec.Template.Spec.Containers.Single(c => c.Name == "agent");
    private static Task SetImageAsync(ScheduleClusterRig rig, string image) => rig.Cluster.BatchV1.PatchNamespacedCronJobAsync(
        new V1Patch(KubernetesJson.Serialize(new object[] { new { op = "replace", path = "/spec/jobTemplate/spec/template/spec/containers/0/image", value = image } }),
            V1Patch.PatchType.JsonPatch), "session-sid", "proof");
}
