namespace AgentHub.Api.Models;

/// <summary>
/// A configured Git OAuth provider (from configuration Git:Providers).
/// Supports github/gitlab/forgejo, including self-hosted instances via BaseUrl.
/// </summary>
public sealed class GitProviderConfig
{
    /// <summary>Stable id used in URLs and stored per-repo (e.g. "github", "gitlab-corp").</summary>
    public string Id { get; set; } = "";
    /// <summary>"github", "gitlab" or "forgejo".</summary>
    public string Type { get; set; } = "";
    public string DisplayName { get; set; } = "";
    /// <summary>Instance base URL. Default: github.com / gitlab.com.</summary>
    public string? BaseUrl { get; set; }
    public string ClientId { get; set; } = "";
    public string ClientSecret { get; set; } = "";
    /// <summary>OAuth scopes; provider-specific defaults are used when empty.</summary>
    public string? Scopes { get; set; }

    public string Kind => Type.Trim().ToLowerInvariant();
    // Treat an empty BaseUrl like an absent one: config sources cannot express null, so
    // "not set" arrives as "". Falling through with "" would make every derived URL
    // relative, and the browser would just navigate back into the app.
    internal bool HasBaseUrl => !string.IsNullOrWhiteSpace(BaseUrl);
    public string WebBase => HasBaseUrl ? BaseUrl!.TrimEnd('/') : Kind switch
    {
        "github" => "https://github.com",
        "gitlab" => "https://gitlab.com",
        _ => throw new InvalidOperationException("Git provider requires an explicit BaseUrl.")
    };
    public string ApiBase => Kind switch
    {
        "github" => HasBaseUrl ? $"{WebBase}/api/v3" : "https://api.github.com",
        "forgejo" => $"{WebBase}/api/v1",
        "gitlab" => $"{WebBase}/api/v4",
        _ => throw new InvalidOperationException("Unknown Git provider kind.")
    };
    public string AuthorizeUrl => Kind == "gitlab" ? $"{WebBase}/oauth/authorize" : $"{WebBase}/login/oauth/authorize";
    public string TokenUrl => Kind == "gitlab" ? $"{WebBase}/oauth/token" : $"{WebBase}/login/oauth/access_token";
    public string DefaultScopes => Kind switch { "github" => "repo read:user", "forgejo" => "", _ => "api read_user" };
    public string GitHost => new Uri(WebBase).Authority;
    public string GitCredUser => GitPatKind.CredentialUser(Kind);
}

/// <summary>Public view of a provider + whether the current user is connected.</summary>
public sealed record GitProviderInfo
{
    public required string Id { get; init; }
    public required string Type { get; init; }
    public required string DisplayName { get; init; }
    public required bool Connected { get; init; }
    /// <summary>The provider refused to renew the stored grant (revoked, or the app was removed);
    /// sessions get no token for it until the owner signs in again.</summary>
    public bool NeedsSignIn { get; init; }
    public string? Username { get; init; }
}

/// <summary>A repository returned by the project search.</summary>
public sealed record GitProject
{
    public required string Name { get; init; }        // short name
    public required string FullName { get; init; }    // group/name
    public required string Url { get; init; }         // HTTPS clone URL
    public string? DefaultBranch { get; init; }
    public required string ProviderId { get; init; }
}
