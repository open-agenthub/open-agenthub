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

    /// <summary>Sessions that were restarted already; the agents of some of them never get ready.</summary>
    private sealed class Chats : IAsyncDisposable
    {
        public readonly System.Collections.Concurrent.ConcurrentQueue<(string Session, string Text)> Delivered = new(), Said = new();
        public readonly System.Collections.Concurrent.ConcurrentDictionary<string, bool> Ready = new();
        public Func<Task> Agent { get; set; } = () => Task.CompletedTask;
        public string? Refuses { get; set; }
        public readonly ChatFollowUps FollowUps;
        private readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> _locks = new();

        private sealed class Held(SemaphoreSlim place) : IAsyncDisposable
        {
            public ValueTask DisposeAsync() { place.Release(); return default; }
        }

        public Chats(ChatCompletions completions)
        {
            SessionRecord Record(string id) => new() { Id = id, Owner = id.Split('-')[0], CallbackToken = "t", Mode = SessionMode.Interactive, ConvertedFrom = SessionMode.Autonomous,
                Status = Ready.GetValueOrDefault(id) ? "Running" : "Pending" };
            FollowUps = new ChatFollowUps(
                RuntimeProofProxy.Make<ISessionService>((method, args) => method.Name switch
                {
                    "GetSessionAsync" => Task.FromResult<SessionInfo?>(new() { Id = (string)args![1]!, Owner = "o", Title = "T", Mode = SessionMode.Interactive, Phase = "Running", PodIp = "127.0.0.1" }),
                    "TouchActivityAsync" => Task.CompletedTask,
                    _ => null
                }),
                RuntimeProofProxy.Make<ISessionStore>((method, args) => method.Name == "GetAsync" ? Task.FromResult<SessionRecord?>(Record((string)args![1]!)) : null),
                RuntimeProofProxy.Make<ISessionExpiryLock>((method, args) =>
                {
                    if (method.Name != "TryAcquireAsync") return Task.CompletedTask;
                    var place = _locks.GetOrAdd((string)args![0]!, _ => new(1));
                    return Task.FromResult<IAsyncDisposable?>(place.Wait(0) ? new Held(place) : null);
                }),
                RuntimeProofProxy.Make<IAgentPodRequests>((_, args) => TakeAsync((string)args![0]!, (HttpRequestMessage)args[1]!, (CancellationToken)args[4]!)),
                completions, new ConfigurationBuilder().Build(), NullLogger<ChatFollowUps>.Instance, null!);
        }

        private async Task<HttpResponseMessage> TakeAsync(string id, HttpRequestMessage request, CancellationToken ct)
        {
            var body = (await request.Content!.ReadFromJsonAsync<System.Text.Json.Nodes.JsonObject>(ct))!["body"]!.GetValue<string>();
            await Agent().WaitAsync(ct);
            Delivered.Enqueue((id, body));
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(Refuses is { } reason ? new { delivered = "unavailable", reason } : (object)new { delivered = "pty" }) };
        }

        /// <summary>So many notices have to be under way at the same time before the first of them arrives.</summary>
        public int NoticesTogether { get; set; }
        private int _noticesBegun;
        private readonly TaskCompletionSource _together = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private async Task NoticeAsync(string id, string notice, CancellationToken ct)
        {
            if (Interlocked.Increment(ref _noticesBegun) >= NoticesTogether) _together.TrySetResult();
            await _together.Task.WaitAsync(ct);
            Said.Enqueue((id, notice));
        }

        /// <summary>A message is out of its queue and asks for the session.</summary>
        public bool Begun => !_locks.IsEmpty;
        public Task SendAsync(string id, string text, string? person = null) => FollowUps.EnqueueAsync(
            new() { Id = id, Owner = id.Split('-')[0], Title = "T", Mode = SessionMode.Interactive, Phase = "Pending", ConvertedFrom = SessionMode.Autonomous }, "telegram", text,
            _ => Task.FromResult(true), (notice, ct) => NoticeAsync(id, notice, ct), default, person: person);

        public async ValueTask DisposeAsync() => await FollowUps.StopAsync(default);
    }

    private static async Task UntilAsync(Func<bool> done, string what)
    {
        for (var i = 0; i < 300; i++)
        {
            if (done()) return;
            await Task.Delay(50);
        }
        Assert.Fail(what);
    }

    private static async Task<(PostgresSharingDatabase Db, Chats Chats)> ChatsAsync(params string[] sessions)
    {
        var db = await PostgresSharingDatabase.CreateAsync();
        foreach (var id in sessions) await db.AddSessionAsync(id.Split('-')[0], id);
        var completions = new ChatCompletions(db.Configuration);
        await completions.InitializeAsync();
        return (db, new Chats(completions));
    }

    [PostgreSqlFact]
    public async Task AReplyThatMeetsADraftInTheTerminal_IsTriedOnceAndSaysWhy()
    {
        var (db, chats) = await ChatsAsync("bob-s");
        await using var _ = db;
        await using var __ = chats;
        chats.Ready["bob-s"] = true;
        chats.Refuses = "person_typed";
        await chats.SendAsync("bob-s", "one");
        await UntilAsync(() => !chats.Said.IsEmpty, "nobody was told");
        Assert.Equal([("bob-s", ChatFollowUps.PersonTyped)], chats.Said);
        Assert.Single(chats.Delivered);
    }

    [PostgreSqlFact]
    public async Task ASessionThatDoesNotGetReady_DelaysOnlyItsOwnReplies()
    {
        // More than there are places for starts, and of several people.
        var stuck = Enumerable.Range(0, 16).Select(i => $"o{i % 4}-stuck{i}").ToArray();
        var (db, chats) = await ChatsAsync([.. stuck, "bob-s"]);
        await using var _ = db;
        await using var __ = chats;
        chats.FollowUps.TellAfter = TimeSpan.FromSeconds(1);
        chats.Ready["bob-s"] = true;
        foreach (var id in stuck) await chats.SendAsync(id, "waits");
        await chats.SendAsync(stuck[0], "waits behind it");
        await chats.SendAsync("bob-s", "one");
        await chats.SendAsync("bob-s", "two");

        await UntilAsync(() => chats.Delivered.Count == 2, "the replies to the other session did not arrive");
        Assert.Equal([("bob-s", "one"), ("bob-s", "two")], chats.Delivered);
        // Whoever waits hears so, once for each message, and nobody else does.
        await UntilAsync(() => chats.Said.Count == 17, "not everybody was told");
        Assert.All(chats.Said, said => Assert.Equal("Your message is queued. It is delivered when the session is ready.", said.Text));
        Assert.DoesNotContain(chats.Said, said => said.Session == "bob-s");

        // The order within one session stays.
        chats.Ready[stuck[0]] = true;
        await UntilAsync(() => chats.Delivered.Count == 4, "the replies did not arrive when their session was ready");
        Assert.Equal([(stuck[0], "waits"), (stuck[0], "waits behind it")], chats.Delivered.Skip(2));
    }

    [PostgreSqlFact]
    public async Task AReplyThatWaitedForThePod_DoesNotTakeThePlaceOfAnOpenPromptWithTheSameText()
    {
        var (db, chats) = await ChatsAsync("bob-s");
        await using var _ = db;
        await using var __ = chats;
        await new ChatCompletions(db.Configuration).BeginAsync("bob-s", "bob", "telegram", default, "ok");
        await chats.SendAsync("bob-s", "ok");
        // Some passes without a pod.
        await Task.Delay(1500);
        Assert.Empty(chats.Delivered);
        chats.Ready["bob-s"] = true;
        await UntilAsync(() => chats.Delivered.Count == 1, "the reply did not arrive");
        Assert.Equal(2L, await db.ScalarAsync<long>("SELECT cardinality(open)::bigint FROM chat_completions"));
    }

    [PostgreSqlFact]
    public async Task OnePersonsWaitingReplies_LeaveRoomForOthers()
    {
        var (db, chats) = await ChatsAsync([.. Enumerable.Range(0, 5).Select(i => $"o{i}-s"), "bob-s"]);
        await using var _ = db;
        await using var __ = chats;
        for (var i = 0; i < ChatFollowUps.MaxPerOwner; i++) await chats.SendAsync("o0-s", "waits");
        Assert.Empty(chats.Said);
        await chats.SendAsync("o0-s", "one too many");
        Assert.StartsWith("Not delivered: 8 messages to your sessions are already waiting, and that is the most.", Assert.Single(chats.Said).Text);

        // Full for everybody.
        for (var owner = 1; owner < 4; owner++) for (var i = 0; i < ChatFollowUps.MaxPerOwner; i++) await chats.SendAsync($"o{owner}-s", "waits");
        Assert.Single(chats.Said);
        await chats.SendAsync("bob-s", "hello");
        Assert.StartsWith("Not delivered: too many messages are waiting", chats.Said.Last().Text);

        // Places come back.
        chats.Ready["o0-s"] = chats.Ready["bob-s"] = true;
        await UntilAsync(() => chats.Delivered.Count == ChatFollowUps.MaxPerOwner, "the waiting replies did not arrive");
        await UntilAsync(() => { chats.SendAsync("bob-s", "hello").Wait(); return chats.Delivered.Any(d => d.Session == "bob-s"); }, "no place came free");
    }

    [PostgreSqlFact]
    public async Task AShutdown_TellsWhoeverWaits_AndFinishesWhatIsBeingHandedOver()
    {
        var (db, chats) = await ChatsAsync("alice-stuck", "bob-s");
        await using var _ = db;
        chats.Ready["bob-s"] = true;
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        chats.Agent = () => { arrived.TrySetResult(); return release.Task; };
        await chats.SendAsync("alice-stuck", "one");
        await chats.SendAsync("alice-stuck", "two");
        await chats.SendAsync("bob-s", "on its way");
        await chats.SendAsync("bob-s", "behind it");
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(10));

        var stop = chats.FollowUps.StopAsync(default);
        // Also the one behind the message that is still on its way.
        await UntilAsync(() => chats.Said.Count == 3, "the waiting were not told");
        release.SetResult();
        await stop;
        const string told = "Your message was not delivered, because AgentHub is restarting. Please send it again in a minute.";
        Assert.Equal([("alice-stuck", told), ("alice-stuck", told), ("bob-s", told)], chats.Said.Order());
        Assert.Equal([("bob-s", "on its way")], chats.Delivered);
        // Too late for this replica.
        await chats.SendAsync("bob-s", "late");
        Assert.Equal(("bob-s", told), chats.Said.Last());
    }

    /// <summary>Told one after the other, the last ones would not hear it in time. Each notice waits here until all are under
    /// way, so the order decides and not how fast the machine is: the limit is only reached when the test fails.</summary>
    [PostgreSqlTheory]
    [InlineData(true), InlineData(false)]
    public async Task AShutdown_TellsEverybodyOfOneSession_InTime(bool onePerson)
    {
        var (db, chats) = await ChatsAsync("bob-s");
        await using var _ = db;
        // On a slow machine "queued" would otherwise come before the shutdown and count as one of the notices.
        chats.FollowUps.TellAfter = Timeout.InfiniteTimeSpan;
        for (var i = 0; i < 8; i++) await chats.SendAsync("bob-s", "waits", onePerson ? null : "person" + i);
        await UntilAsync(() => chats.Begun, "nothing was begun");
        (chats.FollowUps.NoticeWithin, chats.NoticesTogether) = (TimeSpan.FromSeconds(20), onePerson ? 2 : 8);
        await chats.FollowUps.StopAsync(default);

        // The first is not in the queue any more and is told on its own.
        if (onePerson) Assert.Equal(["7 messages were not delivered", "Your message was not delivered"], chats.Said.Select(s => s.Text.Split(',')[0]).Order());
        else Assert.Equal(Enumerable.Repeat("Your message was not delivered", 8), chats.Said.Select(s => s.Text.Split(',')[0]));
        // Nobody hears "queued" afterwards, and no place stays taken.
        Assert.Equal((0, 0), chats.FollowUps.Counts);
    }

    [PostgreSqlFact]
    public async Task AShutdown_DoesNotCallAMessageUndelivered_WhenNobodyKnows()
    {
        var (db, chats) = await ChatsAsync("bob-s");
        await using var _ = db;
        chats.Ready["bob-s"] = true;
        var arrived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        chats.Agent = () => { arrived.TrySetResult(); return new TaskCompletionSource().Task; };
        chats.FollowUps.FinishWithin = TimeSpan.FromMilliseconds(300);
        await chats.SendAsync("bob-s", "on its way");
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await chats.FollowUps.StopAsync(default);
        Assert.Equal("AgentHub is restarting and could not confirm your message. Check the session before you send it again.", Assert.Single(chats.Said).Text);
    }

    // With the real service and the real lock, as above.
    [PostgreSqlFact]
    public async Task WhileAReplyWaitsForTheAgent_PauseAndSettingsWork_AndTheSweepStaysAway()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start();
        (rig.Record.Mode, rig.Record.Status, rig.Record.ProjectId, rig.Record.Schedule, rig.Record.Prompt) = (SessionMode.Autonomous, "Succeeded", null, null, "report");
        await db.Sessions.UpsertAsync(rig.Record);
        var locks = new PostgresSessionExpiryLock(db.Configuration);
        var service = rig.CreateService(db, lifecycle: locks);
        await service.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = "sk-test-proof" });
        await new ChatCompletions(db.Configuration).InitializeAsync();
        var said = new System.Collections.Concurrent.ConcurrentQueue<string>();
        var followUps = new ChatFollowUps(service, db.Sessions, locks, null!, new ChatCompletions(db.Configuration), new ConfigurationBuilder().Build(), NullLogger<ChatFollowUps>.Instance, null!);
        await followUps.EnqueueAsync(new() { Id = "sid", Owner = "owner", Title = "Task", Mode = SessionMode.Autonomous, Phase = "Succeeded" }, "telegram", "Continue",
            _ => Task.FromResult(true), (notice, _) => { said.Enqueue(notice); return Task.CompletedTask; }, default);
        await UntilAsync(() => said.Count == 1, "not restarted");
        Assert.StartsWith("Session restarted interactively", said.First());

        // Due since its start, whatever happens in it.
        await db.ExecuteAsync("UPDATE sessions SET auto_delete_after_seconds = 60, auto_delete_from = 'start', created_at = now() - interval '1 day' WHERE id = 'sid'");
        var sweep = new SessionExpirySweepService(db.Sessions, service, locks, [], NullLogger<SessionExpirySweepService>.Instance);
        Assert.Equal(0, await sweep.SweepOnceAsync(DateTime.UtcNow, default));
        Assert.NotNull(await db.Sessions.GetAsync("owner", "sid"));

        await service.UpdateSessionAsync("owner", "sid", new() { Title = "Renamed" });
        Assert.Equal("Renamed", (await db.Sessions.GetAsync("owner", "sid"))!.Title);
        await service.PauseSessionAsync("owner", "sid");
        await UntilAsync(() => said.Count == 2, "the person was not told");
        Assert.Equal("The session stopped before your message was delivered. Check its status in the web app.", said.Last());

        // Nothing is on its way any more.
        await UntilAsync(() => sweep.SweepOnceAsync(DateTime.UtcNow, default).Result == 1, "the sweep did not come back to it");
        await followUps.StopAsync(default);
    }

    [Fact]
    public async Task ALease_IsGoodForItsSession_UntilItIsReleased()
    {
        var locks = RuntimeProofProxy.Make<ISessionExpiryLock>((_, _) => Task.FromResult<IAsyncDisposable?>(new MemoryStream()));
        var lease = (await SessionLease.TryTakeAsync(locks, "s", default))!;
        lease.EnsureHolds("s");
        Assert.Throws<ArgumentException>(() => lease.EnsureHolds("other"));
        await lease.DisposeAsync();
        await lease.DisposeAsync();
        Assert.Throws<ObjectDisposedException>(() => lease.EnsureHolds("s"));
        var taken = RuntimeProofProxy.Make<ISessionExpiryLock>((_, _) => Task.FromResult<IAsyncDisposable?>(null));
        Assert.Null(await SessionLease.TryTakeAsync(taken, "s", default));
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
