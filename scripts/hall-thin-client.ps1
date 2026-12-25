<#
.SYNOPSIS
  Тонкий клиент зальной записи v2.0 (ПК + ffmpeg + USB-донглы / Радио-RX).
  Отправляет сегменты ТОЛЬКО через POST /api/hall/ingest — без прямых S3-ключей.

.DESCRIPTION
  1. Захватывает один или несколько USB-донглов / радио-RX через ffmpeg (dshow) сегментами.
  2. Синхронизирует смещение часов (clock_offset_ms) относительно сервера по server_time_utc
     (с компенсацией RTT/2 и EMA-сглаживанием) и применяет смещение к меткам событий и именам сегментов.
  3. Выполняет локальную отсечку тишины по VAD (порог и минимальная длительность звука в конфиге):
     пустые/тихие сегменты удаляются локально и не нагружают сеть и бэкенд.
  4. Формирует локально контрактную пару:
       <queue_dir>\<hall_id>\<YYYYMMDD>\<source_id>\seg_<HHMMSS>_<мс>.wav
       <queue_dir>\<hall_id>\<YYYYMMDD>\<source_id>\seg_<HHMMSS>_<мс>.json
     с клиентским расчётом sha256, size_bytes, duration_sec и скорректированным started_at.
  5. Сохраняет сегменты в локальную очередь при недоступности сервера и повторяет отправку
     с экспоненциальной паузой и учётом Retry-After. Удаляет локальную пару только после 2xx.
  6. Отправляет единую нормализованную схему метрик ingest (обязательные поля + поле source)
     при старте, при загрузке сегментов и в heartbeat_only во время пауз и тишины.

.EXAMPLE
  $env:HALL_TOKEN = "{HALL_TOKEN}"
  .\hall-thin-client.ps1 -ConfigPath .\hall-client.config.json
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ConfigPath,

  [Parameter(Mandatory = $false)]
  [string]$HallToken = $env:HALL_TOKEN,

  [Parameter(Mandatory = $false)]
  [string]$TaskName = $env:HALL_AUTOSTART_TASK_NAME,

  [switch]$ListAudioDevices
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
  Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
} catch {
  # В PowerShell 7+ System.Net.Http загружен по умолчанию
}

if (-not (Test-Path -LiteralPath $ConfigPath)) {
  throw "Файл конфигурации не найден: $ConfigPath"
}

$resolvedConfigPath = (Resolve-Path -LiteralPath $ConfigPath).Path
$cfg = Get-Content -LiteralPath $resolvedConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$ffmpeg = if ($cfg.PSObject.Properties['ffmpeg_path'] -and $cfg.ffmpeg_path) { [string]$cfg.ffmpeg_path } else { 'ffmpeg' }

if ($ListAudioDevices) {
  Write-Host "Доступные DirectShow-аудиоустройства (ffmpeg):"
  & $ffmpeg -list_devices true -f dshow -i dummy
  exit 0
}

$ingestUrl = [string]$cfg.ingest_url
if (-not $ingestUrl -or -not ($ingestUrl -match '/api/hall/ingest$')) {
  throw "Некорректный ingest_url в конфиге: ожидается URL вида https://<host>/api/hall/ingest"
}
$verifyUrl = if ($cfg.PSObject.Properties['verify_url'] -and $cfg.verify_url) {
  [string]$cfg.verify_url
} else {
  "$ingestUrl/verify"
}

$clientVersion = 'thin-ps-2.0'
$queueRoot = if ($cfg.PSObject.Properties['queue_dir'] -and $cfg.queue_dir) { [string]$cfg.queue_dir } else { Join-Path $PSScriptRoot 'queue' }
$logDir = if ($cfg.PSObject.Properties['log_dir'] -and $cfg.log_dir) { [string]$cfg.log_dir } else { Join-Path $PSScriptRoot 'logs' }
$segmentSec = if ($cfg.PSObject.Properties['segment_seconds'] -and $cfg.segment_seconds) { [int]$cfg.segment_seconds } else { 60 }
$sampleRate = if ($cfg.PSObject.Properties['sample_rate'] -and $cfg.sample_rate) { [int]$cfg.sample_rate } else { 16000 }
$channels = if ($cfg.PSObject.Properties['channels'] -and $cfg.channels) { [int]$cfg.channels } else { 1 }
$heartbeatSec = if ($cfg.PSObject.Properties['heartbeat_interval_sec'] -and $cfg.heartbeat_interval_sec) { [int]$cfg.heartbeat_interval_sec } else { 120 }
$clockSyncIntervalSec = if ($cfg.PSObject.Properties['clock_sync_interval_sec'] -and $cfg.clock_sync_interval_sec) { [int]$cfg.clock_sync_interval_sec } else { 900 }
$clockDriftWarnMs = if ($cfg.PSObject.Properties['clock_drift_warn_ms'] -and $cfg.clock_drift_warn_ms) { [int]$cfg.clock_drift_warn_ms } else { 5000 }
$retryBaseSec = if ($cfg.PSObject.Properties['retry_base_delay_sec'] -and $cfg.retry_base_delay_sec) { [int]$cfg.retry_base_delay_sec } else { 10 }
$retryMaxSec = if ($cfg.PSObject.Properties['retry_max_delay_sec'] -and $cfg.retry_max_delay_sec) { [int]$cfg.retry_max_delay_sec } else { 300 }
$autostartTaskName = if (-not [string]::IsNullOrWhiteSpace($TaskName)) {
  $TaskName.Trim()
} elseif ($cfg.PSObject.Properties['autostart_task_name'] -and $cfg.autostart_task_name) {
  [string]$cfg.autostart_task_name
} else {
  ''
}

