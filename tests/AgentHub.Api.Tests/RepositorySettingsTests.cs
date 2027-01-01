using System.Text.Json;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using k8s;
using k8s.Models;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Whether a repository's own agent settings start with a session (docs/project-agent-settings.md).</summary>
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
    [InlineData(null)]
    [InlineData(true)]
    [InlineData(false)]
    public void ACopyKeepsTheValue(bool? setting)
    {
        var source = new SessionRecord { Id = "s", Owner = "o", Title = "t", CallbackToken = "x", RepositorySettings = setting };
        Assert.Equal(setting, SessionDuplication.CopyableRequest(source, new DuplicateSessionRequest("copy", null, false, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null)).RepositorySettings);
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
