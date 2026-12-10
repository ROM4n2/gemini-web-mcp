param(
  [string]$VpsHost = 'vps1',
  [int]$RemotePort = 9000,
  [int]$LocalPort = 9000,
  # 默认不落盘：只在显式传入路径时才写日志（计划任务默认静默）
  [string]$LogFile = ''
)

$forward = '127.0.0.1:' + $RemotePort + ':127.0.0.1:' + $LocalPort
function Write-Log([string]$msg) {
  if (-not $LogFile) { return }
  Add-Content -Path $LogFile -Value ('{0} {1}' -f (Get-Date -Format o), $msg)
}
if ($LogFile) {
  New-Item -ItemType Directory -Force -Path (Split-Path $LogFile) | Out-Null
}

$backoff = 2
while ($true) {
  $started = Get-Date
  if ($LogFile) {
    Write-Log ('connecting: ssh -N -R ' + $forward + ' ' + $VpsHost)
    & ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o BatchMode=yes -R $forward $VpsHost 2>> $LogFile
  } else {
    & ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o BatchMode=yes -R $forward $VpsHost 2>$null
  }
  $code = $LASTEXITCODE
  $ran = [int]((Get-Date) - $started).TotalSeconds
  if ($ran -gt 120) { $backoff = 2 }
  Write-Log ('tunnel exited code=' + $code + ' after ' + $ran + 's; retry in ' + $backoff + 's')
  Start-Sleep -Seconds $backoff
  $backoff = [Math]::Min($backoff * 2, 60)
}
