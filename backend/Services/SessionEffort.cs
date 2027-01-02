using AgentHub.Api.Models;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Services;

public sealed partial class KubernetesSessionService
{
    private async Task<string?> ValidateStartEffortAsync(string owner, AgentKind agent, AgentAuthMode auth,
        string? credential, string? model, string? effort, CancellationToken ct, SessionRecord? source = null)
    {
        var copying = effort is null;
        if (effort is null)
        {
            if (source?.ModelEffort is not { } saved || source.Agent != agent || source.AuthMode != auth ||
                source.ModelName != model) return null;
            effort = saved;
        }
        if (string.IsNullOrWhiteSpace(model) || model == "default")
        {
            if (copying) return null;
            throw new ArgumentException("Choose a named model to save a thinking level with it.");
        }
        if (!ModelSwitchPolicy.SupportsStartEffort(agent, auth, effort))
        {
            if (copying) return null;
            throw new ArgumentException("This agent or account does not support that thinking level.");
        }

        if (credential is null && AgentConfiguration.UsesProviderAccount(auth))
            credential = ProviderAccountSecret.ResolveId(await ReadProviderAccountsAsync(owner, agent, ct), null, DateTime.UtcNow);
        // A default login can move between creating the original and copying it.
        if (copying && credential != (source!.ResolvedCredentialId ?? source.CredentialId)) return null;
        var key = ModelCatalogKey.For(owner, agent, auth, credential, null);
        var stored = _switchCatalogs is null ? null : await _switchCatalogs.GetAsync(key, ct);
        if (stored?.Catalog.State != "ok" || !stored.Catalog.Models.Any(row =>
            row.Id == model && row.Capabilities?.ReasoningEfforts?.Contains(effort) == true))
        {
            if (copying) return null;
            throw new ArgumentException("This account does not list that thinking level for the selected model. Refresh the model list.");
        }
        return effort;
    }
}
