/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type {
  HallRecord,
  HallSegmentManifest,
  HallSourceKind,
  HallSourceRecord,
} from '../types.js';
import { getHallInboxPrefix } from './hallAudioIngestion.js';
import type { HallRegistryStoreSlice } from './hallRegistry.js';
import { resolveReportTimeZone } from './vkDailyReport.js';

export const HALL_CONTRACT_SCHEMA_VERSION = '1.0';
export const HALL_UNSORTED_SUBFOLDER = '_unsorted';

export const HALL_MANAGED_SUBFOLDERS = [
  'processing',
  'failed',
  'archive',
  '_probe',
  HALL_UNSORTED_SUBFOLDER,
] as const;

export type HallContractViolationReason =
  | 'outside_inbox_prefix'
  | 'directory_placeholder'
  | 'invalid_path_depth'
  | 'invalid_hall_id'
  | 'invalid_date_ymd'
  | 'invalid_source_id'
  | 'invalid_segment_filename'
  | 'invalid_segment_time'
  | 'unknown_hall'
  | 'hall_disabled'
  | 'unknown_source'
  | 'source_disabled'
  | 'missing_manifest'
  | 'orphaned_audio'
  | 'orphaned_manifest'
  | 'invalid_manifest_json'
  | 'invalid_manifest_fields'
  | 'manifest_mismatch'
  | 'manifest_sha256_mismatch'
  | 'manifest_size_mismatch';

export interface ParsedHallSegmentContractKey {
  valid: true;
  kind: 'segment_audio' | 'segment_manifest';
  inboxPrefix: string;
  key: string;
  hallId: string;
  dateYmd: string;
  sourceId: string;
  filename: string;
  stem: string; // seg_HHMMSS_мс
  hours: number;
  minutes: number;
  seconds: number;
  millis: number;
  timeHms: string; // HHMMSS
  millisStr: string; // мс (3 цифры)
  audioKey: string;
  manifestKey: string;
}

export interface HallManagedSubfolderKey {
  valid: false;
  kind: 'managed_subfolder';
  subfolder: string;
  inboxPrefix: string;
  key: string;
}

export interface HallContractViolationKey {
  valid: false;
  kind: 'contract_violation';
  inboxPrefix: string;
  key: string;
  reason: HallContractViolationReason;
  details: string;
  detectedHallId?: string | null;
  detectedSourceId?: string | null;
  detectedDateYmd?: string | null;
}

export type HallContractKeyParseResult =
  | ParsedHallSegmentContractKey
  | HallManagedSubfolderKey
  | HallContractViolationKey;

const SLUG_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const YMD_RE = /^(\d{4})(\d{2})(\d{2})$/;
const SEGMENT_FILE_RE = /^seg_(\d{2})(\d{2})(\d{2})_(\d{3})\.(wav|json)$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

const VALID_SOURCE_KINDS: ReadonlySet<HallSourceKind> = new Set<HallSourceKind>([
  'pc_ffmpeg',
  'android',
  'ios',
  'radio_rx',
  'dictaphone',
  'legacy',
  'other',
]);

export function isValidContractSlug(value: string): boolean {
  if (!value || !SLUG_ID_RE.test(value)) return false;
  return !(HALL_MANAGED_SUBFOLDERS as readonly string[]).includes(value);
}

