/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'path';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { CallRecord, HallAudioSource, LogEntry } from '../types.js';
import { encryptAudioBufferPayload, ensureEncryptedS3Key, getArchiveS3Client } from './s3-archive.js';
import {
  buildHallArchiveS3Key,
  formatHallLongRecordingVkAlert,
  getHallAudioMimeType,
  getHallInboxPrefix,
  getHallRuntimeLimits,
  HallValidationResult,
  normalizeHallSource,
  parsePcRecorderFilename,
  parseStartedAtFromFilename,
  validateHallAudioFile,
} from './hallAudioIngestion.js';
import { parseHallStartedAtInput, resolveReportTimeZone } from './vkDailyReport.js';
import type { HallSequentialPipelineQueue } from './hallPipelineQueue.js';

export interface S3InboxObjectSummary {
  key: string;
  size: number;
  lastModified?: string;
}

export interface S3InboxDownloadedObject {
  buffer: Buffer;
  contentType?: string;
  metadata?: Record<string, string>;
}

export interface HallS3InboxAdapter {
  bucket: string;
  keyPrefix: string;
  endpoint?: string;
  listObjects: (prefix: string) => Promise<S3InboxObjectSummary[]>;
  getObject: (key: string) => Promise<S3InboxDownloadedObject>;
  copyObject: (sourceKey: string, destKey: string) => Promise<void>;
  putEncryptedObject?: (
    destKey: string,
    buffer: Buffer,
    meta: {
      mimeType: string;
      originalFilename?: string;
      sha256?: string;
      metadata?: Record<string, string>;
    }
  ) => Promise<void>;
  deleteObject: (key: string) => Promise<void>;
}

export interface HallInboxPollFileOutcome {
  key: string;
  filename: string;
  status: 'ingested' | 'waiting_pair' | 'awaiting_confirmation' | 'duplicate' | 'failed';
  callId?: string;
  archiveKey?: string;
  failedKey?: string;
  error?: string;
}

export interface HallInboxPollResult {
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
  outcomes: HallInboxPollFileOutcome[];
  error?: string;
}

export interface HallInboxPollerDeps {
  createS3Adapter?: () => HallS3InboxAdapter | null;
  getExistingCalls: () => CallRecord[];
  getSalonName?: () => string;
  getSalonTimeZone?: () => string;
  getInboxPrefix?: () => string;
  getDurationSeconds?: (buffer: Buffer, filename: string) => number | undefined;
  appendLog: (
    type: LogEntry['type'],
    module: LogEntry['module'],
    message: string,
    details?: string
  ) => void;
  sendVkAlert?: (message: string) => Promise<void>;
  ingestValidatedFile: (params: {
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
    startedAtParsed: boolean;
    sourceS3Key: string;
    processingS3Key: string;
  }) => Promise<{
    callId: string;
    startedAt?: string;
    requiresConfirmation: boolean;
    waitingForPair?: boolean;
    paired?: boolean;
    rxChannel?: 'rx1' | 'rx2';
    formatConflict?: boolean;
    formatConflictWarning?: string;
  }>;
  setArchiveKey?: (
    callId: string,
    archiveS3Key: string,
    encrypted?: boolean,
    rxChannel?: 'rx1' | 'rx2'
  ) => Promise<void> | void;
  releaseExpiredPairs?: () => Promise<number> | number;
  triggerPipeline?: (callId: string) => void | Promise<void>;
  pipelineQueue?: HallSequentialPipelineQueue;
}

export interface HallInboxPollerState {
  isPolling: boolean;
  lastPollAt: string | null;
  lastPollResult: HallInboxPollResult | null;
}

const pollerState: HallInboxPollerState = {
  isPolling: false,
  lastPollAt: null,
  lastPollResult: null,
};

export function getHallInboxPollerState(): HallInboxPollerState {
  return {
    isPolling: pollerState.isPolling,
    lastPollAt: pollerState.lastPollAt,
    lastPollResult: pollerState.lastPollResult,
  };
}

