using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>
/// Gives back a connection that holds, or may hold, session-level advisory locks. Npgsql resets a
/// pooled connection only when it is used next, so a lock that is not released here stays held by an idle
/// connection: after a failed or cancelled statement nobody knows whether it was granted.
/// </summary>
internal static class AdvisoryLockConnection
{
    public static async ValueTask ReleaseAsync(NpgsqlConnection connection, NpgsqlDataSource pool)
    {
        var released = false;
        try
        {
            // Everything this connection holds: it was opened for its locks alone. Not cancellable.
            await using var command = new NpgsqlCommand("SELECT pg_advisory_unlock_all()", connection) { CommandTimeout = 10 };
            await command.ExecuteNonQueryAsync(CancellationToken.None);
            released = true;
        }
        catch (Exception e) when (e is NpgsqlException or InvalidOperationException or TimeoutException)
        {
            // Below: without its connection the lock is gone as well.
            System.Diagnostics.Debug.WriteLine(e.GetType().Name);
        }
        finally
        {
            await connection.DisposeAsync();
            // Closes the pool's idle connections, this one among them; those in use close when they are returned.
            if (!released) pool.Clear();
        }
    }
}
