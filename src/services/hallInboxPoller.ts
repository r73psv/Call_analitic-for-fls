/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'path';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { CallRecord, HallAudioSource, HallSourceKind, HallSourceRecord, LogEntry } from '../types.js';
import { encryptAudioBufferPayload, ensureEncryptedS3Key, getArchiveS3Client } from './s3-archive.js';
import {
  buildHallArchiveS3Key,
  computeAudioSha256,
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
import {
  normalizeHallContractSegmentInS3,
  type HallNormalizedAudioResult,
} from './hallAudioNormalizer.js';
import {
  validateHallContractAgainstRegistry,
  validateHallSegmentManifest,
} from './hallInboxContract.js';
import {
  ensureHallRegistryInitialized,
  type HallRegistryPersistFn,
  recordHallSegmentAndScheduleSave,
  scheduleHallSegmentStoreSave,
  touchHallSourceHeartbeat,
} from './hallRegistry.js';
import {
  checkHallSegmentDuplicateOrConflict,
  classifyHallInboxObject,
  type HallUnsortedDbSlice,
  moveObjectToHallUnsorted,
  reconcileHallContractPairsAndOrphans,
} from './hallUnsortedManager.js';
import { mapSourceKindToLegacyHallSource } from './hallIngestService.js';
import {
  appendSegmentToPendingDialogueWindow,
  buildDialogueWindowFilename,
  popReadyPendingDialogueWindows,
  stitchNormalizedMono16kWavBuffers,
} from './hallDialogueWindowStitcher.js';
import { getHallDialogueWindowSettings } from './hallVadWindowConfig.js';
import type { HallPendingDialogueWindow, HallPendingWindowSegment } from '../types.js';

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
  putObject?: (
    destKey: string,
    body: Buffer,
    options?: { contentType?: string; metadata?: Record<string, string> }
  ) => Promise<void>;
  objectExists?: (key: string) => Promise<boolean>;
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
  status:
    | 'ingested'
    | 'waiting_pair'
    | 'awaiting_confirmation'
    | 'duplicate'
    | 'failed'
    | 'contract_normalized'
    | 'dialogue_window_buffered'
    | 'dialogue_window_skipped_short'
    | 'waiting_manifest_pair'
    | 'unsorted';
  callId?: string;
  archiveKey?: string;
  processingKey?: string;
  failedKey?: string;
  unsortedKey?: string;
  dialogueWindowId?: string;
  stitchedSegmentCount?: number;
  error?: string;
}

