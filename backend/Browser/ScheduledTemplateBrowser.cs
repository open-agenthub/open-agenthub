using k8s.Models;

namespace AgentHub.Api.Browser;

/// <summary>What the browser switch of a routine changes in the CronJob's template. Like the task
/// (<see cref="Services.ScheduledTemplatePrompt"/>) it reaches the next run; one in progress keeps what it has.</summary>
public static class ScheduledTemplateBrowser
{
    public const string Variable = "AGENTHUB_BROWSER_ENABLED";

    /// <summary>Which run and pod a report comes from. No credential: the hub compares them with the browser's lease.</summary>
    public static IEnumerable<V1EnvVar> Identity() =>
    [
        Field("AGENTHUB_RUN_UID", "metadata.labels['batch.kubernetes.io/controller-uid']"),
        Field("AGENTHUB_POD_UID", "metadata.uid")
    ];

    /// <summary>JSON Patch operations. A routine made by an older version lacks the identity, and without it its last
    /// report would leave the browser to the reconciler.</summary>
    public static IEnumerable<object> Operations(V1PodSpec spec, bool on)
    {
        var container = spec.Containers.ToList().FindIndex(c => c.Name == "agent");
        var env = container < 0 ? null : spec.Containers[container].Env?.ToList();
        var variable = env?.FindIndex(e => e.Name == Variable) ?? -1;
        if (variable < 0)
            throw new InvalidOperationException("This schedule's template cannot be given a browser. Recreate the session to change it.");
        var path = $"/spec/jobTemplate/spec/template/spec/containers/{container}/env";
        yield return new { op = "add", path = $"{path}/{variable}/value", value = on ? "1" : "0" };
        foreach (var missing in Identity().Where(wanted => env!.All(e => e.Name != wanted.Name)))
            yield return new { op = "add", path = $"{path}/-", value = missing };
    }

    private static V1EnvVar Field(string name, string path) =>
        new() { Name = name, ValueFrom = new V1EnvVarSource { FieldRef = new V1ObjectFieldSelector { FieldPath = path } } };
}
