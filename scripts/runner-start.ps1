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
$outTmp = Join-Path $config.dataDir 'runner.out.tmp'
$errTmp = Join-Path $config.dataDir 'runner.err.tmp'
$failures = 0
$lastBusyLog = (Get-Date).AddMinutes(-10)
while ($true) {
  # 单实例：端口已被别的 runner 占用时**不要退出**（退出会让任务停在 Ready、guard 每 5 分钟再拉一个注定失败的实例）。
  # 保持存活并等待：占用者一旦消失，本 supervisor 立刻接管。
  if (Get-NetTCPConnection -State Listen -LocalPort ([int]$config.port) -ErrorAction SilentlyContinue) {
    if (((Get-Date) - $lastBusyLog).TotalMinutes -ge 1) {
      $lastBusyLog = Get-Date
      Add-Content -Path $log -Value ('{0} port {1} already served by another runner — waiting to take over' -f (Get-Date -Format o), $config.port)
    }
    Start-Sleep -Seconds 10
    continue
  }
  $startedAt = Get-Date
  try {
    # -ArgumentList 不自动加引号：路径含空格时必须自己包起来。
    $proc = Start-Process -FilePath $config.nodeExe -ArgumentList ('"' + $runnerJs + '"') -WorkingDirectory $config.repoDir -WindowStyle Hidden -PassThru -RedirectStandardOutput $outTmp -RedirectStandardError $errTmp -ErrorAction Stop
  } catch {
    $failures++
    Add-Content -Path $log -Value ('{0} FATAL failed to start node: {1} (attempt {2})' -f (Get-Date -Format o), $_.Exception.Message, $failures)
    Start-Sleep -Seconds ([Math]::Min(60, 3 * $failures))
    continue
  }
  Add-Content -Path $log -Value ('{0} runner started pid={1}' -f (Get-Date -Format o), $proc.Id)
  $proc.WaitForExit()
  $code = $proc.ExitCode
  # 追加而不是覆盖：保留崩溃现场（每次启动前 PS 会重建 tmp 文件）。
  if (Test-Path $outTmp) { Add-Content -Path $outLog -Value ('--- {0} start pid={1} ---' -f $startedAt.ToString('o'), $proc.Id); Add-Content -Path $outLog -Value (Get-Content $outTmp -Raw); Remove-Item $outTmp -Force -ErrorAction SilentlyContinue }
  if (Test-Path $errTmp) { Add-Content -Path $errLog -Value ('--- {0} start pid={1} ---' -f $startedAt.ToString('o'), $proc.Id); Add-Content -Path $errLog -Value (Get-Content $errTmp -Raw); Remove-Item $errTmp -Force -ErrorAction SilentlyContinue }
  if ($code -eq 0) { $failures = 0 } else { $failures++ }
  Add-Content -Path $log -Value ('{0} runner exited code={1} uptime={2}s, restarting in {3}s' -f (Get-Date -Format o), $code, [int]((Get-Date) - $startedAt).TotalSeconds, $RestartDelaySec)
  Start-Sleep -Seconds $RestartDelaySec
}
