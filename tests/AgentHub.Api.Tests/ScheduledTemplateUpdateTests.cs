using AgentHub.Api.Services;
using k8s;
using k8s.Models;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A routine made by an older version gets, with its new runtime image, the variables this image reads (#974).</summary>
public class ScheduledTemplateUpdateTests
{
    private const string Run = "AGENTHUB_RUN_UID", Pod = "AGENTHUB_POD_UID";

    [Fact]
    public async Task TheRuntimeUpdate_AddsWhatTheTemplateLacks_Once()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var before = rig.TemplateEnvNames.ToList();
        Assert.DoesNotContain(Run, before);

        await rig.Service.UpdateRuntimeImageAsync("owner", "sid");

        var agent = await AgentAsync(rig);
        Assert.Equal([.. before, Run, Pod], rig.TemplateEnvNames);
        Assert.Equal("metadata.labels['batch.kubernetes.io/controller-uid']", agent.Env.Single(e => e.Name == Run).ValueFrom.FieldRef.FieldPath);
        var image = agent.Image;

        // Up to date: not even a patch.
        var version = await VersionAsync(rig);
        await rig.Service.UpdateRuntimeImageAsync("owner", "sid");
        Assert.Equal(version, await VersionAsync(rig));

        // The image is the current one and only the variable is missing.
        await PatchAsync(rig, new { op = "remove", path = "/spec/jobTemplate/spec/template/spec/containers/0/env" },
            new { op = "add", path = "/spec/jobTemplate/spec/template/spec/containers/0/env", value = agent.Env.Where(e => e.Name is not (Run or Pod)) });
        await rig.Service.UpdateRuntimeImageAsync("owner", "sid");
        Assert.Equal([.. before, Run, Pod], rig.TemplateEnvNames);
        Assert.Equal(image, (await AgentAsync(rig)).Image);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("example.com/own:1")]
    public async Task SwitchingTheBrowserOn_UpdatesTheRuntimeToo_ButNotAnImageOfItsOwn(string? own)
    {
        await using var rig = await ScheduleClusterRig.Start();
        await rig.Service.UpdateRuntimeImageAsync("owner", "sid");
        var current = (await AgentAsync(rig)).Image;
        rig.Record.Image = own;
        var old = own ?? "example.com/claude:old";
        await PatchAsync(rig, new { op = "replace", path = "/spec/jobTemplate/spec/template/spec/containers/0/image", value = old });

        // Switching it off is no reason to change the runtime.
        rig.Record.ScheduledBrowser = true;
        await rig.Service.UpdateSessionAsync("owner", "sid", new() { ScheduledBrowser = false });
        Assert.Equal(old, (await AgentAsync(rig)).Image);

        await rig.Service.UpdateSessionAsync("owner", "sid", new() { ScheduledBrowser = true });
        Assert.Equal(own ?? current, (await AgentAsync(rig)).Image);
        Assert.Equal("1", rig.TemplateEnvValue("AGENTHUB_BROWSER_ENABLED"));
    }

    [Fact]
    public async Task ACustomImage_KeepsItsTemplate()
    {
        await using var rig = await ScheduleClusterRig.Start();
        rig.Record.Image = "example.com/own:1";
        var version = await VersionAsync(rig);

        await Assert.ThrowsAsync<InvalidOperationException>(() => rig.Service.UpdateRuntimeImageAsync("owner", "sid"));

        Assert.Equal(version, await VersionAsync(rig));
    }

    [Fact]
    public void AnEntryThatExists_AndATemplateEditedByHand_StayAsTheyAre()
    {
        V1PodSpec Spec(string name, params V1EnvVar[] env) => new() { Containers = [new() { Name = "sidecar" }, new() { Name = name, Env = env }] };

        Assert.Equal(2, ScheduledTemplateUpdate.Operations(Spec("agent", new V1EnvVar { Name = "A", Value = "a" })).Count);
        Assert.Single(ScheduledTemplateUpdate.Operations(Spec("agent", new V1EnvVar { Name = Run, Value = "own" })));
        Assert.Empty(ScheduledTemplateUpdate.Operations(Spec("agent", new V1EnvVar { Name = Run, Value = "own" }, new V1EnvVar { Name = Pod, Value = "own" })));
        Assert.Empty(ScheduledTemplateUpdate.Operations(Spec("agent")));
        Assert.Empty(ScheduledTemplateUpdate.Operations(Spec("other", new V1EnvVar { Name = "A", Value = "a" })));
    }

    private static Task<V1CronJob> CronAsync(ScheduleClusterRig rig) => rig.Cluster.BatchV1.ReadNamespacedCronJobAsync("session-sid", "proof");
    private static async Task<string> VersionAsync(ScheduleClusterRig rig) => (await CronAsync(rig)).Metadata.ResourceVersion;
    private static async Task<V1Container> AgentAsync(ScheduleClusterRig rig) =>
        (await CronAsync(rig)).Spec.JobTemplate.Spec.Template.Spec.Containers.Single(c => c.Name == "agent");
    private static Task PatchAsync(ScheduleClusterRig rig, params object[] operations) => rig.Cluster.BatchV1.PatchNamespacedCronJobAsync(
        new V1Patch(KubernetesJson.Serialize(operations), V1Patch.PatchType.JsonPatch), "session-sid", "proof");
}
