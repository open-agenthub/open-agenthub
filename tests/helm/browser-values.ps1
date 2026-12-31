param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$chartPath = Join-Path $repoRoot 'helm/open-agenthub'

if (-not (Get-Command helm -ErrorAction SilentlyContinue)) { throw 'helm is required.' }

# Read the expectation from Chart.yaml rather than repeating the number here: this is the
# appVersion the fallback resolves to, and a literal version in this script turns every
# release bump into a red build for no reason (the Codex smoke script does the same with
# the pinned CLI version).
$appVersion = (Select-String -Path (Join-Path $chartPath 'Chart.yaml') -Pattern '^appVersion:\s*"?([^"\s]+)"?').Matches[0].Groups[1].Value
if (-not $appVersion) { throw 'could not read appVersion from Chart.yaml' }

function Render([string[]]$Arguments = @()) {
    $output = & helm template agenthub-test $chartPath --namespace agenthub-test --set-string postgres.password=test-only @Arguments
    if ($LASTEXITCODE -ne 0) { throw "helm template failed with exit code $LASTEXITCODE" }
    return $output -join "`n"
}
function Assert-Contains([string]$Text, [string]$Expected) {
    if (-not $Text.Contains($Expected)) { throw "Rendered chart is missing: $Expected" }
}
function Assert-NotContains([string]$Text, [string]$Expected) {
    if ($Text.Contains($Expected)) { throw "Rendered chart unexpectedly contains: $Expected" }
}

$enabled = Render
foreach ($expected in @(
    'AgentHub__AutoUpdateRuntimeImages: "false"',
    'AgentHub__ControlNamespace: "agenthub-test"',
    'Browser__Enabled: "true"',
    "Browser__Image: `"ghcr.io/open-agenthub/open-agenthub/browser:$appVersion`"",
    'Browser__PullPolicy: "IfNotPresent"',
    'Browser__CpuRequest: "250m"',
    'Browser__MemoryRequest: "512Mi"',
    'Browser__CpuLimit: "1"',
    'Browser__MemoryLimit: "2Gi"',
    'Browser__ScreenWidth: "2560"',
    'Browser__ScreenHeight: "1600"',
    'Browser__StartupTimeoutSeconds: "90"',
    'Browser__CookieCheckpointSeconds: "60"',
    'Browser__CookieStateMaxBytes: "1048576"',
    'Browser__Scheduled__Enabled: "true"',
    'Browser__Scheduled__MaxRunning: "5"',
    'Browser__PreviewPorts__0: "3000"',
    'Browser__PreviewPorts__2: "5173"',
    'resources: ["networkpolicies"]',
    # deletecollection included deliberately: session teardown removes a session's policies by
    # label selector in one call, and without the verb every delete fails with a 403.
    'verbs: ["get", "list", "watch", "create", "delete", "deletecollection"]'
)) { Assert-Contains $enabled $expected }

$custom = Render @(
    '--set-string', 'browser.image.repository=registry.example.com/browser',
    '--set-string', 'browser.image.tag=pinned',
    '--set', 'browser.extraEgressPorts[0]=8443',
    '--set', 'browser.scheduled.enabled=false',
    '--set', 'browser.scheduled.maxRunning=2'
)
Assert-Contains $custom 'Browser__Scheduled__Enabled: "false"'
Assert-Contains $custom 'Browser__Scheduled__MaxRunning: "2"'

# As after an upgrade with --reuse-values from a chart that did not have the key.
$reused = Render @('--set', 'browser.scheduled=null')
Assert-Contains $reused 'Browser__Scheduled__Enabled: "true"'
Assert-Contains $reused 'Browser__Scheduled__MaxRunning: "5"'
Assert-Contains $custom 'Browser__Image: "registry.example.com/browser:pinned"'

# The browser follows the shared image.tag like every other component, and the shared tag
# falls back to the chart version when none is configured at all.
$sharedTag = Render @('--set-string', 'image.tag=v9.9.9')
Assert-Contains $sharedTag 'Browser__Image: "ghcr.io/open-agenthub/open-agenthub/browser:v9.9.9"'

# An explicitly empty image.tag is the default again: every component, the agent runtimes
# included, resolves to appVersion instead of failing the render.
$noTag = Render @('--set-string', 'image.tag=')
Assert-Contains $noTag "Browser__Image: `"ghcr.io/open-agenthub/open-agenthub/browser:$appVersion`""
Assert-Contains $custom 'Browser__ExtraEgressPorts__0: "8443"'

$disabled = Render @('--set', 'browser.enabled=false')
Assert-Contains $disabled 'Browser__Enabled: "false"'
Assert-Contains $disabled 'name: allow-agent-egress'
Assert-Contains $disabled 'name: allow-agent-to-backend'
Assert-NotContains $disabled 'port: 9222'
# Per-session network policies come from the browser AND from approved runtime port requests,
# so turning the browser off alone must not drop the permission — an instance running port
# requests would then be unable to manage the policies it creates.
Assert-Contains $disabled 'resources: ["networkpolicies"]'

# Least privilege still holds: with none of the three features enabled there is nothing to
# manage. Session containers count as one: the session pod's egress to its helper namespace is a
# per-session policy (tests/helm/session-containers-values.ps1).
$noPolicies = Render @('--set', 'browser.enabled=false', '--set', 'agent.portRequests.enabled=false',
    '--set', 'sessionContainers.enabled=false')
Assert-NotContains $noPolicies 'resources: ["networkpolicies"]'


$runtimeUpdates = Render @('--set', 'agent.autoUpdateRuntimeImages=true')
Assert-Contains $runtimeUpdates 'AgentHub__AutoUpdateRuntimeImages: "true"'

Write-Output 'Browser Helm values and least-privilege RBAC assertions passed.'

Assert-Contains $enabled 'Dictation__Endpoint: ""'
Assert-Contains $enabled 'Dictation__BrowserSpeechRecognition: "false"'
Assert-NotContains $enabled 'Dictation__ApiKey'
$voice = Render @('--set-string', 'dictation.endpoint=https://example.com/audio/transcriptions,dictation.model=local,dictation.existingSecret=speech', '--set', 'dictation.browserSpeechRecognition=true')
Assert-Contains $voice 'Dictation__Endpoint: "https://example.com/audio/transcriptions"'
Assert-Contains $voice 'Dictation__Model: "local"'
Assert-Contains $voice 'Dictation__BrowserSpeechRecognition: "true"'
Assert-Contains $voice 'secretKeyRef: { name: "speech", key: apiKey }'
