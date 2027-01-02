using AgentHub.Api.Files;
using AgentHub.Api.Licensing;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A failed pass of a background service is followed by the next one. An exception that leaves ExecuteAsync
/// stops the whole hub (#930).</summary>
public class BackgroundPassTests
{
    [Fact]
    public void OnlyTheHubsOwnShutdownEndsAService()
    {
        using var stopping = new CancellationTokenSource();
        Assert.True(BackgroundPass.GoesOn(new DatabaseBusyException(), stopping.Token));
        // What HttpClient throws when a request runs out of time.
        Assert.True(BackgroundPass.GoesOn(new TaskCanceledException(), stopping.Token));
        Assert.False(BackgroundPass.GoesOn(new OutOfMemoryException(), stopping.Token));
        stopping.Cancel();
        Assert.False(BackgroundPass.GoesOn(new TaskCanceledException(), stopping.Token));
        Assert.True(BackgroundPass.GoesOn(new DatabaseBusyException(), stopping.Token));
    }

    [Fact]
    public async Task TheOfficePreview_GoesOnAfterABusyDatabase()
    {
        var calls = 0;
        var registry = RuntimeProofProxy.Make<ISessionFileRegistry>((method, _) => method.Name != nameof(ISessionFileRegistry.ClaimPreviewAsync) ? null
            : Interlocked.Increment(ref calls) == 1 ? Task.FromException<SessionFileRecord?>(new DatabaseBusyException()) : Task.FromResult<SessionFileRecord?>(null));
        var options = new SessionFileOptions { OfficePreview = new() { Enabled = true } };
        await GoesOn(new SessionFilePreviewWorker(registry, null!, null!, null!, options, NullLogger<SessionFilePreviewWorker>.Instance), () => calls);
    }

    [Fact]
    public async Task TheLicenceRefresh_GoesOnAfterATimeout()
    {
        var calls = 0;
        var license = RuntimeProofProxy.Make<IEnterpriseLicense>((method, _) => method.Name != nameof(IEnterpriseLicense.ReloadAsync) ? null
            : Interlocked.Increment(ref calls) == 1 ? Task.FromException(new TaskCanceledException()) : Task.CompletedTask);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["Ee:License:RefreshSeconds"] = "5" }).Build();
        await GoesOn(new LicenseRefresher(license, config, NullLogger<LicenseRefresher>.Instance), () => calls);
    }

    private static async Task GoesOn(BackgroundService service, Func<int> calls)
    {
        await service.StartAsync(CancellationToken.None);
        for (var end = DateTime.UtcNow.AddSeconds(30); calls() < 2 && DateTime.UtcNow < end && !service.ExecuteTask!.IsCompleted;) await Task.Delay(20);
        Assert.False(service.ExecuteTask!.IsFaulted || service.ExecuteTask.IsCompleted, service.ExecuteTask.Exception?.ToString());
        Assert.True(calls() >= 2);
        await service.StopAsync(CancellationToken.None);
        service.Dispose();
    }
}
