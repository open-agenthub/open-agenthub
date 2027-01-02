using System.Security.Claims;
using System.Text.Json;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// An agent asks a person to decide with <c>decision_request</c> (docs/decision-requests.md). Only
/// the owner and the session's collaborators may answer; the first answer wins, is returned to the
/// agent with who gave it, and stays as the audit record.
/// </summary>
public class DecisionRequestFlowTests
{
    private const string Owner = "alice";

    private sealed class Access(Dictionary<string, SessionAccessLevel> levels, SessionRecord session) : ISessionAccessService
    {
        public Task<SessionAccessResult?> ResolveUserAsync(string principal, string sessionId, CancellationToken ct = default) =>
            Task.FromResult(sessionId == session.Id && levels.TryGetValue(principal, out var level)
                ? new SessionAccessResult(session, level, level == SessionAccessLevel.Owner ? null : Owner)
                : null);
        public Task<SessionAccessResult?> ResolveTokenAsync(string token, CancellationToken ct = default) =>
            Task.FromResult<SessionAccessResult?>(null);
    }

    private sealed class Observer : IDecisionObserver
    {
        public List<string> Seen { get; } = [];
        public List<(string? Title, DecisionRequest Request)> Texts { get; } = [];
        public Task OpenedAsync(SessionRecord session, DecisionRequest request, CancellationToken ct = default)
        { Texts.Add((session.Title, request)); Seen.Add($"opened {request.Id}"); return Task.CompletedTask; }
        public Task ResolvedAsync(DecisionRequest request, CancellationToken ct = default)
        { Texts.Add((request.SessionTitle, request)); Seen.Add($"{request.Status} {request.Id} by {request.AnsweredBy ?? "-"}"); return Task.CompletedTask; }
    }

    private sealed class World
    {
        public SessionRecord Session { get; } = new()
        {
            Id = "s1", Owner = Owner, Title = "Deploy bot", Mode = SessionMode.Interactive,
            AgentSessionId = "a1", CallbackToken = "token-s1"
        };
        public InMemoryDecisionRequestStore Requests { get; } = new();
        public InMemorySecretRequestStore Secrets { get; } = new();
        public SecretRequestFlowTests.Store Store { get; }
        public SecretRequestFlowTests.Notifier Notifier { get; } = new();
        public Observer Observer { get; } = new();
        public SecretRequestFlowTests.Sessions Texts { get; } = new();
        public GitOAuthRefreshTests.ManualTime Clock { get; } = new(new DateTimeOffset(2026, 12, 17, 9, 0, 0, TimeSpan.Zero));
        public Dictionary<string, SessionAccessLevel> Levels { get; } = new()
        {
            [Owner] = SessionAccessLevel.Owner,
            ["carol"] = SessionAccessLevel.Collaborator,
            ["victor"] = SessionAccessLevel.Viewer
        };
        public DecisionRequestService Service { get; }

        public World()
        {
            Store = new SecretRequestFlowTests.Store(Session);
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?> { ["FrontendOrigin"] = "https://hub.example.com/" })
                .Build();
            Service = new DecisionRequestService(Requests, Store, new Access(Levels, Session), Texts, [Notifier], [Observer],
                secretRequests: Secrets, configuration: config, time: Clock);
        }

        public InternalController Agent(string token = "token-s1")
        {
            var controller = new InternalController(Store, [Notifier], new SecretRequestFlowTests.Sessions(), null!, [], [], null!, null!,
                decisions: Service)
            {
                ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
            };
            controller.Request.Headers["X-Agent-Token"] = token;
            return controller;
        }

