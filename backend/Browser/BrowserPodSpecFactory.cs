using System.Net;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using k8s;
using k8s.Models;

namespace AgentHub.Api.Browser;

public sealed record BrowserPodResources(
    V1Pod Pod,
    V1NetworkPolicy CdpIngress,
    V1NetworkPolicy CdpEgress,
    V1NetworkPolicy BrowserEgress,
    V1NetworkPolicy VncIngress,
    V1NetworkPolicy? PreviewIngress = null,
    V1NetworkPolicy? PreviewEgress = null)
{
    /// <summary>Every policy that belongs to this lease, in creation order.</summary>
    public IEnumerable<V1NetworkPolicy> Policies =>
        new[] { CdpIngress, CdpEgress, BrowserEgress, VncIngress, PreviewIngress, PreviewEgress }
            .Where(policy => policy is not null)!;
}

public sealed record BrowserPodContext
{
    public required string Namespace { get; init; }
    public required string ControlNamespace { get; init; }
    public string PreparationUrl { get; init; } = "";
    public required string CallbackUrl { get; init; }
    public required string LeaseToken { get; init; }
    public required IPAddress AgentPodIp { get; init; }
    public required BrowserOptions Options { get; init; }
    /// <summary>Set for a run of a scheduled session: its browser stores nothing, ends with the Job and is reachable
    /// from this run's pod only.</summary>
    public ScheduledRun? Run { get; init; }
}

public static class BrowserPodSpecFactory
{
    private const string SessionLabel = "agenthub.dev/session";
    private const string ComponentLabel = "agenthub.dev/component";
    public const string LeaseLabel = "agenthub.dev/browser-lease";

    private const string RunLabel = "batch.kubernetes.io/controller-uid";

