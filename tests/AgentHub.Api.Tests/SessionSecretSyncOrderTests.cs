using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// Two writers of one session's copies at once, one held at the API server until the other is done.
/// The copies follow the store and the grants as they are now
/// (docs/session-secrets.md).
/// </summary>
public class SessionSecretSyncOrderTests
{
    private const string One = "synthetic-value-one", Two = "synthetic-value-two";

    private static async Task<(ScheduleClusterRig Rig, string Id)> StartAsync(string delivery)
    {
        var rig = await ScheduleClusterRig.Start();
        rig.Record.Mode = SessionMode.Interactive;
        rig.Record.ProjectId = null;
        rig.LivePod = true;
        var id = (await rig.Service.UpsertSessionSecretAsync("owner", new("THE_SECRET", delivery, One, null))).Id;
        rig.SeedCopies();
        await rig.Service.GrantSessionSecretAsync("owner", "sid", id);
        rig.CopyWrites.Clear();
        return (rig, id);
    }

    private static string CopyName(string delivery) => delivery == "file" ? SessionSecretDeliveryFactory.FilesSecretName("sid") : SessionSecretDeliveryFactory.EnvSecretName("sid");
    private static Dictionary<string, string> Copy(ScheduleClusterRig rig, string delivery) => delivery == "file" ? rig.FileCopy : rig.EnvCopy;

    private static async Task HeldAsync(ScheduleClusterRig rig, string delivery, Func<Task> first, Func<Task> second)
    {
        TaskCompletionSource arrived = new(TaskCreationOptions.RunContinuationsAsynchronously), release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        rig.HoldNext = (CopyName(delivery), arrived, release);
        var late = first();
        await arrived.Task.WaitAsync(TimeSpan.FromSeconds(10));
        try { await second(); }
        finally { release.SetResult(); }
        await late;
    }

    [Theory]
    [InlineData("file", false), InlineData("env", false), InlineData("file", true), InlineData("env", true)]
    public async Task CopiesFollowTheCurrentValue(string delivery, bool grant)
    {
        var (rig, id) = await StartAsync(delivery);
        await using var _ = rig;

        await HeldAsync(rig, delivery,
            () => grant ? rig.Service.GrantSessionSecretAsync("owner", "sid", id) : rig.Service.SyncSessionSecretsAsync("owner"),
            () => rig.Service.UpsertSessionSecretAsync("owner", new("THE_SECRET", delivery, Two, null, id)));

        Assert.Equal(Two, Copy(rig, delivery)["THE_SECRET"]);
        var applied = rig.CopyWrites.Where(w => !w.Refused && w.Data.ContainsKey("THE_SECRET")).Select(w => w.Data["THE_SECRET"]).ToList();
        Assert.DoesNotContain(One, applied.SkipWhile(v => v != Two));
    }

    [Theory]
    [InlineData("file", false), InlineData("env", false), InlineData("file", true), InlineData("env", true)]
    public async Task CopiesFollowTheCurrentGrants(string delivery, bool delete)
    {
        var (rig, id) = await StartAsync(delivery);
        await using var _ = rig;

        await HeldAsync(rig, delivery, () => rig.Service.SyncSessionSecretsAsync("owner"),
            () => delete ? rig.Service.DeleteSessionSecretAsync("owner", id) : rig.Service.WithdrawAnsweredSecretAsync("owner", "sid", id, false));

        Assert.False(Copy(rig, delivery).ContainsKey("THE_SECRET"));
    }

    // Without copies there is no version to compare: they are created while the store changes.
    [Theory]
    [InlineData("file"), InlineData("env")]
    public async Task CopiesBeingCreated_FollowTheStore(string delivery)
    {
        var (rig, id) = await StartAsync(delivery);
        await using var _ = rig;
        rig.DropCopies();

        await HeldAsync(rig, delivery, () => rig.Service.GrantSessionSecretAsync("owner", "sid", id),
            async () => { await rig.Service.DeleteSessionSecretAsync("owner", id); rig.DropCopies(); });

        Assert.False(Copy(rig, delivery).ContainsKey("THE_SECRET"));
    }
}
