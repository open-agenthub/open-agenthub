using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// An answer that gives a stored secret a new value delivers that value and no other
/// (docs/session-secrets.md). Runs the real session service against an API server that records every
/// write to the session's copies, since a consumer can read each of them.
/// </summary>
[Collection("ScheduleClusterRig on Postgres")]
public class SecretRequestDeliveryTests
{
    private const string Before = "synthetic-value-one", After = "synthetic-value-two";

    private sealed record Case(ScheduleClusterRig Rig, InMemorySecretRequestStore Requests, SecretRequest Request, string SecretId, string Delivery) : IAsyncDisposable
    {
        public Task<SecretRequestAnswers.Outcome> AnswerAsync(string? value = After, string name = "THE_SECRET")
        {
            var records = RuntimeProofProxy.Make<ISessionStore>((method, _) => method.Name == "GetAsync" ? Task.FromResult<SessionRecord?>(Rig.Record) : null);
            return new SecretRequestAnswers(Requests, Rig.Service, records).ProvideAsync(Request, "owner", SecretId,
                new UpsertSessionSecretRequest(name, Delivery, value, null, SecretId), CancellationToken.None);
        }
        public Dictionary<string, string> Copy => Rig.Copy(Delivery);
        public IEnumerable<string> Offered => Rig.CopyWrites.SelectMany(w => w.Data.Values);
        public ValueTask DisposeAsync() => Rig.DisposeAsync();
    }

    private static async Task<Case> StartAsync(string delivery, bool held = false)
    {
        var rig = await ScheduleClusterRig.Start();
        rig.Record.Mode = SessionMode.Interactive;
        rig.Record.ProjectId = null;
        rig.LivePod = true;
        var id = (await rig.Service.UpsertSessionSecretAsync("owner", new("THE_SECRET", delivery, Before, null))).Id;
        rig.SeedCopies();
        if (held) await rig.Service.GrantSessionSecretAsync("owner", "sid", id);
        rig.CopyWrites.Clear();
        var requests = new InMemorySecretRequestStore();
        var request = new SecretRequest { Id = "r1", SessionId = "sid", Owner = "owner", Name = "THE_SECRET", Delivery = delivery };
        await requests.CreateAsync(request);
        rig.ClaimHeld = c => requests.GetAsync(c.RequestId).Result is { Status: SecretRequest.Providing, GaveUp: false } held && held.Claim == c.Claim;
        return new(rig, requests, request, id, delivery);
    }

    [Theory]
    [InlineData("file", false), InlineData("env", false), InlineData("file", true), InlineData("env", true)]
    public async Task ANewValue_IsTheOnlyOneTheSessionIsEverGiven(string delivery, bool held)
    {
        await using var c = await StartAsync(delivery, held);

        var outcome = await c.AnswerAsync();

        Assert.Equal(SecretRequestAnswers.Result.Provided, outcome.Result);
        Assert.Equal(After, c.Copy["THE_SECRET"]);
        Assert.Contains(After, c.Offered);
        Assert.DoesNotContain(Before, c.Offered);
    }

    [Theory]
    [InlineData("file", false), InlineData("env", false), InlineData("file", true), InlineData("env", true)]
    public async Task WithoutTheCopies_ItIsNoSuccess_AndTheOldValueIsNotOffered(string delivery, bool held)
    {
        await using var c = await StartAsync(delivery, held);
        c.Rig.Fault = ScheduleFault.WriteSecretCopies;

        var outcome = await c.AnswerAsync();

        Assert.Equal((SecretRequestAnswers.Result.Failed, true), (outcome.Result, outcome.Replaced));
        Assert.DoesNotContain(Before, c.Offered);
        Assert.NotEqual(SecretRequest.Provided, (await c.Requests.GetAsync("r1"))!.Status);

        // The person tries again once the API server is back.
        c.Rig.Fault = null;
        await new SecretRequestAnswers(c.Requests, c.Rig.Service, null!).RecoverAsync(DateTime.UtcNow.AddSeconds(1), CancellationToken.None);
        Assert.Equal(SecretRequestAnswers.Result.Provided, (await c.AnswerAsync()).Result);
        Assert.Equal(After, c.Copy["THE_SECRET"]);
        Assert.DoesNotContain(Before, c.Offered);
    }

    // The store's own sync withdraws copies it cannot rewrite (#303). The answer then has to write
    // them again, not find none and take the session for one that never ran.
    [Theory]
    [InlineData("file"), InlineData("env")]
    public async Task CopiesWithdrawnOnTheWay_AreWrittenBeforeItCountsAsDelivered(string delivery)
    {
        await using var c = await StartAsync(delivery, held: true);
        c.Rig.CopyFaultsLeft = 1;

        Assert.Equal(SecretRequestAnswers.Result.Provided, (await c.AnswerAsync()).Result);

        Assert.Contains(c.Rig.CopyWrites, w => w.Refused);
        Assert.Equal(After, c.Copy["THE_SECRET"]);
        Assert.DoesNotContain(Before, c.Offered);
    }

    [Fact]
    public async Task AChangeTheSessionCannotTake_IsRefusedBeforeAnythingIsWritten()
    {
        await using var c = await StartAsync("env");
        var other = (await c.Rig.Service.UpsertSessionSecretAsync("owner", new("TAKEN", "env", "synthetic-other", null))).Id;
        await c.Rig.Service.GrantSessionSecretAsync("owner", "sid", other);
        c.Rig.CopyWrites.Clear();

        var outcome = await c.AnswerAsync(name: "TAKEN");

        Assert.Equal((SecretRequestAnswers.Result.Refused, false), (outcome.Result, outcome.Replaced));
        Assert.DoesNotContain(await c.Rig.Service.ListSessionSecretsAsync("owner"), s => s.Id == c.SecretId && s.Name == "TAKEN");
        Assert.DoesNotContain(c.Offered, v => v is Before or After);
    }

