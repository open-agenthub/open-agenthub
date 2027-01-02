using System.Security.Claims;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentHub.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/projects")]
public sealed class ProjectsController : ControllerBase
{
    private readonly IProjectStore _store;
    private readonly ISessionService? _sessions;

    /// <summary>The project store, and the session service that owns the secret store.</summary>
    /// <remarks>The session service is optional only for the tests that exercise names and colors;
    /// in the app it is always registered, and a secret selection without it is refused.</remarks>
    public ProjectsController(IProjectStore store, ISessionService? sessions = null)
    {
        _store = store;
        _sessions = sessions;
    }

    private string Owner =>
        User.FindFirstValue("preferred_username")
        ?? User.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? throw new UnauthorizedAccessException();

    [HttpGet]
    public async Task<IReadOnlyList<ProjectInfo>> List(CancellationToken ct)
    {
        var projects = await _store.ListAsync(Owner, ct);
        return _sessions is null ? projects : await _sessions.WithMcpProblemsAsync(Owner, projects, ct);
    }

    [HttpPost]
    public async Task<ActionResult<ProjectInfo>> Create([FromBody] CreateProjectRequest request, CancellationToken ct)
    {
        if (!ProjectValidation.IsValidName(request.Name) || !ProjectValidation.IsValidColor(request.Color))
            return BadRequest("Invalid project name or color.");

        try
        {
            request = request with { SecretIds = await NormalizeSecretIdsAsync(request.SecretIds, ct),
                McpServers = await SelectMcpServersAsync(request.McpServerIds, null, ct) };
            if (request.SecretIds is { Count: > 0 } ids && _sessions is not null)
                await _sessions.EnsureProjectSecretsFitAsync(Owner, null, request.Name, ids, ct);
            return Ok(await WithMcpProblemsAsync(await _store.CreateAsync(Owner, request, ct), ct));
        }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (SessionSecretCopiesPendingException e) { return CopiesPending(e); }
        catch (PostgresException e) when (e.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            return Conflict("A project with this name already exists.");
        }
    }

    [HttpPatch("{id}")]
    public async Task<ActionResult<ProjectInfo>> Update(string id, [FromBody] UpdateProjectRequest request, CancellationToken ct)
    {
        if (request.Name is not null && !ProjectValidation.IsValidName(request.Name) ||
            request.Color != "" && !ProjectValidation.IsValidColor(request.Color))
            return BadRequest("Invalid project name or color.");

        try
        {
            request = request with { SecretIds = await NormalizeSecretIdsAsync(request.SecretIds, ct),
                McpServers = await SelectMcpServersAsync(request.McpServerIds, id, ct) };
            if (request.SecretIds is { } ids && _sessions is not null)
            {
                if (await _store.GetAsync(Owner, id, ct) is not { } current) return NotFound();
                await _sessions.EnsureProjectSecretsFitAsync(Owner, id, request.Name ?? current.Name, ids, ct);
            }
            if (await _store.UpdateAsync(Owner, id, request, ct) is not { } project) return NotFound();
            RoutineMcpPendingException? routinesPending = null;
            // Every other session reads the project when it starts; a routine's runs mount a stored config.
            // Its failure waits until the secrets are done, so that neither keeps the other from happening.
            if (request.McpServers is not null && _sessions is not null)
            {
                try { await _sessions.SyncRoutineMcpAsync(Owner, await _sessions.ListProjectRoutinesAsync(Owner, id, ct), ct); }
                catch (RoutineMcpPendingException e) { routinesPending = e; }
            }
            // A narrowed project takes the secret away from its running sessions too, not only
            // from the ones started after the change.
            if (request.SecretIds is not null && _sessions is not null)
                await _sessions.SyncSessionSecretsAsync(Owner, ct);
            if (routinesPending is not null) return RoutinesPending(routinesPending);
            return Ok(await WithMcpProblemsAsync(project, ct));
        }
        catch (ArgumentException e) { return BadRequest(e.Message); }
        catch (RoutineMcpPendingException e) { return RoutinesPending(e); }
        catch (ProjectChangedException e) { return Conflict(new { code = "project_changed", error = e.Message }); }
        catch (ProjectDeletingException e) { return Conflict(new { code = "project_deleting", error = e.Message }); }
        catch (PostgresException e) when (e.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            return Conflict("A project with this name already exists.");
        }
    }