    public static BrowserPodResources Build(
        SessionRecord session, BrowserLease lease, BrowserPodContext context)
    {
        var options = context.Options;
        var name = $"browser-{session.Id}";
        var labels = Labels(session.Id, "browser");
        labels[LeaseLabel] = lease.LeaseId;
        var security = new V1SecurityContext
        {
            AllowPrivilegeEscalation = false,
            ReadOnlyRootFilesystem = true,
            RunAsNonRoot = true,
            RunAsUser = 1000,
            RunAsGroup = 1000,
            Capabilities = new V1Capabilities { Drop = ["ALL"] }
        };
        var mounts = new List<V1VolumeMount>
        {
            new() { Name = "data", MountPath = "/data" },
            new() { Name = "tmp", MountPath = "/tmp", SubPath = "tmp" },
            new() { Name = "downloads", MountPath = "/downloads" },
            new() { Name = "shm", MountPath = "/dev/shm" }
        };
        var container = new V1Container
        {
            Name = "browser",
            Image = options.Image,
            ImagePullPolicy = options.PullPolicy,
            SecurityContext = security,
            Env =
            [
                new() { Name = "HOME", Value = "/data/home" },
                new() { Name = "AGENTHUB_BROWSER_SCREEN", Value = $"{options.ScreenWidth}x{options.ScreenHeight}" },
                new() { Name = "AGENTHUB_BROWSER_LEASE_ID", Value = lease.LeaseId },
                new() { Name = "AGENTHUB_BROWSER_LEASE_TOKEN", Value = context.LeaseToken },
                new() { Name = "AGENTHUB_BROWSER_PREPARATION_URL", Value = context.PreparationUrl },
                new() { Name = "AGENTHUB_BROWSER_CALLBACK_URL", Value = context.CallbackUrl },
                new() { Name = "AGENTHUB_BROWSER_COOKIE_CHECKPOINT_SECONDS", Value = options.CookieCheckpointSeconds.ToString() },
                new() { Name = "AGENTHUB_BROWSER_COOKIE_MAX_BYTES", Value = options.CookieStateMaxBytes.ToString() }
            ],
            Ports =
            [
                new() { Name = "cdp", ContainerPort = 9222 },
                new() { Name = "rfb-ws", ContainerPort = 6080 },
                new() { Name = "rfb-view", ContainerPort = 6082 },
                new() { Name = "health", ContainerPort = 6081 }
            ],
            VolumeMounts = mounts,
            Resources = new V1ResourceRequirements
            {
                Requests = new Dictionary<string, ResourceQuantity>
                {
                    ["cpu"] = new(options.CpuRequest), ["memory"] = new(options.MemoryRequest)
                },
                Limits = new Dictionary<string, ResourceQuantity>
                {
                    ["cpu"] = new(options.CpuLimit), ["memory"] = new(options.MemoryLimit)
                }
            },
            ReadinessProbe = new V1Probe
            {
                HttpGet = new V1HTTPGetAction { Path = "/healthz", Port = 6081 },
                InitialDelaySeconds = 2,
                PeriodSeconds = 2,
                TimeoutSeconds = 1,
                FailureThreshold = 45
            }
        };
        var initContainers = new List<V1Container> { TemporaryVolume.Prepare(options.Image, options.PullPolicy) };
        var volumes = new List<V1Volume>
        {
            new() { Name = "data", EmptyDir = new V1EmptyDirVolumeSource() },
            new() { Name = "tmp", EmptyDir = new V1EmptyDirVolumeSource() },
            new() { Name = "downloads", EmptyDir = new V1EmptyDirVolumeSource { Medium = "Memory", SizeLimit = new ResourceQuantity("64Mi") } },
            new() { Name = "shm", EmptyDir = new V1EmptyDirVolumeSource { Medium = "Memory", SizeLimit = new ResourceQuantity("512Mi") } }
        };
        if (!string.IsNullOrWhiteSpace(options.TrustedCaConfigMap))
        {
            // The policy directory is a read-only mount the init container fills: the root
            // filesystem is read-only, and a policy in the profile under /data would be
            // writable by the browser process it is meant to constrain.
            volumes.Add(TrustedCa.SourceVolume(options.TrustedCaConfigMap));
            volumes.Add(new V1Volume { Name = "chromium-policies", EmptyDir = new V1EmptyDirVolumeSource { SizeLimit = new ResourceQuantity("8Mi") } });
            initContainers.Add(new V1Container
            {
                Name = "trusted-ca",
                Image = options.Image,
                ImagePullPolicy = options.PullPolicy,
                Command = ["/bin/sh", "-c", TrustedCa.ChromiumPolicyScript.Replace("\r\n", "\n")],
                VolumeMounts =
                [
                    TrustedCa.SourceMount(),
                    new() { Name = "chromium-policies", MountPath = TrustedCa.ChromiumPolicyDirectory }
                ],
                SecurityContext = security
            });
            mounts.Add(new V1VolumeMount
            {
                // Mounting the directory would hide the browser image's own managed policies.
                Name = "chromium-policies", SubPath = "agenthub-trusted-ca.json",
                MountPath = TrustedCa.ChromiumPolicyDirectory + "/agenthub-trusted-ca.json", ReadOnlyProperty = true
            });
        }
        var pod = new V1Pod
        {
            Metadata = new V1ObjectMeta
            {
                Name = name,
                NamespaceProperty = context.Namespace,
                Labels = labels
            },
            Spec = new V1PodSpec
            {
                AutomountServiceAccountToken = false,
                ServiceAccountName = "agenthub-agent",
                EnableServiceLinks = false,
                RestartPolicy = "Never",
                // Counted from the pod's start. The hub stops the browser with the run; this is for when it cannot.
                ActiveDeadlineSeconds = context.Run?.EndsAt is { } ends
                    ? Math.Max(1, (long)(ends - DateTime.UtcNow).TotalSeconds) : null,
                TerminationGracePeriodSeconds = 50,
                RuntimeClassName = string.IsNullOrWhiteSpace(options.RuntimeClassName)
                    ? null : options.RuntimeClassName,
                SecurityContext = new V1PodSecurityContext
                {
                    RunAsNonRoot = true,
                    RunAsUser = 1000,
                    RunAsGroup = 1000,
                    FsGroup = 1000,
                    SeccompProfile = new V1SeccompProfile { Type = "RuntimeDefault" }
                },
                InitContainers = initContainers,
                Containers = [container],
                Volumes = volumes,
                ImagePullSecrets = string.IsNullOrWhiteSpace(options.ImagePullSecret)
                    ? null : [new V1LocalObjectReference { Name = options.ImagePullSecret }]
            }
        };

        var agentPodIp = context.AgentPodIp.IsIPv4MappedToIPv6
            ? context.AgentPodIp.MapToIPv4() : context.AgentPodIp;
        var agentAddress = new V1NetworkPolicyPeer(ipBlock: new V1IPBlock
        {
            Cidr = $"{agentPodIp}/{(agentPodIp.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork ? 32 : 128)}"
        });
        var browserPod = Labels(session.Id, "browser");
        var agentPod = Labels(session.Id, "agent");
        if (context.Run is { } run)
        {
            // A finished pod keeps its address, and the next run's can get the same one. So the run is selected by its
            // label and no rule names an address; the API server refuses the two together.
            agentPod[RunLabel] = run.JobUid;
            browserPod[LeaseLabel] = lease.LeaseId;
            agentAddress = new V1NetworkPolicyPeer(podSelector: Selector(agentPod));
        }
        var cdpPort = new V1NetworkPolicyPort(protocol: "TCP", port: 9222);
        var cdpIngress = Policy(
            $"{name}-cdp-in", context.Namespace, browserPod, ["Ingress"], lease.LeaseId,
            ingress:
            [
                new V1NetworkPolicyIngressRule
                {
                    FromProperty = [agentAddress],
                    Ports = [cdpPort]
                }
            ]);
        var cdpEgress = Policy(
            $"{name}-cdp-out", context.Namespace, agentPod, ["Egress"], lease.LeaseId,
            egress:
            [
                new V1NetworkPolicyEgressRule
                {
                    To = [new V1NetworkPolicyPeer(podSelector: Selector(browserPod))],
                    Ports = [cdpPort]
                }
            ]);
        var backendPeer = new V1NetworkPolicyPeer(
            namespaceSelector: Selector(new Dictionary<string, string>
            {
                ["kubernetes.io/metadata.name"] = context.ControlNamespace
            }),
            podSelector: Selector(new Dictionary<string, string> { ["app"] = "agenthub-backend" }));
        var internetPeer = new V1NetworkPolicyPeer
        {
            IpBlock = new V1IPBlock { Cidr = "0.0.0.0/0" }
        };
        var webPorts = new[] { 80, 443 }
            .Concat(options.ExtraEgressPorts)
            .Where(port => port is > 0 and <= 65535)
            .Distinct()
            .Select(port => new V1NetworkPolicyPort(protocol: "TCP", port: port))
            .ToList();
        var browserEgress = Policy(
            $"{name}-egress", context.Namespace, browserPod, ["Egress"], lease.LeaseId,
            egress:
            [
                new V1NetworkPolicyEgressRule
                {
                    To = [internetPeer],
                    Ports =
                    [
                        new V1NetworkPolicyPort(protocol: "UDP", port: 53),
                        new V1NetworkPolicyPort(protocol: "TCP", port: 53)
                    ]
                },
                new V1NetworkPolicyEgressRule { To = [internetPeer], Ports = webPorts },
                new V1NetworkPolicyEgressRule
                {
                    To = [backendPeer],
                    Ports =
                    [
                        new V1NetworkPolicyPort(protocol: "TCP", port: 80),
                        new V1NetworkPolicyPort(protocol: "TCP", port: 8080)
                    ]
                }
            ]);

        var vncIngress = Policy(
            $"{name}-vnc-in", context.Namespace, browserPod, ["Ingress"], lease.LeaseId,
            ingress:
            [
                new V1NetworkPolicyIngressRule
                {
                    FromProperty = [backendPeer],
                    Ports =
                    [
                        new V1NetworkPolicyPort(protocol: "TCP", port: 6080),
                        new V1NetworkPolicyPort(protocol: "TCP", port: 6081),
                        new V1NetworkPolicyPort(protocol: "TCP", port: 6082)
                    ]
                }
            ]);

        // Preview: let the browser open a server the agent runs in its own pod, so a page
        // being built can be looked at without publishing it anywhere. The namespace denies
        // this by default, so it takes a matching pair — egress on the browser, ingress on
        // the agent — exactly like CDP in the other direction.
        var previewPorts = (options.PreviewPorts ?? [])
            .Where(port => port is > 0 and <= 65535)
            .Distinct()
            .Select(port => new V1NetworkPolicyPort(protocol: "TCP", port: port))
            .ToList();
        V1NetworkPolicy? previewIngress = null;
        V1NetworkPolicy? previewEgress = null;
        if (previewPorts.Count > 0)
        {
            previewIngress = Policy(
                $"{name}-preview-in", context.Namespace, agentPod, ["Ingress"], lease.LeaseId,
                ingress:
                [
                    new V1NetworkPolicyIngressRule
                    {
                        FromProperty = [new V1NetworkPolicyPeer(podSelector: Selector(browserPod))],
                        Ports = previewPorts
                    }
                ]);
            previewEgress = Policy(
                $"{name}-preview-out", context.Namespace, browserPod, ["Egress"], lease.LeaseId,
                egress:
                [
                    new V1NetworkPolicyEgressRule
                    {
                        To = [agentAddress],
                        Ports = previewPorts
                    }
                ]);
        }

        return new BrowserPodResources(
            pod, cdpIngress, cdpEgress, browserEgress, vncIngress, previewIngress, previewEgress);
    }

    private static V1NetworkPolicy Policy(string name, string ns,
        Dictionary<string, string> selector, IList<string> policyTypes, string leaseId,
        IList<V1NetworkPolicyIngressRule>? ingress = null,
        IList<V1NetworkPolicyEgressRule>? egress = null) => new()
    {
        Metadata = new V1ObjectMeta
        {
            Name = name,
            NamespaceProperty = ns,
            Labels = new Dictionary<string, string>
            {
                [SessionLabel] = selector[SessionLabel],
                ["agenthub.dev/browser-resource"] = "true",
                [LeaseLabel] = leaseId
            }
        },
        Spec = new V1NetworkPolicySpec
        {
            PodSelector = Selector(selector),
            PolicyTypes = policyTypes,
            Ingress = ingress,
            Egress = egress
        }
    };

    private static V1LabelSelector Selector(Dictionary<string, string> labels) =>
        new(matchLabels: labels);


    private static Dictionary<string, string> Labels(string sessionId, string component) => new()
    {
        [SessionLabel] = sessionId,
        [ComponentLabel] = component
    };
}
