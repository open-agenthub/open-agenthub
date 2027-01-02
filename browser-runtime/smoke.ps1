param(
    [string]$Image = "open-agenthub-browser:test",
    [switch]$Build
)

$ErrorActionPreference = "Stop"
$container = "agenthub-browser-smoke"

if ($Build) {
    docker build -t $Image -f "$PSScriptRoot/Dockerfile" (Split-Path $PSScriptRoot -Parent)
    if ($LASTEXITCODE -ne 0) { throw "Browser image build failed" }
}

try {
    # Supply the empty preparation response of a session without saved browser state.
    docker run -d --rm --name $container --read-only `
        --tmpfs /data:rw,uid=1000,gid=1000 `
        --tmpfs /tmp:rw,uid=1000,gid=1000 `
        --tmpfs /dev/shm:rw,uid=1000,gid=1000 `
        -e AGENTHUB_BROWSER_PREPARATION_URL='data:application/json;base64,eyJyZXN0cmljdGVkIjpmYWxzZSwiZW50cmllcyI6W119' `
        -e AGENTHUB_BROWSER_LEASE_TOKEN=fixture `
        -p 19222:9222 -p 16080:6080 -p 16081:6081 -p 16082:6082 $Image | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Browser container failed to start" }

    $deadline = (Get-Date).AddSeconds(90)
    do {
        Start-Sleep -Milliseconds 500
        try { $version = Invoke-RestMethod http://127.0.0.1:19222/json/version -TimeoutSec 2 } catch { $version = $null }
    } until ($version.webSocketDebuggerUrl -or (Get-Date) -gt $deadline)
    if (-not $version.webSocketDebuggerUrl) { throw "CDP did not become ready" }

    $healthDeadline = (Get-Date).AddSeconds(30)
    do {
        try { $health = Invoke-WebRequest http://127.0.0.1:16081/healthz -UseBasicParsing -TimeoutSec 2 } catch { $health = $null }
        if ($health.StatusCode -ne 200) { Start-Sleep -Milliseconds 250 }
    } until ($health.StatusCode -eq 200 -or (Get-Date) -gt $healthDeadline)
    if ($health.StatusCode -ne 200) { throw "Health endpoint failed" }

    $key = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes("fixture"))
    $label = [Text.Encoding]::UTF8.GetBytes("browser-viewer-v1")
    $viewer = [Convert]::ToHexString([Security.Cryptography.HMACSHA256]::HashData($key, $label)).ToLowerInvariant()
    foreach ($rfbPort in @(16080, 16082)) {
        $socket = [Net.WebSockets.ClientWebSocket]::new()
        $socket.Options.SetRequestHeader("X-Browser-Viewer", $viewer)
        $socket.Options.AddSubProtocol("binary")
        $socketTimeout = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(10))
        try {
            [void]$socket.ConnectAsync([Uri]"ws://127.0.0.1:$rfbPort/", $socketTimeout.Token).GetAwaiter().GetResult()
            if ($socket.State -ne [Net.WebSockets.WebSocketState]::Open) { throw "RFB WebSocket upgrade failed on $rfbPort" }
            [void]$socket.CloseAsync([Net.WebSockets.WebSocketCloseStatus]::NormalClosure,
                "smoke complete", [Threading.CancellationToken]::None).GetAwaiter().GetResult()
        } finally {
            $socketTimeout.Dispose()
            $socket.Dispose()
        }
    }

    docker exec $container sh -c '! command -v npm && ! command -v npx && test ! -e /usr/local/lib/node_modules/npm'
    if ($LASTEXITCODE -ne 0) { throw "npm is still in the browser runtime" }

    # Piped rather than copied in: the root filesystem is read-only, and the script must not
    # become part of the image just to be run here.
    Get-Content -Raw (Join-Path $PSScriptRoot "webgl-smoke.mjs") |
        docker exec -i -w /opt/browser $container node --input-type=module -
    if ($LASTEXITCODE -ne 0) { throw "WebGL is unavailable in the browser runtime" }

    Get-Content -Raw (Join-Path $PSScriptRoot "font-smoke.mjs") |
        docker exec -i -w /opt/browser $container node --input-type=module -
    if ($LASTEXITCODE -ne 0) { throw "Symbol font is unavailable in the browser runtime" }

    $uid = docker exec $container id -u
    if ($uid.Trim() -ne "1000") { throw "Container is not running as UID 1000" }
    docker exec $container sh -c "touch /root-write-test" 2>$null
    if ($LASTEXITCODE -eq 0) { throw "Read-only root filesystem check failed" }
    docker exec $container sh -c "touch /data/write-test && rm /data/write-test"
    if ($LASTEXITCODE -ne 0) { throw "Writable runtime mount check failed" }

    Write-Host "Browser runtime smoke test passed."
} finally {
    docker stop $container 2>$null | Out-Null
}
