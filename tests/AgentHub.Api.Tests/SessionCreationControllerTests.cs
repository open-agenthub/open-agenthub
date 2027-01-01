using System.Security.Claims;
using System.Text.Json;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>The web app names a start with a key, so that it can ask for it and repeat it (docs/session-creation.md).</summary>
public sealed class SessionCreationControllerTests
{
    private static readonly Guid Key = Guid.Parse("0f8fad5b-d9cb-469f-a165-70867728950e");
    private readonly List<string> _calls = [];
    private SessionCreationRefusedException? _refused;
    private SessionInfo? _found = new() { Id = "s1", Title = "new", Owner = "alice", Mode = SessionMode.Interactive, Phase = "Pending" };

    private SessionsController Controller()
    {
        var service = RuntimeProofProxy.Make<ISessionService>((method, args) =>
        {
            if (method.Name is not (nameof(ISessionService.CreateSessionAsync) or nameof(ISessionService.CreateSessionOnceAsync)
                or nameof(ISessionService.FindCreatedAsync) or nameof(ISessionService.CompleteCreatedAsync))) return null;
            _calls.Add($"{method.Name} {args![0]} {args.OfType<Guid>().Select(g => g.ToString()).SingleOrDefault()}".TrimEnd());
            if (_refused is not null) throw _refused;
            return method.Name is nameof(ISessionService.FindCreatedAsync) or nameof(ISessionService.CompleteCreatedAsync) ? Task.FromResult(_found) : Task.FromResult(_found!);
        });
        return new SessionsController(service, null!, [])
        {
            ControllerContext = new() { HttpContext = new DefaultHttpContext
            {
                User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "alice")], "test"))
            } }
        };
    }

    [Fact]
    public async Task AStartWithAKey_IsCreatedOnce_AndOneWithoutIsAsBefore()
    {
        Assert.IsType<OkObjectResult>((await Controller().Create(new(), default, Key.ToString())).Result);
        Assert.IsType<OkObjectResult>((await Controller().Create(new(), default)).Result);
        Assert.Equal([$"CreateSessionOnceAsync alice {Key}", "CreateSessionAsync alice"], _calls);
    }

    // Ignored, a broken key would start a second session on the next try.
    [Theory]
    [InlineData("")]
    [InlineData("again")]
    [InlineData("0f8fad5bd9cb469fa16570867728950e")]
    public async Task AKeyThatIsNone_StartsNothing(string key)
    {
        Assert.IsType<BadRequestObjectResult>((await Controller().Create(new(), default, key)).Result);
        Assert.Empty(_calls);
    }

    [Theory]
    [InlineData(409, "creation_changed")]
    [InlineData(410, "creation_deleted")]
    [InlineData(503, "creation_unsettled")]
    public async Task ARefusedRepetition_SaysWhy(int status, string code)
    {
        _refused = new(status, code, "Why.");
        ActionResult?[] results = [(await Controller().Create(new(), default, Key.ToString())).Result, (await Controller().Created(Key, default)).Result, (await Controller().Complete(Key, default)).Result];
        foreach (var answer in results.Select(result => Assert.IsType<ObjectResult>(result)))
        {
            Assert.Equal(status, answer.StatusCode);
            Assert.Equal($$"""{"code":"{{code}}","error":"Why."}""", JsonSerializer.Serialize(answer.Value));
        }
    }

    [Fact]
    public async Task AskingForAStart_GivesItsSession_OrNotFound()
    {
        Assert.Same(_found, Assert.IsType<OkObjectResult>((await Controller().Created(Key, default)).Result).Value);
        _found = null;
        Assert.IsType<NotFoundResult>((await Controller().Created(Key, default)).Result);
        Assert.All(_calls, call => Assert.Equal($"FindCreatedAsync alice {Key}", call));
        Assert.IsType<NotFoundResult>((await Controller().Complete(Key, default)).Result);
        Assert.Equal($"CompleteCreatedAsync alice {Key}", _calls[^1]);
    }
}
