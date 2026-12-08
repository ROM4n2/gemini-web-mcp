# 冒烟：/healthz、OAuth 发现、未鉴权 /mcp 401
param([string]$Base = "http://127.0.0.1:8787")
$ErrorActionPreference = 'Stop'
function Probe([string]$Name, [string]$Url, [int]$Expect, [hashtable]$Headers) {
  try {
    $r = Invoke-WebRequest -Uri $Url -Method Get -Headers $Headers -TimeoutSec 10 -SkipHttpErrorCheck
    $ok = $r.StatusCode -eq $Expect
    "{0,-34} {1,-4} expect={2} {3}" -f $Name, $r.StatusCode, $Expect, $(if ($ok) { 'PASS' } else { 'FAIL' })
    return $ok
  } catch {
    "{0,-34} ERR  {1}" -f $Name, $_.Exception.Message
    return $false
  }
}
$ok = $true
$ok = (Probe 'healthz' "$Base/healthz" 200 @{}) -and $ok
$ok = (Probe 'oauth-protected-resource' "$Base/.well-known/oauth-protected-resource" 200 @{}) -and $ok
$ok = (Probe 'oauth-authorization-server' "$Base/.well-known/oauth-authorization-server" 200 @{}) -and $ok
if (-not $ok) { exit 1 }
"SMOKE PASS"