export function isValidCalendarYmd(ymd: string): boolean {
  const m = YMD_RE.exec(ymd);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Разбирает и строго валидирует S3-ключ по контракту:
 *   hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.wav
 *   hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.json
 */
export function parseHallInboxContractKey(
  rawKey: string,
  inboxPrefixOverride?: string
): HallContractKeyParseResult {
  const inboxPrefix = getHallInboxPrefix(inboxPrefixOverride);
  const key = String(rawKey || '').replace(/^\/+/, '');

  if (!key.startsWith(inboxPrefix)) {
    return {
      valid: false,
      kind: 'contract_violation',
      inboxPrefix,
      key,
      reason: 'outside_inbox_prefix',
      details: `Ключ "${key}" не находится внутри префикса "${inboxPrefix}".`,
    };
  }

  if (key.endsWith('/')) {
    return {
      valid: false,
      kind: 'contract_violation',
      inboxPrefix,
      key,
      reason: 'directory_placeholder',
      details: `Ключ "${key}" является маркером директории.`,
    };
  }

  const relative = key.slice(inboxPrefix.length);
  const parts = relative.split('/').filter((p) => p.length > 0);
  const firstSegment = parts[0] || '';

  if ((HALL_MANAGED_SUBFOLDERS as readonly string[]).includes(firstSegment)) {
    return {
      valid: false,
      kind: 'managed_subfolder',
      subfolder: firstSegment,
      inboxPrefix,
      key,
    };
  }

  const detectedHallId = parts[0] && isValidContractSlug(parts[0]) ? parts[0] : null;
  const detectedDateYmd = parts[1] && isValidCalendarYmd(parts[1]) ? parts[1] : null;
  const detectedSourceId = parts[2] && isValidContractSlug(parts[2]) ? parts[2] : null;

  if (parts.length !== 4 || relative.includes('//')) {
    return {
      valid: false,
      kind: 'contract_violation',
      inboxPrefix,
      key,
      reason: 'invalid_path_depth',
      details: `Ожидается ровно 4 уровня "{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.wav|.json", получено ${parts.length}.`,
      detectedHallId,
      detectedSourceId,
      detectedDateYmd,
    };
  }

  const [hallId, dateYmd, sourceId, filename] = parts;

  if (!isValidContractSlug(hallId)) {
    return {
      valid: false,
      kind: 'contract_violation',
      inboxPrefix,
      key,
      reason: 'invalid_hall_id',
      details: `Недопустимый hall_id "${hallId}": разрешены только [a-z0-9_-], без служебных папок.`,
      detectedHallId: null,
      detectedSourceId,
      detectedDateYmd,
    };
  }

  if (!isValidCalendarYmd(dateYmd)) {
    return {
      valid: false,
      kind: 'contract_violation',
      inboxPrefix,
      key,
      reason: 'invalid_date_ymd',
      details: `Недопустимая дата "${dateYmd}": ожидается календарная дата YYYYMMDD.`,
      detectedHallId: hallId,
      detectedSourceId,
      detectedDateYmd: null,
    };
  }

  if (!isValidContractSlug(sourceId)) {
    return {
      valid: false,
      kind: 'contract_violation',
      inboxPrefix,
      key,
      reason: 'invalid_source_id',
      details: `Недопустимый source_id "${sourceId}": разрешены только [a-z0-9_-].`,
      detectedHallId: hallId,
      detectedSourceId: null,
      detectedDateYmd: dateYmd,
    };
  }

  const fileMatch = SEGMENT_FILE_RE.exec(filename);
  if (!fileMatch) {
    return {
      valid: false,
      kind: 'contract_violation',
      inboxPrefix,
      key,
      reason: 'invalid_segment_filename',
      details: `Имя файла "${filename}" не соответствует шаблону seg_{HHMMSS}_{мс}.wav или seg_{HHMMSS}_{мс}.json.`,
      detectedHallId: hallId,
      detectedSourceId: sourceId,
      detectedDateYmd: dateYmd,
    };
  }

  const hours = Number(fileMatch[1]);
  const minutes = Number(fileMatch[2]);
  const seconds = Number(fileMatch[3]);
  const millis = Number(fileMatch[4]);
  const ext = fileMatch[5] as 'wav' | 'json';

  if (hours > 23 || minutes > 59 || seconds > 59 || millis > 999) {
    return {
      valid: false,
      kind: 'contract_violation',
      inboxPrefix,
      key,
      reason: 'invalid_segment_time',
      details: `Некорректное время сегмента в имени файла "${filename}".`,
      detectedHallId: hallId,
      detectedSourceId: sourceId,
      detectedDateYmd: dateYmd,
    };
  }

  const timeHms = `${fileMatch[1]}${fileMatch[2]}${fileMatch[3]}`;
  const millisStr = fileMatch[4];
  const stem = `seg_${timeHms}_${millisStr}`;
  const baseDir = `${inboxPrefix}${hallId}/${dateYmd}/${sourceId}`;

  return {
    valid: true,
    kind: ext === 'wav' ? 'segment_audio' : 'segment_manifest',
    inboxPrefix,
    key,
    hallId,
    dateYmd,
    sourceId,
    filename,
    stem,
    hours,
    minutes,
    seconds,
    millis,
    timeHms,
    millisStr,
    audioKey: `${baseDir}/${stem}.wav`,
    manifestKey: `${baseDir}/${stem}.json`,
  };
}

function formatYmdHmsInTimeZone(
  dateObj: Date,
  timeZone: string
): { dateYmd: string; timeHms: string } {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(dateObj);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const rawHour = get('hour');
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = get('minute');
  const second = get('second');
  return {
    dateYmd: `${year}${month}${day}`,
    timeHms: `${hour}${minute}${second}`,
  };
}

/**
 * Формирует контрактную пару S3-ключей:
 *   hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.wav
 *   hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.json
 */
export function buildHallContractSegmentKeys(params: {
  hallId: string;
  sourceId: string;
  startedAt: string | Date;
  timeZone?: string;
  inboxPrefix?: string;
}): {
  audioKey: string;
  manifestKey: string;
  dateYmd: string;
  stem: string;
} {
  const hallId = String(params.hallId || '').trim();
  const sourceId = String(params.sourceId || '').trim();
  if (!isValidContractSlug(hallId)) {
    throw new Error(`Недопустимый hall_id для S3-контракта: "${params.hallId}"`);
  }
  if (!isValidContractSlug(sourceId)) {
    throw new Error(`Недопустимый source_id для S3-контракта: "${params.sourceId}"`);
  }

  const dateObj = params.startedAt instanceof Date ? params.startedAt : new Date(params.startedAt);
  if (!Number.isFinite(dateObj.getTime())) {
    throw new Error(`Некорректная дата startedAt для S3-контракта: "${params.startedAt}"`);
  }

  const tz = resolveReportTimeZone(params.timeZone);
  const { dateYmd, timeHms } = formatYmdHmsInTimeZone(dateObj, tz);
  const millisStr = String(dateObj.getUTCMilliseconds()).padStart(3, '0');
  const stem = `seg_${timeHms}_${millisStr}`;
  const inboxPrefix = getHallInboxPrefix(params.inboxPrefix);
  const baseDir = `${inboxPrefix}${hallId}/${dateYmd}/${sourceId}`;

  return {
    audioKey: `${baseDir}/${stem}.wav`,
    manifestKey: `${baseDir}/${stem}.json`,
    dateYmd,
    stem,
  };
}

/**
 * Формирует путь в `hall-inbox/_unsorted/` с сохранением даты, причины и уникального штампа,
 * чтобы оригинальные файлы никогда не затирали друг друга.
 */
export function buildHallUnsortedKey(params: {
  originalKey: string;
  reason: HallContractViolationReason | string;
  inboxPrefix?: string;
  now?: Date;
}): string {
  const inboxPrefix = getHallInboxPrefix(params.inboxPrefix);
  const now = params.now || new Date();
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, '');
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const safeReason = String(params.reason || 'invalid_contract')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'invalid_contract';
  const rel = String(params.originalKey || '').startsWith(inboxPrefix)
    ? String(params.originalKey).slice(inboxPrefix.length)
    : String(params.originalKey || '');
  const safeName = (path.basename(rel) || 'unknown.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${inboxPrefix}${HALL_UNSORTED_SUBFOLDER}/${ymd}/${safeReason}/${stamp}_${safeName}`;
}

export interface HallManifestValidationSuccess {
  valid: true;
  manifest: HallSegmentManifest;
}

export interface HallManifestValidationFailure {
  valid: false;
  reason:
    | 'invalid_manifest_json'
    | 'invalid_manifest_fields'
    | 'manifest_mismatch'
    | 'manifest_sha256_mismatch'
    | 'manifest_size_mismatch';
  errors: string[];
}

export type HallManifestValidationResult =
  | HallManifestValidationSuccess
  | HallManifestValidationFailure;

/**
 * Строгая валидация парного JSON-манифеста `seg_{HHMMSS}_{мс}.json`.
 */
export function validateHallSegmentManifest(
  input: Buffer | string | Record<string, unknown>,
  expected: {
    hallId?: string;
    sourceId?: string;
    actualSha256?: string;
    actualSizeBytes?: number;
  } = {}
): HallManifestValidationResult {
  let rawObj: Record<string, unknown>;

  if (Buffer.isBuffer(input)) {
    try {
      rawObj = JSON.parse(input.toString('utf-8'));
    } catch (err: any) {
      return {
        valid: false,
        reason: 'invalid_manifest_json',
        errors: [`Невалидный JSON манифеста: ${err?.message || 'parse error'}`],
      };
    }
  } else if (typeof input === 'string') {
    try {
      rawObj = JSON.parse(input);
    } catch (err: any) {
      return {
        valid: false,
        reason: 'invalid_manifest_json',
        errors: [`Невалидный JSON манифеста: ${err?.message || 'parse error'}`],
      };
    }
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    rawObj = input;
  } else {
    return {
      valid: false,
      reason: 'invalid_manifest_json',
      errors: ['Манифест должен быть JSON-объектом.'],
    };
  }

  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    return {
      valid: false,
      reason: 'invalid_manifest_json',
      errors: ['Манифест должен быть JSON-объектом.'],
    };
  }

  const fieldErrors: string[] = [];
  const mismatchErrors: string[] = [];

  const schemaVersionRaw = rawObj.schema_version ?? rawObj.version ?? HALL_CONTRACT_SCHEMA_VERSION;
  const schemaVersion = String(schemaVersionRaw).trim();
  if (schemaVersion !== '1' && schemaVersion !== '1.0') {
    fieldErrors.push(`Неподдерживаемая schema_version "${schemaVersion}" (ожидается "1.0").`);
  }

  const hallId = typeof rawObj.hall_id === 'string' ? rawObj.hall_id.trim() : '';
  if (!isValidContractSlug(hallId)) {
    fieldErrors.push('Поле hall_id обязательно и должно быть валидным slug.');
  } else if (expected.hallId && hallId !== expected.hallId) {
    mismatchErrors.push(
      `hall_id в манифесте ("${hallId}") не совпадает с путём S3 ("${expected.hallId}").`
    );
  }

  const sourceId = typeof rawObj.source_id === 'string' ? rawObj.source_id.trim() : '';
  if (!isValidContractSlug(sourceId)) {
    fieldErrors.push('Поле source_id обязательно и должно быть валидным slug.');
  } else if (expected.sourceId && sourceId !== expected.sourceId) {
    mismatchErrors.push(
      `source_id в манифесте ("${sourceId}") не совпадает с путём S3 ("${expected.sourceId}").`
    );
  }

  const startedAt = typeof rawObj.started_at === 'string' ? rawObj.started_at.trim() : '';
  if (!startedAt || !Number.isFinite(Date.parse(startedAt))) {
    fieldErrors.push('Поле started_at обязательно и должно быть валидной датой ISO-8601.');
  }

  const durationSec = Number(rawObj.duration_sec);
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > 86400) {
    fieldErrors.push('Поле duration_sec обязательно и должно быть числом в диапазоне (0, 86400].');
  }

  let sampleRate: number | undefined;
  if (rawObj.sample_rate !== undefined && rawObj.sample_rate !== null) {
    const sr = Number(rawObj.sample_rate);
    if (!Number.isFinite(sr) || sr < 8000 || sr > 192000) {
      fieldErrors.push('Поле sample_rate должно быть в диапазоне 8000..192000.');
    } else {
      sampleRate = sr;
    }
  }

  let channels: number | undefined;
  if (rawObj.channels !== undefined && rawObj.channels !== null) {
    const ch = Number(rawObj.channels);
    if (!Number.isInteger(ch) || ch < 1 || ch > 8) {
      fieldErrors.push('Поле channels должно быть целым числом от 1 до 8.');
    } else {
      channels = ch;
    }
  }

  let sha256: string | undefined;
  if (rawObj.sha256 !== undefined && rawObj.sha256 !== null && rawObj.sha256 !== '') {
    const hashStr = String(rawObj.sha256).trim().toLowerCase();
    if (!SHA256_HEX_RE.test(hashStr)) {
      fieldErrors.push('Поле sha256 должно быть 64-символьной hex-строкой.');
    } else {
      sha256 = hashStr;
      if (
        expected.actualSha256 &&
        hashStr !== String(expected.actualSha256).trim().toLowerCase()
      ) {
        return {
          valid: false,
          reason: 'manifest_sha256_mismatch',
          errors: [
            `Контрольная сумма sha256 в манифесте (${hashStr}) не совпадает с аудиофайлом (${expected.actualSha256}).`,
          ],
        };
      }
    }
  }

  let sizeBytes: number | undefined;
  if (rawObj.size_bytes !== undefined && rawObj.size_bytes !== null) {
    const sb = Number(rawObj.size_bytes);
    if (!Number.isInteger(sb) || sb < 0) {
      fieldErrors.push('Поле size_bytes должно быть неотрицательным целым числом.');
    } else {
      sizeBytes = sb;
      if (
        expected.actualSizeBytes !== undefined &&
        sb !== expected.actualSizeBytes
      ) {
        return {
          valid: false,
          reason: 'manifest_size_mismatch',
          errors: [
            `Размер size_bytes в манифесте (${sb}) не совпадает с фактическим (${expected.actualSizeBytes}).`,
          ],
        };
      }
    }
  }

  let sourceKind: HallSourceKind | undefined;
  if (rawObj.source_kind !== undefined && rawObj.source_kind !== null && rawObj.source_kind !== '') {
    const rawSk = String(rawObj.source_kind).trim().toLowerCase();
    const mappedSk = (
      rawSk === 'phone_android' || rawSk === 'android_phone' || rawSk === 'mobile_android'
        ? 'android'
        : rawSk === 'phone_ios' || rawSk === 'ios_phone' || rawSk === 'mobile_ios'
          ? 'ios'
          : rawSk
    ) as HallSourceKind;
    if (!VALID_SOURCE_KINDS.has(mappedSk)) {
      fieldErrors.push(`Неизвестное значение source_kind: "${String(rawObj.source_kind).trim()}".`);
    } else {
      sourceKind = mappedSk;
    }
  }

  let clientMeta: Record<string, string> | undefined;
  if (rawObj.client_meta !== undefined && rawObj.client_meta !== null) {
    if (typeof rawObj.client_meta !== 'object' || Array.isArray(rawObj.client_meta)) {
      fieldErrors.push('Поле client_meta должно быть словарём ключ-значение.');
    } else {
      clientMeta = {};
      for (const [k, v] of Object.entries(rawObj.client_meta as Record<string, unknown>)) {
        if (v === undefined || v === null) continue;
        if (k === 'source' && typeof v === 'object' && !Array.isArray(v)) {
          for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) {
            if (sv !== undefined && sv !== null && typeof sv !== 'object') {
              clientMeta[`source.${String(sk).slice(0, 48)}`] = String(sv).slice(0, 500);
            }
          }
          continue;
        }
        if (typeof v !== 'object') {
          clientMeta[String(k).slice(0, 64)] = String(v).slice(0, 500);
        }
      }
    }
  }

  if (mismatchErrors.length > 0) {
    return {
      valid: false,
      reason: 'manifest_mismatch',
      errors: mismatchErrors,
    };
  }

  if (fieldErrors.length > 0) {
    return {
      valid: false,
      reason: 'invalid_manifest_fields',
      errors: fieldErrors,
    };
  }

  const manifest: HallSegmentManifest = {
    schema_version: schemaVersion,
    hall_id: hallId,
    source_id: sourceId,
    started_at: startedAt,
    duration_sec: durationSec,
    ...(sampleRate !== undefined ? { sample_rate: sampleRate } : {}),
    ...(channels !== undefined ? { channels } : {}),
    format: typeof rawObj.format === 'string' && rawObj.format.trim() ? rawObj.format.trim() : 'wav',
    ...(sha256 ? { sha256 } : {}),
    ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
    ...(sourceKind ? { source_kind: sourceKind } : {}),
    ...(typeof rawObj.normalized === 'boolean' ? { normalized: rawObj.normalized } : {}),
    ...(clientMeta ? { client_meta: clientMeta } : {}),
    ...(typeof rawObj.created_at === 'string' ? { created_at: rawObj.created_at } : {}),
  };

  return {
    valid: true,
    manifest,
  };
}

