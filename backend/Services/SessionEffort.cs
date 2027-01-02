using AgentHub.Api.Models;

namespace AgentHub.Api.Services;

public sealed partial class KubernetesSessionService
{
    private async Task ValidateStartEffortAsync(string owner, AgentKind agent, AgentAuthMode auth,
        string? credential, string? model, string? effort, CancellationToken ct)
    {
        if (effort is null) return;
        if (string.IsNullOrWhiteSpace(model) || model == "default")
            throw new ArgumentException("Choose a named model to save a thinking level with it.");
        if (!ModelSwitchPolicy.SupportsStartEffort(agent, auth, effort))
            throw new ArgumentException("This agent or account does not support that thinking level.");

        if (credential is null && AgentConfiguration.UsesProviderAccount(auth))
            credential = ProviderAccountSecret.ResolveId(await ReadProviderAccountsAsync(owner, agent, ct), null, DateTime.UtcNow);
        var key = ModelCatalogKey.For(owner, agent, auth, credential, null);
        var stored = _switchCatalogs is null ? null : await _switchCatalogs.GetAsync(key, ct);
        if (stored?.Catalog.State != "ok" || !stored.Catalog.Models.Any(row =>
            row.Id == model && row.Capabilities?.ReasoningEfforts?.Contains(effort) == true))
            throw new ArgumentException("This account does not list that thinking level for the selected model. Refresh the model list.");
    }
}