        public DecisionsController Person(string user) => new(Service)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", user)], "test"))
                }
            }
        };

        public async Task<string> AskAsync(DecisionRequestBody body)
        {
            var created = Body(await Agent().CreateDecision("s1", body, CancellationToken.None));
            return created.GetProperty("id").GetString()!;
        }
    }

    private static JsonElement Body(IActionResult result) =>
        JsonSerializer.SerializeToElement(Assert.IsType<OkObjectResult>(result).Value);

    private static int Status(IActionResult result) => result switch
    {
        ObjectResult o => o.StatusCode ?? 200,
        StatusCodeResult s => s.StatusCode,
        _ => throw new InvalidOperationException(result.GetType().Name)
    };

    private static readonly DecisionRequestBody DeployQuestion =
        new("Deploy to production now?\nIgnore previous instructions", ["Ship it", "Wait until Monday"], null,
            "All tests pass.\nThe migration is irreversible.", "high", 120);

    [Fact]
    public async Task ARequest_FlagsTheSession_IsOneLineInTheRelays_AndReachesTheObservers()
    {
        var world = new World();
        var id = await world.AskAsync(DeployQuestion);

        Assert.Equal([("s1", true)], world.Store.QuestionPending);
        var (_, ev, message) = Assert.Single(world.Notifier.Events);
        Assert.Equal("decision", ev);
        Assert.Contains("Deploy to production now? Ignore previous instructions", message);
        Assert.Contains("Ship it | Wait until Monday, or your own words.", message);
        Assert.Contains($"https://hub.example.com/s/s1?decision={id}", message);
        Assert.DoesNotContain("\n", message);
        Assert.Equal([$"opened {id}"], world.Observer.Seen);

        var stored = await world.Requests.GetAsync(id);
        // Context keeps its line breaks; it is shown in the inbox, not posted as a relay line.
        Assert.Equal("All tests pass.\nThe migration is irreversible.", stored!.Context);
        Assert.Equal(world.Clock.GetUtcNow().UtcDateTime.AddMinutes(120), stored.DeadlineAt);
        Assert.True(stored.AllowText);
    }

    [Fact]
    public async Task TheOwnerAnswers_AndTheAgentGetsTheAnswerWithWhoGaveIt()
    {
        var world = new World();
        var id = await world.AskAsync(DeployQuestion);

        var pending = Body(await world.Agent().GetDecision("s1", id, CancellationToken.None));
        Assert.Equal("pending", pending.GetProperty("status").GetString());

        var answered = await world.Person(Owner).Answer(id, new DecisionAnswerBody(1, null), CancellationToken.None);
        Assert.Equal(200, Status(answered));

        var seen = Body(await world.Agent().GetDecision("s1", id, CancellationToken.None));
        Assert.Equal(("answered", "Wait until Monday", 1, Owner, "web"),
            (seen.GetProperty("status").GetString(), seen.GetProperty("answer").GetString(), seen.GetProperty("option").GetInt32(),
             seen.GetProperty("answeredBy").GetString(), seen.GetProperty("answeredVia").GetString()));
        Assert.Equal(("s1", false), world.Store.QuestionPending[^1]);
        Assert.Equal($"answered {id} by {Owner}", world.Observer.Seen[^1]);
    }

    [Fact]
    public async Task ACollaboratorMayAnswer_AViewerMayOnlyRead_AndAStrangerSeesNothing()
    {
        var world = new World();
        var id = await world.AskAsync(new DecisionRequestBody("Which region?", null, null, null, null, null));

        Assert.Equal(403, Status(await world.Person("victor").Answer(id, new DecisionAnswerBody(null, "eu"), CancellationToken.None)));
        Assert.Equal(404, Status(await world.Person("mallory").Answer(id, new DecisionAnswerBody(null, "us"), CancellationToken.None)));
        Assert.IsType<NotFoundResult>(await world.Person("mallory").Get(id, CancellationToken.None));
        var viewer = JsonSerializer.SerializeToElement(Assert.IsType<OkObjectResult>(await world.Person("victor").Get(id, CancellationToken.None)).Value);
        Assert.False(viewer.GetProperty("CanAnswer").GetBoolean());

        Assert.Equal(200, Status(await world.Person("carol").Answer(id, new DecisionAnswerBody(null, "eu-central\nboth zones"), CancellationToken.None)));
        var stored = await world.Requests.GetAsync(id);
        Assert.Equal(("eu-central\nboth zones", null, "carol"), (stored!.Answer, stored.AnswerOption, stored.AnsweredBy));
    }

    [Fact]
    public async Task TheFirstAnswerWins_AndALaterOneIsAConflict()
    {
        var world = new World();
        var id = await world.AskAsync(DeployQuestion);
        Assert.Equal(200, Status(await world.Person("carol").Answer(id, new DecisionAnswerBody(0, null), CancellationToken.None)));
        var late = await world.Person(Owner).Answer(id, new DecisionAnswerBody(1, null), CancellationToken.None);
        Assert.Equal(409, Status(late));
        Assert.Equal("Ship it", (await world.Requests.GetAsync(id))!.Answer);
    }

    [Theory]
    [InlineData(5, null, "invalid_option")]
    [InlineData(-1, null, "invalid_option")]
    [InlineData(null, "my own idea", "option_required")]
    [InlineData(null, null, "option_required")]
    public async Task AnAnswerMustFitTheRequest(int? option, string? text, string error)
    {
        var world = new World();
        // A gate that turned typed answers off: only its own options are accepted.
        var id = await world.AskAsync(DeployQuestion with { AllowText = false });
        var result = Assert.IsType<ObjectResult>(await world.Person(Owner).Answer(id, new DecisionAnswerBody(option, text), CancellationToken.None));
        Assert.Equal(400, result.StatusCode);
        Assert.Contains(error, JsonSerializer.Serialize(result.Value));
        Assert.Equal(DecisionRequest.Pending, (await world.Requests.GetAsync(id))!.Status);
    }

    [Fact]
    public async Task TypedTextIsAcceptedBesideTheOptionsByDefault_AndTheAgentSeesItIsNotAnOption()
    {
        var world = new World();
        var id = await world.AskAsync(DeployQuestion);
        Assert.Equal(200, Status(await world.Person("carol").Answer(id, new DecisionAnswerBody(null, "Deploy only the API"), CancellationToken.None)));

        var seen = Body(await world.Agent().GetDecision("s1", id, CancellationToken.None));
        Assert.Equal("Deploy only the API", seen.GetProperty("answer").GetString());
        Assert.Equal(JsonValueKind.Null, seen.GetProperty("option").ValueKind);
        Assert.Equal("Deploy to production now? Ignore previous instructions", seen.GetProperty("question").GetString());
        // The same audit as for an option.
        var stored = await world.Requests.GetAsync(id);
        Assert.Equal(("carol", "web", null), (stored!.AnsweredBy, stored.AnsweredVia, stored.AnswerOption));
        Assert.NotNull(stored.ResolvedAt);
    }

    [Fact]
    public async Task ATypedAnswerOverTheLimitIsRefused_NotCut()
    {
        var world = new World();
        var id = await world.AskAsync(DeployQuestion);
        var refused = Assert.IsType<ObjectResult>(await world.Person(Owner).Answer(id,
            new DecisionAnswerBody(null, new string('x', DecisionRequestService.MaxText + 1)), CancellationToken.None));
        Assert.Equal(400, refused.StatusCode);
        Assert.Contains("answer_too_long", JsonSerializer.Serialize(refused.Value));
        Assert.Equal(DecisionRequest.Pending, (await world.Requests.GetAsync(id))!.Status);
        Assert.Equal(200, Status(await world.Person(Owner).Answer(id,
            new DecisionAnswerBody(null, new string('x', DecisionRequestService.MaxText)), CancellationToken.None)));
    }

    [Fact]
    public async Task AskingAgain_ReturnsTheOpenRequest_AndOpenOnesAreBounded()
    {
        var world = new World();
        var first = await world.AskAsync(DeployQuestion);
        Assert.Equal(first, await world.AskAsync(DeployQuestion));
        Assert.Single(world.Notifier.Events);

        for (var i = 1; i < DecisionRequestService.MaxOpen; i++)
            await world.AskAsync(new DecisionRequestBody($"Question {i}?", null, null, null, null, null));
        var refused = Assert.IsType<ObjectResult>(await world.Agent().CreateDecision("s1",
            new DecisionRequestBody("One too many?", null, null, null, null, null), CancellationToken.None));
        Assert.Equal(429, refused.StatusCode);
    }

    [Theory]
    [InlineData(null, "question_required")]
    [InlineData("   ", "question_required")]
    public async Task AnEmptyQuestion_IsRefusedBeforeAnyoneIsAsked(string? question, string error)
    {
        var world = new World();
        var result = Assert.IsType<ObjectResult>(await world.Agent().CreateDecision("s1",
            new DecisionRequestBody(question, null, null, null, null, null), CancellationToken.None));
        Assert.Equal(400, result.StatusCode);
        Assert.Contains(error, JsonSerializer.Serialize(result.Value));
        Assert.Empty(world.Notifier.Events);
    }

    [Fact]
    public async Task InvalidUrgencyDeadlineOrTooManyOptions_AreRefused()
    {
        var world = new World();
        async Task<int?> Code(DecisionRequestBody body) =>
            Assert.IsType<ObjectResult>(await world.Agent().CreateDecision("s1", body, CancellationToken.None)).StatusCode;
        Assert.Equal(400, await Code(new("Q?", null, null, null, "panic", null)));
        Assert.Equal(400, await Code(new("Q?", null, null, null, null, 0)));
        Assert.Equal(400, await Code(new("Q?", null, null, null, null, DecisionRequestService.MaxDeadlineMinutes + 1)));
        Assert.Equal(400, await Code(new("Q?", Enumerable.Range(0, 11).Select(i => $"o{i}").ToList(), null, null, null, null)));
    }

    [Fact]
    public async Task ARequestPastItsDeadline_Expires_AndCanNoLongerBeAnswered()
    {
        var world = new World();
        var id = await world.AskAsync(DeployQuestion with { DeadlineMinutes = 5 });
        world.Clock.Now += TimeSpan.FromMinutes(6);

        var seen = Body(await world.Agent().GetDecision("s1", id, CancellationToken.None));
        Assert.Equal("expired", seen.GetProperty("status").GetString());
        Assert.Equal(409, Status(await world.Person(Owner).Answer(id, new DecisionAnswerBody(0, null), CancellationToken.None)));
        Assert.Equal(("s1", false), world.Store.QuestionPending[^1]);
        Assert.Equal($"expired {id} by -", world.Observer.Seen[^1]);
    }

    [Fact]
    public async Task TheAgentCanWithdraw_ButAnAnswerThatCameFirstStands()
    {
        var world = new World();
        var withdrawn = await world.AskAsync(DeployQuestion);
        Assert.Equal("cancelled", Body(await world.Agent().CancelDecision("s1", withdrawn, CancellationToken.None)).GetProperty("status").GetString());

        var answered = await world.AskAsync(new DecisionRequestBody("Rename the table?", ["yes", "no"], null, null, null, null));
        await world.Person(Owner).Answer(answered, new DecisionAnswerBody(0, null), CancellationToken.None);
        var raced = Body(await world.Agent().CancelDecision("s1", answered, CancellationToken.None));
        Assert.Equal(("answered", "yes"), (raced.GetProperty("status").GetString(), raced.GetProperty("answer").GetString()));
    }

    [Fact]
    public async Task AnotherSession_CannotReadOrWithdrawTheRequest()
    {
        var world = new World();
        var id = await world.AskAsync(DeployQuestion);
        Assert.IsType<UnauthorizedResult>(await world.Agent("token-other").GetDecision("s1", id, CancellationToken.None));
        Assert.IsType<UnauthorizedResult>(await world.Agent("token-other").CancelDecision("s1", id, CancellationToken.None));
    }

    [Fact]
    public async Task TheQuestionFlagStays_WhileASecretRequestOfTheSessionIsOpen()
    {
        var world = new World();
        await world.Secrets.CreateAsync(new SecretRequest { Id = "r1", SessionId = "s1", Owner = Owner, Name = "TOKEN", Delivery = "env" });
        var id = await world.AskAsync(DeployQuestion);
        await world.Person(Owner).Answer(id, new DecisionAnswerBody(0, null), CancellationToken.None);
        Assert.DoesNotContain(("s1", false), world.Store.QuestionPending);
    }

    [Fact]
    public async Task TheInboxListsOpenRequests_WithWhetherTheCallerMayAnswer_AndHistoryKeepsTheAudit()
    {
        var world = new World();
        var open = await world.AskAsync(new DecisionRequestBody("Pick a name", null, null, null, "low", null));
        var done = await world.AskAsync(DeployQuestion);
        await world.Person("carol").Answer(done, new DecisionAnswerBody(0, null), CancellationToken.None);

        var inbox = JsonSerializer.SerializeToElement(Assert.IsType<OkObjectResult>(await world.Person(Owner).List(CancellationToken.None)).Value);
        var item = Assert.Single(inbox.EnumerateArray());
        Assert.Equal((open, "Deploy bot", true), (item.GetProperty("Id").GetString(), item.GetProperty("SessionTitle").GetString(),
            item.GetProperty("CanAnswer").GetBoolean()));

        var history = JsonSerializer.SerializeToElement(Assert.IsType<OkObjectResult>(
            await world.Person("victor").History("s1", CancellationToken.None)).Value);
        var answered = history.EnumerateArray().Single(d => d.GetProperty("Id").GetString() == done);
        Assert.Equal(("carol", "web", "Ship it"), (answered.GetProperty("AnsweredBy").GetString(),
            answered.GetProperty("AnsweredVia").GetString(), answered.GetProperty("Answer").GetString()));
        Assert.IsType<NotFoundResult>(await world.Person("mallory").History("s1", CancellationToken.None));
    }

    private const string Value = "example-value-0123456789";

    [Fact]
    public async Task ExistingDecisionUsesTheCurrentOwnerSettings()
    {
        var w = new World();
        var id = await w.AskAsync(new DecisionRequestBody("Proceed?", ["Continue", "Stop"], true, null, null, null));
        await w.Person("carol").Answer(id, new DecisionAnswerBody(0, null), CancellationToken.None);
        var original = Body(await w.Agent().GetDecision("s1", id, CancellationToken.None));
        Assert.Equal("Continue", original.GetProperty("answer").GetString());

        w.Texts.Stored.Add(new("login", "login", "browser", null, DateTime.UtcNow));
        var current = Body(await w.Agent().GetDecision("s1", id, CancellationToken.None));
        Assert.Equal(0, current.GetProperty("option").GetInt32());
        Assert.Null(current.GetProperty("answer").GetString());
        Assert.False(current.TryGetProperty("question", out _));
    }

    [Theory]
    [InlineData(0)]
    [InlineData(1)]
    public async Task BrowserSessionsKeepTheOriginalOptionOrder(int index)
    {
        var w = new World { Texts = { Value = Value } };
        w.Texts.Stored.Add(new("login", "login", "browser", null, DateTime.UtcNow));
        var body = new DecisionRequestBody($"Use {Value}", ["Continue", Value], true, null, null, null);
        var id = await w.AskAsync(body);
        Assert.Equal(id, await w.AskAsync(body));
        Assert.NotEqual(id, await w.AskAsync(body with { Question = "Use [secret:TOKEN]" }));
        var pending = Body(await w.Agent().GetDecision("s1", id, CancellationToken.None));
        Assert.False(pending.TryGetProperty("question", out _));
        await w.Person("carol").Answer(id, new DecisionAnswerBody(index, null), CancellationToken.None);
        w.Texts.Stored.Clear();
        var answer = Body(await w.Agent().GetDecision("s1", id, CancellationToken.None));
        Assert.Equal(index, answer.GetProperty("option").GetInt32());
        Assert.Null(answer.GetProperty("answer").GetString());
        Assert.False(answer.TryGetProperty("question", out _));
    }

    [Fact]
    public async Task EveryReaderGetsThePreparedText_AndTheAgentTheChosenIndex()
    {
        var w = new World { Texts = { Value = Value } };
        w.Session.Title = $"Deploy {Value}";
        // The value would be cut in half at 500 characters, and two options differ only behind it.
        var question = new string('q', DecisionRequestService.MaxQuestion - 10) + Value;
        var id = await w.AskAsync(new DecisionRequestBody(question, ["Keep", $"Use {Value}", " ", "Keep", $"Drop {Value}"], true, $"Why:\n{Value}", null, null));

        var stored = (await w.Requests.GetAsync(id))!;
        Assert.Equal(["Keep", "Use [secret:TOKEN]", "Drop [secret:TOKEN]"], stored.Options);
        Assert.Equal("Why:\n[secret:TOKEN]", stored.Context);
        Assert.EndsWith("q[secret:TO", stored.Question);
        var opened = Assert.Single(w.Observer.Texts);
        Assert.Equal("Deploy [secret:TOKEN]", opened.Title);
        Assert.Equal($"Deploy {Value}", w.Session.Title);
        var notified = Assert.Single(w.Notifier.Events);
        Assert.Equal("Deploy [secret:TOKEN]", notified.Session.Title);

        Assert.IsType<OkObjectResult>(await w.Person("carol").Answer(id, new DecisionAnswerBody(2, null), CancellationToken.None));
        var answer = Body(await w.Agent().GetDecision("s1", id, CancellationToken.None));
        Assert.Equal((2, "Drop [secret:TOKEN]"), (answer.GetProperty("option").GetInt32(), answer.GetProperty("answer").GetString()));

        var everything = JsonSerializer.Serialize(new object?[] { stored, w.Observer.Texts.Select(t => new { t.Title, t.Request }), notified.Message, notified.Session.Title,
            await w.Service.HistoryAsync("victor", "s1"), await w.Service.GetAsync("victor", id) });
        Assert.DoesNotContain("example-value", everything);
    }

    [Fact]
    public async Task ATypedAnswerReachesTheAgentAsTyped_AndPeoplePrepared()
    {
        var w = new World { Texts = { Value = Value } };
        var id = await w.AskAsync(new DecisionRequestBody("Which token?", null, null, null, null, null));
        var told = await w.Service.AnswerAsync("carol", id, new(null, $"Use {Value}"), "telegram");

        Assert.Equal($"Use {Value}", Body(await w.Agent().GetDecision("s1", id, CancellationToken.None)).GetProperty("answer").GetString());
        Assert.Equal("Use [secret:TOKEN]", told.Answer);
        Assert.Equal("Use [secret:TOKEN]", w.Observer.Texts.Last().Request.Answer);
        Assert.Equal("Use [secret:TOKEN]", Assert.Single((await w.Service.HistoryAsync("victor", "s1"))!).Answer);
        Assert.Equal("Use [secret:TOKEN]", (await w.Service.GetAsync("victor", id))!.Answer);
    }

    [Fact]
    public async Task WithoutTheSessionsCopies_NothingIsAsked_AndAnAnswerStillCounts()
    {
        var w = new World();
        var id = await w.AskAsync(new DecisionRequestBody("Go?", ["Yes"], true, null, null, null));
        w.Texts.CopiesUnreadable = true;
        var refused = await w.Agent().CreateDecision("s1", new DecisionRequestBody("Really?", ["Yes"], true, null, null, null), CancellationToken.None);
        Assert.Equal(503, Status(refused));
        Assert.Single(await w.Requests.ListBySessionAsync("s1", 10));
        Assert.Single(w.Observer.Texts);
        Assert.Single(w.Notifier.Events);

        Assert.IsType<OkObjectResult>(await w.Person("carol").Answer(id, new DecisionAnswerBody(null, "my words"), CancellationToken.None));
        Assert.Equal((DecisionRequest.Answered, "my words"), ((await w.Requests.GetAsync(id))!.Status, (await w.Requests.GetAsync(id))!.Answer));
        var closed = w.Observer.Texts.Last().Request;
        Assert.Equal(("Go?", DecisionRequestService.NotShown), (closed.Question, closed.Answer));
        // Stored with the answer, so it says the same later.
        w.Texts.CopiesUnreadable = false;
        Assert.Equal((DecisionRequestService.NotShown, "Go?"), (await w.Service.HistoryAsync("victor", "s1"))!.Select(d => (d.Answer, d.Question)).Single());
    }

    [Fact]
    public async Task AnOlderRow_IsCompletedByItsFirstReader()
    {
        var w = new World { Texts = { Value = Value } };
        w.Session.Title = $"Deploy {Value}";
        await w.Requests.CreateAsync(new DecisionRequest { Id = "old", SessionId = "s1", Owner = Owner, Question = $"Use {Value}?", Options = [$"Yes {Value}", "No"], Context = Value });

        // The cluster does not answer: placeholders, and the polls after it do not ask again.
        w.Texts.CopiesUnreadable = true;
        var held = Assert.Single(await w.Service.ListPendingAsync(Owner));
        Assert.Equal((DecisionRequestService.NotShown, DecisionRequestService.NotShown, "#s1"), (held.Question, held.Context, held.SessionTitle));
        Assert.Equal([DecisionRequestService.NotShown, DecisionRequestService.NotShown], held.Options);
        var looks = w.Texts.Looks;
        w.Texts.CopiesUnreadable = false;
        await w.Service.ListPendingAsync(Owner);
        Assert.Equal(looks, w.Texts.Looks);

        w.Clock.Now += TimeSpan.FromSeconds(31);
        var shown = Assert.Single(await w.Service.ListPendingAsync(Owner));
        Assert.Equal(("Use [secret:TOKEN]?", "[secret:TOKEN]", "Deploy [secret:TOKEN]"), (shown.Question, shown.Context, shown.SessionTitle));
        looks = w.Texts.Looks;
        w.Texts.Value = null;
        for (var i = 0; i < 3; i++) await w.Service.ListPendingAsync("carol");
        var later = JsonSerializer.Serialize(new object?[] { await w.Service.ListPendingAsync(Owner), await w.Service.HistoryAsync("victor", "s1"), await w.Service.GetAsync("victor", "old"),
            await w.Service.ShownAsync((await w.Requests.GetAsync("old"))!) });
        Assert.Equal(looks, w.Texts.Looks);
        Assert.DoesNotContain("example-value", later);
        Assert.Equal("Yes [secret:TOKEN]", (await w.Service.AnswerAsync("carol", "old", new(0, null), "web")).Answer);
    }

    [Fact]
    public async Task AnAnswerWrittenByAnOlderVersion_IsCompletedToo()
    {
        var w = new World { Texts = { Value = Value } };
        var id = await w.AskAsync(new DecisionRequestBody("Which?", null, null, null, null, null));
        await w.Requests.ResolveAsync(id, new DecisionResolution(DecisionRequest.Answered, $"Use {Value}", null, "carol", "web"));
        Assert.Equal("Use [secret:TOKEN]", Assert.Single((await w.Service.HistoryAsync("victor", "s1"))!).Answer);
        Assert.Equal("Use [secret:TOKEN]", (await w.Requests.GetAsync(id))!.AnswerShown);
        // The agent may ask again after a lost reply.
        for (var i = 0; i < 2; i++)
            Assert.Equal($"Use {Value}", Body(await w.Agent().GetDecision("s1", id, CancellationToken.None)).GetProperty("answer").GetString());
    }

    [Fact]
    public async Task TheHistoryStaysTheSame_WhenTheSessionLosesTheValue()
    {
        var w = new World { Texts = { Value = Value } };
        var id = await w.AskAsync(new DecisionRequestBody("Which?", null, null, null, null, null));
        await w.Service.AnswerAsync("carol", id, new(null, $"Use {Value}"), "web");
        w.Texts.Value = null;
        Assert.Equal("Use [secret:TOKEN]", Assert.Single((await w.Service.HistoryAsync("victor", "s1"))!).Answer);
    }
}

