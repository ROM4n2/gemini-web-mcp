<#
  保持“本机 runner”对 VPS 的反向隧道常连。断线自动重连（指数退避，最长 60s）。
  由计划任务 gwm-runner-tunnel 在登录时启动；也可手动运行。
  安全：只映射 127.0.0.1:9000（VPS 侧走 socat 中继 → gateway），不暴露公网。
#>
param(
  [string]$VpsHost = 'vps1',
  [int]$RemotePort = 9000,
  [int]$LocalPort = 9000,
  [string]$LogFile = (Join-Path $env:LOCALAPPDATA 'gwm\runner-tunnel.log')
)

New-Item -ItemType Directory -Force -Path (Split-Path $LogFile) | Out-Null
function Write-Log([string]$msg) { Add-Content -Path $LogFile -Value ('{0} {1}' -f (Get-Date -Format o), $msg) }

$forward = '127.0.0.1:' + $RemotePort + ':127.0.0.1:' + $LocalPort
$backoff = 2
while ($true) {
  Write-Log ('connecting: ssh -N -R ' + $forward + ' ' + $VpsHost)
  $started = Get-Date
  & ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o BatchMode=yes -R $forward $VpsHost 2>> $LogFile
  $code = $LASTEXITCODE
  $ran = [int]((Get-Date) - $started).TotalSeconds
  if ($ran -gt 120) { $backoff = 2 }
  Write-Log ('tunnel exited code=' + $code + ' after ' + $ran + 's; retry in ' + $backoff + 's')
  Start-Sleep -Seconds $backoff
  $backoff = [Math]::Min($backoff * 2, 60)
}
