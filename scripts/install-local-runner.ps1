<#
  安装“本机执行器”（runner）+ 反向隧道为 Windows 计划任务（登录即启动、失败自动重启）。
  用法（仓库根目录）：
    .\scripts\install-local-runner.ps1 -WorkspacesDir 'D:\Code' -VpsHost vps1 -RunnerSecret <32+ 字符随机串>
  产物：
    %LOCALAPPDATA%\gwm\config.json   运行参数（不含密钥）
    %LOCALAPPDATA%\gwm\secret.txt    runner 共享密钥（icacls 仅当前用户）
    %LOCALAPPDATA%\gwm\audit.jsonl   工具调用审计（默认 30 天 / 20000 行 / 5MB，自动清理最旧）
  卸载：.\scripts\install-local-runner.ps1 -Uninstall
#>
param(
  [string]$WorkspacesDir = 'D:\Code',
  [string]$VpsHost = 'vps1',
  [int]$Port = 9000,
  [string]$RunnerSecret = $env:RUNNER_SHARED_SECRET,
  [int]$AuditRetentionDays = 30,
  [int]$AuditMaxLines = 20000,
  [int]$AuditMaxBytes = 5242880,
  [switch]$Uninstall,
  [switch]$Purge,
  # 默认不给隧道写日志；需要排障时加 -TunnelLog 才会落到 %LOCALAPPDATA%\gwm\runner-tunnel.log
  [switch]$TunnelLog
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$data = Join-Path $env:LOCALAPPDATA 'gwm'
New-Item -ItemType Directory -Force -Path $data | Out-Null

$runnerTask = 'gwm-runner'
$tunnelTask = 'gwm-runner-tunnel'
$runnerGuard = 'gwm-runner-guard'
$tunnelGuard = 'gwm-runner-tunnel-guard'

if ($Uninstall) {
  foreach ($t in @($runnerTask, $tunnelTask, $runnerGuard, $tunnelGuard)) {
    if (Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName $t -Confirm:$false
      Write-Host ('removed task ' + $t)
    }
  }
  Get-CimInstance Win32_Process -Filter "Name = 'pwsh.exe'" | Where-Object { $_.CommandLine -like '*runner-start.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like '*dist*runner.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Get-CimInstance Win32_Process -Filter "Name = 'ssh.exe'" | Where-Object { $_.CommandLine -like '*9000:127.0.0.1:9000*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  if ($Purge) {
    Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $data 'secret.txt'), (Join-Path $data 'config.json')
    Write-Host 'purged secret and config'
  } else {
    Write-Host ('data kept at ' + $data + ' (use -Purge to delete the shared secret)')
  }
  exit 0
}

if (-not $RunnerSecret -or $RunnerSecret.Length -lt 32) {
  throw 'RunnerSecret is required and must be at least 32 characters'
}
if (-not (Test-Path (Join-Path $repo 'dist\runner.js'))) {
  throw ('dist\runner.js missing - run "npm run build" in ' + $repo + ' first')
}

$secretFile = Join-Path $data 'secret.txt'
Set-Content -Path $secretFile -Value $RunnerSecret -NoNewline -Encoding ASCII
$aclUser = $env:USERDOMAIN + '\' + $env:USERNAME
& icacls.exe $secretFile /inheritance:r /grant:r ($aclUser + ':(R,W)') | Out-Null
if ($LASTEXITCODE -ne 0) { throw ('icacls failed to restrict ' + $secretFile + ' (exit ' + $LASTEXITCODE + ')') }

$nodeExe = (Get-Command node -ErrorAction Stop).Source
$pwshExe = (Get-Command pwsh -ErrorAction SilentlyContinue).Source
if (-not $pwshExe) { $pwshExe = (Get-Command powershell.exe -ErrorAction Stop).Source }

$configPath = Join-Path $data 'config.json'
$config = [ordered]@{
  workspacesDir      = $WorkspacesDir
  repoDir            = $repo
  dataDir            = $data
  port               = $Port
  secretFile         = $secretFile
  nodeExe            = $nodeExe
  pwshExe            = $pwshExe
  audit              = 'on'
  auditRetentionDays = $AuditRetentionDays
  auditMaxLines      = $AuditMaxLines
  auditMaxBytes      = $AuditMaxBytes
}
$config | ConvertTo-Json | Set-Content -Path $configPath -Encoding UTF8

$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId ($env:USERDOMAIN + '\' + $env:USERNAME) -LogonType Interactive -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User ($env:USERDOMAIN + '\' + $env:USERNAME)

$runnerAction = New-ScheduledTaskAction -Execute $pwshExe -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $repo + '\scripts\runner-start.ps1" -ConfigPath "' + $configPath + '"')
$tunnelArgs = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $repo + '\scripts\reverse-tunnel.ps1" -VpsHost ' + $VpsHost
if ($TunnelLog) { $tunnelArgs += ' -LogFile "' + (Join-Path $data 'runner-tunnel.log') + '"' }
$tunnelAction = New-ScheduledTaskAction -Execute $pwshExe -Argument $tunnelArgs

# 注册前先清掉旧实例：node 现在脱离控制台，不清就会「旧 node 占端口 + 新 supervisor 每 3s EADDRINUSE」。
Get-CimInstance Win32_Process -Filter "Name = 'pwsh.exe'" | Where-Object { $_.CommandLine -like '*runner-start.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like '*dist*runner.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
# 等端口真正释放，避免新实例刚起就被旧监听挡住（单实例保护会因此退出）。
for ($i = 0; $i -lt 20; $i++) {
  if (-not (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 500
}

foreach ($pair in @(@($runnerTask, $runnerAction), @($tunnelTask, $tunnelAction))) {
  $name = $pair[0]
  $action = $pair[1]
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'gemini-web-mcp local executor' | Out-Null
  Start-ScheduledTask -TaskName $name
  Write-Host ('task ' + $name + ' registered and started')
}

# 看门狗：每 5 分钟检查一次。runner 守护查的是“node 进程是否存在”（任务停在 Ready 但进程已死也能救），
# 隧道守护查任务状态。两个都 IgnoreNew，正常运行时不产生并发实例。
$guardSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew
$guardTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
# 守护逻辑放在独立 .ps1 里用 -File 调用，避免 -Command 内嵌引号被命令行解析吞掉（曾导致 guard 每次 exit=1）。
$runnerGuardAction = New-ScheduledTaskAction -Execute $pwshExe -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $repo + '\scripts\runner-guard.ps1" -TaskName "' + $runnerTask + '" -HealthUrl "http://127.0.0.1:' + $Port + '/healthz"')
$tunnelGuardCmd = 'if ((Get-ScheduledTask -TaskName ''gwm-runner-tunnel'').State -ne ''Running'') { Start-ScheduledTask -TaskName ''gwm-runner-tunnel'' }'
foreach ($guard in @(@($runnerGuard, $null), @($tunnelGuard, $tunnelGuardCmd))) {
  $guardName = $guard[0]
  if ($guardName -eq $runnerGuard) {
    $guardAction = $runnerGuardAction
  } else {
    $guardAction = New-ScheduledTaskAction -Execute $pwshExe -Argument ('-NoProfile -WindowStyle Hidden -Command "' + $guard[1] + '"')
  }
  if (Get-ScheduledTask -TaskName $guardName -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $guardName -Confirm:$false }
  Register-ScheduledTask -TaskName $guardName -Action $guardAction -Trigger $guardTrigger -Settings $guardSettings -Principal $principal -Description 'watchdog for gemini-web-mcp local executor' | Out-Null
  Write-Host ('guard ' + $guardName + ' registered')
}

Start-Sleep -Seconds 3
$health = try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 ('http://127.0.0.1:' + $Port + '/healthz')).Content } catch { 'unreachable: ' + $_.Exception.Message }
Write-Host ('runner healthz: ' + $health)
Write-Host ('audit log: ' + (Join-Path $data 'audit.jsonl') + ' (retention ' + $AuditRetentionDays + 'd / ' + $AuditMaxLines + ' lines / ' + $AuditMaxBytes + 'B)')
if ($TunnelLog) { Write-Host ('tunnel log: ' + (Join-Path $data 'runner-tunnel.log')) } else { Write-Host 'tunnel log: off (add -TunnelLog to enable)' }
