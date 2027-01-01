using AgentHub.Api.Chat;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// The chat relays open a session's thread only on a "question" event, and the only
/// producer of that event is an agent hook calling <see cref="InternalController.Notify"/>.
/// These tests pin that the endpoint is provider-neutral: a Codex or Cursor hook gets the
/// same fan-out a Claude hook gets, so the thread/binding is created for every runtime
/// that posts here. The chat wording is pinned alongside, since it used to name one
/// provider for all of them.
/// </summary>
public class InternalNotifyTests
{
    [Fact]
    public async Task TerminalApprovalRequiresTheSessionCallbackTokenAndAWaitId()
    {
        var world = new NotifyWorld(AgentKind.Claude);
        var body = new InternalController.TerminalApprovalBody(Guid.NewGuid(), true);
        Assert.IsType<UnauthorizedResult>(await world.Controller("wrong").TerminalApproval("s1", body, default));
        Assert.IsType<BadRequestResult>(await world.Controller().TerminalApproval("s1", new(Guid.Empty, true), default));
        Assert.IsType<NoContentResult>(await world.Controller().TerminalApproval("s1", body, default));
    }

    [Theory]
    [InlineData("token-s1", true)]
    [InlineData("wrong", false)]
    public async Task TurnStarted_ClearsThePreviousQuestionOnlyWithTheCallbackToken(string token, bool allowed)
    {
        var world = new NotifyWorld(AgentKind.Codex);
        var result = await world.Controller(token).TurnStarted("s1", CancellationToken.None);
        if (allowed)
        {
            Assert.IsType<NoContentResult>(result);
            Assert.Equal([("s1", false)], world.Store.QuestionPending);
        }
        else
        {
            Assert.IsType<UnauthorizedResult>(result);
            Assert.Empty(world.Store.QuestionPending);
        }
        Assert.Empty(world.Notifier.Events);
    }

    [Fact]
    public async Task NextPromptClearsTheOldQuestion_AndANewQuestionRemainsPending()
    {
        var world = new NotifyWorld(AgentKind.Codex);
        var controller = world.Controller();
        await controller.Notify("s1", new InternalController.NotifyBody("Old question", "question"), default);
        await controller.TurnStarted("s1", default);
        await controller.Notify("s1", new InternalController.NotifyBody("New question", "question"), default);

        Assert.Equal([("s1", true), ("s1", false), ("s1", true)], world.Store.QuestionPending);
        Assert.Equal("New question", world.Notifier.Events.Last().Item3);
    }

    // #343: Claude Code's idle_prompt notification arrives a minute after every answer. It still
    // opens the chat thread, but marked pending it said "waiting on you" for every idle session.
    [Fact]
    public async Task Notify_IdleNotification_RelaysButLeavesNoQuestionPending()
    {
        var world = new NotifyWorld(AgentKind.Claude);
        var result = await world.Controller().Notify("s1",
            new InternalController.NotifyBody("Here is the summary.", "question", Idle: true), CancellationToken.None);

        Assert.IsType<NoContentResult>(result);
        var (_, ev, message) = Assert.Single(world.Notifier.Events);
        Assert.Equal("question", ev);
        Assert.Equal("Here is the summary.", message);
        Assert.Empty(world.Store.QuestionPending);
    }

    // The hook's bytes as MVC binds them: an older hook sends no "idle" at all.
    [Theory]
    [InlineData("{\"message\":\"m\",\"event\":\"question\",\"idle\":true}", true)]
    [InlineData("{\"message\":\"m\",\"event\":\"question\"}", null)]
    public void NotifyBody_BindsTheHooksIdleMark(string json, bool? idle)
    {
        var body = System.Text.Json.JsonSerializer.Deserialize<InternalController.NotifyBody>(json, System.Text.Json.JsonSerializerOptions.Web);
        Assert.Equal(idle, body!.Idle);
        Assert.Equal("question", body.Event);
    }

