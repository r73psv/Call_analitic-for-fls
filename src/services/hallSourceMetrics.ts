/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HallSourceKind } from '../types.js';

/**
 * Версия единой нормализованной схемы метрик источников ingest.
 *
 * Гарантии:
 * 1. Одинаковые обязательные поля для ПК (донглы / радио-RX) и телефона (Android / iOS):
 *    `schema_version`, `client_version`, `state`, `clock_offset_ms`, `clock_synced`,
 *    `queue_pending`, `vad_enabled`, `vad_silence_skipped`, `last_reported_at`.
 * 2. Все различия конкретных типов источников вынесены в отдельное поле `source`
 *    (`category`, `kind`, `platform`, опциональные ПК-поля и телефонные поля, `extra`).
 * 3. Чистая функция без Node-зависимостей — никогда не падает при отсутствии,
 *    `null`, `undefined` или некорректных значениях полей любого типа источника.
 */

export const HALL_SOURCE_METRICS_SCHEMA_VERSION = '1.0' as const;

export type HallSourceCategory = 'pc_dongle' | 'phone' | 'other';

export interface HallSourceSpecificMetrics {
  /** Крупная ветка гибридной схемы: ПК с донглами, телефон или прочее */
  category: HallSourceCategory;
  /** Канонический тип источника (pc_ffmpeg | radio_rx | android | ios | ...) */
  kind: HallSourceKind;
  /** Платформа клиента: windows | android | ios | unknown */
  platform: string;
  /** Поля ПК-ветки (null на телефоне) */
  host: string | null;
  audio_device: string | null;
  capture_backend: string | null;
  autostart_task: string | null;
  /** Поля мобильной ветки (null на ПК) */
  device_model: string | null;
  android_sdk: number | null;
  audio_focus_policy: string | null;
  boot_recovery: string | null;
  /** Прочие платформенные поля (словарь безопасных строк) */
  extra: Record<string, string>;
}

export interface HallNormalizedSourceMetrics {
  schema_version: typeof HALL_SOURCE_METRICS_SCHEMA_VERSION;
  client_version: string;
  state: string;
  clock_offset_ms: number | null;
  clock_synced: boolean;
  queue_pending: number;
  vad_enabled: boolean | null;
  vad_silence_skipped: number;
  last_reported_at: string | null;
  source: HallSourceSpecificMetrics;
}

const KNOWN_TOP_LEVEL_KEYS = new Set([
  'schema_version',
  'metrics_schema_version',
  'client_version',
  'state',
  'clock_offset_ms',
  'clock_synced',
  'queue_pending',
  'queue_depth',
  'vad_enabled',
  'vad_silence_skipped',
  'vad_speech_sec',
  'vad_peak_rms',
  'vad_noise_floor_rms',
  'vad_close_reason',
  'last_reported_at',
  'source',
]);

const KNOWN_SOURCE_KEYS = new Set([
  'category',
  'kind',
  'source_kind',
  'platform',
  'host',
  'hostname',
  'computer_name',
  'audio_device',
  'capture_backend',
  'autostart_task',
  'device_model',
  'android_sdk',
  'audio_focus_policy',
  'boot_recovery',
]);

export function resolveHallSourceCategory(kind?: HallSourceKind | string | null): HallSourceCategory {
  const normalized = String(kind || '').trim().toLowerCase();
  if (normalized === 'pc_ffmpeg' || normalized === 'radio_rx') return 'pc_dongle';
  if (
    normalized === 'android' ||
    normalized === 'ios' ||
    normalized === 'phone_android' ||
    normalized === 'phone_ios'
  ) {
    return 'phone';
  }
  return 'other';
}

function resolveDefaultPlatform(kind: HallSourceKind): string {
  if (kind === 'pc_ffmpeg' || kind === 'radio_rx') return 'windows';
  if (kind === 'android') return 'android';
  if (kind === 'ios') return 'ios';
  return 'unknown';
}

function asTrimmedString(value: unknown, maxLen = 200): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object') return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function parseOptionalInt(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.round(num);
}

function parseNonNegativeInt(value: unknown, fallback = 0): number {
  const n = parseOptionalInt(value);
  if (n === null || n < 0) return fallback;
  return n;
}

function parseOptionalBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === 'string') {
    const low = value.trim().toLowerCase();
    if (low === 'true' || low === '1' || low === 'yes') return true;
    if (low === 'false' || low === '0' || low === 'no') return false;
  }
  return null;
}

