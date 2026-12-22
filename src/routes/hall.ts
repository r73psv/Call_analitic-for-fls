/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'path';
import crypto from 'crypto';
import { NextFunction, Request, Response, Router } from 'express';
import multer from 'multer';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { CallRecord, HallAudioSource, HallPairTrackMeta, LogEntry } from '../types.js';
import { readStore, writeStore } from '../store/store.js';
import { computeHallSttBillingStats } from '../services/callUtils.js';
import { getCurrentUser, logAccess, requireRole, resolveInstanceSalonId } from './auth.js';
import {
  getArchiveS3Client,
  uploadEncryptedAudioOriginalToS3,
  downloadEncryptedAudioOriginalFromS3,
  isS3PreconditionFailedError,
} from '../services/s3-archive.js';
import {
  buildHallArchiveS3Key,
  buildHallInboxRecorderS3Key,
  formatHallLongRecordingVkAlert,
  getHallAudioMimeType,
  getHallInboxPrefix,
  getHallRuntimeLimits,
  getHallSourceLabel,
  HALL_CONFIRMATION_STATUS_LABEL,
  HALL_FORMAT_CONFLICT_WARNING,
  HALL_MAX_FILE_SIZE_BYTES,
  HALL_MISSING_PAIR_NOTE,
  HallValidationResult,
  normalizeHallSource,
  parsePcRecorderFilename,
  parseStartedAtFromFilename,
  sanitizeHallDeviceId,
  validateHallAudioFile,
  verifyHallRecorderKeyCredentials,
} from '../services/hallAudioIngestion.js';
import { getHallInboxPollerState, HallInboxPollResult } from '../services/hallInboxPoller.js';
import {
  formatUtcOffsetMinutes,
  getTimeZoneOffsetMinutes,
  parseHallStartedAtInput,
  resolveReportTimeZone,
} from '../services/vkDailyReport.js';
import {
  createHallSequentialPipelineQueue,
  type HallPipelineQueueStatus,
  type HallSequentialPipelineQueue,
} from '../services/hallPipelineQueue.js';
import {
  getHallIngestMaxSegmentBytes,
  HallIngestRateLimiter,
  HallIngestS3Adapter,
  normalizeContentTypeBase,
  processHallIngestRequest,
  verifyHallIngestTokenRequest,
} from '../services/hallIngestService.js';
import type { HallRegistryPersistFn } from '../services/hallRegistry.js';

export interface HallRouterDeps {
  readDb: () => any;
  writeDb: (data: any) => void;
  appendLog: (
    type: LogEntry['type'],
    module: LogEntry['module'],
    message: string,
    details?: string
  ) => void;
  saveAudioToCache: (
    buffer: Buffer,
    mimeType: string,
    callId?: string | null,
    audioUrl?: string | null
  ) => void;
  triggerPipeline: (callId: string) => void;
  sendVkAlert: (message: string) => Promise<void>;
  runInboxPollNow: () => Promise<HallInboxPollResult>;
  getSalonName: () => string;
  getRecorderS3Client?: () => {
    s3: { send: (cmd: any) => Promise<any> };
    bucket: string;
    keyPrefix?: string;
  } | null;
  generateUuid?: () => string;
  readConfigStore?: typeof readStore;
  writeConfigStore?: typeof writeStore;
  pipelineQueue?: HallSequentialPipelineQueue;
  auditAccess?: typeof logAccess;
  onHallConsent?: (call: CallRecord) => Promise<void> | void;
  hallIngestRateLimiter?: HallIngestRateLimiter;
  hallIngestStorage?: HallIngestS3Adapter | null;
  persistHallRegistryDebounced?: HallRegistryPersistFn<any>;
}

const hallUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: HALL_MAX_FILE_SIZE_BYTES,
    files: 20,
  },
});

function handleMulterUpload(middleware: any) {
  return (req: Request, res: Response, next: NextFunction) => {
    middleware(req, res, (err: any) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          const limits = getHallRuntimeLimits();
          return res.status(413).json({
            error: `Размер загружаемого файла превышает лимит ${limits.maxFileSizeMb} МБ.`,
          });
        }
        if (err.code === 'LIMIT_FILE_COUNT') {
          return res.status(400).json({
            error: 'Превышено максимальное число файлов за один пакет (до 20 файлов).',
          });
        }
        return res.status(400).json({ error: `Ошибка загрузки файла: ${err.message}` });
      }
      return res.status(400).json({ error: err?.message || 'Ошибка разбора multipart-запроса.' });
    });
  };
}

function generateHallCallId(): string {
  return `hall-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

export function extractRecorderCredentials(req: Request): { keyId?: string; secret?: string } {
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const colonIdx = token.indexOf(':');
    if (colonIdx > 0) {
      return {
        keyId: token.slice(0, colonIdx).trim(),
        secret: token.slice(colonIdx + 1).trim(),
      };
    }
  }
  const keyId =
    (typeof req.headers['x-hall-upload-key'] === 'string' ? req.headers['x-hall-upload-key'] : undefined) ||
    (typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined);
  const secret =
    (typeof req.headers['x-hall-upload-secret'] === 'string' ? req.headers['x-hall-upload-secret'] : undefined) ||
    (typeof req.headers['x-api-secret'] === 'string' ? req.headers['x-api-secret'] : undefined);

  return {
    keyId: keyId?.trim(),
    secret: secret?.trim(),
  };
}

function extractHallIngestToken(req: Request): string {
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1]) return match[1].trim();
  }
  const hdrToken =
    (typeof req.headers['x-hall-token'] === 'string' ? req.headers['x-hall-token'] : undefined) ||
    (typeof req.headers['x-hall-ingest-token'] === 'string'
      ? req.headers['x-hall-ingest-token']
      : undefined);
  if (hdrToken && hdrToken.trim()) return hdrToken.trim();
  if (typeof req.body?.token === 'string' && req.body.token.trim()) {
    return req.body.token.trim();
  }
  return '';
}

function createHallIngestS3AdapterFromClient(s3ClientInfo: {
  s3: { send: (cmd: any) => Promise<any> };
  bucket: string;
}): HallIngestS3Adapter {
  const { s3, bucket } = s3ClientInfo;
  return {
    putObject: async (key, body, options) => {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: options?.contentType || 'application/octet-stream',
          Metadata: options?.metadata,
        })
      );
    },
    copyObject: async (sourceKey, destKey) => {
      const encodedCopySource = `${bucket}/${sourceKey
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/')}`;
      await s3.send(
        new CopyObjectCommand({
          Bucket: bucket,
          CopySource: encodedCopySource,
          Key: destKey,
        })
      );
    },
    deleteObject: async (key) => {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: key,
        })
      );
    },
    objectExists: async (key) => {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch (err: any) {
        const status = err?.$metadata?.httpStatusCode;
        const name = String(err?.name || err?.Code || '');
        if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') {
          return false;
        }
        throw err;
      }
    },
    listObjects: async (prefix) => {
      const keys: Array<{ key: string }> = [];
      let continuationToken: string | undefined;
      do {
        const res = await s3.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
          })
        );
        const contents = Array.isArray(res?.Contents) ? res.Contents : [];
        for (const item of contents) {
          if (item?.Key) keys.push({ key: item.Key });
        }
        continuationToken = res?.IsTruncated ? res?.NextContinuationToken : undefined;
      } while (continuationToken);
      return keys;
    },
  };
}

/**
 * Создаёт и сохраняет CallRecord для зальной аудиозаписи, сохраняет аудио в локальный кеш для воспроизведения и конвейера.
 */
export function buildAndStoreHallCallRecord(params: {
  readDb: () => any;
  writeDb: (data: any) => void;
  saveAudioToCache: (buffer: Buffer, mimeType: string, callId?: string | null, audioUrl?: string | null) => void;
  buffer: Buffer;
  filename: string;
  mimeType: string;
  validation: HallValidationResult;
  hallSource: HallAudioSource;
  hallId?: string;
  deviceId?: string;
  startedAt?: string;
  startedAtLocal?: string;
  startedAtTimezone?: string;
  startedAtOffset?: string;
  startedAtParseStatus: 'parsed' | 'manual_required' | 'confirmed';
  ingestionChannel: 'manual_batch' | 's3_inbox' | 'recorder_api';
  salonId: string;
  sourceS3Key?: string;
  archiveS3Key?: string;
  roleSource?: 'channels' | 'diarization' | 'device' | 'mixed';
  hallMinuteKey?: string;
  hallFormatConflict?: boolean;
  hallFormatConflictWarning?: string;
  dialogueWindowMeta?: {
    windowId: string;
    segmentIds: string[];
    segmentCount: number;
    archiveKeys: string[];
    windowEndedAt: string;
  };
}): CallRecord {
  const callId = generateHallCallId();
  const audioUrl = `/api/megafon-ats/record-proxy?callId=${encodeURIComponent(callId)}`;
  const nowIso = new Date().toISOString();
  const requiresConfirmation = params.startedAtParseStatus === 'manual_required' || !params.startedAt;
  const effectiveTimestamp = params.startedAt || nowIso;
  const cleanFilename = path.basename(params.filename || `hall_${callId}.wav`);

  const sourceLabel = getHallSourceLabel(params.hallSource);
  const hallDisplay = params.hallId ? `Зал ${params.hallId}` : 'Зал';
  const deviceDisplay = params.deviceId ? `${sourceLabel} (${params.deviceId})` : sourceLabel;

  const newRecord: CallRecord = {
    call_id: callId,
    timestamp: effectiveTimestamp,
    duration_seconds: Math.round(params.validation.durationSeconds || 0),
    model_used: 'GigaChat:Ultra',
    transcript: requiresConfirmation ? 'Ожидает подтверждения даты и времени начала записи (started_at).' : 'Обработка аудио...',
    summary: requiresConfirmation
      ? `Зальная запись "${cleanFilename}" ожидает ручного ввода времени начала.`
      : 'Запись из зала загружена и поставлена в очередь на расшифровку и анализ.',
    booking_status: 'консультация',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'нейтральный',
      tone_manager: 'нейтральный',
      call_outcome: 'консультация',
      booking_status: 'консультация',
      client_issue: `${hallDisplay} — ${deviceDisplay}`,
    },
    trigger_phrases: [],
    recommendations: [],
    operator_score: null,
    operator_comment: requiresConfirmation
      ? 'Дата и время начала записи не распознаны из имени файла. Укажите started_at вручную для запуска анализа.'
      : 'Зальная запись поставлена в очередь транскрибации и оценки.',
    client_name: hallDisplay,
    operator_name: deviceDisplay,
    client_phone_masked: params.deviceId || 'Зал',
    audio_url: audioUrl,
    status: requiresConfirmation ? 'needs_transcription' : 'processing',
    transcription_status: requiresConfirmation ? HALL_CONFIRMATION_STATUS_LABEL : undefined,
    source: 'hall',
    hall_source: params.hallSource,
    role_source: params.roleSource,
    hall_id: params.hallId?.trim() || undefined,
    device_id: params.deviceId?.trim() || undefined,
    started_at: params.startedAt,
    started_at_local: params.startedAtLocal,
    started_at_timezone: params.startedAtTimezone,
    started_at_offset: params.startedAtOffset,
    audio_sha256: params.validation.sha256,
    original_filename: cleanFilename,
    file_size_bytes: params.validation.fileSizeBytes,
    segment_count: params.validation.segmentCount,
    requires_confirmation: requiresConfirmation,
    started_at_parse_status: params.startedAtParseStatus,
    hall_inbox_s3_key: params.sourceS3Key,
    hall_archive_s3_key: params.archiveS3Key,
    hall_ingestion_channel: params.ingestionChannel,
    ...(params.hallMinuteKey ? { hall_minute_key: params.hallMinuteKey } : {}),
    ...(params.hallFormatConflict
      ? {
          hall_format_conflict: true,
          hall_format_conflict_warning:
            params.hallFormatConflictWarning || HALL_FORMAT_CONFLICT_WARNING,
        }
      : {}),
    ...(params.dialogueWindowMeta
      ? {
          hall_dialogue_window_id: params.dialogueWindowMeta.windowId,
          hall_stitched_segment_ids: params.dialogueWindowMeta.segmentIds,
          hall_stitched_segment_count: params.dialogueWindowMeta.segmentCount,
          hall_stitched_archive_keys: params.dialogueWindowMeta.archiveKeys,
          hall_window_ended_at: params.dialogueWindowMeta.windowEndedAt,
        }
      : {}),
    type: 'incoming',
    is_answered: true,
    salon_id: params.salonId,
    // Регламент согласия в зале единый для всех источников (диктофон, петличка, ПК-рекордер):
    // информационная табличка «Ведётся аудиозапись» -> ConsentLog (consent_method: 'hall_signage').
    consent_status: 'active',
    consent_method: 'hall_signage',
  };

  params.saveAudioToCache(params.buffer, params.mimeType, callId, audioUrl);

  const db = params.readDb();
  if (!Array.isArray(db.calls)) db.calls = [];
  db.calls.unshift(newRecord);
  params.writeDb(db);

  return newRecord;
}

