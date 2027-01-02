using AgentHub.Api.Chat;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public partial class SharedTelegramTests
{
    // #1150: the result of a run may still wait when the next one begins. The copies use the same queue, so they get it too,
    // but only who may see the session at the moment it is sent.
    [PostgreSqlFact]
    public async Task AWaitingResultOfAnEarlierRunGoesToWhoeverStillHasTheShare()
    {
        var (db, slack) = await SetupSlack();
        await using var _ = db;
        await new UserDirectory(db.Configuration).SetTelegramLinkAsync("two", "22", false);
        var bot = new DecisionRelayPostgresTests.RecordingTelegram();
        var a = With(db, slack, bot);
        var completions = new ChatCompletions(db.Configuration);
        await completions.InitializeAsync();
        var session = (await db.Sessions.GetByIdAsync("s"))!;
        session.Mode = SessionMode.Scheduled;
        await completions.QueueAsync(session, a.Relay.Platform, "The first answer.", Ct);
        await completions.ResetAsync("s", true, Ct);
        await completions.QueueAsync(session, a.Relay.Platform, "The second answer.", Ct);
        await db.Shares.DeleteDirectAsync("owner", "s", "two");
        await db.ExecuteAsync("UPDATE chat_earlier_results SET due=now(); UPDATE chat_completions SET due=now() WHERE due IS NOT NULL");

        using var worker = new ChatCompletionWorker(completions, db.Sessions, [a.Relay], NullLogger<ChatCompletionWorker>.Instance);
        await worker.StartAsync(Ct);
        for (var i = 0; i < 200 && !slack.Posts.Any(p => p.Text.Contains("The second answer.")); i++) await Task.Delay(100);
        await worker.StopAsync(Ct);
        await a.Drain();

        Assert.Equal(["DUone", "DUone"], slack.Posts.Select(p => p.Channel));
        Assert.Contains("The first answer.", slack.Posts.First().Text);
        Assert.Contains("The second answer.", slack.Posts.Last().Text);
        Assert.Empty(bot.Calls);
    }
}