function parseMaybeJsonObject(value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Безопасная санитизация входящего `device_meta` (из JSON-тела или multipart-поля).
 * Поддерживает как плоский словарь `Record<string, string>`, так и вложенный объект `source: { ... }`,
 * предотвращая потерю данных или сериализацию в `[object Object]`.
 */
export function sanitizeIncomingDeviceMeta(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    obj = parseMaybeJsonObject(raw);
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return undefined;

  const out: Record<string, unknown> = {};
  const entries = Object.entries(obj).slice(0, 40);
  for (const [k, v] of entries) {
    if (v === undefined || v === null) continue;
    const cleanKey = String(k).trim().slice(0, 64);
    if (!cleanKey) continue;

    if (cleanKey === 'source' && typeof v === 'object' && !Array.isArray(v)) {
      const cleanSource: Record<string, string | number | boolean> = {};
      for (const [sk, sv] of Object.entries(v as Record<string, unknown>).slice(0, 24)) {
        if (sv === undefined || sv === null || typeof sv === 'object') continue;
        const cleanSk = String(sk).trim().slice(0, 64);
        if (!cleanSk) continue;
        if (typeof sv === 'number' && Number.isFinite(sv)) {
          cleanSource[cleanSk] = sv;
        } else if (typeof sv === 'boolean') {
          cleanSource[cleanSk] = sv;
        } else {
          cleanSource[cleanSk] = String(sv).trim().slice(0, 500);
        }
      }
      out.source = cleanSource;
      continue;
    }

    if (typeof v === 'object') continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[cleanKey] = v;
    } else if (typeof v === 'boolean') {
      out[cleanKey] = v;
    } else {
      out[cleanKey] = String(v).trim().slice(0, 500);
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Объединяет предыдущий плоский `device_meta` с входящими (возможно вложенными) метриками,
 * сохраняя обратную совместимость `Record<string, string>` в хранилище и API.
 * Вложенное поле `source` разворачивается с префиксом `source.<key>` и хранится безопасно.
 */
export function mergeSourceDeviceMeta(
  prev?: Record<string, string> | null,
  incoming?: Record<string, unknown> | null
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (prev && typeof prev === 'object') {
    for (const [k, v] of Object.entries(prev)) {
      if (v !== undefined && v !== null) {
        merged[String(k).slice(0, 64)] = String(v).slice(0, 500);
      }
    }
  }
  if (!incoming || typeof incoming !== 'object') {
    return merged;
  }

  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined || v === null) continue;
    const cleanKey = String(k).trim().slice(0, 64);
    if (!cleanKey) continue;

    if (cleanKey === 'source' && typeof v === 'object' && !Array.isArray(v)) {
      for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) {
        if (sv === undefined || sv === null || typeof sv === 'object') continue;
        const cleanSk = String(sk).trim().slice(0, 48);
        if (!cleanSk) continue;
        merged[`source.${cleanSk}`] = String(sv).trim().slice(0, 500);
      }
      continue;
    }

    if (typeof v === 'object') continue;
    merged[cleanKey] = String(v).trim().slice(0, 500);
  }

  return merged;
}

/**
 * Нормализует сырые/устаревшие/структурированные метрики любого источника
 * к единой схеме ingest (`HallNormalizedSourceMetrics`).
 * Никогда не выбрасывает исключений при отсутствии полей одного из типов источников.
 */
