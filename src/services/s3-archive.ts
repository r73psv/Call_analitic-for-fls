/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'fs';
import path from 'path';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  GetBucketVersioningCommand,
  PutBucketVersioningCommand,
} from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { encrypt, decrypt } from '../store/crypto-store.js';
import { readStore, writeStore, readStoreSync } from '../store/store.js';
import { CallRecord, HallS3VersioningMode, LogEntry, S3ArchiveBatch, S3ArchiveStatus } from '../types.js';

export interface S3ClientArchiveInfo {
  s3: S3Client;
  bucket: string;
  keyPrefix: string;
  endpoint: string;
}

/**
 * Получение настроенного S3 клиента (Timeweb S3 / S3-совместимое хранилище)
 */
export function getArchiveS3Client(): S3ClientArchiveInfo | null {
  let endpoint = (process.env.S3_ENDPOINT || '').trim();
  let accessKeyId = (process.env.S3_ACCESS_KEY || '').trim();
  let secretAccessKey = (process.env.S3_SECRET_KEY || '').trim();
  let bucket = (process.env.S3_BUCKET_NAME || '').trim();
  let region = (process.env.S3_REGION || '').trim();
  let keyPrefix = (process.env.S3_KEY_PREFIX || '').trim();

  try {
    const store = readStoreSync();
    const creds = store.config?.credentials;
    if (creds) {
      if (!endpoint && creds.s3Endpoint) endpoint = creds.s3Endpoint.trim();
      if (!accessKeyId && creds.s3AccessKey) accessKeyId = creds.s3AccessKey.trim();
      if (!secretAccessKey && creds.s3SecretKey) secretAccessKey = creds.s3SecretKey.trim();
      if (!bucket && creds.s3BucketName) bucket = creds.s3BucketName.trim();
      if (!region && creds.s3Region) region = creds.s3Region.trim();
      if (!keyPrefix && creds.s3KeyPrefix) keyPrefix = creds.s3KeyPrefix.trim();
    }
  } catch {}

  endpoint = endpoint || 'https://s3.timeweb.cloud';
  region = region || 'ru-1';
  keyPrefix = keyPrefix || 'lik28/data/';

  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
    return null;
  }

  // Ensure trailing slash on keyPrefix
  if (keyPrefix && !keyPrefix.endsWith('/')) {
    keyPrefix += '/';
  }

  const s3 = new S3Client({
    region,
    endpoint,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
    forcePathStyle: true,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: 10000,
      requestTimeout: 30000,
    }),
  });

  return { s3, bucket, keyPrefix, endpoint };
}

export interface ArchiveExecutionResult {
  success: boolean;
  archivedCount: number;
  skippedCount: number;
  totalEligible: number;
  s3Key?: string;
  s3Bucket?: string;
  archiveSizeBytes?: number;
  archiveId?: string;
  timestamp: string;
  message: string;
  error?: string;
}

/**
 * Архивация звонков старше TTL_LOG_DAYS дней в S3 хранилище с шифрованием AES-256-GCM (152-ФЗ)
 */