export function buildHallSegmentManifest(params: {
  hallId: string;
  sourceId: string;
  startedAt: string;
  durationSec: number;
  sampleRate?: number;
  channels?: number;
  sha256?: string;
  sizeBytes?: number;
  sourceKind?: HallSourceKind;
  normalized?: boolean;
  clientMeta?: Record<string, string>;
}): HallSegmentManifest {
  return {
    schema_version: HALL_CONTRACT_SCHEMA_VERSION,
    hall_id: params.hallId,
    source_id: params.sourceId,
    started_at: params.startedAt,
    duration_sec: Number(params.durationSec),
    ...(params.sampleRate !== undefined ? { sample_rate: params.sampleRate } : {}),
    ...(params.channels !== undefined ? { channels: params.channels } : {}),
    format: 'wav',
    ...(params.sha256 ? { sha256: params.sha256 } : {}),
    ...(params.sizeBytes !== undefined ? { size_bytes: params.sizeBytes } : {}),
    ...(params.sourceKind ? { source_kind: params.sourceKind } : {}),
    ...(params.normalized !== undefined ? { normalized: params.normalized } : {}),
    ...(params.clientMeta ? { client_meta: params.clientMeta } : {}),
    created_at: new Date().toISOString(),
  };
}

export interface HallRegistryContractValidationResult {
  valid: boolean;
  reason?: 'unknown_hall' | 'hall_disabled' | 'unknown_source' | 'source_disabled';
  details?: string;
  hall?: HallRecord;
  source?: HallSourceRecord;
}

