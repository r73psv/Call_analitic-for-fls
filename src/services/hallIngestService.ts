/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import type {
  HallAudioSource,
  HallRecord,
  HallSegmentSummary,
  HallSourceKind,
  HallSourceRecord,
  HallUnsortedRecord,
} from '../types.js';
import { computeAudioSha256, getHallRuntimeLimits } from './hallAudioIngestion.js';
import {
  buildHallContractSegmentKeys,
  buildHallSegmentManifest,
  buildHallUnsortedKey,
  isValidContractSlug,
  validateHallSegmentManifest,
} from './hallInboxContract.js';
import {
  DEFAULT_HALL_UNSORTED_LIMIT,
  ensureHallRegistryInitialized,
  HallRegistryPersistFn,
  recordHallSegmentAndScheduleSave,
  scheduleHallSegmentStoreSave,
  touchHallSourceHeartbeat,
  verifyHallIngestToken,
} from './hallRegistry.js';
import {
  checkHallSegmentDuplicateOrConflict,
  ensureNonOverwritingDestinationKey,
  HallUnsortedDbSlice,
  moveObjectToHallUnsorted,
  verifyS3KeyAbsentBeforeUpload,
} from './hallUnsortedManager.js';
import {
  buildClientDialogueWindowSettingsWirePayload,
  buildClientVadSettingsWirePayload,
} from './hallVadWindowConfig.js';
import {
  mergeSourceDeviceMeta,
  normalizeHallSourceMetrics,
  sanitizeIncomingDeviceMeta,
} from './hallSourceMetrics.js';

export const HALL_INGEST_DEFAULT_MAX_SEGMENT_MB = 50;

export const ALLOWED_HALL_AUDIO_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/vnd.wave',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/ogg',
  'audio/webm',
  'audio/flac',
]);

