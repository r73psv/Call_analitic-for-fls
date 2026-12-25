/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  HallDailyStatsRecord,
  HallS3VersionCleanupLastRun,
  HallS3VersioningMode,
  HallSourceKind,
  HallSourceRecord,
  HallUnsortedRecord,
  HallUnsortedStatus,
} from '../../../types.js';
import type {
  HallMonitoringSummary,
  HallNormalizedSourceMetrics,
  HallSourceMonitorSnapshot,
  HallSourceMonitorStatus,
} from '../../../services/hallMonitoring.js';

export type HallAdminSubTab = 'halls' | 'sources' | 'unsorted' | 'settings';

export interface AdminHallItem {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  heartbeat_timeout_minutes: number;
  auto_register_sources: boolean;
  ingest_token_hint?: string;
  ingest_token_updated_at?: string;
  has_token: boolean;
  is_seeded?: boolean;
  created_at: string;
  updated_at: string;
  sources: AdminHallSourceItem[];
  monitoring: HallMonitoringSummary;
}

export interface AdminHallSourceItem extends HallSourceRecord {
  hall_name?: string;
  monitor: HallSourceMonitorSnapshot;
  metrics?: HallNormalizedSourceMetrics;
}

export interface AdminHallUnsortedItem extends HallUnsortedRecord {
  date_ymd?: string | null;
}

export interface AdminHallContractSettings {
  hallStrictContractEnabled: boolean;
  hallStrictContractEnvForced: boolean;
  hallOrphanGraceMs: number;
  hallIngestMaxSegmentMb: number;
  inboxPrefix: string;
  pendingUnsortedCount?: number;
  hallVadEnabled?: boolean;
  hallVadMinRms?: number;
  hallVadAdaptiveMarginDb?: number;
  hallVadSilenceStopSec?: number;
  hallVadPreRollMs?: number;
  hallVadMaxSegmentSec?: number;
  hallVadMinSegmentSec?: number;
  hallDialogueWindowEnabled?: boolean;
  hallDialogueWindowMaxMin?: number;
  hallDialogueWindowMaxChars?: number;
  hallDialogueGapSplitSec?: number;
  hallDialogueMinWindowSec?: number;
  hallS3VersioningMode?: HallS3VersioningMode;
  hallS3VersioningModeEnvForced?: boolean;
  hallS3VersionCleanupEnabled?: boolean;
  hallS3VersionRetentionHours?: number;
  hallS3VersionCleanupIntervalHours?: number;
  hallS3VersionCleanupLastRun?: HallS3VersionCleanupLastRun | null;
}

export interface AdminHallsResponse {
  ok: boolean;
  generatedAt: string;
  halls: AdminHallItem[];
  summary: HallMonitoringSummary;
  settings: AdminHallContractSettings;
}

export interface AdminHallSourcesResponse {
  ok: boolean;
  generatedAt: string;
  total: number;
  sources: AdminHallSourceItem[];
  summary: HallMonitoringSummary;
}

export interface AdminHallUnsortedResponse {
  ok: boolean;
  total: number;
  items: AdminHallUnsortedItem[];
  countsByStatus: Record<HallUnsortedStatus, number>;
  availableReasons: string[];
  availableHalls: string[];
}

export interface AdminHallSettingsResponse {
  ok: boolean;
  settings: AdminHallContractSettings;
  monitoringSummary: HallMonitoringSummary;
  pendingUnsortedCount: number;
  recentSegmentsCount: number;
  dailyStats: HallDailyStatsRecord[];
}

export interface OneTimeHallTokenPayload {
  hallId: string;
  hallName: string;
  plainToken: string;
  tokenHint?: string;
  mode: 'created' | 'rotated';
}

export const SOURCE_KIND_LABELS: Record<HallSourceKind, string> = {
  pc_ffmpeg: 'ПК (ffmpeg)',
  android: 'Android',
  ios: 'iOS',
  radio_rx: 'Радио-приёмник',
  dictaphone: 'Диктофон',
  legacy: 'Legacy',
  other: 'Другое',
};