function encodeCopySource(bucket: string, sourceKey: string): string {
  const cleanKey = sourceKey.replace(/^\/+/, '');
  const encodedKey = cleanKey
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${bucket}/${encodedKey}`;
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof (body as { transformToByteArray?: () => Promise<Uint8Array> }).transformToByteArray === 'function') {
    const bytes = await (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray();
    return Buffer.from(bytes);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Создаёт S3-адаптер поверх настроенного Timeweb S3 клиента (src/services/s3-archive.ts).
 */
export function createS3InboxAdapterFromArchiveClient(): HallS3InboxAdapter | null {
  const info = getArchiveS3Client();
  if (!info) return null;

  return {
    bucket: info.bucket,
    keyPrefix: info.keyPrefix,
    endpoint: info.endpoint,
    async listObjects(prefix: string): Promise<S3InboxObjectSummary[]> {
      const items: S3InboxObjectSummary[] = [];
      let continuationToken: string | undefined;

      do {
        const resp = await info.s3.send(
          new ListObjectsV2Command({
            Bucket: info.bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
          })
        );
        for (const obj of resp.Contents || []) {
          if (!obj.Key) continue;
          items.push({
            key: obj.Key,
            size: obj.Size || 0,
            lastModified: obj.LastModified ? obj.LastModified.toISOString() : undefined,
          });
        }
        continuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined;
      } while (continuationToken);

      return items;
    },
    async getObject(key: string): Promise<S3InboxDownloadedObject> {
      const resp = await info.s3.send(
        new GetObjectCommand({
          Bucket: info.bucket,
          Key: key,
        })
      );
      const buffer = await streamToBuffer(resp.Body);
      return {
        buffer,
        contentType: resp.ContentType,
        metadata: resp.Metadata || {},
      };
    },
    async copyObject(sourceKey: string, destKey: string): Promise<void> {
      await info.s3.send(
        new CopyObjectCommand({
          Bucket: info.bucket,
          CopySource: encodeCopySource(info.bucket, sourceKey),
          Key: destKey,
        })
      );
    },
    async putEncryptedObject(
      destKey: string,
      buffer: Buffer,
      meta: {
        mimeType: string;
        originalFilename?: string;
        sha256?: string;
        metadata?: Record<string, string>;
      }
    ): Promise<void> {
      const finalKey = ensureEncryptedS3Key(destKey);
      const encryptedBody = encryptAudioBufferPayload(buffer, {
        mimeType: meta.mimeType,
        originalFilename: meta.originalFilename,
        sha256: meta.sha256,
      });
      await info.s3.send(
        new PutObjectCommand({
          Bucket: info.bucket,
          Key: finalKey,
          Body: encryptedBody,
          ContentType: 'application/octet-stream',
          Metadata: {
            ...(meta.metadata || {}),
            'x-encryption': 'aes-256-gcm',
            'x-compliance': '152-FZ',
          },
        })
      );
    },
    async deleteObject(key: string): Promise<void> {
      await info.s3.send(
        new DeleteObjectCommand({
          Bucket: info.bucket,
          Key: key,
        })
      );
    },
  };
}

function buildFailedDestinationKey(inboxPrefix: string, originalKey: string): string {
  const baseName = path.basename(originalKey).replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown.bin';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${inboxPrefix}failed/${stamp}_${baseName}`;
}

function buildProcessingDestinationKey(inboxPrefix: string, originalKey: string): string {
  const baseName = path.basename(originalKey).replace(/[^a-zA-Z0-9._-]/g, '_') || 'recording.wav';
  const stamp = Date.now();
  return `${inboxPrefix}processing/${stamp}_${baseName}`;
}

function isManagedInboxSubfolder(inboxPrefix: string, key: string): boolean {
  return (
    key.startsWith(`${inboxPrefix}processing/`) ||
    key.startsWith(`${inboxPrefix}failed/`) ||
    key.startsWith(`${inboxPrefix}archive/`) ||
    key.startsWith(`${inboxPrefix}_probe/`)
  );
}