export function normalizeContentTypeBase(raw?: string | null): string {
  return String(raw || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

export function isAllowedHallAudioContentType(raw?: string | null): boolean {
  const base = normalizeContentTypeBase(raw);
  return Boolean(base && ALLOWED_HALL_AUDIO_CONTENT_TYPES.has(base));
}

export function getHallIngestMaxSegmentBytes(
  configOverride?: { hallIngestMaxSegmentMb?: number } | null
): number {
  const fromConfig = Number(configOverride?.hallIngestMaxSegmentMb);
  if (Number.isFinite(fromConfig) && fromConfig >= 1) {
    return Math.floor(fromConfig * 1024 * 1024);
  }
  const fromEnv = Number(process.env.HALL_INGEST_MAX_SEGMENT_MB);
  if (Number.isFinite(fromEnv) && fromEnv >= 1) {
    return Math.floor(fromEnv * 1024 * 1024);
  }
  const runtimeMax = getHallRuntimeLimits().maxFileSizeBytes;
  return Math.min(runtimeMax, HALL_INGEST_DEFAULT_MAX_SEGMENT_MB * 1024 * 1024);
}

// ─── Rate-limiter с экспоненциальной задержкой на ошибки авторизации ───

export interface HallIngestRateLimiterOptions {
  windowMs?: number;
  maxFailedAttempts?: number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
}

interface RateLimitBucket {
  failedTimestamps: number[];
  blockedUntilMs: number;
  consecutiveBlocks: number;
}

export class HallIngestRateLimiter {
  private readonly windowMs: number;
  private readonly maxFailedAttempts: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly buckets = new Map<string, RateLimitBucket>();

  constructor(options: HallIngestRateLimiterOptions = {}) {
    this.windowMs = Math.max(1000, options.windowMs ?? 60_000);
    this.maxFailedAttempts = Math.max(1, options.maxFailedAttempts ?? 5);
    this.baseCooldownMs = Math.max(100, options.baseCooldownMs ?? 15_000);
    this.maxCooldownMs = Math.max(this.baseCooldownMs, options.maxCooldownMs ?? 900_000);
  }

  private buildKeys(ip: string, tokenFingerprint: string): string[] {
    const cleanIp = String(ip || 'unknown').trim() || 'unknown';
    const keys = [`ip:${cleanIp}`];
    if (tokenFingerprint) {
      keys.push(`iptok:${cleanIp}:${tokenFingerprint}`);
    }
    return keys;
  }

  checkBlocked(
    ip: string,
    tokenFingerprint: string,
    nowMs = Date.now()
  ): { blocked: boolean; retryAfterMs: number; retryAfterSec: number } {
    let maxRemainingMs = 0;
    for (const key of this.buildKeys(ip, tokenFingerprint)) {
      const bucket = this.buckets.get(key);
      if (!bucket) continue;
      if (bucket.blockedUntilMs > nowMs) {
        maxRemainingMs = Math.max(maxRemainingMs, bucket.blockedUntilMs - nowMs);
      }
    }
    if (maxRemainingMs > 0) {
      return {
        blocked: true,
        retryAfterMs: maxRemainingMs,
        retryAfterSec: Math.max(1, Math.ceil(maxRemainingMs / 1000)),
      };
    }
    return { blocked: false, retryAfterMs: 0, retryAfterSec: 0 };
  }

  recordFailure(
    ip: string,
    tokenFingerprint: string,
    nowMs = Date.now()
  ): { blocked: boolean; retryAfterMs: number; retryAfterSec: number; failuresInWindow: number } {
    let maxCooldownMs = 0;
    let maxFailures = 0;

    for (const key of this.buildKeys(ip, tokenFingerprint)) {
      const bucket: RateLimitBucket = this.buckets.get(key) || {
        failedTimestamps: [],
        blockedUntilMs: 0,
        consecutiveBlocks: 0,
      };

      bucket.failedTimestamps = bucket.failedTimestamps.filter((ts) => nowMs - ts <= this.windowMs);
      bucket.failedTimestamps.push(nowMs);
      maxFailures = Math.max(maxFailures, bucket.failedTimestamps.length);

      if (bucket.failedTimestamps.length >= this.maxFailedAttempts) {
        bucket.consecutiveBlocks += 1;
        const exponent = Math.max(0, bucket.consecutiveBlocks - 1);
        const cooldown = Math.min(this.maxCooldownMs, this.baseCooldownMs * Math.pow(2, exponent));
        bucket.blockedUntilMs = Math.max(bucket.blockedUntilMs, nowMs + cooldown);
        maxCooldownMs = Math.max(maxCooldownMs, bucket.blockedUntilMs - nowMs);
      }

      this.buckets.set(key, bucket);
    }

    if (maxCooldownMs > 0) {
      return {
        blocked: true,
        retryAfterMs: maxCooldownMs,
        retryAfterSec: Math.max(1, Math.ceil(maxCooldownMs / 1000)),
        failuresInWindow: maxFailures,
      };
    }

    return {
      blocked: false,
      retryAfterMs: 0,
      retryAfterSec: 0,
      failuresInWindow: maxFailures,
    };
  }

  recordSuccess(ip: string, tokenFingerprint: string): void {
    for (const key of this.buildKeys(ip, tokenFingerprint)) {
      this.buckets.delete(key);
    }
  }

  clear(): void {
    this.buckets.clear();
  }
}

export function fingerprintTokenForRateLimit(plainToken?: string | null): string {
  const token = String(plainToken || '').trim();
  if (!token) return 'empty';
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}

const DUMMY_SALT = 'hall_ingest_dummy_constant_time_salt';
let cachedDummyHash: Buffer | null = null;
function getDummyHashBuffer(): Buffer {
  if (!cachedDummyHash) {
    cachedDummyHash = scryptSync('dummy-invalid-token', DUMMY_SALT, 32);
  }
  return cachedDummyHash;
}

/**
 * Constant-time проверка токена зала (включая выравненное время даже при неизвестном hall_id).
 */
export function verifyHallTokenConstantTime(
  plainToken: string,
  hall?: HallRecord | null
): boolean {
  if (!hall) {
    // Выполняем фиктивную scryptSync + timingSafeEqual, чтобы не раскрывать наличие hall_id по времени ответа
    try {
      const candidate = scryptSync(String(plainToken || ''), DUMMY_SALT, 32);
      const dummy = getDummyHashBuffer();
      if (candidate.length === dummy.length) {
        timingSafeEqual(candidate, dummy);
      }
    } catch {
      // ignore
    }
    return false;
  }
  return verifyHallIngestToken(plainToken, hall);
}

export function mapSourceKindToLegacyHallSource(kind: HallSourceKind): HallAudioSource {
  if (kind === 'pc_ffmpeg' || kind === 'radio_rx') return 'pc_recorder';
  return 'dictaphone';
}

export function normalizeSourceKindInput(raw?: string | null): HallSourceKind {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'pc_ffmpeg' || val === 'pc' || val === 'pc_recorder') return 'pc_ffmpeg';
  if (
    val === 'android' ||
    val === 'phone_android' ||
    val === 'android_phone' ||
    val === 'mobile_android'
  ) {
    return 'android';
  }
  if (
    val === 'ios' ||
    val === 'iphone' ||
    val === 'phone_ios' ||
    val === 'ios_phone' ||
    val === 'mobile_ios'
  ) {
    return 'ios';
  }
  if (val === 'radio_rx' || val === 'radio' || val === 'petlichka') return 'radio_rx';
  if (val === 'dictaphone') return 'dictaphone';
  if (val === 'legacy') return 'legacy';
  return 'other';
}

export interface VerifyHallTokenParams<T extends HallUnsortedDbSlice> {
  db: T;
  ip: string;
  token: string;
  hallId?: string;
  sourceId?: string;
  now?: Date;
  rateLimiter: HallIngestRateLimiter;
  appendLog?: (
    type: 'info' | 'success' | 'error' | 'warning',
    module: string,
    message: string,
    details?: string
  ) => void;
}

/**
 * Легковесная проверка токена подключения зала перед стартом клиента (`GET/POST /api/hall/ingest/verify`).
 * - НЕ создаёт источники и НЕ пишет сегменты в S3/БД (read-only).
 * - Разделяет общий `HallIngestRateLimiter` с `POST /api/hall/ingest`.
 * - При отсутствии `hall_id` проверяет все залы в constant-time режиме (без раннего выхода),
 *   чтобы мобильный клиент мог получить `hall_id` и `hall_name` по одному токену.
 */
export function verifyHallIngestTokenRequest<T extends HallUnsortedDbSlice>(
  params: VerifyHallTokenParams<T>
): HallIngestHttpResult {
  const { db, rateLimiter } = params;
  ensureHallRegistryInitialized(db);

  const now = params.now || new Date();
  const nowMs = now.getTime();
  const tokenFp = fingerprintTokenForRateLimit(params.token);

  const preBlock = rateLimiter.checkBlocked(params.ip, tokenFp, nowMs);
  if (preBlock.blocked) {
    return {
      httpStatus: 429,
      headers: { 'Retry-After': String(preBlock.retryAfterSec) },
      body: {
        ok: false,
        valid: false,
        error: 'Слишком много неверных попыток авторизации. Повторите позже.',
        retry_after_sec: preBlock.retryAfterSec,
      },
    };
  }

  const requestedHallId = String(params.hallId || '').trim();
  const requestedSourceId = String(params.sourceId || '').trim();
  const halls = Array.isArray(db.halls) ? db.halls : [];

  let matchedHall: HallRecord | null = null;
  if (requestedHallId) {
    const candidate = isValidContractSlug(requestedHallId)
      ? halls.find((h) => h.id === requestedHallId) || null
      : null;
    if (verifyHallTokenConstantTime(params.token, candidate) && candidate) {
      matchedHall = candidate;
    }
  } else if (halls.length === 0) {
    verifyHallTokenConstantTime(params.token, null);
  } else {
    // Проходим по всем залам без раннего break, чтобы не раскрывать позицию совпадения по времени
    for (const h of halls) {
      const ok = verifyHallIngestToken(params.token, h);
      if (ok && !matchedHall) {
        matchedHall = h;
      }
    }
  }

  if (!matchedHall) {
    const failState = rateLimiter.recordFailure(params.ip, tokenFp, nowMs);
    params.appendLog?.(
      'warning',
      'hall',
      `[Hall Verify] Отказ проверки токена (hall=${requestedHallId || 'auto'}, IP=${params.ip}).`,
      `sourceId=${requestedSourceId || 'n/a'}, failuresInWindow=${failState.failuresInWindow}, blocked=${failState.blocked}`
    );

    if (failState.blocked) {
      return {
        httpStatus: 429,
        headers: { 'Retry-After': String(failState.retryAfterSec) },
        body: {
          ok: false,
          valid: false,
          error: 'Превышен лимит неверных попыток авторизации. Включена экспоненциальная блокировка.',
          retry_after_sec: failState.retryAfterSec,
        },
      };
    }

    return {
      httpStatus: 401,
      body: {
        ok: false,
        valid: false,
        error: 'Неверный или отозванный токен подключения зала.',
      },
    };
  }

  rateLimiter.recordSuccess(params.ip, tokenFp);

  if (!matchedHall.enabled) {
    return {
      httpStatus: 403,
      body: {
        ok: false,
        valid: false,
        hall_id: matchedHall.id,
        hall_name: matchedHall.name,
        error: `Зал "${matchedHall.id}" отключён администратором.`,
      },
    };
  }

  let sourceStatus: 'not_specified' | 'registered' | 'will_auto_register' | 'requires_admin_approval' | 'disabled' =
    'not_specified';
  if (requestedSourceId) {
    if (!isValidContractSlug(requestedSourceId)) {
      return {
        httpStatus: 400,
        body: {
          ok: false,
          valid: false,
          error: 'Недопустимый source_id (разрешены только [a-z0-9_-]).',
        },
      };
    }
    const existingSource = (db.hallSources || []).find(
      (s) => s.id === requestedSourceId && s.hall_id === matchedHall!.id
    );
    if (existingSource) {
      if (!existingSource.enabled) {
        return {
          httpStatus: 403,
          body: {
            ok: false,
            valid: false,
            hall_id: matchedHall.id,
            hall_name: matchedHall.name,
            source_id: requestedSourceId,
            source_status: 'disabled',
            error: `Источник "${requestedSourceId}" в зале "${matchedHall.id}" отключён администратором.`,
          },
        };
      }
      sourceStatus = 'registered';
    } else {
      sourceStatus = matchedHall.auto_register_sources
        ? 'will_auto_register'
        : 'requires_admin_approval';
    }
  }

  const maxSegmentBytes = getHallIngestMaxSegmentBytes(db.config);
  const maxSegmentMb = Math.max(1, Math.round(maxSegmentBytes / (1024 * 1024)));
  const heartbeatTimeoutMinutes = Math.max(1, Number(matchedHall.heartbeat_timeout_minutes) || 10);
  const recommendedHeartbeatSec = Math.max(
    30,
    Math.min(180, Math.floor((heartbeatTimeoutMinutes * 60) / 3))
  );

  const vadSettings = buildClientVadSettingsWirePayload(db.config);
  const dialogueWindowSettings = buildClientDialogueWindowSettingsWirePayload(db.config);

  return {
    httpStatus: 200,
    body: {
      ok: true,
      valid: true,
      hall_id: matchedHall.id,
      hall_name: matchedHall.name,
      heartbeat_timeout_minutes: heartbeatTimeoutMinutes,
      auto_register_sources: Boolean(matchedHall.auto_register_sources),
      max_segment_mb: maxSegmentMb,
      segment_seconds: vadSettings.max_segment_sec,
      recommended_heartbeat_sec: recommendedHeartbeatSec,
      vad_settings: vadSettings,
      dialogue_window_settings: dialogueWindowSettings,
      server_time_utc: now.toISOString(),
      ...(requestedSourceId ? { source_id: requestedSourceId } : {}),
      source_status: sourceStatus,
    },
  };
}

export interface HallIngestS3Adapter {
  putObject: (
    key: string,
    body: Buffer,
    options?: { contentType?: string; metadata?: Record<string, string> }
  ) => Promise<void>;
  copyObject: (sourceKey: string, destKey: string) => Promise<void>;
  deleteObject: (key: string) => Promise<void>;
  objectExists?: (key: string) => Promise<boolean>;
  listObjects?: (prefix: string) => Promise<Array<{ key: string }>>;
}

export interface ProcessHallIngestParams<T extends HallUnsortedDbSlice> {
  db: T;
  ip: string;
  now?: Date;
  hallId: string;
  sourceId: string;
  token: string;
  sourceName?: string;
  sourceKind?: string;
  deviceMeta?: Record<string, unknown>;
  heartbeatOnly?: boolean;
  startedAt?: string;
  durationSec?: number | null;
  fileBuffer?: Buffer;
  fileContentType?: string;
  originalFilename?: string;
  declaredSizeBytes?: number;
  declaredSha256?: string;
  clientManifestInput?: Buffer | string | Record<string, unknown>;
  s3AudioKey?: string;
  timeZone?: string;
  inboxPrefix?: string;
  rateLimiter: HallIngestRateLimiter;
  s3Adapter?: HallIngestS3Adapter | null;
  persistFn?: HallRegistryPersistFn<T>;
  appendLog?: (
    type: 'info' | 'success' | 'error' | 'warning',
    module: string,
    message: string,
    details?: string
  ) => void;
}

export interface HallIngestHttpResult {
  httpStatus: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * Основная бизнес-логика `POST /api/hall/ingest`:
 * - Rate-limit с экспоненциальной задержкой на ошибки авторизации
 * - Constant-time проверка токена зала (без логирования самого токена)
 * - Саморегистрация источника строго по `hall.auto_register_sources` (либо карантин в `_unsorted/`)
 * - Ограничение размера сегмента + валидация `Content-Type`
 * - Явный вызов `touchHallSourceHeartbeat` при успешном приёме
 */
export async function processHallIngestRequest<T extends HallUnsortedDbSlice>(
  params: ProcessHallIngestParams<T>
): Promise<HallIngestHttpResult> {
  const { db, rateLimiter } = params;
  ensureHallRegistryInitialized(db);

  const now = params.now || new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const tokenFp = fingerprintTokenForRateLimit(params.token);

  // 1. Проверка rate-limit до тяжёлых операций
  const preBlock = rateLimiter.checkBlocked(params.ip, tokenFp, nowMs);
  if (preBlock.blocked) {
    return {
      httpStatus: 429,
      headers: { 'Retry-After': String(preBlock.retryAfterSec) },
      body: {
        ok: false,
        error: 'Слишком много неверных попыток авторизации. Повторите позже.',
        retry_after_sec: preBlock.retryAfterSec,
      },
    };
  }

  // 2. Валидация параметров hall_id / source_id и constant-time проверка токена зала
  const hallId = String(params.hallId || '').trim();
  const sourceId = String(params.sourceId || '').trim();
  const hall = isValidContractSlug(hallId)
    ? db.halls!.find((h) => h.id === hallId) || null
    : null;

  const tokenValid = verifyHallTokenConstantTime(params.token, hall);
  if (!tokenValid || !hall) {
    const failState = rateLimiter.recordFailure(params.ip, tokenFp, nowMs);
    params.appendLog?.(
      'warning',
      'hall',
      `[Hall Ingest] Отказ авторизации для зала "${hallId || 'unknown'}" (IP=${params.ip}).`,
      `sourceId=${sourceId || 'n/a'}, failuresInWindow=${failState.failuresInWindow}, blocked=${failState.blocked}`
    );

    if (failState.blocked) {
      return {
        httpStatus: 429,
        headers: { 'Retry-After': String(failState.retryAfterSec) },
        body: {
          ok: false,
          error: 'Превышен лимит неверных попыток авторизации. Включена экспоненциальная блокировка.',
          retry_after_sec: failState.retryAfterSec,
        },
      };
    }

    return {
      httpStatus: 401,
      body: {
        ok: false,
        error: 'Неверный токен подключения или неизвестный зал.',
      },
    };
  }

  rateLimiter.recordSuccess(params.ip, tokenFp);

  if (!hall.enabled) {
    return {
      httpStatus: 403,
      body: {
        ok: false,
        error: `Зал "${hall.id}" отключён администратором.`,
      },
    };
  }

  if (!isValidContractSlug(sourceId)) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        error: 'Недопустимый или пустой source_id (разрешены только [a-z0-9_-]).',
      },
    };
  }

  // 3. Проверка входного Content-Type и лимита размера сегмента (до создания источника!)
  const maxSegmentBytes = getHallIngestMaxSegmentBytes(db.config);
  if (!params.heartbeatOnly) {
    if (params.fileBuffer !== undefined) {
      if (!isAllowedHallAudioContentType(params.fileContentType)) {
        return {
          httpStatus: 415,
          body: {
            ok: false,
            error: `Неподдерживаемый Content-Type аудио "${params.fileContentType || 'unknown'}". Разрешены только аудиоформаты WAV/MP3/M4A/OGG/WEBM.`,
          },
        };
      }
      if (params.fileBuffer.length === 0) {
        return {
          httpStatus: 400,
          body: { ok: false, error: 'Загружаемый аудиосегмент пуст.' },
        };
      }
      if (params.fileBuffer.length > maxSegmentBytes) {
        return {
          httpStatus: 413,
          body: {
            ok: false,
            error: `Размер сегмента (${params.fileBuffer.length} байт) превышает лимит ${Math.round(maxSegmentBytes / (1024 * 1024))} МБ.`,
          },
        };
      }
    } else {
      if (params.fileContentType && !isAllowedHallAudioContentType(params.fileContentType)) {
        return {
          httpStatus: 415,
          body: {
            ok: false,
            error: `Неподдерживаемый content_type "${params.fileContentType}".`,
          },
        };
      }
      if (!params.fileContentType && params.s3AudioKey) {
        if (!/\.(wav|wave|mp3|m4a|mp4|aac|ogg|webm|flac)$/i.test(params.s3AudioKey.trim())) {
          return {
            httpStatus: 415,
            body: {
              ok: false,
              error: `Неподдерживаемый формат файла s3_audio_key "${params.s3AudioKey}".`,
            },
          };
        }
      }
      if (
        params.declaredSizeBytes !== undefined &&
        Number.isFinite(params.declaredSizeBytes) &&
        params.declaredSizeBytes > maxSegmentBytes
      ) {
        return {
          httpStatus: 413,
          body: {
            ok: false,
            error: `Заявленный размер сегмента (${params.declaredSizeBytes} байт) превышает лимит ${Math.round(maxSegmentBytes / (1024 * 1024))} МБ.`,
          },
        };
      }
      if (!params.s3AudioKey) {
        return {
          httpStatus: 400,
          body: {
            ok: false,
            error: 'Передайте аудиофайл (multipart/form-data, поле file/audio), s3_audio_key или установите heartbeat_only=true.',
          },
        };
      }
    }
  }

  // 4. Проверка источника и политика саморегистрации по `hall.auto_register_sources`
  let source: HallSourceRecord | undefined = db.hallSources!.find(
    (s) => s.id === sourceId && s.hall_id === hall.id
  );
  let selfRegisteredNow = false;

  if (source && !source.enabled) {
    return {
      httpStatus: 403,
      body: {
        ok: false,
        error: `Источник "${sourceId}" в зале "${hall.id}" отключён администратором.`,
      },
    };
  }

  if (!source) {
    if (!hall.auto_register_sources) {
      // Ветка Б: auto_register_sources === false -> НЕ создаём источник, сегмент отправляем в карантин _unsorted/
      if (params.heartbeatOnly && !params.fileBuffer && !params.s3AudioKey) {
        return {
          httpStatus: 403,
          body: {
            ok: false,
            quarantined: false,
            requires_admin_approval: true,
            reason: 'unknown_source',
            error: `Саморегистрация источников в зале "${hall.id}" отключена. Зарегистрируйте источник "${sourceId}" в админ-панели.`,
          },
        };
      }

      let unsortedKey: string;
      const sha256 = params.fileBuffer
        ? computeAudioSha256(params.fileBuffer)
        : params.declaredSha256 || null;
      const sizeBytes = params.fileBuffer
        ? params.fileBuffer.length
        : params.declaredSizeBytes ?? null;

      if (params.fileBuffer && params.s3Adapter) {
        const ext = path.extname(params.originalFilename || '') || '.wav';
        const tempSourceKey = `hall-inbox/${hall.id}/${nowIso.slice(0, 10).replace(/-/g, '')}/${sourceId}/quarantine_${Date.now()}${ext}`;
        const rawUnsortedKey = buildHallUnsortedKey({
          originalKey: tempSourceKey,
          reason: 'unknown_source',
          inboxPrefix: params.inboxPrefix,
          now,
        });
        unsortedKey = await ensureNonOverwritingDestinationKey(rawUnsortedKey, params.s3Adapter);
        await params.s3Adapter.putObject(unsortedKey, params.fileBuffer, {
          contentType: params.fileContentType || 'audio/wav',
          metadata: {
            'hall-id': hall.id,
            'source-id': sourceId,
            'quarantine-reason': 'unknown_source',
          },
        });
      } else if (params.s3AudioKey && params.s3Adapter) {
        const exists = await params.s3Adapter.objectExists?.(params.s3AudioKey);
        if (exists) {
          const moved = await moveObjectToHallUnsorted({
            db,
            ops: params.s3Adapter,
            sourceKey: params.s3AudioKey,
            reason: 'unknown_source',
            reasonDetails: `Источник "${sourceId}" не зарегистрирован (auto_register_sources=false).`,
            detectedHallId: hall.id,
            detectedSourceId: sourceId,
            sizeBytes,
            sha256,
            inboxPrefix: params.inboxPrefix,
            now,
            force: true,
            persistFn: params.persistFn,
          });
          unsortedKey = moved.unsortedKey || buildHallUnsortedKey({
            originalKey: params.s3AudioKey,
            reason: 'unknown_source',
            inboxPrefix: params.inboxPrefix,
            now,
          });
          params.appendLog?.(
            'warning',
            'hall',
            `[Hall Ingest] Источник "${sourceId}" (${hall.id}) не зарегистрирован: сегмент помещён в карантин ${unsortedKey}.`
          );
          return {
            httpStatus: 202,
            body: {
              ok: false,
              accepted: false,
              quarantined: true,
              status: 'quarantined_unsorted',
              reason: 'unknown_source',
              requires_admin_approval: true,
              hall_id: hall.id,
              source_id: sourceId,
              unsorted_key: unsortedKey,
            },
          };
        }
        unsortedKey = buildHallUnsortedKey({
          originalKey: params.s3AudioKey,
          reason: 'unknown_source',
          inboxPrefix: params.inboxPrefix,
          now,
        });
      } else {
        const fallbackName = params.originalFilename || `${sourceId}_${Date.now()}.wav`;
        unsortedKey = buildHallUnsortedKey({
          originalKey: fallbackName,
          reason: 'unknown_source',
          inboxPrefix: params.inboxPrefix,
          now,
        });
      }

      const unsortedRec: HallUnsortedRecord = {
        id: `unsorted-${randomUUID()}`,
        s3_key: unsortedKey,
        original_s3_key: params.s3AudioKey || params.originalFilename || undefined,
        reason: 'unknown_source',
        reason_details: `Саморегистрация отключена для зала "${hall.id}". Источник "${sourceId}" ожидает одобрения администратора.`,
        detected_hall_id: hall.id,
        detected_source_id: sourceId,
        size_bytes: sizeBytes,
        sha256,
        status: 'pending',
        created_at: nowIso,
        updated_at: nowIso,
      };
      db.hallUnsorted!.unshift(unsortedRec);
      if (db.hallUnsorted!.length > DEFAULT_HALL_UNSORTED_LIMIT) {
        db.hallUnsorted!.length = DEFAULT_HALL_UNSORTED_LIMIT;
      }

      // Планируем дебаунс-сохранение через persistFn (без немедленной блокирующей записи стора)
      scheduleHallSegmentStoreSave(db, params.persistFn);

      params.appendLog?.(
        'warning',
        'hall',
        `[Hall Ingest] Неизвестный источник "${sourceId}" в зале "${hall.id}" отправлен в карантин (auto_register_sources=false).`,
        `unsortedKey=${unsortedKey}`
      );

      return {
        httpStatus: 202,
        body: {
          ok: false,
          accepted: false,
          quarantined: true,
          status: 'quarantined_unsorted',
          reason: 'unknown_source',
          requires_admin_approval: true,
          hall_id: hall.id,
          source_id: sourceId,
          unsorted_key: unsortedKey,
        },
      };
    }

    // Ветка А: auto_register_sources === true -> саморегистрация нового источника
    const kind = normalizeSourceKindInput(params.sourceKind);
    const sanitizedIncomingMeta = sanitizeIncomingDeviceMeta(params.deviceMeta);
    const mergedDeviceMeta = sanitizedIncomingMeta
      ? mergeSourceDeviceMeta(undefined, sanitizedIncomingMeta)
      : undefined;
    source = {
      id: sourceId,
      hall_id: hall.id,
      name: (params.sourceName || sourceId).trim(),
      kind,
      hall_source: mapSourceKindToLegacyHallSource(kind),
      enabled: true,
      self_registered: true,
      last_seen_at: nowIso,
      last_segment_at: null,
      last_segment_key: null,
      total_segments: 0,
      ...(mergedDeviceMeta ? { device_meta: mergedDeviceMeta } : {}),
      metrics: normalizeHallSourceMetrics({
        kind,
        deviceMeta: sanitizedIncomingMeta || mergedDeviceMeta,
        lastSeenAt: nowIso,
        reportedAt: nowIso,
      }),
      created_at: nowIso,
      updated_at: nowIso,
    };
    db.hallSources!.push(source);
    selfRegisteredNow = true;
    params.appendLog?.(
      'info',
      'hall',
      `[Hall Ingest] Саморегистрация нового источника "${sourceId}" в зале "${hall.id}" (kind=${kind}).`
    );
  } else {
    const sanitizedIncomingMeta = sanitizeIncomingDeviceMeta(params.deviceMeta);
    if (sanitizedIncomingMeta) {
      source.device_meta = mergeSourceDeviceMeta(source.device_meta, sanitizedIncomingMeta);
    }
    source.metrics = normalizeHallSourceMetrics({
      kind: source.kind,
      deviceMeta: source.device_meta,
      lastSeenAt: nowIso,
      reportedAt: sanitizedIncomingMeta ? nowIso : source.metrics?.last_reported_at ?? nowIso,
    });
  }

  // 5. Heartbeat-only режим
  if (params.heartbeatOnly && !params.fileBuffer && !params.s3AudioKey) {
    const touched = touchHallSourceHeartbeat(db, source.id, hall.id, nowIso, params.persistFn);
    return {
      httpStatus: 200,
      body: {
        ok: true,
        status: 'heartbeat_ok',
        hall_id: hall.id,
        source_id: source.id,
        self_registered: selfRegisteredNow,
        last_seen_at: touched?.last_seen_at || nowIso,
        server_time_utc: nowIso,
        metrics: source.metrics,
        vad_settings: buildClientVadSettingsWirePayload(db.config),
        dialogue_window_settings: buildClientDialogueWindowSettingsWirePayload(db.config),
      },
    };
  }

  // 5.5. Честная сверка клиентского манифеста / заявленных sha256 и size_bytes с реальным файлом.
  // При расхождении — сегмент отправляется в карантин `_unsorted/`, а не принимается silently.
  let validatedClientManifest: ReturnType<typeof validateHallSegmentManifest> extends infer R
    ? R extends { valid: true; manifest: infer M }
      ? M | null
      : null
    : null = null;

  if (params.fileBuffer) {
    const actualSha256 = computeAudioSha256(params.fileBuffer);
    const actualSizeBytes = params.fileBuffer.length;
    let quarantineReason:
      | 'invalid_manifest_json'
      | 'invalid_manifest_fields'
      | 'manifest_mismatch'
      | 'manifest_sha256_mismatch'
      | 'manifest_size_mismatch'
      | null = null;
    let quarantineErrors: string[] = [];

    if (params.clientManifestInput !== undefined) {
      const mRes = validateHallSegmentManifest(params.clientManifestInput, {
        hallId: hall.id,
        sourceId: source.id,
        actualSha256,
        actualSizeBytes,
      });
      if ('manifest' in mRes && mRes.valid) {
        validatedClientManifest = mRes.manifest;
      } else if ('reason' in mRes) {
        quarantineReason = mRes.reason;
        quarantineErrors = mRes.errors;
      }
    }

    if (!quarantineReason && params.declaredSha256) {
      const normalizedDecl = params.declaredSha256.trim().toLowerCase();
      if (normalizedDecl && normalizedDecl !== actualSha256) {
        quarantineReason = 'manifest_sha256_mismatch';
        quarantineErrors = [
          `Заявленный sha256 (${normalizedDecl}) не совпадает с фактическим (${actualSha256}).`,
        ];
      }
    }

    if (
      !quarantineReason &&
      params.declaredSizeBytes !== undefined &&
      Number.isFinite(params.declaredSizeBytes) &&
      params.declaredSizeBytes !== actualSizeBytes
    ) {
      quarantineReason = 'manifest_size_mismatch';
      quarantineErrors = [
        `Заявленный size_bytes (${params.declaredSizeBytes}) не совпадает с фактическим (${actualSizeBytes}).`,
      ];
    }

    if (quarantineReason) {
      const ext = path.extname(params.originalFilename || '') || '.wav';
      const origRef =
        params.originalFilename ||
        `hall-inbox/${hall.id}/${nowIso.slice(0, 10).replace(/-/g, '')}/${source.id}/bad_manifest_${Date.now()}${ext}`;
      let unsortedKey = buildHallUnsortedKey({
        originalKey: origRef,
        reason: quarantineReason,
        inboxPrefix: params.inboxPrefix,
        now,
      });
      if (params.s3Adapter) {
        unsortedKey = await ensureNonOverwritingDestinationKey(unsortedKey, params.s3Adapter);
        await params.s3Adapter.putObject(unsortedKey, params.fileBuffer, {
          contentType: params.fileContentType || 'audio/wav',
          metadata: {
            'hall-id': hall.id,
            'source-id': source.id,
            'quarantine-reason': quarantineReason,
          },
        });
      }

      const unsortedRec: HallUnsortedRecord = {
        id: `unsorted-${randomUUID()}`,
        s3_key: unsortedKey,
        original_s3_key: params.originalFilename || undefined,
        reason: quarantineReason,
        reason_details: quarantineErrors.join('; '),
        detected_hall_id: hall.id,
        detected_source_id: source.id,
        size_bytes: actualSizeBytes,
        sha256: actualSha256,
        status: 'pending',
        created_at: nowIso,
        updated_at: nowIso,
      };
      db.hallUnsorted!.unshift(unsortedRec);
      if (db.hallUnsorted!.length > DEFAULT_HALL_UNSORTED_LIMIT) {
        db.hallUnsorted!.length = DEFAULT_HALL_UNSORTED_LIMIT;
      }
      const touched = touchHallSourceHeartbeat(db, source.id, hall.id, nowIso, params.persistFn);
      params.appendLog?.(
        'warning',
        'hall',
        `[Hall Ingest] Расхождение клиентского манифеста для "${source.id}" (${hall.id}): ${quarantineReason}.`,
        `unsortedKey=${unsortedKey}; ${quarantineErrors.join('; ')}`
      );

      return {
        httpStatus: 202,
        body: {
          ok: false,
          accepted: false,
          quarantined: true,
          status: 'quarantined_unsorted',
          reason: quarantineReason,
          errors: quarantineErrors,
          hall_id: hall.id,
          source_id: source.id,
          unsorted_key: unsortedKey,
          last_seen_at: touched?.last_seen_at || nowIso,
        },
      };
    }
  }

  // 6. Приём сегмента по контракту S3 + проверка дублей/конфликтов
  const startedAtRaw =
    (validatedClientManifest?.started_at && Number.isFinite(Date.parse(validatedClientManifest.started_at))
      ? validatedClientManifest.started_at
      : undefined) ||
    (typeof params.startedAt === 'string' && Number.isFinite(Date.parse(params.startedAt))
      ? params.startedAt.trim()
      : nowIso);
  const resolvedDurationSec =
    Number(params.durationSec) > 0
      ? Number(params.durationSec)
      : validatedClientManifest && validatedClientManifest.duration_sec > 0
        ? validatedClientManifest.duration_sec
        : 60;
  const contractKeys = buildHallContractSegmentKeys({
    hallId: hall.id,
    sourceId: source.id,
    startedAt: startedAtRaw,
    timeZone: params.timeZone,
    inboxPrefix: params.inboxPrefix,
  });

  const audioKey = params.s3AudioKey?.trim() || contractKeys.audioKey;
  const manifestKey = params.s3AudioKey?.trim()
    ? params.s3AudioKey.trim().replace(/\.wav$/i, '.json')
    : contractKeys.manifestKey;

  const sha256 = params.fileBuffer
    ? computeAudioSha256(params.fileBuffer)
    : params.declaredSha256?.trim().toLowerCase() || null;
  const sizeBytes = params.fileBuffer
    ? params.fileBuffer.length
    : params.declaredSizeBytes ?? null;

  const dupCheck = checkHallSegmentDuplicateOrConflict(db, {
    hallId: hall.id,
    sourceId: source.id,
    startedAt: startedAtRaw,
    s3AudioKey: audioKey,
    sha256,
  });

  if (dupCheck.verdict === 'idempotent_duplicate' || dupCheck.verdict === 'duplicate_sha256') {
    const touched = touchHallSourceHeartbeat(db, source.id, hall.id, nowIso, params.persistFn);
    return {
      httpStatus: 200,
      body: {
        ok: true,
        accepted: true,
        duplicate: true,
        status: dupCheck.verdict,
        hall_id: hall.id,
        source_id: source.id,
        self_registered: selfRegisteredNow,
        audio_key: dupCheck.existingSegment?.s3_audio_key || audioKey,
        last_seen_at: touched?.last_seen_at || nowIso,
        server_time_utc: nowIso,
      },
    };
  }

  if (dupCheck.verdict === 'overwrite_conflict') {
    let conflictKey = buildHallUnsortedKey({
      originalKey: audioKey,
      reason: 'duplicate_conflict',
      inboxPrefix: params.inboxPrefix,
      now,
    });
    if (params.fileBuffer && params.s3Adapter) {
      conflictKey = await ensureNonOverwritingDestinationKey(conflictKey, params.s3Adapter);
      await params.s3Adapter.putObject(conflictKey, params.fileBuffer, {
        contentType: params.fileContentType || 'audio/wav',
      });
    }
    const touched = touchHallSourceHeartbeat(db, source.id, hall.id, nowIso, params.persistFn);
    return {
      httpStatus: 202,
      body: {
        ok: false,
        accepted: false,
        quarantined: true,
        status: 'overwrite_conflict',
        reason: 'duplicate_conflict',
        hall_id: hall.id,
        source_id: source.id,
        unsorted_key: conflictKey,
        last_seen_at: touched?.last_seen_at || nowIso,
      },
    };
  }

  // Non-overwrite проверка на уровне S3 перед загрузкой (даже для вытесненных из окна 500)
  let storedInS3 = false;
  if (params.fileBuffer && params.s3Adapter) {
    const s3Probe = await verifyS3KeyAbsentBeforeUpload(audioKey, params.s3Adapter);
    if (s3Probe.exists) {
      const touched = touchHallSourceHeartbeat(db, source.id, hall.id, nowIso, params.persistFn);
      return {
        httpStatus: 200,
        body: {
          ok: true,
          accepted: true,
          duplicate: true,
          status: 's3_key_already_exists',
          hall_id: hall.id,
          source_id: source.id,
          audio_key: audioKey,
          last_seen_at: touched?.last_seen_at || nowIso,
          server_time_utc: nowIso,
        },
      };
    }

    const mergedClientMeta =
      validatedClientManifest?.client_meta || params.deviceMeta
        ? mergeSourceDeviceMeta(
            validatedClientManifest?.client_meta,
            sanitizeIncomingDeviceMeta(params.deviceMeta)
          )
        : undefined;

    if (mergedClientMeta && Object.keys(mergedClientMeta).length > 0) {
      source.device_meta = mergeSourceDeviceMeta(source.device_meta, mergedClientMeta);
      source.metrics = normalizeHallSourceMetrics({
        kind: source.kind,
        deviceMeta: source.device_meta,
        lastSeenAt: nowIso,
        reportedAt: nowIso,
      });
    }

    const manifestObj = buildHallSegmentManifest({
      hallId: hall.id,
      sourceId: source.id,
      startedAt: startedAtRaw,
      durationSec: resolvedDurationSec,
      sampleRate: validatedClientManifest?.sample_rate,
      channels: validatedClientManifest?.channels,
      sha256: sha256 || undefined,
      sizeBytes: sizeBytes ?? undefined,
      sourceKind: validatedClientManifest?.source_kind || source.kind,
      normalized: validatedClientManifest?.normalized ?? false,
      clientMeta: mergedClientMeta,
    });

    await params.s3Adapter.putObject(audioKey, params.fileBuffer, {
      contentType: params.fileContentType || 'audio/wav',
      metadata: {
        'hall-id': hall.id,
        'source-id': source.id,
        ...(sha256 ? { sha256 } : {}),
      },
    });
    await params.s3Adapter.putObject(
      manifestKey,
      Buffer.from(JSON.stringify(manifestObj), 'utf-8'),
      { contentType: 'application/json' }
    );
    storedInS3 = true;
  }

  const summary: HallSegmentSummary = {
    id: `${hall.id}:${source.id}:${contractKeys.stem}`,
    hall_id: hall.id,
    source_id: source.id,
    date_ymd: contractKeys.dateYmd,
    s3_audio_key: audioKey,
    s3_manifest_key: manifestKey,
    started_at: startedAtRaw,
    duration_sec: Number(params.durationSec) > 0 ? Number(params.durationSec) : null,
    size_bytes: sizeBytes,
    sha256,
    status: 'received',
    normalized: false,
    received_at: nowIso,
  };

  recordHallSegmentAndScheduleSave(db, summary, params.persistFn);
  const touched = touchHallSourceHeartbeat(db, source.id, hall.id, nowIso, params.persistFn);

  params.appendLog?.(
    'info',
    'hall',
    `[Hall Ingest] Принят сегмент от "${source.id}" (зал "${hall.id}"): ${audioKey}`,
    `sizeBytes=${sizeBytes ?? 'n/a'}, selfRegistered=${selfRegisteredNow}, storedInS3=${storedInS3}`
  );

  return {
    httpStatus: 202,
    body: {
      ok: true,
      accepted: true,
      status: 'accepted',
      hall_id: hall.id,
      source_id: source.id,
      self_registered: selfRegisteredNow,
      audio_key: audioKey,
      manifest_key: manifestKey,
      sha256,
      size_bytes: sizeBytes,
      stored_in_s3: storedInS3,
      last_seen_at: touched?.last_seen_at || nowIso,
      server_time_utc: nowIso,
      metrics: source.metrics,
    },
  };
}
