namespace AgentHub.Api.Services;

/// <summary>An agent's text for people could not be prepared. Nothing was stored or sent, and the agent may ask again.</summary>
public sealed class TextUnavailableException(Exception inner) : Exception(Code, inner)
{
    public const string Code = "temporarily_unavailable_try_again";
}
