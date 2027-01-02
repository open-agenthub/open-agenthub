namespace AgentHub.Api.Services;

/// <summary>
/// The websites a secret may be typed into, as exact https origins (docs/design/browser-secrets.md). The browser
/// reports the origin of the document a field is in, and the two are compared as text: a subdomain, another port
/// or a name that only looks the same is another site.
/// </summary>
public static class BrowserSites
{
    public const int MaxSites = 10;

    /// <summary>The origins of what the owner entered; a pasted address counts as its site. Throws
    /// <see cref="ArgumentException"/> for anything a secret must not be bound to.</summary>
    public static IReadOnlyList<string> Normalize(IEnumerable<string?> entered)
    {
        var sites = entered.Select(e => e?.Trim()).Where(e => !string.IsNullOrEmpty(e))
            .Select(e => Origin(e!)).Distinct(StringComparer.Ordinal).ToList();
        return sites.Count <= MaxSites ? sites : throw new ArgumentException($"A secret can have at most {MaxSites} websites.");
    }

    private static string Origin(string entered)
    {
        var address = entered.Contains("://", StringComparison.Ordinal) ? entered : $"https://{entered}";
        // A wildcard would allow every subdomain, and on a shared host those belong to other people.
        if (address.Contains('*')) throw new ArgumentException("Name each website on its own; '*' is not supported.");
        // The part before '@' can look like the site ("https://bank.example@other.example").
        if (address.Length > 2048 || !Uri.TryCreate(address, UriKind.Absolute, out var uri) || uri.UserInfo.Length > 0
            || uri.IdnHost.Length == 0)
            throw new ArgumentException("Enter a website such as https://example.com.");
        if (uri.Scheme != Uri.UriSchemeHttps)
            throw new ArgumentException("Only https websites are supported: over http, others on the way can read what is typed.");
        // The browser writes other alphabets as punycode, without the default port.
        var host = uri.HostNameType == UriHostNameType.IPv6 ? uri.Host : uri.IdnHost;
        return $"https://{host.ToLowerInvariant()}{(uri.IsDefaultPort ? "" : $":{uri.Port}")}";
    }
}