    [Theory]
    [InlineData(AgentKind.Codex)]
    [InlineData(AgentKind.Cursor)]
    [InlineData(AgentKind.OpenCode)]
    [InlineData(AgentKind.Claude)]
    public async Task Notify_FansOutQuestion_ForAnyAgent(AgentKind agent)
    {
        var world = new NotifyWorld(agent);
        var controller = world.Controller();

        var result = await controller.Notify("s1",
            new InternalController.NotifyBody("Which branch should I use?", "question"), CancellationToken.None);

        Assert.IsType<NoContentResult>(result);
        var (session, ev, message) = Assert.Single(world.Notifier.Events);
        Assert.Equal("question", ev);
        Assert.Equal("Which branch should I use?", message);
        Assert.Equal(agent, session.Agent);
        Assert.Equal(SessionMode.Interactive, session.Mode);
        Assert.Equal([("s1", true)], world.Store.QuestionPending);
    }

    [Fact]
    public async Task Notify_BlankMessage_FallsBackToGenericQuestion()
    {
        // Cursor's stop hook carries no message at all; the thread must still open.
        var world = new NotifyWorld(AgentKind.Cursor);

        await world.Controller().Notify("s1", new InternalController.NotifyBody("  ", null), CancellationToken.None);

        var (_, ev, message) = Assert.Single(world.Notifier.Events);
        Assert.Equal("question", ev);
        Assert.Equal("The agent is waiting for your reply.", message);
    }

    [Fact]
    public async Task Notify_MasksTheSessionsSecretsInWhatTheRelaysPost()
    {
        // Codex's and Cursor's turn hooks send the agent's last message, which can quote a
        // value it has just read from ~/.secrets (docs/session-secrets.md).
        var world = new NotifyWorld(AgentKind.Codex);

        await world.Controller().Notify("s1",
            new InternalController.NotifyBody("Deployed with token tok-0123456789abcdef.", "question"), CancellationToken.None);

        var (_, _, message) = Assert.Single(world.Notifier.Events);
        Assert.Equal("Deployed with token [secret:DEPLOY_TOKEN].", message);
        Assert.Equal(["s1"], world.Sessions.Masked);
    }

    // #1090: what the agent said before the skill reminder, and what it answered after it.
    [Fact]
    public async Task Notify_WithAnEarlierAnswer_IsOneMessage()
    {
        var world = new NotifyWorld(AgentKind.Claude);
        var until = ChatFormatting.MaxJoinedAnswers - "Which one?".Length - 2 - "… (full answer in the session)".Length - 1;
        var earlier = new string('r', until - 8) + "tok-0123456789abcdef" + new string('r', 5000);

        await world.Controller().Notify("s1", new InternalController.NotifyBody("Which one?", "question", Idle: true, Earlier: earlier), default);

        var (_, ev, message) = Assert.Single(world.Notifier.Events);
        Assert.Equal("question", ev);
        Assert.EndsWith("… (full answer in the session)\n\nWhich one?", message);
        Assert.DoesNotContain("tok-", message);
        Assert.Contains("[secret", message);
        Assert.Empty(world.Store.QuestionPending);
    }

    [Fact]
    public async Task Notify_LongAnswers_AreShortenedInTheHub()
    {
        foreach (var at in Enumerable.Range(ChatFormatting.MaxAnswer - 60, 70))
        {
            var world = new NotifyWorld(AgentKind.Codex);
            var text = new string('x', at) + "tok-0123456789abcdef" + new string('y', 20_000);
            await world.Controller().Notify("s1", new InternalController.NotifyBody(text, "question", Idle: true), default);
            var message = Assert.Single(world.Notifier.Events).Message;
            Assert.True(message.Length <= ChatFormatting.MaxAnswer);
            Assert.EndsWith("… (full answer in the session)", message);
            Assert.DoesNotContain("tok", message);
        }
        var short_ = new string('x', ChatFormatting.MaxAnswer);
        Assert.Equal(short_, ChatFormatting.ShortenAnswer(short_));
        Assert.DoesNotContain("\ufffd", System.Text.Encoding.UTF8.GetString(System.Text.Encoding.UTF8.GetBytes(ChatFormatting.ShortenAnswer(string.Concat(Enumerable.Repeat("😀", 9000))))));
    }