export async function archiveCallsToS3(
  overrideRetentionDays?: number,
  options?: { deleteLocalAfterArchive?: boolean; forceAllOlder?: boolean }
): Promise<ArchiveExecutionResult> {
  const store = await readStore();
  const now = Date.now();

  const retentionDays = overrideRetentionDays !== undefined && overrideRetentionDays >= 0
    ? overrideRetentionDays
    : (store.config.autoCleanup?.archiveOlderThanDays ||
       store.config.autoCleanup?.logRetentionDays ||
       parseInt(process.env.TTL_LOG_DAYS || '30', 10));

  const deleteLocal = options?.deleteLocalAfterArchive ?? store.config.autoCleanup?.deleteLocalAfterArchive ?? false;
  const cutoffTime = now - retentionDays * 86400000;

  // Поиск подходящих звонков старше срока хранения
  const calls = store.calls || [];
  const olderCalls = calls.filter((c: CallRecord) => {
    const callDate = new Date(c.timestamp).getTime();
    return !isNaN(callDate) && callDate < cutoffTime;
  });

  // Отделяем те, что уже заархивированы ранее
  const eligibleCalls = options?.forceAllOlder
    ? olderCalls
    : olderCalls.filter((c: CallRecord) => !c.is_archived);

  const alreadyArchivedCount = olderCalls.length - eligibleCalls.length;

  if (eligibleCalls.length === 0) {
    return {
      success: true,
      archivedCount: 0,
      skippedCount: alreadyArchivedCount,
      totalEligible: olderCalls.length,
      timestamp: new Date().toISOString(),
      message: olderCalls.length === 0
        ? `Нет звонков старше ${retentionDays} дней для архивации.`
        : `Все ${olderCalls.length} звонков старше ${retentionDays} дней уже ранее архивированы в S3.`
    };
  }

  // Проверка доступности S3
  const clientInfo = getArchiveS3Client();
  if (!clientInfo) {
    return {
      success: false,
      archivedCount: 0,
      skippedCount: alreadyArchivedCount,
      totalEligible: eligibleCalls.length,
      timestamp: new Date().toISOString(),
      message: 'S3 хранилище не настроено',
      error: 'Параметры S3 хранилища не заданы в конфигурации или .env'
    };
  }

  const { s3, bucket, keyPrefix } = clientInfo;
  const archiveId = `archive-${Date.now()}`;
  const dateStr = new Date().toISOString().slice(0, 10);
  const archiveKey = `${keyPrefix}archives/calls-${dateStr}-${archiveId}.json.enc`;

  // Сортировка звонков по времени (от старых к новым)
  const sortedEligible = [...eligibleCalls].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );

  const archivePayload = {
    archive_id: archiveId,
    created_at: new Date().toISOString(),
    salon_name: store.config.salonName || 'Fashion Look Studio',
    retention_days: retentionDays,
    calls_count: sortedEligible.length,
    compliance: '152-ФЗ ст. 5, 21 — Регламентная архивация звонков и персональных данных в S3',
    date_range: {
      from: sortedEligible[0]?.timestamp || new Date(cutoffTime).toISOString(),
      to: sortedEligible[sortedEligible.length - 1]?.timestamp || new Date().toISOString(),
    },
    calls: sortedEligible,
  };

  // 152-ФЗ: Обязательное шифрование архива алгоритмом AES-256-GCM
  const jsonStr = JSON.stringify(archivePayload, null, 2);
  const encryptedArchive = encrypt(jsonStr);
  const encryptedPayloadStr = JSON.stringify(encryptedArchive, null, 2);
  const sizeBytes = Buffer.byteLength(encryptedPayloadStr, 'utf-8');

  // Выгрузка зашифрованного архива звонков в S3
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: archiveKey,
        Body: encryptedPayloadStr,
        ContentType: 'application/octet-stream',
        Metadata: {
          'x-archive-id': archiveId,
          'x-calls-count': String(sortedEligible.length),
          'x-retention-days': String(retentionDays),
          'x-compliance': '152-FZ'
        }
      })
    );
  } catch (err: any) {
    console.error('[S3 Archive] Ошибка отправки архива в S3:', err.message);
    return {
      success: false,
      archivedCount: 0,
      skippedCount: alreadyArchivedCount,
      totalEligible: eligibleCalls.length,
      timestamp: new Date().toISOString(),
      message: `Ошибка S3 PutObject: ${err.message}`,
      error: err.message
    };
  }

  // Обновление манифеста архивов в S3
  const manifestKey = `${keyPrefix}archives/manifest.json.enc`;
  let manifestList: S3ArchiveBatch[] = [];

  try {
    const getRes = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: manifestKey }));
    const rawManifest = await getRes.Body!.transformToString('utf-8');
    const decryptedManifest = decrypt(JSON.parse(rawManifest));
    manifestList = JSON.parse(decryptedManifest);
    if (!Array.isArray(manifestList)) manifestList = [];
  } catch {
    manifestList = [];
  }

  const newBatchInfo: S3ArchiveBatch = {
    archive_id: archiveId,
    created_at: new Date().toISOString(),
    s3_key: archiveKey,
    calls_count: sortedEligible.length,
    size_bytes: sizeBytes,
    retention_days: retentionDays,
    earliest_call: archivePayload.date_range.from,
    latest_call: archivePayload.date_range.to,
  };

  manifestList.unshift(newBatchInfo);
  // Сохраняем максимум 100 последних записей манифеста
  if (manifestList.length > 100) manifestList = manifestList.slice(0, 100);

  try {
    const encManifest = encrypt(JSON.stringify(manifestList, null, 2));
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: manifestKey,
        Body: JSON.stringify(encManifest, null, 2),
        ContentType: 'application/octet-stream',
      })
    );
  } catch (mErr: any) {
    console.warn('[S3 Archive] Предупреждение: не удалось обновить манифест архивов:', mErr.message);
  }

  // Обновление локальной базы данных
  const eligibleIds = new Set(sortedEligible.map((c) => c.call_id));
  for (const call of store.calls) {
    if (eligibleIds.has(call.call_id)) {
      call.is_archived = true;
      call.archived_at = new Date().toISOString();
      call.archive_s3_key = archiveKey;

      if (deleteLocal) {
        delete call.audio_url;
        call.audio_deleted = true;
        call.audio_deleted_at = new Date().toISOString();
        call.transcript = '[Архивировано в S3 хранилище согласно 152-ФЗ]';
        call.summary = '[Архивировано в S3 хранилище]';
        call.content_deleted = true;
        call.content_deleted_at = new Date().toISOString();
      }
    }
  }

  if (!store.config.autoCleanup) {
    store.config.autoCleanup = {
      enabled: true,
      logRetentionDays: retentionDays,
      tempFilesRetentionDays: 30,
      autoRunDaily: true
    };
  }

  store.config.autoCleanup.lastArchiveTimestamp = new Date().toISOString();
  store.config.autoCleanup.lastArchiveStats = {
    archivedCount: sortedEligible.length,
    s3Key: archiveKey,
    archiveSizeBytes: sizeBytes,
    timestamp: new Date().toISOString(),
  };

  await writeStore(store);

  console.log(
    `[S3 Archive 152-ФЗ] Успешно архивировано ${sortedEligible.length} звонков старше ${retentionDays} дней ` +
    `в s3://${bucket}/${archiveKey} (${(sizeBytes / 1024).toFixed(1)} КБ)`
  );

  return {
    success: true,
    archivedCount: sortedEligible.length,
    skippedCount: alreadyArchivedCount,
    totalEligible: olderCalls.length,
    s3Key: archiveKey,
    s3Bucket: bucket,
    archiveSizeBytes: sizeBytes,
    archiveId,
    timestamp: new Date().toISOString(),
    message: `Успешно заархивировано ${sortedEligible.length} звонков в S3 (${(sizeBytes / 1024).toFixed(1)} КБ).`
  };
}