# Базовые параметры VAD из конфига (порог и минимальная длина звука)
$vadCfg = if ($cfg.PSObject.Properties['vad']) { $cfg.vad } else { $null }
$script:vadEnabled = $true
if ($vadCfg -and $vadCfg.PSObject.Properties['enabled'] -and $null -ne $vadCfg.enabled) {
  $script:vadEnabled = [bool]$vadCfg.enabled
}
$script:vadRmsThreshold = 0.008
if ($vadCfg -and $vadCfg.PSObject.Properties['rms_threshold'] -and $null -ne $vadCfg.rms_threshold) {
  $script:vadRmsThreshold = [Math]::Max(0.001, [Math]::Min(0.5, [double]$vadCfg.rms_threshold))
} elseif ($vadCfg -and $vadCfg.PSObject.Properties['threshold_db'] -and $null -ne $vadCfg.threshold_db) {
  $dbVal = [double]$vadCfg.threshold_db
  $script:vadRmsThreshold = [Math]::Max(0.001, [Math]::Min(0.5, [Math]::Pow(10.0, ($dbVal / 20.0))))
}
$script:vadMinSoundDurationMs = 1500
if ($vadCfg -and $vadCfg.PSObject.Properties['min_sound_duration_ms'] -and $null -ne $vadCfg.min_sound_duration_ms) {
  $script:vadMinSoundDurationMs = [Math]::Max(100, [int]$vadCfg.min_sound_duration_ms)
} elseif ($vadCfg -and $vadCfg.PSObject.Properties['min_speech_sec'] -and $null -ne $vadCfg.min_speech_sec) {
  $script:vadMinSoundDurationMs = [Math]::Max(100, [int]([double]$vadCfg.min_speech_sec * 1000.0))
}
$script:vadFrameMs = if ($vadCfg -and $vadCfg.PSObject.Properties['frame_ms'] -and $vadCfg.frame_ms) {
  [Math]::Max(20, [Math]::Min(500, [int]$vadCfg.frame_ms))
} else {
  100
}
$script:vadSyncFromServer = $true
if ($vadCfg -and $vadCfg.PSObject.Properties['sync_from_server'] -and $null -ne $vadCfg.sync_from_server) {
  $script:vadSyncFromServer = [bool]$vadCfg.sync_from_server
}

# Глобальное состояние синхронизации часов клиента с сервером
$script:clockOffsetMs = 0
$script:clockSynced = $false
$script:lastClockSyncUtc = [DateTimeOffset]::MinValue

New-Item -ItemType Directory -Path $queueRoot -Force | Out-Null
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

function Write-ClientLog {
  param([string]$Level, [string]$Message)
  $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  $line = "[$ts] [$Level] $Message"
  Write-Host $line
  $logFile = Join-Path $logDir ("hall-client-" + (Get-Date).ToString('yyyyMMdd') + ".log")
  try {
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  } catch {
    # Игнорируем временную блокировку файла лога
  }
}

# Защита от повторного запуска (например, когда срабатывают оба триггера AtStartup и AtLogOn)
$cfgHashBytes = [System.Security.Cryptography.SHA256]::Create().ComputeHash(
  [System.Text.Encoding]::UTF8.GetBytes($resolvedConfigPath.ToLowerInvariant())
)
$cfgShortHash = ([System.BitConverter]::ToString($cfgHashBytes) -replace '-', '').Substring(0, 12)
$mutexName = "Global\HallThinClient_$cfgShortHash"
$createdNew = $false
$instanceMutex = $null
try {
  $instanceMutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
} catch {
  $mutexName = "Local\HallThinClient_$cfgShortHash"
  $instanceMutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
}
if (-not $createdNew) {
  Write-ClientLog 'INFO' "Экземпляр hall-thin-client для $resolvedConfigPath уже запущен ($mutexName). Завершение дубликата."
  if ($instanceMutex) { $instanceMutex.Dispose() }
  exit 0
}

function Get-CorrectedUtcNow {
  return [DateTimeOffset]::UtcNow.AddMilliseconds([double]$script:clockOffsetMs)
}

function Update-ClockOffsetFromServerTime {
  param(
    [string]$ServerTimeUtcIso,
    [DateTimeOffset]$RequestSentUtc,
    [DateTimeOffset]$ResponseReceivedUtc
  )
  if ([string]::IsNullOrWhiteSpace($ServerTimeUtcIso)) { return }
  $parsedServer = [DateTimeOffset]::MinValue
  if (-not [DateTimeOffset]::TryParse($ServerTimeUtcIso, [ref]$parsedServer)) { return }

  $rttMs = ($ResponseReceivedUtc - $RequestSentUtc).TotalMilliseconds
  if ($rttMs -lt 0 -or $rttMs -gt 5000) {
    # Пропускаем сетевой выброс с большим RTT, чтобы не искажать смещение часов
    return
  }

  $clientMidUtc = $RequestSentUtc.AddMilliseconds($rttMs / 2.0)
  $measuredOffsetMs = [int][Math]::Round(($parsedServer.ToUniversalTime() - $clientMidUtc.ToUniversalTime()).TotalMilliseconds)

  $prevOffset = [int]$script:clockOffsetMs
  $isFirst = -not $script:clockSynced
  $deltaMs = [Math]::Abs($measuredOffsetMs - $prevOffset)

  # Как в Android-клиенте: при первом замере или скачке >= 2 с принимаем сразу, иначе EMA (0.7 / 0.3)
  if ($isFirst -or $deltaMs -ge 2000) {
    $nextOffset = $measuredOffsetMs
  } else {
    $nextOffset = [int][Math]::Round(($prevOffset * 0.7) + ($measuredOffsetMs * 0.3))
  }

  $script:clockOffsetMs = $nextOffset
  $script:clockSynced = $true
  $script:lastClockSyncUtc = [DateTimeOffset]::UtcNow

  if ($isFirst -or $deltaMs -ge 2000) {
    $lvl = if ([Math]::Abs($nextOffset) -ge $clockDriftWarnMs) { 'WARN' } else { 'INFO' }
    Write-ClientLog $lvl ("clock_offset_synced: offset={0}ms (prev={1}ms, measured={2}ms, rtt={3}ms)" -f $nextOffset, $prevOffset, $measuredOffsetMs, [int][Math]::Round($rttMs))
  }
}

