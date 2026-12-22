/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type {
  HallAudioSource,
  HallDailyStatsRecord,
  HallRecord,
  HallSegmentStatus,
  HallSegmentSummary,
  HallSourceKind,
  HallSourceRecord,
  HallUnsortedRecord,
  HallPendingDialogueWindow,
} from '../types.js';
export {
  getHallSourceMonitorStatus,
  summarizeHallMonitoring,
  type HallMonitoringSummary,
  type HallSourceMonitorSnapshot,
  type HallSourceMonitorStatus,
} from './hallMonitoring.js';

/**
 * Стартовый сидинг залов согласно текущей конфигурации заказчика (hall1…hall5).
 * Список динамический — не является константой; залы можно добавлять, изменять и отключать в админ-панели.
 */
export const DEFAULT_SEEDED_HALL_IDS = ['hall1', 'hall2', 'hall3', 'hall4', 'hall5'] as const;

export const DEFAULT_HALL_HEARTBEAT_TIMEOUT_MINUTES = 10;
export const DEFAULT_HALL_SEGMENT_SUMMARY_LIMIT = 500;
export const DEFAULT_HALL_UNSORTED_LIMIT = 500;
export const DEFAULT_HALL_DAILY_STATS_LIMIT = 1000;

export const HALL_SEGMENT_DEBOUNCE_MIN_MS = 30_000;
export const HALL_SEGMENT_DEBOUNCE_MAX_MS = 60_000;
export const DEFAULT_HALL_SEGMENT_DEBOUNCE_MS = 45_000;

export interface HallRegistryStoreSlice {
  halls?: HallRecord[];
  hallSources?: HallSourceRecord[];
  hallSegments?: HallSegmentSummary[];
  hallUnsorted?: HallUnsortedRecord[];
  hallDailyStats?: HallDailyStatsRecord[];
  hallPendingDialogueWindows?: HallPendingDialogueWindow[];
}

export type HallRegistryPersistFn<T extends HallRegistryStoreSlice = HallRegistryStoreSlice> = (
  db: T
) => Promise<void> | void;

export interface HallInitResult {
  seededHalls: boolean;
  seededSources: boolean;
  initializedSegments: boolean;
  initializedUnsorted: boolean;
  initializedDailyStats: boolean;
}

export interface HallSegmentPersistenceTestingConfig {
  debounceMs?: number;
  maxWaitMs?: number;
  persistFn?: HallRegistryPersistFn<any>;
  summaryLimit?: number;
}

export function normalizeHallId(value: string): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function normalizeHallSourceId(value: string): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function generatePlainHallIngestToken(): string {
  return `htok_${randomBytes(24).toString('base64url')}`;
}