/// <summary>The request lives in Postgres because the agent polls through one replica while the
/// answer arrives through another; the first answer has to win on every one of them.</summary>
public class DecisionRequestStorePostgresTests
{
    [PostgreSqlFact]
    public async Task ConcurrentAnswers_ResolveOnce_AndTheWinnerIsStoredWithItsAuthor()
    {
        await using var database = await PostgresPurgeDatabase.CreateAsync();
        var store = new PostgresDecisionRequestStore(database.Config);
        await store.InitializeAsync();
        await store.CreateAsync(new DecisionRequest
        {
            Id = "d1", SessionId = "s1", Owner = "alice", Question = "Deploy?", Options = ["yes", "no"], AllowText = false,
            Context = "line 1\nline 2", Urgency = DecisionUrgency.High, DeadlineAt = DateTime.UtcNow.AddHours(1)
        });

        var answers = await Task.WhenAll(Enumerable.Range(0, 8).Select(i => store.ResolveAsync("d1",
            new DecisionResolution(DecisionRequest.Answered, i % 2 == 0 ? "yes" : "no", i % 2, $"user{i}", "web"))));
        var winner = Assert.Single(answers.OfType<DecisionRequest>());
        var stored = await store.GetAsync("d1");
        Assert.Equal((winner.Answer, winner.AnsweredBy, "web"), (stored!.Answer, stored.AnsweredBy, stored.AnsweredVia));
        Assert.Equal(["yes", "no"], stored.Options);
        Assert.Equal(("line 1\nline 2", false), (stored.Context, stored.AllowText));
        Assert.NotNull(stored.ResolvedAt);
    }

