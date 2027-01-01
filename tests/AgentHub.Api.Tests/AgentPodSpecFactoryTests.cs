using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using k8s.Models;
using Xunit;

namespace AgentHub.Api.Tests;

public class AgentPodSpecFactoryTests
{
    [Fact]
    public void StartFilesOnlyGuardTheRequestedPods()
    {
        foreach (var agent in Enum.GetValues<AgentKind>())
        {
            var request = new CreateSessionRequest { Agent = agent, AuthMode = AgentAuthMode.ApiKey };
            OpenClawApiKeySource? source = agent == AgentKind.OpenClaw ? OpenClawApiKeySource.OpenAI : null;
            var ordinary = AgentPodSpecFactory.Build(Record(agent, request.AuthMode, SessionMode.Interactive, source), request, Context());
            Assert.DoesNotContain(ordinary.InitContainers, c => c.Name == "check-start-files");
            Assert.DoesNotContain(ordinary.Containers.Single().Env, e => e.Name == "AGENTHUB_WAIT_FOR_FILES");
            var waiting = Record(agent, request.AuthMode, SessionMode.Interactive, source, files: StartFiles.New(
                [new("one.txt", "text/plain", 5)], DateTime.UtcNow));
            var pod = AgentPodSpecFactory.Build(waiting, request, Context());
            var started = Record(agent, request.AuthMode, SessionMode.Interactive, source,
                files: waiting.StartFiles! with { Started = true, Released = "old" });
            var resumed = AgentPodSpecFactory.Build(started, request with { Mode = SessionMode.Autonomous, Prompt = "Run once" }, Context() with { StateGetUrl = "https://example.com/state" });
            Assert.DoesNotContain(resumed.Containers.Single().Env, e => e.Name == "AGENTHUB_WAIT_FOR_FILES");
            Assert.Contains(resumed.Containers.Single().Env, e => e.Name == "AGENTHUB_PROMPT" && e.Value == "Run once");
            Assert.Equal("check-start-files", pod.InitContainers.First().Name);
            Assert.Contains(pod.Containers.Single().Env, e => e.Name == "AGENTHUB_WAIT_FOR_FILES" && e.Value == "1");
        }
        var failure = SessionStartupFailure.FromPod(new V1Pod { Status = new()
        {
            InitContainerStatuses = [new() { Name = "check-start-files", Image = "runtime", ImageID = "runtime",
                State = new() { Terminated = new() { ExitCode = 1 } } }]
        } }, []);
        Assert.True(failure!.Terminal);
        Assert.Contains("too old to start with files", failure.Message);
    }

    [Theory]
    [InlineData(AgentKind.Claude, SessionMode.Interactive, true)]
    [InlineData(AgentKind.Claude, SessionMode.Autonomous, false)]
    [InlineData(AgentKind.Codex, SessionMode.Interactive, false)]
    public void OnlyInteractiveClaudeUsesTheModTake(AgentKind agent, SessionMode mode, bool expected)
    {
        var pod = Build(agent, AgentAuthMode.ApiKey, request => request with { Mode = mode });
        var env = Assert.Single(pod.Containers).Env;
        Assert.Equal(expected, env.Any(e => e.Name == "AGENTHUB_MOD_NEXT_TURN" && e.Value == "1"));
    }

    [Theory]
    [InlineData("https://collector.example.com", false)]
    [InlineData("http://callback.example.com/internal/otel", false)]
    [InlineData("http://callback/internal/otel", true)]
    [InlineData("http://callback/internal/otel/", true)]
    public void Telemetry_CustomEndpointReceivesCredentialOnlyWhenItIsTheHub(string endpoint, bool authenticated)
    {
        var context = Context();
        var pod = AgentPodSpecFactory.Build(Record(AgentKind.Claude, AgentAuthMode.ApiKey, SessionMode.Interactive),
            new CreateSessionRequest { Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey },
            context with { Runtime = context.Runtime with { TelemetryEnabled = true, TelemetryOtlpEndpoint = endpoint } });
        var env = Assert.Single(pod.Containers).Env;
        Assert.Equal(endpoint.TrimEnd('/'), env.Single(e => e.Name == "OTEL_EXPORTER_OTLP_ENDPOINT").Value);
        Assert.Equal(authenticated, env.Any(e => e.Name == "OTEL_EXPORTER_OTLP_HEADERS"));
    }