export interface HallInboxPollResult {
  polledAt: string;
  configured: boolean;
  inboxPrefix: string;
  scannedCount: number;
  processedCount: number;
  contractProcessedCount?: number;
  contractWaitingPairsCount?: number;
  dialogueWindowsFlushedCount?: number;
  dialogueSegmentsBufferedCount?: number;
  dialogueShortWindowsSkippedCount?: number;
  unsortedMovedCount?: number;
  orphansMovedCount?: number;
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
  getDb?: () => HallUnsortedDbSlice | null;
  persistDb?: HallRegistryPersistFn<any>;
  getExistingCalls: () => CallRecord[];
  getSalonName?: () => string;
  getSalonTimeZone?: () => string;
  getInboxPrefix?: () => string;
  getDurationSeconds?: (buffer: Buffer, filename: string) => number | undefined;
  normalizeContractAudio?: (buffer: Buffer) => HallNormalizedAudioResult;
  orphanGraceMs?: number;
  /** Включает склейку подряд идущих контрактных сегментов одного источника в диалоговое окно перед ASR */
  enableDialogueWindowStitching?: boolean;
  /** Принудительно закрывает и отправляет в ASR все открытые диалоговые окна в конце цикла */
  forceFlushDialogueWindows?: boolean;
  now?: () => Date;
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
    dialogueWindowMeta?: {
      windowId: string;
      segmentIds: string[];
      segmentCount: number;
      archiveKeys: string[];
      windowEndedAt: string;
    };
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
    async putObject(
      destKey: string,
      body: Buffer,
      options?: { contentType?: string; metadata?: Record<string, string> }
    ): Promise<void> {
      await info.s3.send(
        new PutObjectCommand({
          Bucket: info.bucket,
          Key: destKey,
          Body: body,
          ContentType: options?.contentType || 'application/octet-stream',
          Metadata: options?.metadata,
        })
      );
    },
    async objectExists(key: string): Promise<boolean> {
      try {
        await info.s3.send(
          new HeadObjectCommand({
            Bucket: info.bucket,
            Key: key,
          })
        );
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

export function isManagedInboxSubfolder(inboxPrefix: string, key: string): boolean {
  return (
    key.startsWith(`${inboxPrefix}processing/`) ||
    key.startsWith(`${inboxPrefix}failed/`) ||
    key.startsWith(`${inboxPrefix}archive/`) ||
    key.startsWith(`${inboxPrefix}_probe/`) ||
    key.startsWith(`${inboxPrefix}_unsorted/`)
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
      candidate !== '_probe' &&
      candidate !== '_unsorted'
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
  const currentNow = deps.now ? deps.now() : new Date();
  const polledAt = currentNow.toISOString();
  const inboxPrefix = getHallInboxPrefix(deps.getInboxPrefix?.());

  if (pollerState.isPolling) {
    return {
      polledAt,
      configured: true,
      inboxPrefix,
      scannedCount: 0,
      processedCount: 0,
      contractProcessedCount: 0,
      contractWaitingPairsCount: 0,
      unsortedMovedCount: 0,
      orphansMovedCount: 0,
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
    contractProcessedCount: 0,
    contractWaitingPairsCount: 0,
    unsortedMovedCount: 0,
    orphansMovedCount: 0,
    waitingPairCount: 0,
    releasedTimedOutPairsCount: 0,
    awaitingConfirmationCount: 0,
    duplicateCount: 0,
    failedCount: 0,
    dialogueWindowsFlushedCount: 0,
    dialogueShortWindowsSkippedCount: 0,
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
    // Управляемые подпапки (processing/, failed/, archive/, _probe/, _unsorted/) никогда не сканируются
    const pendingObjects = allObjects.filter(
      (obj) => obj.key && !obj.key.endsWith('/') && !isManagedInboxSubfolder(inboxPrefix, obj.key)
    );

    result.scannedCount = pendingObjects.length;

    const moveObject = async (fromKey: string, toKey: string): Promise<void> => {
      await adapter.copyObject(fromKey, toKey);
      await adapter.deleteObject(fromKey);
    };

    const dbSlice = deps.getDb ? deps.getDb() : null;
    if (dbSlice) {
      ensureHallRegistryInitialized(dbSlice);
    }

    const unsortedS3Ops = {
      copyObject: (src: string, dst: string) => adapter.copyObject(src, dst),
      deleteObject: (k: string) => adapter.deleteObject(k),
      objectExists: adapter.objectExists
        ? (k: string) => adapter.objectExists!(k)
        : undefined,
      listObjects: (pref: string) => adapter.listObjects(pref),
    };

    // Разделение объектов на: (1) новый контракт, (2) совместимый старый формат, (3) чужеродные -> _unsorted/
    const contractObjects: S3InboxObjectSummary[] = [];
    const legacyObjects: S3InboxObjectSummary[] = [];

    for (const item of pendingObjects) {
      const decision = classifyHallInboxObject(item.key, dbSlice, { inboxPrefix });
      if (decision.route === 'ignore_managed') {
        continue;
      }
      if (decision.route === 'new_contract') {
        contractObjects.push(item);
        continue;
      }
      if (decision.route === 'legacy_compatible') {
        legacyObjects.push(item);
        continue;
      }
      // route === 'unsorted': если реестр залов подключён (getDb), переносим чужеродные/невалидные в _unsorted/
      if (dbSlice) {
        try {
          const moved = await moveObjectToHallUnsorted({
            db: dbSlice,
            ops: unsortedS3Ops,
            sourceKey: item.key,
            reason: decision.reason,
            reasonDetails: decision.details,
            detectedHallId: decision.detectedHallId,
            detectedSourceId: decision.detectedSourceId,
            detectedDateYmd: decision.detectedDateYmd,
            sizeBytes: item.size,
            inboxPrefix,
            now: currentNow,
            persistFn: deps.persistDb,
          });
          if (moved.moved && moved.unsortedKey) {
            result.unsortedMovedCount = (result.unsortedMovedCount || 0) + 1;
            deps.appendLog(
              'warning',
              'hall',
              `[S3 Inbox] Объект "${item.key}" перенесён в _unsorted/ (${decision.reason}).`,
              `unsortedKey=${moved.unsortedKey}`
            );
            result.outcomes.push({
              key: item.key,
              filename: path.basename(item.key),
              status: 'unsorted',
              unsortedKey: moved.unsortedKey,
              error: decision.details,
            });
            continue;
          }
          if (moved.skippedLegacy) {
            legacyObjects.push(item);
            continue;
          }
        } catch (unsortedErr: any) {
          deps.appendLog(
            'error',
            'hall',
            `[S3 Inbox] Ошибка переноса "${item.key}" в _unsorted/: ${unsortedErr?.message || unsortedErr}`
          );
          result.failedCount += 1;
          result.outcomes.push({
            key: item.key,
            filename: path.basename(item.key),
            status: 'failed',
            error: unsortedErr?.message || String(unsortedErr),
          });
          continue;
        }
      } else {
        // Автономный режим без реестра db (обратная совместимость для старых вызовов)
        legacyObjects.push(item);
      }
    }

    // ─── Ветка А: обработка сегментов нового контракта hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_*.wav + .json ───
    const dialogueSettings = getHallDialogueWindowSettings((dbSlice as any)?.config);
    const dialogueWindowEnabled =
      deps.enableDialogueWindowStitching !== undefined
        ? deps.enableDialogueWindowStitching
        : Boolean((dbSlice as any)?.config?.hallDialogueWindowEnabled === true);
    const hasPendingDialogueWindows =
      dialogueWindowEnabled &&
      Array.isArray(dbSlice?.hallPendingDialogueWindows) &&
      dbSlice.hallPendingDialogueWindows.length > 0;

    if (contractObjects.length > 0 || hasPendingDialogueWindows) {
      const effectiveContractDb: HallUnsortedDbSlice = dbSlice || {
        calls: deps.getExistingCalls(),
      };
      ensureHallRegistryInitialized(effectiveContractDb);

      const inMemoryNormalizedBuffers = new Map<string, Buffer>();
      const windowsToFlush: HallPendingDialogueWindow[] = [];

      const reconciled = contractObjects.length > 0
        ? await reconcileHallContractPairsAndOrphans({
            db: effectiveContractDb,
            ops: unsortedS3Ops,
            objects: contractObjects,
            inboxPrefix,
            orphanGraceMs: deps.orphanGraceMs,
            now: currentNow,
            persistFn: deps.persistDb,
          })
        : { readyPairs: [], waitingPairs: [], orphansMoved: [] };

      // Хронологическая сортировка готовых пар по (hallId, sourceId, key),
      // чтобы склейка диалоговых окон всегда получала сегменты строго по порядку времени.
      reconciled.readyPairs.sort((a, b) => {
        if (a.hallId !== b.hallId) return a.hallId.localeCompare(b.hallId);
        if (a.sourceId !== b.sourceId) return a.sourceId.localeCompare(b.sourceId);
        return a.audio.key.localeCompare(b.audio.key);
      });

      for (const waiting of reconciled.waitingPairs) {
        result.contractWaitingPairsCount = (result.contractWaitingPairsCount || 0) + 1;
        result.outcomes.push({
          key: waiting.object.key,
          filename: path.basename(waiting.object.key),
          status: 'waiting_manifest_pair',
        });
      }

      for (const movedOrphan of reconciled.orphansMoved) {
        result.orphansMovedCount = (result.orphansMovedCount || 0) + 1;
        result.unsortedMovedCount = (result.unsortedMovedCount || 0) + 1;
        deps.appendLog(
          'warning',
          'hall',
          `[S3 Inbox] Сирота "${movedOrphan.object.key}" перемещена в _unsorted/ (${movedOrphan.reason}).`,
          `unsortedKey=${movedOrphan.unsortedKey}`
        );
        result.outcomes.push({
          key: movedOrphan.object.key,
          filename: path.basename(movedOrphan.object.key),
          status: 'unsorted',
          unsortedKey: movedOrphan.unsortedKey,
          error: movedOrphan.reason,
        });
      }

      const salonTimeZone = resolveReportTimeZone(deps.getSalonTimeZone?.());
      const runtimeLimits = getHallRuntimeLimits();

      const moveContractPairToUnsorted = async (
        audioKey: string,
        manifestKey: string,
        reason: string,
        reasonDetails: string,
        meta: { hallId: string; sourceId: string; dateYmd: string; audioSize?: number; sha256?: string | null }
      ): Promise<string | undefined> => {
        const movedAudio = await moveObjectToHallUnsorted({
          db: effectiveContractDb,
          ops: unsortedS3Ops,
          sourceKey: audioKey,
          reason,
          reasonDetails,
          detectedHallId: meta.hallId,
          detectedSourceId: meta.sourceId,
          detectedDateYmd: meta.dateYmd,
          sizeBytes: meta.audioSize ?? null,
          sha256: meta.sha256 ?? null,
          inboxPrefix,
          now: currentNow,
          force: true,
          persistFn: deps.persistDb,
        });
        await moveObjectToHallUnsorted({
          db: effectiveContractDb,
          ops: unsortedS3Ops,
          sourceKey: manifestKey,
          reason,
          reasonDetails,
          detectedHallId: meta.hallId,
          detectedSourceId: meta.sourceId,
          detectedDateYmd: meta.dateYmd,
          inboxPrefix,
          now: currentNow,
          force: true,
          persistFn: deps.persistDb,
        }).catch(() => {});
        return movedAudio.unsortedKey;
      };

      for (const pair of reconciled.readyPairs) {
        const audioFilename = path.basename(pair.audio.key);
        try {
          if ((pair.audio.size || 0) > runtimeLimits.maxFileSizeBytes) {
            const sizeMb = ((pair.audio.size || 0) / (1024 * 1024)).toFixed(1);
            const errorMsg = `Контрактный сегмент "${audioFilename}" (${sizeMb} МБ) превышает лимит ${runtimeLimits.maxFileSizeMb} МБ.`;
            const unsortedKey = await moveContractPairToUnsorted(
              pair.audio.key,
              pair.manifest.key,
              'size_limit_exceeded',
              errorMsg,
              { hallId: pair.hallId, sourceId: pair.sourceId, dateYmd: pair.dateYmd, audioSize: pair.audio.size }
            );
            result.unsortedMovedCount = (result.unsortedMovedCount || 0) + 1;
            result.failedCount += 1;
            deps.appendLog('error', 'hall', `[S3 Inbox] ${errorMsg}`, `unsortedKey=${unsortedKey || 'n/a'}`);
            result.outcomes.push({
              key: pair.audio.key,
              filename: audioFilename,
              status: 'unsorted',
              unsortedKey,
              error: errorMsg,
            });
            continue;
          }

          const [manifestDownloaded, audioDownloaded] = await Promise.all([
            adapter.getObject(pair.manifest.key),
            adapter.getObject(pair.audio.key),
          ]);
          const originalSha256 = computeAudioSha256(audioDownloaded.buffer);

          const manifestValidation = validateHallSegmentManifest(manifestDownloaded.buffer, {
            hallId: pair.hallId,
            sourceId: pair.sourceId,
            actualSha256: originalSha256,
            actualSizeBytes: audioDownloaded.buffer.length,
          });

          if (manifestValidation.valid === false) {
            const details = manifestValidation.errors.join('; ');
            const unsortedKey = await moveContractPairToUnsorted(
              pair.audio.key,
              pair.manifest.key,
              manifestValidation.reason,
              details,
              {
                hallId: pair.hallId,
                sourceId: pair.sourceId,
                dateYmd: pair.dateYmd,
                audioSize: audioDownloaded.buffer.length,
                sha256: originalSha256,
              }
            );
            result.unsortedMovedCount = (result.unsortedMovedCount || 0) + 1;
            deps.appendLog(
              'warning',
              'hall',
              `[S3 Inbox] Невалидный манифест для "${pair.audio.key}" (${manifestValidation.reason}): ${details}`,
              `unsortedKey=${unsortedKey || 'n/a'}`
            );
            result.outcomes.push({
              key: pair.audio.key,
              filename: audioFilename,
              status: 'unsorted',
              unsortedKey,
              error: details,
            });
            continue;
          }

          const manifest = manifestValidation.manifest;
          let resolvedSourceKind: HallSourceKind = manifest.source_kind || 'other';

          if (dbSlice) {
            const regCheck = validateHallContractAgainstRegistry(
              { hallId: pair.hallId, sourceId: pair.sourceId },
              effectiveContractDb,
              { allowUnregisteredSource: true }
            );
            if (!regCheck.valid) {
              const unsortedKey = await moveContractPairToUnsorted(
                pair.audio.key,
                pair.manifest.key,
                regCheck.reason || 'unknown_source',
                regCheck.details || 'Нарушение реестра залов/источников.',
                {
                  hallId: pair.hallId,
                  sourceId: pair.sourceId,
                  dateYmd: pair.dateYmd,
                  audioSize: audioDownloaded.buffer.length,
                  sha256: originalSha256,
                }
              );
              result.unsortedMovedCount = (result.unsortedMovedCount || 0) + 1;
              deps.appendLog(
                'warning',
                'hall',
                `[S3 Inbox] Контрактный сегмент "${pair.audio.key}" отклонён реестром (${regCheck.reason}): ${regCheck.details}`,
                `unsortedKey=${unsortedKey || 'n/a'}`
              );
              result.outcomes.push({
                key: pair.audio.key,
                filename: audioFilename,
                status: 'unsorted',
                unsortedKey,
                error: regCheck.details,
              });
              continue;
            }

            if (regCheck.source) {
              resolvedSourceKind = regCheck.source.kind;
            } else if (regCheck.hall?.auto_register_sources) {
              const newSrc: HallSourceRecord = {
                id: pair.sourceId,
                hall_id: pair.hallId,
                name: pair.sourceId,
                kind: resolvedSourceKind,
                hall_source: mapSourceKindToLegacyHallSource(resolvedSourceKind),
                enabled: true,
                self_registered: true,
                last_seen_at: polledAt,
                last_segment_at: manifest.started_at,
                last_segment_key: pair.audio.key,
                total_segments: 0,
                ...(manifest.client_meta ? { device_meta: manifest.client_meta } : {}),
                created_at: polledAt,
                updated_at: polledAt,
              };
              effectiveContractDb.hallSources!.push(newSrc);
              scheduleHallSegmentStoreSave(effectiveContractDb, deps.persistDb);
              deps.appendLog(
                'info',
                'hall',
                `[S3 Inbox] Саморегистрация источника "${pair.sourceId}" в зале "${pair.hallId}" по контрактному манифесту.`
              );
            }
          }

          // Проверка дублей и конфликтов перезаписи (с учётом того, что статус 'received' от /api/hall/ingest ожидает обработки поллером)
          const dupCheck = checkHallSegmentDuplicateOrConflict(effectiveContractDb, {
            hallId: pair.hallId,
            sourceId: pair.sourceId,
            startedAt: manifest.started_at,
            s3AudioKey: pair.audio.key,
            sha256: originalSha256,
          });

          if (dupCheck.verdict === 'overwrite_conflict') {
            const unsortedKey = await moveContractPairToUnsorted(
              pair.audio.key,
              pair.manifest.key,
              'duplicate_conflict',
              `Конфликт перезаписи сегмента "${pair.audio.key}" (разный sha256).`,
              {
                hallId: pair.hallId,
                sourceId: pair.sourceId,
                dateYmd: pair.dateYmd,
                audioSize: audioDownloaded.buffer.length,
                sha256: originalSha256,
              }
            );
            result.unsortedMovedCount = (result.unsortedMovedCount || 0) + 1;
            result.duplicateCount += 1;
            touchHallSourceHeartbeat(effectiveContractDb, pair.sourceId, pair.hallId, polledAt, deps.persistDb);
            result.outcomes.push({
              key: pair.audio.key,
              filename: audioFilename,
              status: 'unsorted',
              unsortedKey,
              error: 'duplicate_conflict',
            });
            continue;
          }

          const isOwnPendingIngestRecord =
            (dupCheck.verdict === 'idempotent_duplicate' || dupCheck.verdict === 'duplicate_sha256') &&
            dupCheck.existingSegment?.s3_audio_key === pair.audio.key &&
            dupCheck.existingSegment?.status === 'received' &&
            !('existingCallId' in dupCheck && dupCheck.existingCallId);

          if (
            !isOwnPendingIngestRecord &&
            (dupCheck.verdict === 'idempotent_duplicate' || dupCheck.verdict === 'duplicate_sha256')
          ) {
            const unsortedKey = await moveContractPairToUnsorted(
              pair.audio.key,
              pair.manifest.key,
              'duplicate_segment',
              `Дубликат уже обработанного сегмента (${dupCheck.verdict}).`,
              {
                hallId: pair.hallId,
                sourceId: pair.sourceId,
                dateYmd: pair.dateYmd,
                audioSize: audioDownloaded.buffer.length,
                sha256: originalSha256,
              }
            );
            result.duplicateCount += 1;
            result.unsortedMovedCount = (result.unsortedMovedCount || 0) + 1;
            touchHallSourceHeartbeat(effectiveContractDb, pair.sourceId, pair.hallId, polledAt, deps.persistDb);
            result.outcomes.push({
              key: pair.audio.key,
              filename: audioFilename,
              status: 'duplicate',
              unsortedKey,
            });
            continue;
          }

          if (!adapter.putObject) {
            throw new Error(
              'S3-адаптер не поддерживает putObject для записи нормализованного сегмента в processing/.'
            );
          }

          // Шаг 4: серверная нормализация (16 kHz mono WAV + loudnorm без обрезки тишины) в отдельный ключ processing/
          // Оригинальный объект pair.audio.key при этом НЕ перезаписывается и остаётся целым до успешного архивирования.
          const norm = await normalizeHallContractSegmentInS3({
            db: effectiveContractDb,
            ops: {
              getObject: async (k) => (k === pair.audio.key ? audioDownloaded : adapter.getObject(k)),
              putObject: (k, body, opts) => adapter.putObject!(k, body, opts),
              objectExists: adapter.objectExists ? (k) => adapter.objectExists!(k) : undefined,
              listObjects: (pref) => adapter.listObjects(pref),
            },
            audioKey: pair.audio.key,
            startedAt: manifest.started_at,
            manifestKey: pair.manifest.key,
            inboxPrefix,
            persistFn: deps.persistDb,
            normalizer: deps.normalizeContractAudio,
          });

          const existingCalls = deps.getExistingCalls();
          const validation = validateHallAudioFile({
            buffer: norm.result.normalizedBuffer,
            filename: audioFilename,
            mimeType: 'audio/wav',
            existingCalls,
            durationSecondsOverride: norm.result.durationSec || manifest.duration_sec,
          });

          if (!validation.valid) {
            const unsortedKey = await moveContractPairToUnsorted(
              pair.audio.key,
              pair.manifest.key,
              validation.errorCode || 'validation_failed',
              validation.errorMessage || 'Нормализованный сегмент не прошёл валидацию.',
              {
                hallId: pair.hallId,
                sourceId: pair.sourceId,
                dateYmd: pair.dateYmd,
                audioSize: audioDownloaded.buffer.length,
                sha256: originalSha256,
              }
            );
            result.unsortedMovedCount = (result.unsortedMovedCount || 0) + 1;
            if (validation.errorCode === 'duplicate_sha256') {
              result.duplicateCount += 1;
            } else {
              result.failedCount += 1;
            }
            result.outcomes.push({
              key: pair.audio.key,
              filename: audioFilename,
              status: validation.errorCode === 'duplicate_sha256' ? 'duplicate' : 'failed',
              processingKey: norm.processingKey,
              unsortedKey,
              error: validation.errorMessage,
            });
            continue;
          }

          const parsedStarted = parseHallStartedAtInput(manifest.started_at, salonTimeZone);
          const resolvedStartedAt = parsedStarted.valid ? parsedStarted.utcIso : manifest.started_at;
          const hallSourceLegacy = mapSourceKindToLegacyHallSource(resolvedSourceKind);

          if (dialogueWindowEnabled) {
            // Режим диалоговых окон перед ASR:
            // 1) Индивидуальный оригинал сегмента СРАЗУ шифруется и сохраняется в S3-архив (152-ФЗ без изменений).
            const segmentArchiveKey = ensureEncryptedS3Key(
              buildHallArchiveS3Key({
                keyPrefix: adapter.keyPrefix,
                startedAt: resolvedStartedAt,
                hallId: pair.hallId,
                callId: norm.segmentSummary.id,
                filename: audioFilename,
              })
            );

            let storedEncrypted = false;
            if (adapter.putEncryptedObject) {
              await adapter.putEncryptedObject(segmentArchiveKey, audioDownloaded.buffer, {
                mimeType: audioDownloaded.contentType || 'audio/wav',
                originalFilename: audioFilename,
                sha256: originalSha256,
                metadata: {
                  source: 'hall',
                  'hall-source': hallSourceLegacy,
                  'hall-id': pair.hallId,
                  'device-id': pair.sourceId,
                  'segment-id': norm.segmentSummary.id,
                  sha256: originalSha256,
                },
              });
              storedEncrypted = true;
            } else {
              await adapter.copyObject(pair.audio.key, segmentArchiveKey);
            }

            // 2) Фиксируем сегмент в hallSegments + heartbeat и очищаем входную пару из hall-inbox/
            recordHallSegmentAndScheduleSave(
              effectiveContractDb,
              {
                ...norm.segmentSummary,
                status: 'normalized',
                normalized: true,
                processing_s3_key: norm.processingKey,
                archive_s3_key: segmentArchiveKey,
                call_id: null,
                error: null,
              },
              deps.persistDb
            );
            touchHallSourceHeartbeat(effectiveContractDb, pair.sourceId, pair.hallId, polledAt, deps.persistDb);

            await adapter.deleteObject(pair.audio.key);
            await adapter.deleteObject(pair.manifest.key).catch(() => {});

            // 3) Добавляем сегмент в буфер диалогового окна источника (hall_id, source_id)
            const effectiveDurationSec =
              Number.isFinite(norm.result.durationSec) && norm.result.durationSec > 0
                ? norm.result.durationSec
                : Math.max(0.1, Number(manifest.duration_sec) || 1);
            const startMs = Date.parse(resolvedStartedAt);
            const endedAtIso = Number.isFinite(startMs)
              ? new Date(startMs + Math.round(effectiveDurationSec * 1000)).toISOString()
              : resolvedStartedAt;

            inMemoryNormalizedBuffers.set(norm.processingKey, norm.result.normalizedBuffer);

            const pendingSeg: HallPendingWindowSegment = {
              segment_id: norm.segmentSummary.id,
              hall_id: pair.hallId,
              source_id: pair.sourceId,
              hall_source: hallSourceLegacy,
              source_kind: resolvedSourceKind,
              s3_audio_key: pair.audio.key,
              processing_s3_key: norm.processingKey,
              archive_s3_key: segmentArchiveKey,
              archive_encrypted: storedEncrypted,
              filename: audioFilename,
              started_at: resolvedStartedAt,
              ended_at: endedAtIso,
              duration_sec: effectiveDurationSec,
              started_at_local: parsedStarted.valid ? parsedStarted.localIsoWithOffset : undefined,
              started_at_timezone: parsedStarted.valid ? parsedStarted.timeZone : salonTimeZone,
              started_at_offset: parsedStarted.valid ? parsedStarted.offset : undefined,
              sha256: originalSha256,
              size_bytes: audioDownloaded.buffer.length,
              received_at: polledAt,
            };

            const appendRes = appendSegmentToPendingDialogueWindow(
              effectiveContractDb,
              pendingSeg,
              dialogueSettings
            );
            if (appendRes.closedWindows.length > 0) {
              windowsToFlush.push(...appendRes.closedWindows);
            }
            if (deps.persistDb) {
              await deps.persistDb(effectiveContractDb);
            }

            result.contractProcessedCount = (result.contractProcessedCount || 0) + 1;
            result.dialogueSegmentsBufferedCount = (result.dialogueSegmentsBufferedCount || 0) + 1;
            result.outcomes.push({
              key: pair.audio.key,
              filename: audioFilename,
              status: 'dialogue_window_buffered',
              processingKey: norm.processingKey,
              archiveKey: segmentArchiveKey,
              dialogueWindowId: appendRes.activeWindow.window_id,
            });
            continue;
          }

          const ingested = await deps.ingestValidatedFile({
            buffer: norm.result.normalizedBuffer,
            filename: audioFilename,
            mimeType: 'audio/wav',
            validation,
            hallSource: hallSourceLegacy,
            hallId: pair.hallId,
            deviceId: pair.sourceId,
            startedAt: resolvedStartedAt,
            startedAtLocal: parsedStarted.valid ? parsedStarted.localIsoWithOffset : undefined,
            startedAtTimezone: parsedStarted.valid ? parsedStarted.timeZone : salonTimeZone,
            startedAtOffset: parsedStarted.valid ? parsedStarted.offset : undefined,
            startedAtParsed: true,
            sourceS3Key: pair.audio.key,
            processingS3Key: norm.processingKey,
          });

          // Архивируем ОРИГИНАЛ в зашифрованный S3-архив (152-ФЗ) до очистки входной пары в hall-inbox/
          const archiveKey = ensureEncryptedS3Key(
            buildHallArchiveS3Key({
              keyPrefix: adapter.keyPrefix,
              startedAt: ingested.startedAt || resolvedStartedAt,
              hallId: pair.hallId,
              callId: ingested.callId,
              filename: audioFilename,
            })
          );

          let storedEncrypted = false;
          if (adapter.putEncryptedObject) {
            await adapter.putEncryptedObject(archiveKey, audioDownloaded.buffer, {
              mimeType: audioDownloaded.contentType || 'audio/wav',
              originalFilename: audioFilename,
              sha256: originalSha256,
              metadata: {
                source: 'hall',
                'hall-source': hallSourceLegacy,
                'hall-id': pair.hallId,
                'device-id': pair.sourceId,
                'call-id': ingested.callId,
                sha256: originalSha256,
              },
            });
            storedEncrypted = true;
          } else {
            await adapter.copyObject(pair.audio.key, archiveKey);
          }

          if (deps.setArchiveKey) {
            await deps.setArchiveKey(ingested.callId, archiveKey, storedEncrypted, ingested.rxChannel);
          }

          // Фиксируем успешную нормализацию и привязку к call_id + обновляем heartbeat источника
          recordHallSegmentAndScheduleSave(
            effectiveContractDb,
            {
              ...norm.segmentSummary,
              status: 'processed',
              normalized: true,
              processing_s3_key: norm.processingKey,
              archive_s3_key: archiveKey,
              call_id: ingested.callId,
              error: null,
            },
            deps.persistDb
          );
          touchHallSourceHeartbeat(effectiveContractDb, pair.sourceId, pair.hallId, polledAt, deps.persistDb);

          if (deps.pipelineQueue) {
            deps.pipelineQueue.enqueue(ingested.callId, { channel: 's3_inbox' });
          } else if (deps.triggerPipeline) {
            await deps.triggerPipeline(ingested.callId);
          }

          // Только после успешного сохранения оригинала в archiveKey и постановки в конвейер очищаем входную пару из инбокса
          await adapter.deleteObject(pair.audio.key);
          await adapter.deleteObject(pair.manifest.key).catch(() => {});

          result.processedCount += 1;
          result.contractProcessedCount = (result.contractProcessedCount || 0) + 1;
          deps.appendLog(
            'success',
            'hall',
            `[S3 Inbox] Контрактный сегмент "${pair.audio.key}" нормализован в ${norm.processingKey} и поставлен в очередь ASR (ID=${ingested.callId}).`,
            `hallId=${pair.hallId}, sourceId=${pair.sourceId}, archiveKey=${archiveKey}`
          );
          result.outcomes.push({
            key: pair.audio.key,
            filename: audioFilename,
            status: 'contract_normalized',
            callId: ingested.callId,
            processingKey: norm.processingKey,
            archiveKey,
          });
        } catch (contractErr: any) {
          const errMsg = contractErr?.message || String(contractErr);
          deps.appendLog(
            'error',
            'hall',
            `[S3 Inbox] Ошибка обработки контрактного сегмента "${pair.audio.key}": ${errMsg}`
          );
          result.failedCount += 1;
          result.outcomes.push({
            key: pair.audio.key,
            filename: audioFilename,
            status: 'failed',
            error: errMsg,
          });
        }
      }

      // ─── Сброс и склейка готовых диалоговых окон перед ASR ───
      if (dialogueWindowEnabled) {
        const timedOutOrFullWindows = popReadyPendingDialogueWindows(
          effectiveContractDb,
          currentNow.getTime(),
          dialogueSettings,
          { forceFlushAll: deps.forceFlushDialogueWindows }
        );
        if (timedOutOrFullWindows.length > 0) {
          windowsToFlush.push(...timedOutOrFullWindows);
        }

        for (const win of windowsToFlush) {
          const windowFilename = buildDialogueWindowFilename(win);
          const firstSeg = win.segments[0];
          const segmentIds = win.segments.map((s) => s.segment_id);
          const archiveKeys = win.segments.map((s) => s.archive_s3_key);

          // Изолированные короткие окна (< minWindowSec, без соседей в пределах gapSplitSec)
          // НЕ отправляем на ASR и GigaChat — экономим вызовы LLM и не создаём пустые карточки.
          // Исходные зашифрованные сегменты при этом уже сохранены в S3-архиве (152-ФЗ).
          if (
            dialogueSettings.minWindowSec > 0 &&
            win.total_speech_sec < dialogueSettings.minWindowSec
          ) {
            if (Array.isArray(effectiveContractDb.hallSegments)) {
              const segIdSet = new Set(segmentIds);
              for (const segRecord of effectiveContractDb.hallSegments) {
                if (segIdSet.has(segRecord.id)) {
                  segRecord.status = 'skipped_short';
                  segRecord.call_id = null;
                }
              }
            }
            for (const seg of win.segments) {
              inMemoryNormalizedBuffers.delete(seg.processing_s3_key);
              await adapter.deleteObject(seg.processing_s3_key).catch(() => {});
            }
            if (deps.persistDb) {
              await deps.persistDb(effectiveContractDb);
            }
            result.dialogueShortWindowsSkippedCount =
              (result.dialogueShortWindowsSkippedCount || 0) + 1;
            deps.appendLog(
              'info',
              'hall',
              `[S3 Inbox] Пропущено изолированное короткое окно "${windowFilename}" (${win.total_speech_sec.toFixed(1)} с < ${dialogueSettings.minWindowSec} с, ${win.segments.length} сегм.) — ASR и GigaChat не вызывались.`,
              `hallId=${win.hall_id}, sourceId=${win.source_id}, windowId=${win.window_id}, archives=${archiveKeys.length}`
            );
            result.outcomes.push({
              key: firstSeg.s3_audio_key,
              filename: windowFilename,
              status: 'dialogue_window_skipped_short',
              processingKey: firstSeg.processing_s3_key,
              archiveKey: firstSeg.archive_s3_key,
              dialogueWindowId: win.window_id,
              stitchedSegmentCount: win.segments.length,
            });
            continue;
          }

          try {
            const wavInputs = [];
            for (const seg of win.segments) {
              let segBuf = inMemoryNormalizedBuffers.get(seg.processing_s3_key);
              if (!segBuf) {
                const downloaded = await adapter.getObject(seg.processing_s3_key);
                segBuf = downloaded.buffer;
              }
              wavInputs.push({
                startedAtIso: seg.started_at,
                endedAtIso: seg.ended_at,
                wavBuffer: segBuf,
              });
            }

            const stitched = stitchNormalizedMono16kWavBuffers(wavInputs);
            const lastSeg = win.segments[win.segments.length - 1];
            const existingCalls = deps.getExistingCalls();
            const windowValidation = validateHallAudioFile({
              buffer: stitched.wavBuffer,
              filename: windowFilename,
              mimeType: 'audio/wav',
              existingCalls,
              durationSecondsOverride: stitched.durationSec,
            });

            if (!windowValidation.valid) {
              throw new Error(
                windowValidation.errorMessage || 'Склеенное диалоговое окно не прошло валидацию аудио.'
              );
            }

            const ingested = await deps.ingestValidatedFile({
              buffer: stitched.wavBuffer,
              filename: windowFilename,
              mimeType: 'audio/wav',
              validation: windowValidation,
              hallSource: win.hall_source,
              hallId: win.hall_id,
              deviceId: win.source_id,
              startedAt: firstSeg.started_at,
              startedAtLocal: firstSeg.started_at_local,
              startedAtTimezone: firstSeg.started_at_timezone || salonTimeZone,
              startedAtOffset: firstSeg.started_at_offset,
              startedAtParsed: true,
              sourceS3Key: firstSeg.s3_audio_key,
              processingS3Key: firstSeg.processing_s3_key,
              dialogueWindowMeta: {
                windowId: win.window_id,
                segmentIds,
                segmentCount: win.segments.length,
                archiveKeys,
                windowEndedAt: lastSeg.ended_at,
              },
            });

            if (deps.setArchiveKey) {
              await deps.setArchiveKey(
                ingested.callId,
                firstSeg.archive_s3_key,
                firstSeg.archive_encrypted,
                ingested.rxChannel
              );
            }

            // Привязываем все исходные сегменты окна к созданному CallRecord (архив каждого сегмента сохранён)
            if (Array.isArray(effectiveContractDb.hallSegments)) {
              const segIdSet = new Set(segmentIds);
              for (const segRecord of effectiveContractDb.hallSegments) {
                if (segIdSet.has(segRecord.id)) {
                  segRecord.status = 'processed';
                  segRecord.call_id = ingested.callId;
                }
              }
            }
            if (deps.persistDb) {
              await deps.persistDb(effectiveContractDb);
            }

            if (deps.pipelineQueue) {
              deps.pipelineQueue.enqueue(ingested.callId, { channel: 's3_inbox' });
            } else if (deps.triggerPipeline) {
              await deps.triggerPipeline(ingested.callId);
            }

            result.processedCount += 1;
            result.dialogueWindowsFlushedCount = (result.dialogueWindowsFlushedCount || 0) + 1;
            deps.appendLog(
              'success',
              'hall',
              `[S3 Inbox] Склеено диалоговое окно "${windowFilename}" (${win.segments.length} сегм., ${Math.round(stitched.durationSec)} с) -> ASR (ID=${ingested.callId}).`,
              `hallId=${win.hall_id}, sourceId=${win.source_id}, windowId=${win.window_id}, archives=${archiveKeys.length}`
            );
            result.outcomes.push({
              key: firstSeg.s3_audio_key,
              filename: windowFilename,
              status: 'contract_normalized',
              callId: ingested.callId,
              processingKey: firstSeg.processing_s3_key,
              archiveKey: firstSeg.archive_s3_key,
              dialogueWindowId: win.window_id,
              stitchedSegmentCount: win.segments.length,
            });
          } catch (winErr: any) {
            const errMsg = winErr?.message || String(winErr);
            // Возвращаем окно в буфер при временном сбое, чтобы не потерять сегменты
            if (!Array.isArray(effectiveContractDb.hallPendingDialogueWindows)) {
              effectiveContractDb.hallPendingDialogueWindows = [];
            }
            if (!effectiveContractDb.hallPendingDialogueWindows.some((w) => w.window_id === win.window_id)) {
              effectiveContractDb.hallPendingDialogueWindows.push(win);
            }
            if (deps.persistDb) {
              await deps.persistDb(effectiveContractDb);
            }
            deps.appendLog(
              'error',
              'hall',
              `[S3 Inbox] Ошибка склейки диалогового окна "${windowFilename}" (${win.window_id}): ${errMsg}`
            );
            result.failedCount += 1;
            result.outcomes.push({
              key: win.segments[0]?.s3_audio_key || windowFilename,
              filename: windowFilename,
              status: 'failed',
              dialogueWindowId: win.window_id,
              error: errMsg,
            });
          }
        }
      }
    }

    // ─── Ветка Б: старый совместимый формат (legacy _rx1/_rx2/_mix/диктофон) — без изменений поведения ───
    for (const item of legacyObjects) {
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
