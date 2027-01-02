using System.Collections.Concurrent;
using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Ee.Slack;
using AgentHub.Api.Models;
using AgentHub.Api.Permissions;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// Decision requests in the chat relays (#613): the real Telegram router and Slack Socket Mode
/// handler, the real relays and <see cref="DecisionRequestService"/> on Postgres, real sharing
/// roles, and recording stand-ins for the Bot API and the Slack Web API. A request is posted with
/// its options as buttons, answered once in any place, and then closed in every place.
/// </summary>
public class DecisionRelayPostgresTests
{
    private const string TelegramChat = "5";
    private const string SlackChannel = "C0CHANNEL";
    private const string ThreadTs = "1700000000.000100";

    private static readonly DecisionRequestBody Deploy = new("Deploy release 2.4 now?", ["Deploy now", "Wait until Monday"], true,
        "All tests pass.\nThe migration cannot be rolled back.", "high", 60);

    [PostgreSqlFact]
    public async Task ARequestIsPostedToBothRelays_WithItsOptionsAsButtons()
    {
        await using var rig = await Rig.CreateAsync();
        var request = await rig.AskAsync(Deploy);

        var sent = Assert.Single(rig.Telegram.Calls, c => c.Method == "sendMessage");
        Assert.Contains("Decision needed: Deploy release 2.4 now?", sent.Text);
        Assert.Contains("The migration cannot be rolled back.", sent.Text);
        Assert.Contains(TelegramDecisionRelay.ReplyHint, sent.Text);
        Assert.Contains($"\"callback_data\":\"dec:1:{request.Id}\"", sent.Body);

        var posted = Assert.Single(rig.Slack.Posts, p => p.Method == "chat.postMessage");
        Assert.Equal(ThreadTs, posted.Thread);
        Assert.Contains($"dec:0:{request.Id}", posted.Body);
        Assert.Contains($"dec:text:{request.Id}", posted.Body);

        var stored = await rig.Requests.GetAsync(request.Id);
        Assert.Equal(["telegram", "slack"], stored!.Prompts.Select(p => p.Platform).Order().Reverse());
        // The generic notifiers get their own event type; Telegram's and Slack's ignore it, so
        // nothing is posted twice and no reply routing points at the terminal.
        Assert.Equal(DecisionRequestService.EventType, Assert.Single(rig.Notifier.Events).Event);
    }

    [PostgreSqlFact]
    public async Task RelaysPostAndCloseWithThePreparedTexts()
    {
        const string value = "example-value-0123456789";
        await using var rig = await Rig.CreateAsync();
        rig.Texts.Value = value;
        await rig.Db.ExecuteAsync($"UPDATE sessions SET title = 'Deploy {value}' WHERE id = 's1'");
        var request = await rig.AskAsync(new($"Use {value}?", [$"Yes, {value}", "No"], true, $"Because {value}", null, null));
        var prompt = (await rig.Requests.GetAsync(request.Id))!.Prompts.Single(p => p.Platform == "telegram").MessageRef;
        await rig.TelegramAsync(new { update_id = 1, message = new { message_id = 9, text = $"Rather {value}2", from = new { id = 5 }, chat = new { id = 5, type = "private" },
            reply_to_message = new { message_id = long.Parse(prompt), text = "x" } } });

        Assert.Equal($"Rather {value}2", (await rig.Requests.GetAsync(request.Id))!.Answer);
        Assert.Contains("Rather [secret:TOKEN]2", Assert.Single(rig.Telegram.Calls, c => c.Method == "editMessageText").Text);
        Assert.Contains("Rather [secret:TOKEN]2", Assert.Single(rig.Slack.Posts, p => p.Method == "chat.update").Text);
        Assert.All(rig.Telegram.Calls, c => Assert.DoesNotContain("example-value", c.Body));
        Assert.All(rig.Slack.Posts, p => Assert.DoesNotContain("example-value", p.Body + p.Text));
    }

    [PostgreSqlFact]
    public async Task AnOlderRowAsksInSlacksWindowWithThePreparedText()
    {
        const string value = "example-value-0123456789";
        await using var rig = await Rig.CreateAsync();
        var request = await rig.AskAsync(new("Which?", null, true, null, null, null));
        await rig.Db.ExecuteAsync($"UPDATE decision_requests SET question = 'Use {value}?', prepared = FALSE, session_title = NULL");
        rig.Texts.Value = value;
        await rig.SlackClickAsync("U_ALICE", $"dec:text:{request.Id}", trigger: "trigger-1");
        Assert.Contains("Use [secret:TOKEN]?", Assert.Single(rig.Slack.Posts, p => p.Method == "views.open").Body);
        Assert.Equal("Use [secret:TOKEN]?", (await rig.Requests.GetAsync(request.Id))!.Question);
    }

