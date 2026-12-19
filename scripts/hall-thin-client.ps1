<#
.SYNOPSIS
  Тонкий клиент зальной записи (ПК + ffmpeg + USB-донглы / Радио-RX).
  Отправляет сегменты ТОЛЬКО через POST /api/hall/ingest — без прямых S3-ключей.

.DESCRIPTION
  1. Захватывает один или несколько USB-донглов / радио-RX через ffmpeg (dshow) сегментами.
  2. Формирует локально контрактную пару:
       <queue_dir>\<hall_id>\<YYYYMMDD>\<source_id>\seg_<HHMMSS>_<мс>.wav
       <queue_dir>\<hall_id>\<YYYYMMDD>\<source_id>\seg_<HHMMSS>_<мс>.json
     с клиентским расчётом sha256, size_bytes, duration_sec и started_at.
  3. Сохраняет сегменты в локальную очередь при недоступности сервера и повторяет отправку
     с экспоненциальной паузой. Удаляет локальную пару только после 2xx от сервера.
  4. Во время паузы записи (файл pause_flag_file или отсутствие новых сегментов)
     отправляет heartbeat_only=true, чтобы источник оставался online в мониторинге.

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

$cfg = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$ffmpeg = if ($cfg.ffmpeg_path) { [string]$cfg.ffmpeg_path } else { 'ffmpeg' }

if ($ListAudioDevices) {
  Write-Host "Доступные DirectShow-аудиоустройства (ffmpeg):"
  & $ffmpeg -list_devices true -f dshow -i dummy
  exit 0
}

$ingestUrl = [string]$cfg.ingest_url
if (-not $ingestUrl -or -not ($ingestUrl -match '/api/hall/ingest$')) {
  throw "Некорректный ingest_url в конфиге: ожидается URL вида https://<host>/api/hall/ingest"
}

$queueRoot = if ($cfg.queue_dir) { [string]$cfg.queue_dir } else { Join-Path $PSScriptRoot 'queue' }
$logDir = if ($cfg.log_dir) { [string]$cfg.log_dir } else { Join-Path $PSScriptRoot 'logs' }
$segmentSec = if ($cfg.segment_seconds) { [int]$cfg.segment_seconds } else { 60 }
$sampleRate = if ($cfg.sample_rate) { [int]$cfg.sample_rate } else { 16000 }
$channels = if ($cfg.channels) { [int]$cfg.channels } else { 1 }
$heartbeatSec = if ($cfg.heartbeat_interval_sec) { [int]$cfg.heartbeat_interval_sec } else { 120 }
$retryBaseSec = if ($cfg.retry_base_delay_sec) { [int]$cfg.retry_base_delay_sec } else { 10 }
$retryMaxSec = if ($cfg.retry_max_delay_sec) { [int]$cfg.retry_max_delay_sec } else { 300 }

New-Item -ItemType Directory -Path $queueRoot -Force | Out-Null
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

function Write-ClientLog {
  param([string]$Level, [string]$Message)
  $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  $line = "[$ts] [$Level] $Message"
  Write-Host $line
  $logFile = Join-Path $logDir ("hall-client-" + (Get-Date).ToString('yyyyMMdd') + ".log")
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}

function Resolve-SourceToken {
  param($SourceCfg)
  if ($SourceCfg.token_env_var) {
    $fromNamedEnv = [Environment]::GetEnvironmentVariable([string]$SourceCfg.token_env_var)
    if (-not [string]::IsNullOrWhiteSpace($fromNamedEnv)) {
      return $fromNamedEnv.Trim()
    }
  }
  if ($SourceCfg.fallback_token_env_var) {
    $fromFallback = [Environment]::GetEnvironmentVariable([string]$SourceCfg.fallback_token_env_var)
    if (-not [string]::IsNullOrWhiteSpace($fromFallback)) {
      return $fromFallback.Trim()
    }
  }
  if (-not [string]::IsNullOrWhiteSpace($HallToken)) {
    return $HallToken.Trim()
  }
  return ''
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

function New-QueuedSegmentPair {
  param($SourceCfg, [string]$RawWavPath, [datetime]$StartedAtLocal)

  $fileInfo = Get-Item -LiteralPath $RawWavPath
  if ($fileInfo.Length -le 44) {
    Remove-Item -LiteralPath $RawWavPath -Force -ErrorAction SilentlyContinue
    return $null
  }

  $ymd = $StartedAtLocal.ToString('yyyyMMdd')
  $hms = $StartedAtLocal.ToString('HHmmss')
  $ms = $StartedAtLocal.ToString('fff')
  $stem = "seg_${hms}_${ms}"

  $targetDir = Join-Path (Join-Path (Join-Path $queueRoot ([string]$SourceCfg.hall_id)) $ymd) ([string]$SourceCfg.source_id)
  New-Item -ItemType Directory -Path $targetDir -Force | Out-Null

  $wavDest = Join-Path $targetDir "$stem.wav"
  $jsonDest = Join-Path $targetDir "$stem.json"

  Move-Item -LiteralPath $RawWavPath -Destination $wavDest -Force

  $sha256 = (Get-FileHash -LiteralPath $wavDest -Algorithm SHA256).Hash.ToLowerInvariant()
  $sizeBytes = (Get-Item -LiteralPath $wavDest).Length
  $durationSec = Get-WavDurationSeconds -FilePath $wavDest -FallbackSec $segmentSec
  $startedAtIso = $StartedAtLocal.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')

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
    client_meta    = [ordered]@{
      host           = $env:COMPUTERNAME
      audio_device   = [string]$SourceCfg.audio_device
      client_version = 'thin-ps-1.0'
    }
    created_at     = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  }

  $manifestJson = $manifest | ConvertTo-Json -Depth 5
  Set-Content -LiteralPath $jsonDest -Value $manifestJson -Encoding UTF8
  return $wavDest
}

