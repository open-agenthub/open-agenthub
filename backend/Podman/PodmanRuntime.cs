using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using k8s.Models;

namespace AgentHub.Api.Services;

// Single API process, dedicated Linux VM, pre-provisioned bridge and trusted local images.
// A pod's immutable ID, not its reusable name, owns the volumes and credential projections.
public sealed class PodmanRuntime(LocalSecrets secrets, IConfiguration config, ILogger<PodmanRuntime> log)
{
    private readonly AgentRuntimeImages _images = (config.GetSection("AgentHub").Get<AgentHubOptions>() ?? new()).RuntimeImages;
    public bool HasConfiguredImage(Models.AgentKind agent) =>
        !string.IsNullOrWhiteSpace(AgentPodSpecFactory.RuntimeImage(agent, _images));

    public LocalSecrets Secrets => secrets;
    private const string Managed = "agenthub.local/managed=1";
    private readonly string _network = config["Podman:Network"] ?? throw new InvalidOperationException("Podman:Network is required.");
    private readonly SemaphoreSlim _changes = new(1, 1);
    private static string Root(string id) => $"/run/agenthub/{id}";
    private static string Safe(string name) => Regex.IsMatch(name, @"\A[A-Za-z0-9_][A-Za-z0-9_.-]*\z")
        ? name : throw new InvalidOperationException("Invalid workload resource name.");

    private static string ChildPath(string parent, string name)
    {
        if (Path.IsPathRooted(name) || Path.GetFileName(name) != name || name is "." or "..")
            throw new InvalidOperationException("Expected a single path component.");
        return Path.Join(parent, Safe(name));
    }