function Apply-ServerVadSettings {
  param($VadPayload)
  if (-not $script:vadSyncFromServer -or $null -eq $VadPayload) { return }
  try {
    if ($VadPayload.PSObject.Properties['enabled'] -and $null -ne $VadPayload.enabled) {
      $script:vadEnabled = [bool]$VadPayload.enabled
    }
    if ($VadPayload.PSObject.Properties['min_rms'] -and $null -ne $VadPayload.min_rms) {
      $srvMinRms = [double]$VadPayload.min_rms
      if ($srvMinRms -ge 0.001 -and $srvMinRms -le 0.5) {
        $script:vadRmsThreshold = $srvMinRms
      }
    }
  } catch {
    # Оставляем локальные настройки VAD при некорректном ответе
  }
}

function Resolve-SourceToken {
  param($SourceCfg)
  if ($SourceCfg.PSObject.Properties['token_env_var'] -and $SourceCfg.token_env_var) {
    $envName = [string]$SourceCfg.token_env_var
    $fromProcess = [Environment]::GetEnvironmentVariable($envName, 'Process')
    if (-not [string]::IsNullOrWhiteSpace($fromProcess)) { return $fromProcess.Trim() }
    $fromUser = [Environment]::GetEnvironmentVariable($envName, 'User')
    if (-not [string]::IsNullOrWhiteSpace($fromUser)) { return $fromUser.Trim() }
    $fromMachine = [Environment]::GetEnvironmentVariable($envName, 'Machine')
    if (-not [string]::IsNullOrWhiteSpace($fromMachine)) { return $fromMachine.Trim() }
  }
  if ($SourceCfg.PSObject.Properties['fallback_token_env_var'] -and $SourceCfg.fallback_token_env_var) {
    $fbName = [string]$SourceCfg.fallback_token_env_var
    foreach ($scope in @('Process', 'User', 'Machine')) {
      $val = [Environment]::GetEnvironmentVariable($fbName, $scope)
      if (-not [string]::IsNullOrWhiteSpace($val)) { return $val.Trim() }
    }
  }
  if (-not [string]::IsNullOrWhiteSpace($HallToken)) {
    return $HallToken.Trim()
  }
  return ''
}

function Get-SourceQueuePendingCount {
  param($SourceCfg)
  $sourceQueueBase = Join-Path $queueRoot ([string]$SourceCfg.hall_id)
  if (-not (Test-Path -LiteralPath $sourceQueueBase)) { return 0 }
  $items = @(Get-ChildItem -LiteralPath $sourceQueueBase -Recurse -Filter 'seg_*.json' -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Directory.Name -eq [string]$SourceCfg.source_id })
  return $items.Count
}

function Build-UnifiedSourceMeta {
  param(
    $SourceCfg,
    [string]$StateLabel,
    [int]$QueuePending,
    [int]$VadSilenceSkipped,
    [hashtable]$ExtraFields = @{}
  )
  $captureBackend = if ($SourceCfg.PSObject.Properties['capture_backend'] -and $SourceCfg.capture_backend) {
    [string]$SourceCfg.capture_backend
  } else {
    'dshow'
  }
  $sourceSpecific = [ordered]@{
    category        = 'pc_dongle'
    kind            = [string]$SourceCfg.source_kind
    platform        = 'windows'
    host            = $env:COMPUTERNAME
    audio_device    = [string]$SourceCfg.audio_device
    capture_backend = $captureBackend
  }
  if (-not [string]::IsNullOrWhiteSpace($autostartTaskName)) {
    $sourceSpecific['autostart_task'] = $autostartTaskName
  }

  $meta = [ordered]@{
    schema_version      = '1.0'
    client_version      = $clientVersion
    state               = $StateLabel
    clock_offset_ms     = [int]$script:clockOffsetMs
    clock_synced        = [bool]$script:clockSynced
    queue_pending       = [Math]::Max(0, $QueuePending)
    vad_enabled         = [bool]$script:vadEnabled
    vad_silence_skipped = [Math]::Max(0, $VadSilenceSkipped)
    last_reported_at    = (Get-CorrectedUtcNow).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    source              = $sourceSpecific
  }
  foreach ($k in $ExtraFields.Keys) {
    $meta[$k] = $ExtraFields[$k]
  }
  return $meta
}

