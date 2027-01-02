param()

# Chart assertions for the Enterprise group source (#602, docs/enterprise-groups.md).

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$chartPath = Join-Path $repoRoot 'helm/open-agenthub'

if (-not (Get-Command helm -ErrorAction SilentlyContinue)) { throw 'helm is required.' }

function Render([string[]]$Arguments = @()) {
    $output = & helm template agenthub-test $chartPath --namespace agenthub-test --set-string postgres.password=test-only @Arguments 2>&1
    return @{ Code = $LASTEXITCODE; Text = ($output -join "`n") }
}
function Assert-Contains([string]$Text, [string]$Expected) {
    if (-not $Text.Contains($Expected)) { throw "Rendered chart is missing: $Expected" }
}

# --- Default: the access token, as before #602. ---
$default = Render
if ($default.Code -ne 0) { throw "helm template failed: $($default.Text)" }
Assert-Contains $default.Text 'Ee__Groups__Source: "accessToken"'
Assert-Contains $default.Text 'Ee__Groups__Claim: "groups"'
Assert-Contains $default.Text 'Ee__Groups__RefreshSeconds: "300"'
Assert-Contains $default.Text 'Ee__Groups__UserinfoTimeoutSeconds: "5"'
Assert-Contains $default.Text 'Ee__Groups__UserinfoEndpoint: ""'
Assert-Contains $default.Text 'Ee__Groups__MaxStaleMinutes: "60"'
Assert-Contains $default.Text 'Ee__Groups__ShareVisibility: "all"'

# --- Addresses managed by the organisation (docs/confirmed-addresses.md): only when the operator says so. ---
Assert-Contains $default.Text 'Oidc__EmailsManaged: "false"'
$managed = Render @('--set', 'oidc.emailsManaged=true')
if ($managed.Code -ne 0) { throw "helm template failed: $($managed.Text)" }
Assert-Contains $managed.Text 'Oidc__EmailsManaged: "true"'

# --- Share visibility (#754): only the user's own groups, and a typo fails the render. ---
$member = Render @('--set', 'ee.groups.shareVisibility=member')
if ($member.Code -ne 0) { throw "helm template failed: $($member.Text)" }
Assert-Contains $member.Text 'Ee__Groups__ShareVisibility: "member"'
$visibilityTypo = Render @('--set', 'ee.groups.shareVisibility=members')
if ($visibilityTypo.Code -eq 0) { throw 'A misspelled ee.groups.shareVisibility rendered.' }
Assert-Contains $visibilityTypo.Text 'ee.groups.shareVisibility must be all or member'

# --- userinfo with its own endpoint and limits. ---
$userinfo = Render @('--set', 'ee.groups.source=userinfo', '--set', 'ee.groups.claim=roles',
    '--set', 'ee.groups.userinfoTimeoutSeconds=3', '--set', 'ee.groups.maxStaleMinutes=0',
    '--set', 'ee.groups.userinfoEndpoint=https://idp.example.com/userinfo')
if ($userinfo.Code -ne 0) { throw "helm template failed: $($userinfo.Text)" }
Assert-Contains $userinfo.Text 'Ee__Groups__Source: "userinfo"'
Assert-Contains $userinfo.Text 'Ee__Groups__Claim: "roles"'
Assert-Contains $userinfo.Text 'Ee__Groups__UserinfoTimeoutSeconds: "3"'
Assert-Contains $userinfo.Text 'Ee__Groups__MaxStaleMinutes: "0"'
Assert-Contains $userinfo.Text 'Ee__Groups__UserinfoEndpoint: "https://idp.example.com/userinfo"'

$idToken = Render @('--set', 'ee.groups.source=idToken')
if ($idToken.Code -ne 0) { throw "helm template failed: $($idToken.Text)" }
Assert-Contains $idToken.Text 'Ee__Groups__Source: "idToken"'

# --- A typo fails the render instead of silently reading the wrong token. ---
$typo = Render @('--set', 'ee.groups.source=id_token')
if ($typo.Code -eq 0) { throw 'A misspelled ee.groups.source rendered.' }
Assert-Contains $typo.Text 'ee.groups.source must be accessToken, idToken or userinfo'

Write-Host 'Group source chart assertions passed.'
# The deliberately failing render above leaves $LASTEXITCODE at 1, which a dot-sourced run
# (as in CI) would report as the script's own failure.
exit 0