export interface HallPairIngestResult {
  record: CallRecord;
  waitingForPair: boolean;
  paired: boolean;
  readyForPipeline: boolean;
  rxChannel?: 'rx1' | 'rx2';
  isMonoMix?: boolean;
  formatConflict?: boolean;
  formatConflictWarning?: string;
}

/**
 * Обнаруживает одновременное поступление файлов `_mix` и `_rx1`/`_rx2` в одной минуте (`YYYYMMDD_HHMM`,
 * один и тот же `salon_id` — ошибка настройки ноутбука ресепшена).
 * Помечает все существующие конфликтующие записи предупреждением «конфликт форматов в одной минуте»
 * и возвращает `true`, если конфликт обнаружен.
 */
function markSameMinutePcFormatConflict(
  calls: CallRecord[],
  params: { salonId: string; minuteKey: string; incomingKind: 'mix' | 'rx' }
): boolean {
  let conflictFound = false;
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    if (
      c.source !== 'hall' ||
      c.hall_source !== 'pc_recorder' ||
      c.salon_id !== params.salonId
    ) {
      continue;
    }
    const existingMinuteKey = c.hall_minute_key || c.hall_pair_key;
    if (existingMinuteKey !== params.minuteKey) {
      continue;
    }

    const isExistingMix = c.role_source === 'mixed' || c.device_id === 'pc-mix';
    const isExistingRx =
      !isExistingMix &&
      (c.role_source === 'device' ||
        Boolean(c.hall_pair_tracks?.rx1 || c.hall_pair_tracks?.rx2) ||
        c.device_id === 'pc-rx1' ||
        c.device_id === 'pc-rx2' ||
        c.device_id === 'pc-rx1+pc-rx2');

    const isOppositeFormat =
      (params.incomingKind === 'mix' && isExistingRx) ||
      (params.incomingKind === 'rx' && isExistingMix);

    if (isOppositeFormat) {
      c.hall_format_conflict = true;
      c.hall_format_conflict_warning = HALL_FORMAT_CONFLICT_WARNING;
      calls[i] = c;
      conflictFound = true;
    }
  }
  return conflictFound;
}

/**
 * Принимает валидированный файл зальной записи с поддержкой ПК-рекордера:
 * - если имя файла соответствует `seg_YYYYMMDD_HHMM_mix.wav` (моно-комплект):
 *   * `hall_source: 'pc_recorder'`, `device_id: 'pc-mix'`, `role_source: 'mixed'`;
 *   * НЕ участвует в склейке пар `_rx1`/`_rx2`, обработка запускается сразу без ожидания пары и без синхронизации;
 *   * при наличии в той же минуте треков `_rx1`/`_rx2` оба формата обрабатываются независимо,
 *     а записи помечаются предупреждением «конфликт форматов в одной минуте».
 * - если имя файла соответствует `seg_YYYYMMDD_HHMM_rx1.wav` / `seg_YYYYMMDD_HHMM_rx2.wav` (стерео-комплект):
 *   * `rx1` -> Менеджер (`device_id: pc-rx1`), `rx2` -> Гость (`device_id: pc-rx2`), `role_source: 'device'`;
 *   * треки с одинаковой стартовой минутой (`pairKey = YYYYMMDD_HHMM`) и `salon_id` объединяются в одну логическую запись;
 *   * если пришёл первый трек — запись переходит в ожидание `waiting_pair` на `HALL_PAIR_WAIT_MINUTES`;
 *   * если пришёл парный трек — запись объединяется (`hall_pair_status: 'paired'`) и готова к последовательному ASR.
 * - для остальных источников (`dictaphone`, `petlichka`) полностью сохраняется прежний поток `buildAndStoreHallCallRecord`.
 */