function extractDeviceIdFromInboxKey(inboxPrefix: string, key: string): string | undefined {
  if (!key.startsWith(inboxPrefix)) return undefined;
  const relative = key.slice(inboxPrefix.length);
  const parts = relative.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const candidate = parts[0].trim();
    if (
      candidate &&
      candidate !== 'processing' &&
      candidate !== 'failed' &&
      candidate !== 'archive' &&
      candidate !== '_probe'
    ) {
      return candidate;
    }
  }
  return undefined;
}

function readMetadataField(metadata: Record<string, string> | undefined, ...keys: string[]): string | undefined {
  if (!metadata) return undefined;
  const entries = Object.entries(metadata);
  for (const candidate of keys) {
    const lowerCandidate = candidate.toLowerCase();
    const hit = entries.find(([k]) => k.toLowerCase() === lowerCandidate);
    if (hit && hit[1] && String(hit[1]).trim()) {
      return String(hit[1]).trim();
    }
  }
  return undefined;
}

/**
 * Выполняет один цикл опроса S3-инбокса (`hall-inbox/`).
 * Последовательность:
 *   новый файл -> валидация -> hall-inbox/processing/ -> конвейер -> архив + удаление processing/
 *   ошибки -> hall-inbox/failed/ + запись в SystemLogs (+ VK-алерт при записи > 13 ч)
 */
