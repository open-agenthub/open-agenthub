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

    [Fact]
    public async Task AProjectDeletedMeanwhile_IsSaidInTheChat()
    {
        await using var held = new MemoryStream();
        var record = new SessionRecord { Id = "s", Owner = "alice", CallbackToken = "t", Mode = SessionMode.Autonomous, Status = "Succeeded" };
        using var followUps = new ChatFollowUps(
            RuntimeProofProxy.Make<ISessionService>((method, _) => method.Name == "ConvertHeldSessionAsync"
                ? Task.FromException<SessionInfo>(new ProjectDeletingException()) : null),
            RuntimeProofProxy.Make<ISessionStore>((method, _) => method.Name switch
            {
                "GetAsync" => Task.FromResult<SessionRecord?>(record),
                "ListAsync" => Task.FromResult<IReadOnlyList<SessionRecord>>([record]),
                _ => null
            }),
            RuntimeProofProxy.Make<ISessionExpiryLock>((_, _) => Task.FromResult<IAsyncDisposable?>(held)),
            null!, null!, new ConfigurationBuilder().Build(), NullLogger<ChatFollowUps>.Instance, null!);
        var said = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        await followUps.StartAsync(default);
        await followUps.EnqueueAsync(new() { Id = "s", Owner = "alice", Title = "Task", Mode = SessionMode.Autonomous, Phase = "Succeeded" }, "telegram",
            "Continue", _ => Task.FromResult(true), (text, _) => { said.TrySetResult(text); return Task.CompletedTask; }, default);

        Assert.Contains("project of this session was just deleted", await said.Task.WaitAsync(TimeSpan.FromSeconds(10)));
        await followUps.StopAsync(default);
    }

    [Fact]
    public async Task ARestartTheClusterDidNotCarryOut_IsNotCalledARestart()
    {
        await using var held = new MemoryStream();
        var record = new SessionRecord { Id = "s", Owner = "alice", CallbackToken = "t", Mode = SessionMode.Autonomous, Status = "Succeeded" };
        var followUps = new ChatFollowUps(
            RuntimeProofProxy.Make<ISessionService>((method, _) => method.Name == "ConvertHeldSessionAsync"
                ? Task.FromResult(new SessionInfo { Id = "s", Owner = "alice", Title = "Task", Mode = SessionMode.Interactive, Phase = "Failed", FailureReason = "The session was not started: proof." }) : null),
            RuntimeProofProxy.Make<ISessionStore>((method, _) => method.Name switch
            {
                "GetAsync" => Task.FromResult<SessionRecord?>(record),
                "ListAsync" => Task.FromResult<IReadOnlyList<SessionRecord>>([record]),
                _ => null
            }),
            RuntimeProofProxy.Make<ISessionExpiryLock>((_, _) => Task.FromResult<IAsyncDisposable?>(held)),
            null!, null!, new ConfigurationBuilder().Build(), NullLogger<ChatFollowUps>.Instance, null!);
        var said = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        await followUps.StartAsync(default);
        await followUps.EnqueueAsync(new() { Id = "s", Owner = "alice", Title = "Task", Mode = SessionMode.Autonomous, Phase = "Succeeded" }, "telegram",
            "Continue", _ => Task.FromResult(true), (text, _) => { said.TrySetResult(text); return Task.CompletedTask; }, default);

        // The first thing the chat hears.
        Assert.StartsWith("Your message was not delivered. The session was not started: proof.", await said.Task.WaitAsync(TimeSpan.FromSeconds(10)));
        await followUps.StopAsync(default);
    }

    // A reply restarts the session through a way of its own. What holds for Resume has to hold there too.
    [PostgreSqlFact]
    public async Task ARestartFromAChat_KeepsTheChildsMcpLimit_AndMarksTheStart()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start(mcpVolume: true);
        var (allowed, foreign) = (rig.McpServers.Add("owner", "allowed"), rig.McpServers.Add("owner", "foreign"));
        var project = (await db.Projects.CreateAsync("owner", new("Target", null))) with { McpServers = [new(allowed.Id, allowed.Name), new(foreign.Id, foreign.Name)] };
        rig.SetProject(project);
        (rig.Record.Mode, rig.Record.Status, rig.Record.ProjectId, rig.Record.Schedule) = (SessionMode.Autonomous, "Succeeded", project.Id, null);
        (rig.Record.Prompt, rig.Record.McpCeilingJson) = ("report", System.Text.Json.JsonSerializer.Serialize(new[] { allowed.Id }));
        await db.Sessions.UpsertAsync(rig.Record);
        // One object for both, as in a real replica: the service asks it whether the caller's lock still holds.
        var locks = new PostgresSessionExpiryLock(db.Configuration);
        var service = rig.CreateService(db, startMarker: new PostgresSessionStartMarker(db.Configuration), lifecycle: locks);
        await service.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
        await new ChatCompletions(db.Configuration).InitializeAsync();
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        rig.HoldCreate = (arrived, release);
        var said = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var followUps = new ChatFollowUps(service, db.Sessions, locks, null!,
            new ChatCompletions(db.Configuration), new ConfigurationBuilder().Build(), NullLogger<ChatFollowUps>.Instance, null!);
        async Task<bool> Marked()
        {
            await using var connection = new Npgsql.NpgsqlConnection(db.Configuration.GetConnectionString("Postgres"));
            await connection.OpenAsync();
            await using var command = new Npgsql.NpgsqlCommand("SELECT starting_since IS NOT NULL FROM sessions WHERE id = 'sid'", connection);
            return (bool)(await command.ExecuteScalarAsync())!;
        }

        await followUps.StartAsync(default);
        await followUps.EnqueueAsync(new() { Id = "sid", Owner = "owner", Title = "Task", Mode = SessionMode.Autonomous, Phase = "Succeeded" }, "telegram",
            "Continue", _ => Task.FromResult(true), (text, _) => { said.TrySetResult(text); return Task.CompletedTask; }, default);
        await Task.WhenAny(arrived.Task, said.Task, Task.Delay(TimeSpan.FromSeconds(10)));
        Assert.True(arrived.Task.IsCompleted, said.Task.IsCompleted ? await said.Task : "no pod was asked for");
        Assert.True(await Marked());
        Assert.Equal("allowed", Assert.Single(System.Text.Json.Nodes.JsonNode.Parse(rig.McpConfig!)!["mcpServers"]!.AsObject()).Key);

        release.SetResult();
        Assert.StartsWith("Session restarted interactively", await said.Task.WaitAsync(TimeSpan.FromSeconds(10)));
        Assert.False(await Marked());
        await followUps.StopAsync(default);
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
        var locks = Enumerable.Range(0, 2).Select(_ => new PostgresSessionExpiryLock(db.Configuration)).ToArray();
        var replicas = Enumerable.Range(0, 2).Select(i => new ChatFollowUps(rig.CreateService(db, lifecycle: locks[i]), db.Sessions, locks[i], pods, new ChatCompletions(db.Configuration),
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
