param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path

function Render([string[]]$Arguments) {
    $rendered = & helm template test (Join-Path $repoRoot 'helm/open-agenthub') --namespace agenthub --set postgres.password=test @Arguments 2>&1
    return @{ Ok = ($LASTEXITCODE -eq 0); Text = ($rendered -join "`n") }
}

function Speech([string]$Text) {
    # Only the documents of the speech template, so a match cannot come from another workload.
    return (($Text -split "`n---") | Where-Object { $_ -match '# Source: open-agenthub/templates/speech.yaml' }) -join "`n---"
}

$default = Render @()
if (-not $default.Ok) { throw $default.Text }
if ($default.Text -match 'agenthub-speech') { throw 'the bundled speech service must be off by default' }
if ($default.Text -notmatch 'Dictation__Endpoint: ""') { throw 'without the bundled service the endpoint must stay empty' }

$on = Render @('--set', 'dictation.bundled.enabled=true')
if (-not $on.Ok) { throw $on.Text }
$speech = Speech $on.Text
if ($on.Text -notmatch 'Dictation__Endpoint: "http://agenthub-speech\.agenthub\.svc:8080/v1/audio/transcriptions"') {
    throw 'enabling the bundled service must point the backend at its Service'
}
if ($speech -notmatch 'image: "ghcr\.io/ggml-org/whisper\.cpp:[^"@]+@sha256:[0-9a-f]{64}"') { throw 'the speech image must be pinned by digest' }
foreach ($required in @(
    'runAsNonRoot: true', 'runAsUser: 1000', 'readOnlyRootFilesystem: true', 'allowPrivilegeEscalation: false',
    'drop: \["ALL"\]', 'automountServiceAccountToken: false', 'emptyDir: \{ medium: Memory, sizeLimit: 64Mi \}',
    '- --tmp-dir\s+- /tmp', '- --beam-size\s+- "5"', '- --threads\s+- "2"', 'strategy: \{ type: Recreate \}',
    'claimName: agenthub-speech-models', 'SHA256, value: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"',
    'sha256sum -c'
)) {
    if ($speech -notmatch $required) { throw "speech workload is missing: $required" }
}
if ($speech -notmatch 'policyTypes: \[Ingress, Egress\]\s+ingress:\s+- from:\s+- podSelector:\s+matchLabels: \{ app: agenthub-backend \}\s+ports:\s+- \{ protocol: TCP, port: 8080 \}') {
    throw 'only backend pods may reach the speech service'
}
if ($speech -match 'namespaceSelector') { throw 'the speech policy must not admit other namespaces' }
if ($speech -notmatch 'egress:\s+- ports:\s+- \{ protocol: UDP, port: 53 \}\s+- \{ protocol: TCP, port: 53 \}\s+- \{ protocol: TCP, port: 443 \}') {
    throw 'the model download needs DNS and HTTPS egress'
}

$offline = Speech (Render @('--set', 'dictation.bundled.enabled=true', '--set', 'dictation.bundled.downloadModel=false')).Text
if ($offline -notmatch 'egress: \[\]') { throw 'without a download the speech pod needs no egress' }

$base = Speech (Render @('--set', 'dictation.bundled.enabled=true', '--set', 'dictation.bundled.model=base', '--set-string', 'dictation.bundled.resources.limits.cpu=1500m')).Text
if ($base -notmatch '/models/ggml-base\.bin' -or $base -notmatch '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe') {
    throw 'model base must use its pinned file and digest'
}
if ($base -notmatch '- --threads\s+- "1"') { throw 'threads must follow a millicore CPU limit down' }

$ephemeral = Speech (Render @('--set', 'dictation.bundled.enabled=true', '--set', 'dictation.bundled.persistence.enabled=false', '--set', 'dictation.bundled.replicas=2')).Text
if ($ephemeral -match 'PersistentVolumeClaim' -or $ephemeral -match 'Recreate' -or $ephemeral -notmatch 'replicas: 2') {
    throw 'without persistence each replica keeps its own model in an emptyDir'
}

foreach ($case in @(
    @(@('--set', 'dictation.endpoint=https://speech.example.com/v1/audio/transcriptions'), 'exclude each other'),
    @(@('--set', 'dictation.bundled.model=medium'), 'modelSha256 must be'),
    @(@('--set', 'dictation.bundled.model=medium', '--set', 'dictation.bundled.modelSha256=1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b'), 'modelUrl is required'),
    @(@('--set', 'dictation.bundled.replicas=2'), 'ReadWriteMany')
)) {
    $result = Render (@('--set', 'dictation.bundled.enabled=true') + $case[0])
    if ($result.Ok -or $result.Text -notmatch $case[1]) { throw "expected a render failure mentioning '$($case[1])'" }
}

# The order of the speech sources (docs/voice-input.md). A comma inside --set-string needs a backslash.
if ($default.Text -notmatch 'Dictation__Order: ""') { throw 'without an order the sources must stay as they were' }
$ordered = Render @('--set', 'dictation.bundled.enabled=true', '--set-string', 'dictation.order=Browser\, server')
if (-not $ordered.Ok -or $ordered.Text -notmatch 'Dictation__Order: "browser,server"') { throw "browser before server must render: $($ordered.Text)" }
foreach ($case in @(
    @('server\,browser', 'must not put browser after server'),
    @('browser\,cloud', 'is not one of'),
    @('browser\,server\,browser', 'is not one of')
)) {
    $result = Render @('--set', 'dictation.bundled.enabled=true', '--set-string', "dictation.order=$($case[0])")
    if ($result.Ok -or $result.Text -notmatch $case[1]) { throw "dictation.order=$($case[0]) must be refused with '$($case[1])'" }
}
$nowhere = Render @('--set-string', 'dictation.order=browser\,server')
if ($nowhere.Ok -or $nowhere.Text -notmatch 'names server') { throw 'an order with server needs a server' }

Write-Output 'Bundled speech-to-text Helm assertions passed.'
# The expected render failures above leave LASTEXITCODE at 1, which the runner would report.
exit 0
