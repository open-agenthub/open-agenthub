param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path

function Signal([string[]]$Arguments) {
    $rendered = & helm template test (Join-Path $repoRoot 'helm/open-agenthub') --namespace agenthub --set postgres.password=test @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) { throw ($rendered -join "`n") }
    # Only the documents of the Signal template, so a match cannot come from another workload.
    return ((($rendered -join "`n") -split "`n---") | Where-Object { $_ -match '# Source: open-agenthub/templates/signal-cli.yaml' }) -join "`n---"
}

if (Signal @()) { throw 'the Signal service must be off by default' }

$signal = Signal @('--set', 'chat.signal.enabled=true', '--set-string', 'chat.signal.number=+15551234567', '--set', 'backend.replicas=1')
if ($signal -notmatch 'image: "bbernhard/signal-cli-rest-api:[^"@]+@sha256:[0-9a-f]{64}"') { throw 'the Signal image must be pinned by digest' }
# A second entry of the same name would silently replace the first one.
if ([regex]::Matches($signal, 'name: JAVA_OPTS,').Count -ne 1 -or $signal -notmatch '\{ name: JAVA_OPTS, value: "-XX:\+IgnoreUnrecognizedVMOptions -XX:-UseBASE64Intrinsics" \}') {
    throw 'Java in the Signal image must run without its Base64 fast path (CVE-2026-114938)'
}

Write-Host 'Signal values verified.'
