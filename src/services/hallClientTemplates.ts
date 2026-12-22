/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HallSourceKind } from '../types.js';

export type HallClientTemplatePlatform = 'pc_ffmpeg' | 'radio_rx' | 'android' | 'ios';

export interface HallClientTemplateInput {
  serverUrl: string;
  hallId: string;
  hallName?: string;
  sourceId: string;
  sourceName?: string;
  sourceKind: HallSourceKind;
  tokenHint?: string;
  audioDevice?: string;
  segmentSeconds?: number;
  heartbeatIntervalSec?: number;
  heartbeatTimeoutMinutes?: number;
  maxSegmentMb?: number;
  queueDir?: string;
}

export interface HallClientRequirementItem {
  title: string;
  details: string;
}

export interface HallClientTemplateBundle {
  platform: HallClientTemplatePlatform;
  ingestUrl: string;
  tokenEnvVar: string;
  tokenPlaceholder: '{HALL_TOKEN}';
  tokenHint: string;
  configFilename: string;
  configJson: string;
  scriptFilename?: string;
  scriptContent?: string;
  launchCommand: string;
  heartbeatCurl: string;
  uploadCurl: string;
  requirements: HallClientRequirementItem[];
  notes: string[];
}

export function normalizeServerBaseUrl(rawUrl?: string): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://your-server.example.com';
  return trimmed;
}

export function buildTokenEnvVarName(hallId: string): string {
  const safe = String(hallId || 'HALL')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `HALL_TOKEN_${safe || 'MAIN'}`;
}

export function resolveClientPlatform(kind: HallSourceKind): HallClientTemplatePlatform {
  if (kind === 'radio_rx') return 'radio_rx';
  if (kind === 'android') return 'android';
  if (kind === 'ios') return 'ios';
  return 'pc_ffmpeg';
}

/**
 * Генерирует JSON-конфигурацию тонкого клиента для ПК (включая многозальные USB-донглы и радио-RX).
 * Секретный токен НИКОГДА не записывается в JSON — указывается только имя переменной окружения (`token_env_var`).
 * Прямых S3-ключей, секретов и эндпоинтов бакета в клиентском конфиге нет.
 */
export function buildPowerShellClientConfigJson(input: HallClientTemplateInput): string {
  const serverBase = normalizeServerBaseUrl(input.serverUrl);
  const platform = resolveClientPlatform(input.sourceKind);
  const isRadioRx = platform === 'radio_rx';
  const tokenEnvVar = buildTokenEnvVarName(input.hallId);
  const segmentSec = Math.max(15, Math.min(300, Math.floor(input.segmentSeconds ?? 60)));
  const heartbeatSec = Math.max(
    30,
    Math.min(
      Math.max(60, ((input.heartbeatTimeoutMinutes ?? 10) * 60) / 3),
      Math.floor(input.heartbeatIntervalSec ?? 120)
    )
  );
  const defaultDevice =
    input.audioDevice?.trim() ||
    (isRadioRx
      ? 'Микрофон (USB Radio RX Dongle)'
      : `Микрофон (USB Audio Dongle - ${input.hallId})`);

  const configObj = {
    schema_version: '1.0',
    ingest_url: `${serverBase}/api/hall/ingest`,
    ffmpeg_path: 'ffmpeg',
    queue_dir: input.queueDir?.trim() || 'C:\\HallRecorder\\queue',
    log_dir: 'C:\\HallRecorder\\logs',
    segment_seconds: segmentSec,
    sample_rate: 16000,
    channels: 1,
    heartbeat_interval_sec: heartbeatSec,
    retry_base_delay_sec: 10,
    retry_max_delay_sec: 300,
    max_segment_mb: input.maxSegmentMb ?? 50,
    sources: [
      {
        enabled: true,
        hall_id: input.hallId,
        source_id: input.sourceId,
        source_name:
          input.sourceName?.trim() ||
          (isRadioRx ? `Радио-RX (${input.hallId})` : `ПК-рекордер (${input.hallId})`),
        source_kind: isRadioRx ? 'radio_rx' : 'pc_ffmpeg',
        capture_backend: 'dshow',
        audio_device: defaultDevice,
        token_env_var: tokenEnvVar,
        fallback_token_env_var: 'HALL_TOKEN',
        pause_flag_file: `C:\\HallRecorder\\pause_${input.sourceId}.flag`,
      },
    ],
  };

  return JSON.stringify(configObj, null, 2);
}

