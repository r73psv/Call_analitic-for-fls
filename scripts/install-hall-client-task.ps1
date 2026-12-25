<#
.SYNOPSIS
  Автоматическая установка задания Планировщика Windows для hall-thin-client.ps1 (часть деплоя).

.DESCRIPTION
  1. Копирует hall-thin-client.ps1 и JSON-конфиг в рабочий каталог (-InstallDir, по умолчанию C:\HallRecorder).
  2. При передаче -TokenEnvVar и -HallToken сохраняет токен в переменную окружения (User или Machine),
     НЕ записывая токен в .json, .ps1 или аргументы задания Планировщика.
  3. Регистрирует задание Планировщика Windows с двумя триггерами:
       - AtStartup (автозапуск после перезагрузки ПК)
       - AtLogOn   (гарантированный запуск при входе пользователя в сессию)
     и защитой от дублирования (MultipleInstances=IgnoreNew + Mutex внутри скрипта),
     автоперезапуском при сбоях (RestartCount=999, интервал 1 мин) и неограниченным временем работы.
  4. Сразу запускает задание (-StartNow по умолчанию) и проверяет статус.

.EXAMPLE
  # Деплой на точку зала (от имени администратора для AtStartup):
  $env:HALL_TOKEN_HALL1 = "{HALL_TOKEN}"
  .\install-hall-client-task.ps1 -ConfigPath .\hall-client.hall1.pc_01.json -TokenEnvVar HALL_TOKEN_HALL1 -PersistTokenScope Machine

.EXAMPLE
  # Проверка установленного задания:
  .\install-hall-client-task.ps1 -Verify

.EXAMPLE
  # Удаление задания:
  .\install-hall-client-task.ps1 -Uninstall
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $false)]
  [string]$InstallDir = 'C:\HallRecorder',

  [Parameter(Mandatory = $false)]
  [string]$ScriptPath = (Join-Path $PSScriptRoot 'hall-thin-client.ps1'),

  [Parameter(Mandatory = $false)]
  [string]$ConfigPath = (Join-Path $PSScriptRoot 'hall-client.config.json'),

  [Parameter(Mandatory = $false)]
  [string]$TaskName = 'HallThinClientRecorder',

  [Parameter(Mandatory = $false)]
  [string]$TokenEnvVar = 'HALL_TOKEN',

  [Parameter(Mandatory = $false)]
  [string]$HallToken = '',

  [ValidateSet('None', 'User', 'Machine')]
  [string]$PersistTokenScope = 'Machine',

  [switch]$RunAsSystem,
  [switch]$NoStartNow,
  [switch]$Verify,
  [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($Uninstall) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "[OK] Задание Планировщика '$TaskName' остановлено и удалено."
  } else {
    Write-Host "[INFO] Задание Планировщика '$TaskName' не найдено."
  }
  exit 0
}

if ($Verify) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    Write-Error "Задание Планировщика '$TaskName' не установлено."
    exit 1
  }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Host ("[OK] Задание '{0}': State={1}, LastRun={2}, LastResult={3}, Triggers={4}" -f `
    $TaskName, $task.State, $info.LastRunTime, $info.LastTaskResult, $task.Triggers.Count)
  exit 0
}

if (-not (Test-Path -LiteralPath $ScriptPath)) {
  throw "Не найден скрипт тонкого клиента: $ScriptPath"
}
if (-not (Test-Path -LiteralPath $ConfigPath)) {
  throw "Не найден файл конфигурации: $ConfigPath"
}

# Подготавливаем каталог деплоя и копируем актуальные скрипт и конфиг
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $InstallDir 'queue') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $InstallDir 'logs') -Force | Out-Null

$targetScript = Join-Path $InstallDir 'hall-thin-client.ps1'
$targetConfig = Join-Path $InstallDir 'hall-client.config.json'

$resolvedSrcScript = (Resolve-Path -LiteralPath $ScriptPath).Path
$resolvedSrcConfig = (Resolve-Path -LiteralPath $ConfigPath).Path

if ($resolvedSrcScript -ne $targetScript) {
  Copy-Item -LiteralPath $resolvedSrcScript -Destination $targetScript -Force
}
if ($resolvedSrcConfig -ne $targetConfig) {
  Copy-Item -LiteralPath $resolvedSrcConfig -Destination $targetConfig -Force
}

# Сохраняем токен в переменную окружения (без записи в файлы/аргументы)
$effectiveToken = $HallToken
if ([string]::IsNullOrWhiteSpace($effectiveToken) -and -not [string]::IsNullOrWhiteSpace($TokenEnvVar)) {
  $effectiveToken = [Environment]::GetEnvironmentVariable($TokenEnvVar, 'Process')
}
if (-not [string]::IsNullOrWhiteSpace($effectiveToken) -and $PersistTokenScope -ne 'None') {
  [Environment]::SetEnvironmentVariable($TokenEnvVar, $effectiveToken.Trim(), $PersistTokenScope)
  Write-Host "[OK] Токен сохранён в переменную окружения $TokenEnvVar (область: $PersistTokenScope)."
}

# Выбираем исполняемый файл PowerShell (pwsh при наличии или Windows PowerShell)
$pwshCmd = Get-Command 'pwsh.exe' -ErrorAction SilentlyContinue
$psExe = if ($pwshCmd) { $pwshCmd.Source } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }

$taskArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$targetScript`" -ConfigPath `"$targetConfig`" -TaskName `"$TaskName`""
$action = New-ScheduledTaskAction -Execute $psExe -Argument $taskArgs -WorkingDirectory $InstallDir

# Два триггера: при загрузке ОС (после перезагрузки) и при входе пользователя
$triggerStartup = New-ScheduledTaskTrigger -AtStartup
$triggerStartup.Delay = 'PT15S'
$triggerLogon = New-ScheduledTaskTrigger -AtLogOn
$triggers = @($triggerStartup, $triggerLogon)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1)

if ($RunAsSystem) {
  $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
} else {
  $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Highest
}

$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

Register-ScheduledTask `
  -TaskName $TaskName `
  -Description 'Автоматическая запись зала салона (hall-thin-client.ps1) с синхронизацией часов и VAD' `
  -Action $action `
  -Trigger $triggers `
  -Settings $settings `
  -Principal $principal `
  -Force | Out-Null

Write-Host "[OK] Задание Планировщика '$TaskName' зарегистрировано (триггеры: AtStartup + AtLogOn, каталог: $InstallDir)."

if (-not $NoStartNow) {
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 2
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  $state = (Get-ScheduledTask -TaskName $TaskName).State
  Write-Host "[OK] Задание '$TaskName' запущено: State=$state, LastResult=$($info.LastTaskResult)."
}