/**
 * Получение текущего статуса архивации звонков в S3
 */
export async function getS3ArchiveStatus(): Promise<S3ArchiveStatus> {
  const store = await readStore();
  const now = Date.now();

  const retentionDays = store.config.autoCleanup?.archiveOlderThanDays ||
    store.config.autoCleanup?.logRetentionDays ||
    parseInt(process.env.TTL_LOG_DAYS || '30', 10);

  const cutoffTime = now - retentionDays * 86400000;
  const calls = store.calls || [];

  let olderThanTtlCalls = 0;
  let alreadyArchivedCalls = 0;
  let pendingArchiveCalls = 0;

  for (const call of calls) {
    const callDate = new Date(call.timestamp).getTime();
    if (!isNaN(callDate) && callDate < cutoffTime) {
      olderThanTtlCalls++;
      if (call.is_archived) {
        alreadyArchivedCalls++;
      } else {
        pendingArchiveCalls++;
      }
    } else if (call.is_archived) {
      alreadyArchivedCalls++;
    }
  }

  const clientInfo = getArchiveS3Client();
  const s3Configured = !!clientInfo;
  let s3Connected = false;
  let recentBatches: S3ArchiveBatch[] = [];

  if (clientInfo) {
    try {
      await clientInfo.s3.send(new HeadBucketCommand({ Bucket: clientInfo.bucket }));
      s3Connected = true;

      // Попытка загрузить манифест архивов
      const manifestKey = `${clientInfo.keyPrefix}archives/manifest.json.enc`;
      try {
        const getRes = await clientInfo.s3.send(new GetObjectCommand({ Bucket: clientInfo.bucket, Key: manifestKey }));
        const raw = await getRes.Body!.transformToString('utf-8');
        const dec = decrypt(JSON.parse(raw));
        recentBatches = JSON.parse(dec);
        if (!Array.isArray(recentBatches)) recentBatches = [];
      } catch {}
    } catch {
      s3Connected = false;
    }
  }

  return {
    totalCalls: calls.length,
    retentionDays,
    olderThanTtlCalls,
    alreadyArchivedCalls,
    pendingArchiveCalls,
    s3Configured,
    s3Bucket: clientInfo?.bucket || process.env.S3_BUCKET_NAME || '—',
    s3Endpoint: clientInfo?.endpoint || process.env.S3_ENDPOINT || '—',
    s3Connected,
    lastArchiveStats: store.config.autoCleanup?.lastArchiveStats,
    recentBatches: recentBatches.slice(0, 10),
  };
}

/**
 * Получение списка всех сохраненных архивов звонков в S3
 */
export async function listS3Archives(): Promise<S3ArchiveBatch[]> {
  const clientInfo = getArchiveS3Client();
  if (!clientInfo) return [];

  try {
    const manifestKey = `${clientInfo.keyPrefix}archives/manifest.json.enc`;
    const res = await clientInfo.s3.send(new GetObjectCommand({ Bucket: clientInfo.bucket, Key: manifestKey }));
    const raw = await res.Body!.transformToString('utf-8');
    const dec = decrypt(JSON.parse(raw));
    const list = JSON.parse(dec);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export interface PendingAsrAudioMeta {
  storage: 's3' | 'local';
  s3Key?: string;
  localPath?: string;
  isWav: boolean;
  mimeType: string;
  sizeBytes: number;
  encrypted?: boolean;
}

export interface EncryptedAudioArchiveEnvelope {
  v: 1;
  compliance: '152-FZ';
  algorithm: 'aes-256-gcm';
  mimeType: string;
  originalFilename?: string;
  sha256?: string;
  iv: string;
  tag: string;
  encrypted: string;
}

/**
 * Шифрует бинарный аудиобуфер алгоритмом AES-256-GCM с переиспользованием encrypt() из crypto-store.ts (152-ФЗ).
 */
export function encryptAudioBufferPayload(
  buffer: Buffer,
  meta?: { mimeType?: string; originalFilename?: string; sha256?: string }
): string {
  const enc = encrypt(buffer.toString('base64'));
  const envelope: EncryptedAudioArchiveEnvelope = {
    v: 1,
    compliance: '152-FZ',
    algorithm: 'aes-256-gcm',
    mimeType: meta?.mimeType || 'audio/mpeg',
    ...(meta?.originalFilename ? { originalFilename: meta.originalFilename } : {}),
    ...(meta?.sha256 ? { sha256: meta.sha256 } : {}),
    iv: enc.iv,
    tag: enc.tag,
    encrypted: enc.encrypted,
  };
  return JSON.stringify(envelope);
}

/**
 * Расшифровывает AES-256-GCM архив аудиозаписи обратно в Buffer;
 * поддерживает обратную совместимость со старыми незашифрованными файлами при миграции.
 */
export function decryptAudioBufferPayload(
  rawBody: Buffer,
  fallbackMimeType?: string
): { buffer: Buffer; mimeType: string; originalFilename?: string; wasEncrypted: boolean } {
  const trimmed = rawBody.toString('utf8').trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.encrypted === 'string' && typeof parsed.iv === 'string' && typeof parsed.tag === 'string') {
        const base64Audio = decrypt({
          encrypted: parsed.encrypted,
          iv: parsed.iv,
          tag: parsed.tag,
        });
        return {
          buffer: Buffer.from(base64Audio, 'base64'),
          mimeType: typeof parsed.mimeType === 'string' && parsed.mimeType ? parsed.mimeType : (fallbackMimeType || 'audio/mpeg'),
          originalFilename: typeof parsed.originalFilename === 'string' ? parsed.originalFilename : undefined,
          wasEncrypted: true,
        };
      }
    } catch (err: any) {
      // Если JSON оказался не валидным или не прошёл AuthTag — пробрасываем ошибку расшифровки, не отдаём сырой шифротекст
      if (trimmed.includes('"encrypted"') && trimmed.includes('"aes-256-gcm"')) {
        throw new Error(`Ошибка расшифровки аудиооригинала AES-256-GCM: ${err?.message || err}`);
      }
    }
  }
  return {
    buffer: rawBody,
    mimeType: fallbackMimeType || 'audio/mpeg',
    wasEncrypted: false,
  };
}