export async function runHallInboxPollCycle(deps: HallInboxPollerDeps): Promise<HallInboxPollResult> {
  const polledAt = new Date().toISOString();
  const inboxPrefix = getHallInboxPrefix(deps.getInboxPrefix?.());

  if (pollerState.isPolling) {
    return {
      polledAt,
      configured: true,
      inboxPrefix,
      scannedCount: 0,
      processedCount: 0,
      awaitingConfirmationCount: 0,
      duplicateCount: 0,
      failedCount: 0,
      outcomes: [],
      error: 'Опрос S3 hall-inbox/ уже выполняется.',
    };
  }

  pollerState.isPolling = true;
  const result: HallInboxPollResult = {
    polledAt,
    configured: false,
    inboxPrefix,
    scannedCount: 0,
    processedCount: 0,
    waitingPairCount: 0,
    releasedTimedOutPairsCount: 0,
    awaitingConfirmationCount: 0,
    duplicateCount: 0,
    failedCount: 0,
    outcomes: [],
  };

  try {
    const adapter = deps.createS3Adapter ? deps.createS3Adapter() : createS3InboxAdapterFromArchiveClient();
    if (!adapter) {
      if (deps.releaseExpiredPairs) {
        const releasedCount = await deps.releaseExpiredPairs();
        result.releasedTimedOutPairsCount = Number(releasedCount || 0);
      }
      result.configured = false;
      pollerState.lastPollAt = polledAt;
      pollerState.lastPollResult = result;
      return result;
    }

    result.configured = true;
    const allObjects = await adapter.listObjects(inboxPrefix);
    const pendingObjects = allObjects.filter(
      (obj) => obj.key && !obj.key.endsWith('/') && !isManagedInboxSubfolder(inboxPrefix, obj.key)
    );

    result.scannedCount = pendingObjects.length;

    const moveObject = async (fromKey: string, toKey: string): Promise<void> => {
      await adapter.copyObject(fromKey, toKey);
      await adapter.deleteObject(fromKey);
    };

    for (const item of pendingObjects) {
      const filename = path.basename(item.key);
      let currentKey = item.key;

      try {
        // 1. Быстрая проверка лимита размера файла (HALL_MAX_FILE_MB, по умолчанию 200 МБ) до скачивания
        const runtimeLimits = getHallRuntimeLimits();
        if (item.size > runtimeLimits.maxFileSizeBytes) {
          const sizeMb = (item.size / (1024 * 1024)).toFixed(1);
          const errorMsg = `Файл "${filename}" (${sizeMb} МБ) превышает допустимый лимит ${runtimeLimits.maxFileSizeMb} МБ.`;
          const failedKey = buildFailedDestinationKey(inboxPrefix, item.key);
          await moveObject(item.key, failedKey);
          deps.appendLog('error', 'hall', `[S3 Inbox] Отклонён файл "${filename}": ${errorMsg}`, `failedKey=${failedKey}`);
          result.failedCount += 1;
          result.outcomes.push({
            key: item.key,
            filename,
            status: 'failed',
            failedKey,
            error: errorMsg,
          });
          continue;
        }

        // 2. Скачивание и метаданные
        const downloaded = await adapter.getObject(item.key);
        const hallSourceRaw = readMetadataField(downloaded.metadata, 'hall-source', 'hall_source', 'hallsource');
        const hallSource = normalizeHallSource(hallSourceRaw);
        const hallId = readMetadataField(downloaded.metadata, 'hall-id', 'hall_id', 'hallid');
        const deviceId =
          readMetadataField(downloaded.metadata, 'device-id', 'device_id', 'deviceid') ||
          extractDeviceIdFromInboxKey(inboxPrefix, item.key);
        const metadataStartedAt = readMetadataField(downloaded.metadata, 'started-at', 'started_at', 'startedat');
        const originalFilenameMeta = readMetadataField(
          downloaded.metadata,
          'original-filename',
          'original_filename',
          'originalfilename'
        );

        // 3. Валидация (формат WAV/MP3, <=200MB, SHA-256 дедупликация, <=13ч, <=40 сегментов)
        const existingCalls = deps.getExistingCalls();
        const durationSecondsOverride = deps.getDurationSeconds?.(downloaded.buffer, filename);
        const validation = validateHallAudioFile({
          buffer: downloaded.buffer,
          filename,
          mimeType: downloaded.contentType,
          existingCalls,
          durationSecondsOverride,
        });

        if (!validation.valid) {
          const failedKey = buildFailedDestinationKey(inboxPrefix, item.key);
          await moveObject(item.key, failedKey);

          const isDup = validation.errorCode === 'duplicate_sha256';
          deps.appendLog(
            isDup ? 'warning' : 'error',
            'hall',
            `[S3 Inbox] Файл "${filename}" перемещён в ${inboxPrefix}failed/: ${validation.errorMessage}`,
            `sha256=${validation.sha256 || 'n/a'}, failedKey=${failedKey}`
          );

          if (validation.triggerVkAlert && deps.sendVkAlert) {
            const vkText = formatHallLongRecordingVkAlert({
              filename,
              durationSeconds: validation.durationSeconds,
              hallId,
              deviceId,
              hallSource,
              salonName: deps.getSalonName?.(),
            });
            await deps.sendVkAlert(vkText).catch(() => {});
          }

          if (isDup) {
            result.duplicateCount += 1;
          } else {
            result.failedCount += 1;
          }

          result.outcomes.push({
            key: item.key,
            filename,
            status: isDup ? 'duplicate' : 'failed',
            failedKey,
            error: validation.errorMessage,
          });
          continue;
        }

        // 4. Перемещение в hall-inbox/processing/ перед обработкой
        const processingKey = buildProcessingDestinationKey(inboxPrefix, item.key);
        await moveObject(item.key, processingKey);
        currentKey = processingKey;

        // 5. Определение started_at в часовом поясе салона (из метаданных или имени файла)
        const salonTimeZone = resolveReportTimeZone(deps.getSalonTimeZone?.());
        const filenameForStartedAt = originalFilenameMeta || filename;
        const pcParsed = parsePcRecorderFilename(filenameForStartedAt, salonTimeZone);
        const effectiveHallSource: HallAudioSource = pcParsed.matched ? 'pc_recorder' : hallSource;
        const effectiveDeviceId = pcParsed.matched && pcParsed.deviceId ? pcParsed.deviceId : deviceId;

        let resolvedStartedAt: string | undefined;
        let resolvedStartedAtLocal: string | undefined;
        let resolvedStartedAtTimezone: string | undefined;
        let resolvedStartedAtOffset: string | undefined;
        let startedAtParsed = false;

        if (metadataStartedAt) {
          const parsedMeta = parseHallStartedAtInput(metadataStartedAt, salonTimeZone);
          if (parsedMeta.valid) {
            resolvedStartedAt = parsedMeta.utcIso;
            resolvedStartedAtLocal = parsedMeta.localIsoWithOffset;
            resolvedStartedAtTimezone = parsedMeta.timeZone;
            resolvedStartedAtOffset = parsedMeta.offset;
            startedAtParsed = true;
          }
        }
        if (!startedAtParsed) {
          const parsedFilename = parseStartedAtFromFilename(filenameForStartedAt, salonTimeZone);
          if (parsedFilename.parsed && parsedFilename.startedAt) {
            resolvedStartedAt = parsedFilename.startedAt;
            resolvedStartedAtLocal = parsedFilename.startedAtLocal;
            resolvedStartedAtTimezone = parsedFilename.startedAtTimezone;
            resolvedStartedAtOffset = parsedFilename.startedAtOffset;
            startedAtParsed = true;
          }
        }

        const mimeType =
          downloaded.contentType && downloaded.contentType !== 'application/octet-stream'
            ? downloaded.contentType
            : getHallAudioMimeType(validation.format);

        // 6. Сохранение в конвейер (с автоматической парной группировкой для ПК-рекордера)
        const ingested = await deps.ingestValidatedFile({
          buffer: downloaded.buffer,
          filename: filenameForStartedAt,
          mimeType,
          validation,
          hallSource: effectiveHallSource,
          hallId,
          deviceId: effectiveDeviceId,
          startedAt: resolvedStartedAt,
          startedAtLocal: resolvedStartedAtLocal,
          startedAtTimezone: resolvedStartedAtTimezone,
          startedAtOffset: resolvedStartedAtOffset,
          startedAtParsed,
          sourceS3Key: item.key,
          processingS3Key: processingKey,
        });

        // 7. Перемещение оригинала из processing/ в архивную структуру салона с клиентским шифрованием AES-256-GCM (.enc)
        const archiveKey = ensureEncryptedS3Key(
          buildHallArchiveS3Key({
            keyPrefix: adapter.keyPrefix,
            startedAt: ingested.startedAt || resolvedStartedAt,
            hallId,
            callId: ingested.callId,
            filename,
          })
        );

        let storedEncrypted = false;
        if (adapter.putEncryptedObject) {
          await adapter.putEncryptedObject(archiveKey, downloaded.buffer, {
            mimeType,
            originalFilename: filenameForStartedAt,
            sha256: validation.sha256,
            metadata: {
              source: 'hall',
              'hall-source': effectiveHallSource,
              'hall-id': hallId || '',
              'device-id': effectiveDeviceId || '',
              'call-id': ingested.callId,
              sha256: validation.sha256,
            },
          });
          await adapter.deleteObject(processingKey);
          storedEncrypted = true;
        } else {
          await moveObject(processingKey, archiveKey);
        }
        currentKey = archiveKey;

        if (deps.setArchiveKey) {
          await deps.setArchiveKey(ingested.callId, archiveKey, storedEncrypted, ingested.rxChannel);
        }

        if (ingested.formatConflict) {
          deps.appendLog(
            'warning',
            'hall',
            `[S3 Inbox] Предупреждение (${ingested.formatConflictWarning || 'конфликт форматов в одной минуте'}): для файла "${filename}" (${effectiveDeviceId || 'pc-mix'}, ID=${ingested.callId}) в той же минуте обнаружены треки другого формата ПК-рекордера. Записи обработаны раздельно, проверьте настройку ноутбука ресепшена.`
          );
        }

        if (ingested.waitingForPair) {
          result.waitingPairCount = (result.waitingPairCount || 0) + 1;
          deps.appendLog(
            'info',
            'hall',
            `[S3 Inbox] Загружен трек ПК-рекордера "${filename}" (${effectiveDeviceId || 'pc-rx'}, ID=${ingested.callId}) -> архив ${archiveKey}. Ожидание парного трека.`,
            `sha256=${validation.sha256}, startedAt=${ingested.startedAt}`
          );
          result.outcomes.push({
            key: item.key,
            filename,
            status: 'waiting_pair',
            callId: ingested.callId,
            archiveKey,
          });
        } else if (ingested.requiresConfirmation) {
          result.awaitingConfirmationCount += 1;
          deps.appendLog(
            'warning',
            'hall',
            `[S3 Inbox] Загружен файл "${filename}" (${ingested.callId}) — требуется ручное подтверждение даты/времени (started_at). Оригинал перенесён в архив.`,
            `archiveKey=${archiveKey}, sha256=${validation.sha256}`
          );
          result.outcomes.push({
            key: item.key,
            filename,
            status: 'awaiting_confirmation',
            callId: ingested.callId,
            archiveKey,
          });
        } else {
          result.processedCount += 1;
          deps.appendLog(
            'success',
            'hall',
            ingested.paired
              ? `[S3 Inbox] Собрана пара ПК-рекордера по файлу "${filename}" (${effectiveDeviceId || 'pc-rx'}, ID=${ingested.callId}) -> архив ${archiveKey}. Поставлена в очередь ASR.`
              : `[S3 Inbox] Загружена зальная запись "${filename}" (${effectiveHallSource}, ${validation.segmentCount} сегм., ID=${ingested.callId}) -> архив ${archiveKey}.`,
            `sha256=${validation.sha256}, startedAt=${ingested.startedAt}`
          );
          if (deps.pipelineQueue) {
            deps.pipelineQueue.enqueue(ingested.callId, { channel: 's3_inbox' });
          } else if (deps.triggerPipeline) {
            await deps.triggerPipeline(ingested.callId);
          }
          result.outcomes.push({
            key: item.key,
            filename,
            status: 'ingested',
            callId: ingested.callId,
            archiveKey,
          });
        }
      } catch (fileErr: any) {
        const errMsg = fileErr?.message || String(fileErr);
        const failedKey = buildFailedDestinationKey(inboxPrefix, item.key);
        try {
          if (!currentKey.startsWith(`${inboxPrefix}failed/`) && currentKey === item.key) {
            await moveObject(currentKey, failedKey);
          } else if (currentKey.startsWith(`${inboxPrefix}processing/`)) {
            await moveObject(currentKey, failedKey);
          }
        } catch (moveErr: any) {
          deps.appendLog(
            'error',
            'hall',
            `[S3 Inbox] Не удалось переместить проблемный файл "${filename}" в failed/: ${moveErr?.message || moveErr}`
          );
        }

        deps.appendLog(
          'error',
          'hall',
          `[S3 Inbox] Ошибка обработки файла "${filename}": ${errMsg}`,
          `failedKey=${failedKey}`
        );
        result.failedCount += 1;
        result.outcomes.push({
          key: item.key,
          filename,
          status: 'failed',
          failedKey,
          error: errMsg,
        });
      }
    }

    if (deps.releaseExpiredPairs) {
      const releasedCount = await deps.releaseExpiredPairs();
      result.releasedTimedOutPairsCount = Number(releasedCount || 0);
    }

    pollerState.lastPollAt = polledAt;
    pollerState.lastPollResult = result;
    return result;
  } catch (err: any) {
    result.error = err?.message || String(err);
    deps.appendLog('error', 'hall', `[S3 Inbox] Ошибка опроса ${inboxPrefix}: ${result.error}`);
    pollerState.lastPollAt = polledAt;
    pollerState.lastPollResult = result;
    return result;
  } finally {
    pollerState.isPolling = false;
  }
}
