namespace AgentHub.Api.Services;

public sealed class SaveConfirmationRequiredException(string reason, string details, string version, DateTime? saved)
    : InvalidOperationException($"{reason} {details}")
{
    public string Reason { get; } = reason;
    public DateTime? Saved { get; } = saved;
    public string Version { get; } = version;
}