export function normalizeHallSourceMetrics(params: {
  kind?: HallSourceKind | string | null;
  deviceMeta?: unknown;
  lastSeenAt?: string | null;
  reportedAt?: string | null;
}): HallNormalizedSourceMetrics {
  const rawKind = String(params.kind || 'other').trim().toLowerCase();
  const kind: HallSourceKind =
    rawKind === 'pc_ffmpeg' ||
    rawKind === 'android' ||
    rawKind === 'ios' ||
    rawKind === 'radio_rx' ||
    rawKind === 'dictaphone' ||
    rawKind === 'legacy' ||
    rawKind === 'other'
      ? (rawKind as HallSourceKind)
      : rawKind === 'phone_android'
        ? 'android'
        : rawKind === 'phone_ios'
          ? 'ios'
          : 'other';

  const rawObj = parseMaybeJsonObject(params.deviceMeta) || {};
  const nestedSource = parseMaybeJsonObject(rawObj.source) || {};

  // Собираем плоский словарь source-полей из nested `source`, префикса `source.*` и legacy-ключей
  const sourceFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawObj)) {
    if (k.startsWith('source.') && k.length > 7) {
      sourceFields[k.slice(7)] = v;
    }
  }
  for (const [k, v] of Object.entries(nestedSource)) {
    sourceFields[k] = v;
  }

  const pickSource = (...keys: string[]): unknown => {
    for (const k of keys) {
      if (sourceFields[k] !== undefined && sourceFields[k] !== null && sourceFields[k] !== '') {
        return sourceFields[k];
      }
      if (rawObj[k] !== undefined && rawObj[k] !== null && rawObj[k] !== '') {
        return rawObj[k];
      }
    }
    return undefined;
  };

  const clockOffsetMs = parseOptionalInt(rawObj.clock_offset_ms);
  const explicitClockSynced = parseOptionalBoolean(rawObj.clock_synced);
  const clockSynced =
    explicitClockSynced !== null ? explicitClockSynced : clockOffsetMs !== null;

  const queuePending = parseNonNegativeInt(
    rawObj.queue_pending !== undefined ? rawObj.queue_pending : rawObj.queue_depth,
    0
  );
  const vadEnabled = parseOptionalBoolean(rawObj.vad_enabled);
  const vadSilenceSkipped = parseNonNegativeInt(rawObj.vad_silence_skipped, 0);

  const clientVersion = asTrimmedString(rawObj.client_version, 64) || 'unknown';
  const state = asTrimmedString(rawObj.state, 64) || 'unknown';

  const rawReportedAt =
    asTrimmedString(rawObj.last_reported_at, 64) ||
    asTrimmedString(params.reportedAt, 64) ||
    asTrimmedString(params.lastSeenAt, 64);

  const category = resolveHallSourceCategory(kind);
  const platform =
    asTrimmedString(pickSource('platform'), 32)?.toLowerCase() || resolveDefaultPlatform(kind);

  const host = asTrimmedString(pickSource('host', 'hostname', 'computer_name'), 128);
  const audioDevice = asTrimmedString(pickSource('audio_device'), 200);
  const captureBackend = asTrimmedString(pickSource('capture_backend'), 32);
  const autostartTask = asTrimmedString(pickSource('autostart_task'), 128);

  const deviceModel = asTrimmedString(pickSource('device_model'), 128);
  const androidSdk = parseOptionalInt(pickSource('android_sdk'));
  const audioFocusPolicy = asTrimmedString(pickSource('audio_focus_policy'), 64);
  const bootRecovery = asTrimmedString(pickSource('boot_recovery'), 64);

  // Собираем остальные безопасные дополнительные поля в source.extra
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceFields)) {
    if (KNOWN_SOURCE_KEYS.has(k) || k === 'extra') continue;
    const str = asTrimmedString(v, 200);
    if (str !== null) extra[k.slice(0, 64)] = str;
  }
  const nestedExtra = parseMaybeJsonObject(sourceFields.extra);
  if (nestedExtra) {
    for (const [k, v] of Object.entries(nestedExtra)) {
      const str = asTrimmedString(v, 200);
      if (str !== null) extra[k.slice(0, 64)] = str;
    }
  }
  for (const [k, v] of Object.entries(rawObj)) {
    if (k.startsWith('source.') || KNOWN_TOP_LEVEL_KEYS.has(k) || KNOWN_SOURCE_KEYS.has(k)) {
      continue;
    }
    const str = asTrimmedString(v, 200);
    if (str !== null) extra[k.slice(0, 64)] = str;
  }

  return {
    schema_version: HALL_SOURCE_METRICS_SCHEMA_VERSION,
    client_version: clientVersion,
    state,
    clock_offset_ms: clockOffsetMs,
    clock_synced: clockSynced,
    queue_pending: queuePending,
    vad_enabled: vadEnabled,
    vad_silence_skipped: vadSilenceSkipped,
    last_reported_at: rawReportedAt,
    source: {
      category,
      kind,
      platform,
      host,
      audio_device: audioDevice,
      capture_backend: captureBackend,
      autostart_task: autostartTask,
      device_model: deviceModel,
      android_sdk: androidSdk,
      audio_focus_policy: audioFocusPolicy,
      boot_recovery: bootRecovery,
      extra,
    },
  };
}