function Get-WavDurationSeconds {
  param([string]$FilePath, [double]$FallbackSec)
  try {
    $bytes = [System.IO.File]::ReadAllBytes($FilePath)
    if ($bytes.Length -ge 44) {
      $riff = [System.Text.Encoding]::ASCII.GetString($bytes, 0, 4)
      $wave = [System.Text.Encoding]::ASCII.GetString($bytes, 8, 4)
      if ($riff -eq 'RIFF' -and $wave -eq 'WAVE') {
        $byteRate = [System.BitConverter]::ToUInt32($bytes, 28)
        if ($byteRate -gt 0) {
          $dur = ($bytes.Length - 44) / [double]$byteRate
          if ($dur -gt 0.1) { return [Math]::Round($dur, 2) }
        }
      }
    }
  } catch {
    # fallback below
  }
  return [Math]::Round($FallbackSec, 2)
}

function Test-WavHasSpeechVad {
  param(
    [string]$FilePath,
    [double]$MinRmsThreshold,
    [int]$MinSoundDurationMs,
    [int]$FrameMs
  )
  $result = @{
    hasSpeech     = $true
    activeSoundMs = 0
    peakRms       = 0.0
    speechSec     = 0.0
  }
  try {
    $bytes = [System.IO.File]::ReadAllBytes($FilePath)
    if ($bytes.Length -le 44) {
      $result.hasSpeech = $false
      return $result
    }

    $wavSampleRate = $sampleRate
    $wavChannels = $channels
    $bitsPerSample = 16
    $dataOffset = 44
    $dataLength = $bytes.Length - 44

    # Ищем чанки fmt и data в RIFF/WAVE заголовке
    if ($bytes.Length -ge 12 -and
        [System.Text.Encoding]::ASCII.GetString($bytes, 0, 4) -eq 'RIFF' -and
        [System.Text.Encoding]::ASCII.GetString($bytes, 8, 4) -eq 'WAVE') {
      $pos = 12
      while (($pos + 8) -le $bytes.Length) {
        $chunkId = [System.Text.Encoding]::ASCII.GetString($bytes, $pos, 4)
        $chunkSize = [int][System.BitConverter]::ToUInt32($bytes, $pos + 4)
        $chunkDataPos = $pos + 8
        if ($chunkId -eq 'fmt ' -and $chunkSize -ge 16 -and ($chunkDataPos + 16) -le $bytes.Length) {
          $wavChannels = [int][System.BitConverter]::ToUInt16($bytes, $chunkDataPos + 2)
          $wavSampleRate = [int][System.BitConverter]::ToUInt32($bytes, $chunkDataPos + 4)
          $bitsPerSample = [int][System.BitConverter]::ToUInt16($bytes, $chunkDataPos + 14)
        } elseif ($chunkId -eq 'data') {
          $dataOffset = $chunkDataPos
          $dataLength = [Math]::Min($chunkSize, $bytes.Length - $chunkDataPos)
          break
        }
        if ($chunkSize -lt 0) { break }
        $pos = $chunkDataPos + $chunkSize + ($chunkSize % 2)
      }
    }

    if ($bitsPerSample -ne 16 -or $wavSampleRate -le 0 -or $wavChannels -le 0 -or $dataLength -lt 4) {
      # Неизвестный формат PCM — пропускаем без фильтрации, чтобы не потерять речь
      return $result
    }

    $bytesPerSampleFrame = 2 * $wavChannels
    $samplesPerChunk = [Math]::Max(1, [int][Math]::Round(($wavSampleRate * $FrameMs) / 1000.0))
    $bytesPerVadFrame = $samplesPerChunk * $bytesPerSampleFrame
    if ($bytesPerVadFrame -le 0) { return $result }

    $activeFrames = 0
    $peakRms = 0.0
    $endPos = $dataOffset + $dataLength
    $cursor = $dataOffset

    while (($cursor + $bytesPerSampleFrame) -le $endPos) {
      $frameEnd = [Math]::Min($endPos, $cursor + $bytesPerVadFrame)
      $sumSq = 0.0
      $count = 0
      for ($i = $cursor; ($i + 1) -lt $frameEnd; $i += 2) {
        $s = [int][System.BitConverter]::ToInt16($bytes, $i)
        $norm = $s / 32768.0
        $sumSq += ($norm * $norm)
        $count++
      }
      if ($count -gt 0) {
        $rms = [Math]::Sqrt($sumSq / $count)
        if ($rms -gt $peakRms) { $peakRms = $rms }
        if ($rms -ge $MinRmsThreshold) {
          $activeFrames++
        }
      }
      $cursor = $frameEnd
    }

    $activeMs = $activeFrames * $FrameMs
    $result.activeSoundMs = $activeMs
    $result.speechSec = [Math]::Round($activeMs / 1000.0, 2)
    $result.peakRms = [Math]::Round($peakRms, 4)
    $result.hasSpeech = ($activeMs -ge $MinSoundDurationMs)
    return $result
  } catch {
    # Fail-open при ошибке анализа, чтобы не потерять запись
    return $result
  }
}

