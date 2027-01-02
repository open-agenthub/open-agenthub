using Microsoft.Extensions.Http.Logging;

namespace AgentHub.Api.Services;

/// <summary>
/// What the log says about requests the hub sends: one line for each that failed, with the host and the status or the
/// kind of error. The client factory's own loggers write the path of every request, and a path can be a credential or
/// contain a person's data. It is the default of all clients, so that a new one cannot forget it.
/// </summary>
public sealed class OutgoingRequestLog(ILogger<OutgoingRequestLog> log) : IHttpClientLogger
{
    public static void Register(IServiceCollection services)
    {
        services.AddSingleton<OutgoingRequestLog>();
        services.ConfigureHttpClientDefaults(client =>
            client.RemoveAllLoggers().AddLogger(provider => provider.GetRequiredService<OutgoingRequestLog>(), wrapHandlersPipeline: true));
    }

    public object? LogRequestStart(HttpRequestMessage request) => null;

    // Information: many callers expect a 404 or a pod that is gone, and those that do not write a warning themselves.
    public void LogRequestStop(object? context, HttpRequestMessage request, HttpResponseMessage response, TimeSpan elapsed)
    {
        if ((int)response.StatusCode >= 400)
            log.LogInformation("{Method} request to {Host} was answered with {Status}", request.Method, request.RequestUri?.Host, (int)response.StatusCode);
    }

    // The type only: nothing promises that the message of an exception leaves the address out.
    public void LogRequestFailed(object? context, HttpRequestMessage request, HttpResponseMessage? response, Exception exception, TimeSpan elapsed) =>
        log.LogInformation("{Method} request to {Host} failed: {Error}", request.Method, request.RequestUri?.Host,
            exception is HttpRequestException { HttpRequestError: not HttpRequestError.Unknown and var error } ? error.ToString() : exception.GetType().Name);
}