/**
 * Генерирует многозальный PowerShell-скрипт тонкого клиента (Windows + ffmpeg + USB-донглы / радио-RX).
 * Особенности:
 * - Отправка ТОЛЬКО через POST /api/hall/ingest (без S3-ключей).
 * - Токен читается строго из параметра запуска `-HallToken` или переменной окружения (`token_env_var` / `HALL_TOKEN`).
 * - Локальное формирование контрактного пути `{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.wav` + `.json`
 *   с вычислением `sha256`, `duration_sec`, `started_at`, `size_bytes` на клиенте.
 * - Офлайн-очередь на диске с экспоненциальным backoff и поддержкой `Retry-After` при недоступности сервера.
 * - Отправка `heartbeat_only: true` в паузах записи, чтобы источник оставался `online` в мониторинге.
 */
export function buildPowerShellThinClientScript(): string {
  return `<#
.SYNOPSIS
  Тонкий клиент зальной записи (ПК + ffmpeg + USB-донглы / Радио-RX).
  Отправляет сегменты ТОЛЬКО через POST /api/hall/ingest — без прямых S3-ключей.

.DESCRIPTION
  1. Захватывает один или несколько USB-донглов / радио-RX через ffmpeg (dshow) сегментами.
  2. Формирует локально контрактную пару:
       <queue_dir>\\<hall_id>\\<YYYYMMDD>\\<source_id>\\seg_<HHMMSS>_<мс>.wav
       <queue_dir>\\<hall_id>\\<YYYYMMDD>\\<source_id>\\seg_<HHMMSS>_<мс>.json
     с клиентским расчётом sha256, size_bytes, duration_sec и started_at.
  3. Сохраняет сегменты в локальную очередь при недоступности сервера и повторяет отправку
     с экспоненциальной паузой. Удаляет локальную пару только после 2xx от сервера.
  4. Во время паузы записи (файл pause_flag_file или отсутствие новых сегментов)
     отправляет heartbeat_only=true, чтобы источник оставался online в мониторинге.

.EXAMPLE
  $env:HALL_TOKEN = "{HALL_TOKEN}"
  .\\hall-thin-client.ps1 -ConfigPath .\\hall-client.config.json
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
  $stem = "seg_\${hms}_\${ms}"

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
    Write-ClientLog 'ERROR' "Не задан токен для $($SourceCfg.hall_id)/$($SourceCfg.source_id). Задайте \`$env:$($SourceCfg.token_env_var) или \`$env:HALL_TOKEN."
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
          $psi.Arguments = ($ffmpegArgs | ForEach-Object { if ($_ -match '\\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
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
          if ($rf.Name -match '^raw_(\\d{8})_(\\d{6})\\.wav$') {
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
`;
}

export function buildPowerShellLaunchCommand(input: HallClientTemplateInput): string {
  const tokenEnvVar = buildTokenEnvVarName(input.hallId);
  const configFile = `hall-client.${input.hallId}.${input.sourceId}.json`;
  return `$env:${tokenEnvVar} = "{HALL_TOKEN}"\n.\\hall-thin-client.ps1 -ConfigPath .\\${configFile}`;
}

export function buildMobileClientProfileJson(input: HallClientTemplateInput): string {
  const serverBase = normalizeServerBaseUrl(input.serverUrl);
  const platform = resolveClientPlatform(input.sourceKind);
  const segmentSec = Math.max(15, Math.min(300, Math.floor(input.segmentSeconds ?? 60)));
  const heartbeatSec = Math.max(
    30,
    Math.min(
      Math.max(60, ((input.heartbeatTimeoutMinutes ?? 10) * 60) / 3),
      Math.floor(input.heartbeatIntervalSec ?? 120)
    )
  );

  const profile = {
    schema_version: '1.0',
    platform,
    ingest_url: `${serverBase}/api/hall/ingest`,
    verify_url: `${serverBase}/api/hall/ingest/verify`,
    auth: {
      scheme: 'Bearer',
      token_placeholder: '{HALL_TOKEN}',
      storage_requirement:
        platform === 'android'
          ? 'Android Keystore / EncryptedSharedPreferences (не хранить в коде)'
          : 'iOS Keychain (kSecAttrAccessibleAfterFirstUnlock, не хранить в коде)',
    },
    source: {
      hall_id: input.hallId,
      source_id: input.sourceId,
      source_name: input.sourceName?.trim() || input.sourceId,
      source_kind: platform,
    },
    recording: {
      segment_seconds: segmentSec,
      recommended_format: platform === 'android' ? 'audio/wav (16kHz mono PCM) или audio/mp4 (AAC)' : 'audio/wav (16kHz mono PCM) или audio/m4a (AAC)',
      max_segment_mb: input.maxSegmentMb ?? 50,
      filename_pattern: 'seg_{HHMMSS}_{мс}.wav',
      manifest_fields_required: ['hall_id', 'source_id', 'started_at', 'duration_sec', 'sha256', 'size_bytes'],
    },
    offline_queue: {
      enabled: true,
      persist_segments_locally: true,
      retry_backoff_sec: [10, 30, 60, 120, 300],
      respect_http_429_retry_after: true,
      delete_local_only_after_2xx: true,
    },
    heartbeat: {
      enabled: true,
      interval_sec: heartbeatSec,
      send_during_pause: true,
      payload: {
        hall_id: input.hallId,
        source_id: input.sourceId,
        source_kind: platform,
        heartbeat_only: true,
      },
    },
  };

  return JSON.stringify(profile, null, 2);
}