/**
 * Гарантирует расширение `.enc` для ключа зашифрованного аудиообъекта в S3.
 */
export function ensureEncryptedS3Key(s3Key: string): string {
  const clean = s3Key.replace(/^\/+/, '');
  return clean.endsWith('.enc') ? clean : `${clean}.enc`;
}

/**
 * Формирует уникальный S3-ключ для телефонного аудиооригинала (коллизии исключены уникальным call_id).
 */
export function buildPhoneArchiveS3Key(params: {
  keyPrefix: string;
  timestamp?: string;
  callId: string;
  ext?: string;
}): string {
  const cleanPrefix = (params.keyPrefix || 'lik28/data/').replace(/^\/+/, '').replace(/\/+$/, '');
  const dt = params.timestamp ? new Date(params.timestamp) : new Date();
  const safeDate = isNaN(dt.getTime()) ? new Date() : dt;
  const yyyy = safeDate.getUTCFullYear();
  const mm = String(safeDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(safeDate.getUTCDate()).padStart(2, '0');
  const safeCallId = String(params.callId || 'call').replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeExt = (params.ext || 'mp3').replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'mp3';
  return `${cleanPrefix}/phone-archive/${yyyy}/${mm}/${dd}/${safeCallId}_original.${safeExt}.enc`;
}

/**
 * Загружает аудиооригинал в Timeweb S3 в клиентском шифровании AES-256-GCM (.enc, 152-ФЗ).
 */
export async function uploadEncryptedAudioOriginalToS3(params: {
  s3Key: string;
  buffer: Buffer;
  mimeType: string;
  originalFilename?: string;
  sha256?: string;
  metadata?: Record<string, string>;
}): Promise<{ s3Key: string; encryptedSizeBytes: number }> {
  const clientInfo = getArchiveS3Client();
  if (!clientInfo) {
    throw new Error('Timeweb S3 не настроен на сервере.');
  }

  const finalKey = ensureEncryptedS3Key(params.s3Key);
  const encryptedBody = encryptAudioBufferPayload(params.buffer, {
    mimeType: params.mimeType,
    originalFilename: params.originalFilename,
    sha256: params.sha256,
  });

  await clientInfo.s3.send(
    new PutObjectCommand({
      Bucket: clientInfo.bucket,
      Key: finalKey,
      Body: encryptedBody,
      ContentType: 'application/octet-stream',
      Metadata: {
        ...(params.metadata || {}),
        'x-encryption': 'aes-256-gcm',
        'x-compliance': '152-FZ',
      },
    })
  );

  return {
    s3Key: finalKey,
    encryptedSizeBytes: Buffer.byteLength(encryptedBody, 'utf8'),
  };
}

/**
 * Скачивает и расшифровывает аудиооригинал (.enc, AES-256-GCM) из Timeweb S3.
 */
export async function downloadEncryptedAudioOriginalFromS3(
  s3Key: string,
  fallbackMimeType?: string
): Promise<{ buffer: Buffer; mimeType: string; originalFilename?: string; wasEncrypted: boolean }> {
  const clientInfo = getArchiveS3Client();
  if (!clientInfo) {
    throw new Error('Timeweb S3 не настроен на сервере.');
  }

  const res = await clientInfo.s3.send(
    new GetObjectCommand({
      Bucket: clientInfo.bucket,
      Key: s3Key,
    })
  );
  if (!res.Body) {
    throw new Error('Объект аудиоархива в S3 пуст.');
  }

  const bytes = await res.Body.transformToByteArray();
  return decryptAudioBufferPayload(Buffer.from(bytes), fallbackMimeType);
}

/**
 * Безвозвратно удаляет S3-ключ вместе со всеми его версиями и delete markers (по `VersionId`).
 *
 * На версионированном бакете обычный `DeleteObjectCommand({ Bucket, Key })` без `VersionId`
 * не освобождает место — он создаёт DeleteMarker и оставляет сам объект как неактуальную версию.
 * Функция сначала перечисляет версии строго для точного ключа `Key === key` (не затрагивая
 * соседние ключи с общим префиксом), удаляет сначала объектные версии с `VersionId`, затем
 * delete markers с `VersionId`. Если `ListObjectVersions` не поддерживается провайдером,
 * пытается получить `VersionId` через `HeadObject`, а при его отсутствии — выполняет обычный
 * `DeleteObjectCommand({ Bucket, Key })`.
 */
export async function deleteS3KeyPermanently(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  key: string
): Promise<{ deletedVersions: number; deletedMarkers: number; usedBareDelete: boolean }> {
  const versionIds: string[] = [];
  const markerIds: string[] = [];
  let hasUnversionedEntry = false;
  let listedSuccessfully = false;

  try {
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    let pages = 0;

    while (pages < 50) {
      pages += 1;
      const page = await s3.send(
        new ListObjectVersionsCommand({
          Bucket: bucket,
          Prefix: key,
          ...(keyMarker ? { KeyMarker: keyMarker } : {}),
          ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
          MaxKeys: 1000,
        })
      );
      listedSuccessfully = true;

      for (const v of page.Versions || []) {
        if (v.Key !== key) continue;
        if (typeof v.VersionId === 'string' && v.VersionId.length > 0) {
          versionIds.push(v.VersionId);
        } else {
          hasUnversionedEntry = true;
        }
      }

      for (const dm of page.DeleteMarkers || []) {
        if (dm.Key !== key) continue;
        if (typeof dm.VersionId === 'string' && dm.VersionId.length > 0) {
          markerIds.push(dm.VersionId);
        }
      }

      if (!page.IsTruncated) break;
      const nextKey = page.NextKeyMarker;
      const nextVer = page.NextVersionIdMarker;
      if (!nextKey && !nextVer) break;
      // Ключи возвращаются в лексикографическом порядке — если маркер уже больше точного ключа, дальше совпадений нет
      if (nextKey && nextKey > key) break;
      if (nextKey === keyMarker && nextVer === versionIdMarker) break;
      keyMarker = nextKey;
      versionIdMarker = nextVer;
    }
  } catch {
    listedSuccessfully = false;
  }

  let deletedVersions = 0;
  let deletedMarkers = 0;
  let usedBareDelete = false;

  if (listedSuccessfully) {
    // 1. Сначала удаляем все объектные версии по точному VersionId
    for (const vid of versionIds) {
      try {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: key,
            VersionId: vid,
          })
        );
        deletedVersions += 1;
      } catch (err: any) {
        // На некоторых неверсионированных S3-провайдерах VersionId='null' не принимается -> fallback на обычный DeleteObject
        if (vid === 'null') {
          await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
          deletedVersions += 1;
          usedBareDelete = true;
        } else {
          throw err;
        }
      }
    }

    // 2. Затем удаляем все delete markers по точному VersionId
    for (const mid of markerIds) {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: key,
          VersionId: mid,
        })
      );
      deletedMarkers += 1;
    }

    if (hasUnversionedEntry && deletedVersions === 0) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      deletedVersions += 1;
      usedBareDelete = true;
    }

    return { deletedVersions, deletedMarkers, usedBareDelete };
  }

  // Fallback если ListObjectVersions недоступен (например, ограниченная IAM-политика):
  // пробуем получить VersionId через HeadObject, иначе удаляем обычным DeleteObject.
  let headVersionId: string | undefined;
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (typeof head?.VersionId === 'string' && head.VersionId.length > 0) {
      headVersionId = head.VersionId;
    }
  } catch {
    // 404 или HeadObject не поддерживается
  }

  if (headVersionId) {
    try {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: key,
          VersionId: headVersionId,
        })
      );
      return { deletedVersions: 1, deletedMarkers: 0, usedBareDelete: false };
    } catch (err: any) {
      if (headVersionId !== 'null') throw err;
    }
  }

  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  return { deletedVersions: 1, deletedMarkers: 0, usedBareDelete: true };
}

