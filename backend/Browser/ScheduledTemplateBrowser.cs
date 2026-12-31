using AgentHub.Api.Services;
using k8s.Models;

namespace AgentHub.Api.Browser;

/// <summary>What the browser switch of a routine changes in the CronJob's template. Like the task
/// (<see cref="ScheduledTemplatePrompt"/>) it reaches the next run; one in progress keeps what it has.</summary>
public static class ScheduledTemplateBrowser
{
    public const string Variable = "AGENTHUB_BROWSER_ENABLED";

    /// <summary>JSON Patch operations. A routine made by an older version does not name its run and pod, and without that
    /// its last report would leave the browser to the reconciler.</summary>
    public static IEnumerable<object> Operations(V1PodSpec spec, bool on)
    {
        var container = spec.Containers.ToList().FindIndex(c => c.Name == "agent");
        var env = container < 0 ? null : spec.Containers[container].Env?.ToList();
        var variable = env?.FindIndex(e => e.Name == Variable) ?? -1;
        if (variable < 0)
            throw new InvalidOperationException("This schedule's template cannot be given a browser. Recreate the session to change it.");
        return
        [
            new { op = "add", path = $"/spec/jobTemplate/spec/template/spec/containers/{container}/env/{variable}/value", value = on ? "1" : "0" },
            .. ScheduledTemplateUpdate.Operations(spec)
        ];
    }
}