    [Fact]
    public async Task AStoredSecretGivenAsItIs_KeepsItsValue()
    {
        await using var c = await StartAsync("file");

        var outcome = await c.AnswerAsync(value: null);

        Assert.Equal((SecretRequestAnswers.Result.Provided, false), (outcome.Result, outcome.Replaced));
        Assert.Equal(Before, c.Copy["THE_SECRET"]);
    }

    // What the session holds after a restart is what the store says, not the record in the service's hands:
    // saving a whole record leaves the stored grants alone.
    [Theory]
    [InlineData("file"), InlineData("env")]
    public async Task AnAnswer_IsInTheStoredGrants_AndOneTakenBackIsNot(string delivery)
    {
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretCeilingJson = SessionSecretSelection.Serialize([]);
        await StoredGrantsAsync(c, c.Requests, c.Rig.Service, () => Task.FromResult(c.Rig.Record));
    }

    [PostgreSqlTheory]
    [InlineData("file"), InlineData("env")]
    public async Task OnPostgres_AnAnswerIsInTheStoredGrants_AndOneTakenBackIsNot(string delivery)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretCeilingJson = SessionSecretSelection.Serialize([]);
        await database.Sessions.UpsertAsync(c.Rig.Record);
        var requests = new PostgresSecretRequestStore(database.Configuration);
        await requests.InitializeAsync();
        await requests.CreateAsync(c.Request);
        await StoredGrantsAsync(c, requests, c.Rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration)),
            async () => (await database.Sessions.GetAsync("owner", "sid"))!);
    }

    private static async Task StoredGrantsAsync(Case c, ISecretRequestStore requests, KubernetesSessionService service, Func<Task<SessionRecord>> stored)
    {
        var records = RuntimeProofProxy.Make<ISessionStore>((method, _) => method.Name == "GetAsync" ? StoredAsync() : null);
        async Task<SessionRecord?> StoredAsync() => await stored();
        var answers = new SecretRequestAnswers(requests, service, records);
        async Task<SecretRequestAnswers.Outcome> AnswerAsync() => await answers.ProvideAsync((await requests.GetAsync("r1"))!,
            "owner", c.SecretId, new UpsertSessionSecretRequest("THE_SECRET", c.Delivery, After, null, c.SecretId), CancellationToken.None);
        async Task<(string Grants, string Ceiling)> HeldAsync() => (string.Join(",", SessionSecretGrants.Ids((await stored()).SecretGrantIdsJson)),
            string.Join(",", SessionSecretSelection.Parse((await stored()).SecretCeilingJson)!));

        // The copies cannot be written after the grant was stored.
        c.Rig.Fault = ScheduleFault.WriteSecretCopies;
        var failed = await AnswerAsync();
        Assert.Equal((SecretRequestAnswers.Result.Failed, SecretRequestAnswers.Cleanup.Done), (failed.Result, failed.Cleanup));
        Assert.Equal(("", ""), await HeldAsync());

        c.Rig.Fault = null;
        Assert.Equal(SecretRequestAnswers.Result.Provided, (await AnswerAsync()).Result);
        Assert.Equal((c.SecretId, c.SecretId), await HeldAsync());
        // A later pass works from the stored grants alone.
        await service.SyncSessionSecretsAsync("owner");
        Assert.Equal(After, c.Copy["THE_SECRET"]);
    }

    [Theory]
    [InlineData("file"), InlineData("env")]
    public async Task AnAnswerInPlaceOfAGrantWithoutItsSource_IsTakenBackAsWell(string delivery)
    {
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretGrantIdsJson = SessionSecretGrants.Serialize([new(c.SecretId, false, "inherited", "gone")]);
        c.Rig.Fault = ScheduleFault.WriteSecretCopies;

        Assert.Equal(SecretRequestAnswers.Result.Failed, (await c.AnswerAsync()).Result);

        c.Rig.Fault = null;
        await c.Rig.Service.SyncSessionSecretsAsync("owner");
        Assert.Empty(SessionSecretGrants.Parse(c.Rig.Record.SecretGrantIdsJson));
        Assert.Empty(c.Copy);
    }

    private static T Around<T>(T inner, string method, Func<Task> before) where T : class =>
        RuntimeProofProxy.Make<T>((called, args) =>
        {
            if (called.Name != method) return called.Invoke(inner, args);
            // The proxy has to return the method's own task type.
            before().GetAwaiter().GetResult();
            return called.Invoke(inner, args);
        });

    private static SecretRequestAnswers Answers(Case c, ISecretRequestStore? requests = null, ISessionService? sessions = null) =>
        new(requests ?? c.Requests, sessions ?? c.Rig.Service,
            RuntimeProofProxy.Make<ISessionStore>((method, _) => method.Name == "GetAsync" ? Task.FromResult<SessionRecord?>(c.Rig.Record) : null));

    private static Task<SecretRequestAnswers.Outcome> GiveAsync(Case c, SecretRequestAnswers answers) => Task.Run(() =>
        answers.ProvideAsync(c.Request, "owner", c.SecretId, null, CancellationToken.None));

    private static Task<int> RecoverAsync(Case c) => Answers(c).RecoverAsync(DateTime.UtcNow.AddSeconds(1), CancellationToken.None);

    private static async Task NothingIsLeftAsync(Case c)
    {
        Assert.Empty(SessionSecretGrants.Parse(c.Rig.Record.SecretGrantIdsJson));
        Assert.Equal([], SessionSecretSelection.Parse(c.Rig.Record.SecretCeilingJson) ?? []);
        await c.Rig.Service.SyncSessionSecretsAsync("owner");
        Assert.Empty(c.Copy);
        var request = (await c.Requests.GetAsync("r1"))!;
        Assert.Equal((SecretRequest.Pending, null), (request.Status, request.Claim));
    }

    // The session had the secret when the answer began; the owner took it away before the answer granted it.
    [Theory]
    [InlineData("file", false), InlineData("env", false), InlineData("file", true), InlineData("env", true)]
    public async Task AGrantRevokedWhileTheAnswerIsOnItsWay_IsNotLeftBehindByIt(string delivery, bool expires)
    {
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretGrantIdsJson = SessionSecretGrants.Serialize([new(c.SecretId, false, "granted")]);
        var requests = Around<ISecretRequestStore>(c.Requests, "ClaimAsync", () =>
        {
            c.Rig.Record.SecretGrantIdsJson = null;
            if (!expires) c.Rig.Fault = ScheduleFault.WriteSecretCopies;
            return Task.CompletedTask;
        });
        if (expires) requests = Around(requests, "CompleteAsync", () => c.Requests.GiveUpAsync("r1"));

        var outcome = await GiveAsync(c, Answers(c, requests));

        Assert.Equal((expires ? SecretRequestAnswers.Result.Closed : SecretRequestAnswers.Result.Failed, SecretRequestAnswers.Cleanup.Done), (outcome.Result, outcome.Cleanup));
        c.Rig.Fault = null;
        Assert.Empty(SessionSecretGrants.Parse(c.Rig.Record.SecretGrantIdsJson));
        await c.Rig.Service.SyncSessionSecretsAsync("owner");
        Assert.Empty(c.Copy);
        Assert.Equal(expires ? SecretRequest.Expired : SecretRequest.Pending, (await c.Requests.GetAsync("r1"))!.Status);
    }

    [Fact]
    public async Task AGrantTheOwnerGaveBefore_StaysWhenTheAnswerDoesNotStand()
    {
        await using var c = await StartAsync("file");
        var given = c.Rig.Record.SecretGrantIdsJson = SessionSecretGrants.Serialize([new(c.SecretId, true, "granted")]);

        await GiveAsync(c, Answers(c, Around<ISecretRequestStore>(c.Requests, "CompleteAsync", () => c.Requests.GiveUpAsync("r1"))));

        Assert.Equal(given, c.Rig.Record.SecretGrantIdsJson);
        Assert.Equal(Before, c.Copy["THE_SECRET"]);
    }

    // A write that takes longer than every limit: the claim is taken over while it is still on its way.
    [Theory]
    [InlineData("file"), InlineData("env")]
    public async Task ACopyHeldUpBeyondTheTakeover_LeavesNothingBehind(string delivery)
    {
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretCeilingJson = SessionSecretSelection.Serialize([]);
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        c.Rig.HoldNext = (ScheduleClusterRig.CopyName(delivery), arrived, release);
        var answer = GiveAsync(c, Answers(c));
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(20));

        var recovery = Task.Run(() => RecoverAsync(c));
        // The new holder has taken the grant out and waits for the copies.
        for (var i = 0; i < 400 && SessionSecretGrants.Parse(c.Rig.Record.SecretGrantIdsJson).Count > 0; i++) await Task.Delay(25);
        Assert.Empty(SessionSecretGrants.Parse(c.Rig.Record.SecretGrantIdsJson));
        Assert.Equal(SecretRequest.Providing, (await c.Requests.GetAsync("r1"))!.Status);
        release.SetResult();

        Assert.Equal(1, await recovery.WaitAsync(TimeSpan.FromSeconds(20)));
        var outcome = await answer.WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Equal((SecretRequestAnswers.Result.Closed, SecretRequestAnswers.Cleanup.Done), (outcome.Result, outcome.Cleanup));
        await NothingIsLeftAsync(c);
    }

    // Slower still: the takeover has cleaned up and reopened the request before the grant is about to be written.
    [Theory]
    [InlineData("file"), InlineData("env")]
    public async Task AGrantAfterTheTakeover_IsNotWrittenAtAll(string delivery)
    {
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretCeilingJson = SessionSecretSelection.Serialize([]);
        var sessions = Around<ISessionService>(c.Rig.Service, "GrantSessionSecretAsync", async () => Assert.Equal(1, await RecoverAsync(c)));
        c.Rig.CopyWrites.Clear();

        var outcome = await GiveAsync(c, Answers(c, sessions: sessions));

        Assert.Empty(c.Offered);

        Assert.Equal((SecretRequestAnswers.Result.Closed, SecretRequestAnswers.Cleanup.Done), (outcome.Result, outcome.Cleanup));
        await NothingIsLeftAsync(c);
    }

    // The late one's own part goes, and nothing else: neither the other answer's grant nor its claim.
    [Theory]
    [InlineData("file", true), InlineData("env", true), InlineData("file", false), InlineData("env", false)]
    public async Task ALateRollback_LeavesTheNextAnswerAlone(string delivery, bool finished)
    {
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretCeilingJson = SessionSecretSelection.Serialize([]);
        SecretRequestAnswers.Outcome? next = null;
        TaskCompletionSource granted = new(TaskCreationOptions.RunContinuationsAsynchronously), go = new(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<SecretRequestAnswers.Outcome>? second = null;
        var late = Around<ISecretRequestStore>(c.Requests, "CompleteAsync", async () =>
        {
            Assert.Equal(1, await RecoverAsync(c));
            second = GiveAsync(c, Answers(c, Around<ISecretRequestStore>(c.Requests, "CompleteAsync", () => { granted.SetResult(); return go.Task; })));
            await granted.Task.WaitAsync(TimeSpan.FromSeconds(20));
            if (!finished) return;
            go.SetResult();
            next = await second;
        });

        Assert.Equal(SecretRequestAnswers.Result.Closed, (await GiveAsync(c, Answers(c, late))).Result);
        if (!finished)
        {
            Assert.Equal(SecretRequest.Providing, (await c.Requests.GetAsync("r1"))!.Status);
            go.SetResult();
            next = await second!;
        }

        Assert.Equal(SecretRequestAnswers.Result.Provided, next!.Result);
        Assert.Equal([c.SecretId], SessionSecretGrants.Ids(c.Rig.Record.SecretGrantIdsJson));
        Assert.Equal([c.SecretId], SessionSecretSelection.Parse(c.Rig.Record.SecretCeilingJson)!);
        Assert.Equal(Before, c.Copy["THE_SECRET"]);
        Assert.Equal(SecretRequest.Provided, (await c.Requests.GetAsync("r1"))!.Status);
    }

    [Fact]
    public void AGrantTwoAnswersNeed_GoesWithTheLastOfThem()
    {
        var session = new SessionRecord { Id = "s", Owner = "owner", Title = "t", CallbackToken = "x", SecretCeilingJson = "[]" };
        Assert.True(SessionSecretGrants.AnswerRequest(session, "k", "one"));
        Assert.True(SessionSecretGrants.AnswerRequest(session, "k", "two"));
        Assert.False(SessionSecretGrants.AnswerRequest(session, "k", "two"));

        Assert.True(SessionSecretGrants.WithdrawAnswer(session, "k", "one"));
        Assert.False(SessionSecretGrants.WithdrawAnswer(session, "k", "one"));
        Assert.Equal(["k"], SessionSecretGrants.Ids(session.SecretGrantIdsJson));
        Assert.Equal(["k"], SessionSecretSelection.Parse(session.SecretCeilingJson)!);

        Assert.True(SessionSecretGrants.WithdrawAnswer(session, "k", "two"));
        Assert.Empty(SessionSecretGrants.Ids(session.SecretGrantIdsJson));
        Assert.Empty(SessionSecretSelection.Parse(session.SecretCeilingJson)!);
    }

    private sealed class Lines : Microsoft.Extensions.Logging.ILogger<KubernetesSessionService>
    {
        public readonly System.Collections.Concurrent.ConcurrentQueue<string> All = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(Microsoft.Extensions.Logging.LogLevel level) => true;
        public void Log<TState>(Microsoft.Extensions.Logging.LogLevel level, Microsoft.Extensions.Logging.EventId id, TState state, Exception? e, Func<TState, Exception?, string> format) =>
            All.Enqueue($"{format(state, e)} {e}");
    }

    // The takeover is done and the request open or refused again; then the first writer comes back and cannot
    // take anything back either, because the database fails it. No later sweep would know about its grant.
    [PostgreSqlTheory]
    [InlineData("file", false), InlineData("env", false), InlineData("file", true), InlineData("env", true)]
    public async Task OnPostgres_AWriterWhoLostItsClaim_AndCannotRollBack_LeavesNoAccess(string delivery, bool newSecret)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretCeilingJson = SessionSecretSelection.Serialize([]);
        await database.Sessions.UpsertAsync(c.Rig.Record);
        var requests = new PostgresSecretRequestStore(database.Configuration);
        await requests.InitializeAsync();
        await requests.CreateAsync(c.Request);
        var log = new Lines();
        var service = c.Rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration), log);
        Task<int> SweepAsync() => new SecretRequestAnswers(requests, service, database.Sessions, log).RecoverAsync(DateTime.UtcNow.AddMinutes(1), CancellationToken.None);
        var lost = RuntimeProofProxy.Make<ISessionService>((method, args) =>
        {
            if (method.Name == "WithdrawAnsweredSecretAsync") return Task.FromException<bool>(new Npgsql.NpgsqlException("connection reset"));
            if (method.Name == "GrantSessionSecretAsync")
            {
                Assert.Equal(1, SweepAsync().GetAwaiter().GetResult());
                Assert.True(requests.ResolveAsync("r1", SecretRequest.Refused, null, "owner").Result);
                c.Rig.CopyWrites.Clear();
            }
            return method.Invoke(service, args);
        });

        var outcome = await Task.Run(() => new SecretRequestAnswers(requests, lost, database.Sessions, log).ProvideAsync(c.Request, "owner",
            newSecret ? null : c.SecretId, newSecret ? new("THE_SECRET", delivery, After, null) : null, CancellationToken.None));

        // A new secret was removed by the takeover, so the grant already ends at "no such secret".
        Assert.Equal((newSecret ? SecretRequestAnswers.Result.Refused : SecretRequestAnswers.Result.Closed, SecretRequestAnswers.Cleanup.Pending), (outcome.Result, outcome.Cleanup));
        Assert.Equal(0, await SweepAsync());
        await service.SyncSessionSecretsAsync("owner");
        var stored = (await database.Sessions.GetAsync("owner", "sid"))!;
        Assert.Empty(SessionSecretGrants.Parse(stored.SecretGrantIdsJson));
        Assert.Empty(SessionSecretSelection.Parse(stored.SecretCeilingJson)!);
        Assert.Empty(c.Copy);
        Assert.Empty(c.Offered);
        Assert.Equal(SecretRequest.Refused, (await requests.GetAsync("r1"))!.Status);
        Assert.DoesNotContain(log.All, line => line.Contains(Before) || line.Contains(After));
    }

    // Two replicas at the same moment: either the grant is refused, or the takeover finds it.
    [PostgreSqlFact]
    public async Task OnPostgres_AGrantAndATakeover_NeverMissEachOther()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        ISecretRequestStore one = new PostgresSecretRequestStore(database.Configuration), two = new PostgresSecretRequestStore(database.Configuration);
        await one.InitializeAsync();
        int written = 0, refused = 0;
        for (var i = 0; i < 80; i++)
        {
            var id = $"s{i}";
            await database.Sessions.UpsertAsync(new SessionRecord { Id = id, Owner = "owner", Title = "t", AgentSessionId = "a", CallbackToken = "x" });
            await one.CreateAsync(new SecretRequest { Id = id, SessionId = id, Owner = "owner", Name = "A", Delivery = "env" });
            Assert.True(await one.ClaimAsync(id, "owner", "mine", "owner", "k", new(false, "mine")));
            // Mostly at once; one round of each fixed order, so that both are always covered.
            TaskCompletionSource takenOver = new(TaskCreationOptions.RunContinuationsAsynchronously);
            var grant = Task.Run(async () =>
            {
                if (i == 0) await takenOver.Task;
                try { return await database.Sessions.TryUpdateSecretGrantsAsync("owner", id, new(null, null), new("[\"granted\"]", null), new(id, "mine")); }
                catch (SecretAnswerClaimLostException) { return false; }
            });
            var seen = Task.Run(async () =>
            {
                if (i == 1) await grant;
                else if (i > 0 && i % 2 == 0) await Task.Delay(1);
                Assert.True(i % 4 < 2 ? await two.RenewAsync(id, "mine", "other") : (await two.TakeOverAsync("other", DateTime.UtcNow.AddMinutes(1))).Any(r => r.Id == id));
                takenOver.TrySetResult();
                return (await database.Sessions.GetAsync("owner", id))!.SecretGrantIdsJson is not null;
            });
            Assert.Equal(await grant, await seen);
            Assert.Equal(await grant, (await database.Sessions.GetAsync("owner", id))!.SecretGrantIdsJson is not null);
            if (await grant) written++; else refused++;
            Assert.True(await two.ReleaseAsync(id, "owner", "other"));
        }
        Assert.True(written > 0 && refused > 0, $"both orders happened: {written} written, {refused} refused");

        await one.CreateAsync(new SecretRequest { Id = "gone", SessionId = "s0", Owner = "owner", Name = "A", Delivery = "env" });
        Assert.True(await one.ClaimAsync("gone", "owner", "mine", "owner", "k", new(false, "mine")));
        await Assert.ThrowsAsync<SecretAnswerClaimLostException>(() => database.Sessions.TryUpdateSecretGrantsAsync("owner", "s1", new(null, null), new("[]", null), new("gone", "mine")));
        await two.GiveUpAsync("gone");
        await Assert.ThrowsAsync<SecretAnswerClaimLostException>(() => database.Sessions.TryUpdateSecretGrantsAsync("owner", "s0", new(null, null), new("[]", null), new("gone", "mine")));
    }

    // The rollback of a new secret, when somebody has picked that secret for another answer meanwhile.
    [Fact]
    public async Task ANewSecretAnotherAnswerUses_OutlivesTheRollback() => await ReusedAsync(new InMemorySecretRequestStore());

    [PostgreSqlFact]
    public async Task OnPostgres_ANewSecretAnotherAnswerUses_OutlivesTheRollback()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var requests = new PostgresSecretRequestStore(database.Configuration);
        await requests.InitializeAsync();
        await ReusedAsync(requests);
    }

    private static async Task ReusedAsync(ISecretRequestStore requests)
    {
        await requests.CreateAsync(new SecretRequest { Id = "a", SessionId = "s", Owner = "owner", Name = "A", Delivery = "env" });
        await requests.CreateAsync(new SecretRequest { Id = "b", SessionId = "s", Owner = "owner", Name = "B", Delivery = "env" });
        var removed = 0;
        Task<bool> Remove() { removed++; return Task.FromResult(true); }
        Assert.True(await requests.ClaimAsync("a", "owner", "one", "owner", "k", new(true, "one")));
        Assert.True(await requests.ClaimAsync("b", "owner", "two", "owner", "k", new(false, "two")));
        await requests.RemoveSecretAsync("k", "one", Remove);
        Assert.True(await requests.CompleteAsync("b", "owner", "two"));
        await requests.RemoveSecretAsync("k", "one", Remove);
        Assert.Equal(0, removed);

        // The same request, answered again with the secret the first answer had stored.
        Assert.True(await requests.ReleaseAsync("a", "owner", "one"));
        Assert.True(await requests.ClaimAsync("a", "owner", "three", "owner", "n", new(false, "three")));
        await requests.RemoveSecretAsync("n", "one", Remove);
        Assert.Equal(0, removed);

        // Nobody can begin to use it while it is being removed.
        await requests.CreateAsync(new SecretRequest { Id = "c", SessionId = "s", Owner = "owner", Name = "C", Delivery = "env" });
        TaskCompletionSource removing = new(TaskCreationOptions.RunContinuationsAsynchronously), go = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var removal = requests.RemoveSecretAsync("m", "one", async () => { removing.SetResult(); await go.Task; return true; });
        await removing.Task.WaitAsync(TimeSpan.FromSeconds(20));
        var claim = requests.ClaimAsync("c", "owner", "four", "owner", "m", new(false, "four"));
        await Task.Delay(200);
        Assert.False(claim.IsCompleted);
        go.SetResult();
        await removal;
        Assert.True(await claim.WaitAsync(TimeSpan.FromSeconds(20)));
    }

    // Existing rows, the owner's own grants and inherited ones carry no answer's name.
    [Theory]
    [InlineData("requested"), InlineData("granted"), InlineData("inherited")]
    public void AGrantWithoutAnAnswersName_IsNeverTakenBack(string source)
    {
        var json = $$"""[{"SecretId":"k","InheritToChildren":false,"Source":"{{source}}","SourceSessionId":null}]""";
        var session = new SessionRecord { Id = "s", Owner = "owner", Title = "t", CallbackToken = "x", SecretGrantIdsJson = json, SecretCeilingJson = """["k"]""" };
        Assert.False(SessionSecretGrants.AnswerRequest(session, "k", "one"));
        Assert.False(SessionSecretGrants.WithdrawAnswer(session, "k", "one"));
        Assert.False(SessionSecretGrants.WithdrawAnswer(session, "k", ""));
        Assert.Equal((json, """["k"]"""), (session.SecretGrantIdsJson, session.SecretCeilingJson));
    }

    // The owner saves the session's secrets with this one in them while the answer is still being delivered.
    [Theory]
    [InlineData(false), InlineData(true)]
    public async Task AGrantTheOwnerSavedMeanwhile_AndItsSecret_StayWhenTheAnswerDoesNotStand(bool newSecret)
    {
        await using var c = await StartAsync("file");
        var id = c.SecretId;
        var requests = Around<ISecretRequestStore>(c.Requests, "CompleteAsync", async () =>
        {
            id = Assert.Single(SessionSecretGrants.Ids(c.Rig.Record.SecretGrantIdsJson));
            await c.Rig.Service.UpdateSessionAsync("owner", "sid", new UpdateSessionRequest { SecretGrants = [new(id)] });
            await c.Requests.GiveUpAsync("r1");
        });

        var outcome = await Task.Run(() => Answers(c, requests).ProvideAsync(c.Request, "owner", newSecret ? null : id,
            newSecret ? new("ANOTHER", "file", After, null) : null, CancellationToken.None));

        Assert.Equal(SecretRequestAnswers.Result.Closed, outcome.Result);
        Assert.Equal([id], SessionSecretGrants.Ids(c.Rig.Record.SecretGrantIdsJson));
        await c.Rig.Service.SyncSessionSecretsAsync("owner");
        Assert.Equal(newSecret ? After : Before, c.Copy[newSecret ? "ANOTHER" : "THE_SECRET"]);
    }

    private static readonly TimeSpan Soon = TimeSpan.FromSeconds(20);

    /// <summary>A session with a live request, everything in Postgres but the cluster.</summary>
    private sealed record Moved(PostgresSharingDatabase Database, ScheduleClusterRig Rig, PostgresSecretRequestStore Requests,
        KubernetesSessionService Service, string SecretId) : IAsyncDisposable
    {
        public static async Task<Moved> StartAsync()
        {
            var database = await PostgresSharingDatabase.CreateAsync();
            var c = await SecretRequestDeliveryTests.StartAsync("file");
            await database.Sessions.UpsertAsync(c.Rig.Record);
            var requests = new PostgresSecretRequestStore(database.Configuration);
            await requests.InitializeAsync();
            await requests.CreateAsync(c.Request);
            var service = c.Rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration));
            // As after a handover with stored credentials: the next owner has the secret under the same id.
            await service.CopyCredentialsAsync("owner", "next");
            return new(database, c.Rig, requests, service, c.SecretId);
        }
        /// <summary>What an answer had written when its backend ended: claimed and granted, not completed.</summary>
        public async Task DeliverAsync()
        {
            Assert.True(await Requests.ClaimAsync("r1", "owner", "one", "owner", SecretId, new(false, "one")));
            await Service.GrantSessionSecretAsync("owner", "sid", SecretId, new("r1", "one"));
            Assert.Equal(Before, Rig.Copy("file")["THE_SECRET"]);
        }
        /// <summary>The two rows alone, as a backend of an earlier version moves them.</summary>
        public async Task HandOverAsync()
        {
            await using var connection = new Npgsql.NpgsqlConnection(Database.Configuration["ConnectionStrings:Postgres"]);
            await connection.OpenAsync();
            await using var move = new Npgsql.NpgsqlCommand("UPDATE sessions SET owner = 'next'; UPDATE secret_requests SET owner = 'next'", connection);
            Assert.Equal(2, await move.ExecuteNonQueryAsync());
        }
        public SecretRequestAnswers Answers(ISecretRequestStore? requests = null) => new(requests ?? Requests, Service, Database.Sessions);
        public async Task<IReadOnlyList<string>> GrantsAsync() => SessionSecretGrants.Ids((await Database.Sessions.GetByIdAsync("sid"))!.SecretGrantIdsJson);
        public async Task AssertTakenBackAsync(string owner)
        {
            Assert.Empty(await GrantsAsync());
            Assert.False(Rig.Copy("file").ContainsKey("THE_SECRET"));
            var request = (await Requests.GetAsync("r1"))!;
            Assert.Equal((SecretRequest.Pending, owner, null), (request.Status, request.Owner, request.Undo));
        }
        public async ValueTask DisposeAsync() { await Rig.DisposeAsync(); await Database.DisposeAsync(); }
    }

    private static DateTime Later => DateTime.UtcNow.AddMinutes(1);

    [PostgreSqlTheory]
    [InlineData(false), InlineData(true)]
    public async Task OnPostgres_AnInterruptedAnswer_IsTakenBackForTheOwnerTheSessionHasThen(bool handedOver)
    {
        await using var c = await Moved.StartAsync();
        await c.DeliverAsync();
        if (handedOver) await c.HandOverAsync();

        Assert.Equal(1, await c.Answers().RecoverAsync(Later, default));

        await c.AssertTakenBackAsync(handedOver ? "next" : "owner");
    }

    [PostgreSqlTheory]
    // After the sweep has read the request, or after it withdrew the grant and before it closed the request.
    [InlineData("RenewAsync", true), InlineData("ReleaseAsync", false)]
    public async Task OnPostgres_AHandoverDuringTheWithdrawal_LeavesItToTheNextSweep(string before, bool grantLeft)
    {
        await using var c = await Moved.StartAsync();
        await c.DeliverAsync();

        await c.Answers(Around<ISecretRequestStore>(c.Requests, before, c.HandOverAsync)).RecoverAsync(Later, default);

        var request = (await c.Requests.GetAsync("r1"))!;
        Assert.Equal((SecretRequest.Providing, "next"), (request.Status, request.Owner));
        Assert.NotNull(request.Undo);
        Assert.Equal(grantLeft, (await c.GrantsAsync()).Contains(c.SecretId));

        await c.Answers().RecoverAsync(Later, default);
        await c.AssertTakenBackAsync("next");
    }

    [PostgreSqlFact]
    public async Task OnPostgres_AnAnswerForThePreviousOwner_GetsNoClaim()
    {
        await using var c = await Moved.StartAsync();
        var request = (await c.Requests.GetAsync("r1"))!;
        await c.HandOverAsync();

        Assert.False(await c.Requests.ClaimAsync("r1", request.Owner, "one", "owner", c.SecretId, new(false, "one")));

        Assert.Equal(SecretRequest.Pending, (await c.Requests.GetAsync("r1"))!.Status);
        Assert.Empty(await c.GrantsAsync());
        // The new owner answers as usual.
        var outcome = await c.Answers().ProvideAsync((await c.Requests.GetAsync("r1"))!, "next", c.SecretId, null, default);
        Assert.Equal(SecretRequestAnswers.Result.Provided, outcome.Result);
        Assert.Equal([c.SecretId], await c.GrantsAsync());
    }

    // Settings are saved while the secret of an answer that did not stand is being removed: the save had
    // found the secret, the removal had found it unused.
    [PostgreSqlTheory]
    [InlineData("selection"), InlineData("grant")]
    public async Task OnPostgres_SettingsSavedDuringARemoval_AreRefused_AndSavedBefore_KeepTheSecret(string how)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await using var c = await StartAsync("file");
        await database.Sessions.UpsertAsync(c.Rig.Record);
        var requests = new PostgresSecretRequestStore(database.Configuration);
        await requests.InitializeAsync();
        var service = c.Rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration));
        var other = (await service.UpsertSessionSecretAsync("owner", new("ANOTHER", "file", Before, null))).Id;
        Task SaveAsync(string id) => service.UpdateSessionAsync("owner", "sid", how == "grant" ? new() { SecretGrants = [new(id)] } : new() { SecretIds = [id] });
        Task RemoveAsync(string id) => requests.RemoveSecretAsync(id, "one", () => service.RemoveUnusedSecretAsync("owner", id));

        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        c.Rig.HoldNext = ("usersecrets-u-4c1029697ee35871", arrived, release);
        var removal = RemoveAsync(c.SecretId);
        await arrived.Task.WaitAsync(Soon);
        var save = SaveAsync(c.SecretId);
        await Task.Delay(400);
        Assert.False(save.IsCompleted);
        release.SetResult();
        await removal.WaitAsync(Soon);
        Assert.Contains(c.SecretId, (await Assert.ThrowsAsync<ArgumentException>(() => save.WaitAsync(Soon))).Message);
        var stored = (await database.Sessions.GetAsync("owner", "sid"))!;
        Assert.DoesNotContain(c.SecretId, $"{stored.SecretIdsJson}{stored.SecretGrantIdsJson}");

        await SaveAsync(other);
        await RemoveAsync(other);
        Assert.Contains(await service.ListSessionSecretsAsync("owner"), s => s.Id == other);
        Assert.Equal(Before, c.Copy["ANOTHER"]);
    }

    // The other places that save a selection, each at the store.
    [PostgreSqlFact]
    public async Task OnPostgres_NoSelectionIsSaved_WithASecretBeingRemoved()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var requests = new PostgresSecretRequestStore(database.Configuration);
        await requests.InitializeAsync();
        SessionRecord Session(string id) => new() { Id = id, Owner = "owner", Title = "t", AgentSessionId = "a", CallbackToken = id };
        await database.Sessions.UpsertAsync(Session("s"));
        var project = await database.Projects.CreateAsync("owner", new("before", null, ["kept"]));
        TaskCompletionSource removing = new(TaskCreationOptions.RunContinuationsAsynchronously), go = new(TaskCreationOptions.RunContinuationsAsynchronously);
        using var stop = new CancellationTokenSource();
        var removal = requests.RemoveSecretAsync("gone", "one", async () => { removing.SetResult(); await go.Task; return true; }, stop.Token);
        Task[] saves;
        try
        {
            if (await Task.WhenAny(removing.Task, removal, Task.Delay(Soon)) != removing.Task)
            {
                stop.Cancel();
                Assert.Fail($"Removal did not enter its callback within {Soon}. Check the lock for 'gone'.");
            }

            saves = [
                database.Projects.CreateAsync("owner", new("new", null, ["kept", "gone"])),
                database.Projects.UpdateAsync("owner", project.Id, new(null, null, null, ["gone", "kept"])),
                database.Sessions.UpsertSelectingAsync(Session("created"), ["gone"]),
                database.Sessions.TryUpdateSecretGrantsAsync("owner", "s", new(null, null), new(SessionSecretGrants.Serialize([new("gone", false, "granted")]), null))];
            // What does not select it goes on meanwhile.
            await database.Projects.UpdateAsync("owner", project.Id, new("renamed", null, null, ["kept"])).WaitAsync(Soon);
            await database.Sessions.UpsertSelectingAsync(Session("s"), ["kept"]).WaitAsync(Soon);
            await Task.Delay(300);
            Assert.DoesNotContain(saves, s => s.IsCompleted);
        }
        finally
        {
            // Otherwise a failed assertion leaves the transaction holding up schema cleanup.
            go.TrySetResult();
            try { await removal.WaitAsync(Soon); }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        }

        foreach (var save in saves) await Assert.ThrowsAsync<ArgumentException>(() => save.WaitAsync(Soon));
        var left = Assert.Single(await database.Projects.ListAsync("owner"));
        Assert.Equal(("renamed", "kept"), (left.Name, Assert.Single(left.SecretIds!)));
        Assert.Null(await database.Sessions.GetAsync("owner", "created"));
        Assert.Null((await database.Sessions.GetAsync("owner", "s"))!.SecretGrantIdsJson);

        // A removal that left the secret stored closes nothing.
        await requests.RemoveSecretAsync("used", "one", () => Task.FromResult(false));
        await database.Projects.UpdateAsync("owner", project.Id, new(null, null, null, ["used"]));
    }

    // The copies follow the stored owner, so without a check the answer would count as delivered although the
    // new owner's store has no such secret. The grant that moved along is taken back by the sweep.
    [PostgreSqlTheory]
    [InlineData("file", true, false), InlineData("env", true, false), InlineData("file", false, false), InlineData("env", false, false)]
    [InlineData("file", true, true), InlineData("env", true, true)]
    public async Task OnPostgres_AHandoverAfterTheGrant_DoesNotCountAsDelivered(string delivery, bool handedOver, bool newSecret)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretCeilingJson = SessionSecretSelection.Serialize([]);
        await database.Sessions.UpsertAsync(c.Rig.Record);
        var requests = new PostgresSecretRequestStore(database.Configuration);
        await requests.InitializeAsync();
        await requests.CreateAsync(c.Request);
        var inner = new PostgresSessionSecretCopyLock(database.Configuration);
        var moved = false;
        var service = c.Rig.CreateService(database, RuntimeProofProxy.Make<ISessionSecretCopyLock>((method, args) =>
        {
            // The grant is stored and its copies are about to be written. Storing a new secret takes the lock too, before that.
            if (handedOver && !moved && method.Name == "AcquireAsync"
                && SessionSecretGrants.Parse(database.Sessions.GetAsync("owner", "sid").Result!.SecretGrantIdsJson).Count > 0)
            {
                moved = true;
                using var connection = new Npgsql.NpgsqlConnection(database.Configuration.GetConnectionString("Postgres"));
                connection.Open();
                using var move = new Npgsql.NpgsqlCommand("UPDATE sessions SET owner='next' WHERE id='sid'; UPDATE secret_requests SET owner='next' WHERE id='r1'", connection);
                Assert.Equal(2, move.ExecuteNonQuery());
            }
            return method.Invoke(inner, args);
        }));
        var answers = new SecretRequestAnswers(requests, service, database.Sessions);
        var before = (await service.ListSessionSecretsAsync("owner")).Select(s => s.Id).ToList();

        var outcome = await Task.Run(() => answers.ProvideAsync(c.Request, "owner",
            newSecret ? null : c.SecretId, newSecret ? new("THE_SECRET", delivery, After, null) : null, CancellationToken.None));

        if (!handedOver)
        {
            Assert.Equal(SecretRequestAnswers.Result.Provided, outcome.Result);
            Assert.Equal(Before, c.Copy["THE_SECRET"]);
            Assert.Equal(SecretRequest.Provided, (await requests.GetAsync("r1"))!.Status);
            return;
        }
        Assert.Equal((SecretRequestAnswers.Result.NotFound, SecretRequestAnswers.Cleanup.Pending), (outcome.Result, outcome.Cleanup));
        Assert.Equal(SecretRequest.Providing, (await requests.GetAsync("r1"))!.Status);
        Assert.NotEmpty(SessionSecretGrants.Parse((await database.Sessions.GetAsync("next", "sid"))!.SecretGrantIdsJson));
        // The new value of an answer that does not stand is not kept for the previous owner either.
        Assert.Equal(before, (await service.ListSessionSecretsAsync("owner")).Select(s => s.Id));

        Assert.Equal(1, await answers.RecoverAsync(DateTime.UtcNow.AddMinutes(1), CancellationToken.None));

        var stored = (await database.Sessions.GetAsync("next", "sid"))!;
        Assert.Empty(SessionSecretGrants.Parse(stored.SecretGrantIdsJson));
        Assert.Empty(SessionSecretSelection.Parse(stored.SecretCeilingJson)!);
        Assert.Empty(c.Copy);
        Assert.Equal(SecretRequest.Pending, (await requests.GetAsync("r1"))!.Status);
    }
}
