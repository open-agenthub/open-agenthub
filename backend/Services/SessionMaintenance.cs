namespace AgentHub.Api.Services;

/// <summary>Background work that takes session after session and can wait minutes for one of them (#930).</summary>
public static class SessionMaintenance
{
    /// <summary>
    /// How many at the same time on each replica. One was too few: a runtime that did not answer held up all others.
    /// All at once would save and restart every session of the hub in the same minute after a release.
    /// </summary>
    public const int AtOnce = 4;

    /// <summary><paramref name="work"/> handles its own failures; one that it lets through ends the pass.</summary>
    public static Task ForEachAsync(IEnumerable<string> ids, Func<string, Task> work, CancellationToken ct) =>
        // The work keeps the caller's token: the one from here also ends when another session's work fails.
        Parallel.ForEachAsync(ids, new ParallelOptions { MaxDegreeOfParallelism = AtOnce, CancellationToken = ct }, async (id, _) => await work(id));
}
