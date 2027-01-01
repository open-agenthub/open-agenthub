using AgentHub.Api.Browser;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// A scheduled session's task can be read and changed after creation (#724): the change is written
/// into the CronJob's template, so the next run starts on it, and refused wherever a run would not.
/// </summary>
public class ScheduledSessionTaskTests
{
    [Fact]
    public async Task OnlyTheOwnerSetsTheNextJobsUploadSites()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var edit = new UpdateSessionRequest { ScheduledBrowser = true, RoutineUploadSites = ["https://EXAMPLE.com:443"] };
        await Assert.ThrowsAsync<ArgumentException>(() => rig.Service.UpdateSessionAsync("owner", "sid", edit));
        edit = edit with { OwnerMoves = true, ExpectedRoutineUploadSites = [] };
        var info = await rig.Service.UpdateSessionAsync("owner", "sid", edit);
        Assert.Equal(["https://example.com"], info.RoutineUploadSites);
        var original = Assert.Single(rig.Record.RoutineUploadSites).Value;
        Assert.Equal(original, rig.UploadSnapshot);
        await rig.Service.UpdateSessionAsync("owner", "sid", edit with { ExpectedRoutineUploadSites = ["https://example.com"], RoutineUploadSites = ["example.com", "example.com:444"] });
        Assert.Contains(original, rig.UploadSnapshot);
        await rig.Service.UpdateSessionAsync("owner", "sid", new() { ScheduledBrowser = false });
        Assert.Empty(rig.Record.RoutineUploadSites);
        Assert.Equal("", rig.UploadSnapshot);
        await rig.Service.UpdateSessionAsync("owner", "sid", edit);
        Assert.NotEqual(original, rig.UploadSnapshot);
    }

    [Fact]
    public async Task ANewTask_ReachesTheTemplateAndTheRecord_AndLeavesTheOtherVariablesAlone()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var before = rig.TemplateEnvNames.ToList();

        var info = await rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { Prompt = "Summarise the night\nand post it" });

        Assert.Equal("Summarise the night\nand post it", rig.TemplateEnvValue(ScheduledTemplatePrompt.Variable));
        Assert.Equal("Summarise the night\nand post it", rig.Record.Prompt);
        Assert.Equal("Summarise the night\nand post it", info.Prompt);
        Assert.Equal(before, rig.TemplateEnvNames);
        Assert.Equal("0 3 * * *", rig.Record.Schedule);
    }

    [Fact]
    public async Task TheBrowserSwitch_ReachesTheTemplateWithTheRunsIdentity()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var before = rig.TemplateEnvNames.ToList();
        Assert.DoesNotContain("AGENTHUB_POD_UID", before);

        var info = await rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { ScheduledBrowser = true, Prompt = "Collect the invoices" });

        Assert.True(info.ScheduledBrowser && rig.Record.ScheduledBrowser);
        Assert.Equal("1", rig.TemplateEnvValue(ScheduledTemplateBrowser.Variable));
        Assert.Equal("Collect the invoices", rig.TemplateEnvValue(ScheduledTemplatePrompt.Variable));
        // A routine of an older version could not say which run and pod its last report comes from.
        Assert.Equal([.. before, "AGENTHUB_RUN_UID", "AGENTHUB_POD_UID"], rig.TemplateEnvNames);

        await rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { ScheduledBrowser = false });

        Assert.False(rig.Record.ScheduledBrowser);
        Assert.Equal("0", rig.TemplateEnvValue(ScheduledTemplateBrowser.Variable));
        Assert.Equal(before.Count + 2, rig.TemplateEnvNames.Count);
    }

    [Fact]
    public async Task OnlyARoutineTakesTheBrowserSwitch()
    {
        await using var rig = await ScheduleClusterRig.Start();
        rig.Record.Mode = SessionMode.Interactive;

        await Assert.ThrowsAsync<ArgumentException>(() =>
            rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { ScheduledBrowser = true }));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            rig.Service.CreateSessionAsync("owner", new CreateSessionRequest { Prompt = "x", ScheduledBrowser = true }));
    }

    [Fact]
    public async Task ACursorRoutine_CanHaveTheBrowser_AndSoCanItsCopy()
    {
        await using var rig = await ScheduleClusterRig.Start();
        rig.Record.Agent = AgentKind.Cursor;

        await rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { ScheduledBrowser = true });

        Assert.True(rig.Record.ScheduledBrowser);
        Assert.True(SessionDuplication.CopyableRequest(rig.Record, new("Copy", null, false, AgentKind.Cursor, AgentAuthMode.ApiKey)).ScheduledBrowser);
    }

    [Fact]
    public async Task TaskAndScheduleInOneEdit_BothApply()
    {
        await using var rig = await ScheduleClusterRig.Start();

        await rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { Prompt = "Weekly report", Schedule = "0 9 * * 1" });

        Assert.Equal("Weekly report", rig.TemplateEnvValue(ScheduledTemplatePrompt.Variable));
        Assert.Equal("0 9 * * 1", rig.Record.Schedule);
    }

    [Fact]
    public async Task AConcurrentChangeOfTheCronJob_IsReadAgainAndApplied()
    {
        await using var rig = await ScheduleClusterRig.Start();
        rig.Fault = ScheduleFault.ReplaceTemplate; rig.FaultsLeft = 2;

        await rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { Prompt = "Retry me" });

        Assert.Equal("Retry me", rig.TemplateEnvValue(ScheduledTemplatePrompt.Variable));
    }

    [Fact]
    public async Task ARefusedPatch_IsAConflictAndStoresNothing()
    {
        await using var rig = await ScheduleClusterRig.Start();
        rig.Fault = ScheduleFault.ReplaceTemplate;

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { Prompt = "Never stored", Title = "Renamed" }));

        Assert.Null(rig.Record.Prompt);
        Assert.NotEqual("Renamed", rig.Record.Title);
        Assert.NotEqual("Never stored", rig.TemplateEnvValue(ScheduledTemplatePrompt.Variable));
    }

    [Fact]
    public async Task AnUnchangedTask_DoesNotTouchTheTemplate()
    {
        await using var rig = await ScheduleClusterRig.Start();
        await rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { Prompt = "Same" });
        // Refused if it were sent: an unchanged task must not need the cluster.
        rig.Fault = ScheduleFault.ReplaceTemplate;

        await rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { Prompt = "Same", Title = "Renamed" });

        Assert.Equal("Renamed", rig.Record.Title);
    }

    [Fact]
    public async Task AnotherOwner_CannotChangeTheTask()
    {
        await using var rig = await ScheduleClusterRig.Start();

        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            rig.Service.UpdateSessionAsync("someone-else", "sid", new UpdateSessionRequest { Prompt = "Hijacked" }));

        Assert.NotEqual("Hijacked", rig.TemplateEnvValue(ScheduledTemplatePrompt.Variable));
    }

    [Theory]
    [InlineData(SessionMode.Interactive)]
    [InlineData(SessionMode.Autonomous)]
    public void OnlyAScheduledSession_TakesANewTask(SessionMode mode)
    {
        var record = new SessionRecord { Id = "s", Owner = "o", CallbackToken = "t", Mode = mode };
        var error = Assert.Throws<ArgumentException>(() => SessionUpdateValidator.Validate(record, new UpdateSessionRequest { Prompt = "x" }));
        Assert.Contains("scheduled", error.Message);
    }

    [Theory]
    [InlineData("")]
    [InlineData("   \n")]
    public void ABlankTask_IsRefusedAsOnCreate(string prompt)
    {
        var record = new SessionRecord { Id = "s", Owner = "o", CallbackToken = "t", Mode = SessionMode.Scheduled, Schedule = "0 3 * * *" };
        var error = Assert.Throws<ArgumentException>(() => SessionUpdateValidator.Validate(record, new UpdateSessionRequest { Prompt = prompt }));
        Assert.Equal("A prompt is required for Autonomous/Scheduled sessions.", error.Message);
    }

    [Fact]
    public void ATemplateWithoutTheVariable_IsRefusedInsteadOfStoringATaskNoRunGets()
    {
        var spec = SessionSecretPodSpecTests.Build(withSecrets: true);
        spec.Containers.Single(c => c.Name == "agent").Env.Remove(
            spec.Containers.Single(c => c.Name == "agent").Env.Single(e => e.Name == ScheduledTemplatePrompt.Variable));

        Assert.Throws<InvalidOperationException>(() => ScheduledTemplatePrompt.ValuePath(spec));
    }

    [Fact]
    public void TheRemoteApi_ForwardsTheTask()
        => Assert.Equal("Do it", new RemoteUpdateSessionRequest { Prompt = "Do it" }.ToUpdate().Prompt);

    [Fact]
    public void ADuplicate_CopiesTheTaskUnlessTheDialogChangedIt()
    {
        var source = new SessionRecord { Id = "s", Owner = "o", CallbackToken = "t", Mode = SessionMode.Scheduled, Schedule = "0 3 * * *", Prompt = "Old task" };

        Assert.Equal("Old task", SessionDuplication.CopyableRequest(source, new DuplicateSessionRequest("copy", null, false)).Prompt);
        Assert.Equal("New task", SessionDuplication.CopyableRequest(source, new DuplicateSessionRequest("copy", null, false, Prompt: "New task")).Prompt);
        // Blank is "none", which create then refuses for an unattended copy rather than running it empty.
        Assert.Null(SessionDuplication.CopyableRequest(source, new DuplicateSessionRequest("copy", null, false, Prompt: " ")).Prompt);
    }
}
