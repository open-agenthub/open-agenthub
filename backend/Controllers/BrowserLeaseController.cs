using System.Text.Json;
using AgentHub.Api.Services;
using AgentHub.Api.Browser;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController]
[AllowAnonymous]
[Route("internal/browser-leases/{leaseId}/state")]
public sealed class BrowserLeaseController(IBrowserService browsers) : ControllerBase
{
    [HttpPost("downloads/{id}/{stage}")]
    [HttpPost("downloads/{id}/fail/{reason}")]
    [HttpPost("downloads/{id}")]
    [RequestSizeLimit(BrowserDownloads.Limit)]
    public async Task<IActionResult> Download(string leaseId, string id, [FromRoute] string? reason, [FromRoute] string? stage,
        [FromServices] BrowserDownloads downloads, CancellationToken ct)
    {
        if (!Request.Headers.TryGetValue("X-Browser-Token", out var token) || token.Count != 1 ||
            token[0] is not { Length: > 0 and <= 512 } value ||
            await browsers.LeaseSessionAsync(leaseId, value, ct, prepare: true) is not { } session) return Unauthorized();
        if (id == "missed")
        {
            await downloads.BeginAsync(session, leaseId, session.Owner, true, ct, missed: true);
            return NoContent();
        }
        if (!Guid.TryParseExact(id, "N", out _)) return BadRequest();
        if (reason is not null)
        {
            if (reason is not ("interrupted" or "page_generated_file" or "download_timeout" or "too_large" or
                "destination_changed" or "cancelled" or "download_not_started" or "empty_file")) return BadRequest();
            await downloads.FailAsync(session, leaseId, id, reason, ct);
            return NoContent();
        }
        if (Request.ContentLength is not (>= 0 and <= BrowserDownloads.Limit) ||
            !Request.Headers.TryGetValue("X-Download-Info", out var header) || header.Count != 1 ||
            header[0] is not { Length: > 0 and < 4096 } encoded) return BadRequest();
        DownloadInfo? info;
        try { info = JsonSerializer.Deserialize<DownloadInfo>(Convert.FromBase64String(encoded), JsonSerializerOptions.Web); }
        catch (FormatException) { return BadRequest(); }
        catch (JsonException) { return BadRequest(); }
        if (info is not { Name.Length: > 0 and <= 255, Site.Length: > 0 and <= 1024, Discarded: >= 0 } ||
            info.Size != Request.ContentLength || info.Name.Any(char.IsControl) || info.Site.Any(char.IsControl)) return BadRequest();
        if (stage == "started")
        {
            await downloads.StartedAsync(session, leaseId, id, info, ct);
            return NoContent();
        }
        if (stage is not null || info.Size == 0) return BadRequest();
        return await downloads.SaveAsync(session, leaseId, id, info, Request.Body, ct) ? NoContent() : Conflict();
    }

    [HttpGet("values")]
    public async Task<IActionResult> Values(string leaseId, [FromServices] ISessionService sessions, CancellationToken ct)
    {
        Response.Headers.CacheControl = "no-store";
        if (!Request.Headers.TryGetValue("X-Browser-Token", out var token) || token.Count != 1 ||
            token[0] is not { Length: > 0 and <= 512 } value ||
            await browsers.LeaseSessionAsync(leaseId, value, ct, prepare: true) is not { } session) return Unauthorized();
        var (restricted, used) = await sessions.PrepareBrowserAsync(session, ct);
        var entries = used.Select(secret => new { secret.Name, secret.Sites, text = System.Text.Encoding.UTF8.GetString(secret.Value) });
        return Ok(new { restricted, entries });
    }

    [HttpGet]
    public async Task<IActionResult> State(string leaseId, CancellationToken ct)
    {
        if (!Request.Headers.TryGetValue("X-Browser-Token", out var token) ||
            token.Count != 1 || token[0] is null || token[0]!.Length > 512)
            return Unauthorized();
        var urls = await browsers.MintStateUrlsAsync(leaseId, token[0]!, ct);
        return urls is null ? Unauthorized() : Ok(urls);
    }
}