export function ingestHallFileWithPairing(params: {
  readDb: () => any;
  writeDb: (data: any) => void;
  saveAudioToCache: (buffer: Buffer, mimeType: string, callId?: string | null, audioUrl?: string | null) => void;
  buffer: Buffer;
  filename: string;
  mimeType: string;
  validation: HallValidationResult;
  hallSource: HallAudioSource;
  hallId?: string;
  deviceId?: string;
  startedAt?: string;
  startedAtLocal?: string;
  startedAtTimezone?: string;
  startedAtOffset?: string;
  startedAtParseStatus: 'parsed' | 'manual_required' | 'confirmed';
  ingestionChannel: 'manual_batch' | 's3_inbox' | 'recorder_api';
  salonId: string;
  salonTimeZone?: string;
  sourceS3Key?: string;
  archiveS3Key?: string;
  nowMs?: number;
  pairWaitMinutes?: number;
  dialogueWindowMeta?: {
    windowId: string;
    segmentIds: string[];
    segmentCount: number;
    archiveKeys: string[];
    windowEndedAt: string;
  };
  onHallConsent?: (call: CallRecord) => Promise<void> | void;
}): HallPairIngestResult {
  const cleanFilename = path.basename(params.filename || 'recording.wav');
  const pcParsed = parsePcRecorderFilename(cleanFilename, params.salonTimeZone);

  // Моно-комплект ПК-рекордера: seg_YYYYMMDD_HHMM_mix.(wav|mp3|m4a)
  // Обрабатывается сразу как одиночный моно-микс (role_source: 'mixed', device_id: 'pc-mix'),
  // никогда не попадает в склейку с _rx1/_rx2.
  if (pcParsed.matched && pcParsed.isMonoMix && pcParsed.pairKey) {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const minuteKey = pcParsed.pairKey;
    const effectiveStartedAt =
      params.startedAtParseStatus === 'confirmed' && params.startedAt
        ? params.startedAt
        : pcParsed.startedAt || params.startedAt || nowIso;
    const effectiveStartedAtLocal =
      params.startedAtParseStatus === 'confirmed' && params.startedAtLocal
        ? params.startedAtLocal
        : pcParsed.startedAtLocal || params.startedAtLocal;
    const effectiveStartedAtTimezone =
      params.startedAtParseStatus === 'confirmed' && params.startedAtTimezone
        ? params.startedAtTimezone
        : pcParsed.startedAtTimezone || params.startedAtTimezone;
    const effectiveStartedAtOffset =
      params.startedAtParseStatus === 'confirmed' && params.startedAtOffset
        ? params.startedAtOffset
        : pcParsed.startedAtOffset || params.startedAtOffset;

    const dbBefore = params.readDb();
    if (!Array.isArray(dbBefore.calls)) dbBefore.calls = [];
    const hasFormatConflict = markSameMinutePcFormatConflict(dbBefore.calls, {
      salonId: params.salonId,
      minuteKey,
      incomingKind: 'mix',
    });
    if (hasFormatConflict) {
      params.writeDb(dbBefore);
    }

    const record = buildAndStoreHallCallRecord({
      ...params,
      hallSource: 'pc_recorder',
      deviceId: 'pc-mix',
      roleSource: 'mixed',
      startedAt: effectiveStartedAt,
      startedAtLocal: effectiveStartedAtLocal,
      startedAtTimezone: effectiveStartedAtTimezone,
      startedAtOffset: effectiveStartedAtOffset,
      startedAtParseStatus: params.startedAtParseStatus === 'confirmed' ? 'confirmed' : 'parsed',
      hallMinuteKey: minuteKey,
      hallFormatConflict: hasFormatConflict,
      hallFormatConflictWarning: hasFormatConflict ? HALL_FORMAT_CONFLICT_WARNING : undefined,
    });

    if (params.onHallConsent) {
      Promise.resolve(params.onHallConsent(record)).catch(() => {});
    }

    return {
      record,
      waitingForPair: false,
      paired: false,
      readyForPipeline: !record.requires_confirmation,
      isMonoMix: true,
      formatConflict: hasFormatConflict,
      formatConflictWarning: hasFormatConflict ? HALL_FORMAT_CONFLICT_WARNING : undefined,
    };
  }

  if (!pcParsed.matched || !pcParsed.rxChannel || !pcParsed.pairKey || !pcParsed.deviceId) {
    const record = buildAndStoreHallCallRecord(params);
    if (params.onHallConsent) {
      Promise.resolve(params.onHallConsent(record)).catch(() => {});
    }
    return {
      record,
      waitingForPair: false,
      paired: false,
      readyForPipeline: !record.requires_confirmation,
    };
  }

  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rxChannel = pcParsed.rxChannel;
  const pairKey = pcParsed.pairKey;
  const effectiveDeviceId: 'pc-rx1' | 'pc-rx2' = rxChannel === 'rx1' ? 'pc-rx1' : 'pc-rx2';
  const effectiveStartedAt =
    params.startedAtParseStatus === 'confirmed' && params.startedAt
      ? params.startedAt
      : pcParsed.startedAt || params.startedAt || nowIso;
  const effectiveStartedAtLocal =
    params.startedAtParseStatus === 'confirmed' && params.startedAtLocal
      ? params.startedAtLocal
      : pcParsed.startedAtLocal || params.startedAtLocal;
  const effectiveStartedAtTimezone =
    params.startedAtParseStatus === 'confirmed' && params.startedAtTimezone
      ? params.startedAtTimezone
      : pcParsed.startedAtTimezone || params.startedAtTimezone;
  const effectiveStartedAtOffset =
    params.startedAtParseStatus === 'confirmed' && params.startedAtOffset
      ? params.startedAtOffset
      : pcParsed.startedAtOffset || params.startedAtOffset;

  const db = params.readDb();
  if (!Array.isArray(db.calls)) db.calls = [];

  const hasFormatConflict = markSameMinutePcFormatConflict(db.calls, {
    salonId: params.salonId,
    minuteKey: pairKey,
    incomingKind: 'rx',
  });

  const partnerIdx = db.calls.findIndex(
    (c: CallRecord) =>
      c.source === 'hall' &&
      c.hall_source === 'pc_recorder' &&
      c.role_source === 'device' &&
      c.hall_pair_key === pairKey &&
      c.salon_id === params.salonId &&
      c.hall_pair_status === 'waiting_pair' &&
      !c.hall_pair_tracks?.[rxChannel]
  );

  const trackMetaBase: Omit<HallPairTrackMeta, 'cacheCallId'> = {
    rxChannel,
    deviceId: effectiveDeviceId,
    filename: cleanFilename,
    sha256: params.validation.sha256,
    mimeType: params.mimeType,
    durationSeconds: Math.round(params.validation.durationSeconds || 0),
    fileSizeBytes: params.validation.fileSizeBytes,
    segmentCount: params.validation.segmentCount,
    sourceS3Key: params.sourceS3Key,
    archiveS3Key: params.archiveS3Key,
    receivedAt: nowIso,
  };

  if (partnerIdx !== -1) {
    const existing: CallRecord = db.calls[partnerIdx];
    const callId = existing.call_id;
    const trackCacheId = `${callId}__${rxChannel}`;
    const trackMeta: HallPairTrackMeta = {
      ...trackMetaBase,
      cacheCallId: trackCacheId,
    };

    params.saveAudioToCache(params.buffer, params.mimeType, trackCacheId, null);
    if (rxChannel === 'rx1') {
      // Для проигрывателя в карточке держим основным трек менеджера (rx1)
      params.saveAudioToCache(params.buffer, params.mimeType, callId, existing.audio_url || null);
    }

    const updatedTracks = {
      ...(existing.hall_pair_tracks || {}),
      [rxChannel]: trackMeta,
    };
    const rx1Meta = updatedTracks.rx1;
    const rx2Meta = updatedTracks.rx2;
    const totalSegments = (rx1Meta?.segmentCount || 0) + (rx2Meta?.segmentCount || 0);
    const totalDuration = Math.max(rx1Meta?.durationSeconds || 0, rx2Meta?.durationSeconds || 0);
    const totalSize = (rx1Meta?.fileSizeBytes || 0) + (rx2Meta?.fileSizeBytes || 0);
    const combinedFilenames = [rx1Meta?.filename, rx2Meta?.filename].filter(Boolean).join(' + ');
    const mergedHashes = Array.from(
      new Set([
        ...(existing.hall_pair_sha256s || (existing.audio_sha256 ? [existing.audio_sha256] : [])),
        params.validation.sha256,
      ])
    );

    existing.hall_source = 'pc_recorder';
    existing.role_source = 'device';
    existing.device_id = 'pc-rx1+pc-rx2';
    existing.operator_name = 'ПК-рекордер (pc-rx1 + pc-rx2)';
    existing.client_phone_masked = 'pc-rx1+pc-rx2';
    existing.hall_pair_tracks = updatedTracks;
    existing.hall_pair_sha256s = mergedHashes;
    existing.hall_pair_status = 'paired';
    existing.hall_pair_wait_until = undefined;
    existing.hall_missing_pair_track = false;
    existing.hall_missing_pair_note = undefined;
    existing.duration_seconds = totalDuration;
    existing.file_size_bytes = totalSize;
    existing.segment_count = totalSegments;
    existing.original_filename = combinedFilenames || cleanFilename;
    existing.requires_confirmation = false;
    existing.status = 'processing';
    existing.transcription_status = `Зальная запись: расшифровка 0/${totalSegments} сегментов`;
    existing.transcript = 'Обработка парной зальной записи ПК-рекордера (rx1 + rx2)...';
    existing.summary = 'Оба трека ПК-рекордера (rx1 + rx2) получены и поставлены в очередь расшифровки и синхронизации.';
    existing.operator_comment =
      'Пара треков ПК-рекордера (rx1=Менеджер, rx2=Гость) собрана — запуск последовательной расшифровки и синхронизации по контрольной отметке.';
    existing.consent_status = 'active';
    existing.consent_method = 'hall_signage';
    existing.hall_minute_key = pairKey;
    const effectivePairConflict = Boolean(hasFormatConflict || existing.hall_format_conflict);
    if (effectivePairConflict) {
      existing.hall_format_conflict = true;
      existing.hall_format_conflict_warning = HALL_FORMAT_CONFLICT_WARNING;
    }

    db.calls[partnerIdx] = existing;
    params.writeDb(db);

    return {
      record: existing,
      waitingForPair: false,
      paired: true,
      readyForPipeline: true,
      rxChannel,
      formatConflict: effectivePairConflict,
      formatConflictWarning: effectivePairConflict ? HALL_FORMAT_CONFLICT_WARNING : undefined,
    };
  }

  // Первый трек пары — создаём запись в режиме ожидания парного трека (HALL_PAIR_WAIT_MINUTES)
  const callId = generateHallCallId();
  const audioUrl = `/api/megafon-ats/record-proxy?callId=${encodeURIComponent(callId)}`;
  const trackCacheId = `${callId}__${rxChannel}`;
  const trackMeta: HallPairTrackMeta = {
    ...trackMetaBase,
    cacheCallId: trackCacheId,
  };
  const waitMinutes = params.pairWaitMinutes ?? getHallRuntimeLimits().pairWaitMinutes;
  const waitUntilIso = new Date(nowMs + waitMinutes * 60_000).toISOString();
  const expectedPartner = rxChannel === 'rx1' ? 'rx2' : 'rx1';
  const hallDisplay = params.hallId ? `Зал ${params.hallId}` : 'Зал';
  const roleLabel = rxChannel === 'rx1' ? 'Менеджер' : 'Гость';
  const deviceDisplay = `ПК-рекордер (${effectiveDeviceId})`;

  const newRecord: CallRecord = {
    call_id: callId,
    timestamp: effectiveStartedAt,
    duration_seconds: Math.round(params.validation.durationSeconds || 0),
    model_used: 'GigaChat:Ultra',
    transcript: `Получен трек ${effectiveDeviceId} (${roleLabel}). Ожидание парного трека ${expectedPartner} (таймаут ${waitMinutes} мин)...`,
    summary: `ПК-рекордер: получен трек ${effectiveDeviceId}, ожидание парного трека ${expectedPartner}.`,
    booking_status: 'консультация',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'нейтральный',
      tone_manager: 'нейтральный',
      call_outcome: 'консультация',
      booking_status: 'консультация',
      client_issue: `${hallDisplay} — ${deviceDisplay}`,
    },
    trigger_phrases: [],
    recommendations: [],
    operator_score: null,
    operator_comment: `Ожидание парного трека (${expectedPartner}) до ${waitMinutes} мин. Если второй трек не поступит, запись будет обработана как одиночный трек с пометкой «${HALL_MISSING_PAIR_NOTE}» без оценки.`,
    client_name: hallDisplay,
    operator_name: deviceDisplay,
    client_phone_masked: effectiveDeviceId,
    audio_url: audioUrl,
    status: 'needs_transcription',
    transcription_status: `Ожидает парный трек (${expectedPartner}, до ${waitMinutes} мин)`,
    source: 'hall',
    hall_source: 'pc_recorder',
    role_source: 'device',
    hall_id: params.hallId?.trim() || undefined,
    device_id: effectiveDeviceId,
    started_at: effectiveStartedAt,
    started_at_local: effectiveStartedAtLocal,
    started_at_timezone: effectiveStartedAtTimezone,
    started_at_offset: effectiveStartedAtOffset,
    audio_sha256: params.validation.sha256,
    original_filename: cleanFilename,
    file_size_bytes: params.validation.fileSizeBytes,
    segment_count: params.validation.segmentCount,
    requires_confirmation: false,
    started_at_parse_status: params.startedAtParseStatus === 'confirmed' ? 'confirmed' : 'parsed',
    hall_inbox_s3_key: params.sourceS3Key,
    hall_archive_s3_key: params.archiveS3Key,
    hall_ingestion_channel: params.ingestionChannel,
    hall_pair_key: pairKey,
    hall_minute_key: pairKey,
    hall_pair_status: 'waiting_pair',
    hall_pair_wait_until: waitUntilIso,
    hall_pair_tracks: {
      [rxChannel]: trackMeta,
    },
    hall_pair_sha256s: [params.validation.sha256],
    ...(hasFormatConflict
      ? {
          hall_format_conflict: true,
          hall_format_conflict_warning: HALL_FORMAT_CONFLICT_WARNING,
        }
      : {}),
    type: 'incoming',
    is_answered: true,
    salon_id: params.salonId,
    consent_status: 'active',
    consent_method: 'hall_signage',
  };

  params.saveAudioToCache(params.buffer, params.mimeType, trackCacheId, null);
  params.saveAudioToCache(params.buffer, params.mimeType, callId, audioUrl);

  db.calls.unshift(newRecord);
  params.writeDb(db);

  if (params.onHallConsent) {
    Promise.resolve(params.onHallConsent(newRecord)).catch(() => {});
  }

  return {
    record: newRecord,
    waitingForPair: true,
    paired: false,
    readyForPipeline: false,
    rxChannel,
    formatConflict: hasFormatConflict,
    formatConflictWarning: hasFormatConflict ? HALL_FORMAT_CONFLICT_WARNING : undefined,
  };
}

/**
 * Сохраняет зашифрованный архивный ключ S3 (.enc) для зальной записи и конкретного трека ПК-рекордера (`rx1` / `rx2`).
 */
export function setHallTrackArchiveKey(params: {
  readDb: () => any;
  writeDb: (data: any) => void;
  callId: string;
  archiveS3Key: string;
  encrypted?: boolean;
  rxChannel?: 'rx1' | 'rx2';
}): void {
  const db = params.readDb();
  const idx = (db.calls || []).findIndex((c: CallRecord) => c.call_id === params.callId);
  if (idx === -1) return;

  const call: CallRecord = db.calls[idx];
  if (params.rxChannel && call.hall_pair_tracks?.[params.rxChannel]) {
    call.hall_pair_tracks[params.rxChannel]!.archiveS3Key = params.archiveS3Key;
  }
  if (!call.hall_archive_s3_key || !params.rxChannel || params.rxChannel === 'rx1') {
    call.hall_archive_s3_key = params.archiveS3Key;
  }
  if (params.encrypted) {
    call.audio_archive_encrypted = true;
  }
  db.calls[idx] = call;
  params.writeDb(db);
}

