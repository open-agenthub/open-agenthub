using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using AgentHub.Api.Agents;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using k8s;
using k8s.Autorest;
using k8s.Models;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Failed Kubernetes writes are reported and logged by kind and status. The API server
/// here answers with the submitted object, as text and as base64.</summary>
public class KubernetesSecretWritesTests
{
    private const string Value = "synthetic-echo-value-0123456789";
    private static readonly string[] Forms =
        [Value, .. new[] { 0, 1, 2 }.Select(i => Convert.ToBase64String(Encoding.UTF8.GetBytes(new string('x', i) + Value))[(i == 0 ? 0 : 4)..^4])];

    private static void AssertClean(string text) => Assert.All(Forms, form => Assert.DoesNotContain(form, text));

    [Fact]
    public async Task EveryKindOfWrite_FailsWithItsStatusOnly()
    {
        await using var rig = await EchoRig.StartAsync();
        var service = rig.Schedule.Service;
        var git = new KubernetesGitTokenStore(rig.Schedule.Cluster, "proof");
        // Stored for the handover before writes are refused.
        await service.StoreCredentialsAsync("from", new UserCredentials { AnthropicApiKey = Value });
        rig.Schedule.EchoRefusedWrites = true;
        var login = JsonSerializer.Serialize(new { claudeAiOauth = new { accessToken = Value, refreshToken = Value, expiresAt = 4102444800000, scopes = new[] { "user:inference" } } });
        var writes = new Dictionary<string, Func<Task>>
        {
            ["credentials"] = () => service.StoreCredentialsAsync("owner", new UserCredentials { AnthropicApiKey = Value }),
            ["git token"] = () => service.UpsertGitPatAsync("owner", new UpsertGitPatRequest { Kind = "gitlab", Host = "git.example.com", Token = Value }),
            ["guarded git token"] = () => service.UpsertGitPatAsync("owner", new UpsertGitPatRequest { Kind = "gitlab", Host = "git.example.com", Token = Value, ExpectedId = "none" }),
            ["replaced git token"] = () => service.UpsertGitPatAsync("from", new UpsertGitPatRequest { Kind = "gitlab", Host = "git.example.com", Token = Value, ExpectedId = "none" }),
            ["provider login"] = () => service.StoreProviderLoginAsync("owner", AgentKind.Claude, login, null, null),
            ["stored secret"] = () => service.UpsertSessionSecretAsync("owner", new("A", "env", Value, null)),
            ["git provider token"] = () => git.TryWriteAsync(new GitTokenSnapshot("owner", new Dictionary<string, byte[]>(), null),
                new Dictionary<string, byte[]> { ["k"] = Encoding.UTF8.GetBytes(Value) }, default),
            ["owner handover"] = () => service.CopyCredentialsAsync("from", "to"),
        };
        foreach (var (name, write) in writes)
        {
            var error = await Assert.ThrowsAnyAsync<Exception>(write);
            AssertClean(error.ToString());
            Assert.True(error.ToString().Contains("422"), $"{name}: {error.Message}");
            if (error is HttpOperationException failure)
            {
                Assert.Equal(HttpStatusCode.UnprocessableEntity, failure.Response.StatusCode);
                AssertClean(failure.Response.Content + failure.Request?.Content);
            }
        }
    }

    [Fact]
    public async Task AConflictStillReadsAsAConflict()
    {
        await using var rig = await EchoRig.StartAsync();
        var secret = new V1Secret { Metadata = new() { Name = "creds-x" }, Data = new Dictionary<string, byte[]>() };
        await rig.Schedule.Cluster.CreateSecretAsync(secret, "proof");
        var error = await Assert.ThrowsAsync<HttpOperationException>(() => rig.Schedule.Cluster.CreateSecretAsync(secret, "proof"));
        Assert.Equal(HttpStatusCode.Conflict, error.Response.StatusCode);
    }

    [Fact]
    public async Task UnhandledFailures_AreLoggedByStatus_AndAnsweredWithoutDetails()
    {
        await using var rig = await EchoRig.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(rig.App.Urls.Single()) };