/**
 * Безвозвратно удаляет объект из Timeweb S3 по ключу со всеми его версиями (используется при регламентной очистке TTL_AUDIO_DAYS).
 */
export async function deleteS3ObjectByKey(s3Key: string): Promise<boolean> {
  if (!s3Key) return false;
  const clientInfo = getArchiveS3Client();
  if (!clientInfo) return false;

  try {
    await deleteS3KeyPermanently(clientInfo.s3, clientInfo.bucket, s3Key);
    return true;
  } catch (err: any) {
    console.warn(`[S3 Delete Error] Не удалось удалить объект ${s3Key}:`, err?.message || err);
    return false;
  }
}

function getPendingAsrLocalDir(): string {
  const dataPath = process.env.DATA_PATH || '/app/data/data-store.json';
  const baseDir = path.dirname(dataPath);
  return path.join(baseDir, 'pending-asr');
}

function sanitizePendingAsrId(callId: string): string {
  return String(callId || 'call').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'call';
}

function inferExtForPendingAudio(isWav: boolean, mimeType?: string): { ext: string; mime: string } {
  if (isWav) return { ext: 'wav', mime: 'audio/wav' };
  const m = (mimeType || '').toLowerCase();
  if (m.includes('wav')) return { ext: 'wav', mime: 'audio/wav' };
  if (m.includes('ogg') || m.includes('opus')) return { ext: 'ogg', mime: 'audio/ogg' };
  if (m.includes('webm')) return { ext: 'webm', mime: 'audio/webm' };
  if (m.includes('mp4') || m.includes('m4a')) return { ext: 'm4a', mime: 'audio/mp4' };
  return { ext: 'mp3', mime: mimeType || 'audio/mpeg' };
}