/**
 * Проверяет записи ПК-рекордера в статусе `waiting_pair`, чей таймаут `HALL_PAIR_WAIT_MINUTES` истёк,
 * переводит их в одиночную обработку с пометкой «второй трек не получен» (без оценки, класс H-B/фрагмент)
 * и ставит в последовательную очередь ASR.
 */
export function releaseExpiredWaitingHallPairs(params: {
  readDb: () => any;
  writeDb: (data: any) => void;
  appendLog: (
    type: LogEntry['type'],
    module: LogEntry['module'],
    message: string,
    details?: string
  ) => void;
  enqueueCall: (callId: string) => void;
  nowMs?: number;
}): CallRecord[] {
  const nowMs = params.nowMs ?? Date.now();
  const db = params.readDb();
  if (!Array.isArray(db.calls)) return [];

  const released: CallRecord[] = [];
  let changed = false;

  for (let i = 0; i < db.calls.length; i++) {
    const call: CallRecord = db.calls[i];
    if (
      call.source !== 'hall' ||
      call.hall_source !== 'pc_recorder' ||
      call.hall_pair_status !== 'waiting_pair' ||
      !call.hall_pair_wait_until
    ) {
      continue;
    }

    const deadlineMs = Date.parse(call.hall_pair_wait_until);
    if (!Number.isFinite(deadlineMs) || nowMs < deadlineMs) {
      continue;
    }

    const segTotal = call.segment_count || 1;
    call.hall_pair_status = 'single_track_timeout';
    call.hall_missing_pair_track = true;
    call.hall_missing_pair_note = HALL_MISSING_PAIR_NOTE;
    call.operator_score = null;
    call.status = 'processing';
    call.transcription_status = `Зальная запись: расшифровка 0/${segTotal} сегментов (${HALL_MISSING_PAIR_NOTE})`;
    call.transcript = `Парный трек не поступил за отведённое время (${HALL_MISSING_PAIR_NOTE}). Запуск расшифровки одиночного трека ${call.device_id || 'pc-rx'}...`;
    call.operator_comment = `Второй трек не получен — оценка не выставляется. Запуск расшифровки одиночного трека (${call.device_id || 'pc-rx'}).`;

    db.calls[i] = call;
    released.push(call);
    changed = true;
  }

  if (changed) {
    params.writeDb(db);
    for (const call of released) {
      params.appendLog(
        'warning',
        'hall',
        `[Hall Pair Timeout] Для записи ПК-рекордера ${call.call_id} (${call.hall_pair_key || 'n/a'}, трек ${call.device_id || 'pc-rx'}) истёк таймаут ожидания парного трека — запуск обработки одиночного трека («${HALL_MISSING_PAIR_NOTE}», без оценки).`
      );
      params.enqueueCall(call.call_id);
    }
  }

  return released;
}

