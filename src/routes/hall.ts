/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'path';
import crypto from 'crypto';
import { NextFunction, Request, Response, Router } from 'express';
import multer from 'multer';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { CallRecord, HallAudioSource, LogEntry } from '../types.js';
import { readStore, writeStore } from '../store/store.js';
import { getCurrentUser, logAccess, requireRole, resolveInstanceSalonId } from './auth.js';
import { getArchiveS3Client, uploadEncryptedAudioOriginalToS3, downloadEncryptedAudioOriginalFromS3 } from '../services/s3-archive.js';
import {
  buildHallArchiveS3Key,
  formatHallLongRecordingVkAlert,
  getHallInboxPrefix,
  getHallRuntimeLimits,
  getHallSourceLabel,
  HALL_CONFIRMATION_STATUS_LABEL,
  HALL_MAX_FILE_SIZE_BYTES,
  HallValidationResult,
  normalizeHallSource,
  parseStartedAtFromFilename,
  validateHallAudioFile,
  verifyHallRecorderKeyCredentials,
} from '../services/hallAudioIngestion.js';
import { getHallInboxPollerState, HallInboxPollResult } from '../services/hallInboxPoller.js';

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
          return res.status(413).json({
            error: 'Размер загружаемого файла превышает лимит 200 МБ.',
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
  startedAtParseStatus: 'parsed' | 'manual_required' | 'confirmed';
  ingestionChannel: 'manual_batch' | 's3_inbox' | 'recorder_api';
  salonId: string;
  sourceS3Key?: string;
  archiveS3Key?: string;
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
    hall_id: params.hallId?.trim() || undefined,
    device_id: params.deviceId?.trim() || undefined,
    started_at: params.startedAt,
    audio_sha256: params.validation.sha256,
    original_filename: cleanFilename,
    file_size_bytes: params.validation.fileSizeBytes,
    segment_count: params.validation.segmentCount,
    requires_confirmation: requiresConfirmation,
    started_at_parse_status: params.startedAtParseStatus,
    hall_inbox_s3_key: params.sourceS3Key,
    hall_archive_s3_key: params.archiveS3Key,
    hall_ingestion_channel: params.ingestionChannel,
    type: 'incoming',
    is_answered: true,
    salon_id: params.salonId,
    consent_status: 'not_applicable',
  };

  params.saveAudioToCache(params.buffer, params.mimeType, callId, audioUrl);

  const db = params.readDb();
  if (!Array.isArray(db.calls)) db.calls = [];
  db.calls.unshift(newRecord);
  params.writeDb(db);

  return newRecord;
}