    [Fact]
    public void JoinedAnswers_FitOneMessageOfEveryChat_AndOnlyTheEarlierIsShortened()
    {
        var title = ChatTitle.Prepared(new string('t', 300));
        foreach (var length in new[] { 0, 1, 50, 2000, 3800, 4000, 12_000 })
        {
            var later = "LATER " + string.Concat(Enumerable.Repeat("👍 and so on\n", 40)).TrimEnd() + " END?";
            var text = ChatFormatting.WithEarlier("EARLIER " + string.Concat(Enumerable.Repeat("😀", length / 2)), later);
            Assert.StartsWith("EARLIER", text);
            Assert.EndsWith("\n\n" + later, text);
            Assert.Equal(length > 3400, text.Contains("(full answer in the session)"));
            Assert.DoesNotContain("\ufffd", System.Text.Encoding.UTF8.GetString(System.Text.Encoding.UTF8.GetBytes(text)));
            // Telegram and Signal with the longest title, Slack, and a Collaborator's copy with its header and introduction.
            Assert.EndsWith("END?", Assert.Single(ChatFormatting.BuildAnswerMessages("s123456", title, text)));
            Assert.EndsWith("END?", Assert.Single(AgentHub.Api.Ee.Slack.SlackNotifier.BuildAnswerMessages(text)));
            Assert.Single(ChatFormatting.Split(text, 4000 - 500));
        }
    }

    [Fact]
    public void ALaterAnswerThatFillsTheMessage_StaysWhole_WithAHintOfTheEarlier()
    {
        var later = new string('n', 9000);
        Assert.Equal("… (full answer in the session)\n\n" + later, ChatFormatting.WithEarlier(new string('r', 9000), later));
    }

    [Fact]
    public async Task Notify_WrongToken_IsUnauthorizedAndSilent()
    {
        var world = new NotifyWorld(AgentKind.Codex);

        var result = await world.Controller(token: "wrong").Notify("s1",
            new InternalController.NotifyBody("hi", "question"), CancellationToken.None);

        Assert.IsType<UnauthorizedResult>(result);
        Assert.Empty(world.Notifier.Events);
        Assert.Empty(world.Store.QuestionPending);
    }

    [Theory]
    [InlineData(AgentKind.Codex, "Codex")]
    [InlineData(AgentKind.Cursor, "Cursor")]
    [InlineData(AgentKind.OpenClaw, "OpenClaw")]
    [InlineData(AgentKind.OpenCode, "OpenCode")]
    [InlineData(AgentKind.Claude, "Claude")]
    public void StatusText_NamesTheSessionsAgent(AgentKind agent, string expected)
    {
        var text = ChatFormatting.StatusText("Running", questionPending: false, pendingTool: null, link: null, agent);

        Assert.Contains($"⏳ {expected} is working.", text);
        if (agent != AgentKind.Claude) Assert.DoesNotContain("Claude", text);
    }

    [Fact]
    public void StatusText_WithoutAgent_StaysNeutral()
    {
        // The session may be gone by the time "!status" is asked — no provider gets named then.
        var text = ChatFormatting.StatusText("Running", false, null, null);
        Assert.Contains("⏳ The agent is working.", text);
    }

    [Fact]
    public void WorkingIndicatorFrames_NameTheAgent()
    {
        var frames = WorkingIndicator.FramesFor(AgentKind.Codex);
        Assert.Equal(4, frames.Count);
        Assert.All(frames, f => Assert.Contains("Codex is working", f));
        Assert.All(WorkingIndicator.Frames, f => Assert.Contains("The agent is working", f));
    }