    [PostgreSqlFact]
    public async Task ATelegramButtonAnswers_AndClosesTheSlackCopyToo()
    {
        await using var rig = await Rig.CreateAsync();
        var request = await rig.AskAsync(Deploy);
        var telegramMessage = (await rig.Requests.GetAsync(request.Id))!.Prompts.Single(p => p.Platform == "telegram").MessageRef;

        await rig.TelegramAsync(new { update_id = 1, callback_query = new
        {
            id = "cb1", data = $"dec:1:{request.Id}", from = new { id = 1, username = "alice_tg" },
            message = new { message_id = long.Parse(telegramMessage), chat = new { id = 5, type = "private" } }
        } });

        var closed = (await rig.Requests.GetAsync(request.Id))!;
        Assert.Equal(("answered", "Wait until Monday", 1, "alice", "telegram"),
            (closed.Status, closed.Answer, closed.AnswerOption, closed.AnsweredBy, closed.AnsweredVia));
        var edit = Assert.Single(rig.Telegram.Calls, c => c.Method == "editMessageText");
        Assert.Contains("Decided: Wait until Monday — by alice via Telegram", edit.Text);
        Assert.DoesNotContain("reply_markup", edit.Body);
        var update = Assert.Single(rig.Slack.Posts, p => p.Method == "chat.update");
        Assert.Contains("Decided: Wait until Monday — by alice via Telegram", update.Text);
        Assert.Contains("\"blocks\":[]", update.Body);
        Assert.Contains(rig.Telegram.Calls, c => c.Method == "answerCallbackQuery" && c.Body.Contains("Sent: Wait until Monday"));
    }

    [PostgreSqlFact]
    public async Task TelegramApprovalButtonsFollowTheSharingPolicy()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.Permissions.CreateAsync(new PermissionRequest { Id = "req1", SessionId = "s1", Owner = "alice", Tool = "mcp__docs__search" });
        await rig.Db.Shares.SetMcpPolicyAsync("alice", "s1", ["docs"], []);

        await rig.TelegramAsync(new { update_id = 3, callback_query = new
        {
            id = "cb", data = PermissionAction.Id("allowAlways", "req1"), from = new { id = 1, is_bot = false },
            message = new { message_id = 901, chat = new { id = 5, type = "private" } }
        } });