function New-QueuedSegmentPair {
  param(
    $SourceCfg,
    [string]$RawWavPath,
    [datetime]$StartedAtLocal,
    [hashtable]$State
  )

  $fileInfo = Get-Item -LiteralPath $RawWavPath
  if ($fileInfo.Length -le 44) {
    Remove-Item -LiteralPath $RawWavPath -Force -ErrorAction SilentlyContinue
    return @{ queued = $false; skippedSilence = $false; wavPath = $null }
  }

  # Проверка VAD: не отправляем поток в паузах и тишине
  $vadEval = @{ hasSpeech = $true; activeSoundMs = 0; peakRms = 0.0; speechSec = 0.0 }
  if ($script:vadEnabled) {
    $vadEval = Test-WavHasSpeechVad -FilePath $RawWavPath `
      -MinRmsThreshold $script:vadRmsThreshold `
      -MinSoundDurationMs $script:vadMinSoundDurationMs `
      -FrameMs $script:vadFrameMs
    if (-not $vadEval.hasSpeech) {
      Remove-Item -LiteralPath $RawWavPath -Force -ErrorAction SilentlyContinue
      $State.vadSilenceSkipped = [int]$State.vadSilenceSkipped + 1
      Write-ClientLog 'INFO' ("VAD: пропущен тихий сегмент $($SourceCfg.hall_id)/$($SourceCfg.source_id) " +
        "(active={0}ms < min={1}ms, peakRms={2}, thr={3}, всего пропущено={4})" -f `
        $vadEval.activeSoundMs, $script:vadMinSoundDurationMs, $vadEval.peakRms, `
        ([Math]::Round($script:vadRmsThreshold, 4)), $State.vadSilenceSkipped)
      return @{ queued = $false; skippedSilence = $true; wavPath = $null }
    }
  }

  # Применяем смещение часов относительно сервера к started_at и контрактному имени файла
  $startedUtcCorrected = $StartedAtLocal.ToUniversalTime().AddMilliseconds([double]$script:clockOffsetMs)
  $startedLocalCorrected = $startedUtcCorrected.ToLocalTime()

  $ymd = $startedLocalCorrected.ToString('yyyyMMdd')
  $hms = $startedLocalCorrected.ToString('HHmmss')
  $ms = $startedLocalCorrected.ToString('fff')
  $stem = "seg_${hms}_${ms}"

  $targetDir = Join-Path (Join-Path (Join-Path $queueRoot ([string]$SourceCfg.hall_id)) $ymd) ([string]$SourceCfg.source_id)
  New-Item -ItemType Directory -Path $targetDir -Force | Out-Null

  $wavDest = Join-Path $targetDir "$stem.wav"
  $jsonDest = Join-Path $targetDir "$stem.json"

  Move-Item -LiteralPath $RawWavPath -Destination $wavDest -Force

  $sha256 = (Get-FileHash -LiteralPath $wavDest -Algorithm SHA256).Hash.ToLowerInvariant()
  $sizeBytes = (Get-Item -LiteralPath $wavDest).Length
  $durationSec = Get-WavDurationSeconds -FilePath $wavDest -FallbackSec $segmentSec
  $startedAtIso = $startedUtcCorrected.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  $createdAtIso = (Get-CorrectedUtcNow).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')

  $pendingCount = (Get-SourceQueuePendingCount -SourceCfg $SourceCfg) + 1
  $extraVad = @{}
  if ($script:vadEnabled) {
    $extraVad['vad_speech_sec'] = $vadEval.speechSec
    $extraVad['vad_peak_rms'] = $vadEval.peakRms
  }
  $unifiedMeta = Build-UnifiedSourceMeta -SourceCfg $SourceCfg `
    -StateLabel 'recording' `
    -QueuePending $pendingCount `
    -VadSilenceSkipped ([int]$State.vadSilenceSkipped) `
    -ExtraFields $extraVad

  $manifest = [ordered]@{
    schema_version = '1.0'
    hall_id        = [string]$SourceCfg.hall_id
    source_id      = [string]$SourceCfg.source_id
    started_at     = $startedAtIso
    duration_sec   = $durationSec
    sample_rate    = $sampleRate
    channels       = $channels
    format         = 'wav'
    sha256         = $sha256
    size_bytes     = $sizeBytes
    source_kind    = [string]$SourceCfg.source_kind
    normalized     = $false
    client_meta    = $unifiedMeta
    created_at     = $createdAtIso
  }

  $manifestJson = $manifest | ConvertTo-Json -Depth 6
  Set-Content -LiteralPath $jsonDest -Value $manifestJson -Encoding UTF8
  return @{ queued = $true; skippedSilence = $false; wavPath = $wavDest }
}

$httpClient = New-Object System.Net.Http.HttpClient
$httpClient.Timeout = [TimeSpan]::FromSeconds(90)

function Invoke-ServerClockAndVadSync {
  param($SourceCfg, [string]$Token)
  if ([string]::IsNullOrWhiteSpace($Token)) { return $false }

  $payload = [ordered]@{
    hall_id   = [string]$SourceCfg.hall_id
    source_id = [string]$SourceCfg.source_id
  } | ConvertTo-Json -Compress

  $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $verifyUrl)
  $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $Token)
  $req.Content = New-Object System.Net.Http.StringContent($payload, [System.Text.Encoding]::UTF8, 'application/json')

  try {
    $t0 = [DateTimeOffset]::UtcNow
    $resp = $httpClient.SendAsync($req).GetAwaiter().GetResult()
    $t1 = [DateTimeOffset]::UtcNow
    $code = [int]$resp.StatusCode
    if ($code -ge 200 -and $code -lt 300) {
      $bodyText = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      if (-not [string]::IsNullOrWhiteSpace($bodyText)) {
        $json = $bodyText | ConvertFrom-Json
        if ($json.PSObject.Properties['server_time_utc'] -and $json.server_time_utc) {
          Update-ClockOffsetFromServerTime -ServerTimeUtcIso ([string]$json.server_time_utc) `
            -RequestSentUtc $t0 -ResponseReceivedUtc $t1
        }
        if ($json.PSObject.Properties['vad_settings'] -and $json.vad_settings) {
          Apply-ServerVadSettings -VadPayload $json.vad_settings
        }
      }
      return $true
    }
    Write-ClientLog 'WARN' "Verify/ClockSync HTTP $code для $($SourceCfg.hall_id)/$($SourceCfg.source_id)"
    return $false
  } catch {
    Write-ClientLog 'WARN' "Verify/ClockSync ошибка сети: $($_.Exception.Message)"
    return $false
  } finally {
    $req.Dispose()
  }
}

