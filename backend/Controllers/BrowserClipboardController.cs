using System.Security.Claims;
using AgentHub.Api.Browser;
using AgentHub.Api.Ee.Sharing;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/sessions/{id}/browser/clipboard")]
public sealed class BrowserClipboardController(
    ISessionAccessService access,
    IBrowserService browsers,
    IBrowserRuntimeClient runtime) : ControllerBase
{
    private string Principal =>
        User.FindFirstValue("preferred_username")
        ?? User.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? throw new UnauthorizedAccessException();

    [HttpGet("~/api/sessions/{id}/browser/downloads")]
    public async Task<IActionResult> Downloads(string id, [FromServices] BrowserDownloads downloads, CancellationToken ct)
    {
        var current = await access.ResolveUserAsync(Principal, id, ct);
        if (current is null || !SessionAccessRules.CanReadFiles(current.Level)) return NotFound();
        return Ok(await downloads.RecentAsync(current.Session, null, null, ct));
    }

    [HttpPost("~/api/sessions/{id}/browser/downloads")]
    [HttpDelete("~/api/sessions/{id}/browser/downloads/{transferId}")]
    public async Task<IActionResult> Arm(string id, [FromRoute] string? transferId,
        [FromServices] BrowserDownloads downloads, CancellationToken ct)
    {
        var current = await access.ResolveUserAsync(Principal, id, ct);
        if (current is null) return NotFound();
        if (!SessionAccessRules.CanWriteTerminal(current.Level) || !SessionAccessRules.CanWriteFiles(current.Level)) return Forbid();
        if (await browsers.GetConnectionAsync(id, ct) is not { } browser) return Conflict();
        var reply = transferId is null
            ? await downloads.ArmAsync(current.Session, browser.Target, browser.LeaseId, Principal, null, null, ct)
            : await runtime.PageAsync(browser.Target, browser.LeaseId,
                System.Text.Json.JsonSerializer.SerializeToElement(new { action = "cancelDownload", transferId }), ct);
        return File(reply, "application/json");
    }

    [HttpPost("~/api/sessions/{id}/browser/dialog")]
    [RequestSizeLimit(BrowserDialogApi.MaxRequestBytes)]
    public async Task<IActionResult> Dialog(
        string id, [FromBody] BrowserDialogRequest request, CancellationToken ct) =>
        await BrowserDialogApi.ForViewerAsync(this,
            await access.ResolveUserAsync(Principal, id, ct), request, browsers, runtime, ct);

    [HttpPost("paste")]
    [RequestSizeLimit(BrowserClipboardApi.MaxRequestBytes)]
    public async Task<IActionResult> Paste(
        string id, [FromBody] BrowserClipboardPasteRequest request, CancellationToken ct) =>
        await BrowserClipboardApi.PasteAsync(this,
            await access.ResolveUserAsync(Principal, id, ct), request, browsers, runtime, ct);

    [HttpPost("copy")]
    public async Task<IActionResult> Copy(
        string id, [FromBody] BrowserClipboardCopyRequest request, CancellationToken ct) =>
        await BrowserClipboardApi.CopyAsync(this,
            await access.ResolveUserAsync(Principal, id, ct), request, browsers, runtime, ct);
}
