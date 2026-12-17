/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  Cloud,
  FileAudio,
  HardDriveUpload,
  Laptop,
  Mic,
  Radio,
  RefreshCw,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { CallRecord, HallAudioSource, UserRole } from '../types.js';
import { formatNaiveDateTimeInputWithSalonOffset, parseHallStartedAtInput } from '../services/vkDailyReport.js';
import { formatTtlReglamentNotice } from '../services/hallUiUtils.js';

interface HallInboxStatusResponse {
  s3Configured: boolean;
  inboxPrefix: string;
  salonTimeZone?: string;
  salonTimeZoneOffset?: string;
  limits: {
    maxFileSizeBytes: number;
    maxFileSizeMb: number;
    maxSegments: number;
    segmentSeconds: number;
    overlapSeconds: number;
    maxDurationHours: number;
    pairWaitMinutes?: number;
    coverageGapMinutes?: number;
    ttlPolicy?: {
      audioDays: number;
      transcriptDays: number;
      fullDeleteDays: number;
    };
  };
  poller: {
    isPolling: boolean;
    lastPollAt: string | null;
    lastPollResult: {
      polledAt: string;
      configured: boolean;
      inboxPrefix: string;
      scannedCount: number;
      processedCount: number;
      waitingPairCount?: number;
      releasedTimedOutPairsCount?: number;
      awaitingConfirmationCount: number;
      duplicateCount: number;
      failedCount: number;
      error?: string;
    } | null;
  };
  hallCallsCount: number;
  awaitingConfirmationCount: number;
  waitingPairsCount?: number;
  recorderAuthConfigured: boolean;
  recorderUploadCount: number;
  hallSttBilling?: {
    callsCount: number;
    stereoCallsCount: number;
    monoCallsCount: number;
    incompleteCallsCount: number;
    totalSourceSeconds: number;
    totalBilledSeconds: number;
    totalBilledHours: number;
  };
}

interface BatchUploadItemResult {
  filename: string;
  status: 'accepted' | 'waiting_pair' | 'awaiting_confirmation' | 'duplicate' | 'rejected';
  callId?: string;
  sha256?: string;
  segmentCount?: number;
  durationSeconds?: number;
  startedAt?: string;
  requiresConfirmation?: boolean;
  paired?: boolean;
  waitingForPair?: boolean;
  rxChannel?: 'rx1' | 'rx2';
  archiveS3Key?: string;
  error?: string;
}

interface BatchUploadResponse {
  success: boolean;
  summary: {
    total: number;
    accepted: number;
    waitingPair?: number;
    awaitingConfirmation: number;
    duplicates: number;
    rejected: number;
  };
  results: BatchUploadItemResult[];
}

interface HallUploadViewProps {
  calls: CallRecord[];
  authToken?: string | null;
  userRole: UserRole;
  salonId?: string;
  salonTimeZone?: string;
  ttlSettings?: {
    audioDays: number;
    transcriptDays: number;
    fullDeleteDays: number;
    accessLogDays?: number;
  };
  onRefreshCalls: () => Promise<void> | void;
  onSelectCall: (callId: string) => void;
  onCallUpdated: (call: CallRecord) => void;
}