    /// <summary>
    /// Three steps: the project is marked, so that nothing enters it any more; its routines give up its MCP servers,
    /// because once it is deleted nothing says which routines were in it; then it goes. A step that fails leaves the
    /// mark: deleting again starts over, <see cref="Keep"/> undoes it.
    /// </summary>
    [HttpDelete("{id}")]
    public async Task<IActionResult> Delete(string id, CancellationToken ct)
    {
        if (await _store.BeginDeleteAsync(Owner, id, ct) is not { } attempt) return NotFound();
        if (_sessions is not null)
        {
            try { await _sessions.SyncRoutineMcpAsync(Owner, await _sessions.ListProjectRoutinesAsync(Owner, id, ct), ct); }
            catch (RoutineMcpPendingException e) { return RoutinesPending(e); }
        }
        if (!await _store.DeleteAsync(Owner, id, attempt, ct))
            return await _store.GetAsync(Owner, id, ct) is null ? NoContent()
                : Conflict(new { code = "project_kept", error = "The project was kept or deleted again in another window. Nothing was deleted here." });
        // Its sessions are now outside any project, where following the project means nothing.
        try
        {
            if (_sessions is not null)
                await _sessions.SyncSessionSecretsAsync(Owner, ct);
        }
        catch (SessionSecretCopiesPendingException e) { return CopiesPending(e); }
        return NoContent();
    }

    /// <summary>Undoes a deletion that did not finish. Its routines get the project's MCP servers back.</summary>
    [HttpPost("{id}/keep")]
    public async Task<ActionResult<ProjectInfo>> Keep(string id, CancellationToken ct)
    {
        if (!await _store.KeepAsync(Owner, id, ct) || await _store.GetAsync(Owner, id, ct) is not { } project) return NotFound();
        if (_sessions is not null)
        {
            try { await _sessions.SyncRoutineMcpAsync(Owner, await _sessions.ListProjectRoutinesAsync(Owner, id, ct), ct); }
            catch (RoutineMcpPendingException e) { return RoutinesPending(e); }
        }
        return Ok(await WithMcpProblemsAsync(project, ct));
    }

    // The project change is stored; a narrowed selection must not look finished while a session's
    // copy may still hold a value it no longer allows (#303). Saving the project again retries.
    private ObjectResult CopiesPending(SessionSecretCopiesPendingException e) =>
        StatusCode(StatusCodes.Status503ServiceUnavailable, new { code = "secret_copies_pending", error = e.Message, sessions = e.Sessions });

    // The same for the MCP servers of routines: the next run would still have a server the owner took away.
    private ObjectResult RoutinesPending(RoutineMcpPendingException e) =>
        StatusCode(StatusCodes.Status503ServiceUnavailable, e.Body);

    private async Task<IReadOnlyList<ProjectMcpServer>?> SelectMcpServersAsync(List<string>? requested, string? projectId, CancellationToken ct)
    {
        if (requested is null) return null;
        if (requested.Count == 0) return [];
        if (_sessions is null) throw new ArgumentException("MCP servers are not available here.");
        var current = projectId is null ? null : (await _store.GetAsync(Owner, projectId, ct))?.McpServers;
        return await _sessions.SelectProjectMcpServersAsync(Owner, requested, current, ct);
    }

    private async Task<ProjectInfo> WithMcpProblemsAsync(ProjectInfo project, CancellationToken ct) =>
        _sessions is null ? project : (await _sessions.WithMcpProblemsAsync(Owner, [project], ct))[0];

    private async Task<List<string>?> NormalizeSecretIdsAsync(List<string>? requested, CancellationToken ct)
    {
        if (requested is null) return null;
        if (requested.Count == 0) return [];
        if (_sessions is null) throw new ArgumentException("Secrets are not available here.");
        var stored = (await _sessions.ListSessionSecretsAsync(Owner, ct)).Select(s => s.Id).ToList();
        return SessionSecretSelection.NormalizeProject(requested, stored).ToList();
    }
}
