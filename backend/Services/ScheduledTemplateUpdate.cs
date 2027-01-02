using k8s.Models;

namespace AgentHub.Api.Services;

/// <summary>
/// Variables that every run of a schedule needs since a certain version. New schedules get them from
/// <see cref="AgentPodSpecFactory"/>. A template written by an older version lacks them and is brought up to date
/// together with its runtime image, because it is the newer image that reads them (docs/scheduled-run-reports.md), and
/// when its owner switches the browser.
/// </summary>
public static class ScheduledTemplateUpdate
{
    public static IReadOnlyList<V1EnvVar> Variables() =>
    [
        // Every run has the same token. This tells its reports from the previous run's (RunReports).
        Field("AGENTHUB_RUN_UID", "metadata.labels['batch.kubernetes.io/controller-uid']"),
        // And this which pod of the run, so that a last report stops only that pod's browser.
        Field("AGENTHUB_POD_UID", "metadata.uid")
    ];

    /// <summary>Change only the next runs. The current pod keeps its original task and level.</summary>
    public static IEnumerable<object> EffortOperations(V1PodSpec spec, string? level)
    {
        const string name = "AGENTHUB_MODEL_EFFORT";
        var container = spec.Containers.ToList().FindIndex(c => c.Name == "agent");
        if (container < 0 || spec.Containers[container].Env is not { Count: > 0 } env)
            throw new InvalidOperationException("The schedule has no agent environment.");
        var index = env.ToList().FindIndex(e => e.Name == name);
        var path = $"/spec/jobTemplate/spec/template/spec/containers/{container}/env/";
        if (level is not null)
            yield return new { op = "add", path = path + (index < 0 ? "-" : index + "/value"),
                value = index < 0 ? (object)new V1EnvVar { Name = name, Value = level } : level };
        else if (index >= 0)
            yield return new { op = "remove", path = path + index };
    }

    /// <summary>JSON Patch operations that add what the template lacks. What it has stays as it is.</summary>
    public static IReadOnlyList<object> Operations(V1PodSpec spec)
    {
        var container = spec.Containers.ToList().FindIndex(c => c.Name == "agent");
        // The hub always writes variables. A template without any was edited by hand, and there is no list to add to.
        if (container < 0 || spec.Containers[container].Env is not { Count: > 0 } env) return [];
        return [.. Variables().Where(wanted => env.All(e => e.Name != wanted.Name))
            .Select(missing => new { op = "add", path = $"/spec/jobTemplate/spec/template/spec/containers/{container}/env/-", value = missing })];
    }

    /// <summary>JSON Patch operations that set the runtime image, also of the init containers that use the same one.</summary>
    public static IEnumerable<object> ImageOperations(V1PodSpec spec, string desired)
    {
        var old = spec.Containers.FirstOrDefault(c => c.Name == "agent")?.Image;
        if (old is null || old == desired) return [];
        return Of("containers", spec.Containers.Select(c => c.Name == "agent"))
            .Concat(Of("initContainers", (spec.InitContainers ?? []).Select(c => c.Image == old)));

        IEnumerable<object> Of(string list, IEnumerable<bool> chosen) => chosen.Select((yes, index) => (yes, index)).Where(c => c.yes)
            .Select(c => new { op = "replace", path = $"/spec/jobTemplate/spec/template/spec/{list}/{c.index}/image", value = desired });
    }

    /// <summary>For a schedule with an image of its own: the init containers that bring the runtime into it.</summary>
    public static IEnumerable<object> CopiedRuntimeOperations(V1PodSpec spec, string desired)
    {
        var init = spec.InitContainers ?? [];
        var old = init.FirstOrDefault(c => c.Name == "copy-runtime")?.Image;
        if (old is null || old == desired) return [];
        return init.Select((container, index) => (container, index)).Where(c => c.container.Image == old)
            .Select(c => new { op = "replace", path = $"/spec/jobTemplate/spec/template/spec/initContainers/{c.index}/image", value = desired });
    }

    private static V1EnvVar Field(string name, string path) =>
        new() { Name = name, ValueFrom = new V1EnvVarSource { FieldRef = new V1ObjectFieldSelector { FieldPath = path } } };
}
