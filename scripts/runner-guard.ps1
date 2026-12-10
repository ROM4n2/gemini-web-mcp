param(
  [string]$TaskName = 'gwm-runner',
  [string]$HealthUrl = 'http://127.0.0.1:9000/healthz',
  [string]$RepoDirMarker = '*dist*runner.js*'
)
# 看门狗：每 5 分钟由计划任务调用。
# 顺序很重要 —— 先看进程，再看任务状态，最后看健康探测：
#   1) node 进程不在（哪怕任务显示 Running）→ 重启任务；
#   2) 任务不在 Running → 启动任务；
#   3) 进程和任务都在但 /healthz 不通 → 重启任务（自愈卡死）。
$ErrorActionPreference = 'Continue'
$node = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like $RepoDirMarker }
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) { Write-Output ('no such task: ' + $TaskName); exit 0 }

if (-not $node) {
  Write-Output 'node missing -> starting task'
  Start-ScheduledTask -TaskName $TaskName
  exit 0
}
if ($task.State -ne 'Running') {
  Write-Output ('task state ' + $task.State + ' -> starting task')
  Start-ScheduledTask -TaskName $TaskName
  exit 0
}
try {
  $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri $HealthUrl
  if ($r.StatusCode -ne 200) { throw ('status ' + $r.StatusCode) }
} catch {
  Write-Output ('health probe failed (' + $_.Exception.Message + ') -> restarting task')
  Stop-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 2
  Start-ScheduledTask -TaskName $TaskName
}
