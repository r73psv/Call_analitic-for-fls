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
  vadEnabled?: boolean;
  vadThresholdDb?: number;
  vadRmsThreshold?: number;
  vadMinSoundDurationMs?: number;
  taskName?: string;
}

export interface HallClientRequirementItem {
  title: string;
  details: string;
}

export interface HallClientTemplateBundle {
  platform: HallClientTemplatePlatform;
  ingestUrl: string;
  verifyUrl: string;
  tokenEnvVar: string;
  tokenPlaceholder: '{HALL_TOKEN}';
  tokenHint: string;
  configFilename: string;
  configJson: string;
  scriptFilename?: string;
  scriptContent?: string;
  installerScriptFilename?: string;
  installerScriptContent?: string;
  deployCommand?: string;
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
 * Включает настройки VAD-отсечки тишины, синхронизации часов и Планировщика Windows.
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

  const vadEnabled = input.vadEnabled !== undefined ? Boolean(input.vadEnabled) : true;
  const vadThresholdDb = Number.isFinite(Number(input.vadThresholdDb))
    ? Number(input.vadThresholdDb)
    : -42;
  const vadRmsThreshold = Number.isFinite(Number(input.vadRmsThreshold))
    ? Number(input.vadRmsThreshold)
    : 0.008;
  const vadMinSoundDurationMs = Number.isFinite(Number(input.vadMinSoundDurationMs))
    ? Math.max(200, Math.round(Number(input.vadMinSoundDurationMs)))
    : 1500;