        Assert.Equal("deny", await rig.Permissions.GetDecisionAsync("req1"));
        Assert.False(await rig.Permissions.IsAlwaysAllowedAsync("s1", "mcp__docs__search"));
        var edit = Assert.Single(rig.Telegram.Calls, c => c.Method == "editMessageText");
        Assert.Contains("Denied — mcp__docs__search", edit.Text);
        Assert.DoesNotContain("ask again", edit.Text);
    }

    [PostgreSqlFact]
    public async Task AReplyToTheTelegramPromptIsATypedAnswer_NotTerminalInput()
    {
        await using var rig = await Rig.CreateAsync();
        var request = await rig.AskAsync(Deploy);
        var prompt = (await rig.Requests.GetAsync(request.Id))!.Prompts.Single(p => p.Platform == "telegram").MessageRef;

        await rig.TelegramAsync(new { update_id = 2, message = new
        {
            message_id = 900, chat = new { id = 5, type = "private" }, from = new { id = 1, is_bot = false },
            text = "Deploy only the API today", reply_to_message = new { message_id = long.Parse(prompt) }
        } });

        var closed = (await rig.Requests.GetAsync(request.Id))!;
        Assert.Equal(("Deploy only the API today", null, "telegram"), (closed.Answer, closed.AnswerOption, closed.AnsweredVia));
        Assert.Contains(rig.Telegram.Calls, c => c.Method == "sendMessage"
            && c.Text.Contains("Sent: Deploy only the API today\n❓ Deploy release 2.4 now?"));
        Assert.Empty(rig.Pods.Confirmed);
    }

    [PostgreSqlFact]
    public async Task ASlackViewerIsRefused_AndACollaboratorAnswers()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.Db.Shares.UpsertDirectAsync("alice", "s1", "vic", ShareRole.Viewer);
        await rig.Db.Shares.UpsertDirectAsync("alice", "s1", "bob", ShareRole.Collaborator);
        var request = await rig.AskAsync(Deploy);

        await rig.SlackClickAsync("U_VIC", $"dec:0:{request.Id}");
        await rig.SlackClickAsync("U_MALLORY", $"dec:0:{request.Id}");
        Assert.Equal(DecisionRequest.Pending, (await rig.Requests.GetAsync(request.Id))!.Status);
        Assert.Equal(2, rig.Slack.Ephemerals.Count);
        Assert.DoesNotContain(rig.Slack.Posts, p => p.Method == "chat.update");

        await rig.SlackClickAsync("U_BOB", $"dec:0:{request.Id}");
        var closed = (await rig.Requests.GetAsync(request.Id))!;
        Assert.Equal(("Deploy now", "bob", "slack"), (closed.Answer, closed.AnsweredBy, closed.AnsweredVia));
        Assert.Contains(rig.Telegram.Calls, c => c.Method == "editMessageText" && c.Text.Contains("by bob via Slack"));
    }

    [PostgreSqlFact]
    public async Task SlacksTypeAnAnswerOpensAModal_WhoseSubmissionAnswers()
    {
        await using var rig = await Rig.CreateAsync();
        var request = await rig.AskAsync(Deploy);

        await rig.SlackClickAsync("U_ALICE", $"dec:text:{request.Id}", trigger: "trigger-1");
        var open = Assert.Single(rig.Slack.Posts, p => p.Method == "views.open");
        Assert.Contains("\"trigger_id\":\"trigger-1\"", open.Body);
        Assert.Contains($"\"private_metadata\":\"{request.Id}\"", open.Body);

        await rig.Db.ExecuteAsync("UPDATE decision_requests SET relay_prompts='[]'::jsonb");
        Task Submit(string sender) => rig.SlackEnvelopeAsync(new
        {
            type = "interactive", envelope_id = "e3",
            payload = new
            {
                type = "view_submission", user = new { id = sender },
                view = new
                {
                    callback_id = SlackDecisionRelay.TextModalCallback, private_metadata = request.Id,
                    state = new { values = new { answer = new { text = new { type = "plain_text_input", value = "Ship the API only" } } } }
                }
            }
        });
        await Submit("U_MALLORY");
        Assert.Equal(DecisionRequest.Pending, (await rig.Requests.GetAsync(request.Id))!.Status);
        Assert.Contains(rig.Slack.Posts, p => p.Method == "chat.postMessage" && p.Body.Contains("U_MALLORY"));
        await Submit("U_ALICE");
        var closed = (await rig.Requests.GetAsync(request.Id))!;
        Assert.Equal(("Ship the API only", "alice", "slack"), (closed.Answer, closed.AnsweredBy, closed.AnsweredVia));
    }

    [PostgreSqlFact]
    public async Task AReplyInTheSessionThreadStaysInputForTheAgent_WhateverIsOpen()
    {
        await using var rig = await Rig.CreateAsync();
        var gate = await rig.AskAsync(Deploy with { AllowText = false });
        var open = await rig.AskAsync(new("Which region?", ["eu", "us"], null, null, null, null));
        var posts = rig.Slack.Posts.Where(p => p.Method == "chat.postMessage").ToList();
        Assert.DoesNotContain(posts, p => p.Body.Contains(SlackDecisionRelay.ReplyHint));
        Assert.Contains(SlackDecisionRelay.ButtonHint, Assert.Single(posts, p => p.Body.Contains($"dec:text:{open.Id}")).Body);

        await rig.SlackReplyAsync("U_ALICE", "show me the logs");
        Assert.Single(rig.Pods.Confirmed);
        foreach (var id in new[] { gate.Id, open.Id })
            Assert.Equal(DecisionRequest.Pending, (await rig.Requests.GetAsync(id))!.Status);

        await rig.Decisions.AnswerAsync("alice", open.Id, new DecisionAnswerBody(0, null), "web");
        await rig.SlackReplyAsync("U_ALICE", "and now?");
        Assert.Equal(2, rig.Pods.Confirmed.Count);
        Assert.Empty(rig.Slack.Ephemerals);
    }

    [PostgreSqlFact]
    public async Task AReplyInAPromptsOwnThreadAnswersThatPrompt_AndOnlyFromSomeoneWhoMay()
    {
        await using var rig = await Rig.CreateAsync(sessionThread: false);
        await rig.Db.Shares.UpsertDirectAsync("alice", "s1", "vic", ShareRole.Viewer);
        await rig.Db.Shares.UpsertDirectAsync("alice", "s1", "bob", ShareRole.Collaborator);
        var gate = await rig.AskAsync(Deploy with { AllowText = false });
        var region = await rig.AskAsync(new("Which region?", ["eu", "us"], null, null, null, null));
        var size = await rig.AskAsync(new("Which size?", ["s", "m"], null, null, null, null));
        var posted = Assert.Single(rig.Slack.Posts, p => p.Method == "chat.postMessage" && p.Body.Contains($"dec:text:{region.Id}"));
        Assert.Null(posted.Thread);
        Assert.Contains(SlackDecisionRelay.ReplyHint, posted.Body);
        async Task<string> Ts(DecisionRequest r) => (await rig.Requests.GetAsync(r.Id))!.Prompts.Single(p => p.Platform == "slack").MessageRef;
        async Task<DecisionRequest> Now(DecisionRequest r) => (await rig.Requests.GetAsync(r.Id))!;

        foreach (var user in new[] { "U_VIC", "U_MALLORY" }) await rig.SlackReplyAsync(user, "us", threadTs: await Ts(region));
        Assert.Equal(DecisionRequest.Pending, (await Now(region)).Status);

        // The strict gate says so; the text answers neither it nor the others.
        await rig.SlackReplyAsync("U_BOB", "maybe later", threadTs: await Ts(gate));
        Assert.Contains("only the listed options", rig.Slack.Ephemerals[^1].Text);
        Assert.All(new[] { await Now(gate), await Now(region), await Now(size) }, r => Assert.Equal(DecisionRequest.Pending, r.Status));

        await rig.SlackReplyAsync("U_BOB", "eu, if load &lt; 50% &amp; Kim agrees", threadTs: await Ts(region));
        var closed = await Now(region);
        Assert.Equal(("eu, if load < 50% & Kim agrees", null, "bob", "slack"), (closed.Answer, closed.AnswerOption, closed.AnsweredBy, closed.AnsweredVia));
        Assert.Contains(rig.Telegram.Calls, c => c.Method == "editMessageText"
            && c.Text.Contains("Answered in their own words: eu, if load < 50% & Kim agrees — by bob via Slack"));
        Assert.All(new[] { await Now(gate), await Now(size) }, r => Assert.Equal(DecisionRequest.Pending, r.Status));

        // Late: said clearly, changes nothing, and never reaches the agent.
        await rig.SlackReplyAsync("U_BOB", "make it us", threadTs: await Ts(region));
        Assert.Contains("already answered", rig.Slack.Ephemerals[^1].Text);
        Assert.Equal(closed.Answer, (await Now(region)).Answer);
        Assert.Empty(rig.Pods.Confirmed);
    }

    [PostgreSqlFact]
    public async Task AnAnswerInTheWebApp_ClosesEveryRelayCopy_AndALateClickIsTold()
    {
        await using var rig = await Rig.CreateAsync();
        var request = await rig.AskAsync(Deploy);
        await rig.Decisions.AnswerAsync("alice", request.Id, new DecisionAnswerBody(0, null), "web");

        Assert.Contains(rig.Telegram.Calls, c => c.Method == "editMessageText" && c.Text.Contains("by alice via the web app"));
        Assert.Contains(rig.Slack.Posts, p => p.Method == "chat.update" && p.Text!.Contains("by alice via the web app"));

        await rig.SlackClickAsync("U_ALICE", $"dec:1:{request.Id}");
        Assert.Contains("already answered", Assert.Single(rig.Slack.Ephemerals).Text);
        Assert.Equal("Deploy now", (await rig.Requests.GetAsync(request.Id))!.Answer);
    }

    [PostgreSqlFact]
    public async Task AWithdrawnOrExpiredRequestIsClosedInTheRelays()
    {
        await using var rig = await Rig.CreateAsync();
        var request = await rig.AskAsync(Deploy);
        await rig.Decisions.CancelAsync((await rig.Db.Sessions.GetByIdAsync("s1"))!, request.Id);
        Assert.Contains(rig.Telegram.Calls, c => c.Method == "editMessageText" && c.Text.Contains("Withdrawn by the agent"));
        Assert.Contains(rig.Slack.Posts, p => p.Method == "chat.update" && p.Text!.Contains("Withdrawn by the agent"));
    }

    [Theory]
    [InlineData("dec:0:abc", 0, "abc")]
    [InlineData("dec:9:abc", 9, "abc")]
    [InlineData("dec:text:abc", null, "abc")]
    public void DecisionActions_Parse(string value, int? option, string id)
    {
        Assert.True(DecisionAction.TryParse(value, out var parsed, out var parsedId));
        Assert.Equal((option, id), (parsed, parsedId));
    }

    [Theory]
    [InlineData("dec:10:abc")]
    [InlineData("dec:-1:abc")]
    [InlineData("dec: 1:abc")]
    [InlineData("dec:1:")]
    [InlineData("perm:allow:abc")]
    [InlineData("dec:1:abc:extra")]
    public void CraftedDecisionActions_AreRefused(string value) => Assert.False(DecisionAction.TryParse(value, out _, out _));

    [PostgreSqlFact]
    public async Task DecisionUpdatesFollowCurrentSettings()
    {
        await using var rig = await Rig.CreateAsync();
        var request = await rig.AskAsync(Deploy);
        var users = new UserDirectory(rig.Db.Configuration);
        await users.SetSlackPrefsAsync("alice", false, SlackChannel);
        await users.SetTelegramEnabledAsync("alice", false);
        await rig.Decisions.AnswerAsync("alice", request.Id, new DecisionAnswerBody(0, null), "web");
        Assert.DoesNotContain(rig.Telegram.Calls, c => c.Method == "editMessageText");
        Assert.DoesNotContain(rig.Slack.Posts, c => c.Method == "chat.update");
    }

    [PostgreSqlFact]
    public async Task TelegramButtonTargets()
    {
        await using var rig = await Rig.CreateAsync();
        var users = new UserDirectory(rig.Db.Configuration);
        var writer = new PermissionStore(rig.Db.Configuration);
        foreach (var scenario in new[] { "clear", "move", "off", "closed", "channel", "message", "platform", "early", "partial", "legacy", "topic", "current" })
        {
            await users.SetTelegramEnabledAsync("alice", true);
            var topic = scenario == "topic";
            var chat = topic ? "-55" : TelegramChat;
            await users.SetTelegramLinkAsync("alice", chat, topic);
            await writer.CreateAsync(new PermissionRequest { Id = scenario, SessionId = "s1", Owner = "alice", Tool = scenario });
            if (scenario != "early")
                await writer.SetPromptMessageAsync(scenario, scenario == "platform" ? "slack" : "telegram",
                    scenario == "channel" ? "6" : chat, scenario == "message" ? "902" : "901");
            if (scenario == "partial")
                await rig.Db.ExecuteAsync("UPDATE permission_requests SET message_ts=NULL WHERE id='partial'");
            if (scenario == "legacy")
                await rig.Db.ExecuteAsync("UPDATE permission_requests SET channel=NULL WHERE id='legacy'");
            if (scenario == "closed") await writer.ResolveAsync(scenario, "deny");
            if (scenario is "clear" or "closed") await users.ClearTelegramLinkAsync("alice");
            if (scenario == "move") await users.SetTelegramLinkAsync("bob", chat, false);
            if (scenario == "off") await users.SetTelegramEnabledAsync("alice", false);
            int before = rig.Telegram.Calls.Count;
            await rig.TelegramAsync(new { update_id = 1, callback_query = new
            {
                id = "cb", data = PermissionAction.Id("allowAlways", scenario), from = new { id = 5 },
                message = new { message_id = 901, chat = new { id = long.Parse(chat), type = topic ? "supergroup" : "private" } }
            } });
            bool current = scenario is "early" or "partial" or "legacy" or "topic" or "current";
            Assert.Equal(current ? "allowAlways" : scenario == "closed" ? "deny" : null, await writer.GetDecisionAsync(scenario));
            Assert.Equal(current, await writer.IsAlwaysAllowedAsync("s1", scenario));
            if (!current) Assert.Equal("This button is no longer valid", Assert.Single(rig.Telegram.Calls.Skip(before)).Text);
        }
    }

    [PostgreSqlFact]
    public async Task DecisionButtonsFollowChatSettings()
    {
        await using var rig = await Rig.CreateAsync();
        var request = await rig.AskAsync(Deploy);
        var users = new UserDirectory(rig.Db.Configuration);
        await users.SetTelegramEnabledAsync("alice", false);
        await users.SetSlackPrefsAsync("alice", false, SlackChannel);
        await rig.TelegramAsync(new { update_id = 1, callback_query = new
        {
            id = "cb", data = DecisionAction.Option(0, request.Id), from = new { id = 5 },
            message = new { message_id = 101, chat = new { id = 5, type = "private" } }
        } });
        Assert.Equal(DecisionRequest.Pending, (await rig.Requests.GetAsync(request.Id))!.Status);
        Assert.Equal("This button is no longer valid", rig.Telegram.Calls.Last().Text);
        await rig.SlackClickAsync("U_ALICE", DecisionAction.Option(0, request.Id));
        Assert.Equal("alice", (await rig.Requests.GetAsync(request.Id))!.AnsweredBy);
        Assert.DoesNotContain(rig.Slack.Posts, p => p.Method == "chat.update");
    }

    [PostgreSqlFact]
    public async Task ChatSettingsCanBeReadAgain()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.Permissions.CreateAsync(new PermissionRequest { Id = "check", SessionId = "s1", Owner = "alice", Tool = "Test" });
        await rig.Db.ExecuteAsync("ALTER TABLE app_users RENAME TO saved_users");
        await rig.TelegramAsync(new { update_id = 1, callback_query = new
        {
            id = "cb", data = PermissionAction.Id("allowAlways", "check"), from = new { id = 5 },
            message = new { message_id = 101, chat = new { id = 5, type = "private" } }
        } });
        await rig.SlackClickAsync("U_ALICE", PermissionAction.Id("allowAlways", "check"));
        await rig.Db.ExecuteAsync("ALTER TABLE saved_users RENAME TO app_users");
        Assert.Contains("try again", Assert.Single(rig.Telegram.Calls).Text);
        Assert.Contains("try again", Assert.Single(rig.Slack.Ephemerals).Text);
        Assert.Null(await rig.Permissions.ResolveAsync("check", "allowAlways", "s1", owner: "bob"));
        Assert.Null(await rig.Permissions.GetDecisionAsync("check"));
        Assert.False(await rig.Permissions.IsAlwaysAllowedAsync("s1", "Test"));
    }

    [PostgreSqlFact]
    public async Task SlackButtonTargets()
    {
        await using var rig = await Rig.CreateAsync();
        await rig.Permissions.CreateAsync(new PermissionRequest { Id = "req", SessionId = "s1", Owner = "alice", Tool = "Test" });
        await rig.Permissions.SetPromptMessageAsync("req", "slack", SlackChannel, "1700000099.000001");
        var action = PermissionAction.Id("allowAlways", "req");
        await rig.Db.Shares.UpsertDirectAsync("alice", "s1", "bob", ShareRole.Collaborator);
        await rig.Db.Shares.DeleteDirectAsync("alice", "s1", "bob");
        await rig.SlackClickAsync("U_BOB", action);
        await rig.SlackClickAsync("U_ALICE", action, timestamp: "1700000099.000002");
        Assert.Null(await rig.Permissions.GetDecisionAsync("req"));
        Assert.False(await rig.Permissions.IsAlwaysAllowedAsync("s1", "Test"));
        var users = new UserDirectory(rig.Db.Configuration);
        foreach (var target in new[] { "COTHER", "#alerts", "off" })
        {
            await users.SetSlackPrefsAsync("alice", target != "off", target);
            await rig.Permissions.CreateAsync(new PermissionRequest { Id = target, SessionId = "s1", Owner = "alice", Tool = "Test" });
            await rig.Permissions.SetPromptMessageAsync(target, "slack", SlackChannel, "1700000099.000001");
            await rig.SlackClickAsync("U_ALICE", PermissionAction.Id("allow", target));
            Assert.Equal("allow", await rig.Permissions.GetDecisionAsync(target));
        }
        Assert.DoesNotContain(rig.Slack.Posts, p => p.Method == "chat.update");
    }

    [PostgreSqlFact]
    public async Task DecisionPromptCopies()
    {
        await using var rig = await Rig.CreateAsync();
        var first = await rig.AskAsync(Deploy);
        await rig.Requests.AddPromptAsync(first.Id, new DecisionPrompt("telegram", TelegramChat, "950"));
        Task Press(int message) => rig.TelegramAsync(new { update_id = 1, callback_query = new
        {
            id = "cb", data = DecisionAction.Option(0, first.Id), from = new { id = 5 },
            message = new { message_id = message, chat = new { id = 5, type = "private" } }
        } });
        await Press(949);
        Assert.Equal(DecisionRequest.Pending, (await rig.Requests.GetAsync(first.Id))!.Status);
        await Press(950);
        Assert.Equal("alice", (await rig.Requests.GetAsync(first.Id))!.AnsweredBy);

        var second = await rig.AskAsync(Deploy);
        await rig.Requests.AddPromptAsync(second.Id, new DecisionPrompt("slack", SlackChannel, "1700000099.000099"));
        await rig.SlackClickAsync("U_ALICE", DecisionAction.Option(0, second.Id), timestamp: "1700000099.000098");
        Assert.Equal(DecisionRequest.Pending, (await rig.Requests.GetAsync(second.Id))!.Status);
        await rig.SlackClickAsync("U_ALICE", DecisionAction.Option(0, second.Id), timestamp: "1700000099.000099");
        Assert.Equal("alice", (await rig.Requests.GetAsync(second.Id))!.AnsweredBy);
    }

    [PostgreSqlTheory]
    [InlineData("#alerts", "C012345")]
    [InlineData("U_ALICE", "D012345")]
    [InlineData("C012345", "C012345")]
    [InlineData("G012345", "G012345")]
    [InlineData("D012345", "D012345")]
    public async Task SlackPromptDestinations(string target, string conversation)
    {
        await using var rig = await Rig.CreateAsync();
        await new UserDirectory(rig.Db.Configuration).SetSlackPrefsAsync("alice", true, target);
        await rig.Db.Shares.UpsertDirectAsync("alice", "s1", "bob", ShareRole.Collaborator);
        var req = new PermissionRequest { Id = "command", SessionId = "s1", Owner = "alice", Tool = "Test" };
        await rig.Permissions.CreateAsync(req);
        Assert.True(await rig.Approvals.PostAsync(req));
        var stored = (await rig.Permissions.GetAsync(req.Id))!;
        Assert.Equal(target, stored.Channel);
        var question = await rig.AskAsync(Deploy);
        var prompt = Assert.Single((await rig.Requests.GetAsync(question.Id))!.Prompts, p => p.Platform == "slack");
        Assert.Equal(target, prompt.Channel);
        await rig.Db.Shares.DeleteDirectAsync("alice", "s1", "bob");

        async Task Press(string sender, string channel, string suffix = "")
        {
            await rig.SlackClickAsync(sender, PermissionAction.Id("allow", req.Id), timestamp: stored.MessageTs + suffix, channel: channel);
            await rig.SlackClickAsync(sender, DecisionAction.Option(0, question.Id), timestamp: prompt.MessageRef + suffix, channel: channel);
        }
        await Press("U_BOB", conversation);
        await Press("U_ALICE", conversation, "9");
        if (target == conversation) await Press("U_ALICE", "COTHER");
        Assert.Null(await rig.Permissions.GetDecisionAsync(req.Id));
        Assert.Equal(DecisionRequest.Pending, (await rig.Requests.GetAsync(question.Id))!.Status);
        await Press("U_ALICE", conversation);
        Assert.Equal("allow", await rig.Permissions.GetDecisionAsync(req.Id));
        Assert.Equal("alice", (await rig.Requests.GetAsync(question.Id))!.AnsweredBy);
    }

    private sealed class Rig : IAsyncDisposable
    {
        public required PostgresSharingDatabase Db { get; init; }
        public required PermissionStore Permissions { get; init; }
        public required PostgresDecisionRequestStore Requests { get; init; }
        public required DecisionRequestService Decisions { get; init; }
        public required SecretRequestFlowTests.Sessions Texts { get; init; }
        public required RecordingTelegram Telegram { get; init; }
        public required SlackThreadSenderPostgresTests.StandInSlack Slack { get; init; }
        public required SlackThreadSenderPostgresTests.RecordingPods Pods { get; init; }
        public required SecretRequestFlowTests.Notifier Notifier { get; init; }
        public required TelegramUpdateService TelegramService { get; init; }
        public required SlackPermissionNotifier Approvals { get; init; }
        public required SlackSocketModeService SlackService { get; init; }

        public static async Task<Rig> CreateAsync(bool sessionThread = true)
        {
            var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
            await db.AddSessionAsync("alice", "s1");
            foreach (var owner in new[] { "alice", "bob", "vic", "mallory" }) await db.AddUserAsync(owner);
            var cfg = db.Configuration;
            var users = new UserDirectory(cfg);
            await users.SetTelegramLinkAsync("alice", TelegramChat, false);
            await users.SetSlackPrefsAsync("alice", true, SlackChannel);
            var bindings = new ChatBindingStore(cfg);
            await bindings.InitializeAsync();
            var threads = new SlackThreadStore(cfg);
            await threads.InitializeAsync();
            if (sessionThread) await threads.UpsertAsync(new SlackThread("s1", "alice", SlackChannel, ThreadTs));
            var permissions = new PermissionStore(cfg, new ApprovalSharingPolicy(db.Shares, db.Sessions));
            await permissions.InitializeAsync();
            var codes = new ChatLinkCodeStore(cfg);
            await codes.InitializeAsync();
            var requests = new PostgresDecisionRequestStore(cfg);
            await requests.InitializeAsync();

            var license = new FakeEnterpriseLicense(true);
            var access = new SessionAccessService(db.Shares, license);
            var telegram = new RecordingTelegram();
            var tgOpts = new TelegramOptions { Enabled = true, BotToken = "stand-in" };
            var tg = new TelegramClient(new Factory(telegram), tgOpts, NullLogger<TelegramClient>.Instance);
            var slack = new SlackThreadSenderPostgresTests.StandInSlack(new Dictionary<string, string?>
            {
                ["U_ALICE"] = "alice@example.test", ["U_BOB"] = "bob@example.test", ["U_VIC"] = "vic@example.test",
                ["U_MALLORY"] = "mallory@example.test"
            });
            var slackOpts = new SlackOptions { Enabled = true, BotToken = "xoxb-test", AppToken = "xapp-test" };
            var slackClient = new SlackClient(new Factory(slack), slackOpts, NullLogger<SlackClient>.Instance);

            var notifier = new SecretRequestFlowTests.Notifier();
            var texts = new SecretRequestFlowTests.Sessions();
            var observers = new IDecisionObserver[]
            {
                new TelegramDecisionRelay(tgOpts, tg, bindings, users, requests, NullLogger<TelegramDecisionRelay>.Instance),
                new SlackDecisionRelay(slackOpts, license, slackClient, new SlackTargetResolver(users, slackClient, slackOpts), threads, requests, NullLogger<SlackDecisionRelay>.Instance)
            };
            var decisions = new DecisionRequestService(requests, db.Sessions, access, texts, [notifier], observers);

            var sessions = DispatchProxy.Create<ISessionService, SlackThreadSenderPostgresTests.RunningSessions>();
            ((SlackThreadSenderPostgresTests.RunningSessions)sessions).Store = db.Sessions;
            var pods = new SlackThreadSenderPostgresTests.RecordingPods();
            var empty = new ConfigurationBuilder().Build();
            var conversations = new TelegramConversationFactory(tg, bindings, users, cfg, NullLogger<TelegramConversationFactory>.Instance);
            var telegramService = new TelegramUpdateService(tgOpts, tg, bindings, codes, users, permissions, sessions, conversations,
                new ChatRepoService(null!, NullLogger<ChatRepoService>.Instance), new WorkingIndicator(), pods, empty,
                NullLogger<TelegramUpdateService>.Instance, decisions, requests);
            var slackService = new SlackSocketModeService(slackOpts, license, slackClient, threads, permissions, sessions, users,
                new ChatRepoService(null!, NullLogger<ChatRepoService>.Instance), new WorkingIndicator(), pods,
                new SlackSenderGate(slackClient, users, access), empty, NullLogger<SlackSocketModeService>.Instance, decisions, requests,
                targets: new SlackTargetResolver(users, slackClient, slackOpts));
            return new Rig
            {
                Approvals = new SlackPermissionNotifier(slackOpts, license, slackClient, new SlackTargetResolver(users, slackClient, slackOpts), permissions, threads),
                Db = db, Permissions = permissions, Requests = requests, Decisions = decisions, Texts = texts, Telegram = telegram, Slack = slack, Pods = pods,
                Notifier = notifier, TelegramService = telegramService, SlackService = slackService
            };
        }

        public async Task<DecisionRequest> AskAsync(DecisionRequestBody body) =>
            await Decisions.CreateAsync((await Db.Sessions.GetByIdAsync("s1"))!, body);

        public async Task TelegramAsync(object update)
        {
            var parsed = TelegramUpdate.Parse(JsonSerializer.Serialize(update))!;
            await (Task)typeof(TelegramUpdateService).GetMethod("DispatchAsync", BindingFlags.NonPublic | BindingFlags.Instance)!
                .Invoke(TelegramService, [parsed, CancellationToken.None])!;
        }

        public Task SlackClickAsync(string user, string actionId, string? trigger = null, string timestamp = "1700000099.000001", string channel = SlackChannel) => SlackEnvelopeAsync(new
        {
            type = "interactive", envelope_id = "e2",
            payload = new
            {
                type = "block_actions", trigger_id = trigger, user = new { id = user, username = user.ToLowerInvariant() },
                container = new { type = "message", channel_id = channel, message_ts = timestamp, thread_ts = ThreadTs },
                actions = new[] { new { action_id = actionId } }
            }
        });

        public Task SlackReplyAsync(string user, string text, string channel = SlackChannel, string threadTs = ThreadTs) => SlackEnvelopeAsync(new
        {
            type = "events_api", envelope_id = "e4",
            payload = new { @event = new { type = "message", user, text, channel, ts = "1700000200.000001", thread_ts = threadTs } }
        });

        public async Task SlackEnvelopeAsync(object envelope)
        {
            using var doc = JsonDocument.Parse(JsonSerializer.Serialize(envelope));
            await SlackService.HandleEnvelopeAsync(doc.RootElement, CancellationToken.None);
        }

        public async ValueTask DisposeAsync() => await Db.DisposeAsync();
    }

    public sealed record TelegramCall(string Method, string Body)
    {
        public string Text => JsonDocument.Parse(Body).RootElement.TryGetProperty("text", out var t) ? t.GetString() ?? "" : "";
    }

    /// <summary>The Bot API: records every call and answers each message with a new id.</summary>
    internal sealed class RecordingTelegram : HttpMessageHandler
    {
        private readonly ConcurrentQueue<TelegramCall> _calls = new();
        private int _id = 100;
        public IReadOnlyList<TelegramCall> Calls => _calls.ToList();

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var method = request.RequestUri!.Segments.Last();
            _calls.Enqueue(new TelegramCall(method, request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct)));
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent($"{{\"ok\":true,\"result\":{{\"message_id\":{Interlocked.Increment(ref _id)}}}}}",
                    Encoding.UTF8, "application/json")
            };
        }
    }

    private sealed class Factory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }
}