/**
 * Проверяет наличие и активность hall_id и source_id в реестре зального модуля (AppDatabase).
 * При нарушении возвращает причину для отправки в `hall-inbox/_unsorted/`.
 */
export function validateHallContractAgainstRegistry(
  parsed: Pick<ParsedHallSegmentContractKey, 'hallId' | 'sourceId'>,
  db: HallRegistryStoreSlice,
  options: { allowUnregisteredSource?: boolean } = {}
): HallRegistryContractValidationResult {
  const halls = Array.isArray(db.halls) ? db.halls : [];
  const sources = Array.isArray(db.hallSources) ? db.hallSources : [];

  const hall = halls.find((h) => h.id === parsed.hallId);
  if (!hall) {
    return {
      valid: false,
      reason: 'unknown_hall',
      details: `Зал "${parsed.hallId}" не найден в реестре залов.`,
    };
  }
  if (!hall.enabled) {
    return {
      valid: false,
      reason: 'hall_disabled',
      details: `Зал "${parsed.hallId}" отключён в админ-панели.`,
      hall,
    };
  }

  const source = sources.find((s) => s.id === parsed.sourceId && s.hall_id === parsed.hallId);
  if (!source) {
    if (options.allowUnregisteredSource && hall.auto_register_sources) {
      return {
        valid: true,
        hall,
      };
    }
    return {
      valid: false,
      reason: 'unknown_source',
      details: `Источник "${parsed.sourceId}" не зарегистрирован в зале "${parsed.hallId}".`,
      hall,
    };
  }
  if (!source.enabled) {
    return {
      valid: false,
      reason: 'source_disabled',
      details: `Источник "${parsed.sourceId}" в зале "${parsed.hallId}" отключён.`,
      hall,
      source,
    };
  }

  return {
    valid: true,
    hall,
    source,
  };
}