$httpClient = New-Object System.Net.Http.HttpClient
$httpClient.Timeout = [TimeSpan]::FromSeconds(90)

function Send-HallHeartbeat {
  param($SourceCfg, [string]$Token, [string]$StateLabel)
  if ([string]::IsNullOrWhiteSpace($Token)) {
    Write-ClientLog 'WARN' "Токен не задан в окружении для $($SourceCfg.hall_id)/$($SourceCfg.source_id) — heartbeat пропущен."
    return $false
  }

  $payload = [ordered]@{
    hall_id        = [string]$SourceCfg.hall_id
    source_id      = [string]$SourceCfg.source_id
    source_name    = [string]$SourceCfg.source_name
    source_kind    = [string]$SourceCfg.source_kind
    heartbeat_only = $true
    device_meta    = [ordered]@{
      host         = $env:COMPUTERNAME
      audio_device = [string]$SourceCfg.audio_device
      state        = $StateLabel
    }
  } | ConvertTo-Json -Depth 4

  $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $ingestUrl)
  $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $Token)
  $req.Content = New-Object System.Net.Http.StringContent($payload, [System.Text.Encoding]::UTF8, 'application/json')

  try {
    $resp = $httpClient.SendAsync($req).GetAwaiter().GetResult()
    $code = [int]$resp.StatusCode
    if ($code -ge 200 -and $code -lt 300) {
      Write-ClientLog 'INFO' "Heartbeat OK ($StateLabel): $($SourceCfg.hall_id)/$($SourceCfg.source_id)"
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
  param($SourceCfg, [string]$Token, [string]$WavPath, [string]$ManifestPath)
  if ([string]::IsNullOrWhiteSpace($Token)) {
    Write-ClientLog 'ERROR' "Не задан токен для $($SourceCfg.hall_id)/$($SourceCfg.source_id). Задайте `$env:$($SourceCfg.token_env_var) или `$env:HALL_TOKEN."
    return @{ ok = $false; retryAfterSec = $retryBaseSec }
  }

  $manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $ingestUrl)
  $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $Token)

  $form = New-Object System.Net.Http.MultipartFormDataContent
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.hall_id)), 'hall_id')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.source_id)), 'source_id')
  $form.Add((New-Object System.Net.Http.StringContent([string]$SourceCfg.source_name)), 'source_name')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.source_kind)), 'source_kind')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.started_at)), 'started_at')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.duration_sec)), 'duration_sec')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.sha256)), 'sha256')
  $form.Add((New-Object System.Net.Http.StringContent([string]$manifest.size_bytes)), 'size_bytes')
  if ($manifest.client_meta) {
    $form.Add((New-Object System.Net.Http.StringContent(($manifest.client_meta | ConvertTo-Json -Compress))), 'device_meta')
  }

  $fileBytes = [System.IO.File]::ReadAllBytes($WavPath)
  $fileContent = New-Object System.Net.Http.ByteArrayContent(,$fileBytes)
  $fileContent.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::Parse('audio/wav')
  $form.Add($fileContent, 'audio', [System.IO.Path]::GetFileName($WavPath))
  $req.Content = $form

  try {
    $resp = $httpClient.SendAsync($req).GetAwaiter().GetResult()
    $code = [int]$resp.StatusCode
    if ($code -ge 200 -and $code -lt 300) {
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
    $res = Send-QueuedSegment -SourceCfg $SourceCfg -Token $Token -WavPath $wavPath -ManifestPath $mFile.FullName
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
    process       = $null
    stagingDir    = $stagingDir
    failCount     = 0
    nextRetryAt   = [datetime]::MinValue
    lastContactAt = [datetime]::MinValue
  }
}

Write-ClientLog 'INFO' "Запущен тонкий клиент зальной записи. Активных источников: $($activeSources.Count). Endpoint: $ingestUrl"

try {
  while ($true) {
    foreach ($src in $activeSources) {
      $key = "$($src.hall_id)::$($src.source_id)"
      $st = $runtimeState[$key]
      $token = Resolve-SourceToken -SourceCfg $src
      $isPaused = $src.pause_flag_file -and (Test-Path -LiteralPath ([string]$src.pause_flag_file))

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

      # Переносим завершённые сегменты из _staging в локальную контрактную очередь (.wav + .json)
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
          $null = New-QueuedSegmentPair -SourceCfg $src -RawWavPath $rf.FullName -StartedAtLocal $startedLocal
        }
      }

      # Отправляем накопленную локальную очередь
      Flush-LocalQueueForSource -SourceCfg $src -Token $token -State $st

      # В паузе (или при отсутствии свежих сегментов) отправляем heartbeat_only, чтобы оставаться online
      $sinceLastContact = ((Get-Date) - $st.lastContactAt).TotalSeconds
      if ($sinceLastContact -ge $heartbeatSec) {
        $stateLabel = if ($isPaused) { 'paused' } else { 'recording' }
        if (Send-HallHeartbeat -SourceCfg $src -Token $token -StateLabel $stateLabel) {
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
}
