using AgentHub.Api.Models;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Controllers;

/// <summary>Session mutations can also return a failed start. Project their results like reads.</summary>
public abstract class AgentResponseController : ControllerBase
{
    [NonAction]
    public override OkObjectResult Ok(object? value) => base.Ok(value switch
    {
        SessionInfo session => StartProblem.ForAgent(session),
        IReadOnlyList<SessionInfo> sessions => sessions.Select(StartProblem.ForAgent).ToList(),
        _ => value
    });
}
