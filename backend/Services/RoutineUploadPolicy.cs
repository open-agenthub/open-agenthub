using AgentHub.Api.Models;

namespace AgentHub.Api.Services;

public sealed class UploadSitesChangedException(string[] sites)
    : InvalidOperationException("The allowed upload websites changed elsewhere.")
{
    public string[] Sites { get; } = sites;
}

public static class RoutineUploadPolicy
{
    public const string Annotation = "upload-grants";

    // A Job keeps its template. A fresh ID on re-add prevents a running Job
    // from regaining a permission that the owner withdrew.
    public static Dictionary<string, string> Edit(Dictionary<string, string> current,
        string[]? sites, bool owner, SessionMode mode, bool browser)
    {
        if (sites is null) return browser ? current : [];
        if (!owner) throw new ArgumentException(CreateSessionRequest.BrowserIsForTheOwner);
        SessionUpdateValidator.ValidateBrowser(mode);
        if (!browser && sites.Length != 0) throw new ArgumentException("Turn on the browser to allow uploads.");
        sites = sites.Where(site => !string.IsNullOrWhiteSpace(site)).ToArray();
        if (sites.Length > BrowserSites.MaxSites) throw new ArgumentException($"Allow at most {BrowserSites.MaxSites} websites.");
        return BrowserSites.Normalize(sites).ToDictionary(site => site,
            site => current.TryGetValue(site, out var id) ? id : Guid.NewGuid().ToString("N"));
    }
}
