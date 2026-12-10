param(
  [string]$ConfigPath = (Join-Path $env:LOCALAPPDATA 'gwm\config.json'),
  [int]$RestartDelaySec = 3
)
$ErrorActionPreference = 'Continue'
$config = Get-Content $ConfigPath -Raw | ConvertFrom-Json
$env:WORKSPACES_DIR = $config.workspacesDir
$env:MCP_ROLE = 'runner'
$env:PORT = [string]$config.port
$env:HOST = '127.0.0.1'
$env:DATA_DIR = $config.dataDir
$env:RUNNER_SHARED_SECRET = (Get-Content $config.secretFile -Raw -ErrorAction SilentlyContinue)
if ($env:RUNNER_SHARED_SECRET) { $env:RUNNER_SHARED_SECRET = $env:RUNNER_SHARED_SECRET.Trim() }
if (-not $env:RUNNER_SHARED_SECRET) {
  Add-Content -Path (Join-Path $config.dataDir 'runner.log') -Value ('{0} FATAL secret file missing/empty: {1} — refusing to start without auth' -f (Get-Date -Format o), $config.secretFile)
  exit 1
}
$env:RUNNER_AUDIT = $config.audit
$env:RUNNER_AUDIT_RETENTION_DAYS = [string]$config.auditRetentionDays
$env:RUNNER_AUDIT_MAX_LINES = [string]$config.auditMaxLines
$env:RUNNER_AUDIT_MAX_BYTES = [string]$config.auditMaxBytes
$log = Join-Path $config.dataDir 'runner.log'
Set-Location $config.repoDir
while ($true) {
  & $config.nodeExe (Join-Path $config.repoDir 'dist\runner.js') 2>&1 | ForEach-Object { Add-Content -Path $log -Value ('{0} {1}' -f (Get-Date -Format o), $_) }
  Add-Content -Path $log -Value ('{0} runner exited, restarting in {1}s' -f (Get-Date -Format o), $RestartDelaySec)
  Start-Sleep -Seconds $RestartDelaySec
}