        foreach (var path in new[] { "/raw", "/wrapped", "/caught" })
        {
            rig.Lines.Clear();
            var answer = await client.GetAsync(path);
            AssertClean(await answer.Content.ReadAsStringAsync());
            for (var i = 0; i < 40 && rig.Lines.IsEmpty; i++) await Task.Delay(25);
            var log = string.Join("\n", rig.Lines);
            AssertClean(log);
            Assert.Contains("status 422", log);
            // Still enough to find the call.
            Assert.Contains(nameof(EchoRig.RawPodAsync), log);
        }
        // Everything else is logged as it is.
        rig.Lines.Clear();
        await client.GetAsync("/other");
        for (var i = 0; i < 40 && rig.Lines.IsEmpty; i++) await Task.Delay(25);
        Assert.Contains("an ordinary error", string.Join("\n", rig.Lines));
    }

    [Fact]
    public void SecretsAreOnlyWrittenThroughTheSharedMethods()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (!Directory.Exists(Path.Join(root!.FullName, "backend", "Services"))) root = root.Parent;
        var direct = new[] { "backend", "ee" }.Select(d => Path.Join(root.FullName, d)).Where(Directory.Exists)
            .SelectMany(d => Directory.EnumerateFiles(d, "*.cs", SearchOption.AllDirectories))
            .Where(f => !f.Contains($"{Path.DirectorySeparatorChar}obj{Path.DirectorySeparatorChar}")
                && Regex.IsMatch(File.ReadAllText(f), "(Create|Replace|Patch)NamespacedSecret"))
            .Select(Path.GetFileName);
        Assert.Equal(["KubernetesSecretWrites.cs"], direct);
    }

    private sealed class EchoRig : IAsyncDisposable
    {
        public ScheduleClusterRig Schedule = null!;
        public WebApplication App = null!;
        public readonly ConcurrentQueue<string> Lines = new();

        public static async Task<EchoRig> StartAsync()
        {
            var rig = new EchoRig { Schedule = await ScheduleClusterRig.Start() };
            var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Production" });
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Logging.ClearProviders().AddProvider(new Provider(rig.Lines)).SetMinimumLevel(LogLevel.Warning);
            builder.Services.AddKubernetesFailureLogging();
            rig.App = builder.Build();
            rig.App.MapGet("/raw", rig.RawPodAsync);
            rig.App.MapGet("/wrapped", async () =>
            {
                try { await rig.RawPodAsync(); }
                catch (HttpOperationException e) { throw new InvalidOperationException("wrapped: " + e.Message, new AggregateException(e)); }
            });
            rig.App.MapGet("/caught", async (ILogger<EchoRig> log) =>
            {
                try { await rig.RawPodAsync(); }
                catch (HttpOperationException e) { log.LogWarning(e, "caught"); }
            });
            rig.App.MapGet("/other", void () => throw new InvalidOperationException("an ordinary error"));
            await rig.App.StartAsync();
            return rig;
        }

        /// <summary>A write that is not a secret's and so keeps the API server's answer.</summary>
        public async Task RawPodAsync()
        {
            Schedule.EchoRefusedWrites = true;
            await Schedule.Cluster.CoreV1.CreateNamespacedPodAsync(new V1Pod { Metadata = new() { Name = "p", Annotations = new Dictionary<string, string>
                { ["text"] = Value, ["base64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(Value)) } } }, "proof");
        }

        public async ValueTask DisposeAsync() { await App.DisposeAsync(); await Schedule.DisposeAsync(); }
    }

    private sealed class Provider(ConcurrentQueue<string> lines) : ILoggerProvider, ILogger
    {
        public ILogger CreateLogger(string categoryName) => this;
        public void Dispose() => GC.SuppressFinalize(this);
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? error, Func<TState, Exception?, string> format) =>
            lines.Enqueue($"{format(state, error)} {error} {error?.Message} {error?.StackTrace} {error?.InnerException}");
    }
}