function Send-HallHeartbeat {
  param($SourceCfg, [string]$Token, [string]$StateLabel, [hashtable]$State)
  if ([string]::IsNullOrWhiteSpace($Token)) {
    Write-ClientLog 'WARN' "Токен не задан в окружении для $($SourceCfg.hall_id)/$($SourceCfg.source_id) — heartbeat пропущен."
    return $false
  }

  $pendingCount = Get-SourceQueuePendingCount -SourceCfg $SourceCfg
  $unifiedMeta = Build-UnifiedSourceMeta -SourceCfg $SourceCfg `
    -StateLabel $StateLabel `
    -QueuePending $pendingCount `
    -VadSilenceSkipped ([int]$State.vadSilenceSkipped)

  $payload = [ordered]@{
    hall_id        = [string]$SourceCfg.hall_id
    source_id      = [string]$SourceCfg.source_id
    source_name    = [string]$SourceCfg.source_name
    source_kind    = [string]$SourceCfg.source_kind
    heartbeat_only = $true
    device_meta    = $unifiedMeta
  } | ConvertTo-Json -Depth 6

  $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $ingestUrl)
  $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $Token)
  $req.Content = New-Object System.Net.Http.StringContent($payload, [System.Text.Encoding]::UTF8, 'application/json')

  try {
    $t0 = [DateTimeOffset]::UtcNow
    $resp = $httpClient.SendAsync($req).GetAwaiter().GetResult()
    $t1 = [DateTimeOffset]::UtcNow
    $code = [int]$resp.StatusCode
    if ($code -ge 200 -and $code -lt 300) {
      $bodyText = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      if (-not [string]::IsNullOrWhiteSpace($bodyText)) {
        try {
          $json = $bodyText | ConvertFrom-Json
          if ($json.PSObject.Properties['server_time_utc'] -and $json.server_time_utc) {
            Update-ClockOffsetFromServerTime -ServerTimeUtcIso ([string]$json.server_time_utc) `
              -RequestSentUtc $t0 -ResponseReceivedUtc $t1
          }
          if ($json.PSObject.Properties['vad_settings'] -and $json.vad_settings) {
            Apply-ServerVadSettings -VadPayload $json.vad_settings
          }
        } catch {}
      }
      Write-ClientLog 'INFO' "Heartbeat OK ($StateLabel, offset=$($script:clockOffsetMs)ms, queue=$pendingCount): $($SourceCfg.hall_id)/$($SourceCfg.source_id)"
      return $true
    }
    Write-ClientLog 'WARN' "Heartbeat HTTP $code для $($SourceCfg.hall_id)/$($SourceCfg.source_id)"
    return $false
  } catch {
    Write-ClientLog 'WARN' "Heartbeat ошибка сети для $($SourceCfg.hall_id)/$($SourceCfg.source_id): $($_.Exception.Message)"
    return $false
  } finally {
    $req.Dispose()
  }
}