export function buildIngestCurlExamples(input: HallClientTemplateInput): {
  uploadCurl: string;
  heartbeatCurl: string;
} {
  const serverBase = normalizeServerBaseUrl(input.serverUrl);
  const ingestUrl = `${serverBase}/api/hall/ingest`;
  const kind = input.sourceKind || 'pc_ffmpeg';

  const uploadCurl = [
    `HALL_TOKEN="{HALL_TOKEN}"`,
    `curl -X POST "${ingestUrl}" \\`,
    `  -H "Authorization: Bearer \${HALL_TOKEN}" \\`,
    `  -F "hall_id=${input.hallId}" \\`,
    `  -F "source_id=${input.sourceId}" \\`,
    `  -F "source_kind=${kind}" \\`,
    `  -F "started_at=2026-04-12T10:00:00.000Z" \\`,
    `  -F "duration_sec=60" \\`,
    `  -F "sha256=<sha256_hex_64>" \\`,
    `  -F "audio=@seg_100000_000.wav;type=audio/wav"`,
  ].join('\n');

  const heartbeatCurl = [
    `HALL_TOKEN="{HALL_TOKEN}"`,
    `curl -X POST "${ingestUrl}" \\`,
    `  -H "Authorization: Bearer \${HALL_TOKEN}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{"hall_id":"${input.hallId}","source_id":"${input.sourceId}","source_kind":"${kind}","heartbeat_only":true,"device_meta":{"state":"paused"}}'`,
  ].join('\n');

  return { uploadCurl, heartbeatCurl };
}

export function getClientPlatformRequirements(
  platform: HallClientTemplatePlatform,
  maxSegmentMb = 50
): HallClientRequirementItem[] {
  if (platform === 'android') {
    return [
      {
        title: 'Запись сегментами в фоне',
        details: `Используйте Foreground Service с типом microphone. Нарезайте аудио сегментами по 60 с (WAV 16 кГц mono PCM или M4A/AAC, не более ${maxSegmentMb} МБ) и фиксируйте точный started_at (ISO-8601) и duration_sec каждого сегмента.`,
      },
      {
        title: 'Локальная офлайн-буферизация и повторная отправка',
        details:
          'Перед отправкой сохраняйте пару (аудиофайл + JSON-манифест с SHA-256 и размером) во внутреннее хранилище приложения. Для доставки используйте WorkManager с сетевым ограничением CONNECTED, экспоненциальным backoff и обработкой заголовка Retry-After (HTTP 429). Удаляйте локальный сегмент только после ответа 2xx.',
      },
      {
        title: 'Безопасность токена и heartbeat в паузах',
        details:
          'Храните токен зала в EncryptedSharedPreferences / Android Keystore — никогда не вшивайте в APK. Прямые S3-ключи на устройстве не используются. В паузах записи отправляйте heartbeat_only=true каждые 2–3 минуты, чтобы статус в админке оставался online.',
      },
    ];
  }

  if (platform === 'ios') {
    return [
      {
        title: 'Запись сегментами через AVAudioSession',
        details: `Настройте AVAudioSession (.playAndRecord / .record) с Background Mode «Audio» и нарезайте запись сегментами по 60 с (WAV 16 кГц mono PCM или AAC/M4A до ${maxSegmentMb} МБ) с точным started_at и duration_sec.`,
      },
      {
        title: 'Офлайн-буфер и фоновая доставка (URLSession)',
        details:
          'Сохраняйте каждый сегмент и его метаданные (sha256, size_bytes, started_at, duration_sec) в Application Support. Загружайте через фоновую URLSessionConfiguration.background на POST /api/hall/ingest с повторной отправкой при обрыве связи и учётом Retry-After. Удаляйте файл только после 2xx.',
      },
      {
        title: 'Хранение токена в Keychain и heartbeat',
        details:
          'Храните токен зала строго в iOS Keychain (не в Info.plist и не в UserDefaults). Прямые ключи S3 не требуются. В паузах отправляйте heartbeat_only=true, чтобы источник не помечался как «Молчит».',
      },
    ];
  }

  if (platform === 'radio_rx') {
    return [
      {
        title: 'Радио-RX подключается как аудиовход ПК-скрипта',
        details:
          'Приёмник радиопетлички (USB-аудиоинтерфейс / донгл) заводится отдельным источником в секции sources конфига hall-thin-client.ps1 со своим уникальным source_id и типом source_kind: "radio_rx".',
      },
      {
        title: 'Многозальная работа и единый протокол',
        details:
          'На одном ПК можно одновременно указать несколько радиоприёмников и микрофонов разных залов в одном файле конфигурации — для каждого зала задаётся своя переменная окружения token_env_var (например HALL_TOKEN_HALL1).',
      },
      {
        title: 'Очередь и heartbeat при паузе смены',
        details:
          'При обрыве интернета сегменты (.wav + .json с sha256) буферизуются на диске ПК и автоматически догружаются после восстановления связи. При постановке на паузу (pause_flag_file) скрипт шлёт heartbeat_only=true.',
      },
    ];
  }

  return [
    {
      title: 'Только POST /api/hall/ingest — без S3-ключей на ПК',
      details:
        'Тонкий клиент не получает ключи доступа к S3-бакету. Сервер сам проверяет токен зала, валидирует SHA-256 и раскладывает сегмент по контрактному пути в S3.',
    },
    {
      title: 'Многозальный захват с USB-донглов (ffmpeg)',
      details:
        'Для списка подключённых аудиоустройств выполните .\\hall-thin-client.ps1 -ConfigPath <config.json> -ListAudioDevices и укажите точное имя устройства в поле audio_device.',
    },
    {
      title: 'Локальная очередь, манифест и heartbeat в паузах',
      details:
        'Скрипт считает sha256/duration_sec/started_at на клиенте, хранит неотправленные пары в queue_dir при сбоях сети и шлёт heartbeat_only=true во время паузы записи.',
    },
  ];
}