    [Theory]
    [InlineData(AgentKind.Claude)]
    [InlineData(AgentKind.Codex)]
    [InlineData(AgentKind.Cursor)]
    [InlineData(AgentKind.OpenClaw)]
    [InlineData(AgentKind.OpenCode)]
    public void Telemetry_UsesSessionCredentialOnlyForConfiguredExporter(AgentKind agent)
    {
        var context = Context();
        var record = Record(agent, AgentAuthMode.ApiKey, SessionMode.Interactive, OpenClawApiKeySource.Anthropic);
        var pod = AgentPodSpecFactory.Build(record,
            new CreateSessionRequest { Agent = agent, AuthMode = AgentAuthMode.ApiKey },
            context with { Runtime = context.Runtime with { TelemetryEnabled = true } });
        var env = Assert.Single(pod.Containers).Env;
        Assert.Contains(env, e => e.Name == "AGENTHUB_CALLBACK_TOKEN" && e.Value == record.CallbackToken);
        if (agent == AgentKind.Claude)
            Assert.Contains(env, e => e.Name == "OTEL_EXPORTER_OTLP_HEADERS" &&
                e.Value == $"X-Agent-Token={record.CallbackToken}");
        else
            Assert.DoesNotContain(env, e => e.Name.StartsWith("OTEL_EXPORTER_", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData(AgentKind.Claude)]
    [InlineData(AgentKind.Codex)]
    [InlineData(AgentKind.Cursor)]
    [InlineData(AgentKind.OpenClaw)]
    [InlineData(AgentKind.OpenCode)]
    public void TemporaryMount_IsPreparedBeforeConsumersWithoutRoot(AgentKind agent)
    {
        var pod = Build(agent, AgentAuthMode.ApiKey);
        var prepare = pod.InitContainers.First();
        Assert.Equal("prepare-tmp", prepare.Name);
        Assert.Contains("chmod 01777 /volume/tmp", prepare.Command.Last());
        Assert.Equal("/volume", Assert.Single(prepare.VolumeMounts).MountPath);
        Assert.True(prepare.SecurityContext.RunAsNonRoot);
        Assert.Equal(1000, prepare.SecurityContext.RunAsUser);
        Assert.True(prepare.SecurityContext.ReadOnlyRootFilesystem);
        Assert.False(prepare.SecurityContext.AllowPrivilegeEscalation);
        Assert.Contains("ALL", prepare.SecurityContext.Capabilities.Drop);
        Assert.Equal("tmp", Assert.Single(pod.Containers).VolumeMounts.Single(m => m.MountPath == "/tmp").SubPath);
    }

    [Theory]
    [InlineData(AgentKind.Claude)]
    [InlineData(AgentKind.Codex)]
    [InlineData(AgentKind.Cursor)]
    [InlineData(AgentKind.OpenClaw)]
    [InlineData(AgentKind.OpenCode)]
    public void TrustedCa_IsMountedReadOnlyAndUsedByNode(AgentKind agent)
    {
        var runtime = Context().Runtime with { TrustedCaConfigMap = "runtime-ca" };
        var pod = AgentPodSpecFactory.Build(Record(agent, AgentAuthMode.Subscription, SessionMode.Interactive),
            new CreateSessionRequest { Agent = agent, AuthMode = AgentAuthMode.Subscription }, Context() with { Runtime = runtime });
        var volume = Assert.Single(pod.Volumes, v => v.Name == "trusted-ca");
        Assert.Equal("runtime-ca", volume.ConfigMap.Name);
        var container = Assert.Single(pod.Containers);
        var mount = Assert.Single(container.VolumeMounts, m => m.Name == "trusted-ca");
        Assert.True(mount.ReadOnlyProperty);
        Assert.Equal("/etc/agenthub/ca", mount.MountPath);
        Assert.Contains(container.Env, e => e.Name == "NODE_EXTRA_CA_CERTS" && e.Value == "/etc/agenthub/ca/ca.crt");
        Assert.DoesNotContain(container.Env, e => e.Name == "NODE_TLS_REJECT_UNAUTHORIZED");
        foreach (var name in new[] { "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO" })
            Assert.Equal("/etc/agenthub/ca-bundle/ca-certificates.crt", Assert.Single(container.Env, e => e.Name == name).Value);
        Assert.True(Assert.Single(container.VolumeMounts, m => m.MountPath == "/etc/agenthub/ca-bundle").ReadOnlyProperty);

        var build = Assert.Single(pod.InitContainers, c => c.Name == "trusted-ca");
        Assert.Equal(Context().Runtime.GitCloneImage, build.Image);
        Assert.Contains("ca-certificates.crt", build.Command.Last());
        Assert.Equal(["/etc/agenthub/ca", "/etc/agenthub/ca-bundle"], build.VolumeMounts.Select(m => m.MountPath).Order());
        Assert.True(build.SecurityContext.ReadOnlyRootFilesystem);
    }

    [Fact]
    public void TrustedCa_BundleIsBuiltBeforeTheCloneWhichUsesIt()
    {
        var runtime = Context().Runtime with { TrustedCaConfigMap = "runtime-ca" };
        var request = new CreateSessionRequest
        {
            Agent = AgentKind.Claude, AuthMode = AgentAuthMode.Subscription,
            Repos = [new RepoRef { Url = "https://git.example.com/team/app.git" }]
        };
        var pod = AgentPodSpecFactory.Build(Record(AgentKind.Claude, AgentAuthMode.Subscription, SessionMode.Interactive),
            request, Context() with { Runtime = runtime });

        var names = pod.InitContainers.Select(c => c.Name).ToList();
        Assert.True(names.IndexOf("trusted-ca") < names.IndexOf("git-clone"));
        var clone = pod.InitContainers.Single(c => c.Name == "git-clone");
        Assert.Equal("/etc/agenthub/ca-bundle/ca-certificates.crt", Assert.Single(clone.Env, e => e.Name == "GIT_SSL_CAINFO").Value);
        Assert.Contains(clone.VolumeMounts, m => m.MountPath == "/etc/agenthub/ca-bundle");
    }

    [Fact]
    public void TrustedCa_DefaultDoesNotChangeTrust()
    {
        var pod = Build(AgentKind.Claude, AgentAuthMode.Subscription);
        Assert.DoesNotContain(pod.Volumes, v => v.Name == "trusted-ca");
        Assert.DoesNotContain(Assert.Single(pod.Containers).Env, e => e.Name == "NODE_EXTRA_CA_CERTS");
        Assert.DoesNotContain(Assert.Single(pod.Containers).Env, e => e.Name == "SSL_CERT_FILE");
        Assert.DoesNotContain(pod.InitContainers, c => c.Name == "trusted-ca");
    }

    [Theory]
    [InlineData(AgentKind.Claude, AgentAuthMode.Subscription, "subscription", "runtime-claude", "claude", null)]
    [InlineData(AgentKind.Claude, AgentAuthMode.ApiKey, "apikey", "runtime-claude", null, "ANTHROPIC_API_KEY")]
    [InlineData(AgentKind.Codex, AgentAuthMode.Subscription, "subscription", "runtime-codex", "codex", null)]
    [InlineData(AgentKind.Codex, AgentAuthMode.ApiKey, "apikey", "runtime-codex", null, "CODEX_API_KEY")]
    [InlineData(AgentKind.Cursor, AgentAuthMode.Subscription, "subscription", "runtime-cursor", "cursor", null)]
    [InlineData(AgentKind.Cursor, AgentAuthMode.ApiKey, "apikey", "runtime-cursor", null, "CURSOR_API_KEY")]
    [InlineData(AgentKind.OpenClaw, AgentAuthMode.Subscription, "subscription", "runtime-openclaw", "openclaw", null)]
    [InlineData(AgentKind.OpenClaw, AgentAuthMode.ApiKey, "apikey-anthropic", "runtime-openclaw", null, "ANTHROPIC_API_KEY")]
    [InlineData(AgentKind.OpenClaw, AgentAuthMode.ApiKey, "apikey-openai", "runtime-openclaw", null, "OPENAI_API_KEY")]
    [InlineData(AgentKind.OpenClaw, AgentAuthMode.ApiKey, "apikey-cursor", "runtime-openclaw", null, "CURSOR_API_KEY")]
    [InlineData(AgentKind.OpenCode, AgentAuthMode.Subscription, "subscription", "runtime-opencode", "opencode", null)]
    [InlineData(AgentKind.OpenCode, AgentAuthMode.ApiKey, "apikey", "runtime-opencode", null, "OPENCODE_API_KEY")]
    public void Build_CredentialSelection_MountsOnlySelectedCredential(
        AgentKind agent, AgentAuthMode auth, string expectedAuthMode, string expectedImage, string? expectedVolume, string? expectedEnv)
    {
        var openClawSource = ParseOpenClawApiKeySource(expectedAuthMode);
        var authModeEnv = expectedAuthMode.StartsWith("apikey-", StringComparison.Ordinal)
            ? "apikey"
            : expectedAuthMode;
        var pod = Build(agent, auth, openClawApiKeySource: openClawSource);
        var container = Assert.Single(pod.Containers);
        var projectedCredentialItems = Assert.Single(pod.Volumes, v => v.Name == "creds").Secret.Items;
        Assert.NotNull(projectedCredentialItems);
        var projectedCredentialKeys = projectedCredentialItems.Select(i => i.Key).ToList();

        Assert.Equal(expectedImage, container.Image);
        Assert.Contains(container.Env, e => e.Name == "AGENTHUB_AUTH_MODE" &&
            e.Value == authModeEnv && e.ValueFrom is null);
        Assert.Equal(expectedVolume is not null, pod.Volumes.Any(v => v.Name == expectedVolume));
        Assert.Equal(expectedEnv is not null, container.Env.Any(e => e.Name == expectedEnv));
        Assert.Equal(expectedVolume == "claude", pod.Volumes.Any(v => v.Name == "claude"));
        Assert.Equal(expectedVolume == "codex", pod.Volumes.Any(v => v.Name == "codex"));
        Assert.Equal(expectedVolume == "cursor", pod.Volumes.Any(v => v.Name == "cursor"));
        Assert.Equal(expectedVolume == "openclaw", pod.Volumes.Any(v => v.Name == "openclaw"));
        Assert.Equal(expectedVolume == "opencode", pod.Volumes.Any(v => v.Name == "opencode"));
        Assert.Equal(expectedEnv == "OPENCODE_API_KEY", container.Env.Any(e => e.Name == "OPENCODE_API_KEY"));
        Assert.Equal(expectedEnv == "ANTHROPIC_API_KEY", container.Env.Any(e => e.Name == "ANTHROPIC_API_KEY"));
        Assert.Equal(expectedEnv == "CODEX_API_KEY", container.Env.Any(e => e.Name == "CODEX_API_KEY"));
        Assert.Equal(expectedEnv == "OPENAI_API_KEY", container.Env.Any(e => e.Name == "OPENAI_API_KEY"));
        Assert.Equal(expectedEnv == "CURSOR_API_KEY", container.Env.Any(e => e.Name == "CURSOR_API_KEY"));
        Assert.Contains("ssh_key", projectedCredentialKeys);
        Assert.Contains("known_hosts", projectedCredentialKeys);
        Assert.Contains("git_user_name", projectedCredentialKeys);
        Assert.Contains("git_user_email", projectedCredentialKeys);
        // A PAT reaches the pod only as a host-bound line in the gitcreds store. Projecting the
        // raw token put it in a file the session could read and offer to any host.
        Assert.DoesNotContain("gitlab_token", projectedCredentialKeys);
        Assert.DoesNotContain("github_token", projectedCredentialKeys);
        Assert.DoesNotContain("anthropic_api_key", projectedCredentialKeys);
        Assert.DoesNotContain("openai_api_key", projectedCredentialKeys);
        Assert.DoesNotContain("cursor_api_key", projectedCredentialKeys);
        Assert.DoesNotContain("opencode_api_key", projectedCredentialKeys);
        if (expectedEnv is not null)
        {
            var apiKey = Assert.Single(container.Env, e => e.Name == expectedEnv);
            Assert.Equal("creds-owner", apiKey.ValueFrom?.SecretKeyRef?.Name);
            var expectedSecretKey = expectedEnv switch
            {
                "CODEX_API_KEY" or "OPENAI_API_KEY" => "openai_api_key",
                "CURSOR_API_KEY" => "cursor_api_key",
                "OPENCODE_API_KEY" => "opencode_api_key",
                _ => "anthropic_api_key"
            };
            Assert.Equal(expectedSecretKey, apiKey.ValueFrom?.SecretKeyRef?.Key);
        }
    }

    /// <summary>
    /// The provider secret holds every account of the user; the pod must see exactly the chosen
    /// one, under the file name the entrypoint has always read (docs/provider-accounts.md).
    /// </summary>
    [Theory]
    [InlineData(AgentKind.Claude, "claude", "credentials.json")]
    [InlineData(AgentKind.Codex, "codex", "auth.json")]
    [InlineData(AgentKind.Cursor, "cursor", "auth.json")]
    [InlineData(AgentKind.OpenClaw, "openclaw", "auth-profiles.json")]
    [InlineData(AgentKind.OpenCode, "opencode", "auth.json")]
    public void Build_ProjectsOnlyTheSelectedAccountUnderTheLegacyFileName(AgentKind agent, string volume, string file)
    {
        var record = Record(agent, AgentAuthMode.Subscription, SessionMode.Interactive);
        var request = new CreateSessionRequest { Agent = agent, AuthMode = AgentAuthMode.Subscription };

        var pod = AgentPodSpecFactory.Build(record, request, Context() with { SubscriptionAccountId = "3f9a1c2b" });

        var source = Assert.Single(pod.Volumes, v => v.Name == volume).Secret;
        Assert.True(source.Optional);
        var item = Assert.Single(source.Items);
        Assert.Equal($"3f9a1c2b.{file}", item.Key);
        Assert.Equal(file, item.Path);
    }

    /// <summary>No account resolved: project a key that cannot exist, so the mount is empty and
    /// the entrypoint runs its in-session login — not the whole secret, which would hand the pod
    /// the index and every other account.</summary>
    [Fact]
    public void Build_WithoutAResolvedAccountProjectsAMissingKeyRatherThanTheWholeSecret()
    {
        var record = Record(AgentKind.Claude, AgentAuthMode.Subscription, SessionMode.Interactive);
        var request = new CreateSessionRequest { Agent = AgentKind.Claude, AuthMode = AgentAuthMode.Subscription };

        var pod = AgentPodSpecFactory.Build(record, request, Context() with { SubscriptionAccountId = null });

        var source = Assert.Single(pod.Volumes, v => v.Name == "claude").Secret;
        var item = Assert.Single(source.Items);
        Assert.Equal("default.credentials.json", item.Key);
        Assert.Equal("credentials.json", item.Path);
        Assert.True(source.Optional);
    }

    [Theory]
    [InlineData(AgentKind.Claude, AgentAuthMode.Subscription)]
    [InlineData(AgentKind.Claude, AgentAuthMode.ApiKey)]
    [InlineData(AgentKind.Codex, AgentAuthMode.Subscription)]
    [InlineData(AgentKind.Codex, AgentAuthMode.ApiKey)]
    [InlineData(AgentKind.Cursor, AgentAuthMode.Subscription)]
    [InlineData(AgentKind.Cursor, AgentAuthMode.ApiKey)]
    [InlineData(AgentKind.OpenClaw, AgentAuthMode.Subscription)]
    [InlineData(AgentKind.OpenClaw, AgentAuthMode.ApiKey)]
    [InlineData(AgentKind.OpenCode, AgentAuthMode.Subscription)]
    [InlineData(AgentKind.OpenCode, AgentAuthMode.ApiKey)]
    public void Build_GitCloneMountsOnlyWorkspaceHomeTmpAndGitCredentials(AgentKind agent, AgentAuthMode auth)
    {
        var pod = Build(agent, auth, request => request with { RepoUrl = "https://example.test/repo.git" });
        var clone = Assert.Single(pod.InitContainers, c => c.Name == "git-clone");

        Assert.Equal(new[] { "workspace", "home", "tmp", "creds" }, clone.VolumeMounts.Select(m => m.Name));
        Assert.DoesNotContain(clone.VolumeMounts, m => m.Name is "claude" or "codex" or "cursor" or "openclaw" or "mcp" or "runtime");
        Assert.DoesNotContain(clone.Env, e => e.ValueFrom?.SecretKeyRef is not null);
    }

    [Fact]
    public void Build_GitCloneInstallsNoCredentialHelperThatIsNotBoundToAHost()
    {
        var pod = Build(AgentKind.Claude, AgentAuthMode.Subscription,
            request => request with { RepoUrl = "https://example.test/repo.git" });
        var script = Assert.Single(
            Assert.Single(pod.InitContainers, c => c.Name == "git-clone").Command,
            c => c.Contains("git clone"));

        // The store is the only credential source, and each of its entries names one host. The
        // helper that used to serve a stored GitLab PAT had no host and answered for any server
        // that returned 401 — including one an injected prompt chose.
        Assert.Contains("credential.helper store", script);
        Assert.DoesNotContain("credential.helper '!f()", script);
        Assert.DoesNotContain("gitlab_token", script);
        Assert.DoesNotContain("github_token", script);
    }


    [Theory]
    [InlineData(AgentKind.Claude, AgentAuthMode.Subscription, "runtime-claude", "claude")]
    [InlineData(AgentKind.Claude, AgentAuthMode.ApiKey, "runtime-claude", "claude")]
    [InlineData(AgentKind.Codex, AgentAuthMode.Subscription, "runtime-codex", "codex")]
    [InlineData(AgentKind.Codex, AgentAuthMode.ApiKey, "runtime-codex", "codex")]
    [InlineData(AgentKind.Cursor, AgentAuthMode.Subscription, "runtime-cursor", "agent")]
    [InlineData(AgentKind.Cursor, AgentAuthMode.ApiKey, "runtime-cursor", "agent")]
    [InlineData(AgentKind.OpenClaw, AgentAuthMode.Subscription, "runtime-openclaw", "openclaw")]
    [InlineData(AgentKind.OpenClaw, AgentAuthMode.ApiKey, "runtime-openclaw", "openclaw")]
    [InlineData(AgentKind.OpenCode, AgentAuthMode.Subscription, "runtime-opencode", "opencode")]
    [InlineData(AgentKind.OpenCode, AgentAuthMode.ApiKey, "runtime-opencode", "opencode")]
    public void Build_CustomImageCopyInitUsesSelectedRuntimeImage(
        AgentKind agent, AgentAuthMode auth, string expectedRuntimeImage, string expectedLauncher)
    {
        var pod = Build(agent, auth, request => request with { Image = "custom/runtime:1" });
        var copyRuntime = Assert.Single(pod.InitContainers, c => c.Name == "copy-runtime");

        Assert.Equal("custom/runtime:1", Assert.Single(pod.Containers).Image);
        Assert.Equal(expectedRuntimeImage, copyRuntime.Image);
        Assert.Contains($"/usr/local/bin/{expectedLauncher}", Assert.Single(copyRuntime.Command, c => c.Contains("target=")));
        if (agent == AgentKind.Cursor)
        {
            var script = Assert.Single(copyRuntime.Command, c => c.Contains("share/cursor-agent"));
            Assert.Contains("cp -a /usr/local/share/cursor-agent /opt/agenthub/share/cursor-agent", script);
        }
    }

    [Theory]
    [InlineData(AgentKind.Claude, null, false)]
    [InlineData(AgentKind.Claude, "custom/runtime:1", true)]
    [InlineData(AgentKind.Codex, null, false)]
    [InlineData(AgentKind.Codex, "custom/runtime:1", true)]
    [InlineData(AgentKind.Cursor, null, false)]
    [InlineData(AgentKind.Cursor, "custom/runtime:1", true)]
    [InlineData(AgentKind.OpenClaw, null, false)]
    [InlineData(AgentKind.OpenClaw, "custom/runtime:1", true)]
    [InlineData(AgentKind.OpenCode, null, false)]
    [InlineData(AgentKind.OpenCode, "custom/runtime:1", true)]
    public void Build_RuntimeMountIsReadOnlyForCustomAgentAndWritableOnlyForCopyInit(
        AgentKind agentKind, string? customImage, bool expectsInjectedRuntime)
    {
        var pod = Build(agentKind, AgentAuthMode.Subscription, request => request with
        {
            Image = customImage
        });
        var agent = Assert.Single(pod.Containers);

        if (!expectsInjectedRuntime)
        {
            Assert.DoesNotContain(agent.VolumeMounts, mount => mount.Name == "runtime");
            Assert.DoesNotContain(pod.InitContainers ?? [], container => container.Name == "copy-runtime");
            return;
        }

        var agentRuntime = Assert.Single(agent.VolumeMounts, mount => mount.Name == "runtime");
        var copyRuntime = Assert.Single(pod.InitContainers, container => container.Name == "copy-runtime");
        var initRuntime = Assert.Single(copyRuntime.VolumeMounts, mount => mount.Name == "runtime");
        Assert.True(agentRuntime.ReadOnlyProperty);
        Assert.NotEqual(true, initRuntime.ReadOnlyProperty);
    }

    [Theory]
    [InlineData(null, "/opt/session-agent/codex")]
    [InlineData("custom/runtime:1", "/opt/agenthub/session-agent/codex")]
    public void Build_CodexAutonomousProjectsRuntimeOwnedSystemRequirementsReadOnly(
        string? customImage, string expectedManagedRuntime)
    {
        var pod = Build(AgentKind.Codex, AgentAuthMode.ApiKey, request => request with
        {
            Mode = SessionMode.Autonomous,
            Prompt = "work",
            Image = customImage
        });
        var agent = Assert.Single(pod.Containers);
        var requirements = Assert.Single(pod.InitContainers, c => c.Name == "prepare-codex-system-config");
        var command = Assert.Single(requirements.Command, value => value.Contains("requirements.toml"));

        Assert.NotNull(Assert.Single(pod.Volumes, v => v.Name == "codex-system-config").EmptyDir);
        var agentMount = Assert.Single(agent.VolumeMounts, m => m.Name == "codex-system-config");
        Assert.Equal("/etc/codex", agentMount.MountPath);
        Assert.True(agentMount.ReadOnlyProperty);
        Assert.Equal("runtime-codex", requirements.Image);
        Assert.Contains("/etc/codex/requirements.toml", command);
        // The script spans two lines joined by a backslash. On a CRLF checkout the raw string
        // carries "\r\n", sh does not treat "\\\r" as a continuation, and the second line ran
        // requirements.toml as a shell script (exit 125/127 in the init container).
        Assert.DoesNotContain('\r', command);
        Assert.Contains("\\\n", command);
        Assert.Contains("/opt/session-agent/codex/project-requirements.js", command);
        Assert.Contains(expectedManagedRuntime, command);
    }

    [Theory]
    [InlineData(SessionMode.Interactive, null, "/opt/session-agent/opencode")]
    [InlineData(SessionMode.Autonomous, null, "/opt/session-agent/opencode")]
    [InlineData(SessionMode.Autonomous, "custom/runtime:1", "/opt/agenthub/session-agent/opencode")]
    public void Build_OpenCodeRegistersThePolicyPluginInAReadOnlyManagedConfig(
        SessionMode mode, string? customImage, string expectedManagedRuntime)
    {
        var pod = Build(AgentKind.OpenCode, AgentAuthMode.ApiKey, request => request with
        {
            Mode = mode,
            Prompt = "work",
            Image = customImage
        });
        var agent = Assert.Single(pod.Containers);
        var prepare = Assert.Single(pod.InitContainers, c => c.Name == "prepare-opencode-system-config");
        var command = Assert.Single(prepare.Command, value => value.Contains("managed-config.js"));

        Assert.NotNull(Assert.Single(pod.Volumes, v => v.Name == "opencode-system-config").EmptyDir);
        // Writable for the agent, the plugin could be dropped from the config and every tool call
        // would run unchecked.
        var agentMount = Assert.Single(agent.VolumeMounts, m => m.Name == "opencode-system-config");
        Assert.Equal("/etc/opencode", agentMount.MountPath);
        Assert.True(agentMount.ReadOnlyProperty);
        var initMount = Assert.Single(prepare.VolumeMounts, m => m.Name == "opencode-system-config");
        Assert.NotEqual(true, initMount.ReadOnlyProperty);
        Assert.Equal("runtime-opencode", prepare.Image);
        Assert.Contains("/opencode-system-config/opencode.json", command);
        Assert.Contains(expectedManagedRuntime, command);
    }

    [Theory]
    [InlineData(AgentKind.Claude)]
    [InlineData(AgentKind.Codex)]
    [InlineData(AgentKind.Cursor)]
    [InlineData(AgentKind.OpenClaw)]
    public void Build_OnlyOpenCodeGetsTheOpenCodeManagedConfig(AgentKind agentKind)
    {
        var pod = Build(agentKind, AgentAuthMode.Subscription);
        Assert.DoesNotContain(pod.Volumes, v => v.Name == "opencode-system-config");
        Assert.DoesNotContain(pod.InitContainers ?? [], c => c.Name == "prepare-opencode-system-config");
    }


    [Fact]
    public void Build_ClaudeAutomationPassesEachStructuredPolicyCategoryToTheDriver()
    {
        var pod = Build(AgentKind.Claude, AgentAuthMode.Subscription, request => request with
        {
            Mode = SessionMode.Autonomous,
            Prompt = "work",
            Policy = new AgentPolicy
            {
                AllowedTools = ["Read", "Edit"],
                AllowedMcpTools = ["mcp__docs__search", "mcp__git__*"],
                AllowedCommands = ["git status", "npm test"]
            }
        });
        var env = Assert.Single(pod.Containers).Env.ToDictionary(item => item.Name);

        Assert.Equal("[\"Read\",\"Edit\"]", env["AGENTHUB_ALLOWED_TOOLS"].Value);
        Assert.Equal("[\"mcp__docs__search\",\"mcp__git__*\"]",
            env["AGENTHUB_ALLOWED_MCP_TOOLS"].Value);
        Assert.Equal("[\"git status\",\"npm test\"]",
            env["AGENTHUB_ALLOWED_COMMANDS"].Value);
    }

    // Cursor and OpenClaw have no per-call hook to ask the backend through: their permission
    // settings are decided when the process starts, from this variable. Before it existed the
    // flag could not reach them at all, so switching auto-approve off left both running
    // everything regardless.
    [Theory]
    [InlineData(AgentKind.Cursor)]
    [InlineData(AgentKind.OpenClaw)]
    [InlineData(AgentKind.Claude)]
    [InlineData(AgentKind.Codex)]
    [InlineData(AgentKind.OpenCode)]
    public void Build_PassesTheAutoApproveFlagToEveryRuntime(AgentKind agent)
    {
        var on = Build(agent, AgentAuthMode.ApiKey,
            request => request with { Mode = SessionMode.Autonomous, Prompt = "work" },
            autoApprove: true);
        var off = Build(agent, AgentAuthMode.ApiKey,
            request => request with { Mode = SessionMode.Autonomous, Prompt = "work" });

        Assert.Equal("1", Assert.Single(on.Containers).Env
            .Single(item => item.Name == "AGENTHUB_AUTO_APPROVE").Value);
        Assert.Equal("0", Assert.Single(off.Containers).Env
            .Single(item => item.Name == "AGENTHUB_AUTO_APPROVE").Value);
    }


    // #562: the runtime reads the stalled-turn limits from the pod; the defaults reach it unless
    // the chart sets other values, and 0 has to arrive as 0 (off), not as "unset".
    [Fact]
    public void Build_PassesTheStalledTurnLimits()
    {
        var env = Assert.Single(Build(AgentKind.Codex, AgentAuthMode.ApiKey).Containers).Env;
        Assert.Equal("20", env.Single(item => item.Name == "AGENTHUB_STALLED_TURN_NOTICE_MINUTES").Value);
        Assert.Equal("60", env.Single(item => item.Name == "AGENTHUB_STALLED_TURN_INTERRUPT_MINUTES").Value);

        var request = new CreateSessionRequest { Agent = AgentKind.Codex, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Autonomous, Prompt = "work" };
        var off = AgentPodSpecFactory.Build(Record(AgentKind.Codex, AgentAuthMode.ApiKey, SessionMode.Autonomous), request,
            Context() with { Runtime = new AgentPodRuntimeSettings { StalledTurnNoticeMinutes = 0, StalledTurnInterruptMinutes = 0 } });
        var offEnv = Assert.Single(off.Containers).Env;
        Assert.Equal("0", offEnv.Single(item => item.Name == "AGENTHUB_STALLED_TURN_NOTICE_MINUTES").Value);
        Assert.Equal("0", offEnv.Single(item => item.Name == "AGENTHUB_STALLED_TURN_INTERRUPT_MINUTES").Value);
    }

    // #620: the pod uploads only the newest part of its transcript; the window comes from the hub.
    [Fact]
    public void Build_PassesTheHistoryWindow()
    {
        var env = Assert.Single(Build(AgentKind.Claude, AgentAuthMode.ApiKey).Containers).Env;
        Assert.Equal((8 * 1024 * 1024).ToString(), env.Single(item => item.Name == "AGENTHUB_HISTORY_MAX_BYTES").Value);
        var request = new CreateSessionRequest { Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Interactive };
        var custom = AgentPodSpecFactory.Build(Record(AgentKind.Claude, AgentAuthMode.ApiKey, SessionMode.Interactive), request,
            Context() with { Runtime = new AgentPodRuntimeSettings { HistoryMaxBytes = TranscriptTail.Bytes(32) } });
        Assert.Equal((32 * 1024 * 1024).ToString(), Assert.Single(custom.Containers).Env.Single(item => item.Name == "AGENTHUB_HISTORY_MAX_BYTES").Value);
    }

    [Fact]
    public void Build_ClaudeAutoPreservesLegacyPodShape()
    {
        var pod = Build(AgentKind.Claude, AgentAuthMode.Auto);
        var container = Assert.Single(pod.Containers);

        Assert.Equal("runtime-claude", container.Image);
        Assert.Null(container.Command);
        Assert.Contains(container.Env, e => e.Name == "AGENTHUB_AUTH_MODE" &&
            e.Value == "auto" && e.ValueFrom is null);
        Assert.Equal(new[] { "workspace", "home", "tmp", "creds", "claude" }, pod.Volumes.Select(v => v.Name));
        Assert.Equal(new[] { "workspace", "home", "tmp", "creds", "claude" }, container.VolumeMounts.Select(v => v.Name));
        Assert.Contains(container.Env, e => e.Name == "ANTHROPIC_API_KEY" &&
            e.ValueFrom?.SecretKeyRef?.Name == "creds-owner" &&
            e.ValueFrom.SecretKeyRef.Key == "anthropic_api_key" && e.ValueFrom.SecretKeyRef.Optional == true);
        var projectedCredentialItems = Assert.Single(pod.Volumes, v => v.Name == "creds").Secret.Items;
        Assert.NotNull(projectedCredentialItems);
        var projectedCredentialKeys = projectedCredentialItems.Select(i => i.Key).ToList();
        Assert.DoesNotContain("anthropic_api_key", projectedCredentialKeys);
        Assert.DoesNotContain("openai_api_key", projectedCredentialKeys);
        Assert.DoesNotContain(container.Env, e => e.Name == "CODEX_API_KEY");
        Assert.Equal("prepare-tmp", Assert.Single(pod.InitContainers).Name);
        Assert.False(pod.AutomountServiceAccountToken);
        Assert.False(pod.EnableServiceLinks);
        Assert.Equal("agenthub-agent", pod.ServiceAccountName);
        Assert.Equal(1000, pod.SecurityContext.RunAsUser);
        Assert.True(pod.SecurityContext.RunAsNonRoot);
        Assert.False(container.SecurityContext.AllowPrivilegeEscalation);
        Assert.True(container.SecurityContext.ReadOnlyRootFilesystem);
        Assert.Equal(new[] { "ALL" }, container.SecurityContext.Capabilities.Drop);
        Assert.Equal("500m", container.Resources.Requests["cpu"].ToString());
        Assert.Equal("1Gi", container.Resources.Requests["memory"].ToString());
        Assert.Equal("2", container.Resources.Limits["cpu"].ToString());
        Assert.Equal("4Gi", container.Resources.Limits["memory"].ToString());
        Assert.Equal("7681", container.ReadinessProbe.TcpSocket.Port.Value);
        Assert.Equal(5, container.ReadinessProbe.InitialDelaySeconds);
        Assert.Equal(10, container.ReadinessProbe.PeriodSeconds);
    }

    [Fact]
    public void Build_ChatSessionSetsUiModeEnvToChat()
    {
        var record = Record(AgentKind.Claude, AgentAuthMode.Subscription, SessionMode.Interactive);
        record.UiMode = SessionUiMode.Chat;
        var request = new CreateSessionRequest
        {
            Agent = AgentKind.Claude,
            AuthMode = AgentAuthMode.Subscription,
            UiMode = SessionUiMode.Chat
        };

        var pod = AgentPodSpecFactory.Build(record, request, Context());

        Assert.Contains(Assert.Single(pod.Containers).Env,
            e => e.Name == "AGENTHUB_UI_MODE" && e.Value == "chat" && e.ValueFrom is null);
    }

    [Fact]
    public void Build_DefaultsUiModeEnvToTerminal()
    {
        var pod = Build(AgentKind.Claude, AgentAuthMode.Subscription);

        Assert.Contains(Assert.Single(pod.Containers).Env,
            e => e.Name == "AGENTHUB_UI_MODE" && e.Value == "terminal" && e.ValueFrom is null);
    }

    [Theory]
    [InlineData(AgentKind.Codex, AgentAuthMode.Subscription)]
    [InlineData(AgentKind.Cursor, AgentAuthMode.Subscription)]
    [InlineData(AgentKind.Cursor, AgentAuthMode.ApiKey)]
    public void Build_CronJobTemplateReusesExactPodSpec(AgentKind agent, AgentAuthMode auth)
    {
        var pod = Build(agent, auth);
        var template = new V1PodTemplateSpec { Spec = pod };

        Assert.Same(pod, template.Spec);
    }

    [Theory]
    [InlineData(SessionMode.Autonomous, AgentAuthMode.ApiKey, true)]
    [InlineData(SessionMode.Scheduled, AgentAuthMode.ApiKey, true)]
    // An autonomous run converted to interactive keeps AuthMode ApiKey, and the key is the only
    // credential it has. This used to be false: the mode alone gated the lookup.
    [InlineData(SessionMode.Interactive, AgentAuthMode.ApiKey, true)]
    [InlineData(SessionMode.Autonomous, AgentAuthMode.Auto, true)]
    [InlineData(SessionMode.Scheduled, AgentAuthMode.Auto, true)]
    // Auto bills the API only when unattended without a login; interactive Auto is a login.
    [InlineData(SessionMode.Interactive, AgentAuthMode.Auto, false)]
    [InlineData(SessionMode.Interactive, AgentAuthMode.Subscription, false)]
    [InlineData(SessionMode.Autonomous, AgentAuthMode.Subscription, false)]
    public void ResolvesApiKey_ForEveryApiKeySessionWhateverItsMode(SessionMode mode, AgentAuthMode auth, bool expected)
        => Assert.Equal(expected, AgentPodSpecFactory.ResolvesApiKey(mode, auth));

    [Theory]
    [InlineData(SessionMode.Interactive, AgentKind.Codex, AgentAuthMode.Subscription, false, false, null)]
    [InlineData(SessionMode.Autonomous, AgentKind.Codex, AgentAuthMode.Subscription, false, false,
        "[agent] Cannot start Codex Autonomous session: Subscription credential is not stored.")]
    [InlineData(SessionMode.Scheduled, AgentKind.Claude, AgentAuthMode.ApiKey, false, false,
        "[agent] Cannot start Claude Scheduled session: ApiKey credential is not stored.")]
    [InlineData(SessionMode.Autonomous, AgentKind.Codex, AgentAuthMode.ApiKey, true, false, null)]
    [InlineData(SessionMode.Autonomous, AgentKind.Claude, AgentAuthMode.Subscription, false, true, null)]
    [InlineData(SessionMode.Autonomous, AgentKind.Cursor, AgentAuthMode.Subscription, false, false,
        "[agent] Cannot start Cursor Autonomous session: Subscription credential is not stored.")]
    [InlineData(SessionMode.Scheduled, AgentKind.Cursor, AgentAuthMode.ApiKey, false, false,
        "[agent] Cannot start Cursor Scheduled session: ApiKey credential is not stored.")]
    [InlineData(SessionMode.Autonomous, AgentKind.Cursor, AgentAuthMode.ApiKey, true, false, null)]
    [InlineData(SessionMode.Autonomous, AgentKind.Cursor, AgentAuthMode.Subscription, false, true, null)]
    [InlineData(SessionMode.Autonomous, AgentKind.OpenClaw, AgentAuthMode.Subscription, false, false,
        "[agent] Cannot start OpenClaw Autonomous session: Subscription credential is not stored.")]
    [InlineData(SessionMode.Scheduled, AgentKind.OpenClaw, AgentAuthMode.ApiKey, false, false,
        "[agent] Cannot start OpenClaw Scheduled session: ApiKey credential is not stored.")]
    [InlineData(SessionMode.Autonomous, AgentKind.OpenClaw, AgentAuthMode.ApiKey, true, false, null)]
    [InlineData(SessionMode.Autonomous, AgentKind.OpenClaw, AgentAuthMode.Subscription, false, true, null)]
    public void CredentialSelection_MissingCredentialDiagnostic(
        SessionMode mode, AgentKind agent, AgentAuthMode auth, bool hasApiKey, bool hasSubscription, string? expected)
    {
        var record = Record(agent, auth, mode,
            openClawApiKeySource: agent == AgentKind.OpenClaw && auth == AgentAuthMode.ApiKey
                ? OpenClawApiKeySource.Anthropic
                : null);
        var context = Context() with { HasSelectedApiKey = hasApiKey, HasSelectedSubscriptionCredential = hasSubscription };

        Assert.Equal(expected, AgentPodSpecFactory.MissingCredentialDiagnostic(record, context));
    }

    [Fact]
    public void Build_InjectsBuiltInBrowserMcpFlagFromRuntimeSettings()
    {
        var context = Context();
        context = context with { Runtime = context.Runtime with { BrowserEnabled = true } };
        var request = new CreateSessionRequest
        {
            Agent = AgentKind.Claude,
            AuthMode = AgentAuthMode.Subscription,
            Mode = SessionMode.Interactive
        };

        var pod = AgentPodSpecFactory.Build(
            Record(request.Agent, request.AuthMode, request.Mode), request, context);

        Assert.Contains(Assert.Single(pod.Containers).Env,
            env => env.Name == "AGENTHUB_BROWSER_ENABLED" && env.Value == "1");
    }

    [Fact]
    public void Build_DisablesBrowserMcpForScheduledJobs()
    {
        var context = Context() with { Runtime = Context().Runtime with { BrowserEnabled = true } };
        var request = new CreateSessionRequest
        {
            Agent = AgentKind.Claude,
            AuthMode = AgentAuthMode.Subscription,
            Mode = SessionMode.Scheduled,
            Prompt = "test",
            Schedule = "0 6 * * *"
        };

        var pod = AgentPodSpecFactory.Build(
            Record(request.Agent, request.AuthMode, request.Mode), request, context);

        Assert.Contains(Assert.Single(pod.Containers).Env,
            env => env.Name == "AGENTHUB_BROWSER_ENABLED" && env.Value == "0");
    }

    [Fact]
    public void Build_InjectsSpawnMcpFlagFromRuntimeSettings()
    {
        var context = Context() with { Runtime = Context().Runtime with { SpawnMcpEnabled = true } };
        var request = new CreateSessionRequest
        {
            Agent = AgentKind.Claude,
            AuthMode = AgentAuthMode.Subscription,
            Mode = SessionMode.Interactive
        };

        var pod = AgentPodSpecFactory.Build(
            Record(request.Agent, request.AuthMode, request.Mode), request, context);

        Assert.Contains(Assert.Single(pod.Containers).Env,
            env => env.Name == "AGENTHUB_SPAWN_MCP_ENABLED" && env.Value == "1");
    }

    [Fact]
    public void Build_DisablesSpawnMcpForScheduledJobs()
    {
        var context = Context() with { Runtime = Context().Runtime with { SpawnMcpEnabled = true } };
        var request = new CreateSessionRequest
        {
            Agent = AgentKind.Claude,
            AuthMode = AgentAuthMode.Subscription,
            Mode = SessionMode.Scheduled,
            Prompt = "test",
            Schedule = "0 6 * * *"
        };

        var pod = AgentPodSpecFactory.Build(
            Record(request.Agent, request.AuthMode, request.Mode), request, context);

        Assert.Contains(Assert.Single(pod.Containers).Env,
            env => env.Name == "AGENTHUB_SPAWN_MCP_ENABLED" && env.Value == "0");
    }

    [Fact]
    public void Build_OpenClawApiKeyWithoutSource_Throws()
    {
        var request = new CreateSessionRequest
        {
            Agent = AgentKind.OpenClaw,
            AuthMode = AgentAuthMode.ApiKey,
            Mode = SessionMode.Interactive,
            OpenClawApiKeySource = null
        };
        var record = Record(AgentKind.OpenClaw, AgentAuthMode.ApiKey, SessionMode.Interactive);

        var ex = Assert.Throws<ArgumentException>(() =>
            AgentPodSpecFactory.Build(record, request, Context()));
        Assert.Contains("OpenClaw API key source", ex.Message);
    }

    [Theory]
    [InlineData(OpenClawApiKeySource.Anthropic, "anthropic_api_key", "ANTHROPIC_API_KEY")]
    [InlineData(OpenClawApiKeySource.OpenAI, "openai_api_key", "OPENAI_API_KEY")]
    [InlineData(OpenClawApiKeySource.Cursor, "cursor_api_key", "CURSOR_API_KEY")]
    public void OpenClawApiKeyBinding_MapsSourceToEnvAndSecretKey(
        OpenClawApiKeySource source, string expectedSecretKey, string expectedEnv)
    {
        var binding = AgentPodSpecFactory.OpenClawApiKeyBinding(source);
        Assert.Equal(expectedSecretKey, binding.SecretKey);
        Assert.Equal(expectedEnv, binding.EnvName);
        Assert.Equal(expectedSecretKey, AgentPodSpecFactory.TryOpenClawApiKeySecretKey(source));
    }

    [Fact]
    public void TryOpenClawApiKeySecretKey_NullSource_ReturnsNull()
    {
        Assert.Null(AgentPodSpecFactory.TryOpenClawApiKeySecretKey(null));
    }

    [Fact]
    public void Build_PassesTheInitialAndSystemPromptToTheRuntime()
    {
        var pod = Build(AgentKind.Claude, AgentAuthMode.Subscription, request => request with
        {
            Prompt = "triage the failing build",
            SystemPrompt = "You review, you do not commit."
        });
        var container = Assert.Single(pod.Containers);

        Assert.Equal("triage the failing build",
            Assert.Single(container.Env, e => e.Name == "AGENTHUB_PROMPT").Value);
        Assert.Equal("You review, you do not commit.",
            Assert.Single(container.Env, e => e.Name == "AGENTHUB_SYSTEM_PROMPT").Value);
    }

    [Fact]
    public void Build_WithoutASystemPrompt_SetsTheVariableEmptyRatherThanOmittingIt()
    {
        // The driver reads AGENTHUB_SYSTEM_PROMPT unconditionally; an absent variable and an empty
        // one have to mean the same thing, or a session created before this existed would differ
        // from one created without the field.
        var container = Assert.Single(Build(AgentKind.Claude, AgentAuthMode.Subscription).Containers);
        Assert.Equal("", Assert.Single(container.Env, e => e.Name == "AGENTHUB_SYSTEM_PROMPT").Value);
    }

    [Fact]
    public async Task RepositoryCloneRestoresRecordedAncestorOnNamedBranch()
    {
        if (OperatingSystem.IsWindows()) return;
        var scratch = Path.Join(Path.GetTempPath(), "repository-clone-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(scratch);
        try
        {
            async Task<string> Git(params string[] args)
            {
                var info = new System.Diagnostics.ProcessStartInfo("git") { WorkingDirectory = scratch,
                    RedirectStandardOutput = true, RedirectStandardError = true };
                foreach (var arg in args) info.ArgumentList.Add(arg);
                using var child = System.Diagnostics.Process.Start(info)!;
                var output = child.StandardOutput.ReadToEndAsync(); var error = child.StandardError.ReadToEndAsync();
                await child.WaitForExitAsync(); Assert.True(child.ExitCode == 0, await error);
                return (await output).Trim();
            }
            await Git("init", "-qb", "work/remote", "source");
            await Git("-C", "source", "-c", "user.name=Proof", "-c", "user.email=proof@example.com", "commit", "--allow-empty", "-qm", "Recorded commit");
            var commit = await Git("-C", "source", "rev-parse", "HEAD");
            await Git("-C", "source", "-c", "user.name=Proof", "-c", "user.email=proof@example.com", "commit", "--allow-empty", "-qm", "Later remote tip");
            var tip = await Git("-C", "source", "rev-parse", "HEAD");
            await Git("clone", "--bare", "source", "remote.git");
            var manifest = new RepositoryCheckpoint(1, "repository", [new(0, "repo", "work/local", commit,
                "refs/heads/work/remote", tip, 0, 0, new(0, [], 0), 0, null)], new(0, [], 0));
            var request = new CreateSessionRequest { Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey,
                Repos = [new() { Url = Path.Join(scratch, "remote.git"), Branch = "original-branch-no-longer-used" }] };
            var pod = AgentPodSpecFactory.Build(Record(AgentKind.Claude, AgentAuthMode.ApiKey, SessionMode.Interactive),
                request, Context() with { RepositoryCheckpoint = manifest });
            Assert.NotNull(Assert.Single(pod.Volumes, volume => volume.Name == "workspace").EmptyDir);
            var clone = Assert.Single(pod.InitContainers, container => container.Name == "git-clone");
            var script = clone.Command[2].Replace("/workspace/", scratch + "/workspace/");
            Directory.CreateDirectory(Path.Join(scratch, "workspace"));
            var start = new System.Diagnostics.ProcessStartInfo("/bin/sh") { RedirectStandardOutput = true, RedirectStandardError = true };
            start.ArgumentList.Add("-c"); start.ArgumentList.Add(script);
            foreach (var variable in clone.Env.Where(item => item.Value is not null)) start.Environment[variable.Name] = variable.Value;
            start.Environment["HOME"] = scratch;
            using var shell = System.Diagnostics.Process.Start(start)!;
            var stdout = shell.StandardOutput.ReadToEndAsync(); var stderr = shell.StandardError.ReadToEndAsync();
            await shell.WaitForExitAsync(); Assert.True(shell.ExitCode == 0, await stdout + await stderr);
            Assert.Equal(commit, await Git("-C", "workspace/repo", "rev-parse", "HEAD"));
            Assert.Equal("work/local", await Git("-C", "workspace/repo", "symbolic-ref", "--short", "HEAD"));
            Assert.Equal("origin/work/remote", await Git("-C", "workspace/repo", "rev-parse", "--abbrev-ref", "@{upstream}"));
        }
        finally { Directory.Delete(scratch, true); }
    }

    [Fact]
    public async Task CloneScript_RealMissingBranchPreservesExitCodeAndDefaultBranch()
    {
        if (OperatingSystem.IsWindows()) return;
        var scratch = Path.Join(Path.GetTempPath(), "clone-proof-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(scratch);
        try
        {
            async Task<(int Code, string Output)> Run(string file, params string[] args)
            {
                var start = new System.Diagnostics.ProcessStartInfo(file) { RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = scratch };
                foreach (var arg in args) start.ArgumentList.Add(arg);
                using var process = System.Diagnostics.Process.Start(start)!;
                var output = process.StandardOutput.ReadToEndAsync();
                var error = process.StandardError.ReadToEndAsync();
                await process.WaitForExitAsync();
                return (process.ExitCode, await output + await error);
            }
            Assert.Equal(0, (await Run("git", "init", "--bare", "--initial-branch=instagram", "origin.git")).Code);
            Assert.Equal(0, (await Run("git", "clone", "origin.git", "seed")).Code);
            Assert.Equal(0, (await Run("git", "-C", "seed", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "seed")).Code);
            Assert.Equal(0, (await Run("git", "-C", "seed", "push", "origin", "instagram")).Code);
            var pod = Build(AgentKind.Claude, AgentAuthMode.Subscription, request => request with {
                Repos = [new RepoRef { Url = Path.Join(scratch, "origin.git"), Branch = "main" }]
            });
            var clone = Assert.Single(pod.InitContainers, c => c.Name == "git-clone");
            var script = clone.Command[2].Replace("/workspace/", scratch + "/workspace/");
            Directory.CreateDirectory(Path.Join(scratch, "workspace"));
            var start = new System.Diagnostics.ProcessStartInfo("/bin/sh") { RedirectStandardOutput = true, RedirectStandardError = true };
            start.ArgumentList.Add("-c"); start.ArgumentList.Add(script);
            start.Environment["HOME"] = scratch;
            start.Environment["REPOS"] = "repo\tmain\t" + Path.Join(scratch, "origin.git");
            start.Environment["TERMINATION_MESSAGE_PATH"] = Path.Join(scratch, "termination");
            using var process = System.Diagnostics.Process.Start(start)!;
            var output = process.StandardOutput.ReadToEndAsync();
            var error = process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync();
            Assert.Equal(128, process.ExitCode);
            var diagnostic = await File.ReadAllTextAsync(Path.Join(scratch, "termination"));
            Assert.Contains("repository-index: 1", diagnostic);
            Assert.Contains("default-branch: instagram", diagnostic);
            Assert.Contains("fatal: Remote branch main not found in upstream origin", diagnostic);
            Assert.Contains("fatal: Remote branch main not found", await output);
            Assert.Equal("", await error);
        }
        finally { Directory.Delete(scratch, recursive: true); }
    }

    [Fact]
    public async Task CloneScript_RedactsCredentialsBeforeLogsAndTerminationMessage()
    {
        if (OperatingSystem.IsWindows()) return;
        var scratch = Path.Join(Path.GetTempPath(), "clone-secrets-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(scratch);
        try
        {
            var git = Path.Join(scratch, "git");
            await File.WriteAllTextAsync(git, "#!/bin/sh\ncase \"$1\" in clone) printf '%s\\n' 'https://user:private-value@example.com/repo private-value' 'aUtHoRiZaTiOn: Bearer header-value' 'ToKeN=query-value ghp_knownvalue glpat-knownvalue' >&2; exit 128;; *) exit 0;; esac\n");
            File.SetUnixFileMode(git, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            var pod = Build(AgentKind.Claude, AgentAuthMode.Subscription, request => request with {
                Repos = [new RepoRef { Url = "https://user:private-value@example.com/repo", Branch = "main" }]
            });
            var clone = Assert.Single(pod.InitContainers, c => c.Name == "git-clone");
            var start = new System.Diagnostics.ProcessStartInfo("/bin/sh") { RedirectStandardOutput = true, RedirectStandardError = true };
            start.ArgumentList.Add("-c"); start.ArgumentList.Add(clone.Command[2]);
            start.Environment["HOME"] = scratch;
            start.Environment["PATH"] = scratch + ":" + Environment.GetEnvironmentVariable("PATH");
            start.Environment["REPOS"] = "repo\tmain\thttps://user:private-value@example.com/repo";
            start.Environment["TERMINATION_MESSAGE_PATH"] = Path.Join(scratch, "termination");
            using var process = System.Diagnostics.Process.Start(start)!;
            var output = process.StandardOutput.ReadToEndAsync();
            var error = process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync();
            Assert.Equal(128, process.ExitCode);
            var visible = await output + await error + await File.ReadAllTextAsync(Path.Join(scratch, "termination"));
            Assert.DoesNotContain("private-value", visible);
            Assert.DoesNotContain("header-value", visible);
            Assert.DoesNotContain("query-value", visible);
            Assert.DoesNotContain("ghp_knownvalue", visible);
            Assert.DoesNotContain("glpat-knownvalue", visible);
            Assert.Contains("[redacted]", visible);
        }
        finally { Directory.Delete(scratch, recursive: true); }
    }

    // The stand-in git fails each clone with the given stderr until the attempt named by
    // SUCCEED_ON, so the factory's emitted script decides what to retry, not a copy of it.
    [System.Runtime.Versioning.UnsupportedOSPlatform("windows")]
    private static async Task<(int Code, string Log, string Termination, int Attempts)> RunCloneScript(
        string stderr, int succeedOn, string delays)
    {
        var scratch = Path.Join(Path.GetTempPath(), "clone-retry-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Join(scratch, "workspace"));
        try
        {
            var git = Path.Join(scratch, "git");
            await File.WriteAllTextAsync(git, "#!/bin/sh\ncase \"$1\" in clone)\n" +
                "  n=$(($(cat \"$SCRATCH/count\" 2>/dev/null || echo 0) + 1)); echo $n > \"$SCRATCH/count\"\n" +
                "  if [ \"$n\" -ge \"$SUCCEED_ON\" ]; then for d; do :; done; mkdir -p \"$d\"; exit 0; fi\n" +
                "  printf '%s\\n' \"$STDERR\" >&2; exit 128;;\n*) exit 0;; esac\n");
            File.SetUnixFileMode(git, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            var pod = Build(AgentKind.Claude, AgentAuthMode.Subscription, request => request with {
                Repos = [new RepoRef { Url = "https://user:private-value@example.com/repo", Branch = "main" }]
            });
            var clone = Assert.Single(pod.InitContainers, c => c.Name == "git-clone");
            var start = new System.Diagnostics.ProcessStartInfo("/bin/sh") { RedirectStandardOutput = true, RedirectStandardError = true };
            start.ArgumentList.Add("-c"); start.ArgumentList.Add(clone.Command[2].Replace("/workspace/", scratch + "/workspace/"));
            start.Environment["HOME"] = scratch;
            start.Environment["SCRATCH"] = scratch;
            start.Environment["PATH"] = scratch + ":" + Environment.GetEnvironmentVariable("PATH");
            start.Environment["REPOS"] = "repo\tmain\thttps://user:private-value@example.com/repo";
            start.Environment["TERMINATION_MESSAGE_PATH"] = Path.Join(scratch, "termination");
            start.Environment["STDERR"] = stderr;
            start.Environment["SUCCEED_ON"] = succeedOn.ToString();
            start.Environment["CLONE_RETRY_DELAYS"] = delays;
            using var process = System.Diagnostics.Process.Start(start)!;
            var output = process.StandardOutput.ReadToEndAsync();
            var error = process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync();
            var termination = Path.Join(scratch, "termination");
            return (process.ExitCode, await output + await error,
                File.Exists(termination) ? await File.ReadAllTextAsync(termination) : "",
                int.Parse(await File.ReadAllTextAsync(Path.Join(scratch, "count"))));
        }
        finally { Directory.Delete(scratch, recursive: true); }
    }

    [Fact]
    public async Task CloneScript_TakesTheRepositoryAddressAsAnAddress()
    {
        // The real git, not the stand-in of the other tests: whether an address that begins with a
        // dash is read as an option is git's decision.
        if (OperatingSystem.IsWindows()) return;
        var scratch = Directory.CreateTempSubdirectory().FullName;
        try
        {
            var pod = Build(AgentKind.Claude, AgentAuthMode.Subscription, request => request with { RepoUrl = "https://example.com/repo" });
            var clone = Assert.Single(pod.InitContainers, c => c.Name == "git-clone");
            var marker = Path.Join(scratch, "marker");
            Directory.CreateDirectory(Path.Join(scratch, "workspace"));
            var start = new System.Diagnostics.ProcessStartInfo("/bin/sh") { RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = scratch };
            start.ArgumentList.Add("-c"); start.ArgumentList.Add(clone.Command[2].Replace("/workspace/", scratch + "/workspace/"));
            start.Environment["HOME"] = scratch;
            start.Environment["REPOS"] = $"repo\t\t--upload-pack=touch {marker};git-upload-pack";
            start.Environment["TERMINATION_MESSAGE_PATH"] = Path.Join(scratch, "termination");
            start.Environment["CLONE_RETRY_DELAYS"] = "";
            using var process = System.Diagnostics.Process.Start(start)!;
            var output = process.StandardOutput.ReadToEndAsync();
            var error = process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync();
            Assert.NotEqual(0, process.ExitCode);
            Assert.Contains("repository '--upload-pack=", await output + await error);
            Assert.False(File.Exists(marker));
        }
        finally { Directory.Delete(scratch, recursive: true); }
    }

    [Theory]
    [InlineData("fatal: unable to access 'https://user:private-value@example.com/repo/': Could not resolve host: example.com")]
    [InlineData("fatal: unable to access 'https://example.com/repo/': Failed to connect to example.com port 443 after 3 ms: Couldn't connect to server")]
    [InlineData("ssh: Could not resolve hostname example.com: Temporary failure in name resolution")]
    [InlineData("fatal: unable to access 'https://example.com/repo/': The requested URL returned error: 503")]
    public async Task CloneScript_RetriesNetworkErrorsUntilTheCloneSucceeds(string stderr)
    {
        if (OperatingSystem.IsWindows()) return;
        var run = await RunCloneScript(stderr, succeedOn: 3, delays: "0 0 0 0");
        Assert.Equal(0, run.Code);
        Assert.Equal(3, run.Attempts);
        Assert.Contains("Repository 1: network error on attempt 2, retrying in 0s.", run.Log);
        Assert.Contains("Clone finished.", run.Log);
        Assert.DoesNotContain("private-value", run.Log);
    }

    [Fact]
    public async Task CloneScript_ExhaustedNetworkRetriesSayNetworkWithoutCredentials()
    {
        if (OperatingSystem.IsWindows()) return;
        var run = await RunCloneScript("fatal: unable to access 'https://user:private-value@example.com/repo/': Could not resolve host: example.com",
            succeedOn: 99, delays: "0 0");
        Assert.Equal(128, run.Code);
        Assert.Equal(3, run.Attempts);
        Assert.Contains("failure: network\nattempts: 3\n", run.Termination);
        Assert.Contains("Could not resolve host: example.com", run.Termination);
        Assert.DoesNotContain("private-value", run.Log + run.Termination);
    }

    [Theory]
    [InlineData("remote: Repository not found.\nfatal: repository 'https://example.com/repo/' not found")]
    [InlineData("fatal: Authentication failed for 'https://example.com/repo/'")]
    [InlineData("fatal: Remote branch main not found in upstream origin")]
    [InlineData("git@example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.")]
    [InlineData("fatal: unable to access 'https://example.com/repo/': The requested URL returned error: 403")]
    public async Task CloneScript_PermanentErrorsFailOnTheFirstAttempt(string stderr)
    {
        if (OperatingSystem.IsWindows()) return;
        var run = await RunCloneScript(stderr, succeedOn: 99, delays: "30 30");
        Assert.Equal(128, run.Code);
        Assert.Equal(1, run.Attempts);
        Assert.DoesNotContain("failure: network", run.Termination);
        Assert.DoesNotContain("retrying", run.Log);
    }

    // The Claude hook denies MCP calls made while /mcp-policy is unreachable only if it knows the
    // session is restricted; a pod started after the owner set a restriction has to say so.
    [Theory]
    [InlineData(true, "1")]
    [InlineData(false, "0")]
    public void Build_SeedsTheMcpRestriction(bool restricted, string expected)
    {
        var request = new CreateSessionRequest { Agent = AgentKind.Claude, AuthMode = AgentAuthMode.ApiKey, Mode = SessionMode.Interactive };
        var pod = AgentPodSpecFactory.Build(Record(AgentKind.Claude, AgentAuthMode.ApiKey, SessionMode.Interactive),
            request, Context() with { McpRestricted = restricted });

        Assert.Equal(expected, Assert.Single(pod.Containers).Env.Single(item => item.Name == "AGENTHUB_MCP_POLICY").Value);
    }

    private static V1PodSpec Build(AgentKind agent, AgentAuthMode auth,
        Func<CreateSessionRequest, CreateSessionRequest>? customize = null,
        OpenClawApiKeySource? openClawApiKeySource = null,
        bool autoApprove = false)
    {
        openClawApiKeySource ??= agent == AgentKind.OpenClaw && auth == AgentAuthMode.ApiKey
            ? OpenClawApiKeySource.Anthropic
            : null;
        var request = new CreateSessionRequest
        {
            Agent = agent,
            AuthMode = auth,
            Mode = SessionMode.Interactive,
            OpenClawApiKeySource = openClawApiKeySource
        };
        if (customize is not null) request = customize(request);
        return AgentPodSpecFactory.Build(
            Record(agent, auth, request.Mode, openClawApiKeySource, autoApprove), request, Context());
    }

    private static SessionRecord Record(AgentKind agent, AgentAuthMode auth, SessionMode mode,
        OpenClawApiKeySource? openClawApiKeySource = null, bool autoApprove = false, StartFiles? files = null) => new()
    {
        StartFiles = files,
        Id = "session-id",
        Owner = "owner",
        Title = "Session",
        Mode = mode,
        Agent = agent,
        AuthMode = auth,
        AutoApprove = autoApprove,
        OpenClawApiKeySource = openClawApiKeySource,
        AgentSessionId = "agent-session-id",
        CallbackToken = "callback-token"
    };

    private static OpenClawApiKeySource? ParseOpenClawApiKeySource(string expectedAuthMode) => expectedAuthMode switch
    {
        "apikey-anthropic" => OpenClawApiKeySource.Anthropic,
        "apikey-openai" => OpenClawApiKeySource.OpenAI,
        "apikey-cursor" => OpenClawApiKeySource.Cursor,
        _ => null
    };

    private static PodBuildContext Context() => new()
    {
        Owner = "owner",
        CredentialsSecretName = "creds-owner",
        ClaudeCredentialSecretName = "claude-owner",
        CodexCredentialSecretName = "codex-owner",
        CursorCredentialSecretName = "cursor-owner",
        OpenClawCredentialSecretName = "openclaw-owner",
        OpenCodeCredentialSecretName = "opencode-owner",
        CallbackUrl = "http://callback/internal/sessions/session-id",
        StatePutUrl = "http://s3/state-put",
        StateGetUrl = "",
        ScrollbackPutUrl = "http://s3/scroll-put",
        TranscriptPutUrl = "http://s3/transcript-put",
        RuntimeImages = new AgentRuntimeImages(
            "runtime-claude", "runtime-codex", "runtime-cursor", "runtime-openclaw", "runtime-opencode", "Always"),
        Runtime = new AgentPodRuntimeSettings
        {
            AgentPort = 7681,
            GitCloneImage = "git-clone",
            MaxCpu = "2",
            MaxMemory = "4Gi"
        }
    };
}
