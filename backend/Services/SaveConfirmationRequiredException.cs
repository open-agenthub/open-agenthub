namespace AgentHub.Api.Services;

public sealed class SaveConfirmationRequiredException(string message, string version) : InvalidOperationException(message)
{
    public string Version { get; } = version;
}