/**
 * Сохраняет аудио (или уже подготовленный WAV 16кГц моно) в S3 в зашифрованном виде AES-256-GCM (.enc)
 * для отложенной автоматической повторной расшифровки без потери звонка.
 * Если S3 не настроен или недоступен, сохраняет зашифрованно локально в `/app/data/pending-asr/`.
 */
export async function savePendingTranscriptionAudio(
  callId: string,
  audioBuffer: Buffer,
  options: { isWav: boolean; mimeType?: string }
): Promise<PendingAsrAudioMeta> {
  const safeId = sanitizePendingAsrId(callId);
  const { ext, mime } = inferExtForPendingAudio(options.isWav, options.mimeType);
  const clientInfo = getArchiveS3Client();
  const encryptedBody = encryptAudioBufferPayload(audioBuffer, {
    mimeType: mime,
    originalFilename: `${safeId}.${ext}`,
  });

  let s3Key: string | undefined;
  if (clientInfo) {
    const key = `${clientInfo.keyPrefix}pending-asr/${safeId}.${ext}.enc`;
    try {
      await clientInfo.s3.send(
        new PutObjectCommand({
          Bucket: clientInfo.bucket,
          Key: key,
          Body: encryptedBody,
          ContentType: 'application/octet-stream',
          Metadata: {
            call_id: safeId,
            wav_ready: options.isWav ? '1' : '0',
            'x-encryption': 'aes-256-gcm',
            'x-compliance': '152-FZ',
          },
        })
      );
      s3Key = key;
    } catch (err: any) {
      console.warn(
        `[S3 Pending ASR] Не удалось сохранить аудио звонка ${callId} в S3 (${err?.message || err}), используется локальный резерв.`
      );
    }
  }

  let localPath: string | undefined;
  if (!s3Key) {
    try {
      const dir = getPendingAsrLocalDir();
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      localPath = path.join(dir, `${safeId}.${ext}.enc`);
      fs.writeFileSync(localPath, encryptedBody, 'utf8');
    } catch (fsErr: any) {
      console.warn(`[Pending ASR Local] Не удалось записать локальный файл для ${callId}: ${fsErr?.message || fsErr}`);
    }
  }

  return {
    storage: s3Key ? 's3' : 'local',
    s3Key,
    localPath,
    isWav: options.isWav,
    mimeType: mime,
    sizeBytes: audioBuffer.length,
    encrypted: true,
  };
}

/**
 * Загружает и расшифровывает ранее сохранённый аудиофайл/WAV (.enc или устаревший сырой буфер) для отложенного повтора расшифровки.
 */
export async function loadPendingTranscriptionAudio(meta: {
  s3Key?: string;
  localPath?: string;
}): Promise<Buffer | null> {
  if (meta.s3Key) {
    const clientInfo = getArchiveS3Client();
    if (clientInfo) {
      try {
        const res = await clientInfo.s3.send(
          new GetObjectCommand({
            Bucket: clientInfo.bucket,
            Key: meta.s3Key,
          })
        );
        if (res.Body) {
          const bytes = await res.Body.transformToByteArray();
          return decryptAudioBufferPayload(Buffer.from(bytes)).buffer;
        }
      } catch (err: any) {
        console.warn(`[S3 Pending ASR] Ошибка чтения ${meta.s3Key} из S3: ${err?.message || err}`);
      }
    }
  }

  if (meta.localPath && fs.existsSync(meta.localPath)) {
    try {
      const raw = fs.readFileSync(meta.localPath);
      return decryptAudioBufferPayload(raw).buffer;
    } catch (err: any) {
      console.warn(`[Pending ASR Local] Ошибка чтения ${meta.localPath}: ${err?.message || err}`);
    }
  }

  return null;
}

/**
 * Удаляет временный файл отложенной расшифровки из S3 / локального диска после успешного распознавания или TTL.
 */
export async function deletePendingTranscriptionAudio(meta: {
  s3Key?: string;
  localPath?: string;
}): Promise<void> {
  if (meta.s3Key) {
    await deleteS3ObjectByKey(meta.s3Key);
  }

  if (meta.localPath && fs.existsSync(meta.localPath)) {
    try {
      fs.unlinkSync(meta.localPath);
    } catch {
      // ignore cleanup failure
    }
  }
}

/**
 * Проверяет, является ли ошибка S3 ответом 412 PreconditionFailed (сработал заголовок If-None-Match: *).
 */
export function isS3PreconditionFailedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as {
    $metadata?: { httpStatusCode?: number };
    statusCode?: number;
    Code?: string;
    code?: string;
    name?: string;
    message?: string;
  };
  const httpCode = anyErr.$metadata?.httpStatusCode ?? anyErr.statusCode;
  if (httpCode === 412) return true;
  const code = String(anyErr.Code || anyErr.code || anyErr.name || '');
  if (/PreconditionFailed/i.test(code)) return true;
  return /412|PreconditionFailed/i.test(String(anyErr.message || ''));
}