export function createHallRouter(deps: HallRouterDeps): Router {
  const router = Router();
  const auditAccess = deps.auditAccess ?? logAccess;
  const hallIngestRateLimiter = deps.hallIngestRateLimiter || new HallIngestRateLimiter();
  const pipelineQueue: HallSequentialPipelineQueue =
    deps.pipelineQueue ||
    createHallSequentialPipelineQueue(async (callId) => {
      await deps.triggerPipeline(callId);
    });

  /**
   * POST /api/hall/audio/batch
   * Ручная пакетная загрузка нескольких WAV/MP3 зальных записей (диктофон / петличка).
   * Доступно исключительно ролям admin и manager.
   */
  router.post(
    '/audio/batch',
    requireRole(['admin', 'manager']),
    handleMulterUpload(
      hallUpload.fields([
        { name: 'files', maxCount: 20 },
        { name: 'file', maxCount: 20 },
      ])
    ),
    async (req: Request, res: Response) => {
      try {
        const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
        const uploadedFiles: Express.Multer.File[] = [
          ...(Array.isArray(filesMap.files) ? filesMap.files : []),
          ...(Array.isArray(filesMap.file) ? filesMap.file : []),
        ];

        if (uploadedFiles.length === 0) {
          return res.status(400).json({
            error: 'Не выбраны аудиофайлы для загрузки (ожидаются WAV или MP3 в поле files).',
          });
        }

        const hallSource = normalizeHallSource(req.body?.hall_source);
        const hallId = typeof req.body?.hall_id === 'string' ? req.body.hall_id.trim() : undefined;
        const deviceId = typeof req.body?.device_id === 'string' ? req.body.device_id.trim() : undefined;
        const manualStartedAtRaw =
          typeof req.body?.started_at === 'string' ? req.body.started_at.trim() : '';

        // Правило часовых поясов для ручного started_at:
        // - строка с явным смещением (+04:00) или Z канонизируется в UTC как есть;
        // - наивная строка (без зоны) трактуется как локальное время салона (SALON_TIMEZONE), а не как UTC.
        const salonTimeZone = resolveReportTimeZone();
        let manualStartedAtIso: string | undefined;
        let manualStartedAtLocal: string | undefined;
        let manualStartedAtTimezone: string | undefined;
        let manualStartedAtOffset: string | undefined;
        if (manualStartedAtRaw) {
          const parsedManual = parseHallStartedAtInput(manualStartedAtRaw, salonTimeZone);
          if (!parsedManual.valid) {
            return res.status(400).json({
              error: 'Некорректный формат поля started_at. Используйте ISO 8601 (с зоной или в локальном времени салона) или ДД.ММ.ГГГГ ЧЧ:ММ.',
            });
          }
          manualStartedAtIso = parsedManual.utcIso;
          manualStartedAtLocal = parsedManual.localIsoWithOffset;
          manualStartedAtTimezone = parsedManual.timeZone;
          manualStartedAtOffset = parsedManual.offset;
        }

        const user = getCurrentUser(req);
        const salonId = user?.salon_id || resolveInstanceSalonId();
        const salonName = deps.getSalonName();
        const db = deps.readDb();
        const existingCalls: CallRecord[] = Array.isArray(db.calls) ? [...db.calls] : [];
        const batchSeenHashes = new Set<string>();
        const s3Client = getArchiveS3Client();

        const results: Array<{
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
          formatConflict?: boolean;
          formatConflictWarning?: string;
          archiveS3Key?: string;
          error?: string;
        }> = [];

        let accepted = 0;
        let waitingPair = 0;
        let awaitingConfirmation = 0;
        let duplicates = 0;
        let rejected = 0;

        for (const file of uploadedFiles) {
          const originalName = Buffer.from(file.originalname || 'recording.wav', 'latin1').toString('utf8');
          const safeFilename = path.basename(originalName || file.originalname || 'recording.wav');

          const validation = validateHallAudioFile({
            buffer: file.buffer,
            filename: safeFilename,
            mimeType: file.mimetype,
            existingCalls,
          });

          // Проверка дубликатов внутри текущего пакета
          if (validation.valid && batchSeenHashes.has(validation.sha256)) {
            duplicates += 1;
            deps.appendLog(
              'warning',
              'hall',
              `[Hall Batch] Повторный файл "${safeFilename}" внутри одного пакета загрузки отклонён (SHA-256 ${validation.sha256.slice(0, 12)}…).`,
              `user=${user?.username || 'unknown'}`
            );
            results.push({
              filename: safeFilename,
              status: 'duplicate',
              sha256: validation.sha256,
              error: `Дубликат аудиофайла внутри текущего пакета (SHA-256 ${validation.sha256.slice(0, 12)}…).`,
            });
            continue;
          }

          if (!validation.valid) {
            const isDup = validation.errorCode === 'duplicate_sha256';
            if (isDup) duplicates += 1;
            else rejected += 1;

            deps.appendLog(
              isDup ? 'warning' : 'error',
              'hall',
              `[Hall Batch] Отклонён файл "${safeFilename}" (${getHallSourceLabel(hallSource)}): ${validation.errorMessage}`,
              `user=${user?.username || 'unknown'}, sha256=${validation.sha256 || 'n/a'}`
            );

            if (validation.triggerVkAlert) {
              const vkText = formatHallLongRecordingVkAlert({
                filename: safeFilename,
                durationSeconds: validation.durationSeconds,
                hallId,
                deviceId,
                hallSource,
                salonName,
              });
              await deps.sendVkAlert(vkText).catch(() => {});
            }

            results.push({
              filename: safeFilename,
              status: isDup ? 'duplicate' : 'rejected',
              sha256: validation.sha256,
              durationSeconds: validation.durationSeconds,
              error: validation.errorMessage,
            });
            continue;
          }

          batchSeenHashes.add(validation.sha256);

          // Определение started_at из имени файла (REC_20261207_091530.wav или seg_20261207_0915_rx1.wav в SALON_TIMEZONE)
          const parsedFromName = parseStartedAtFromFilename(safeFilename, salonTimeZone);
          let resolvedStartedAt: string | undefined;
          let resolvedStartedAtLocal: string | undefined;
          let resolvedStartedAtTimezone: string | undefined;
          let resolvedStartedAtOffset: string | undefined;
          let startedAtParseStatus: 'parsed' | 'manual_required' | 'confirmed' = 'manual_required';

          if (parsedFromName.parsed && parsedFromName.startedAt) {
            resolvedStartedAt = parsedFromName.startedAt;
            resolvedStartedAtLocal = parsedFromName.startedAtLocal;
            resolvedStartedAtTimezone = parsedFromName.startedAtTimezone;
            resolvedStartedAtOffset = parsedFromName.startedAtOffset;
            startedAtParseStatus = 'parsed';
          } else if (manualStartedAtIso) {
            resolvedStartedAt = manualStartedAtIso;
            resolvedStartedAtLocal = manualStartedAtLocal;
            resolvedStartedAtTimezone = manualStartedAtTimezone;
            resolvedStartedAtOffset = manualStartedAtOffset;
            startedAtParseStatus = 'confirmed';
          }

          const effectiveHallSource: HallAudioSource = parsedFromName.pcRecorder?.matched
            ? 'pc_recorder'
            : hallSource;
          const effectiveDeviceId = parsedFromName.pcRecorder?.deviceId || deviceId;

          const mimeType =
            file.mimetype && file.mimetype !== 'application/octet-stream'
              ? file.mimetype
              : getHallAudioMimeType(validation.format);

          const ingested = ingestHallFileWithPairing({
            readDb: deps.readDb,
            writeDb: deps.writeDb,
            saveAudioToCache: deps.saveAudioToCache,
            buffer: file.buffer,
            filename: safeFilename,
            mimeType,
            validation,
            hallSource: effectiveHallSource,
            hallId,
            deviceId: effectiveDeviceId,
            startedAt: resolvedStartedAt,
            startedAtLocal: resolvedStartedAtLocal,
            startedAtTimezone: resolvedStartedAtTimezone,
            startedAtOffset: resolvedStartedAtOffset,
            startedAtParseStatus,
            ingestionChannel: 'manual_batch',
            salonId,
            salonTimeZone,
            onHallConsent: deps.onHallConsent,
          });
          const record = ingested.record;

          // Актуализируем список existingCalls из БД, чтобы парные файлы и SHA-256 внутри одного пакета виделись сразу
          const latestCallsSnapshot = deps.readDb().calls;
          if (Array.isArray(latestCallsSnapshot)) {
            existingCalls.length = 0;
            existingCalls.push(...latestCallsSnapshot);
          }

          // Если настроено S3 Timeweb, сохраняем копию оригинала в архивную структуру с клиентским шифрованием AES-256-GCM (.enc)
          let archiveS3Key: string | undefined;
          if (s3Client) {
            try {
              const targetArchiveKey = buildHallArchiveS3Key({
                keyPrefix: s3Client.keyPrefix,
                startedAt: record.started_at || resolvedStartedAt,
                hallId,
                callId: record.call_id,
                filename: safeFilename,
              });
              const uploadedEnc = await uploadEncryptedAudioOriginalToS3({
                s3Key: targetArchiveKey,
                buffer: file.buffer,
                mimeType,
                originalFilename: safeFilename,
                sha256: validation.sha256,
                metadata: {
                  source: 'hall',
                  'hall-source': effectiveHallSource,
                  'hall-id': hallId || '',
                  'device-id': effectiveDeviceId || '',
                  'call-id': record.call_id,
                  sha256: validation.sha256,
                },
              });
              archiveS3Key = uploadedEnc.s3Key;
              setHallTrackArchiveKey({
                readDb: deps.readDb,
                writeDb: deps.writeDb,
                callId: record.call_id,
                archiveS3Key,
                encrypted: true,
                rxChannel: ingested.rxChannel,
              });
            } catch (s3Err: any) {
              deps.appendLog(
                'warning',
                'hall',
                `[Hall Batch] Запись ${record.call_id} сохранена локально, но не удалось зашифровать и заархивировать оригинал в S3: ${s3Err?.message || s3Err}`
              );
              archiveS3Key = undefined;
            }
          }

          if (ingested.formatConflict) {
            deps.appendLog(
              'warning',
              'hall',
              `[Hall Batch] Предупреждение (${ingested.formatConflictWarning || HALL_FORMAT_CONFLICT_WARNING}): для файла "${safeFilename}" (${effectiveDeviceId || 'pc-mix'}, ID=${record.call_id}) обнаружены треки другого формата ПК-рекордера в той же минуте. Треки обработаны раздельно, проверьте настройку ноутбука ресепшена.`,
              `user=${user?.username || 'unknown'}, sha256=${validation.sha256}`
            );
          }

          if (ingested.waitingForPair) {
            waitingPair += 1;
            deps.appendLog(
              'info',
              'hall',
              `[Hall Batch] Принят трек ПК-рекордера "${safeFilename}" (${effectiveDeviceId}, ID=${record.call_id}) — ожидание парного трека (pairKey=${record.hall_pair_key}).`,
              `user=${user?.username || 'unknown'}, sha256=${validation.sha256}`
            );
            results.push({
              filename: safeFilename,
              status: 'waiting_pair',
              callId: record.call_id,
              sha256: validation.sha256,
              segmentCount: validation.segmentCount,
              durationSeconds: validation.durationSeconds,
              startedAt: record.started_at || resolvedStartedAt,
              requiresConfirmation: false,
              waitingForPair: true,
              rxChannel: ingested.rxChannel,
              formatConflict: ingested.formatConflict,
              formatConflictWarning: ingested.formatConflictWarning,
              archiveS3Key,
            });
          } else if (record.requires_confirmation) {
            awaitingConfirmation += 1;
            deps.appendLog(
              'warning',
              'hall',
              `[Hall Batch] Загружен файл "${safeFilename}" (${getHallSourceLabel(effectiveHallSource)}, ID=${record.call_id}) — требуется подтверждение started_at в UI.`,
              `user=${user?.username || 'unknown'}, sha256=${validation.sha256}`
            );
            results.push({
              filename: safeFilename,
              status: 'awaiting_confirmation',
              callId: record.call_id,
              sha256: validation.sha256,
              segmentCount: validation.segmentCount,
              durationSeconds: validation.durationSeconds,
              requiresConfirmation: true,
              archiveS3Key,
            });
          } else {
            accepted += 1;
            deps.appendLog(
              'success',
              'hall',
              ingested.paired
                ? `[Hall Batch] Собрана пара треков ПК-рекордера "${safeFilename}" (ID=${record.call_id}, всего ${record.segment_count} сегм.) — поставлена в последовательную очередь обработки.`
                : `[Hall Batch] Принят файл "${safeFilename}" (${getHallSourceLabel(effectiveHallSource)}, ${validation.segmentCount} сегм., ID=${record.call_id}) — поставлен в последовательную очередь обработки.`,
              `user=${user?.username || 'unknown'}, startedAt=${record.started_at || resolvedStartedAt}, sha256=${validation.sha256}`
            );
            pipelineQueue.enqueue(record.call_id, { channel: 'manual_batch' });
            results.push({
              filename: safeFilename,
              status: 'accepted',
              callId: record.call_id,
              sha256: validation.sha256,
              segmentCount: record.segment_count || validation.segmentCount,
              durationSeconds: record.duration_seconds || validation.durationSeconds,
              startedAt: record.started_at || resolvedStartedAt,
              requiresConfirmation: false,
              paired: ingested.paired,
              rxChannel: ingested.rxChannel,
              formatConflict: ingested.formatConflict,
              formatConflictWarning: ingested.formatConflictWarning,
              archiveS3Key,
            });
          }
        }

        await auditAccess(
          user?.username || 'Пользователь',
          'write',
          'Пакетная загрузка зальных аудиозаписей',
          req.ip || '127.0.0.1',
          {
            category: 'call',
            role: user?.role,
            userId: user?.id,
            details: `Всего: ${uploadedFiles.length}, принято: ${accepted}, ожидает пару: ${waitingPair}, требует подтверждения: ${awaitingConfirmation}, дубликатов: ${duplicates}, отклонено: ${rejected}`,
          }
        );

        return res.json({
          success: true,
          summary: {
            total: uploadedFiles.length,
            accepted,
            waitingPair,
            awaitingConfirmation,
            duplicates,
            rejected,
          },
          pipelineQueue: pipelineQueue.getStatus(),
          results,
        });
      } catch (err: any) {
        deps.appendLog('error', 'hall', `[Hall Batch] Критическая ошибка загрузки: ${err?.message || err}`);
        return res.status(500).json({ error: err?.message || 'Ошибка загрузки зальных записей.' });
      }
    }
  );

  /**
   * POST /api/hall/audio/:id/confirm
   * Ручное подтверждение даты/времени начала записи (started_at) и запуск конвейера обработки.
   */
  router.post(
    '/audio/:id/confirm',
    requireRole(['admin', 'manager']),
    async (req: Request, res: Response) => {
      try {
        const callId = req.params.id;
        const startedAtRaw = typeof req.body?.started_at === 'string' ? req.body.started_at.trim() : '';
        if (!startedAtRaw) {
          return res.status(400).json({ error: 'Укажите дату и время начала записи (started_at).' });
        }

        // Правило часовых поясов для ручного подтверждения started_at:
        // - строка с явным смещением (+04:00) или Z канонизируется в UTC как есть;
        // - наивная строка без зоны трактуется строго как локальное время салона (SALON_TIMEZONE), а не как UTC.
        const parsedStarted = parseHallStartedAtInput(startedAtRaw);
        if (!parsedStarted.valid) {
          return res.status(400).json({ error: 'Некорректный формат даты и времени started_at.' });
        }

        const db = deps.readDb();
        const callIdx = (db.calls || []).findIndex((c: CallRecord) => c.call_id === callId);
        if (callIdx === -1) {
          return res.status(404).json({ error: 'Запись не найдена.' });
        }

        const call: CallRecord = db.calls[callIdx];
        if (call.source !== 'hall') {
          return res.status(400).json({ error: 'Подтверждение started_at применимо только к зальным записям.' });
        }

        const user = getCurrentUser(req);
        if (user?.salon_id && call.salon_id && user.salon_id !== call.salon_id) {
          return res.status(403).json({ error: 'Нет доступа к записи другого филиала.' });
        }

        const startedAtIso = parsedStarted.utcIso;
        const updatedHallId =
          typeof req.body?.hall_id === 'string' && req.body.hall_id.trim()
            ? req.body.hall_id.trim()
            : call.hall_id;
        const updatedDeviceId =
          typeof req.body?.device_id === 'string' && req.body.device_id.trim()
            ? req.body.device_id.trim()
            : call.device_id;
        const updatedHallSource =
          typeof req.body?.hall_source === 'string' && req.body.hall_source.trim()
            ? normalizeHallSource(req.body.hall_source)
            : call.hall_source || 'dictaphone';

        const sourceLabel = getHallSourceLabel(updatedHallSource);
        call.started_at = startedAtIso;
        call.started_at_local = parsedStarted.localIsoWithOffset;
        call.started_at_timezone = parsedStarted.timeZone;
        call.started_at_offset = parsedStarted.offset;
        call.timestamp = startedAtIso;
        call.hall_id = updatedHallId;
        call.device_id = updatedDeviceId;
        call.hall_source = updatedHallSource;
        call.client_name = updatedHallId ? `Зал ${updatedHallId}` : 'Зал';
        call.operator_name = updatedDeviceId ? `${sourceLabel} (${updatedDeviceId})` : sourceLabel;
        if (updatedDeviceId) call.client_phone_masked = updatedDeviceId;
        call.requires_confirmation = false;
        call.started_at_parse_status = 'confirmed';
        call.status = 'processing';
        call.transcription_status = undefined;
        call.transcript = 'Обработка аудио...';
        call.summary = 'Дата и время подтверждены — запись поставлена в очередь расшифровки и оценки.';
        call.operator_comment = 'Время начала подтверждено вручную — запуск конвейера обработки...';

        db.calls[callIdx] = call;
        deps.writeDb(db);

        deps.appendLog(
          'success',
          'hall',
          `[Hall Confirm] Запись ${callId} подтверждена (started_at=${startedAtIso}) пользователем ${user?.username || 'system'}. Запущен анализ.`
        );

        await auditAccess(
          user?.username || 'Пользователь',
          'write',
          `Подтверждение зальной записи ${callId}`,
          req.ip || '127.0.0.1',
          {
            category: 'call',
            role: user?.role,
            userId: user?.id,
            details: `started_at=${startedAtIso}, hall_id=${updatedHallId || '—'}, device_id=${updatedDeviceId || '—'}`,
          }
        );

        pipelineQueue.enqueue(callId, { channel: 'confirm' });

        return res.json({ success: true, call, pipelineQueue: pipelineQueue.getStatus() });
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Ошибка подтверждения записи.' });
      }
    }
  );

  /**
   * Middleware для PUT/POST /api/hall/recorder/upload:
   * поддерживает как multipart/form-data (поле file/files), так и прямой бинарный PUT (audio/wav, audio/mpeg).
   */
  const parseRecorderUploadMiddleware = (req: Request, res: Response, next: NextFunction) => {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('multipart/form-data')) {
      return handleMulterUpload(
        hallUpload.fields([
          { name: 'file', maxCount: 1 },
          { name: 'files', maxCount: 1 },
        ])
      )(req, res, next);
    }

    // Raw binary body support (для прямого PUT /api/hall/recorder/upload)
    if (Buffer.isBuffer(req.body)) {
      return next();
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      totalBytes += chunk.length;
      const runtimeLimits = getHallRuntimeLimits();
      if (totalBytes > runtimeLimits.maxFileSizeBytes) {
        aborted = true;
        res.status(413).json({
          error: `Размер загружаемого файла превышает лимит ${runtimeLimits.maxFileSizeMb} МБ.`,
        });
        req.destroy();
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    req.on('end', () => {
      if (aborted) return;
      (req as any).rawRecorderBuffer = Buffer.concat(chunks);
      next();
    });

    req.on('error', (err) => {
      if (aborted) return;
      res.status(400).json({ error: `Ошибка чтения тела запроса: ${err.message}` });
    });
  };

  /**
   * PUT / POST /api/hall/recorder/upload
   * Загрузка файла с телефона-рекордера по отдельному write-only ключу (или авторизованной сессии):
   *   - ключ объекта в S3: hall-inbox/${device_id}/YYYYMMDD_HHMMSS_${uuid}<ext>
   *   - device_id обязателен (приоритетно из токена ключа; для файлов без device_id — из токена/сессии)
   *   - If-None-Match: * при PutObject (при коллизии ключа возвращает 412 PreconditionFailed)
   */
  const handleRecorderUpload = async (req: Request, res: Response) => {
    try {
      const readCfg = deps.readConfigStore ?? readStore;
      const writeCfg = deps.writeConfigStore ?? writeStore;
      const store = await readCfg();
      const { keyId, secret } = extractRecorderCredentials(req);
      const sessionUser = getCurrentUser(req);

      let authCfg = store.config.hallRecorderAuth;
      let authChannel: 'recorder_key' | 'session' = 'recorder_key';

      if (keyId || secret) {
        if (!verifyHallRecorderKeyCredentials(authCfg, keyId, secret)) {
          deps.appendLog(
            'warning',
            'hall',
            `[Recorder API] Отклонена попытка загрузки с недействительным или отозванным write-only ключом (keyId=${keyId || 'отсутствует'}, IP=${req.ip || 'unknown'}).`
          );
          return res.status(401).json({
            error: 'Недействительный или отключённый ключ загрузки рекордера.',
          });
        }
      } else if (
        sessionUser &&
        (sessionUser.role === 'admin' || sessionUser.role === 'manager')
      ) {
        authChannel = 'session';
      } else if (sessionUser) {
        deps.appendLog(
          'warning',
          'hall',
          `[Recorder API] Отклонена попытка загрузки от роли "${sessionUser.role}" без прав управляющего/администратора (user=${sessionUser.username}, IP=${req.ip || 'unknown'}).`
        );
        return res.status(403).json({
          error: `Доступ запрещён для роли "${sessionUser.role}". Загрузка через сессию доступна только управляющему и администратору.`,
        });
      } else {
        deps.appendLog(
          'warning',
          'hall',
          `[Recorder API] Отклонена попытка загрузки без учётных данных рекордера или сессии (IP=${req.ip || 'unknown'}).`
        );
        return res.status(401).json({
          error: 'Требуется действующий write-only ключ рекордера или авторизованная сессия.',
        });
      }

      const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const multipartFile =
        (Array.isArray(filesMap.file) ? filesMap.file[0] : undefined) ||
        (Array.isArray(filesMap.files) ? filesMap.files[0] : undefined);

      const rawBuffer: Buffer | undefined = multipartFile?.buffer
        ? multipartFile.buffer
        : Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.isBuffer((req as any).rawRecorderBuffer)
        ? (req as any).rawRecorderBuffer
        : undefined;

      if (!rawBuffer || rawBuffer.length === 0) {
        return res.status(400).json({ error: 'Аудиофайл не передан в запросе (поле file или бинарное тело).' });
      }

      const headerFilename =
        typeof req.headers['x-filename'] === 'string'
          ? req.headers['x-filename']
          : typeof req.headers['x-file-name'] === 'string'
          ? req.headers['x-file-name']
          : typeof req.query?.filename === 'string'
          ? req.query.filename
          : '';

      const rawOriginalName = multipartFile?.originalname
        ? Buffer.from(multipartFile.originalname, 'latin1').toString('utf8')
        : headerFilename || 'recording.wav';

      const safeFilename = path
        .basename(rawOriginalName || 'recording.wav')
        .replace(/[^a-zA-Z0-9._-]/g, '_');

      const rawMimeType =
        multipartFile?.mimetype ||
        (typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].split(';')[0].trim() : '');

      const reqHallSource =
        typeof req.body?.hall_source === 'string'
          ? req.body.hall_source
          : typeof req.headers['x-hall-source'] === 'string'
          ? req.headers['x-hall-source']
          : typeof req.query?.hall_source === 'string'
          ? req.query.hall_source
          : undefined;

      const hallSource = normalizeHallSource(
        reqHallSource || authCfg?.defaultHallSource || 'dictaphone'
      );

      const reqHallId =
        (typeof req.body?.hall_id === 'string' && req.body.hall_id.trim()) ||
        (typeof req.headers['x-hall-id'] === 'string' && req.headers['x-hall-id'].trim()) ||
        (typeof req.query?.hall_id === 'string' && req.query.hall_id.trim()) ||
        '';
      const hallId = reqHallId || authCfg?.hallId || '';

      const reqDeviceId =
        (typeof req.body?.device_id === 'string' && req.body.device_id.trim()) ||
        (typeof req.headers['x-device-id'] === 'string' && req.headers['x-device-id'].trim()) ||
        (typeof req.query?.device_id === 'string' && req.query.device_id.trim()) ||
        '';

      // device_id обязателен: приоритет — device_id, привязанный к токену ключа;
      // при отсутствии device_id в запросе — устройство из токена (deviceId/keyId) или сессии.
      const tokenBoundDeviceId = authChannel === 'recorder_key' ? (authCfg?.deviceId || '').trim() : '';
      const sessionFallbackDeviceId =
        authChannel === 'recorder_key'
          ? (authCfg?.keyId || '').trim()
          : (sessionUser?.username || sessionUser?.id || '').trim();
      const rawResolvedDeviceId = tokenBoundDeviceId || reqDeviceId || sessionFallbackDeviceId;
      const resolvedDeviceId = sanitizeHallDeviceId(rawResolvedDeviceId);

      if (!resolvedDeviceId) {
        return res.status(400).json({
          error: 'device_id обязателен для загрузки (задайте device_id в токене ключа рекордера, сессии или запросе).',
        });
      }

      const startedAtRaw =
        (typeof req.body?.started_at === 'string' && req.body.started_at.trim()) ||
        (typeof req.headers['x-started-at'] === 'string' && req.headers['x-started-at'].trim()) ||
        (typeof req.query?.started_at === 'string' && req.query.started_at.trim()) ||
        '';

      const salonTimeZone = resolveReportTimeZone();
      let normalizedStartedAtForMeta = '';
      let keyStampUtcIso: string | undefined;
      if (startedAtRaw) {
        const parsedRecStarted = parseHallStartedAtInput(startedAtRaw, salonTimeZone);
        if (!parsedRecStarted.valid) {
          return res.status(400).json({ error: 'Некорректный формат поля started_at.' });
        }
        normalizedStartedAtForMeta = parsedRecStarted.localIsoWithOffset;
        keyStampUtcIso = parsedRecStarted.utcIso;
      }

      const db = deps.readDb();
      const validation = validateHallAudioFile({
        buffer: rawBuffer,
        filename: safeFilename,
        mimeType: rawMimeType,
        existingCalls: Array.isArray(db.calls) ? db.calls : [],
      });

      if (!validation.valid) {
        deps.appendLog(
          validation.errorCode === 'duplicate_sha256' ? 'warning' : 'error',
          'hall',
          `[Recorder API] Отклонён файл "${safeFilename}" (device=${resolvedDeviceId}, key=${authCfg?.keyId || sessionUser?.username || 'session'}): ${validation.errorMessage}`,
          `sha256=${validation.sha256 || 'n/a'}`
        );

        if (validation.triggerVkAlert) {
          const vkText = formatHallLongRecordingVkAlert({
            filename: safeFilename,
            durationSeconds: validation.durationSeconds,
            hallId: hallId || undefined,
            deviceId: resolvedDeviceId,
            hallSource,
            salonName: deps.getSalonName(),
          });
          await deps.sendVkAlert(vkText).catch(() => {});
        }

        const statusCode = validation.errorCode === 'duplicate_sha256' ? 409 : 400;
        return res.status(statusCode).json({
          error: validation.errorMessage,
          errorCode: validation.errorCode,
          sha256: validation.sha256,
          duplicateCallId: validation.duplicateCallId,
        });
      }

      const s3Client = deps.getRecorderS3Client ? deps.getRecorderS3Client() : getArchiveS3Client();
      if (!s3Client) {
        return res.status(503).json({
          error: 'S3-хранилище Timeweb не настроено на сервере для приёма файлов в hall-inbox/.',
        });
      }

      const inboxPrefix = getHallInboxPrefix(
        authCfg?.prefix || store.config.credentials?.hallInboxPrefix
      );
      const serverUuid = deps.generateUuid ? deps.generateUuid() : crypto.randomUUID();
      const targetS3Key = buildHallInboxRecorderS3Key({
        inboxPrefix,
        deviceId: resolvedDeviceId,
        filename: safeFilename,
        startedAt: keyStampUtcIso || new Date(),
        timeZone: salonTimeZone,
        uuid: serverUuid,
      });

      const mimeType =
        rawMimeType && rawMimeType !== 'application/octet-stream' && !rawMimeType.includes('multipart')
          ? rawMimeType
          : getHallAudioMimeType(validation.format);

      try {
        await s3Client.s3.send(
          new PutObjectCommand({
            Bucket: s3Client.bucket,
            Key: targetS3Key,
            Body: rawBuffer,
            ContentType: mimeType,
            IfNoneMatch: '*',
            Metadata: {
              source: 'hall',
              'hall-source': hallSource,
              'hall-id': hallId,
              'device-id': resolvedDeviceId,
              'started-at': normalizedStartedAtForMeta,
              'original-filename': safeFilename,
              'server-uuid': serverUuid,
              sha256: validation.sha256,
              'uploader-key-id': authCfg?.keyId || sessionUser?.username || 'session',
            },
          })
        );
      } catch (s3Err: any) {
        if (isS3PreconditionFailedError(s3Err)) {
          deps.appendLog(
            'warning',
            'hall',
            `[Recorder API] Условная запись If-None-Match: * заблокировала перезапись ключа "${targetS3Key}" (HTTP 412 PreconditionFailed).`,
            `deviceId=${resolvedDeviceId}, sha256=${validation.sha256}`
          );
          return res.status(412).json({
            error: 'Перезапись существующего объекта в S3 заблокирована (412 PreconditionFailed, If-None-Match: *).',
            errorCode: 'precondition_failed_412',
            s3Key: targetS3Key,
            deviceId: resolvedDeviceId,
          });
        }
        throw s3Err;
      }

      if (authChannel === 'recorder_key' && authCfg) {
        authCfg.lastUsedAt = new Date().toISOString();
        authCfg.uploadCount = (authCfg.uploadCount || 0) + 1;
        store.config.hallRecorderAuth = authCfg;
        await writeCfg(store);
      }

      deps.appendLog(
        'success',
        'hall',
        `[Recorder API] Принят файл "${safeFilename}" в ${targetS3Key} (device=${resolvedDeviceId}, If-None-Match=*, ${validation.segmentCount} сегм.).`,
        `sha256=${validation.sha256}, hallId=${hallId || '—'}, uuid=${serverUuid}`
      );

      return res.status(201).json({
        success: true,
        s3Key: targetS3Key,
        deviceId: resolvedDeviceId,
        uuid: serverUuid,
        ifNoneMatch: '*',
        sha256: validation.sha256,
        durationSeconds: validation.durationSeconds,
        segmentCount: validation.segmentCount,
        status: 'queued_in_s3_inbox',
      });
    } catch (err: any) {
      deps.appendLog('error', 'hall', `[Recorder API] Ошибка загрузки: ${err?.message || err}`);
      return res.status(500).json({ error: err?.message || 'Ошибка приёма записи с рекордера.' });
    }
  };

  router.post('/recorder/upload', parseRecorderUploadMiddleware, handleRecorderUpload);
  router.put('/recorder/upload', parseRecorderUploadMiddleware, handleRecorderUpload);

  /**
   * GET /api/hall/inbox/status
   * Статус S3-инбокса hall-inbox/, лимитов, последнего опроса и числа записей, ожидающих подтверждения.
   */
  router.get(
    '/inbox/status',
    requireRole(['admin', 'manager']),
    async (_req: Request, res: Response) => {
      try {
        const db = deps.readDb();
        const calls: CallRecord[] = Array.isArray(db.calls) ? db.calls : [];
        const hallCalls = calls.filter((c) => c.source === 'hall');
        const awaitingConfirmationCount = hallCalls.filter((c) => c.requires_confirmation).length;
        const waitingPairsCount = hallCalls.filter((c) => c.hall_pair_status === 'waiting_pair').length;
        const s3Configured = Boolean(getArchiveS3Client());
        const limits = getHallRuntimeLimits();
        const pollerState = getHallInboxPollerState();
        const readCfg = deps.readConfigStore ?? readStore;
        const store = await readCfg();

        const salonTimeZone = resolveReportTimeZone();
        const salonTimeZoneOffset = formatUtcOffsetMinutes(getTimeZoneOffsetMinutes(new Date(), salonTimeZone));

        return res.json({
          s3Configured,
          inboxPrefix: limits.inboxPrefix,
          salonTimeZone,
          salonTimeZoneOffset,
          limits: {
            maxFileSizeBytes: limits.maxFileSizeBytes,
            maxFileSizeMb: limits.maxFileSizeMb,
            maxSegments: limits.maxSegments,
            segmentSeconds: limits.segmentSeconds,
            overlapSeconds: limits.overlapSeconds,
            maxDurationHours: limits.maxDurationHours,
            pairWaitMinutes: limits.pairWaitMinutes,
            coverageGapMinutes: limits.coverageGapMinutes,
            coverageMaxGapRatioPct: limits.coverageMaxGapRatioPct,
            classMinWords: limits.classMinWords,
            inboxPollIntervalMinutes: limits.inboxPollIntervalMinutes,
            concurrency: limits.concurrency,
            defaultHallId: limits.defaultHallId,
            s3KeyPattern: limits.s3KeyPattern,
            ttlPolicy: store.config.ttlSettings
              ? {
                  audioDays: store.config.ttlSettings.audioDays || limits.ttlPolicy.audioDays,
                  transcriptDays: store.config.ttlSettings.transcriptDays || limits.ttlPolicy.transcriptDays,
                  fullDeleteDays: store.config.ttlSettings.fullDeleteDays || limits.ttlPolicy.fullDeleteDays,
                }
              : limits.ttlPolicy,
          },
          poller: pollerState,
          pipelineQueue: pipelineQueue.getStatus(),
          hallCallsCount: hallCalls.length,
          awaitingConfirmationCount,
          waitingPairsCount,
          recorderAuthConfigured: Boolean(store.config.hallRecorderAuth?.enabled),
          recorderUploadCount: store.config.hallRecorderAuth?.uploadCount || 0,
          hallSttBilling: computeHallSttBillingStats(hallCalls),
        });
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Ошибка получения статуса hall-inbox.' });
      }
    }
  );

  /**
   * POST /api/hall/inbox/poll
   * Принудительный внеочередной опрос префикса hall-inbox/ в Timeweb S3.
   */
  router.post(
    '/inbox/poll',
    requireRole(['admin', 'manager']),
    async (req: Request, res: Response) => {
      try {
        const user = getCurrentUser(req);
        const result = await deps.runInboxPollNow();
        await auditAccess(
          user?.username || 'Администратор',
          'read',
          'Ручной опрос S3 hall-inbox/',
          req.ip || '127.0.0.1',
          {
            category: 'system',
            role: user?.role,
            userId: user?.id,
            details: `scanned=${result.scannedCount}, processed=${result.processedCount}, duplicates=${result.duplicateCount}, failed=${result.failedCount}`,
          }
        );
        return res.json(result);
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Ошибка опроса S3 hall-inbox/.' });
      }
    }
  );

  /**
   * GET /api/hall/audio/:id/original
   * Расшифровка и выдача зашифрованного оригинала зальной записи из S3 (.enc, AES-256-GCM).
   * Доступно ТОЛЬКО для ролей admin и manager; каждый запрос фиксируется в SystemLogs и AccessLog.
   */
  router.get(
    '/audio/:id/original',
    requireRole(['admin', 'manager']),
    async (req: Request, res: Response) => {
      try {
        const callId = req.params.id;
        const db = deps.readDb();
        const call: CallRecord | undefined = (db.calls || []).find((c: CallRecord) => c.call_id === callId);
        if (!call) {
          return res.status(404).json({ error: 'Запись не найдена.' });
        }
        if (call.source !== 'hall') {
          return res.status(400).json({ error: 'Маршрут предназначен только для зальных записей.' });
        }

        const user = getCurrentUser(req);
        if (user?.salon_id && call.salon_id && user.salon_id !== call.salon_id) {
          return res.status(403).json({ error: 'Нет доступа к аудиоархиву другого филиала.' });
        }

        if (call.audio_deleted || call.audio_archive_deleted_at) {
          return res.status(410).json({
            error: 'Аудиооригинал удалён из S3 по истечении срока хранения TTL_AUDIO_DAYS (152-ФЗ).',
          });
        }

        const requestedTrack =
          req.query?.track === 'rx1' || req.query?.track === 'rx2' ? req.query.track : undefined;
        const targetS3Key = requestedTrack
          ? call.hall_pair_tracks?.[requestedTrack]?.archiveS3Key
          : call.hall_archive_s3_key;
        const targetOriginalName = requestedTrack
          ? call.hall_pair_tracks?.[requestedTrack]?.filename
          : call.original_filename;

        if (!targetS3Key) {
          return res.status(404).json({
            error: requestedTrack
              ? `Для трека ${requestedTrack} зальной записи отсутствует архивный ключ S3.`
              : 'Для данной зальной записи отсутствует архивный ключ S3.',
          });
        }

        const lowerTargetName = (targetOriginalName || '').toLowerCase();
        const fallbackMime = lowerTargetName.endsWith('.wav')
          ? 'audio/wav'
          : lowerTargetName.endsWith('.m4a') || lowerTargetName.endsWith('.mp4')
          ? 'audio/mp4'
          : 'audio/mpeg';
        const decrypted = await downloadEncryptedAudioOriginalFromS3(targetS3Key, fallbackMime);

        const rawName = path.basename(
          decrypted.originalFilename || targetOriginalName || `${call.call_id}.wav`
        );
        const safeDownloadName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_') || `${call.call_id}.wav`;

        deps.appendLog(
          'info',
          'hall',
          `[S3 Decrypt Access] Пользователь ${user?.username || 'unknown'} (${user?.role || 'unknown'}) расшифровал оригинал зальной записи ${call.call_id}${requestedTrack ? ` (${requestedTrack})` : ''}.`,
          `s3Key=${targetS3Key}, encrypted=${decrypted.wasEncrypted}, IP=${req.ip || '127.0.0.1'}`
        );

        await auditAccess(
          user?.username || 'Управляющий',
          'read',
          `Расшифровка оригинала зальной записи ${call.call_id}${requestedTrack ? ` (${requestedTrack})` : ''} из S3`,
          req.ip || '127.0.0.1',
          {
            category: 'call',
            role: user?.role,
            userId: user?.id,
            details: `s3Key=${targetS3Key}, sizeBytes=${decrypted.buffer.length}, encrypted=${decrypted.wasEncrypted}`,
          }
        );

        res.setHeader('Content-Type', decrypted.mimeType || fallbackMime);
        res.setHeader('Content-Length', String(decrypted.buffer.length));
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${encodeURIComponent(safeDownloadName)}"`
        );
        return res.send(decrypted.buffer);
      } catch (err: any) {
        deps.appendLog(
          'error',
          'hall',
          `[S3 Decrypt Error] Ошибка выдачи оригинала записи ${req.params.id}: ${err?.message || err}`
        );
        return res.status(500).json({ error: err?.message || 'Ошибка расшифровки аудиооригинала из S3.' });
      }
    }
  );

  /**
   * POST /api/hall/ingest
   * Единая точка приёма сегментов (multipart/form-data, application/json heartbeat/S3-manifest, raw audio/*)
   * с constant-time авторизацией по токену зала, rate-limit и политикой auto_register_sources.
   */
  const parseHallIngestRequest = (req: Request, res: Response, next: NextFunction) => {
    const dbSnapshot = deps.readDb();
    const maxSegmentBytes = getHallIngestMaxSegmentBytes(dbSnapshot?.config);
    const reqContentType = normalizeContentTypeBase(
      typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : ''
    );

    const declaredLength = Number(req.headers['content-length']);
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > maxSegmentBytes + 1024 * 1024
    ) {
      return res.status(413).json({
        ok: false,
        error: `Размер запроса превышает допустимый лимит сегмента ${Math.round(maxSegmentBytes / (1024 * 1024))} МБ.`,
      });
    }

    if (reqContentType === 'multipart/form-data') {
      const uploadMiddleware = multer({
        storage: multer.memoryStorage(),
        limits: {
          fileSize: maxSegmentBytes,
          files: 2,
        },
      }).fields([
        { name: 'file', maxCount: 1 },
        { name: 'audio', maxCount: 1 },
        { name: 'manifest', maxCount: 1 },
      ]);

      return uploadMiddleware(req, res, (err: any) => {
        if (!err) return next();
        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({
              ok: false,
              error: `Размер загружаемого сегмента превышает лимит ${Math.round(maxSegmentBytes / (1024 * 1024))} МБ.`,
            });
          }
          if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
            return res.status(400).json({
              ok: false,
              error: 'Ожидается один аудиофайл (file/audio) и опционально один JSON-манифест (manifest).',
            });
          }
          return res.status(400).json({ ok: false, error: `Ошибка загрузки файла: ${err.message}` });
        }
        return res.status(400).json({
          ok: false,
          error: err?.message || 'Ошибка разбора multipart-запроса.',
        });
      });
    }

    if (reqContentType === 'application/json') {
      return next();
    }

    if (reqContentType.startsWith('audio/')) {
      if (Buffer.isBuffer(req.body)) {
        (req as any).rawIngestAudioBuffer = req.body;
        (req as any).rawIngestAudioContentType = reqContentType;
        return next();
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let aborted = false;

      req.on('data', (chunk: Buffer) => {
        if (aborted) return;
        totalBytes += chunk.length;
        if (totalBytes > maxSegmentBytes) {
          aborted = true;
          res.status(413).json({
            ok: false,
            error: `Размер сегмента превышает лимит ${Math.round(maxSegmentBytes / (1024 * 1024))} МБ.`,
          });
          req.destroy();
          return;
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      req.on('end', () => {
        if (aborted) return;
        (req as any).rawIngestAudioBuffer = Buffer.concat(chunks);
        (req as any).rawIngestAudioContentType = reqContentType;
        next();
      });
      req.on('error', (err) => {
        if (aborted) return;
        res.status(400).json({ ok: false, error: `Ошибка чтения тела запроса: ${err.message}` });
      });
      return;
    }

    return res.status(415).json({
      ok: false,
      error: `Неподдерживаемый Content-Type "${reqContentType || 'missing'}". Используйте multipart/form-data, application/json или audio/*.`,
    });
  };

  /**
   * GET / POST /api/hall/ingest/verify
   * Легковесная проверка токена зала перед запуском тонкого/мобильного клиента (без инжеста и без мутаций).
   */
  const handleHallIngestVerify = (req: Request, res: Response) => {
    try {
      const db = deps.readDb();
      const token = extractHallIngestToken(req);
      const qStr = (key: string): string | undefined => {
        const v = req.query?.[key];
        return typeof v === 'string' && v.trim() ? v.trim() : undefined;
      };
      const bStr = (key: string): string | undefined => {
        const v = req.body?.[key];
        return typeof v === 'string' && v.trim() ? v.trim() : undefined;
      };
      const hStr = (key: string): string | undefined => {
        const v = req.headers[key];
        return typeof v === 'string' && v.trim() ? v.trim() : undefined;
      };

      const hallId = bStr('hall_id') || qStr('hall_id') || hStr('x-hall-id');
      const sourceId = bStr('source_id') || qStr('source_id') || hStr('x-source-id');

      const rawClientIp =
        (typeof req.headers['x-forwarded-for'] === 'string'
          ? req.headers['x-forwarded-for'].split(',')[0].trim()
          : '') ||
        req.ip ||
        req.socket?.remoteAddress ||
        'unknown';
      const clientIp = rawClientIp.replace(/^::ffff:/, '');

      const result = verifyHallIngestTokenRequest({
        db,
        ip: clientIp,
        token,
        hallId,
        sourceId,
        rateLimiter: hallIngestRateLimiter,
        appendLog: (type, module, message, details) =>
          deps.appendLog(type, module as LogEntry['module'], message, details),
      });

      if (result.headers) {
        for (const [hdrName, hdrVal] of Object.entries(result.headers)) {
          res.setHeader(hdrName, hdrVal);
        }
      }
      return res.status(result.httpStatus).json(result.body);
    } catch (err: any) {
      deps.appendLog(
        'error',
        'hall',
        `[Hall Verify] Необработанная ошибка проверки токена: ${err?.message || err}`
      );
      return res.status(500).json({
        ok: false,
        valid: false,
        error: 'Внутренняя ошибка сервера при проверке токена зала.',
      });
    }
  };

  router.get('/ingest/verify', handleHallIngestVerify);
  router.post('/ingest/verify', handleHallIngestVerify);

  router.post('/ingest', parseHallIngestRequest, async (req: Request, res: Response) => {
    try {
      const db = deps.readDb();
      const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const multipartFile =
        (Array.isArray(filesMap.file) ? filesMap.file[0] : undefined) ||
        (Array.isArray(filesMap.audio) ? filesMap.audio[0] : undefined);
      const multipartManifestFile = Array.isArray(filesMap.manifest)
        ? filesMap.manifest[0]
        : undefined;

      const rawBuffer: Buffer | undefined = multipartFile?.buffer
        ? multipartFile.buffer
        : Buffer.isBuffer((req as any).rawIngestAudioBuffer)
        ? (req as any).rawIngestAudioBuffer
        : undefined;

      const clientManifestInput: Buffer | string | Record<string, unknown> | undefined =
        multipartManifestFile?.buffer
          ? multipartManifestFile.buffer
          : typeof req.body?.manifest === 'string' && req.body.manifest.trim()
          ? req.body.manifest
          : req.body?.manifest && typeof req.body.manifest === 'object' && !Array.isArray(req.body.manifest)
          ? (req.body.manifest as Record<string, unknown>)
          : undefined;

      const fileContentType = multipartFile
        ? multipartFile.mimetype
        : ((req as any).rawIngestAudioContentType as string | undefined) ||
          (typeof req.body?.content_type === 'string' ? req.body.content_type : undefined);

      const headerStr = (name: string): string | undefined => {
        const v = req.headers[name];
        return typeof v === 'string' && v.trim() ? v.trim() : undefined;
      };
      const bodyStr = (key: string): string | undefined => {
        const v = req.body?.[key];
        return typeof v === 'string' && v.trim() ? v.trim() : undefined;
      };

      const hallId = bodyStr('hall_id') || headerStr('x-hall-id') || '';
      const sourceId = bodyStr('source_id') || headerStr('x-source-id') || '';
      const token = extractHallIngestToken(req);

      let deviceMeta: Record<string, string> | undefined;
      if (req.body?.device_meta && typeof req.body.device_meta === 'object' && !Array.isArray(req.body.device_meta)) {
        deviceMeta = Object.fromEntries(
          Object.entries(req.body.device_meta).map(([k, v]) => [String(k), String(v ?? '')])
        );
      } else if (typeof req.body?.device_meta === 'string' && req.body.device_meta.trim()) {
        try {
          const parsedMeta = JSON.parse(req.body.device_meta);
          if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
            deviceMeta = Object.fromEntries(
              Object.entries(parsedMeta).map(([k, v]) => [String(k), String(v ?? '')])
            );
          }
        } catch {
          // ignore invalid optional device_meta string
        }
      }

      const rawHeartbeat = req.body?.heartbeat_only ?? headerStr('x-heartbeat-only');
      const heartbeatOnly =
        rawHeartbeat === true || rawHeartbeat === 'true' || rawHeartbeat === '1';

      const durationRaw = req.body?.duration_sec ?? headerStr('x-duration-sec');
      const durationSec =
        durationRaw !== undefined && durationRaw !== null && durationRaw !== ''
          ? Number(durationRaw)
          : undefined;

      const declaredSizeRaw = req.body?.size_bytes ?? headerStr('x-size-bytes');
      const declaredSizeBytes =
        declaredSizeRaw !== undefined && declaredSizeRaw !== null && declaredSizeRaw !== ''
          ? Number(declaredSizeRaw)
          : undefined;

      const rawClientIp =
        (typeof req.headers['x-forwarded-for'] === 'string'
          ? req.headers['x-forwarded-for'].split(',')[0].trim()
          : '') ||
        req.ip ||
        req.socket?.remoteAddress ||
        'unknown';
      const clientIp = rawClientIp.replace(/^::ffff:/, '');

      let s3Adapter: HallIngestS3Adapter | null | undefined;
      if (deps.hallIngestStorage !== undefined) {
        s3Adapter = deps.hallIngestStorage;
      } else {
        const clientInfo = deps.getRecorderS3Client
          ? deps.getRecorderS3Client()
          : getArchiveS3Client();
        s3Adapter = clientInfo ? createHallIngestS3AdapterFromClient(clientInfo) : null;
      }

      const persistFn: HallRegistryPersistFn<any> =
        deps.persistHallRegistryDebounced ||
        ((snapshot) => {
          deps.writeDb(snapshot);
        });

      const result = await processHallIngestRequest({
        db,
        ip: clientIp,
        hallId,
        sourceId,
        token,
        sourceName: bodyStr('source_name') || headerStr('x-source-name'),
        sourceKind: bodyStr('source_kind') || headerStr('x-source-kind'),
        deviceMeta,
        heartbeatOnly,
        startedAt: bodyStr('started_at') || headerStr('x-started-at'),
        durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
        fileBuffer: rawBuffer,
        fileContentType,
        originalFilename:
          multipartFile?.originalname ||
          bodyStr('filename') ||
          headerStr('x-filename'),
        declaredSizeBytes: Number.isFinite(declaredSizeBytes) ? declaredSizeBytes : undefined,
        declaredSha256: bodyStr('sha256') || headerStr('x-sha256'),
        clientManifestInput,
        s3AudioKey: bodyStr('s3_audio_key') || headerStr('x-s3-audio-key'),
        timeZone: resolveReportTimeZone(),
        inboxPrefix: getHallInboxPrefix(db?.config?.credentials?.hallInboxPrefix),
        rateLimiter: hallIngestRateLimiter,
        s3Adapter,
        persistFn,
        appendLog: (type, module, message, details) =>
          deps.appendLog(type, module as LogEntry['module'], message, details),
      });

      if (result.headers) {
        for (const [hdrName, hdrVal] of Object.entries(result.headers)) {
          res.setHeader(hdrName, hdrVal);
        }
      }
      return res.status(result.httpStatus).json(result.body);
    } catch (err: any) {
      deps.appendLog(
        'error',
        'hall',
        `[Hall Ingest] Необработанная ошибка приёма сегмента: ${err?.message || err}`
      );
      return res.status(500).json({
        ok: false,
        error: 'Внутренняя ошибка сервера при обработке ingest-запроса.',
      });
    }
  });

  return router;
}
