namespace AgentHub.Api.Services;

public sealed class SaveConfirmationRequiredException(string reason, string details, string version, DateTime? saved, bool legacy)
    : InvalidOperationException($"{reason} {details}")
{
    public bool Legacy { get; } = legacy;
    public string Reason { get; } = reason;
    public DateTime? Saved { get; } = saved;
    public string Version { get; } = version;
}