export const SOURCE_KIND_OPTIONS: Array<{ value: HallSourceKind; label: string }> = [
  { value: 'pc_ffmpeg', label: 'ПК (ffmpeg)' },
  { value: 'android', label: 'Android' },
  { value: 'ios', label: 'iOS' },
  { value: 'radio_rx', label: 'Радио-приёмник' },
  { value: 'dictaphone', label: 'Диктофон' },
  { value: 'legacy', label: 'Legacy' },
  { value: 'other', label: 'Другое' },
];

export const UNSORTED_REASON_LABELS: Record<string, string> = {
  unknown_hall: 'Неизвестный зал',
  hall_disabled: 'Зал отключён',
  unknown_source: 'Неизвестный источник (саморегистрация выкл.)',
  source_disabled: 'Источник отключён',
  missing_manifest: 'Отсутствует манифест .json',
  orphaned_audio: 'Аудио без парного .json (сирота)',
  orphaned_manifest: 'Манифест .json без аудио (сирота)',
  invalid_manifest_json: 'Повреждённый JSON манифеста',
  invalid_manifest_fields: 'Некорректные поля манифеста',
  manifest_mismatch: 'Несоответствие пути и манифеста',
  manifest_sha256_mismatch: 'Не совпала контрольная сумма SHA-256',
  manifest_size_mismatch: 'Не совпал размер файла',
  invalid_path_depth: 'Неверная глубина пути S3',
  invalid_hall_id: 'Некорректный hall_id в пути',
  invalid_date_ymd: 'Некорректная дата YYYYMMDD в пути',
  invalid_source_id: 'Некорректный source_id в пути',
  invalid_segment_filename: 'Неверное имя файла сегмента',
  invalid_segment_time: 'Некорректное время в имени сегмента',
  foreign_object: 'Чужеродный файл',
  legacy_format_deprecated: 'Устаревший формат (строгий режим)',
  duplicate_conflict: 'Конфликт дубликата',
};

export const UNSORTED_STATUS_LABELS: Record<HallUnsortedStatus, string> = {
  pending: 'Ожидает разбора',
  reassigned: 'Переназначен',
  ignored: 'Проигнорирован',
  deleted: 'Удалён',
};

export function getUnsortedReasonLabel(reason: string): string {
  return UNSORTED_REASON_LABELS[reason] || reason;
}

export function formatDateTimeRu(iso?: string | null): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatBytesRu(bytes?: number | null): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
}

export function formatMonitorStatusText(monitor: HallSourceMonitorSnapshot): {
  primary: string;
  secondary: string;
  toneClass: string;
} {
  const status: HallSourceMonitorStatus = monitor.status;
  if (status === 'online') {
    const mins = monitor.silentMinutes ?? 0;
    return {
      primary: 'В сети',
      secondary: mins === 0 ? 'менее 1 мин назад' : `${mins} мин назад`,
      toneClass: 'text-emerald-700',
    };
  }
  if (status === 'silent') {
    const mins = monitor.silentMinutes ?? monitor.timeoutMinutes;
    return {
      primary: `Молчит ${mins} мин`,
      secondary: `порог ${monitor.timeoutMinutes} мин`,
      toneClass: 'text-red-700 font-semibold',
    };
  }
  if (status === 'never_seen') {
    return {
      primary: 'Не выходил на связь',
      secondary: `порог ${monitor.timeoutMinutes} мин`,
      toneClass: 'text-slate-600',
    };
  }
  return {
    primary: monitor.label || 'Отключён',
    secondary: 'мониторинг приостановлен',
    toneClass: 'text-slate-400',
  };
}

export function isAssignableAudioKey(s3Key: string): boolean {
  const lower = String(s3Key || '').toLowerCase();
  return (
    lower.endsWith('.wav') ||
    lower.endsWith('.mp3') ||
    lower.endsWith('.m4a') ||
    lower.endsWith('.ogg') ||
    lower.endsWith('.flac') ||
    lower.endsWith('.aac')
  );
}

export function buildAdminHeaders(
  authToken?: string | null,
  withJson = false
): Record<string, string> {
  const headers: Record<string, string> = {
    'x-user-role': 'admin',
  };
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }
  if (withJson) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}
