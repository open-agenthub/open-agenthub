using System.Text;
using k8s.Autorest;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace AgentHub.Api.Services;

/// <summary>
/// Logs failures of the Kubernetes API by kind and status, whoever logs them: an exception that is
/// or contains one is replaced before it reaches any provider. The stack traces stay.
///
/// In the logger factory rather than at each catch, because the framework logs what nobody caught
/// (an unhandled request error, a hosted service that stopped) and a new log line cannot forget it.
/// </summary>
public static class KubernetesFailureLogging
{
    public static void AddKubernetesFailureLogging(this IServiceCollection services)
    {
        // The container still builds and disposes the original factory with its filters and providers.
        services.AddSingleton<LoggerFactory>();
        services.Replace(ServiceDescriptor.Singleton<ILoggerFactory>(sp => new Factory(sp.GetRequiredService<LoggerFactory>())));
    }

    /// <summary>The exception as it may be logged: itself unless a Kubernetes API failure is in it.</summary>
    public static Exception? ForLog(Exception? exception) =>
        exception is not null && Contains(exception) ? new KubernetesFailure(exception) : exception;

    private static bool Contains(Exception exception) => exception is HttpOperationException
        || (exception is AggregateException several ? several.InnerExceptions.Any(Contains)
            : exception.InnerException is { } inner && Contains(inner));

    /// <summary>Kind and status. An outer exception's message is left out too: it may quote the inner one.</summary>
    private static string Describe(Exception exception)
    {
        if (exception is HttpOperationException failure)
            return failure.Response is { } response
                ? $"{nameof(HttpOperationException)} with status {(int)response.StatusCode}" : nameof(HttpOperationException);
        IReadOnlyCollection<Exception> inner = [];
        if (exception is AggregateException several) inner = several.InnerExceptions;
        else if (exception.InnerException is { } one) inner = [one];
        return inner.Count == 0 ? exception.GetType().Name
            : $"{exception.GetType().Name} ({string.Join("; ", inner.Select(Describe))})";
    }

    private static void AppendTraces(StringBuilder text, Exception exception)
    {
        if (exception is AggregateException several)
            foreach (var inner in several.InnerExceptions) AppendTraces(text, inner);
        else if (exception.InnerException is { } inner) AppendTraces(text, inner);
        if (exception.StackTrace is { } trace) text.AppendLine(trace);
    }

    private sealed class KubernetesFailure(Exception original) : Exception("Kubernetes API failure: " + Describe(original))
    {
        private readonly string _trace = Traces(original);
        public override string StackTrace => _trace;
        public override string ToString() => Message + Environment.NewLine + _trace;

        private static string Traces(Exception exception)
        {
            var text = new StringBuilder();
            AppendTraces(text, exception);
            return text.ToString().TrimEnd();
        }
    }

    private sealed class Factory(ILoggerFactory inner) : ILoggerFactory
    {
        public ILogger CreateLogger(string categoryName) => new Logger(inner.CreateLogger(categoryName));
        public void AddProvider(ILoggerProvider provider) => inner.AddProvider(provider);
        public void Dispose() => inner.Dispose();
    }

    private sealed class Logger(ILogger inner) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => inner.BeginScope(state);
        public bool IsEnabled(LogLevel logLevel) => inner.IsEnabled(logLevel);
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            inner.Log(logLevel, eventId, state, ForLog(exception), formatter);
    }
}
