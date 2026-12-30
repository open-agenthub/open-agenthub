using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using System.Net;
using System.Net.Http.Json;
using Xunit;

namespace AgentHub.Api.Tests;

[Collection("ScheduleClusterRig on Postgres")]
public class ChatFollowUpTests
{
    [Theory]
    [InlineData(SessionMode.Autonomous, "Succeeded", true)]
    [InlineData(SessionMode.Autonomous, "Failed", true)]
    [InlineData(SessionMode.Autonomous, "Paused", false)]
    [InlineData(SessionMode.Autonomous, "Running", false)]
    [InlineData(SessionMode.Scheduled, "Scheduled", false)]
    [InlineData(SessionMode.Scheduled, "Succeeded", true)]
    [InlineData(SessionMode.Interactive, "Failed", false)]
    public void OnlyFinishedRunsCanStartFromChat(SessionMode mode, string phase, bool expected)
    {
        var session = new SessionInfo { Id = "s", Owner = "alice", Title = "Task", Mode = mode, Phase = phase };
        Assert.Equal(expected, ChatFollowUps.Qualifies(session));
    }

    [Theory]
    [InlineData("private", "12")]
    [InlineData("group", null)]
    [InlineData("supergroup", null)]
    public void AGroupMemberIsNotAPrivateSender(string kind, string? expected)
    {
        var update = TelegramUpdate.Parse($$$"""
            {"message":{"chat":{"id":12,"type":"{{{kind}}}"},"from":{"id":12},"text":"Continue"}}
            """);
        Assert.NotNull(update);
        Assert.Equal(expected, update.PrivateSender);
    }

    // With the real session service and the real lock: a stand-in for either accepts a lock taken twice.
    [PostgreSqlFact]
    public async Task RepliesToAFinishedRun_RestartItOnce_AndAreEachDeliveredOnce()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start();
        (rig.Record.Mode, rig.Record.Status, rig.Record.ProjectId, rig.Record.Schedule) = (SessionMode.Autonomous, "Succeeded", null, null);
        rig.Record.Prompt = "report";
        rig.StartedPodIp = "127.0.0.1";
        await db.Sessions.UpsertAsync(rig.Record);
        await rig.CreateService(db).StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
        await new ChatCompletions(db.Configuration).InitializeAsync();
        var delivered = new System.Collections.Concurrent.ConcurrentQueue<string>();
        var said = new System.Collections.Concurrent.ConcurrentQueue<string>();
        var pods = RuntimeProofProxy.Make<IAgentPodRequests>((_, args) => Deliver((HttpRequestMessage)args![1]!));
        async Task<HttpResponseMessage> Deliver(HttpRequestMessage request)
        {
            delivered.Enqueue((await request.Content!.ReadFromJsonAsync<System.Text.Json.Nodes.JsonObject>())!["body"]!.GetValue<string>());
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { delivered = "pty" }) };
        }
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        rig.HoldCreate = (arrived, release);
        var replicas = Enumerable.Range(0, 2).Select(_ => new ChatFollowUps(rig.CreateService(db), db.Sessions,
            new PostgresSessionExpiryLock(db.Configuration), pods, new ChatCompletions(db.Configuration),
            new ConfigurationBuilder().Build(), NullLogger<ChatFollowUps>.Instance, null!)).ToArray();
        foreach (var replica in replicas) await replica.StartAsync(default);
        var session = new SessionInfo { Id = "sid", Owner = "owner", Title = "Task", Mode = SessionMode.Autonomous, Phase = "Succeeded" };
        foreach (var (text, replica) in new[] { ("one", 0), ("two", 1), ("three", 0) })
            await replicas[replica].EnqueueAsync(session, "telegram", text, _ => Task.FromResult(true),
                (notice, _) => { said.Enqueue(notice); return Task.CompletedTask; }, default);

        await Task.WhenAny(arrived.Task, Task.Delay(TimeSpan.FromSeconds(10)));
        Assert.True(arrived.Task.IsCompleted, string.Join(" | ", said));
        // The expiry sweep and every other action on the session find it busy until the reply is in.
        Assert.Null(await new PostgresSessionExpiryLock(db.Configuration).TryAcquireAsync("sid"));
        release.SetResult();
        await db.Sessions.UpdateStatusAsync("sid", "Running");
        for (var i = 0; i < 150 && delivered.Count < 3; i++) await Task.Delay(100);
        foreach (var replica in replicas) await replica.StopAsync(default);

        Assert.Equal(["one", "three", "two"], delivered.Order());
        Assert.Equal(["pod"], rig.Started);
        Assert.StartsWith("Session restarted interactively", Assert.Single(said));
        var stored = (await db.Sessions.GetAsync("owner", "sid"))!;
        Assert.Equal((SessionMode.Interactive, (SessionMode?)SessionMode.Autonomous), (stored.Mode, stored.ConvertedFrom));
    }

    [PostgreSqlFact]
    public async Task ScheduleBurstReusesOnlyALiveCopyAcrossReplicas()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync(pooling: false);
        await db.AddSessionAsync("alice", "source");
        await db.AddSessionAsync("alice", "copy");
        var first = new ChatCompletions(db.Configuration);
        var second = new ChatCompletions(db.Configuration);
        await first.InitializeAsync();
        Assert.Null(await second.RecentCopyAsync("source", default));
        await first.RememberCopyAsync("source", "copy", default);
        Assert.Equal("copy", await second.RecentCopyAsync("source", default));
        await db.Sessions.DeleteAsync("copy");
        Assert.Null(await first.RecentCopyAsync("source", default));
    }
}