export interface HallBucketProtectionProbeResult {
  checkedAt: string;
  s3Configured: boolean;
  bucket?: string;
  endpoint?: string;
  conditionalWriteSupported: boolean | null;
  conditionalWriteStatusCode?: number | null;
  versioningSupported: boolean | null;
  versioningStatus: 'Enabled' | 'Suspended' | 'Disabled' | 'Unsupported' | 'NotConfigured';
  /** Применённая политика управления версионированием (единый источник конфигурации) */
  versioningModeApplied: HallS3VersioningMode;
  /** Была ли изменена конфигурация версионирования бакета в этом вызове */
  versioningChangedByApp: boolean;
  /** Обратная совместимость: true, если в этом вызове приложение включило версионирование */
  versioningEnabledByApp: boolean;
  protectionSummary: string;
  error?: string;
}

function resolveDefaultBucketVersioningMode(): HallS3VersioningMode {
  const raw = (process.env.S3_BUCKET_VERSIONING_MODE || '').trim().toLowerCase();
  if (raw === 'preserve' || raw === 'suspended' || raw === 'enabled') {
    return raw;
  }
  return 'preserve';
}

/**
 * Проверяет поддержку условной записи (`If-None-Match: *` → 412 PreconditionFailed)
 * и статус бакетного версионирования в Timeweb S3.
 *
 * Политика версионирования (`desiredVersioningMode`) управляется из единого источника конфигурации:
 * - `'preserve'` (по умолчанию): ТОЛЬКО чтение (`GetBucketVersioning`), ручные настройки в консоли
 *   S3 никогда не перезаписываются при деплое или перезапуске сервера;
 * - `'suspended'`: переводит `Enabled` → `Suspended` (останавливает накопление новых версий);
 * - `'enabled'`: включает версионирование (`Status: Enabled`) только при явном выборе администратора.
 *
 * Временный `_probe`-объект удаляется с явным `VersionId` (если бакет версионирован),
 * чтобы сама проверка не оставляла неактуальных версий и delete markers.
 */
