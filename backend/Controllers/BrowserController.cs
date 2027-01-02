using System.Text.Json;
using AgentHub.Api.Browser;
using AgentHub.Api.Services;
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
            id, token.FirstOrDefault(), source, Claimed, ct);
    }

    private ScheduledRun? Claimed => Uid("X-Agent-Run") is { } job && Uid("X-Agent-Pod") is { } pod ? new(job, pod) : null;
    private string? Uid(string header) => Request.Headers.TryGetValue(header, out var value) && value.ToString() is { Length: > 0 and <= 64 } uid ? uid : null;

    [HttpPost]
    public async Task<IActionResult> Start(string id, CancellationToken ct)
    {
        try
        {
            return await AuthorizedAsync(id, ct) is { } caller
                ? Ok(await browsers.EnsureAsync(caller, HttpContext.Connection.RemoteIpAddress!, ct)) : Unauthorized();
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

    /// <summary>The caller, and for a run its own browser. Every answer comes from this one reading: looking the browser up
    /// again by session could find the next run's.</summary>
    private async Task<IActionResult> ForCallerAsync(string id, Func<BrowserCaller, BrowserLease?, Task<IActionResult>> answer, CancellationToken ct)
    {
        try
        {
            if (await AuthorizedAsync(id, ct) is not { } caller) return Unauthorized();
            if (caller.Run is { } current && await browsers.IsRunBlockedAsync(id, current.JobUid, ct))
                return Refused(BrowserStartException.RunBlocked, "This run is blocked.");
            return await answer(caller, caller.Run is { } run ? await browsers.RunLeaseAsync(id, run, ct) : null);
        }
        catch (BrowserStartException error) { return Refused(error.Code, error.Message); }
    }

    [HttpGet]
    public Task<IActionResult> Status(string id, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
        Ok(caller.Run is null ? await browsers.GetSummaryAsync(id, ct) : await browsers.GetSummaryAsync(lease, ct)), ct);

    public sealed record BlockRequest(string? Kind, string? ClientId);

    /// <summary>A site wants something that only a person can do, and this run has none (#975).</summary>
    [HttpPost("blocked")]
    [RequestSizeLimit(1024)]
    public Task<IActionResult> Blocked(string id, [FromBody] BlockRequest request,
        [FromServices] IBrowserRuntimeClient runtime, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
    {
        if (caller.Run is null || RunBlocks.Reason(request.Kind, null) is null) return BadRequest();
        string? site = null;
        if (request.ClientId is { Length: > 0 and <= 64 } && await TargetAsync(caller, lease, ct) is { } target)
        {
            // From the browser and not from the agent, whose words a page can influence. Without an answer the reason
            // names no site: a browser that hangs must not keep the run from being blocked.
            using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct);
            wait.CancelAfter(TimeSpan.FromSeconds(10));
            try
            {
                site = RunBlocks.Site(await runtime.PageAsync(target.Item1, target.Item2,
                    JsonSerializer.SerializeToElement(new { action = "tabs", tab = "list", clientId = request.ClientId }), wait.Token));
            }
            catch (Exception e) when (e is HttpRequestException || e is OperationCanceledException && !ct.IsCancellationRequested) { }
        }
        await browsers.BlockRunAsync(caller, HttpContext.Connection.RemoteIpAddress!, RunBlocks.Reason(request.Kind, site)!, ct);
        return Ok(new { blocked = true, site });
    }, ct);

    [HttpPost("uploads")]
    [RequestSizeLimit(32768)]
    public Task<IActionResult> AskUpload(string id, [FromBody] UploadRequest request,
        [FromServices] BrowserUploads uploads, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
    {
        if (await TargetAsync(caller, lease, ct) is not { } target) return Ok(new { state = "page_changed" });
        return Ok(await uploads.AskAsync(caller.Session, target.Item1, target.Item2, request, ct, caller.Run));
    }, ct);

    [HttpGet("uploads/{uploadId}")]
    public Task<IActionResult> UploadStatus(string id, string uploadId,
        [FromServices] BrowserUploadStore uploads, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
    {
        Response.Headers.CacheControl = "no-store";
        if (caller.Run is not null && lease is null) return NotFound();
        return Ok(new { state = await uploads.StatusAsync(caller.Session, uploadId, ct, caller.Run) ?? "page_changed" });
    }, ct);

    [HttpDelete("uploads/{uploadId}")]
    public Task<IActionResult> CancelUpload(string id, string uploadId,
        [FromServices] BrowserUploadStore uploads, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
    {
        if (caller.Run is not null && lease is null) return NotFound();
        await uploads.CancelAsync(caller.Session, uploadId, ct, caller.Run);
        return Ok(new { state = await uploads.StatusAsync(caller.Session, uploadId, ct, caller.Run) ?? "page_changed" });
    }, ct);

    [HttpPost("uploads/{uploadId}")]
    [RequestSizeLimit(BrowserUploads.Limit)]
    public Task<IActionResult> DeliverUpload(string id, string uploadId, [FromQuery] bool changed,
        [FromServices] BrowserUploads uploads, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
    {
        if (await TargetAsync(caller, lease, ct) is not { } target)
            return Ok(new { state = "page_changed" });
        return Ok(new { state = await uploads.DeliverAsync(caller.Session, target.Item1, target.Item2,
            uploadId, Request.Body, changed ? null : Request.ContentLength, ct, caller.Run) });
    }, ct);

    [HttpPost("downloads")]
    [RequestSizeLimit(1024)]
    public Task<IActionResult> Download(string id, [FromBody] DownloadClick click,
        [FromServices] BrowserDownloads downloads, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
    {
        if (click.ClientId is not { Length: > 0 and <= 64 } || click.Ref is not { Length: > 0 and <= 64 })
            return BadRequest();
        if (await TargetAsync(caller, lease, ct) is not { } target) return Conflict();
        var reply = await downloads.ArmAsync(caller.Session, target.Item1, target.Item2, caller.Session.Owner,
            click.ClientId, click.Ref, ct);
        return File(reply, "application/json");
    }, ct);

    public sealed record DownloadClick(string ClientId, string Ref);

    [HttpGet("downloads")]
    public Task<IActionResult> Downloads(string id, [FromQuery] string? transferId,
        [FromServices] BrowserDownloads downloads, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
    {
        if (caller.Run is not null && lease is null) return Conflict();
        return Ok(new { downloads = await downloads.RecentAsync(caller.Session, lease?.LeaseId, transferId, ct) });
    }, ct);

    [HttpPost("page")]
    [RequestSizeLimit(256 * 1024)]
    public Task<IActionResult> PageTool(string id, [FromBody] JsonElement request,
        [FromServices] IBrowserRuntimeClient runtime, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
    {
        if (request.ValueKind != JsonValueKind.Object || !request.TryGetProperty("action", out var action) ||
            action.ValueKind != JsonValueKind.String ||
            action.GetString() is not ("open" or "navigate" or "snapshot" or "click" or "type" or "tabs" or "screenshot" or "focusField" or "submitField"))
            return BadRequest();
        (BrowserTarget Target, string Lease)? browser = lease is { Phase: BrowserPhase.Running, PodIp: { } address } ? (new BrowserTarget(address, lease.TokenHash), lease.LeaseId) : null;
        if (caller.Run is null && await browsers.GetConnectionAsync(id, ct) is { } connection)
            browser = (connection.Target, connection.LeaseId);
        if (browser is not { } target) return Conflict();
        try
        {
            return File(await runtime.PageAsync(target.Target, target.Lease, request, ct), "application/json");
        }
        catch (HttpRequestException ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound && action.GetString() == "open")
        {
            return NotFound();
        }
        catch (HttpRequestException) { return StatusCode(502); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return StatusCode(504); }
    }, ct);

    [HttpPost("dialog")]
    [RequestSizeLimit(BrowserDialogApi.MaxRequestBytes)]
    public Task<IActionResult> Dialog(string id, [FromBody] BrowserDialogRequest request,
        [FromServices] IBrowserRuntimeClient runtime, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
        await BrowserDialogApi.RunAsync(this, await TargetAsync(caller, lease, ct), request, runtime, ct), ct);

    /// <summary>Types a secret of the session by its name (docs/design/browser-secrets.md).</summary>
    [HttpPost("secret-v3")]
    [RequestSizeLimit(4096)]
    public Task<IActionResult> Secret(string id, [FromBody] BrowserSecretRequest request, [FromServices] ISessionService sessions,
        [FromServices] IBrowserRuntimeClient runtime, [FromServices] ILogger<BrowserController> log, CancellationToken ct) =>
        ForCallerAsync(id, async (caller, lease) => await BrowserSecretApi.RunAsync(this, caller.Session,
            await TargetAsync(caller, lease, ct), request.Name, sessions, runtime, log, ct), ct);

    private async Task<(BrowserTarget, string)?> TargetAsync(BrowserCaller caller, BrowserLease? lease, CancellationToken ct)
    {
        if (caller.Run is null)
            return await browsers.GetConnectionAsync(caller.Session.Id, ct) is { } connection ? (connection.Target, connection.LeaseId) : null;
        return lease is { Phase: BrowserPhase.Running, PodIp: { } address } ? (new BrowserTarget(address, lease.TokenHash), lease.LeaseId) : null;
    }

    [HttpDelete]
    public Task<IActionResult> Stop(string id, CancellationToken ct) => ForCallerAsync(id, async (caller, lease) =>
    {
        if (caller.Run is null) await browsers.StopAsync(id, ct);
        else if (lease is not null) await browsers.StopLeaseAsync(id, lease.LeaseId, ct);
        return NoContent();
    }, ct);
}