    private async Task<string> Run(CancellationToken ct, string[] args, string? input = null)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(TimeSpan.FromMinutes(6));
        var start = new ProcessStartInfo("podman") { RedirectStandardInput = input is not null, RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false };
        foreach (var arg in args) start.ArgumentList.Add(arg);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Cannot launch Podman.");
        // Do not retain potentially large init-container logs or include them in errors.
        var output = args[0] == "run" ? null : process.StandardOutput.ReadToEndAsync(limit.Token);
        var drain = output is null ? process.StandardOutput.BaseStream.CopyToAsync(Stream.Null, limit.Token) : Task.CompletedTask;
        var error = process.StandardError.BaseStream.CopyToAsync(Stream.Null, limit.Token);
        try
        {
            if (input is not null)
            {
                await process.StandardInput.WriteAsync(input.AsMemory(), limit.Token);
                process.StandardInput.Close();
            }
            await process.WaitForExitAsync(limit.Token);
            await Task.WhenAll(error, drain);
            if (process.ExitCode != 0)
                throw new InvalidOperationException($"Podman {args[0]} {args[1].Split('=')[0]} failed (exit {process.ExitCode}).");
            return output is null ? "" : (await output).Trim();
        }
        catch
        {
            if (!process.HasExited) process.Kill(true);
            throw;
        }
    }

    private async Task<string> Address(string infraId, CancellationToken ct)
    {
        var text = await Run(ct, ["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", Safe(infraId)]);
        return IPAddress.TryParse(text, out var address) ? address.ToString() : throw new InvalidOperationException("Missing Podman bridge address.");
    }

    private static readonly JsonSerializerOptions InspectJson = new() { RespectRequiredConstructorParameters = true };
    private sealed record PodmanContainer(string Name, string State);
    private sealed record PodmanPod(string Name, DateTime Created, string InfraContainerID,
        Dictionary<string, string> Labels, PodmanContainer[]? Containers = null);

    private static PodmanPod ParsePod(string output)
    {
        using var json = JsonDocument.Parse(output);
        var root = json.RootElement;
        var pod = root.ValueKind == JsonValueKind.Array ? root.EnumerateArray().Single() : root;
        return pod.Deserialize<PodmanPod>(InspectJson) ?? throw new JsonException("Missing Podman pod.");
    }

    private async Task<V1PodStatus> AgentStatus(PodmanPod pod, string id, CancellationToken ct)
    {
        var name = $"agent-{id}";
        var agent = pod.Containers?.SingleOrDefault(c => c.Name == name);
        switch (agent?.State)
        {
            case "running":
                return new V1PodStatus { Phase = SessionStatus.Running, PodIP = await Address(pod.InfraContainerID, ct) };
            case "exited" or "stopped":
                var code = await Run(ct, ["inspect", "--format", "{{.State.ExitCode}}", name]);
                return new V1PodStatus { Phase = code == "0" ? SessionStatus.Succeeded : SessionStatus.Failed };
            default:
                return new V1PodStatus { Phase = SessionStatus.Pending };
        }
    }

    public async Task<V1PodList> ListAsync(string? selector, CancellationToken ct)
    {
        var ids = await Run(ct, ["pod", "ps", "--no-trunc", "--quiet", "--filter", $"label={Managed}"]);
        var pods = new V1PodList { Items = [] };
        foreach (var id in ids.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var pod = ParsePod(await Run(ct, ["pod", "inspect", Safe(id)]));
            var meta = new V1ObjectMeta { Uid = id, Name = pod.Name, CreationTimestamp = pod.Created, Labels = pod.Labels };
            if (!LocalSecrets.Matches(meta, selector)) continue;
            pods.Items.Add(new V1Pod { Metadata = meta, Status = await AgentStatus(pod, id, ct) });
        }
        return pods;
    }

    public async Task<V1Pod> ReadAsync(string name, CancellationToken ct) =>
        (await ListAsync(null, ct)).Items.SingleOrDefault(p => p.Metadata.Name == name) ?? throw LocalSecrets.Error(HttpStatusCode.NotFound);

    private async Task Project(V1SecretVolumeSource source, string directory, CancellationToken ct)
    {
        Directory.CreateDirectory(directory);
        V1Secret data;
        try { data = await Secrets.ReadAsync(source.SecretName, ct); }
        catch (k8s.Autorest.HttpOperationException e) when (source.Optional == true && e.Response.StatusCode == HttpStatusCode.NotFound) { return; }
        foreach (var pair in data.Data ?? new Dictionary<string,byte[]>())
        {
            var key = source.Items is null ? pair.Key : source.Items.SingleOrDefault(i => i.Key == pair.Key)?.Path;
            if (key is null) continue;
            var file = ChildPath(directory, key);
            await File.WriteAllBytesAsync(file, pair.Value, ct);
            // The parent is private; only the projected directory is mounted in the remapped namespace.
            if (OperatingSystem.IsLinux()) File.SetUnixFileMode(file, UnixFileMode.UserRead | UnixFileMode.GroupRead | UnixFileMode.OtherRead);
        }
    }

    public async Task<V1Pod> StartAsync(V1Pod body, CancellationToken ct)
    {
        if (!OperatingSystem.IsLinux()) throw new PlatformNotSupportedException();
        var spec = body.Spec;
        var agent = spec.Containers.Single();
        if (spec.SecurityContext.RunAsUser != 1000 || spec.Volumes.Any(v => v.Secret is null && v.EmptyDir is null))
            throw new ArgumentException("Podman requires non-root packaged agents with ephemeral volumes.");
        var name = Safe(body.Metadata.Name);
        await _changes.WaitAsync(ct);
        try
        {
            if ((await ListAsync(null, ct)).Items.Any(p => p.Metadata.Name == name)) throw LocalSecrets.Error(HttpStatusCode.Conflict);
            var args = new List<string> { "pod", "create", "--name", name, "--userns=auto", "--network", _network, "--share", "net", "--label", Managed };
            foreach (var host in config.GetSection("Podman:Hosts").GetChildren())
                args.AddRange(["--add-host", $"{Safe(host.Key)}:{IPAddress.Parse(host.Value!)}"]);
            foreach (var pair in body.Metadata.Labels) args.AddRange(["--label", $"{pair.Key}={pair.Value}"]);
            var id = Safe(await Run(ct, args.ToArray()));
            try
            {
                Directory.CreateDirectory(Root(id), UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
                await Run(ct, ["pod", "start", id]);
                var ip = await Address(await Run(ct, ["pod", "inspect", "--format", "{{.InfraContainerID}}", id]), ct);
                var volumes = new Dictionary<string,string>();
                foreach (var v in spec.Volumes)
                {
                    if (v.Secret is not null)
                    {
                        var path = ChildPath(Root(id), v.Name);
                        await Project(v.Secret, path, ct);
                        volumes.Add(v.Name, path);
                    }
                    else
                    {
                        var volume = $"agenthub-{id}-{Safe(v.Name)}";
                        await Run(ct, ["volume", "create", "--label", $"agenthub.local/pod={id}", volume]);
                        volumes.Add(v.Name, volume);
                    }
                }
                foreach (var c in (spec.InitContainers ?? []).Append(agent))
                {
                    var projected = new HashSet<string>();
                    var limits = agent.Resources.Limits;
                    var cmd = new List<string> { "run", "--pod", id, "--user=1000:1000", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                        "--pull=never", "--pids-limit=512", "--memory", limits["memory"].ToDecimal().ToString("0", CultureInfo.InvariantCulture),
                        "--cpus", limits["cpu"].ToDecimal().ToString(CultureInfo.InvariantCulture) };
                    if (c == agent) cmd.AddRange(["--detach", "--name", $"agent-{id}"]);
                    else cmd.Add("--rm");
                    foreach (var mount in c.VolumeMounts)
                    {
                        var src = volumes[mount.Name];
                        var flags = src.StartsWith('/') ? "ro" : mount.ReadOnlyProperty == true ? "ro" : "U";
                        cmd.AddRange(["--volume", $"{src}:{mount.MountPath}:{flags}"]);
                    }
                    foreach (var e in c.Env ?? [])
                    {
                        var value = e.Value;
                        if (e.ValueFrom?.SecretKeyRef is { } key)
                        {
                            var secret = await Secrets.ReadAsync(key.Name, ct);
                            value = Encoding.UTF8.GetString(secret.Data[key.Key]);
                        }
                        else if (e.ValueFrom?.FieldRef?.FieldPath == "status.podIP") value = ip;
                        else if (e.ValueFrom is not null) throw new NotSupportedException("Unsupported environment projection.");
                        if (!projected.Add(e.Name)) throw new InvalidOperationException("Duplicate workload environment variable.");
                        if (string.IsNullOrEmpty(value)) cmd.AddRange(["--env", $"{Safe(e.Name)}="]);
                        else
                        {
                            var secretName = $"agenthub-{id}-{Guid.NewGuid():N}";
                            await Run(ct, ["secret", "create", "--label", $"agenthub.local/pod={id}", secretName, "-"], value);
                            cmd.AddRange(["--secret", $"{secretName},type=env,target={Safe(e.Name)}"]);
                        }
                    }
                    if (c.Command is { Count: > 0 }) cmd.AddRange(["--entrypoint", c.Command[0]]);
                    cmd.Add(c.Image);
                    cmd.AddRange(c.Command?.Skip(1) ?? []);
                    cmd.AddRange(c.Args ?? []);
                    await Run(ct, cmd.ToArray());
                }
                return await ReadAsync(name, ct);
            }
            catch
            {
                await Remove(id, 1);
                throw;
            }
        }
        finally { _changes.Release(); }
    }

    private async Task Remove(string id, int grace)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(grace + 60));
        var ct = timeout.Token;
        await Run(ct, ["pod", "rm", "--force", "--time", grace.ToString(), Safe(id)]);
        // Podman 5.4 accepts a label on secret creation but has no corresponding list filter.
        var names = await Run(ct, ["secret", "ls", "--format", "{{.Name}}", "--filter", $"name=^agenthub-{id}-[a-f0-9]{{32}}$"]);
        var projections = names.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        if (projections.Length > 0) await Run(ct, ["secret", "rm", .. projections.Select(Safe)]);
        var volumes = await Run(ct, ["volume", "ls", "-q", "--filter", $"label=agenthub.local/pod={id}"]);
        foreach (var v in volumes.Split('\n', StringSplitOptions.RemoveEmptyEntries)) await Run(ct, ["volume", "rm", Safe(v)]);
        if (Directory.Exists(Root(id))) Directory.Delete(Root(id), recursive: true);
        log.LogInformation("Removed Podman execution {Id}", id);
    }
    public async Task DeleteAsync(string name, string? uid, int grace, CancellationToken ct)
    {
        await _changes.WaitAsync(ct);
        try
        {
            var pod = (await ListAsync(null, ct)).Items.SingleOrDefault(p => p.Metadata.Name == name);
            if (pod is null) return;
            if (uid is not null && pod.Metadata.Uid != uid) throw LocalSecrets.Error(HttpStatusCode.Conflict);
            await Remove(pod.Metadata.Uid, grace);
        }
        finally { _changes.Release(); }
    }
}