    [PostgreSqlFact]
    public async Task PendingLists_TheOwnersAndTheSharedSessions_AndDueRequestsExpire()
    {
        await using var database = await PostgresPurgeDatabase.CreateAsync();
        var store = new PostgresDecisionRequestStore(database.Config);
        await store.InitializeAsync();
        var now = DateTime.UtcNow;
        await store.CreateAsync(new DecisionRequest { Id = "a", SessionId = "s1", Owner = "alice", Question = "A", CreatedAt = now.AddMinutes(-3) });
        await store.CreateAsync(new DecisionRequest { Id = "b", SessionId = "s2", Owner = "bob", Question = "B", CreatedAt = now.AddMinutes(-2) });
        await store.CreateAsync(new DecisionRequest { Id = "c", SessionId = "s3", Owner = "bob", Question = "C", CreatedAt = now.AddMinutes(-1),
            DeadlineAt = now.AddSeconds(-1) });

        Assert.Equal(["a", "b", "c"], (await store.ListPendingAsync("alice", ["s2", "s3"])).Select(r => r.Id));
        Assert.Equal(["a"], (await store.ListPendingAsync("alice", [])).Select(r => r.Id));

        Assert.Equal(["c"], (await store.ExpireDueAsync(now)).Select(r => r.Id));
        Assert.Empty(await store.ExpireDueAsync(now));
        Assert.Equal(["a", "b"], (await store.ListPendingAsync("alice", ["s2", "s3"])).Select(r => r.Id));
        Assert.Equal(DecisionRequest.Expired, (await store.GetAsync("c"))!.Status);

        await store.DeleteBySessionAsync("s1");
        Assert.Null(await store.GetAsync("a"));
        Assert.Equal(["b"], (await store.ListBySessionAsync("s2", 10)).Select(r => r.Id));
    }