export function createHallRouter(deps: HallRouterDeps): Router {
  const router = Router();

  /**
   * POST /api/hall/audio/batch
   * Ручная пакетная загрузка нескольких WAV/MP3 зальных записей (диктофон / петличка).
   */
  router.post(
    '/audio/batch',
    requireRole(['admin', 'manager', 'operator']),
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

        let manualStartedAtIso: string | undefined;
        if (manualStartedAtRaw) {
          const parsedManual = new Date(manualStartedAtRaw);
          if (isNaN(parsedManual.getTime())) {
            return res.status(400).json({
              error: 'Некорректный формат поля started_at. Используйте формат даты/времени ISO 8601.',
            });
          }
          manualStartedAtIso = parsedManual.toISOString();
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
          status: 'accepted' | 'awaiting_confirmation' | 'duplicate' | 'rejected';
          callId?: string;
          sha256?: string;
          segmentCount?: number;
          durationSeconds?: number;
          startedAt?: string;
          requiresConfirmation?: boolean;
          archiveS3Key?: string;
          error?: string;
        }> = [];

        let accepted = 0;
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

          // Определение started_at из имени файла (REC_20261207_091530.wav) или ручного fallback
          const parsedFromName = parseStartedAtFromFilename(safeFilename);
          let resolvedStartedAt: string | undefined;
          let startedAtParseStatus: 'parsed' | 'manual_required' | 'confirmed' = 'manual_required';

          if (parsedFromName.parsed && parsedFromName.startedAt) {
            resolvedStartedAt = parsedFromName.startedAt;
            startedAtParseStatus = 'parsed';
          } else if (manualStartedAtIso) {
            resolvedStartedAt = manualStartedAtIso;
            startedAtParseStatus = 'confirmed';
          }

          const mimeType =
            file.mimetype && file.mimetype !== 'application/octet-stream'
              ? file.mimetype
              : validation.format === 'wav'
              ? 'audio/wav'
              : 'audio/mpeg';

          const record = buildAndStoreHallCallRecord({
            readDb: deps.readDb,
            writeDb: deps.writeDb,
            saveAudioToCache: deps.saveAudioToCache,
            buffer: file.buffer,
            filename: safeFilename,
            mimeType,
            validation,
            hallSource,
            hallId,
            deviceId,
            startedAt: resolvedStartedAt,
            startedAtParseStatus,
            ingestionChannel: 'manual_batch',
            salonId,
          });

          // Сразу актуализируем список existingCalls на случай других файлов в пакете
          existingCalls.unshift(record);

          // Если настроено S3 Timeweb, сохраняем копию оригинала в архивную структуру с клиентским шифрованием AES-256-GCM (.enc)
          let archiveS3Key: string | undefined;
          if (s3Client) {
            try {
              const targetArchiveKey = buildHallArchiveS3Key({
                keyPrefix: s3Client.keyPrefix,
                startedAt: resolvedStartedAt,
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
                  'hall-source': hallSource,
                  'hall-id': hallId || '',
                  'device-id': deviceId || '',
                  'call-id': record.call_id,
                  sha256: validation.sha256,
                },
              });
              archiveS3Key = uploadedEnc.s3Key;
              const updatedDb = deps.readDb();
              const idx = (updatedDb.calls || []).findIndex((c: CallRecord) => c.call_id === record.call_id);
              if (idx !== -1) {
                updatedDb.calls[idx].hall_archive_s3_key = archiveS3Key;
                updatedDb.calls[idx].audio_archive_encrypted = true;
                deps.writeDb(updatedDb);
              }
            } catch (s3Err: any) {
              deps.appendLog(
                'warning',
                'hall',
                `[Hall Batch] Запись ${record.call_id} сохранена локально, но не удалось зашифровать и заархивировать оригинал в S3: ${s3Err?.message || s3Err}`
              );
              archiveS3Key = undefined;
            }
          }

          if (record.requires_confirmation) {
            awaitingConfirmation += 1;
            deps.appendLog(
              'warning',
              'hall',
              `[Hall Batch] Загружен файл "${safeFilename}" (${getHallSourceLabel(hallSource)}, ID=${record.call_id}) — требуется подтверждение started_at в UI.`,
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
              `[Hall Batch] Принят файл "${safeFilename}" (${getHallSourceLabel(hallSource)}, ${validation.segmentCount} сегм., ID=${record.call_id}).`,
              `user=${user?.username || 'unknown'}, startedAt=${resolvedStartedAt}, sha256=${validation.sha256}`
            );
            deps.triggerPipeline(record.call_id);
            results.push({
              filename: safeFilename,
              status: 'accepted',
              callId: record.call_id,
              sha256: validation.sha256,
              segmentCount: validation.segmentCount,
              durationSeconds: validation.durationSeconds,
              startedAt: resolvedStartedAt,
              requiresConfirmation: false,
              archiveS3Key,
            });
          }
        }

        await logAccess(
          user?.username || 'Пользователь',
          'write',
          'Пакетная загрузка зальных аудиозаписей',
          req.ip || '127.0.0.1',
          {
            category: 'call',
            role: user?.role,
            userId: user?.id,
            details: `Всего: ${uploadedFiles.length}, принято: ${accepted}, требует подтверждения: ${awaitingConfirmation}, дубликатов: ${duplicates}, отклонено: ${rejected}`,
          }
        );

        return res.json({
          success: true,
          summary: {
            total: uploadedFiles.length,
            accepted,
            awaitingConfirmation,
            duplicates,
            rejected,
          },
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
    requireRole(['admin', 'manager', 'operator']),
    async (req: Request, res: Response) => {
      try {
        const callId = req.params.id;
        const startedAtRaw = typeof req.body?.started_at === 'string' ? req.body.started_at.trim() : '';
        if (!startedAtRaw) {
          return res.status(400).json({ error: 'Укажите дату и время начала записи (started_at).' });
        }

        const parsedDate = new Date(startedAtRaw);
        if (isNaN(parsedDate.getTime())) {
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

        const startedAtIso = parsedDate.toISOString();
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

        await logAccess(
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

        deps.triggerPipeline(callId);

        return res.json({ success: true, call });
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Ошибка подтверждения записи.' });
      }
    }
  );

  /**
   * POST /api/hall/recorder/upload
   * Загрузка файла с телефона-рекордера по отдельному write-only ключу (права только на запись в hall-inbox/, 152-ФЗ).
   */
  router.post(
    '/recorder/upload',
    handleMulterUpload(
      hallUpload.fields([
        { name: 'file', maxCount: 1 },
        { name: 'files', maxCount: 1 },
      ])
    ),
    async (req: Request, res: Response) => {
      try {
        const store = await readStore();
        const { keyId, secret } = extractRecorderCredentials(req);

        if (!verifyHallRecorderKeyCredentials(store.config.hallRecorderAuth, keyId, secret)) {
          deps.appendLog(
            'warning',
            'hall',
            `[Recorder API] Отклонена попытка загрузки с недействительным или отозванным write-only ключом (keyId=${keyId || 'отсутствует'}, IP=${req.ip || 'unknown'}).`
          );
          return res.status(401).json({
            error: 'Недействительный или отключённый ключ загрузки рекордера.',
          });
        }

        const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
        const file =
          (Array.isArray(filesMap.file) ? filesMap.file[0] : undefined) ||
          (Array.isArray(filesMap.files) ? filesMap.files[0] : undefined);

        if (!file) {
          return res.status(400).json({ error: 'Аудиофайл не передан в запросе (поле file).' });
        }

        const originalName = Buffer.from(file.originalname || 'recording.wav', 'latin1').toString('utf8');
        const safeFilename = path
          .basename(originalName || 'recording.wav')
          .replace(/[^a-zA-Z0-9._-]/g, '_');

        const authCfg = store.config.hallRecorderAuth!;
        const hallSource = normalizeHallSource(
          typeof req.body?.hall_source === 'string'
            ? req.body.hall_source
            : authCfg.defaultHallSource || 'dictaphone'
        );
        const hallId =
          (typeof req.body?.hall_id === 'string' && req.body.hall_id.trim()) || authCfg.hallId || '';
        const deviceId =
          (typeof req.body?.device_id === 'string' && req.body.device_id.trim()) || authCfg.deviceId || '';
        const startedAtRaw = typeof req.body?.started_at === 'string' ? req.body.started_at.trim() : '';

        const db = deps.readDb();
        const validation = validateHallAudioFile({
          buffer: file.buffer,
          filename: safeFilename,
          mimeType: file.mimetype,
          existingCalls: Array.isArray(db.calls) ? db.calls : [],
        });

        if (!validation.valid) {
          deps.appendLog(
            validation.errorCode === 'duplicate_sha256' ? 'warning' : 'error',
            'hall',
            `[Recorder API] Отклонён файл "${safeFilename}" (key=${keyId}): ${validation.errorMessage}`,
            `sha256=${validation.sha256 || 'n/a'}`
          );

          if (validation.triggerVkAlert) {
            const vkText = formatHallLongRecordingVkAlert({
              filename: safeFilename,
              durationSeconds: validation.durationSeconds,
              hallId: hallId || undefined,
              deviceId: deviceId || undefined,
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

        const s3Client = getArchiveS3Client();
        if (!s3Client) {
          return res.status(503).json({
            error: 'S3-хранилище Timeweb не настроено на сервере для приёма файлов в hall-inbox/.',
          });
        }

        const inboxPrefix = getHallInboxPrefix(authCfg.prefix);
        const targetS3Key = `${inboxPrefix}${Date.now()}_${safeFilename}`;
        const mimeType =
          file.mimetype && file.mimetype !== 'application/octet-stream'
            ? file.mimetype
            : validation.format === 'wav'
            ? 'audio/wav'
            : 'audio/mpeg';

        await s3Client.s3.send(
          new PutObjectCommand({
            Bucket: s3Client.bucket,
            Key: targetS3Key,
            Body: file.buffer,
            ContentType: mimeType,
            Metadata: {
              source: 'hall',
              'hall-source': hallSource,
              'hall-id': hallId,
              'device-id': deviceId,
              'started-at': startedAtRaw,
              sha256: validation.sha256,
              'uploader-key-id': authCfg.keyId,
            },
          })
        );

        authCfg.lastUsedAt = new Date().toISOString();
        authCfg.uploadCount = (authCfg.uploadCount || 0) + 1;
        store.config.hallRecorderAuth = authCfg;
        await writeStore(store);

        deps.appendLog(
          'success',
          'hall',
          `[Recorder API] Принят файл "${safeFilename}" в ${targetS3Key} (key=${authCfg.keyId}, ${validation.segmentCount} сегм.).`,
          `sha256=${validation.sha256}, hallId=${hallId || '—'}, deviceId=${deviceId || '—'}`
        );

        return res.status(201).json({
          success: true,
          s3Key: targetS3Key,
          sha256: validation.sha256,
          durationSeconds: validation.durationSeconds,
          segmentCount: validation.segmentCount,
          status: 'queued_in_s3_inbox',
        });
      } catch (err: any) {
        deps.appendLog('error', 'hall', `[Recorder API] Ошибка загрузки: ${err?.message || err}`);
        return res.status(500).json({ error: err?.message || 'Ошибка приёма записи с рекордера.' });
      }
    }
  );

  /**
   * GET /api/hall/inbox/status
   * Статус S3-инбокса hall-inbox/, лимитов, последнего опроса и числа записей, ожидающих подтверждения.
   */
  router.get(
    '/inbox/status',
    requireRole(['admin', 'manager', 'operator']),
    async (_req: Request, res: Response) => {
      try {
        const db = deps.readDb();
        const calls: CallRecord[] = Array.isArray(db.calls) ? db.calls : [];
        const hallCalls = calls.filter((c) => c.source === 'hall');
        const awaitingConfirmationCount = hallCalls.filter((c) => c.requires_confirmation).length;
        const s3Configured = Boolean(getArchiveS3Client());
        const limits = getHallRuntimeLimits();
        const pollerState = getHallInboxPollerState();
        const store = await readStore();

        return res.json({
          s3Configured,
          inboxPrefix: limits.inboxPrefix,
          limits: {
            maxFileSizeBytes: limits.maxFileSizeBytes,
            maxFileSizeMb: Math.round(limits.maxFileSizeBytes / (1024 * 1024)),
            maxSegments: limits.maxSegments,
            segmentSeconds: limits.segmentSeconds,
            overlapSeconds: limits.overlapSeconds,
            maxDurationHours: Math.round(limits.maxDurationSeconds / 3600),
          },
          poller: pollerState,
          hallCallsCount: hallCalls.length,
          awaitingConfirmationCount,
          recorderAuthConfigured: Boolean(store.config.hallRecorderAuth?.enabled),
          recorderUploadCount: store.config.hallRecorderAuth?.uploadCount || 0,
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
        await logAccess(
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

        if (!call.hall_archive_s3_key) {
          return res.status(404).json({
            error: 'Для данной зальной записи отсутствует архивный ключ S3.',
          });
        }

        const fallbackMime = call.original_filename?.toLowerCase().endsWith('.wav') ? 'audio/wav' : 'audio/mpeg';
        const decrypted = await downloadEncryptedAudioOriginalFromS3(call.hall_archive_s3_key, fallbackMime);

        const rawName = path.basename(
          decrypted.originalFilename || call.original_filename || `${call.call_id}.wav`
        );
        const safeDownloadName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_') || `${call.call_id}.wav`;

        deps.appendLog(
          'info',
          'hall',
          `[S3 Decrypt Access] Пользователь ${user?.username || 'unknown'} (${user?.role || 'unknown'}) расшифровал оригинал зальной записи ${call.call_id}.`,
          `s3Key=${call.hall_archive_s3_key}, encrypted=${decrypted.wasEncrypted}, IP=${req.ip || '127.0.0.1'}`
        );

        await logAccess(
          user?.username || 'Управляющий',
          'read',
          `Расшифровка оригинала зальной записи ${call.call_id} из S3`,
          req.ip || '127.0.0.1',
          {
            category: 'call',
            role: user?.role,
            userId: user?.id,
            details: `s3Key=${call.hall_archive_s3_key}, sizeBytes=${decrypted.buffer.length}, encrypted=${decrypted.wasEncrypted}`,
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

  return router;
}
