param(
  [string]$TaskName = 'gwm-runner',
  [string]$HealthUrl = 'http://127.0.0.1:9000/healthz',
  [string]$RepoDirMarker = '*dist*runner.js*'
)
# 看门狗：每 5 分钟由计划任务调用。判断顺序与动作：
#   1) 任务不存在            -> 什么都不做
#   2) node 进程不在          -> 启动任务
#   3) 任务不在 Running        -> 启动任务（supervisor 遇端口占用会等待接管，不会 churn）
#   4) healthz 通（200）      -> 健康，什么都不做
#   5) healthz 不通           -> 杀掉卡死的 node（存活的 supervisor 会自动重新拉起）
$ErrorActionPreference = 'Continue'

function Test-Health {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri $HealthUrl
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) { Write-Output ('no such task: ' + $TaskName); exit 0 }

$node = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like $RepoDirMarker }

if (-not $node) {
  Write-Output 'node missing -> starting task'
  Start-ScheduledTask -TaskName $TaskName
  exit 0
}
if ($task.State -ne 'Running') {
  Write-Output ('task state ' + $task.State + ' -> starting task (supervisor will wait for the port)')
  Start-ScheduledTask -TaskName $TaskName
  exit 0
}
if (Test-Health) {
  Write-Output 'healthy -> nothing to do'
  exit 0
}
Write-Output 'unhealthy -> killing stuck node (supervisor respawns it)'
$node | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