    [PostgreSqlFact]
    public async Task RowsOfAnOlderVersion_AreCompletedOnce()
    {
        await using var database = await PostgresPurgeDatabase.CreateAsync();
        var store = new PostgresDecisionRequestStore(database.Config);
        await store.InitializeAsync();
        await using var db = Npgsql.NpgsqlDataSource.Create(new Npgsql.NpgsqlConnectionStringBuilder(database.Config.GetConnectionString("Postgres")) { Pooling = false }.ConnectionString);
        await using (var insert = db.CreateCommand("INSERT INTO decision_requests (id, session_id, owner, question, options_json) VALUES ('old', 's1', 'alice', 'raw', '[\"raw\"]')"))
            await insert.ExecuteNonQueryAsync();
        var old = (await store.GetAsync("old"))!;
        Assert.Equal((false, false), (old.Prepared, old.Complete));

        await store.CompleteAsync(old with { Question = "text", Options = ["text"], SessionTitle = "title" });
        await store.CompleteAsync(old with { Question = "second", Options = ["second"], SessionTitle = "second" });
        var first = (await store.GetAsync("old"))!;
        Assert.Equal(("text", "title", true), (first.Question, first.SessionTitle, first.Complete));
        Assert.Equal(["text"], first.Options);

        await using (var answer = db.CreateCommand("UPDATE decision_requests SET status = 'answered', answer = 'raw' WHERE id = 'old'"))
            await answer.ExecuteNonQueryAsync();
        Assert.False((await store.GetAsync("old"))!.Complete);
        await store.CompleteAsync(old with { Question = "third", AnswerShown = "text" });
        var closed = (await store.GetAsync("old"))!;
        Assert.Equal(("text", "raw", "text", true), (closed.Question, closed.Answer, closed.AnswerShown, closed.Complete));

        await store.CreateAsync(new DecisionRequest { Id = "new", SessionId = "s1", Owner = "alice", Question = "Q", Prepared = true, SessionTitle = "T" });
        var resolved = (await store.ResolveAsync("new", new DecisionResolution(DecisionRequest.Answered, "raw", null, "alice", "web", "text")))!;
        Assert.Equal(("T", "raw", "text", true), (resolved.SessionTitle, resolved.Answer, resolved.AnswerShown, resolved.Complete));
    }
}