function Send-QueuedSegment {
  param($SourceCfg, [string]$Token, [string]$WavPath, [string]$ManifestPath, [hashtable]$State)
  if ([string]::IsNullOrWhiteSpace($Token)) {
    Write-ClientLog 'ERROR' "Не задан токен для $($SourceCfg.hall_id)/$($SourceCfg.source_id). Задайте `$env:$($SourceCfg.token_env_var) или `$env:HALL_TOKEN."
    return @{ ok = $false; retryAfterSec = $retryBaseSec }
  }

  $manifestRaw = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8
  $manifest = $manifestRaw | ConvertFrom-Json
  $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $ingestUrl)
  $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $Token)

  $pendingCount = [Math]::Max(0, (Get-SourceQueuePendingCount -SourceCfg $SourceCfg) - 1)
  $unifiedMeta = Build-UnifiedSourceMeta -SourceCfg $SourceCfg `
    -StateLabel 'recording' `
    -QueuePending $pendingCount `
    -VadSilenceSkipped ([int]$State.vadSilenceSkipped)

  $form = New-Object System.Net.Http.MultipartFormDataContent
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.hall_id)), 'hall_id')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.source_id)), 'source_id')
  $form.Add((New-Object System.Net.Http.StringContent([string]$SourceCfg.source_name)), 'source_name')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.source_kind)), 'source_kind')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.started_at)), 'started_at')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.duration_sec)), 'duration_sec')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.sha256)), 'sha256')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.size_bytes)), 'size_bytes')
  $form.Add((New-Object System.Net.Http.StringContent(($unifiedMeta | ConvertTo-Json -Depth 6 -Compress))), 'device_meta')

  $manifestBytes = [System.Text.Encoding]::UTF8.GetBytes($manifestRaw)
  $manifestContent = New-Object System.Net.Http.ByteArrayContent(,$manifestBytes)
  $manifestContent.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::Parse('application/json')
  $form.Add($manifestContent, 'manifest', [System.IO.Path]::GetFileName($ManifestPath))

  $fileBytes = [System.IO.File]::ReadAllBytes($WavPath)
  $fileContent = New-Object System.Net.Http.ByteArrayContent(,$fileBytes)
  $fileContent.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::Parse('audio/wav')
  $form.Add($fileContent, 'audio', [System.IO.Path]::GetFileName($WavPath))
  $req.Content = $form

  try {
    $t0 = [DateTimeOffset]::UtcNow
    $resp = $httpClient.SendAsync($req).GetAwaiter().GetResult()
    $t1 = [DateTimeOffset]::UtcNow
    $code = [int]$resp.StatusCode
    if ($code -ge 200 -and $code -lt 300) {
      $bodyText = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      if (-not [string]::IsNullOrWhiteSpace($bodyText)) {
        try {
          $json = $bodyText | ConvertFrom-Json
          if ($json.PSObject.Properties['server_time_utc'] -and $json.server_time_utc) {
            Update-ClockOffsetFromServerTime -ServerTimeUtcIso ([string]$json.server_time_utc) `
              -RequestSentUtc $t0 -ResponseReceivedUtc $t1
          }
        } catch {}
      }
      Remove-Item -LiteralPath $WavPath -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $ManifestPath -Force -ErrorAction SilentlyContinue
      Write-ClientLog 'INFO' "Сегмент отправлен ($code): $($manifest.hall_id)/$($manifest.source_id)/$([System.IO.Path]::GetFileName($WavPath))"
      return @{ ok = $true; retryAfterSec = 0 }
    }
    $retryAfter = $retryBaseSec
    if ($resp.Headers.RetryAfter -and $resp.Headers.RetryAfter.Delta) {
      $retryAfter = [Math]::Max($retryBaseSec, [int]$resp.Headers.RetryAfter.Delta.TotalSeconds)
    }
    Write-ClientLog 'WARN' "Сервер вернул HTTP $code для $([System.IO.Path]::GetFileName($WavPath)) — файл оставлен в локальной очереди."
    return @{ ok = $false; retryAfterSec = $retryAfter }
  } catch {
    Write-ClientLog 'WARN' "Нет связи с сервером — файл оставлен в локальной очереди: $($_.Exception.Message)"
    return @{ ok = $false; retryAfterSec = $retryBaseSec }
  } finally {
    $form.Dispose()
    $req.Dispose()
  }
}

function Flush-LocalQueueForSource {
  param($SourceCfg, [string]$Token, [hashtable]$State)
  $now = Get-Date
  if ($now -lt $State.nextRetryAt) { return }

  $sourceQueueBase = Join-Path $queueRoot ([string]$SourceCfg.hall_id)
  if (-not (Test-Path -LiteralPath $sourceQueueBase)) { return }

  $manifests = Get-ChildItem -LiteralPath $sourceQueueBase -Recurse -Filter 'seg_*.json' -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Directory.Name -eq [string]$SourceCfg.source_id } |
    Sort-Object FullName

  foreach ($mFile in $manifests) {
    $wavPath = [System.IO.Path]::ChangeExtension($mFile.FullName, '.wav')
    if (-not (Test-Path -LiteralPath $wavPath)) {
      continue
    }
    $res = Send-QueuedSegment -SourceCfg $SourceCfg -Token $Token -WavPath $wavPath -ManifestPath $mFile.FullName -State $State
    if ($res.ok) {
      $State.failCount = 0
      $State.nextRetryAt = [datetime]::MinValue
      $State.lastContactAt = Get-Date
    } else {
      $State.failCount = [int]$State.failCount + 1
      $expDelay = [Math]::Min($retryMaxSec, $retryBaseSec * [Math]::Pow(2, [Math]::Min(6, $State.failCount - 1)))
      $waitSec = [Math]::Max([int]$res.retryAfterSec, [int]$expDelay)
      $State.nextRetryAt = (Get-Date).AddSeconds($waitSec)
      break
    }
  }
}

$activeSources = @($cfg.sources | Where-Object { $_.enabled -ne $false })
if ($activeSources.Count -eq 0) {
  throw "В конфигурации нет активных источников (sources)."
}

$runtimeState = @{}
foreach ($src in $activeSources) {
  $key = "$($src.hall_id)::$($src.source_id)"
  $stagingDir = Join-Path (Join-Path $queueRoot '_staging') "$($src.hall_id)_$($src.source_id)"
  New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
  $runtimeState[$key] = @{
    process           = $null
    stagingDir        = $stagingDir
    failCount         = 0
    nextRetryAt       = [datetime]::MinValue
    lastContactAt     = [datetime]::MinValue
    vadSilenceSkipped = 0
    lastWasSilence    = $false
  }
}

Write-ClientLog 'INFO' ("Запущен тонкий клиент зальной записи v$clientVersion. Источников: $($activeSources.Count). " +
  "Endpoint: $ingestUrl. VAD=$($script:vadEnabled) (minRms=$([Math]::Round($script:vadRmsThreshold, 4)), minSoundMs=$($script:vadMinSoundDurationMs))")

