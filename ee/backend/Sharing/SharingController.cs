// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Ee.Sharing;

/// <summary>
/// The web app's sharing surface. Every action delegates to <see cref="ISessionSharingService"/>,
/// which holds the licence check; this class only translates its exceptions into status codes.
/// </summary>
[ApiController]
[Authorize]
[Route("api/ee/sessions/{sessionId}")]
public sealed class SharingController(ISessionSharingService sharing, Permissions.PermissionStore? permissions = null,
    Chat.Signal.SignalNotices? signal = null) : ControllerBase
{
    private string Owner =>
        User.FindFirstValue("preferred_username")
        ?? User.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? throw new UnauthorizedAccessException();

    /// <summary>
    /// Sessions other owners have shared with the signed-in user, in the sanitised shape the
    /// shared-session page reads. An absolute template, because the controller prefix carries a
    /// session id and this listing has none; it stays here rather than in
    /// <c>SessionsController</c> because the data and the licence gate are Enterprise.
    /// </summary>
    [HttpGet("/api/sessions/shared"), ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> ListSharedWithMe(CancellationToken ct, [FromServices] ISessionService? sessions = null)
    {
        try
        {
            var shared = await sharing.ListSharedWithAsync(Owner, ct);
            shared = await shared.WithApprovalsAsync(permissions, ct);
            if (signal is not null)
            {
                var ids = shared.Where(s => s.AccessRole == nameof(SessionAccessLevel.Collaborator)).Select(s => s.Id).ToArray();
                var notices = await signal.ReadAsync(Owner, ids, ct);
                if (notices.Count > 0) shared = shared.Select(s => notices.TryGetValue(s.Id, out var notice)
                    ? s with { SignalNotice = notice } : s).ToList();
            }
            if (sessions is null) return Ok(shared);
            var schedules = await sessions.CheckSchedulesAsync(shared.Where(s => s.Mode == SessionMode.Scheduled).Select(s => s.Id).ToList(), ct);
            return Ok(shared.Select(s => s.WithSchedule(schedules.GetValueOrDefault(s.Id))).ToList());
        }
        catch (LicenseRequiredException exception)
        {
            return SharingResponses.LicenseRequired(this, exception);
        }
    }

    /// <summary>In which chats the signed-in person gets messages about sessions shared with them, and why not.</summary>
    [HttpGet("/api/sessions/shared/chats"), ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IReadOnlyList<SharedChatState>> SharedChats([FromServices] SharedChatRelay relay, CancellationToken ct) =>
        relay.StatesAsync(Owner, ct);

    [HttpPut("messages")]
    public async Task<IActionResult> SetMessages(string sessionId, [FromBody] bool enabled,
        [FromServices] SharedChatStore messages, CancellationToken ct) =>
        await messages.SetAsync(Owner, sessionId, enabled, ct) ? NoContent() : NotFound();

    /// <summary>The session follows its project again.</summary>
    [HttpDelete("messages")]
    public async Task<IActionResult> ResetMessages(string sessionId, [FromServices] SharedChatStore messages, CancellationToken ct)
    {
        await messages.ResetAsync(Owner, sessionId, ct);
        return NoContent();
    }

    /// <summary>The projects whose sessions the signed-in person may write to, and whether they get messages from all of them.</summary>
    [HttpGet("/api/sessions/shared/projects"), ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IReadOnlyList<SharedProjectMessages>> SharedProjects([FromServices] SharedChatStore messages,
        [FromServices] AgentHub.Api.Licensing.IEnterpriseLicense license, CancellationToken ct) =>
        license.Enabled ? await messages.ProjectsAsync(Owner, ct) : [];

    [HttpPut("/api/ee/projects/{projectId}/messages")]
    public async Task<IActionResult> SetProjectMessages(string projectId, [FromBody] bool enabled, [FromServices] SharedChatStore messages,
        [FromServices] AgentHub.Api.Licensing.IEnterpriseLicense license, CancellationToken ct) =>
        license.Enabled && await messages.SetProjectAsync(Owner, projectId, enabled, ct) ? NoContent() : NotFound();

    [HttpGet("shares")]
    public async Task<IActionResult> List(string sessionId, CancellationToken ct)
    {
        try
        {
            return Ok(await sharing.ListAsync(Owner, sessionId, ct));
        }
        catch (LicenseRequiredException exception)
        {
            return SharingResponses.LicenseRequired(this, exception);
        }
        catch (KeyNotFoundException)
        {
            return NotFound();
        }
    }

    [HttpGet("shares/recipients")]
    [Microsoft.AspNetCore.RateLimiting.EnableRateLimiting(SharingRecipientSearch.Policy)]
    public async Task<IActionResult> FindRecipient(string sessionId, [FromQuery] string? query,
        [FromServices] AgentHub.Api.Persistence.UserDirectory users,
        [FromServices] IConfiguration configuration, CancellationToken ct)
    {
        try
        {
            await sharing.ListAsync(Owner, sessionId, ct);
            var identifier = query?.Trim();
            if (string.IsNullOrEmpty(identifier) || identifier.Length > 254) return Ok(Array.Empty<object>());
            var people = await users.FindShareRecipientsAsync(Owner, identifier,
                configuration.GetValue("Sharing:UserSuggestionsEnabled", true), ct);
            return Ok(people.Select(person => ShareRecipientView.Of(person, identifier)));
        }
        catch (LicenseRequiredException exception) { return SharingResponses.LicenseRequired(this, exception); }
        catch (KeyNotFoundException) { return NotFound(); }
    }

    [HttpPost("shares/users")]
    public async Task<IActionResult> CreateUser(
        string sessionId,
        [FromBody] CreateUserShareRequest request,
        CancellationToken ct)
    {
        try
        {
            return Ok(await sharing.ShareWithUserAsync(
                Owner,
                sessionId,
                request.Recipient,
                request.Role,
                ct));
        }
        catch (LicenseRequiredException exception)
        {
            return SharingResponses.LicenseRequired(this, exception);
        }
        catch (KeyNotFoundException)
        {
            return NotFound();
        }
        catch (ArgumentException exception)
        {
            return SharingResponses.BadRequest(this, exception);
        }
    }

    [HttpPatch("shares/users/{recipient}")]
    public async Task<IActionResult> UpdateUser(
        string sessionId,
        string recipient,
        [FromBody] UpdateShareRoleRequest request,
        CancellationToken ct)
    {
        try
        {
            return Ok(await sharing.ShareWithUserAsync(
                Owner,
                sessionId,
                recipient,
                request.Role,
                ct));
        }
        catch (LicenseRequiredException exception)
        {
            return SharingResponses.LicenseRequired(this, exception);
        }
        catch (KeyNotFoundException)
        {
            return NotFound();
        }
        catch (ArgumentException exception)
        {
            return SharingResponses.BadRequest(this, exception);
        }
    }

    [HttpDelete("shares/users/{recipient}")]
    public async Task<IActionResult> DeleteUser(
        string sessionId,
        string recipient,
        CancellationToken ct)
    {
        try
        {
            await sharing.UnshareUserAsync(Owner, sessionId, recipient, ct);
            return NoContent();
        }
        catch (LicenseRequiredException exception)
        {
            return SharingResponses.LicenseRequired(this, exception);
        }
        catch (KeyNotFoundException)
        {
            return NotFound();
        }
    }

    /// <summary>
    /// Groups the owner can share this session with, matching <paramref name="query"/> (#754): as
    /// group keys, own groups first, at most <see cref="Identity.GroupShareVisibility.SearchLimit"/>.
    /// Which groups qualify is <see cref="Identity.GroupShareVisibility"/>'s decision. Only the
    /// owner of the session can ask, so only someone who may share learns group names, and only
    /// names: no member counts or members. A rate limit of its own, looser than the people
    /// lookup's, because the dialog asks as the owner types.
    /// </summary>
    [HttpGet("shares/groups")]
    [Microsoft.AspNetCore.RateLimiting.EnableRateLimiting(SharingRecipientSearch.GroupPolicy)]
    public async Task<IActionResult> ListGroups(string sessionId, [FromQuery] string? query,
        [FromServices] AgentHub.Api.Ee.Identity.GroupShareVisibility groups, CancellationToken ct)
    {
        try
        {
            await sharing.ListAsync(Owner, sessionId, ct);
            return Ok(await groups.SearchAsync(Owner, query, ct));
        }
        catch (LicenseRequiredException exception) { return SharingResponses.LicenseRequired(this, exception); }
        catch (KeyNotFoundException) { return NotFound(); }
    }

    /// <summary>Adds a group share or changes its role; one call for both, keyed by group.</summary>
    [HttpPut("shares/groups")]
    public async Task<IActionResult> UpsertGroup(
        string sessionId,
        [FromBody] CreateGroupShareRequest request,
        CancellationToken ct)
    {
        try
        {
            return Ok(await sharing.ShareWithGroupAsync(Owner, sessionId, request.Group, request.Role, ct));
        }
        catch (LicenseRequiredException exception) { return SharingResponses.LicenseRequired(this, exception); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (ArgumentException exception) { return SharingResponses.BadRequest(this, exception); }
    }

    [HttpDelete("shares/groups/{group}")]
    public async Task<IActionResult> DeleteGroup(string sessionId, string group, CancellationToken ct)
    {
        try
        {
            await sharing.UnshareGroupAsync(Owner, sessionId, group, ct);
            return NoContent();
        }
        catch (LicenseRequiredException exception) { return SharingResponses.LicenseRequired(this, exception); }
        catch (KeyNotFoundException) { return NotFound(); }
    }

    [HttpPost("shares/links")]
    public async Task<IActionResult> CreateLink(
        string sessionId,
        [FromBody] CreateShareLinkRequest request,
        CancellationToken ct)
    {
        try
        {
            return Ok(await sharing.CreateLinkAsync(
                Owner,
                sessionId,
                request.Role,
                request.ExpiresAt,
                ct));
        }
        catch (LicenseRequiredException exception)
        {
            return SharingResponses.LicenseRequired(this, exception);
        }
        catch (KeyNotFoundException)
        {
            return NotFound();
        }
        catch (ArgumentException exception)
        {
            return SharingResponses.BadRequest(this, exception);
        }
    }

    [HttpPatch("shares/links/{linkId}")]
    public async Task<IActionResult> UpdateLink(
        string sessionId,
        string linkId,
        [FromBody] UpdateShareLinkRequest request,
        CancellationToken ct)
    {
        try
        {
            return Ok(await sharing.UpdateLinkAsync(
                Owner,
                sessionId,
                linkId,
                request.Role,
                request.ExpiresAt,
                ct));
        }
        catch (LicenseRequiredException exception)
        {
            return SharingResponses.LicenseRequired(this, exception);
        }
        catch (KeyNotFoundException)
        {
            return NotFound();
        }
        catch (ArgumentException exception)
        {
            return SharingResponses.BadRequest(this, exception);
        }
    }

    [HttpDelete("shares/links/{linkId}")]
    public async Task<IActionResult> DeleteLink(
        string sessionId,
        string linkId,
        CancellationToken ct)
    {
        try
        {
            await sharing.DeleteLinkAsync(Owner, sessionId, linkId, ct);
            return NoContent();
        }
        catch (LicenseRequiredException exception)
        {
            return SharingResponses.LicenseRequired(this, exception);
        }
        catch (KeyNotFoundException)
        {
            return NotFound();
        }
    }

    [HttpPut("mcp-policy")]
    public async Task<IActionResult> SetMcpPolicy(
        string sessionId,
        [FromBody] UpdateMcpPolicyRequest request,
        CancellationToken ct)
    {
        try
        {
            return Ok(await sharing.SetMcpPolicyAsync(
                Owner,
                sessionId,
                request.BlockedServers,
                request.BlockedTools,
                ct));
        }
        catch (LicenseRequiredException exception)
        {
            return SharingResponses.LicenseRequired(this, exception);
        }
        catch (KeyNotFoundException)
        {
            return NotFound();
        }
        catch (ArgumentException exception)
        {
            return SharingResponses.BadRequest(this, exception);
        }
    }
}

/// <summary>The status codes both sharing controllers answer with, so the token surface and the
/// web surface cannot drift apart on what a licence failure or a bad recipient looks like.</summary>
public static class SharingResponses
{
    public static ObjectResult LicenseRequired(ControllerBase controller, LicenseRequiredException exception)
        => controller.StatusCode(StatusCodes.Status402PaymentRequired, new { error = exception.Message });

    /// <summary>400 with the message; an unknown recipient also carries <c>code</c>, because that
    /// is the one bad request a client can act on (wait for the person to sign in).</summary>
    public static BadRequestObjectResult BadRequest(ControllerBase controller, ArgumentException exception)
        => exception is UnknownRecipientException
            ? controller.BadRequest(new { error = exception.Message, code = "unknown_recipient" })
            : controller.BadRequest(new { error = exception.Message });
}
