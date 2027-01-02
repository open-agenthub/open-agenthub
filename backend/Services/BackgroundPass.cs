namespace AgentHub.Api.Services;

/// <summary>
/// What a background service does with a failed pass (#930, docs/background-services.md): log it and go on with the
/// next. An exception that leaves ExecuteAsync stops the whole hub.
/// </summary>
public static class BackgroundPass
{
    /// <summary>
    /// For the filter of the one catch around a pass. Not a list of expected types, which always missed one. Only the
    /// hub's own shutdown ends the service: a request that ran out of time is an OperationCanceledException too.
    /// </summary>
    public static bool GoesOn(Exception error, CancellationToken stopping) =>
        error is not OutOfMemoryException && !(error is OperationCanceledException && stopping.IsCancellationRequested);
}