# Стартовая синхронизация часов и стартовый heartbeat (сразу фиксирует запуск после перезагрузки в мониторинге)
foreach ($src in $activeSources) {
  $key = "$($src.hall_id)::$($src.source_id)"
  $st = $runtimeState[$key]
  $token = Resolve-SourceToken -SourceCfg $src
  if (-not [string]::IsNullOrWhiteSpace($token)) {
    $null = Invoke-ServerClockAndVadSync -SourceCfg $src -Token $token
    $isPaused = $src.PSObject.Properties['pause_flag_file'] -and $src.pause_flag_file -and (Test-Path -LiteralPath ([string]$src.pause_flag_file))
    $initState = if ($isPaused) { 'paused' } else { 'recording' }
    if (Send-HallHeartbeat -SourceCfg $src -Token $token -StateLabel $initState -State $st) {
      $st.lastContactAt = Get-Date
    }
  }
}

try {
  while ($true) {
    # Периодическая ре-синхронизация часов и настроек VAD с сервером
    $sinceClockSync = ([DateTimeOffset]::UtcNow - $script:lastClockSyncUtc).TotalSeconds
    if ($sinceClockSync -ge $clockSyncIntervalSec) {
      $firstSrc = $activeSources[0]
      $firstToken = Resolve-SourceToken -SourceCfg $firstSrc
      if (-not [string]::IsNullOrWhiteSpace($firstToken)) {
        $null = Invoke-ServerClockAndVadSync -SourceCfg $firstSrc -Token $firstToken
      }
    }

    foreach ($src in $activeSources) {
      $key = "$($src.hall_id)::$($src.source_id)"
      $st = $runtimeState[$key]
      $token = Resolve-SourceToken -SourceCfg $src
      $isPaused = $src.PSObject.Properties['pause_flag_file'] -and $src.pause_flag_file -and (Test-Path -LiteralPath ([string]$src.pause_flag_file))

      if ($isPaused) {
        if ($st.process -and -not $st.process.HasExited) {
          try { $st.process.Kill() } catch {}
          $st.process = $null
          Write-ClientLog 'INFO' "Запись поставлена на паузу (pause_flag_file): $key"
        }
      } else {
        if (-not $st.process -or $st.process.HasExited) {
          $outPattern = Join-Path $st.stagingDir 'raw_%Y%m%d_%H%M%S.wav'
          $ffmpegArgs = @(
            '-hide_banner', '-loglevel', 'warning',
            '-f', 'dshow', '-i', "audio=$($src.audio_device)",
            '-ac', "$channels", '-ar', "$sampleRate", '-c:a', 'pcm_s16le',
            '-f', 'segment', '-segment_time', "$segmentSec",
            '-reset_timestamps', '1', '-strftime', '1',
            $outPattern
          )
          $psi = New-Object System.Diagnostics.ProcessStartInfo
          $psi.FileName = $ffmpeg
          $psi.Arguments = ($ffmpegArgs | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
          $psi.UseShellExecute = $false
          $psi.CreateNoWindow = $true
          $st.process = [System.Diagnostics.Process]::Start($psi)
          Write-ClientLog 'INFO' "Запущен захват ffmpeg для $key (устройство: $($src.audio_device))"
        }
      }

      # Переносим завершённые сегменты из _staging в локальную контрактную очередь (.wav + .json) с проверкой VAD
      $rawFiles = @(Get-ChildItem -LiteralPath $st.stagingDir -Filter 'raw_*.wav' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime)
      if ($rawFiles.Count -gt 1 -or ($isPaused -and $rawFiles.Count -gt 0)) {
        $readyCount = if ($isPaused) { $rawFiles.Count } else { $rawFiles.Count - 1 }
        for ($i = 0; $i -lt $readyCount; $i++) {
          $rf = $rawFiles[$i]
          $startedLocal = $rf.CreationTime
          if ($rf.Name -match '^raw_(\d{8})_(\d{6})\.wav$') {
            try {
              $startedLocal = [datetime]::ParseExact("$($Matches[1])$($Matches[2])", 'yyyyMMddHHmmss', $null)
            } catch {}
          }
          $segOutcome = New-QueuedSegmentPair -SourceCfg $src -RawWavPath $rf.FullName -StartedAtLocal $startedLocal -State $st
          if ($segOutcome.skippedSilence) {
            $st.lastWasSilence = $true
          } elseif ($segOutcome.queued) {
            $st.lastWasSilence = $false
          }
        }
      }

      # Отправляем накопленную локальную очередь
      Flush-LocalQueueForSource -SourceCfg $src -Token $token -State $st

      # В паузе (или при тишине / отсутствии свежих сегментов) отправляем heartbeat_only, чтобы оставаться online
      $sinceLastContact = ((Get-Date) - $st.lastContactAt).TotalSeconds
      if ($sinceLastContact -ge $heartbeatSec) {
        $stateLabel = if ($isPaused) { 'paused' } elseif ($st.lastWasSilence) { 'idle_silence' } else { 'recording' }
        if (Send-HallHeartbeat -SourceCfg $src -Token $token -StateLabel $stateLabel -State $st) {
          $st.lastContactAt = Get-Date
        }
      }
    }

    Start-Sleep -Seconds 5
  }
} finally {
  foreach ($st in $runtimeState.Values) {
    if ($st.process -and -not $st.process.HasExited) {
      try { $st.process.Kill() } catch {}
    }
  }
  $httpClient.Dispose()
  if ($instanceMutex) {
    try { $instanceMutex.ReleaseMutex() } catch {}
    $instanceMutex.Dispose()
  }
}
