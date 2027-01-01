using AgentHub.Api.Browser;
using System.Security.Claims;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

/// <summary>
/// The items of the "Needs you" inbox that live outside the session list (#613,
/// docs/needs-you-inbox.md): open decision requests of every session the caller can see, and the
/// pending tool approvals of the caller's own sessions. Questions open in a CLI, failed sessions
/// and agents waiting for a reply are flags on the session list the web app already polls, so they
/// are merged in the browser rather than listed a second time here.
/// </summary>
[ApiController]
[Authorize]
[Route("api/needs-you")]
public sealed class NeedsYouController(DecisionRequestService decisions, PermissionStore permissions, ISessionStore sessions, BrowserUploadStore? uploads = null)
    : ControllerBase
{
    public sealed record ApprovalItem(string Id, string SessionId, string? SessionTitle, string Tool, string Descriptor,
        string? Summary, DateTime CreatedAt, bool CanAnswer);

    public sealed record NeedsYou(IReadOnlyList<DecisionView> Decisions, IReadOnlyList<ApprovalItem> Approvals, IReadOnlyList<UploadCard>? Uploads = null);

    [HttpGet]
    public async Task<IActionResult> Get(CancellationToken ct)
    {
        var principal = User.FindFirstValue("preferred_username") ?? User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (principal is null) return Unauthorized();
        Response.Headers.CacheControl = "no-store";

        // Approvals stay with the owner, as in the Workspace (POST /api/sessions/{id}/permissions
        // is owner-checked): a collaborator who could allow the agent's tool calls could widen
        // what the owner's session does with the owner's credentials. A collaborator answers
        // decisions, which are the agent's question to a person, not a grant.
        var approvals = new List<ApprovalItem>();
        var titles = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (var (request, createdAt) in await permissions.ListPendingForOwnerAsync(principal, ct))
        {
            if (!titles.TryGetValue(request.SessionId, out var title))
                titles[request.SessionId] = title = (await sessions.GetAsync(principal, request.SessionId, ct))?.Title;
            // A request left behind by a deleted session has nothing to approve for.
            if (title is null) continue;
            approvals.Add(new ApprovalItem(request.Id, request.SessionId, title, request.Tool,
                PermissionRequestDescriptor.ForTool(request.Tool), request.Summary, createdAt, true));
        }
        return Ok(new NeedsYou(await decisions.ListPendingAsync(principal, ct), approvals,
            uploads is null ? [] : await uploads.ListAsync(principal, null, ct)));
    }
}