export function buildHallTokenHint(plainToken: string): string {
  const trimmed = String(plainToken || '').trim();
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

export function hashHallIngestToken(
  plainToken: string,
  salt?: string
): { hash: string; salt: string } {
  const resolvedSalt = salt || randomBytes(16).toString('hex');
  const derived = scryptSync(plainToken, resolvedSalt, 32).toString('hex');
  return { hash: derived, salt: resolvedSalt };
}

export function verifyHallIngestToken(
  plainToken: string,
  hall: Pick<HallRecord, 'ingest_token_hash' | 'ingest_token_salt'> | null | undefined
): boolean {
  if (!hall || !hall.ingest_token_hash || !hall.ingest_token_salt) return false;
  const token = String(plainToken || '').trim();
  if (!token) return false;
  try {
    const candidateHex = scryptSync(token, hall.ingest_token_salt, 32).toString('hex');
    const a = Buffer.from(candidateHex, 'hex');
    const b = Buffer.from(hall.ingest_token_hash, 'hex');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function issueNewHallIngestToken(
  hall: HallRecord,
  plainTokenOverride?: string,
  nowIso = new Date().toISOString()
): { plainToken: string; hall: HallRecord } {
  const plainToken =
    typeof plainTokenOverride === 'string' && plainTokenOverride.trim().length > 0
      ? plainTokenOverride.trim()
      : generatePlainHallIngestToken();
  const { hash, salt } = hashHallIngestToken(plainToken);
  hall.ingest_token_hash = hash;
  hall.ingest_token_salt = salt;
  hall.ingest_token_hint = buildHallTokenHint(plainToken);
  hall.ingest_token_updated_at = nowIso;
  hall.updated_at = nowIso;
  return { plainToken, hall };
}

export function createSeededHallRecord(
  hallId: string,
  indexNumber: number,
  nowIso = new Date().toISOString()
): HallRecord {
  const seedEnvToken = (process.env.HALL_SEED_INGEST_TOKEN || '').trim();
  const tokenMaterial = seedEnvToken || generatePlainHallIngestToken();
  const { hash, salt } = hashHallIngestToken(tokenMaterial);

  return {
    id: hallId,
    name: `Зал ${indexNumber}`,
    description: `Начальный зал (${hallId})`,
    enabled: true,
    heartbeat_timeout_minutes: DEFAULT_HALL_HEARTBEAT_TIMEOUT_MINUTES,
    auto_register_sources: true,
    ingest_token_hash: hash,
    ingest_token_salt: salt,
    ingest_token_hint: seedEnvToken
      ? buildHallTokenHint(seedEnvToken)
      : 'не выдан (перевыпустите в админке)',
    ingest_token_updated_at: nowIso,
    is_seeded: true,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

export function createDefaultHallSourceRecord(
  hallId: string,
  indexNumber: number,
  options: {
    id?: string;
    name?: string;
    kind?: HallSourceKind;
    hall_source?: HallAudioSource;
    self_registered?: boolean;
    nowIso?: string;
  } = {}
): HallSourceRecord {
  const nowIso = options.nowIso || new Date().toISOString();
  const sourceId = options.id || `pc-${hallId}`;
  return {
    id: sourceId,
    hall_id: hallId,
    name: options.name || `ПК-рекордер (Зал ${indexNumber})`,
    kind: options.kind || 'pc_ffmpeg',
    hall_source: options.hall_source || 'pc_recorder',
    enabled: true,
    self_registered: Boolean(options.self_registered),
    last_seen_at: null,
    last_segment_at: null,
    last_segment_key: null,
    total_segments: 0,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

/**
 * Идемпотентно добавляет коллекции зального модуля (`halls`, `hallSources`, `hallSegments`, `hallUnsorted`)
 * в AppDatabase (data-store.enc), не затрагивая телефонные записи (`calls`) и другие модули.
 *
 * Стартовый сидинг `hall1…hall5` и дефолтных источников выполняется ТОЛЬКО если коллекции
 * ещё отсутствуют (`=== undefined`), чтобы ручное добавление/удаление залов в админке сохранялось.
 */
export function ensureHallRegistryInitialized(
  db: HallRegistryStoreSlice,
  options: { nowIso?: string } = {}
): HallInitResult {
  const nowIso = options.nowIso || new Date().toISOString();
  let seededHalls = false;
  let seededSources = false;
  let initializedSegments = false;
  let initializedUnsorted = false;

  let initializedDailyStats = false;

  if (!Array.isArray(db.halls)) {
    db.halls = DEFAULT_SEEDED_HALL_IDS.map((hallId, idx) =>
      createSeededHallRecord(hallId, idx + 1, nowIso)
    );
    seededHalls = true;
  }

  if (!Array.isArray(db.hallSources)) {
    db.hallSources = db.halls.map((hall, idx) =>
      createDefaultHallSourceRecord(hall.id, idx + 1, { nowIso })
    );
    seededSources = true;
  }

  if (!Array.isArray(db.hallSegments)) {
    db.hallSegments = [];
    initializedSegments = true;
  }

  if (!Array.isArray(db.hallUnsorted)) {
    db.hallUnsorted = [];
    initializedUnsorted = true;
  }

  if (!Array.isArray(db.hallDailyStats)) {
    db.hallDailyStats = [];
    initializedDailyStats = true;
  }

  return {
    seededHalls,
    seededSources,
    initializedSegments,
    initializedUnsorted,
    initializedDailyStats,
  };
}

// ─── Пакетный дебаунс сохранения стора по событиям сегментов / heartbeat ───

let segmentDebounceTimer: NodeJS.Timeout | null = null;
let segmentMaxWaitTimer: NodeJS.Timeout | null = null;
let segmentPendingDb: HallRegistryStoreSlice | null = null;
let segmentPendingPersistFn: HallRegistryPersistFn<any> | null = null;
let segmentDirtyCount = 0;
let segmentFlushPromise: Promise<void> | null = null;
let testingOverrides: HallSegmentPersistenceTestingConfig | null = null;

export function getHallSegmentDebounceMs(): number {
  if (testingOverrides?.debounceMs !== undefined) {
    return Math.max(0, testingOverrides.debounceMs);
  }
  const raw = Number(process.env.HALL_SEGMENT_SAVE_DEBOUNCE_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(HALL_SEGMENT_DEBOUNCE_MAX_MS, Math.max(HALL_SEGMENT_DEBOUNCE_MIN_MS, raw));
  }
  return DEFAULT_HALL_SEGMENT_DEBOUNCE_MS;
}

export function getHallSegmentMaxWaitMs(): number {
  if (testingOverrides?.maxWaitMs !== undefined) {
    return Math.max(0, testingOverrides.maxWaitMs);
  }
  return Math.max(getHallSegmentDebounceMs(), HALL_SEGMENT_DEBOUNCE_MAX_MS);
}

export function getHallSegmentSummaryLimit(): number {
  if (testingOverrides?.summaryLimit !== undefined && testingOverrides.summaryLimit > 0) {
    return Math.floor(testingOverrides.summaryLimit);
  }
  const raw = Number(process.env.HALL_SEGMENT_SUMMARY_LIMIT);
  if (Number.isFinite(raw) && raw >= 50 && raw <= 5000) {
    return Math.floor(raw);
  }
  return DEFAULT_HALL_SEGMENT_SUMMARY_LIMIT;
}

export function clearHallSegmentSaveTimers(): void {
  if (segmentDebounceTimer) {
    clearTimeout(segmentDebounceTimer);
    segmentDebounceTimer = null;
  }
  if (segmentMaxWaitTimer) {
    clearTimeout(segmentMaxWaitTimer);
    segmentMaxWaitTimer = null;
  }
}

export function configureHallSegmentPersistenceForTesting(
  config: HallSegmentPersistenceTestingConfig | null
): void {
  clearHallSegmentSaveTimers();
  segmentPendingDb = null;
  segmentPendingPersistFn = null;
  segmentDirtyCount = 0;
  segmentFlushPromise = null;
  testingOverrides = config;
}

export function getHallSegmentPersistencePendingState(): {
  dirtyCount: number;
  hasPendingTimers: boolean;
  inFlight: boolean;
} {
  return {
    dirtyCount: segmentDirtyCount,
    hasPendingTimers: Boolean(segmentDebounceTimer || segmentMaxWaitTimer),
    inFlight: Boolean(segmentFlushPromise),
  };
}

async function runPendingHallSegmentPersist(): Promise<void> {
  clearHallSegmentSaveTimers();

  if (segmentFlushPromise) {
    await segmentFlushPromise;
    if (segmentDirtyCount === 0) return;
  }

  const db = segmentPendingDb;
  const persistFn = testingOverrides?.persistFn ?? segmentPendingPersistFn;
  if (!db || !persistFn || segmentDirtyCount === 0) {
    segmentDirtyCount = 0;
    return;
  }

  segmentDirtyCount = 0;
  const task = Promise.resolve()
    .then(() => persistFn(db))
    .catch((err) => {
      console.error('[HallRegistry] Ошибка пакетного сохранения стора по сегментам:', err);
    })
    .finally(() => {
      if (segmentFlushPromise === task) {
        segmentFlushPromise = null;
      }
    });

  segmentFlushPromise = task;
  await task;
}

/**
 * Ставит сохранение AppDatabase в очередь с дебаунсом (по умолчанию 45 с, окно 30–60 с),
 * чтобы поток сегментов каждые 60 с из всех залов сбрасывался на диск и в S3 пакетно.
 */
export function scheduleHallSegmentStoreSave<T extends HallRegistryStoreSlice>(
  db: T,
  persistFn?: HallRegistryPersistFn<T>
): void {
  segmentPendingDb = db;
  if (persistFn) {
    segmentPendingPersistFn = persistFn;
  }
  segmentDirtyCount += 1;

  const debounceMs = getHallSegmentDebounceMs();
  const maxWaitMs = getHallSegmentMaxWaitMs();

  if (segmentDebounceTimer) {
    clearTimeout(segmentDebounceTimer);
  }
  segmentDebounceTimer = setTimeout(() => {
    void runPendingHallSegmentPersist();
  }, debounceMs);
  segmentDebounceTimer.unref?.();

  if (!segmentMaxWaitTimer) {
    segmentMaxWaitTimer = setTimeout(() => {
      void runPendingHallSegmentPersist();
    }, maxWaitMs);
    segmentMaxWaitTimer.unref?.();
  }
}

export async function flushHallSegmentStoreSave(): Promise<void> {
  await runPendingHallSegmentPersist();
}

function applyStatusDelta(
  entry: HallDailyStatsRecord,
  status: HallSegmentStatus,
  delta: number
): void {
  if (status === 'processed') entry.processed_count = Math.max(0, entry.processed_count + delta);
  else if (status === 'duplicate') entry.duplicate_count = Math.max(0, entry.duplicate_count + delta);
  else if (status === 'failed') entry.failed_count = Math.max(0, entry.failed_count + delta);
  else if (status === 'unsorted') entry.unsorted_count = Math.max(0, entry.unsorted_count + delta);
}

function updateHallDailyStatsForSegment(
  db: HallRegistryStoreSlice,
  segment: HallSegmentSummary,
  options: { isNew: boolean; previous?: HallSegmentSummary | null }
): void {
  if (!segment.hall_id || !segment.date_ymd) return;
  const statsList = db.hallDailyStats!;
  const nowIso = segment.received_at || new Date().toISOString();

  let entry = statsList.find(
    (row) => row.hall_id === segment.hall_id && row.date_ymd === segment.date_ymd
  );
  if (!entry) {
    entry = {
      hall_id: segment.hall_id,
      date_ymd: segment.date_ymd,
      segments_count: 0,
      processed_count: 0,
      duplicate_count: 0,
      failed_count: 0,
      unsorted_count: 0,
      total_duration_sec: 0,
      total_size_bytes: 0,
      first_segment_at: segment.started_at || null,
      last_segment_at: segment.started_at || null,
      updated_at: nowIso,
    };
    statsList.unshift(entry);
  }

  if (options.isNew) {
    entry.segments_count += 1;
    entry.total_duration_sec += Math.max(0, Number(segment.duration_sec || 0));
    entry.total_size_bytes += Math.max(0, Number(segment.size_bytes || 0));
    applyStatusDelta(entry, segment.status, 1);
  } else if (options.previous) {
    if (options.previous.status !== segment.status) {
      applyStatusDelta(entry, options.previous.status, -1);
      applyStatusDelta(entry, segment.status, 1);
    }
    const prevDur = Math.max(0, Number(options.previous.duration_sec || 0));
    const nextDur = Math.max(0, Number(segment.duration_sec || 0));
    if (nextDur > 0 && prevDur === 0) {
      entry.total_duration_sec += nextDur;
    }
    const prevSize = Math.max(0, Number(options.previous.size_bytes || 0));
    const nextSize = Math.max(0, Number(segment.size_bytes || 0));
    if (nextSize > 0 && prevSize === 0) {
      entry.total_size_bytes += nextSize;
    }
  }

  if (segment.started_at) {
    if (!entry.first_segment_at || segment.started_at < entry.first_segment_at) {
      entry.first_segment_at = segment.started_at;
    }
    if (!entry.last_segment_at || segment.started_at > entry.last_segment_at) {
      entry.last_segment_at = segment.started_at;
    }
  }
  entry.updated_at = nowIso;

  // Сортируем свежие дни первыми и ограничиваем общую таблицу агрегатов
  statsList.sort((a, b) => b.date_ymd.localeCompare(a.date_ymd) || a.hall_id.localeCompare(b.hall_id));
  if (statsList.length > DEFAULT_HALL_DAILY_STATS_LIMIT) {
    statsList.length = DEFAULT_HALL_DAILY_STATS_LIMIT;
  }
}

export function getHallDailyStats(
  db: HallRegistryStoreSlice,
  filter: { hallId?: string; dateYmd?: string; fromDateYmd?: string; toDateYmd?: string } = {}
): HallDailyStatsRecord[] {
  const list = Array.isArray(db.hallDailyStats) ? db.hallDailyStats : [];
  return list.filter((row) => {
    if (filter.hallId && row.hall_id !== filter.hallId) return false;
    if (filter.dateYmd && row.date_ymd !== filter.dateYmd) return false;
    if (filter.fromDateYmd && row.date_ymd < filter.fromDateYmd) return false;
    if (filter.toDateYmd && row.date_ymd > filter.toDateYmd) return false;
    return true;
  });
}

export function upsertHallSegmentSummary<T extends HallRegistryStoreSlice>(
  db: T,
  segment: HallSegmentSummary
): { inserted: boolean; summary: HallSegmentSummary } {
  ensureHallRegistryInitialized(db);
  const segments = db.hallSegments!;
  const existingIdx = segments.findIndex(
    (item) => item.id === segment.id || item.s3_audio_key === segment.s3_audio_key
  );

  const previous = existingIdx >= 0 ? { ...segments[existingIdx] } : null;
  let inserted = false;
  if (existingIdx >= 0) {
    segments[existingIdx] = { ...segments[existingIdx], ...segment };
  } else {
    segments.unshift(segment);
    inserted = true;
  }

  // Агрегация по (hall_id, date_ymd) сохраняется даже после вытеснения старых записей из окна 500
  updateHallDailyStatsForSegment(db, existingIdx >= 0 ? segments[existingIdx] : segment, {
    isNew: inserted,
    previous,
  });

  // Храним только лёгкое скользящее окно последних сегментов (источник истины — S3 + manifest.json)
  const limit = getHallSegmentSummaryLimit();
  if (segments.length > limit) {
    segments.length = limit;
  }

  // Обновляем heartbeat и статистику источника в памяти сразу
  const source = db.hallSources!.find(
    (s) => s.id === segment.source_id && s.hall_id === segment.hall_id
  );
  if (source) {
    const seenAt = segment.received_at || new Date().toISOString();
    source.last_seen_at = seenAt;
    source.last_segment_at = segment.started_at || seenAt;
    source.last_segment_key = segment.s3_audio_key;
    source.total_segments = (source.total_segments || 0) + (inserted ? 1 : 0);
    source.updated_at = seenAt;
  }

  return {
    inserted,
    summary: existingIdx >= 0 ? segments[existingIdx] : segment,
  };
}

/**
 * Регистрирует лёгкую сводку сегмента и обновляет Source.last_seen_at в памяти мгновенно,
 * а запись data-store.enc (+ S3-синк) выполняет пакетно через дебаунс 30–60 с.
 */
export function recordHallSegmentAndScheduleSave<T extends HallRegistryStoreSlice>(
  db: T,
  segment: HallSegmentSummary,
  persistFn?: HallRegistryPersistFn<T>
): { inserted: boolean; summary: HallSegmentSummary } {
  const result = upsertHallSegmentSummary(db, segment);
  scheduleHallSegmentStoreSave(db, persistFn);
  return result;
}

/**
 * Обновляет heartbeat (`last_seen_at`) у источника без немедленной перезаписи стора.
 */
export function touchHallSourceHeartbeat<T extends HallRegistryStoreSlice>(
  db: T,
  sourceId: string,
  hallId?: string,
  seenAt = new Date().toISOString(),
  persistFn?: HallRegistryPersistFn<T>
): HallSourceRecord | null {
  ensureHallRegistryInitialized(db);
  const source = db.hallSources!.find(
    (s) => s.id === sourceId && (!hallId || s.hall_id === hallId)
  );
  if (!source) return null;

  source.last_seen_at = seenAt;
  source.updated_at = seenAt;
  scheduleHallSegmentStoreSave(db, persistFn);
  return source;
}
