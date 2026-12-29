using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// An answer that gives a stored secret a new value delivers that value and no other
/// (docs/session-secrets.md). Runs the real session service against an API server that records every
/// write to the session's copies, since a consumer can read each of them.
/// </summary>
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
        await StoredGrantsAsync(c, c.Rig.Service, () => Task.FromResult(c.Rig.Record));
    }

    [PostgreSqlTheory]
    [InlineData("file"), InlineData("env")]
    public async Task OnPostgres_AnAnswerIsInTheStoredGrants_AndOneTakenBackIsNot(string delivery)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        await using var c = await StartAsync(delivery);
        c.Rig.Record.SecretCeilingJson = SessionSecretSelection.Serialize([]);
        await database.Sessions.UpsertAsync(c.Rig.Record);
        await StoredGrantsAsync(c, c.Rig.CreateService(database, new PostgresSessionSecretCopyLock(database.Configuration)),
            async () => (await database.Sessions.GetAsync("owner", "sid"))!);
    }

    private static async Task StoredGrantsAsync(Case c, KubernetesSessionService service, Func<Task<SessionRecord>> stored)
    {
        var records = RuntimeProofProxy.Make<ISessionStore>((method, _) => method.Name == "GetAsync" ? StoredAsync() : null);
        async Task<SessionRecord?> StoredAsync() => await stored();
        var answers = new SecretRequestAnswers(c.Requests, service, records);
        async Task<SecretRequestAnswers.Outcome> AnswerAsync() => await answers.ProvideAsync((await c.Requests.GetAsync("r1"))!,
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
}
