using AgentHub.Api.Browser;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController]
[AllowAnonymous]
[Route("internal/sessions/{id}/browser")]
public sealed class BrowserController(
    IBrowserRequestAuthorizer authorizer,
    IBrowserService browsers) : ControllerBase
{
    private async Task<BrowserCaller?> AuthorizedAsync(string id, CancellationToken ct)
    {
        Request.Headers.TryGetValue("X-Agent-Token", out var token);
        var source = HttpContext.Connection.RemoteIpAddress;
        return source is null ? null : await authorizer.AuthorizeAsync(
            id, token.FirstOrDefault(), source, ct);
    }

    [HttpPost]
    public async Task<IActionResult> Start(string id, CancellationToken ct)
    {
        try
        {
            return await AuthorizedAsync(id, ct) is { } caller
                ? Ok(await browsers.EnsureAsync(caller.Session, HttpContext.Connection.RemoteIpAddress!, ct)) : Unauthorized();
        }
        catch (BrowserStartException error) { return Refused(error.Code, error.Message); }
        catch (TimeoutException error) { return Refused("startup_timeout", error.Message); }
        // A refusal, such as an exhausted quota, is an answer and stays an error of its own.
        catch (Exception error) when (error is k8s.Autorest.HttpOperationException { Response.StatusCode: >= System.Net.HttpStatusCode.InternalServerError }
            or HttpRequestException || error is OperationCanceledException && !ct.IsCancellationRequested)
        {
            return Refused(BrowserStartException.StatusUnknown, "The cluster did not answer. Try again.", StatusCodes.Status503ServiceUnavailable);
        }
    }

    private ObjectResult Refused(string code, string message, int status = StatusCodes.Status409Conflict) =>
        StatusCode(status, new { code, error = message });

    [HttpGet]
    public async Task<IActionResult> Status(string id, CancellationToken ct)
    {
        if (await AuthorizedAsync(id, ct) is not { } caller) return Unauthorized();
        return Ok(caller.Run is { } run && await browsers.RunLeaseAsync(id, run, ct) is null
            ? BrowserSummary.Stopped : await browsers.GetSummaryAsync(id, ct));
    }

    [HttpPost("dialog")]
    [RequestSizeLimit(BrowserDialogApi.MaxRequestBytes)]
    public async Task<IActionResult> Dialog(string id, [FromBody] BrowserDialogRequest request,
        [FromServices] IBrowserRuntimeClient runtime, CancellationToken ct)
    {
        if (await AuthorizedAsync(id, ct) is not { } caller) return Unauthorized();
        if (caller.Run is { } run && await browsers.RunLeaseAsync(id, run, ct) is null) return Conflict();
        return await BrowserDialogApi.RunAsync(this, id, request, browsers, runtime, ct);
    }

    [HttpDelete]
    public async Task<IActionResult> Stop(string id, CancellationToken ct)
    {
        if (await AuthorizedAsync(id, ct) is not { } caller) return Unauthorized();
        if (caller.Run is not { } run) await browsers.StopAsync(id, ct);
        else if (await browsers.RunLeaseAsync(id, run, ct) is { } lease) await browsers.StopLeaseAsync(id, lease, ct);
        return NoContent();
    }
}