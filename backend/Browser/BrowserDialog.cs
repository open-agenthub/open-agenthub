using AgentHub.Api.Ee.Sharing;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Browser;

public sealed record BrowserDialogRequest(string? Id, bool? Accept, string? PromptText);
public sealed record BrowserDialog(string Id, string Type, string? Origin, string Message, string DefaultPrompt);
public sealed record BrowserDialogState(BrowserDialog? Pending);

public static class BrowserDialogApi
{
    public const int MaxRequestBytes = 65536;

    public static async Task<IActionResult> ForViewerAsync(ControllerBase controller, SessionAccessResult? access,
        BrowserDialogRequest request, IBrowserService browsers, IBrowserRuntimeClient runtime, CancellationToken ct)
    {
        if (access is null) return controller.NotFound();
        if (!SessionAccessRules.CanWriteTerminal(access.Level))
            return controller.StatusCode(StatusCodes.Status403Forbidden);
        var browser = await browsers.GetConnectionAsync(access.Session.Id, ct);
        return await RunAsync(controller, browser is null ? null : (browser.Target, browser.LeaseId), request, runtime, ct);
    }

    public static async Task<IActionResult> RunAsync(ControllerBase controller, (BrowserTarget Runtime, string LeaseId)? browser,
        BrowserDialogRequest request, IBrowserRuntimeClient runtime, CancellationToken ct)
    {
        controller.Response.Headers.CacheControl = "no-store";
        if ((request.Id is null) != (request.Accept is null) || request.PromptText?.Length > 4096 ||
            (request.Id is not null && !Guid.TryParseExact(request.Id, "D", out _))) return controller.BadRequest();
        if (browser is not { } target) return controller.Conflict();
        try
        {
            var state = await runtime.DialogAsync(target.Runtime, target.LeaseId, request, ct);
            return state is null ? controller.NoContent() : controller.Ok(state);
        }
        catch (HttpRequestException e) when (e.StatusCode == System.Net.HttpStatusCode.Conflict)
        {
            return controller.Conflict();
        }
        catch (HttpRequestException) { return controller.StatusCode(StatusCodes.Status502BadGateway); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return controller.StatusCode(StatusCodes.Status502BadGateway);
        }
    }
}
