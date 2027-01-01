namespace AgentHub.Api.Browser;

public enum BrowserPhase
{
    Stopped,
    Pending,
    Running,
    Stopping,
    Failed
}

public sealed record BrowserSummary(
    BrowserPhase Phase,
    int ScreenWidth = 1440,
    int ScreenHeight = 900,
    string? FailureCode = null)
{
    public static BrowserSummary Stopped { get; } = new(BrowserPhase.Stopped);
}

public sealed record BrowserConnection(
    BrowserSummary Browser,
    string CdpEndpoint,
    [property: System.Text.Json.Serialization.JsonIgnore] BrowserTarget Target,
    // For the hub's own requests to the browser; the agent has no use for it.
    [property: System.Text.Json.Serialization.JsonIgnore] string LeaseId)
{
    public string PodIp => Target.PodIp;
}

// Keep credentials out of the connection's JSON and generated record formatting.
public sealed class BrowserTarget(string podIp, byte[] tokenHash)
{
    public string PodIp => podIp;
    internal const string Header = "X-Browser-Viewer";
    internal string ViewerToken => Convert.ToHexStringLower(
        System.Security.Cryptography.HMACSHA256.HashData(tokenHash, "browser-viewer-v1"u8));
}

public sealed record BrowserStateUrls(string GetUrl, string PutUrl);

public sealed record BrowserLease(
    string SessionId,
    string LeaseId,
    byte[] TokenHash,
    BrowserPhase Phase,
    string? PodIp,
    string? FailureCode,
    DateTime CreatedAt,
    DateTime UpdatedAt,
    // Set only for a run of a scheduled session (docs/scheduled-browser.md).
    string? RunUid = null,
    string? AgentPodUid = null)
{
    public static BrowserLease Pending(string sessionId, string leaseId, byte[] tokenHash)
    {
        var now = DateTime.UtcNow;
        return new BrowserLease(sessionId, leaseId, tokenHash, BrowserPhase.Pending,
            null, null, now, now);
    }

    public BrowserSummary ToSummary(int width = 1440, int height = 900) =>
        new(Phase, width, height, FailureCode);
}
