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

    /// <summary>JSON Patch operations that add what the template lacks. What it has stays as it is.</summary>
    public static IReadOnlyList<object> Operations(V1PodSpec spec)
    {
        var container = spec.Containers.ToList().FindIndex(c => c.Name == "agent");
        // The hub always writes variables. A template without any was edited by hand, and there is no list to add to.
        if (container < 0 || spec.Containers[container].Env is not { Count: > 0 } env) return [];
        return [.. Variables().Where(wanted => env.All(e => e.Name != wanted.Name))
            .Select(missing => new { op = "add", path = $"/spec/jobTemplate/spec/template/spec/containers/{container}/env/-", value = missing })];
    }

    private static V1EnvVar Field(string name, string path) =>
        new() { Name = name, ValueFrom = new V1EnvVarSource { FieldRef = new V1ObjectFieldSelector { FieldPath = path } } };
}
