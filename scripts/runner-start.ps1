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
$env:RUNNER_SHARED_SECRET = (Get-Content $config.secretFile -Raw).Trim()
$env:RUNNER_AUDIT = $config.audit
$env:RUNNER_AUDIT_RETENTION_DAYS = [string]$config.auditRetentionDays
$env:RUNNER_AUDIT_MAX_LINES = [string]$config.auditMaxLines
$env:RUNNER_AUDIT_MAX_BYTES = [string]$config.auditMaxBytes
$log = Join-Path $config.dataDir 'runner.log'
Set-Location $config.repoDir
while ($true) {
  & node (Join-Path $config.repoDir 'dist\runner.js') 2>&1 | ForEach-Object { Add-Content -Path $log -Value ('{0} {1}' -f (Get-Date -Format o), $_) }
  Add-Content -Path $log -Value ('{0} runner exited, restarting in {1}s' -f (Get-Date -Format o), $RestartDelaySec)
  Start-Sleep -Seconds $RestartDelaySec
}
