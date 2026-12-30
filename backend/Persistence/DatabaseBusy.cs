using Npgsql;

namespace AgentHub.Api.Persistence;

/// <summary>The one connection for session locks did not become free in time, or could not be opened.</summary>
public sealed class DatabaseBusyException(Exception? inner = null) : Exception("No database connection came free in time.", inner);

/// <summary>
/// Answers a request that got no database connection with a plain 503 and Retry-After instead of an empty
/// 500 (#914). Nothing of the statement it wanted to run was sent, so trying again is safe advice for it.
/// A statement that ran out of time is something else: it may have been carried out.
/// </summary>
public static class DatabaseBusy
{
    public const string Message = "The hub is busy right now. Please try again in a few seconds.";

    public static bool Is(Exception e) => e is DatabaseBusyException
        or PostgresException { SqlState: PostgresErrorCodes.TooManyConnections }
        // Npgsql has no type or code for this one; DatabaseBusyTests holds the text against the real pool.
        || e is NpgsqlException and not PostgresException && e.Message.StartsWith("The connection pool has been exhausted", StringComparison.Ordinal);

    public static async Task AnswerAsync(HttpContext context, Func<Task> next)
    {
        try { await next(); }
        catch (Exception e) when (Is(e) && !context.Response.HasStarted)
        {
            context.RequestServices.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(DatabaseBusy))
                .LogWarning("No database connection came free for a request; answered 503");
            context.Response.Clear();
            context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
            context.Response.Headers.RetryAfter = "5";
            await context.Response.WriteAsJsonAsync(new { code = "busy", error = Message });
        }
    }
}
