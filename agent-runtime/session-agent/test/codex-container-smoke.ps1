param(
    [string]$Image = "open-agenthub-dev/agent-runtime-codex:test"
)

$ErrorActionPreference = "Stop"
$fixturePath = Join-Path $PSScriptRoot "fixtures/codex-container"
$policyFixturePath = Join-Path $PSScriptRoot "../fixtures/codex-policy-hook-smoke.js"
$notifyFixturePath = Join-Path $PSScriptRoot "../fixtures/codex-turn-notify-smoke.js"
$fleetFixturePath = Join-Path $PSScriptRoot "../fixtures/codex-fleet-turn-smoke.js"

function Invoke-Docker {
    param([string[]]$Arguments)

    & docker @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "docker exited with code $LASTEXITCODE"
    }
}

# Read the expectation from the Dockerfile's pin rather than repeating the number here:
# update-agent-runtimes.yml rewrites that ARG, and a literal version in this script would
# turn every routine bump into a red build.
$codexDockerfile = Get-Content (Join-Path $PSScriptRoot "../../codex/Dockerfile") -Raw
if ($codexDockerfile -notmatch 'ARG CODEX_VERSION=([0-9]+\.[0-9]+\.[0-9]+)') {
    throw "could not read ARG CODEX_VERSION from the Codex Dockerfile"
}
$expectedVersion = $Matches[1]

$version = & docker run --rm --entrypoint codex $Image --version
if ($LASTEXITCODE -ne 0 -or $version -notmatch [regex]::Escape("codex-cli $expectedVersion")) {
    throw "unexpected Codex CLI version: $version (expected $expectedVersion)"
}

Invoke-Docker @(
    "run", "--rm", "--entrypoint", "sh", $Image, "-c",
    "test -x /usr/local/bin/node && test -x /usr/local/bin/codex"
)
Invoke-Docker @(
    "run", "--rm", "--entrypoint", "codex", $Image,
    "exec", "--sandbox", "danger-full-access", "--json",
    "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "resume", "--help"
)

$mount = "type=bind,source=$fixturePath,target=/fixtures,readonly"
$policyFixtureMount = "type=bind,source=$policyFixturePath,target=/policy-smoke.js,readonly"
$notifyFixtureMount = "type=bind,source=$notifyFixturePath,target=/notify-smoke.js,readonly"
$fleetFixtureMount = "type=bind,source=$fleetFixturePath,target=/fleet-smoke.js,readonly"
$authFixture = Join-Path $fixturePath "subscription-auth.json"
$mcpFixture = Join-Path $fixturePath "mcp.json"
$authMount = "type=bind,source=$authFixture,target=/secrets/codex/auth.json,readonly"
$mcpMount = "type=bind,source=$mcpFixture,target=/secrets/mcp/mcp.json,readonly"
Invoke-Docker @(
    "run", "--rm", "--mount", $mount, "--mount", $authMount,
    "--mount", $mcpMount,
    "--entrypoint", "/fixtures/run-subscription.sh", $Image
)
Invoke-Docker @(
    "run", "--rm", "--mount", $mount,
    "-e", "CODEX_API_KEY=synthetic-codex-key",
    "--entrypoint", "/fixtures/run-api-key.sh", $Image
)
Invoke-Docker @(
    "run", "--rm", "--mount", $policyFixtureMount,
    "--entrypoint", "node", $Image,
    "/policy-smoke.js"
)
Invoke-Docker @(
    "run", "--rm", "--mount", $notifyFixtureMount,
    "--entrypoint", "node", $Image,
    "/notify-smoke.js"
)
Invoke-Docker @(
    "run", "--rm", "--mount", $fleetFixtureMount,
    "--entrypoint", "node", $Image,
    "/fleet-smoke.js"
)

$previousErrorAction = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$missingKeyOutput = & docker @(
    "run", "--rm", "-e", "AGENTHUB_AUTH_MODE=apikey",
    "-e", "AGENTHUB_MODE=autonomous",
    "--entrypoint", "/usr/local/bin/entrypoint.sh", $Image
) 2>&1
$missingKeyExit = $LASTEXITCODE
$ErrorActionPreference = $previousErrorAction
if ($missingKeyExit -eq 0) {
    throw "API-key mode unexpectedly accepted a missing key"
}
$missingKeyText = $missingKeyOutput -join "`n"
if ($missingKeyText -notmatch 'CODEX_API_KEY is required' -or
    $missingKeyText -match 'device-auth') {
    throw "API-key mode did not fail closed: $missingKeyText"
}

Write-Output "Codex container smoke fixtures passed for $Image"
# The fail-closed check above leaves a nonzero $LASTEXITCODE on purpose; GitHub
# Actions' pwsh wrapper would propagate it as the step result — exit clean.
exit 0
