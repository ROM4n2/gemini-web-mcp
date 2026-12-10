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
$outLog = Join-Path $config.dataDir 'runner.out.log'
$errLog = Join-Path $config.dataDir 'runner.err.log'
$runnerJs = Join-Path $config.repoDir 'dist\runner.js'
Set-Location $config.repoDir
# 关键：用 Start-Process 让 node 脱离“监督者 pwsh”的控制台进程组。
# 直接 & 调用时，控制台事件（关闭窗口/Ctrl+C，退出码 0xC000013A）会把 node 一起杀掉，
# 计划任务随后停在 Ready，网关就只能 502。
while ($true) {
  $proc = Start-Process -FilePath $config.nodeExe -ArgumentList @($runnerJs) -WorkingDirectory $config.repoDir -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  Add-Content -Path $log -Value ('{0} runner started pid={1}' -f (Get-Date -Format o), $proc.Id)
  Wait-Process -Id $proc.Id
  Add-Content -Path $log -Value ('{0} runner exited code={1}, restarting in {2}s' -f (Get-Date -Format o), $proc.ExitCode, $RestartDelaySec)
  Start-Sleep -Seconds $RestartDelaySec
}
