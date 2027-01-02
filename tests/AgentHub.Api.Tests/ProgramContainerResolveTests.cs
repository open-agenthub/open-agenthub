using System.Diagnostics;
using System.Reflection;
using k8s;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// Builds the real container from Program.cs and resolves every singleton and hosted service
/// (#371). A dependency cycle through a factory registration (<c>sp => sp.GetRequiredService&lt;X&gt;()</c>)
/// is invisible to ValidateOnBuild and to the container's own cycle check; resolving it deadlocks
/// on the container's singleton lock instead of throwing. Only resolving, with a timeout, finds it.
/// </summary>
public sealed class ProgramContainerResolveTests
{
    private static readonly TimeSpan PerService = TimeSpan.FromSeconds(10);
    private static readonly AsyncLocal<bool> Capturing = new();

    /// <summary>Every client the hub registers, and one nobody has registered: no path of a request reaches the log, a
    /// failed one is still seen (#1163).</summary>
    [Fact]
    public async Task No_client_writes_the_address_of_a_request_into_the_log()
    {
        using var listener = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
        listener.Start();
        var at = $"http://127.0.0.1:{((System.Net.IPEndPoint)listener.LocalEndpoint).Port}";
        _ = Task.Run(async () =>
        {
            while (true)
            {
                using var connection = await listener.AcceptTcpClientAsync();
                var stream = connection.GetStream();
                await stream.ReadAtLeastAsync(new byte[4096], 1);
                await stream.WriteAsync("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"u8.ToArray());
            }
        });

        using var kubeconfig = KubeconfigIfMissing.Create();
        var log = new N8nNotifierTests.Lines();
        var (services, provider) = BuildProgramContainer([.. Arguments(chatEnabled: true), "--Logging:LogLevel:Default=Trace"],
            added => added.AddSingleton<Microsoft.Extensions.Logging.ILoggerProvider>(log));
        // A client without options of its own is not in this list. It is made like one nobody has registered.
        var clients = services.Select(service => service.ImplementationInstance)
            .OfType<Microsoft.Extensions.Options.ConfigureNamedOptions<Microsoft.Extensions.Http.HttpClientFactoryOptions>>()
            .Select(options => options.Name).OfType<string>().Append("").Append("registered-nowhere").Distinct().ToList();
        // That the list is found at all.
        Assert.Superset(new HashSet<string> { "mcp-gateway", "IAgentPodRequests", "IBrowserRuntimeClient", "dictation" }, clients.ToHashSet());

        var factory = provider.GetRequiredService<IHttpClientFactory>();
        foreach (var name in clients)
        {
            log.Written.Clear();
            using (await factory.CreateClient(name).GetAsync($"{at}/path-of-the-request?query-of-the-request")) { }
            await Assert.ThrowsAsync<HttpRequestException>(() => factory.CreateClient(name).GetAsync("http://127.0.0.1:1/path-of-the-request"));
            var written = log.Written.ToList();
            Assert.DoesNotContain(written, line => line.Contains("of-the-request"));
            Assert.Single(written, line => line.Contains("GET request to 127.0.0.1 was answered with 404"));
            Assert.Single(written, line => line.Contains("GET request to 127.0.0.1 failed: ConnectionError"));
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void Every_singleton_and_hosted_service_resolves(bool chatEnabled)
    {
        using var kubeconfig = KubeconfigIfMissing.Create();
        var (services, provider) = BuildProgramContainer(Arguments(chatEnabled));

        var failures = new List<string>();
        var constructorFailures = new List<string>();
        var types = services
            .Where(d => d.Lifetime == ServiceLifetime.Singleton && !d.ServiceType.IsGenericTypeDefinition)
            .Select(d => d.ServiceType)
            .Append(typeof(IEnumerable<IHostedService>))
            .Distinct()
            .ToList();
        foreach (var type in types)
        {
            var resolve = Task.Run(() => provider.GetService(type));
            try
            {
                if (!resolve.Wait(PerService))
                {
                    failures.Add($"{type.FullName}: no result after {PerService.TotalSeconds:0}s (dependency cycle through a factory?)");
                    // The deadlocked resolution holds the container's lock; nothing after it can resolve.
                    break;
                }
            }
            catch (AggregateException e) when (e.InnerException is InvalidOperationException { Message: var m } && m.Contains("circular", StringComparison.OrdinalIgnoreCase))
            {
                failures.Add($"{type.FullName}: {m}");
            }
            catch (AggregateException e)
            {
                // Some constructors reach for things this test does not provide (a database on a
                // closed port). Their dependencies were resolved before the constructor ran, which
                // is all a cycle needs to show up; the list only explains a failure below.
                constructorFailures.Add($"{type.Name}: {e.InnerException?.GetType().Name}");
            }
        }

        Assert.True(failures.Count == 0, string.Join("\n", failures) +
            "\nConstructors that threw (expected without a database): " + string.Join(", ", constructorFailures));
    }

    private static string[] Arguments(bool chatEnabled)
    {
        var certificate = DataProtectionProof.Scenario.Certificate();
        var args = new List<string>
        {
            "--ConnectionStrings:Postgres=Host=127.0.0.1;Port=1;Username=unused;Database=unused",
            "--Auth:ApiKey=" + Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(24)),
            "--DataProtection:CertificatePem=" + certificate.Certificate,
            "--DataProtection:PrivateKeyPem=" + certificate.Key,
            "--AgentHub:Namespace=agenthub-sessions",
            "--Browser:Enabled=false",
            "--environment=Production"
        };
        if (chatEnabled)
            args.AddRange([
                "--Chat:Telegram:Enabled=true", "--Chat:Telegram:BotToken=0:unused",
                "--Chat:Signal:Enabled=true", "--Chat:Signal:ApiUrl=http://127.0.0.1:1", "--Chat:Signal:Number=+10000000000"
            ]);

        return args.ToArray();
    }

    private static (IServiceCollection Services, IServiceProvider Provider) BuildProgramContainer(string[] args, Action<IServiceCollection>? add = null)
    {
        IServiceCollection? services = null;
        IServiceProvider? provider = null;
        using var subscription = DiagnosticListener.AllListeners.Subscribe(new ListenerObserver(listener =>
        {
            if (listener.Name != "Microsoft.Extensions.Hosting") return;
            listener.Subscribe(new EventObserver(e =>
            {
                // Other tests build hosts in parallel; only the one Program builds on this flow counts.
                if (!Capturing.Value) return;
                // Raised before the builder applies its configuration, so this callback sees the
                // finished service collection.
                if (e.Key == "HostBuilding" && e.Value is IHostBuilder builder)
                    builder.ConfigureServices(collection => { services = collection; add?.Invoke(collection); });
                if (e.Key == "HostBuilt" && e.Value is IHost host)
                {
                    provider = host.Services;
                    // Stop Program right after Build: nothing after it (schema, Run) belongs to this test.
                    throw new StopProgram();
                }
            }));
        }));

        var entry = typeof(AgentHub.Api.Persistence.SchemaMigrationLock).Assembly.EntryPoint!;
        Capturing.Value = true;
        var stopped = false;
        try
        {
            entry.Invoke(null, [args]);
        }
        catch (TargetInvocationException e) when (Unwrap(e) is StopProgram)
        {
            stopped = true;
        }
        finally { Capturing.Value = false; }
        Assert.True(stopped, "Program ran to completion without building its host.");

        Assert.NotNull(services);
        Assert.NotNull(provider);
        return (services!, provider!);
    }

    private static Exception Unwrap(Exception e)
    {
        while (e is TargetInvocationException or AggregateException && e.InnerException is not null) e = e.InnerException!;
        return e;
    }

    private sealed class StopProgram : Exception;

    private sealed class ListenerObserver(Action<DiagnosticListener> onNext) : IObserver<DiagnosticListener>
    {
        public void OnNext(DiagnosticListener value) => onNext(value);
        public void OnError(Exception error) { }
        public void OnCompleted() { }
    }

    private sealed class EventObserver(Action<KeyValuePair<string, object?>> onNext) : IObserver<KeyValuePair<string, object?>>
    {
        public void OnNext(KeyValuePair<string, object?> value) => onNext(value);
        public void OnError(Exception error) { }
        public void OnCompleted() { }
    }

    /// <summary>
    /// The Kubernetes clients read the default kubeconfig in their constructors. Writes a stand-in
    /// that points nowhere when there is none, and removes only what it wrote; a real one is left alone.
    /// </summary>
    private sealed class KubeconfigIfMissing : IDisposable
    {
        private readonly string? _written;
        private readonly string? _createdDirectory;

        private KubeconfigIfMissing(string? written, string? createdDirectory)
        {
            _written = written;
            _createdDirectory = createdDirectory;
        }

        public static KubeconfigIfMissing Create()
        {
            var path = KubernetesClientConfiguration.KubeConfigDefaultLocation;
            if (File.Exists(path)) return new(null, null);
            var directory = Path.GetDirectoryName(path)!;
            var created = Directory.Exists(directory) ? null : directory;
            Directory.CreateDirectory(directory);
            File.WriteAllText(path, """
                apiVersion: v1
                kind: Config
                clusters: [{name: none, cluster: {server: "http://127.0.0.1:1"}}]
                users: [{name: none, user: {token: unused}}]
                contexts: [{name: none, context: {cluster: none, user: none, namespace: agenthub-sessions}}]
                current-context: none
                """);
            return new(path, created);
        }

        public void Dispose()
        {
            if (_written is not null) File.Delete(_written);
            if (_createdDirectory is not null) Directory.Delete(_createdDirectory);
        }
    }
}