/**
 * Единая точка генерации пакета подключения тонкого клиента для UI «Как подключить» и автотестов.
 * Никогда не вшивает реальный токен и не содержит S3-ключей.
 */
export function generateHallClientBundle(input: HallClientTemplateInput): HallClientTemplateBundle {
  const platform = resolveClientPlatform(input.sourceKind);
  const serverBase = normalizeServerBaseUrl(input.serverUrl);
  const ingestUrl = `${serverBase}/api/hall/ingest`;
  const tokenEnvVar = buildTokenEnvVarName(input.hallId);
  const tokenHint = input.tokenHint?.trim() || 'не выдан (перевыпустите токен зала)';
  const { uploadCurl, heartbeatCurl } = buildIngestCurlExamples(input);
  const requirements = getClientPlatformRequirements(platform, input.maxSegmentMb ?? 50);

  if (platform === 'pc_ffmpeg' || platform === 'radio_rx') {
    const configFilename = `hall-client.${input.hallId}.${input.sourceId}.json`;
    return {
      platform,
      ingestUrl,
      tokenEnvVar,
      tokenPlaceholder: '{HALL_TOKEN}',
      tokenHint,
      configFilename,
      configJson: buildPowerShellClientConfigJson(input),
      scriptFilename: 'hall-thin-client.ps1',
      scriptContent: buildPowerShellThinClientScript(),
      launchCommand: buildPowerShellLaunchCommand(input),
      heartbeatCurl,
      uploadCurl,
      requirements,
      notes: [
        `Подставьте ранее сохранённый токен зала (маска: ${tokenHint}) вместо {HALL_TOKEN} в переменную окружения ${tokenEnvVar} (или общую HALL_TOKEN).`,
        'Сервер не хранит открытый токен — если он утерян, нажмите «Перегенерировать токен зала» ниже.',
        'Токен никогда не записывается в .ps1 и .json файлы — передавайте его только через окружение или аргумент запуска.',
      ],
    };
  }

  const configFilename = `hall-${platform}.${input.hallId}.${input.sourceId}.json`;
  return {
    platform,
    ingestUrl,
    tokenEnvVar,
    tokenPlaceholder: '{HALL_TOKEN}',
    tokenHint,
    configFilename,
    configJson: buildMobileClientProfileJson(input),
    launchCommand: heartbeatCurl,
    heartbeatCurl,
    uploadCurl,
    requirements,
    notes: [
      `Используйте ранее выданный токен зала (маска: ${tokenHint}) в заголовке Authorization: Bearer {HALL_TOKEN}.`,
      'Токен храните в защищённом хранилище устройства (Android Keystore / iOS Keychain), не в коде.',
      'Если токен утерян, перевыпустите его через кнопку «Перегенерировать токен зала» — новый токен покажется один раз.',
    ],
  };
}
