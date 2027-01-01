using System.Security.Claims;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/credentials")]
public sealed class CredentialsController : ControllerBase
{
    private readonly ISessionService _svc;
    public CredentialsController(ISessionService svc) => _svc = svc;

    private string Owner =>
        User.FindFirstValue("preferred_username")
        ?? User.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? throw new UnauthorizedAccessException();

    /// <summary>
    /// Credentials are written directly to a per-user K8s secret and
    /// deliberately never read back here (write-only).
    /// </summary>
    [HttpPut]
    public async Task<IActionResult> Store([FromBody] UserCredentials creds, CancellationToken ct)
    {
        await _svc.StoreCredentialsAsync(Owner, creds, ct);
        return NoContent();
    }

    /// <summary>
    /// Stores a git personal access token for one host, or rotates the token already stored for
    /// that host. The list has no fixed slots, so a second GitLab or GitHub host is just another
    /// entry. Answers with id, kind and host — never the token.
    /// </summary>
    [HttpPost("git-pats")]
    public async Task<ActionResult<GitPatInfo>> UpsertGitPat([FromBody] UpsertGitPatRequest request, CancellationToken ct)
    {
        try
        {
            return Ok(await _svc.UpsertGitPatAsync(Owner, request, ct));
        }
        catch (GitPatConflictException)
        {
            return Problem(statusCode: 409, title: "Stored credentials changed",
                detail: "Refresh the token list and check which Git token to replace before saving again.");
        }
        catch (ArgumentException e)
        {
            // The message names the field the user got wrong; a bare 400 would send them guessing.
            return BadRequest(e.Message);
        }
    }

    /// <summary>Removes a stored git token. Always 204, so the status code cannot be used to
    /// probe which ids exist.</summary>
    [HttpDelete("git-pats/{id}")]
    public async Task<IActionResult> DeleteGitPat(string id, CancellationToken ct)
    {
        await _svc.DeleteGitPatAsync(Owner, id, ct);
        return NoContent();
    }

    /// <summary>Which fields currently have a stored value — never the values themselves.</summary>
    [HttpGet]
    public async Task<ActionResult<CredentialStatus>> Status(CancellationToken ct)
        => Ok(await _svc.GetCredentialStatusAsync(Owner, ct));

    /// <summary>
    /// Forgets a stored provider login.
    ///
    /// These are not typed in here — a runtime captures them from the session the user signed in
    /// to and uploads them, so until now a login that stopped working was restored into every new
    /// session with nothing in the product able to clear it.
    ///
    /// Always 204, whether or not a login was stored: the endpoint is idempotent, and a 404 would
    /// let a caller enumerate which providers an account has signed in to.
    /// </summary>
    [HttpDelete("subscription/{agent}")]
    public async Task<IActionResult> DeleteSubscription(AgentKind agent, CancellationToken ct)
    {
        if (!Enum.IsDefined(agent)) return BadRequest("Unknown agent.");
        await _svc.DeleteProviderCredentialsAsync(Owner, agent, ct);
        return NoContent();
    }

    /// <summary>
    /// The caller's stored provider logins as accounts, keyed by agent name — labels, identity
    /// and timestamps, never the files (docs/provider-accounts.md).
    /// </summary>
    [HttpGet("accounts")]
    public async Task<ActionResult<IReadOnlyDictionary<string, IReadOnlyList<ProviderAccountInfo>>>> Accounts(CancellationToken ct)
        => Ok(await _svc.ListProviderAccountsAsync(Owner, ct));

    /// <summary>Renames an account or makes it the default for new sessions.</summary>
    [HttpPatch("accounts/{agent}/{id}")]
    public async Task<ActionResult<ProviderAccountInfo>> UpdateAccount(AgentKind agent, string id,
        [FromBody] UpdateProviderAccountRequest req, CancellationToken ct)
    {
        if (!Enum.IsDefined(agent)) return BadRequest("Unknown agent.");
        if (!ProviderAccountSecret.IsValidId(id)) return BadRequest("Invalid account id.");
        try
        {
            var updated = await _svc.UpdateProviderAccountAsync(Owner, agent, id, req, ct);
            return updated is null ? NotFound() : Ok(updated);
        }
        catch (ArgumentException e) { return BadRequest(e.Message); }
    }

    /// <summary>Stores a token from <c>claude setup-token</c> as an account. It is never returned (docs/claude-setup-token.md).</summary>
    [HttpPost("accounts/claude/setup-tokens")]
    public Task<ActionResult<StoredSetupToken>> AddSetupToken([FromBody] StoreSetupTokenRequest req, CancellationToken ct) => StoreSetupTokenAsync(null, req, ct);

    /// <summary>Replaces the token of one setup-token account; its running sessions restart with the new one.</summary>
    [HttpPut("accounts/claude/{id}/setup-token")]
    public async Task<ActionResult<StoredSetupToken>> ReplaceSetupToken(string id, [FromBody] StoreSetupTokenRequest req, CancellationToken ct) =>
        ProviderAccountSecret.IsValidId(id) ? await StoreSetupTokenAsync(id, req, ct) : BadRequest("Invalid account id.");

    private async Task<ActionResult<StoredSetupToken>> StoreSetupTokenAsync(string? id, StoreSetupTokenRequest req, CancellationToken ct)
    {
        try { return Ok(await _svc.StoreSetupTokenAsync(Owner, id, req, ct)); }
        catch (KeyNotFoundException) { return NotFound(); }
        // Its texts name the mistake and never repeat what was pasted.
        catch (ArgumentException e) { return BadRequest(e.Message); }
    }

    /// <summary>Forgets one account. Always 204, for the same reason as <see cref="DeleteSubscription"/>.</summary>
    [HttpDelete("accounts/{agent}/{id}")]
    public async Task<IActionResult> DeleteAccount(AgentKind agent, string id, CancellationToken ct)
    {
        if (!Enum.IsDefined(agent)) return BadRequest("Unknown agent.");
        if (!ProviderAccountSecret.IsValidId(id)) return BadRequest("Invalid account id.");
        await _svc.DeleteProviderAccountAsync(Owner, agent, id, ct);
        return NoContent();
    }
}