  const configObj = {
    schema_version: '1.0',
    ingest_url: `${serverBase}/api/hall/ingest`,
    verify_url: `${serverBase}/api/hall/ingest/verify`,
    ffmpeg_path: 'ffmpeg',
    queue_dir: input.queueDir?.trim() || 'C:\\HallRecorder\\queue',
    log_dir: 'C:\\HallRecorder\\logs',
    segment_seconds: segmentSec,
    sample_rate: 16000,
    channels: 1,
    heartbeat_interval_sec: heartbeatSec,
    clock_sync_interval_sec: 900,
    clock_drift_warn_ms: 5000,
    retry_base_delay_sec: 10,
    retry_max_delay_sec: 300,
    max_segment_mb: input.maxSegmentMb ?? 50,
    autostart_task_name: input.taskName?.trim() || 'HallThinClientRecorder',
    vad: {
      enabled: vadEnabled,
      threshold_db: vadThresholdDb,
      rms_threshold: vadRmsThreshold,
      min_sound_duration_ms: vadMinSoundDurationMs,
      frame_ms: 100,
      sync_from_server: true,
    },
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
 * Особенности v2.0 (паритет с Android-клиентом):
 * - Отправка ТОЛЬКО через POST /api/hall/ingest (без S3-ключей).
 * - Токен читается строго из параметра запуска `-HallToken` или переменной окружения (`token_env_var` / `HALL_TOKEN`).
 * - Защита от дублей через именованный Mutex (безопасная работа с триггерами AtStartup + AtLogOn).
 * - Синхронизация смещения часов `clock_offset_ms` относительно сервера (по `server_time_utc` с компенсацией RTT/2 и EMA-сглаживанием).
 * - Отсечка тишины по VAD (локальный PCM16-анализ по порогу RMS/dBFS и минимальной длительности звука из конфига + опциональная синхронизация с сервером).
 * - Единая нормализованная схема метрик ingest (`client_version`, `state`, `clock_offset_ms`, `clock_synced`, `queue_pending`, `vad_enabled`, `vad_silence_skipped` + отдельное поле `source`).
 * - Немедленный стартовый heartbeat после запуска/перезагрузки для мгновенной фиксации в мониторинге.
 */
export function buildPowerShellThinClientScript(): string {
  return `<#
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
       <queue_dir>\\<hall_id>\\<YYYYMMDD>\\<source_id>\\seg_<HHMMSS>_<мс>.wav
       <queue_dir>\\<hall_id>\\<YYYYMMDD>\\<source_id>\\seg_<HHMMSS>_<мс>.json
     с клиентским расчётом sha256, size_bytes, duration_sec и скорректированным started_at.
  5. Сохраняет сегменты в локальную очередь при недоступности сервера и повторяет отправку
     с экспоненциальной паузой и учётом Retry-After. Удаляет локальную пару только после 2xx.
  6. Отправляет единую нормализованную схему метрик ingest (обязательные поля + поле source)
     при старте, при загрузке сегментов и в heartbeat_only во время пауз и тишины.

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
$mutexName = "Global\\HallThinClient_$cfgShortHash"
$createdNew = $false
$instanceMutex = $null
try {
  $instanceMutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
} catch {
  $mutexName = "Local\\HallThinClient_$cfgShortHash"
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
    $vadEval = Test-WavHasSpeechVad -FilePath $RawWavPath \`
      -MinRmsThreshold $script:vadRmsThreshold \`
      -MinSoundDurationMs $script:vadMinSoundDurationMs \`
      -FrameMs $script:vadFrameMs
    if (-not $vadEval.hasSpeech) {
      Remove-Item -LiteralPath $RawWavPath -Force -ErrorAction SilentlyContinue
      $State.vadSilenceSkipped = [int]$State.vadSilenceSkipped + 1
      Write-ClientLog 'INFO' ("VAD: пропущен тихий сегмент $($SourceCfg.hall_id)/$($SourceCfg.source_id) " +
        "(active={0}ms < min={1}ms, peakRms={2}, thr={3}, всего пропущено={4})" -f \`
        $vadEval.activeSoundMs, $script:vadMinSoundDurationMs, $vadEval.peakRms, \`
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
  $stem = "seg_\${hms}_\${ms}"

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
  $unifiedMeta = Build-UnifiedSourceMeta -SourceCfg $SourceCfg \`
    -StateLabel 'recording' \`
    -QueuePending $pendingCount \`
    -VadSilenceSkipped ([int]$State.vadSilenceSkipped) \`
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
          Update-ClockOffsetFromServerTime -ServerTimeUtcIso ([string]$json.server_time_utc) \`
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
  $unifiedMeta = Build-UnifiedSourceMeta -SourceCfg $SourceCfg \`
    -StateLabel $StateLabel \`
    -QueuePending $pendingCount \`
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
            Update-ClockOffsetFromServerTime -ServerTimeUtcIso ([string]$json.server_time_utc) \`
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
    Write-ClientLog 'ERROR' "Не задан токен для $($SourceCfg.hall_id)/$($SourceCfg.source_id). Задайте \`$env:$($SourceCfg.token_env_var) или \`$env:HALL_TOKEN."
    return @{ ok = $false; retryAfterSec = $retryBaseSec }
  }

  $manifestRaw = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8
  $manifest = $manifestRaw | ConvertFrom-Json
  $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $ingestUrl)
  $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $Token)

  $pendingCount = [Math]::Max(0, (Get-SourceQueuePendingCount -SourceCfg $SourceCfg) - 1)
  $unifiedMeta = Build-UnifiedSourceMeta -SourceCfg $SourceCfg \`
    -StateLabel 'recording' \`
    -QueuePending $pendingCount \`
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
            Update-ClockOffsetFromServerTime -ServerTimeUtcIso ([string]$json.server_time_utc) \`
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
          $psi.Arguments = ($ffmpegArgs | ForEach-Object { if ($_ -match '\\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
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
          if ($rf.Name -match '^raw_(\\d{8})_(\\d{6})\\.wav$') {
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
`;
}

/**
 * Генерирует деплой-скрипт установки задания Планировщика Windows (`install-hall-client-task.ps1`).
 * Ставит задание с двумя триггерами (AtStartup + AtLogOn), бесконечным автоперезапуском при сбое
 * и немедленным запуском — чтобы настройка автозапуска была частью деплоя, а не ручным шагом.
 * Секретный токен никогда не попадает в аргументы задания или конфиги на диске.
 */
export function buildPowerShellTaskInstallerScript(): string {
  return `<#
.SYNOPSIS
  Автоматическая установка задания Планировщика Windows для hall-thin-client.ps1 (часть деплоя).

.DESCRIPTION
  1. Копирует hall-thin-client.ps1 и JSON-конфиг в рабочий каталог (-InstallDir, по умолчанию C:\\HallRecorder).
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
  .\\install-hall-client-task.ps1 -ConfigPath .\\hall-client.hall1.pc_01.json -TokenEnvVar HALL_TOKEN_HALL1 -PersistTokenScope Machine

.EXAMPLE
  # Проверка установленного задания:
  .\\install-hall-client-task.ps1 -Verify

.EXAMPLE
  # Удаление задания:
  .\\install-hall-client-task.ps1 -Uninstall
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $false)]
  [string]$InstallDir = 'C:\\HallRecorder',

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
  Write-Host ("[OK] Задание '{0}': State={1}, LastRun={2}, LastResult={3}, Triggers={4}" -f \`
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
$psExe = if ($pwshCmd) { $pwshCmd.Source } else { Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe' }

$taskArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \`"$targetScript\`" -ConfigPath \`"$targetConfig\`" -TaskName \`"$TaskName\`""
$action = New-ScheduledTaskAction -Execute $psExe -Argument $taskArgs -WorkingDirectory $InstallDir

# Два триггера: при загрузке ОС (после перезагрузки) и при входе пользователя
$triggerStartup = New-ScheduledTaskTrigger -AtStartup
$triggerStartup.Delay = 'PT15S'
$triggerLogon = New-ScheduledTaskTrigger -AtLogOn
$triggers = @($triggerStartup, $triggerLogon)

$settings = New-ScheduledTaskSettingsSet \`
  -AllowStartIfOnBatteries \`
  -DontStopIfGoingOnBatteries \`
  -StartWhenAvailable \`
  -MultipleInstances IgnoreNew \`
  -ExecutionTimeLimit ([TimeSpan]::Zero) \`
  -RestartCount 999 \`
  -RestartInterval (New-TimeSpan -Minutes 1)

if ($RunAsSystem) {
  $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
} else {
  $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Highest
}

$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

Register-ScheduledTask \`
  -TaskName $TaskName \`
  -Description 'Автоматическая запись зала салона (hall-thin-client.ps1) с синхронизацией часов и VAD' \`
  -Action $action \`
  -Trigger $triggers \`
  -Settings $settings \`
  -Principal $principal \`
  -Force | Out-Null

Write-Host "[OK] Задание Планировщика '$TaskName' зарегистрировано (триггеры: AtStartup + AtLogOn, каталог: $InstallDir)."

if (-not $NoStartNow) {
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 2
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  $state = (Get-ScheduledTask -TaskName $TaskName).State
  Write-Host "[OK] Задание '$TaskName' запущено: State=$state, LastResult=$($info.LastTaskResult)."
}
`;
}

export function buildPowerShellLaunchCommand(input: HallClientTemplateInput): string {
  const tokenEnvVar = buildTokenEnvVarName(input.hallId);
  const configFile = `hall-client.${input.hallId}.${input.sourceId}.json`;
  return `$env:${tokenEnvVar} = "{HALL_TOKEN}"\n.\\hall-thin-client.ps1 -ConfigPath .\\${configFile}`;
}

export function buildPowerShellDeployCommand(input: HallClientTemplateInput): string {
  const tokenEnvVar = buildTokenEnvVarName(input.hallId);
  const configFile = `hall-client.${input.hallId}.${input.sourceId}.json`;
  const taskName = input.taskName?.trim() || 'HallThinClientRecorder';
  return [
    `# Запустите PowerShell от имени администратора (установка автозапуска AtStartup + AtLogOn):`,
    `$env:${tokenEnvVar} = "{HALL_TOKEN}"`,
    `.\\install-hall-client-task.ps1 -ConfigPath .\\${configFile} -TokenEnvVar ${tokenEnvVar} -TaskName "${taskName}" -PersistTokenScope Machine`,
  ].join('\n');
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
      recommended_format:
        platform === 'android'
          ? 'audio/wav (16kHz mono PCM) или audio/mp4 (AAC)'
          : 'audio/wav (16kHz mono PCM) или audio/m4a (AAC)',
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
  const isPhone = kind === 'android' || kind === 'ios';
  const sampleMeta = {
    schema_version: '1.0',
    client_version: isPhone ? '1.0.0+1' : 'thin-ps-2.0',
    state: 'paused',
    clock_offset_ms: 0,
    clock_synced: true,
    queue_pending: 0,
    vad_enabled: true,
    vad_silence_skipped: 0,
    source: {
      category: isPhone ? 'phone' : 'pc_dongle',
      kind,
      platform: isPhone ? kind : 'windows',
    },
  };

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
    `  -d '{"hall_id":"${input.hallId}","source_id":"${input.sourceId}","source_kind":"${kind}","heartbeat_only":true,"device_meta":${JSON.stringify(sampleMeta)}}'`,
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
        title: 'Автозапуск (Планировщик Windows) и синхронизация часов',
        details:
          'Установка задания Планировщика (AtStartup + AtLogOn) выполняется скриптом install-hall-client-task.ps1 при деплое. Скрипт синхронизирует clock_offset_ms с сервером и шлёт единую схему метрик с полем source.',
      },
      {
        title: 'Отсечка тишины по VAD и офлайн-очередь',
        details:
          'Пустые сегменты тишины отбрасываются локально по параметрам vad из конфига; в паузах и тишине отправляется heartbeat_only=true. При обрыве связи сегменты (.wav + .json) хранятся в queue_dir и догружаются автоматически.',
      },
    ];
  }

  return [
    {
      title: 'Автозапуск через Планировщик Windows (часть деплоя)',
      details:
        'Используйте install-hall-client-task.ps1: задание регистрируется сразу на AtStartup и AtLogOn с автоперезапуском и защитой от дублей (Mutex). После перезагрузки ПК запись и heartbeat стартуют без ручного вмешательства.',
    },
    {
      title: 'Синхронизация часов и VAD-отсечка тишины',
      details:
        'Скрипт измеряет clock_offset_ms по server_time_utc (RTT/2 + EMA) и корректирует started_at всех сегментов. Тишина отсекается локально по порогу (threshold_db / rms_threshold) и min_sound_duration_ms из конфига.',
    },
    {
      title: 'Только POST /api/hall/ingest и единые метрики',
      details:
        'Без прямых S3-ключей на ПК. Скрипт шлёт нормализованные метрики (clock_offset_ms, queue_pending, vad_enabled, source) и хранит неотправленные пары (.wav + .json с sha256) в локальной очереди при сбое сети.',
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
  const verifyUrl = `${serverBase}/api/hall/ingest/verify`;
  const tokenEnvVar = buildTokenEnvVarName(input.hallId);
  const tokenHint = input.tokenHint?.trim() || 'не выдан (перевыпустите токен зала)';
  const { uploadCurl, heartbeatCurl } = buildIngestCurlExamples(input);
  const requirements = getClientPlatformRequirements(platform, input.maxSegmentMb ?? 50);

  if (platform === 'pc_ffmpeg' || platform === 'radio_rx') {
    const configFilename = `hall-client.${input.hallId}.${input.sourceId}.json`;
    return {
      platform,
      ingestUrl,
      verifyUrl,
      tokenEnvVar,
      tokenPlaceholder: '{HALL_TOKEN}',
      tokenHint,
      configFilename,
      configJson: buildPowerShellClientConfigJson(input),
      scriptFilename: 'hall-thin-client.ps1',
      scriptContent: buildPowerShellThinClientScript(),
      installerScriptFilename: 'install-hall-client-task.ps1',
      installerScriptContent: buildPowerShellTaskInstallerScript(),
      deployCommand: buildPowerShellDeployCommand(input),
      launchCommand: buildPowerShellLaunchCommand(input),
      heartbeatCurl,
      uploadCurl,
      requirements,
      notes: [
        `Подставьте ранее сохранённый токен зала (маска: ${tokenHint}) вместо {HALL_TOKEN} в переменную окружения ${tokenEnvVar} (или общую HALL_TOKEN).`,
        'Сервер не хранит открытый токен — если он утерян, нажмите «Перегенерировать токен зала» ниже.',
        'Токен никогда не записывается в .ps1, .json и аргументы Планировщика Windows — передавайте его только через окружение.',
      ],
    };
  }

  const configFilename = `hall-${platform}.${input.hallId}.${input.sourceId}.json`;
  return {
    platform,
    ingestUrl,
    verifyUrl,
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