export async function probeAndConfigureHallBucketProtection(options?: {
  s3Client?: Pick<S3Client, 'send'>;
  bucket?: string;
  endpoint?: string;
  inboxPrefix?: string;
  desiredVersioningMode?: HallS3VersioningMode;
  appendLog?: (
    type: LogEntry['type'],
    module: LogEntry['module'],
    message: string,
    details?: string
  ) => void;
}): Promise<HallBucketProtectionProbeResult> {
  const checkedAt = new Date().toISOString();
  const desiredMode: HallS3VersioningMode =
    options?.desiredVersioningMode ?? resolveDefaultBucketVersioningMode();
  const clientInfo = options?.s3Client && options?.bucket
    ? {
        s3: options.s3Client,
        bucket: options.bucket,
        endpoint: options.endpoint || 'https://s3.timeweb.cloud',
        keyPrefix: '',
      }
    : getArchiveS3Client();

  const logFn = options?.appendLog;

  if (!clientInfo) {
    const summary =
      'S3 Timeweb не настроен: проверка версионирования и If-None-Match отложена; серверный шаблон ключа hall-inbox/${device_id}/YYYYMMDD_HHMMSS_${uuid}<ext> активен по умолчанию.';
    logFn?.('info', 'hall', `[S3 Protection] ${summary}`);
    return {
      checkedAt,
      s3Configured: false,
      conditionalWriteSupported: null,
      conditionalWriteStatusCode: null,
      versioningSupported: null,
      versioningStatus: 'NotConfigured',
      versioningModeApplied: desiredMode,
      versioningChangedByApp: false,
      versioningEnabledByApp: false,
      protectionSummary: summary,
    };
  }

  let versioningSupported: boolean | null = null;
  let versioningStatus: HallBucketProtectionProbeResult['versioningStatus'] = 'Disabled';
  let versioningChangedByApp = false;
  let versioningEnabledByApp = false;
  let versioningDetail = '';

  try {
    const curVer = await clientInfo.s3.send(
      new GetBucketVersioningCommand({ Bucket: clientInfo.bucket })
    );
    const currentStatus: 'Enabled' | 'Suspended' | 'Disabled' =
      curVer.Status === 'Enabled'
        ? 'Enabled'
        : curVer.Status === 'Suspended'
        ? 'Suspended'
        : 'Disabled';
    versioningSupported = true;
    versioningStatus = currentStatus;

    if (desiredMode === 'preserve') {
      versioningDetail = `Версионирование бакета: Status=${currentStatus} (политика preserve — ручные настройки в консоли S3 не изменяются).`;
    } else if (desiredMode === 'suspended') {
      if (currentStatus === 'Enabled') {
        await clientInfo.s3.send(
          new PutBucketVersioningCommand({
            Bucket: clientInfo.bucket,
            VersioningConfiguration: { Status: 'Suspended' },
          })
        );
        versioningStatus = 'Suspended';
        versioningChangedByApp = true;
        versioningDetail =
          'Версионирование бакета приостановлено согласно политике suspended (Status=Suspended).';
      } else {
        versioningDetail = `Версионирование бакета не активно (Status=${currentStatus}, соответствует политике suspended).`;
      }
    } else {
      // desiredMode === 'enabled'
      if (currentStatus === 'Enabled') {
        versioningDetail = 'Версионирование бакета уже включено (Status=Enabled, политика enabled).';
      } else {
        await clientInfo.s3.send(
          new PutBucketVersioningCommand({
            Bucket: clientInfo.bucket,
            VersioningConfiguration: { Status: 'Enabled' },
          })
        );
        versioningStatus = 'Enabled';
        versioningChangedByApp = true;
        versioningEnabledByApp = true;
        versioningDetail =
          'Версионирование бакета включено согласно политике enabled (Status=Enabled).';
      }
    }
  } catch (verErr: any) {
    versioningSupported = false;
    versioningStatus = 'Unsupported';
    versioningDetail = `Версионирование бакета недоступно (${verErr?.Code || verErr?.name || verErr?.message || 'error'}): защита от затирания обеспечивается шаблоном ключа hall-inbox/\${device_id}/YYYYMMDD_HHMMSS_\${uuid}<ext>.`;
  }

  // Проверка условной записи If-None-Match: * -> повторная запись того же ключа обязана вернуть 412
  const cleanInbox = (options?.inboxPrefix || 'hall-inbox/').replace(/^\/+/, '');
  const prefixWithSlash = cleanInbox.endsWith('/') ? cleanInbox : `${cleanInbox}/`;
  const probeKey = `${prefixWithSlash}_probe/if_none_match_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`;
  let conditionalWriteSupported: boolean | null = null;
  let conditionalWriteStatusCode: number | null = null;
  let conditionalDetail = '';
  const probeVersionIdsToDelete: string[] = [];
  let probePutSucceeded = false;

  try {
    const firstPutRes = await clientInfo.s3.send(
      new PutObjectCommand({
        Bucket: clientInfo.bucket,
        Key: probeKey,
        Body: Buffer.from('probe-if-none-match-1', 'utf8'),
        ContentType: 'text/plain',
        IfNoneMatch: '*',
      })
    );
    probePutSucceeded = true;
    if (firstPutRes?.VersionId) {
      probeVersionIdsToDelete.push(firstPutRes.VersionId);
    }

    try {
      const secondPutRes = await clientInfo.s3.send(
        new PutObjectCommand({
          Bucket: clientInfo.bucket,
          Key: probeKey,
          Body: Buffer.from('probe-if-none-match-2', 'utf8'),
          ContentType: 'text/plain',
          IfNoneMatch: '*',
        })
      );
      if (secondPutRes?.VersionId) {
        probeVersionIdsToDelete.push(secondPutRes.VersionId);
      }
      // Повторный PutObject без 412 — провайдер проигнорировал If-None-Match: *
      conditionalWriteSupported = false;
      conditionalWriteStatusCode = 200;
      conditionalDetail =
        'Timeweb S3 принял повторный PutObject с If-None-Match: * без кода 412 (условная запись не сработала; коллизии исключаются UUID-шаблоном ключа).';
    } catch (condErr: any) {
      if (isS3PreconditionFailedError(condErr)) {
        conditionalWriteSupported = true;
        conditionalWriteStatusCode = 412;
        conditionalDetail =
          'Условная запись If-None-Match: * подтверждена: повторный PutObject того же ключа вернул 412 PreconditionFailed.';
      } else {
        conditionalWriteSupported = false;
        conditionalWriteStatusCode = condErr?.$metadata?.httpStatusCode || null;
        conditionalDetail = `Ошибка проверки If-None-Match: * (${condErr?.message || condErr}).`;
      }
    }
  } catch (initProbeErr: any) {
    conditionalWriteSupported = false;
    conditionalWriteStatusCode = initProbeErr?.$metadata?.httpStatusCode || null;
    conditionalDetail = `Не удалось выполнить пробный PutObject с If-None-Match: * (${initProbeErr?.message || initProbeErr}).`;
  } finally {
    if (probeVersionIdsToDelete.length > 0) {
      for (const vid of probeVersionIdsToDelete) {
        await clientInfo.s3
          .send(
            new DeleteObjectCommand({
              Bucket: clientInfo.bucket,
              Key: probeKey,
              VersionId: vid,
            })
          )
          .catch(() => {});
      }
    } else if (probePutSucceeded) {
      await clientInfo.s3
        .send(new DeleteObjectCommand({ Bucket: clientInfo.bucket, Key: probeKey }))
        .catch(() => {});
    }
  }

  const protectionSummary = `${conditionalDetail} ${versioningDetail}`.trim();
  const logType: LogEntry['type'] =
    conditionalWriteSupported && versioningSupported !== false ? 'success' : 'warning';
  logFn?.(
    logType,
    'hall',
    `[S3 Protection] Бакет "${clientInfo.bucket}": ${protectionSummary}`,
    `conditionalWriteSupported=${String(conditionalWriteSupported)} (HTTP=${String(conditionalWriteStatusCode)}), versioningStatus=${versioningStatus}, policy=${desiredMode}`
  );

  return {
    checkedAt,
    s3Configured: true,
    bucket: clientInfo.bucket,
    endpoint: clientInfo.endpoint,
    conditionalWriteSupported,
    conditionalWriteStatusCode,
    versioningSupported,
    versioningStatus,
    versioningModeApplied: desiredMode,
    versioningChangedByApp,
    versioningEnabledByApp,
    protectionSummary,
  };
}
