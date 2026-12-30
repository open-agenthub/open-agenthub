namespace AgentHub.Api.Services;

/// <summary>The session exists, but was handed to another owner while something was done for the previous one.</summary>
public sealed class SessionOwnerChangedException() : InvalidOperationException("This session now belongs to another owner.");