function previewParsedFilenameTimestamp(filename: string): string | null {
  const pcRec = filename.match(
    /^seg_(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])_([01]\d|2[0-3])([0-5]\d)_(rx[12]|mix)\.(wav|mp3|m4a)$/i
  );
  if (pcRec) {
    const suffix = pcRec[6].toLowerCase();
    const roleHint =
      suffix === 'mix'
        ? 'pc-mix · моно-микс (диаризация)'
        : suffix === 'rx1'
        ? 'pc-rx1 · Менеджер'
        : 'pc-rx2 · Гость';
    return `${pcRec[1]}-${pcRec[2]}-${pcRec[3]} ${pcRec[4]}:${pcRec[5]} (${roleHint})`;
  }
  const compact = filename.match(
    /(?:^|[^0-9])(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[_\-\sT]([01]\d|2[0-3])([0-5]\d)([0-5]\d)(?:[^0-9]|$)/
  );
  const sep = filename.match(
    /(?:^|[^0-9])(20\d{2})[-._](0[1-9]|1[0-2])[-._](0[1-9]|[12]\d|3[01])[_\-\sT]([01]\d|2[0-3])[-.:]([0-5]\d)[-.:]([0-5]\d)(?:[^0-9]|$)/
  );
  const compactShort = filename.match(
    /(?:^|[^0-9])(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[_\-\sT]([01]\d|2[0-3])([0-5]\d)([0-5]\d)(?:[^0-9]|$)/
  );
  const sepShort = filename.match(
    /(?:^|[^0-9])(\d{2})[-._](0[1-9]|1[0-2])[-._](0[1-9]|[12]\d|3[01])[_\-\sT]([01]\d|2[0-3])[-.:]([0-5]\d)[-.:]([0-5]\d)(?:[^0-9]|$)/
  );
  const fourDigit = compact || sep;
  const m = fourDigit || compactShort || sepShort;
  if (!m) return null;
  const yearStr = fourDigit ? m[1] : `20${m[1]}`;
  return `${yearStr}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
}

function getHallSourceLabelRu(source?: HallAudioSource): string {
  if (source === 'petlichka') return 'Петличка';
  if (source === 'pc_recorder') return 'ПК-рекордер';
  return 'Диктофон';
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
}

function formatDurationRu(seconds?: number): string {
  if (!seconds || seconds <= 0) return '—';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.round(seconds % 60);
  if (h > 0) return `${h} ч ${String(m).padStart(2, '0')} мин`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function HallUploadView({
  calls,
  authToken,
  userRole,
  salonId,
  salonTimeZone,
  ttlSettings,
  onRefreshCalls,
  onSelectCall,
  onCallUpdated,
}: HallUploadViewProps) {
  const [hallSource, setHallSource] = useState<HallAudioSource>('dictaphone');
  const [hallId, setHallId] = useState<string>('hall-1');
  const [deviceId, setDeviceId] = useState<string>('REC-01');
  const [fallbackStartedAt, setFallbackStartedAt] = useState<string>('');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [isUploading, setIsUploading] = useState<boolean>(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [batchResult, setBatchResult] = useState<BatchUploadResponse | null>(null);

  const [inboxStatus, setInboxStatus] = useState<HallInboxStatusResponse | null>(null);
  const [isPollingInbox, setIsPollingInbox] = useState<boolean>(false);
  const [pollError, setPollError] = useState<string | null>(null);

  const [confirmInputs, setConfirmInputs] = useState<Record<string, string>>({});
  const [confirmBusyId, setConfirmBusyId] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const effectiveSalonTimeZone = inboxStatus?.salonTimeZone || salonTimeZone || 'Europe/Samara';

  const awaitingConfirmationCalls = useMemo(
    () =>
      calls.filter(
        (c) =>
          c.source === 'hall' &&
          (c.requires_confirmation === true || c.started_at_parse_status === 'manual_required')
      ),
    [calls]
  );

  const recentHallCalls = useMemo(
    () => calls.filter((c) => c.source === 'hall').slice(0, 8),
    [calls]
  );

  const buildAuthHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      'x-user-role': userRole,
    };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    if (salonId) headers['x-salon-id'] = salonId;
    return headers;
  };

  const loadInboxStatus = async () => {
    try {
      const res = await fetch('/api/hall/inbox/status', {
        headers: buildAuthHeaders(),
      });
      if (!res.ok) return;
      const data: HallInboxStatusResponse = await res.json();
      setInboxStatus(data);
    } catch {
      // silent background refresh
    }
  };

  const canUploadHall = userRole === 'admin' || userRole === 'manager';

  useEffect(() => {
    if (!canUploadHall) return;
    loadInboxStatus();
  }, [authToken, userRole, salonId, canUploadHall]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = Array.from(e.target.files || []);
    setSelectedFiles(fileList);
    setUploadError(null);
    setBatchResult(null);
  };

  const handleBatchUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedFiles.length === 0 || isUploading) return;

    setIsUploading(true);
    setUploadError(null);
    setBatchResult(null);

    try {
      const formData = new FormData();
      formData.append('hall_source', hallSource);
      if (hallId.trim()) formData.append('hall_id', hallId.trim());
      if (deviceId.trim()) formData.append('device_id', deviceId.trim());
      if (fallbackStartedAt.trim()) {
        // Отправляем ручное время вместе со смещением часового пояса салона (YYYY-MM-DDTHH:mm:ss+04:00),
        // чтобы оно не зависело от часового пояса браузера.
        const parsedManual = parseHallStartedAtInput(fallbackStartedAt, effectiveSalonTimeZone);
        if (parsedManual.valid) {
          formData.append('started_at', formatNaiveDateTimeInputWithSalonOffset(fallbackStartedAt, effectiveSalonTimeZone));
        }
      }
      for (const f of selectedFiles) {
        formData.append('files', f);
      }

      const res = await fetch('/api/hall/audio/batch', {
        method: 'POST',
        headers: buildAuthHeaders(),
        body: formData,
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setUploadError(data?.error || `Ошибка загрузки (HTTP ${res.status})`);
        return;
      }

      setBatchResult(data as BatchUploadResponse);
      setSelectedFiles([]);
      await onRefreshCalls();
      await loadInboxStatus();
    } catch (err: any) {
      setUploadError(err?.message || 'Сетевая ошибка при отправке файлов.');
    } finally {
      setIsUploading(false);
    }
  };

  const handleManualPollInbox = async () => {
    if (isPollingInbox) return;
    setIsPollingInbox(true);
    setPollError(null);
    try {
      const res = await fetch('/api/hall/inbox/poll', {
        method: 'POST',
        headers: buildAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPollError(data?.error || `Ошибка опроса (HTTP ${res.status})`);
        return;
      }
      await onRefreshCalls();
      await loadInboxStatus();
    } catch (err: any) {
      setPollError(err?.message || 'Ошибка опроса S3 hall-inbox/.');
    } finally {
      setIsPollingInbox(false);
    }
  };

  const handleConfirmStartedAt = async (call: CallRecord) => {
    const rawVal = confirmInputs[call.call_id] || '';
    if (!rawVal.trim()) {
      setConfirmError('Укажите дату и время начала записи перед подтверждением.');
      return;
    }
    const parsed = parseHallStartedAtInput(rawVal, call.started_at_timezone || effectiveSalonTimeZone);
    if (!parsed.valid) {
      setConfirmError('Некорректная дата/время.');
      return;
    }
    const formattedWithOffset = formatNaiveDateTimeInputWithSalonOffset(
      rawVal,
      call.started_at_timezone || effectiveSalonTimeZone
    );

    setConfirmBusyId(call.call_id);
    setConfirmError(null);
    try {
      const res = await fetch(`/api/hall/audio/${encodeURIComponent(call.call_id)}/confirm`, {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ started_at: formattedWithOffset }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setConfirmError(data?.error || `Ошибка подтверждения (HTTP ${res.status})`);
        return;
      }
      if (data?.call) {
        onCallUpdated(data.call as CallRecord);
      }
      await onRefreshCalls();
      await loadInboxStatus();
    } catch (err: any) {
      setConfirmError(err?.message || 'Ошибка сети при подтверждении.');
    } finally {
      setConfirmBusyId(null);
    }
  };

  if (!canUploadHall) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-xs text-slate-600" id="hall-upload-restricted">
        <AlertCircle className="w-6 h-6 text-amber-600 mx-auto mb-2" />
        <p className="font-semibold text-slate-800">Недостаточно прав для загрузки зальных записей</p>
        <p className="text-slate-500 mt-1">
          Ручная загрузка и управление очередью зала доступны только управляющему или администратору.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6 text-left" id="hall-upload-workspace">
      {/* Header strip — unboxed typographic hierarchy */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Источник аудио: Зал (диктофон, петличка и ПК-рекордер)
          </p>
          <h2 className="text-xl font-bold text-slate-900 mt-1">
            Приём зальных записей
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            Пакетная ручная загрузка WAV/MP3/M4A и автоматический беспроводной инбокс Timeweb S3 (<span className="font-mono text-slate-700">{inboxStatus?.inboxPrefix || 'hall-inbox/'}</span>).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-600 tabular-nums">
          <span>Лимит: <strong className="text-slate-900">{inboxStatus?.limits?.maxFileSizeMb || 200} МБ</strong> / файл</span>
          <span className="text-slate-300">·</span>
          <span>До <strong className="text-slate-900">{inboxStatus?.limits?.maxSegments || 40}</strong> сегментов</span>
          <span className="text-slate-300">·</span>
          <span>Макс. длительность <strong className="text-slate-900">{inboxStatus?.limits?.maxDurationHours || 13} ч</strong></span>
          <span className="text-slate-300">·</span>
          <span>Ожидание пары <strong className="text-slate-900">{inboxStatus?.limits?.pairWaitMinutes || 120} мин</strong></span>
          <span className="text-slate-300">·</span>
          <span>Пауза покрытия <strong className="text-slate-900">&gt;{inboxStatus?.limits?.coverageGapMinutes || 20} мин</strong></span>
          <span className="text-slate-300">·</span>
          <span>Дедупликация <strong className="text-slate-900">SHA-256</strong></span>
        </div>
      </div>

      {/* 152-ФЗ Регламент хранения (динамические значения из TTL_AUDIO_DAYS / TTL_TRANSCRIPT_DAYS / TTL_FULL_DELETE_DAYS) */}
      <div
        id="hall-upload-ttl-reglament"
        className="flex items-center gap-2 text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3.5 py-2"
      >
        <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
        <span>
          <strong className="text-slate-800">152-ФЗ регламент хранения:</strong>{' '}
          {formatTtlReglamentNotice(inboxStatus?.limits?.ttlPolicy || ttlSettings)}. Оригиналы аудио шифруются AES-256-GCM; доступ к скачиванию — только управляющему и администратору.
        </span>
      </div>

      {/* Main grid: Manual Upload (left) + S3 Inbox Monitor (right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Manual batch upload form */}
        <form
          onSubmit={handleBatchUpload}
          className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-5"
          id="hall-manual-batch-form"
        >
          <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2">
              <HardDriveUpload className="w-4 h-4 text-emerald-600" />
              <h3 className="text-sm font-bold text-slate-900">Ручная пакетная загрузка (WAV / MP3 / M4A)</h3>
            </div>
            <span className="text-[11px] font-mono text-slate-400">POST /api/hall/audio/batch</span>
          </div>

          {/* Hall source selector */}
          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-slate-700">
              Тип устройства записи (<span className="font-mono">hall_source</span>)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <button
                type="button"
                id="hall-source-dictaphone"
                onClick={() => setHallSource('dictaphone')}
                className={`px-3 py-2.5 rounded-lg border text-xs font-semibold flex items-center gap-2 transition-colors ${
                  hallSource === 'dictaphone'
                    ? 'bg-emerald-50 border-emerald-600 text-emerald-900'
                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <Radio className="w-4 h-4 shrink-0" />
                <span>Диктофон (стойка)</span>
              </button>
              <button
                type="button"
                id="hall-source-petlichka"
                onClick={() => setHallSource('petlichka')}
                className={`px-3 py-2.5 rounded-lg border text-xs font-semibold flex items-center gap-2 transition-colors ${
                  hallSource === 'petlichka'
                    ? 'bg-emerald-50 border-emerald-600 text-emerald-900'
                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <Mic className="w-4 h-4 shrink-0" />
                <span>Петличка (сплит)</span>
              </button>
              <button
                type="button"
                id="hall-source-pc-recorder"
                onClick={() => setHallSource('pc_recorder')}
                className={`px-3 py-2.5 rounded-lg border text-xs font-semibold flex items-center gap-2 transition-colors ${
                  hallSource === 'pc_recorder'
                    ? 'bg-emerald-50 border-emerald-600 text-emerald-900'
                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <Laptop className="w-4 h-4 shrink-0" />
                <span>ПК-рекордер (rx1/rx2)</span>
              </button>
            </div>
          </div>

          {/* Metadata inputs */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="hall-id-input" className="block text-[11px] font-semibold text-slate-600 mb-1">
                Зона / зал (<span className="font-mono">hall_id</span>)
              </label>
              <input
                id="hall-id-input"
                type="text"
                value={hallId}
                onChange={(e) => setHallId(e.target.value)}
                placeholder="hall-1"
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label htmlFor="device-id-input" className="block text-[11px] font-semibold text-slate-600 mb-1">
                Устройство (<span className="font-mono">device_id</span>)
              </label>
              <input
                id="device-id-input"
                type="text"
                value={deviceId}
                onChange={(e) => setDeviceId(e.target.value)}
                placeholder="REC-01"
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label htmlFor="fallback-started-at-input" className="block text-[11px] font-semibold text-slate-600 mb-1">
                Запасной <span className="font-mono">started_at</span>
              </label>
              <input
                id="fallback-started-at-input"
                type="datetime-local"
                value={fallbackStartedAt}
                onChange={(e) => setFallbackStartedAt(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-emerald-500"
                title="Используется, если в имени файла нет штампа времени вида REC_20261207_091530.wav"
              />
            </div>
          </div>

          {/* Multi-file picker */}
          <div className="space-y-2">
            <label
              htmlFor="hall-files-input"
              className="flex flex-col items-center justify-center gap-2 border-2 border-dashed border-slate-200 hover:border-emerald-400 rounded-xl p-6 cursor-pointer bg-slate-50/50 transition-colors"
            >
              <Upload className="w-6 h-6 text-slate-400" />
              <div className="text-xs font-semibold text-slate-700">
                Выберите один или несколько файлов WAV / MP3 / M4A
              </div>
              <div className="text-[11px] text-slate-400 text-center">
                Дата начала считывается из <span className="font-mono text-slate-600">REC_20261207_091530.wav</span> и пар ПК-рекордера <span className="font-mono text-slate-600">seg_20261207_0915_rx1.wav</span> / <span className="font-mono text-slate-600">_rx2.wav</span> ({effectiveSalonTimeZone}).
              </div>
              <input
                id="hall-files-input"
                type="file"
                multiple
                accept=".wav,.mp3,.m4a,audio/wav,audio/mpeg,audio/mp4,audio/m4a,audio/x-m4a"
                onChange={handleFileChange}
                className="sr-only"
              />
            </label>

            {selectedFiles.length > 0 && (
              <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                {selectedFiles.map((file, idx) => {
                  const parsedPreview = previewParsedFilenameTimestamp(file.name);
                  const overSize = file.size > 200 * 1024 * 1024;
                  return (
                    <div key={`${file.name}-${idx}`} className="px-3 py-2 flex items-center justify-between gap-3">
                      <div className="min-w-0 flex items-center gap-2">
                        <FileAudio className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span className="font-medium text-slate-800 truncate">{file.name}</span>
                      </div>
                      <div className="flex items-center gap-3 shrink-0 tabular-nums text-[11px]">
                        <span className={overSize ? 'text-rose-600 font-semibold' : 'text-slate-500'}>
                          {formatBytes(file.size)}
                        </span>
                        <span className="text-slate-300">·</span>
                        {parsedPreview ? (
                          <span className="font-mono text-emerald-700">{parsedPreview}</span>
                        ) : fallbackStartedAt ? (
                          <span className="text-slate-600">Ручной fallback</span>
                        ) : (
                          <span className="text-amber-700 font-medium">Требует подтверждения</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {uploadError && (
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{uploadError}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-[11px] text-slate-400">
              Все загрузки и ошибки фиксируются в SystemLogs и проверяются по SHA-256.
            </span>
            <button
              type="submit"
              id="hall-batch-submit-btn"
              disabled={selectedFiles.length === 0 || isUploading}
              className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-2 transition-colors shrink-0"
            >
              {isUploading ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
              <span>{isUploading ? 'Загрузка и проверка...' : `Загрузить (${selectedFiles.length})`}</span>
            </button>
          </div>

          {/* Batch response table */}
          {batchResult && (
            <div className="pt-4 border-t border-slate-100 space-y-2.5" id="hall-batch-results">
              <div className="text-xs font-semibold text-slate-700 flex flex-wrap gap-3 tabular-nums">
                <span>Всего: {batchResult.summary.total}</span>
                <span className="text-emerald-700">В обработке: {batchResult.summary.accepted}</span>
                {(batchResult.summary.waitingPair || 0) > 0 && (
                  <span className="text-sky-700">Ожидают парный трек: {batchResult.summary.waitingPair}</span>
                )}
                <span className="text-amber-700">Ожидают started_at: {batchResult.summary.awaitingConfirmation}</span>
                <span className="text-slate-500">Дубликаты: {batchResult.summary.duplicates}</span>
                <span className="text-rose-700">Отклонено: {batchResult.summary.rejected}</span>
              </div>
              <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                {batchResult.results.map((item, i) => (
                  <div key={`${item.filename}-${i}`} className="px-3 py-2 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium text-slate-800 truncate">{item.filename}</div>
                      {item.error && <div className="text-[11px] text-rose-600 mt-0.5">{item.error}</div>}
                      {item.sha256 && (
                        <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                          SHA-256: {item.sha256.slice(0, 16)}…
                          {item.rxChannel ? ` · pc-${item.rxChannel}` : ''}
                          {item.paired ? ' · пара собрана' : ''}
                          {item.segmentCount ? ` · ${item.segmentCount} сегм.` : ''}
                          {item.archiveS3Key ? ' · S3 архив' : ''}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={`text-[11px] font-semibold ${
                          item.status === 'accepted'
                            ? 'text-emerald-700'
                            : item.status === 'waiting_pair'
                            ? 'text-sky-700'
                            : item.status === 'awaiting_confirmation'
                            ? 'text-amber-700'
                            : item.status === 'duplicate'
                            ? 'text-slate-500'
                            : 'text-rose-700'
                        }`}
                      >
                        {item.status === 'accepted'
                          ? item.paired
                            ? 'Пара собрана · в конвейер'
                            : 'Принят в конвейер'
                          : item.status === 'waiting_pair'
                          ? 'Ожидает парный трек'
                          : item.status === 'awaiting_confirmation'
                          ? 'Требует подтверждения'
                          : item.status === 'duplicate'
                          ? 'Дубликат'
                          : 'Отклонён'}
                      </span>
                      {item.callId && (
                        <button
                          type="button"
                          onClick={() => onSelectCall(item.callId!)}
                          className="px-2 py-1 text-[11px] font-semibold border border-slate-200 rounded hover:bg-slate-50 text-slate-700"
                        >
                          Открыть
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </form>

        {/* S3 Inbox Monitor */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between space-y-5">
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2">
                <Cloud className="w-4 h-4 text-sky-600" />
                <h3 className="text-sm font-bold text-slate-900">Беспроводной S3-инбокс</h3>
              </div>
              <span className="text-[11px] font-mono text-slate-500">поллер: 5 мин</span>
            </div>

            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs">
              <div>
                <dt className="text-[11px] text-slate-400">Путь в бакете Timeweb</dt>
                <dd className="font-mono font-semibold text-slate-800 mt-0.5">
                  {inboxStatus?.inboxPrefix || 'hall-inbox/'}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-400">S3 интеграция</dt>
                <dd className={`font-semibold mt-0.5 ${inboxStatus?.s3Configured ? 'text-emerald-700' : 'text-amber-700'}`}>
                  {inboxStatus?.s3Configured ? 'Подключено' : 'Не настроено в S3 Timeweb'}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-400">Ключ рекордера (152-ФЗ)</dt>
                <dd className={`font-semibold mt-0.5 ${inboxStatus?.recorderAuthConfigured ? 'text-emerald-700' : 'text-slate-600'}`}>
                  {inboxStatus?.recorderAuthConfigured
                    ? `Активен (${inboxStatus.recorderUploadCount} загрузок)`
                    : 'Не выдан в админке'}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-400">Записей из зала в базе</dt>
                <dd className="font-semibold text-slate-800 tabular-nums mt-0.5">
                  {inboxStatus?.hallCallsCount ?? calls.filter((c) => c.source === 'hall').length}
                </dd>
              </div>
              {inboxStatus?.hallSttBilling && (
                <>
                  <div>
                    <dt className="text-[11px] text-slate-400">STT тарификация зала</dt>
                    <dd className="font-semibold text-slate-800 tabular-nums mt-0.5">
                      {inboxStatus.hallSttBilling.totalBilledHours.toFixed(2)} ч
                      <span className="text-[11px] font-normal text-slate-500 ml-1">
                        ({inboxStatus.hallSttBilling.stereoCallsCount} стерео / {inboxStatus.hallSttBilling.monoCallsCount} моно)
                      </span>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-slate-400">Неполные стенограммы</dt>
                    <dd
                      className={`font-semibold tabular-nums mt-0.5 ${
                        inboxStatus.hallSttBilling.incompleteCallsCount > 0 ? 'text-amber-700' : 'text-emerald-700'
                      }`}
                    >
                      {inboxStatus.hallSttBilling.incompleteCallsCount}
                    </dd>
                  </div>
                </>
              )}
            </dl>

            <div className="p-3 rounded-lg bg-slate-50 border border-slate-100 text-[11px] text-slate-600 space-y-1">
              <div className="font-semibold text-slate-800">Жизненный цикл файла в S3 и ПК-рекордер:</div>
              <div>1. Новый файл в <span className="font-mono">{inboxStatus?.inboxPrefix || 'hall-inbox/'}</span> проверяется (WAV/MP3/M4A, 200 МБ, SHA-256, &le;13 ч, &le;40 сегм.).</div>
              <div>2. ПК-рекордер (<span className="font-mono">seg_YYYYMMDD_HHMM_rx1/rx2.wav</span>): <span className="font-mono">rx1</span>=Менеджер, <span className="font-mono">rx2</span>=Гость; треки с одной минутой объединяются и синхронизируются по «контрольной отметке». При отсутствии пары &gt;{inboxStatus?.limits?.pairWaitMinutes || 120} мин — одиночный трек без оценки.</div>
              <div>3. Требование к ноутбуку ресепшена: включённая автосинхронизация времени (NTP) и часовой пояс салона ({effectiveSalonTimeZone}). Согласие — табличка в зале (<span className="font-mono">hall_signage</span>).</div>
            </div>

            {inboxStatus?.poller?.lastPollAt && (
              <div className="text-[11px] text-slate-500 space-y-1 tabular-nums">
                <div>
                  Последний опрос: <span className="font-medium text-slate-700">{new Date(inboxStatus.poller.lastPollAt).toLocaleString('ru-RU')}</span>
                </div>
                {inboxStatus.poller.lastPollResult && (
                  <div className="text-slate-600">
                    Найдено: {inboxStatus.poller.lastPollResult.scannedCount} · Принято: {inboxStatus.poller.lastPollResult.processedCount} · Дубли: {inboxStatus.poller.lastPollResult.duplicateCount} · Ошибки: {inboxStatus.poller.lastPollResult.failedCount}
                  </div>
                )}
              </div>
            )}

            {pollError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-[11px] text-rose-700">
                {pollError}
              </div>
            )}
          </div>

          {(userRole === 'admin' || userRole === 'manager') && (
            <button
              type="button"
              id="hall-inbox-poll-btn"
              onClick={handleManualPollInbox}
              disabled={isPollingInbox || !inboxStatus?.s3Configured}
              className="w-full px-3.5 py-2 rounded-lg border border-slate-200 hover:bg-slate-50 disabled:opacity-50 text-xs font-semibold text-slate-800 flex items-center justify-center gap-2 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isPollingInbox ? 'animate-spin' : ''}`} />
              <span>{isPollingInbox ? 'Опрос hall-inbox/...' : 'Проверить S3 hall-inbox/ сейчас'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Confirmation Queue (when started_at couldn't be parsed from filename) */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden" id="hall-confirmation-queue">
        <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CalendarClock className="w-4 h-4 text-amber-600" />
            <h3 className="text-sm font-bold text-slate-900">
              Записи в статусе «Требует подтверждения» ({awaitingConfirmationCalls.length})
            </h3>
          </div>
          <span className="text-[11px] text-slate-400">
            Укажите время начала записи (<span className="font-mono">started_at</span>), если имя файла не содержит дату
          </span>
        </div>

        {confirmError && (
          <div className="mx-5 mt-3 p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700">
            {confirmError}
          </div>
        )}

        {awaitingConfirmationCalls.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-400">
            <CheckCircle2 className="w-5 h-5 text-emerald-500 mx-auto mb-1.5" />
            Все зальные записи имеют подтверждённое время начала.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {awaitingConfirmationCalls.map((call) => (
              <div
                key={call.call_id}
                className="px-5 py-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs"
                id={`hall-confirm-row-${call.call_id}`}
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="font-semibold text-slate-900 flex flex-wrap items-center gap-2">
                    <span className="truncate">{call.original_filename || call.call_id}</span>
                    <span className="text-slate-400 font-normal">
                      {getHallSourceLabelRu(call.hall_source)}
                      {call.hall_id ? ` · ${call.hall_id}` : ''}
                      {call.device_id ? ` · ${call.device_id}` : ''}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                    {formatDurationRu(call.duration_seconds)}
                    {call.segment_count ? ` · ${call.segment_count} сегм.` : ''}
                    {call.audio_sha256 ? ` · SHA-256 ${call.audio_sha256.slice(0, 12)}…` : ''}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <input
                    type="datetime-local"
                    value={confirmInputs[call.call_id] || ''}
                    onChange={(e) =>
                      setConfirmInputs((prev) => ({ ...prev, [call.call_id]: e.target.value }))
                    }
                    className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-emerald-500"
                    aria-label={`Время начала для ${call.original_filename || call.call_id}`}
                  />
                  <button
                    type="button"
                    disabled={confirmBusyId === call.call_id}
                    onClick={() => handleConfirmStartedAt(call)}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-semibold transition-colors"
                  >
                    {confirmBusyId === call.call_id ? 'Сохранение...' : 'Подтвердить'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onSelectCall(call.call_id)}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700 font-medium"
                  >
                    Карточка
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Recent hall recordings compact list */}
      {recentHallCalls.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-600" />
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                Последние зальные записи
              </h3>
            </div>
            <span className="text-[11px] text-slate-400">Показано: {recentHallCalls.length}</span>
          </div>
          <div className="divide-y divide-slate-100 text-xs">
            {recentHallCalls.map((call) => (
              <div
                key={call.call_id}
                className="px-5 py-2.5 flex items-center justify-between gap-3 hover:bg-slate-50/70 cursor-pointer"
                onClick={() => onSelectCall(call.call_id)}
              >
                <div className="min-w-0">
                  <div className="font-medium text-slate-800 truncate">
                    {call.original_filename || call.call_id}
                    <span className="text-slate-400 font-normal ml-2">
                      {getHallSourceLabelRu(call.hall_source)}
                      {call.hall_id ? ` · ${call.hall_id}` : ''}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 tabular-nums">
                    {new Date(call.started_at || call.timestamp).toLocaleString('ru-RU', {
                      timeZone: call.started_at_timezone || effectiveSalonTimeZone,
                      day: '2-digit',
                      month: '2-digit',
                      year: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}{' '}
                    · {formatDurationRu(call.duration_seconds)} · {call.hall_ingestion_channel === 's3_inbox' ? 'S3 hall-inbox/' : 'Ручная загрузка'}
                  </div>
                </div>
                <div className="text-[11px] font-semibold shrink-0 flex items-center gap-2">
                  {call.hall_missing_pair_track && (
                    <span className="text-amber-700" title="Второй трек ПК-рекордера не поступил за отведённое время">
                      второй трек не получен
                    </span>
                  )}
                  {(call.hall_coverage_incomplete || call.hall_coverage?.incompleteShiftCoverage) ? (
                    <span
                      className="text-amber-700"
                      title="Паузы покрытия > 30% длительности записи (только метаданные — не снижает оценку)"
                    >
                      {call.hall_coverage_incomplete_label || 'неполное покрытие смены'}
                    </span>
                  ) : typeof call.hall_coverage_pct === 'number' && call.hall_coverage_pct < 100 ? (
                    <span
                      className="text-slate-500 font-normal tabular-nums"
                      title="Доля записи с распознанной речью"
                    >
                      Покрытие {call.hall_coverage_pct}%
                    </span>
                  ) : null}
                  {call.transcript_incomplete && (
                    <span className="text-amber-700" title="Часть сегментов не расшифрована">
                      Неполная стенограмма
                    </span>
                  )}
                  {call.hall_pair_status === 'waiting_pair' ? (
                    <span className="text-sky-700">Ожидает парный трек</span>
                  ) : call.requires_confirmation ? (
                    <span className="text-amber-700">Требует подтверждения</span>
                  ) : call.status === 'processing' ? (
                    <span className="text-blue-700">{call.transcription_status || 'Обработка'}</span>
                  ) : call.status === 'completed' ? (
                    <span className="text-emerald-700">
                      Готово{call.operator_score !== null && call.operator_score !== undefined ? ` · ${call.operator_score}/10` : ''}
                    </span>
                  ) : (
                    <span className="text-slate-600">{call.transcription_status || call.status}</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