    // #361: an open question dialog is its own state. questionPending keeps its #343 meaning, the
    // relays hear nothing, and the question every viewer of the session list reads is bounded and masked.
    [Fact]
    public async Task QuestionState_RecordsTheDialogApartFromQuestionPending()
    {
        var world = new NotifyWorld(AgentKind.Claude);
        var controller = world.Controller();
        var long_ = "Deploy with tok-0123456789abcdef\nto " + new string('x', 300) + "?";

        Assert.IsType<NoContentResult>(await controller.QuestionState("s1", new InternalController.QuestionStateBody(true, long_), default));
        Assert.IsType<NoContentResult>(await controller.QuestionState("s1", new InternalController.QuestionStateBody(true, null), default));
        Assert.IsType<NoContentResult>(await controller.QuestionState("s1", new InternalController.QuestionStateBody(false, "ignored"), default));

        Assert.Equal(3, world.Store.QuestionDialog.Count);
        var (_, open, title) = world.Store.QuestionDialog[0];
        Assert.True(open);
        Assert.StartsWith("Deploy with ", title);
        Assert.DoesNotContain("tok-0123456789abcdef", title);
        Assert.DoesNotContain("\n", title);
        Assert.True(title!.Length <= InternalController.MaxQuestionTitle);
        Assert.EndsWith("x…", title);
        Assert.Equal(("s1", true, ""), world.Store.QuestionDialog[1]);
        Assert.Equal(("s1", false, null), world.Store.QuestionDialog[2]);
        Assert.Empty(world.Store.QuestionPending);
        Assert.Empty(world.Notifier.Events);
    }

    [Fact]
    public async Task QuestionState_IsOneLineOfPlainText()
    {
        var world = new NotifyWorld(AgentKind.Codex);
        await world.Controller().QuestionState("s1", new InternalController.QuestionStateBody(true, "Pick\u001b[31m one\tof\r\n\u0007these?\u0000"), default);
        Assert.Equal(("s1", true, "Pick[31m one of these?"), world.Store.QuestionDialog.Single());
    }

    // A session's own valid token does not reach another session's state.
    [Fact]
    public async Task QuestionState_RefusesATokenForAnotherSession()
    {
        var world = new NotifyWorld(AgentKind.Codex);
        var result = await world.Controller("token-s1").QuestionState("s2", new InternalController.QuestionStateBody(true, "Which?"), default);
        Assert.IsType<UnauthorizedResult>(result);
        Assert.Empty(world.Store.QuestionDialog);
    }

    [Fact]
    public async Task QuestionState_RefusesAnotherSessionsToken()
    {
        var world = new NotifyWorld(AgentKind.Codex);
        var result = await world.Controller("wrong").QuestionState("s1", new InternalController.QuestionStateBody(true, "Which?"), default);
        Assert.IsType<UnauthorizedResult>(result);
        Assert.Empty(world.Store.QuestionDialog);
    }

    // A terminal that attaches clears questionPending (TerminalProxy); the dialog it shows stays open.
    [Fact]
    public async Task TurnStarted_LeavesTheDialogToTheSessionAgent()
    {
        var world = new NotifyWorld(AgentKind.Codex);
        await world.Controller().TurnStarted("s1", default);
        Assert.Empty(world.Store.QuestionDialog);
    }

    [Theory]
    [InlineData("Succeeded")]
    [InlineData("Failed")]
    public async Task Status_AnEndedSessionHasNoOpenDialog(string status)
    {
        var world = new NotifyWorld(AgentKind.Codex);
        await world.Controller().Status("s1", new InternalController.StatusBody(status), default);
        Assert.Equal(("s1", false, null), Assert.Single(world.Store.QuestionDialog));
    }

    private sealed class NotifyWorld
    {
        public NotifyWorld(AgentKind agent)
        {
            Store = new RecordingStore(new SessionRecord
            {
                Id = "s1", Owner = "alice", Title = "Interactive task", Agent = agent,
                Mode = SessionMode.Interactive, AgentSessionId = "agent-s1", CallbackToken = "token-s1"
            });
            Sessions.Clear = id => Store.SetQuestionPendingAsync(id, false);
        }

        public RecordingStore Store { get; }
        public RecordingNotifier Notifier { get; } = new();
        public MaskingSessions Sessions { get; } = new();

        public InternalController Controller(string? token = null)
        {
            var controller = new InternalController(Store, [Notifier], Sessions, null!, [], [], null!, null!)
            {
                ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
            };
            controller.Request.Headers["X-Agent-Token"] = token ?? "token-s1";
            return controller;
        }
    }

    /// <summary>Masks with one secret the session holds; the real lookup reads the session's copies.</summary>
    private sealed class MaskingSessions : AgentHub.Api.Services.ISessionService
    {
        public List<string> Masked { get; } = [];

        public Task<string> MaskSessionSecretsAsync(string sessionId, string text, CancellationToken ct = default)
        {
            Masked.Add(sessionId);
            return Task.FromResult(AgentHub.Api.Services.SecretMask.Apply(text,
                [new("DEPLOY_TOKEN", System.Text.Encoding.UTF8.GetBytes("tok-0123456789abcdef"))]));
        }

        public Task StoreCredentialsAsync(string owner, UserCredentials creds, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<CredentialStatus> GetCredentialStatusAsync(string owner, CancellationToken ct = default) => throw new NotSupportedException();
        public Task StoreProviderCredentialsAsync(string owner, AgentKind agent, string json, CancellationToken ct = default) => throw new NotSupportedException();
        public Task DeleteProviderCredentialsAsync(string owner, AgentKind agent, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo> CreateSessionAsync(string owner, CreateSessionRequest req, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo> DuplicateSessionAsync(string owner, string id, DuplicateSessionRequest request, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo> ResumeSessionAsync(string owner, string id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo> PauseSessionAsync(string owner, string id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo> UpdateSessionAsync(string owner, string id, UpdateSessionRequest req, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<IReadOnlyList<SessionInfo>> ListSessionsAsync(string owner, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<SessionInfo?> GetSessionAsync(string owner, string id, CancellationToken ct = default) => throw new NotSupportedException();
        // The real one asks for open requests first (SessionQuestionFlag); there are none here.
        public Func<string, Task>? Clear { get; set; }
        public Task ClearQuestionAsync(string owner, string id, CancellationToken ct = default) => Clear!(id);
        public Task<string?> GetTranscriptAsync(string owner, string id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<string?> MintArtifactUploadUrlAsync(string sessionId, string token, string name, CancellationToken ct = default) => throw new NotSupportedException();
        public Task DeleteSessionAsync(string owner, string id, CancellationToken ct = default) => throw new NotSupportedException();
    }

    private sealed class RecordingNotifier : INotifier
    {
        public List<(SessionRecord Session, string Event, string Message)> Events { get; } = [];

        public Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default)
        {
            Events.Add((s, eventType, message));
            return Task.CompletedTask;
        }
    }

    private sealed class RecordingStore(SessionRecord record) : ISessionStore
    {
        public List<(string Id, bool Pending)> QuestionPending { get; } = [];

        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task UpsertAsync(SessionRecord r, CancellationToken ct = default) => Task.CompletedTask;
        public Task<SessionRecord?> GetAsync(string owner, string id, CancellationToken ct = default) =>
            Task.FromResult(record.Owner == owner && record.Id == id ? record : null);
        public Task<SessionRecord?> GetByIdAsync(string id, CancellationToken ct = default) =>
            Task.FromResult(record.Id == id ? record : null);
        public Task<SessionRecord?> GetByCallbackTokenAsync(string token, CancellationToken ct = default) =>
            Task.FromResult(record.CallbackToken == token ? record : null);
        public Task<IReadOnlyList<SessionRecord>> ListAsync(string owner, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<SessionRecord>>([record]);
        public Task UpdateStatusAsync(string id, string status, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetQuestionPendingAsync(string id, bool pending, CancellationToken ct = default)
        {
            QuestionPending.Add((id, pending));
            return Task.CompletedTask;
        }
        public List<(string Id, bool Open, string? Title)> QuestionDialog { get; } = [];
        public Task SetQuestionDialogAsync(string id, bool open, string? title, CancellationToken ct = default)
        {
            QuestionDialog.Add((id, open, title));
            return Task.CompletedTask;
        }
        public Task SetScrollbackAsync(string id, string text, CancellationToken ct = default) => Task.CompletedTask;
        public Task<string?> GetScrollbackAsync(string id, CancellationToken ct = default) => Task.FromResult<string?>(null);
        public Task DeleteAsync(string id, CancellationToken ct = default) => Task.CompletedTask;
    }
}
