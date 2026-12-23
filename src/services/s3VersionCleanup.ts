/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  ListObjectVersionsCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import type {
  HallS3VersionCleanupLastRun,
  HallS3VersioningMode,
  LogEntry,
  SystemConfig,
} from '../types.js';
import type { AppDatabase } from '../store/store.js';
import { getArchiveS3Client } from './s3-archive.js';

/**
 * Единый источник правды для политики версионирования бакета S3 и
 * периодической очистки неактуальных (noncurrent) версий и delete markers.
 *
 * Архитектурные гарантии:
 * 1. По умолчанию политика версионирования = `preserve` (read-only): деплой и рестарт
 *    НИКОГДА не включают версионирование повторно и не перетирают ручные настройки в консоли S3.
 * 2. Серверная очистка версий удаляет ТОЛЬКО неактуальные версии (`IsLatest !== true`)
 *    и delete markers старше порога `retentionHours` (по умолчанию 24 ч).
 * 3. Актуальные версии (`IsLatest === true`) и исходные зашифрованные сегменты в архиве
 *    НИКОГДА не затрагиваются.
 * 4. Delete marker с `IsLatest === true` удаляется только после того, как для данного ключа
 *    не осталось ни одной версии (исключает случайное «воскрешение» удалённого объекта).
 */

export const HALL_S3_VERSIONING_MODES: readonly HallS3VersioningMode[] = [
  'preserve',
  'suspended',
  'enabled',
] as const;

export interface HallS3VersionCleanupSettings {
  /** Политика управления версионированием бакета при старте/проверке */
  versioningMode: HallS3VersioningMode;
  /** Принудительно задана ли политика через переменную окружения S3_BUCKET_VERSIONING_MODE */
  versioningModeEnvForced: boolean;
  /** Включена ли периодическая серверная очистка неактуальных версий S3 */
  cleanupEnabled: boolean;
  /** Порог возраста неактуальных версий и delete markers в часах (0..720, по умолчанию 24 ч) */
  retentionHours: number;
  /** Интервал запуска периодической очистки в часах (1..24, по умолчанию 6 ч) */
  intervalHours: number;
}

export const HALL_S3_VERSION_CLEANUP_DEFAULTS: Readonly<
  Omit<HallS3VersionCleanupSettings, 'versioningModeEnvForced'>
> = {
  versioningMode: 'preserve',
  cleanupEnabled: true,
  retentionHours: 24,
  intervalHours: 6,
};

export const HALL_S3_VERSION_CLEANUP_BOUNDS = {
  retentionHours: { min: 0, max: 720 },
  intervalHours: { min: 1, max: 24 },
} as const;

export function parseHallS3VersioningMode(raw: unknown): HallS3VersioningMode | null {
  if (typeof raw !== 'string') return null;
  const val = raw.trim().toLowerCase();
  if (val === 'preserve' || val === 'suspended' || val === 'enabled') {
    return val;
  }
  return null;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function getHallS3VersionCleanupSettings(
  config?: Partial<SystemConfig> | null,
  env: Record<string, string | undefined> = process.env
): HallS3VersionCleanupSettings {
  const envMode = parseHallS3VersioningMode(env.S3_BUCKET_VERSIONING_MODE);
  const cfgMode = parseHallS3VersioningMode(config?.hallS3VersioningMode);
  const versioningMode: HallS3VersioningMode =
    envMode ?? cfgMode ?? HALL_S3_VERSION_CLEANUP_DEFAULTS.versioningMode;

  const envRetentionRaw = env.S3_VERSION_RETENTION_HOURS;
  const envRetention =
    envRetentionRaw !== undefined && envRetentionRaw.trim() !== ''
      ? Number(envRetentionRaw)
      : NaN;

  const retentionHours =
    config?.hallS3VersionRetentionHours !== undefined
      ? clampInt(
          config.hallS3VersionRetentionHours,
          HALL_S3_VERSION_CLEANUP_DEFAULTS.retentionHours,
          HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.min,
          HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.max
        )
      : Number.isFinite(envRetention)
      ? clampInt(
          envRetention,
          HALL_S3_VERSION_CLEANUP_DEFAULTS.retentionHours,
          HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.min,
          HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.max
        )
      : HALL_S3_VERSION_CLEANUP_DEFAULTS.retentionHours;

  const intervalHours = clampInt(
    config?.hallS3VersionCleanupIntervalHours,
    HALL_S3_VERSION_CLEANUP_DEFAULTS.intervalHours,
    HALL_S3_VERSION_CLEANUP_BOUNDS.intervalHours.min,
    HALL_S3_VERSION_CLEANUP_BOUNDS.intervalHours.max
  );

  return {
    versioningMode,
    versioningModeEnvForced: envMode !== null,
    cleanupEnabled:
      typeof config?.hallS3VersionCleanupEnabled === 'boolean'
        ? config.hallS3VersionCleanupEnabled
        : HALL_S3_VERSION_CLEANUP_DEFAULTS.cleanupEnabled,
    retentionHours,
    intervalHours,
  };
}

export interface S3VersionCleanupResult {
  ok: boolean;
  s3Configured: boolean;
  bucket?: string;
  ranAt: string;
  retentionHours: number;
  versioningStatus?: string;
  pagesScanned: number;
  scannedVersions: number;
  scannedMarkers: number;
  skippedCurrentVersions: number;
  skippedRecentNoncurrentVersions: number;
  skippedRecentOrProtectedMarkers: number;
  deletedVersions: number;
  deletedMarkers: number;
  freedBytes: number;
  breakdownByGroup: {
    dataStoreVersions: number;
    hallInboxVersions: number;
    otherVersions: number;
  };
  errors: string[];
}

export interface RunS3VersionCleanupOptions {
  s3Client?: Pick<S3Client, 'send'>;
  bucket?: string;
  retentionHours?: number;
  prefix?: string;
  maxPages?: number;
  now?: () => Date;
  appendLog?: (
    type: LogEntry['type'],
    module: LogEntry['module'],
    message: string,
    details?: string
  ) => void;
}

interface CandidateVersion {
  key: string;
  versionId: string;
  sizeBytes: number;
  lastModifiedMs: number;
}

interface CandidateDeleteMarker {
  key: string;
  versionId: string;
  isLatest: boolean;
  lastModifiedMs: number;
}

function classifyVersionKeyGroup(key: string): 'dataStoreVersions' | 'hallInboxVersions' | 'otherVersions' {
  const lower = key.toLowerCase();
  if (lower.endsWith('data-store.enc') || lower.endsWith('data-store.json')) {
    return 'dataStoreVersions';
  }
  if (lower.includes('hall-inbox/')) {
    return 'hallInboxVersions';
  }
  return 'otherVersions';
}

export function formatBytesReadable(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Б';
  if (bytes < 1024) return `${Math.round(bytes)} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

/**
 * Проходит по всем страницам `ListObjectVersions` в бакете S3 и удаляет:
 * 1. Все неактуальные версии объектов (`IsLatest !== true`) старше `retentionHours` ч.
 * 2. Все неактуальные delete markers (`IsLatest !== true`) старше `retentionHours` ч.
 * 3. Актуальные delete markers (`IsLatest === true`) старше `retentionHours` ч ТОЛЬКО ЕСЛИ
 *    для данного ключа не осталось ни одной другой версии (гарантия против «воскрешения» файла).
 *
 * Актуальные версии объектов (`IsLatest === true`) НИКОГДА не удаляются.
 */
export async function runS3NoncurrentVersionCleanup(
  options: RunS3VersionCleanupOptions = {}
): Promise<S3VersionCleanupResult> {
  const nowDate = options.now ? options.now() : new Date();
  const nowMs = nowDate.getTime();
  const ranAt = nowDate.toISOString();
  const retentionHours = clampInt(
    options.retentionHours,
    HALL_S3_VERSION_CLEANUP_DEFAULTS.retentionHours,
    HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.min,
    HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.max
  );
  const cutoffMs = nowMs - retentionHours * 3600_000;
  const maxPages = Math.max(1, Math.min(2000, options.maxPages ?? 500));

  const clientInfo =
    options.s3Client && options.bucket
      ? { s3: options.s3Client, bucket: options.bucket }
      : getArchiveS3Client();

  if (!clientInfo) {
    return {
      ok: true,
      s3Configured: false,
      ranAt,
      retentionHours,
      pagesScanned: 0,
      scannedVersions: 0,
      scannedMarkers: 0,
      skippedCurrentVersions: 0,
      skippedRecentNoncurrentVersions: 0,
      skippedRecentOrProtectedMarkers: 0,
      deletedVersions: 0,
      deletedMarkers: 0,
      freedBytes: 0,
      breakdownByGroup: {
        dataStoreVersions: 0,
        hallInboxVersions: 0,
        otherVersions: 0,
      },
      errors: [],
    };
  }

  let versioningStatus: string | undefined;
  try {
    const ver = await clientInfo.s3.send(
      new GetBucketVersioningCommand({ Bucket: clientInfo.bucket })
    );
    versioningStatus = ver?.Status || 'Disabled';
  } catch (err: any) {
    versioningStatus = `Unknown (${err?.Code || err?.name || 'error'})`;
  }

  let pagesScanned = 0;
  let scannedVersions = 0;
  let scannedMarkers = 0;
  let skippedCurrentVersions = 0;
  let skippedRecentNoncurrentVersions = 0;
  let skippedRecentOrProtectedMarkers = 0;
  let deletedVersions = 0;
  let deletedMarkers = 0;
  let freedBytes = 0;
  const breakdownByGroup = {
    dataStoreVersions: 0,
    hallInboxVersions: 0,
    otherVersions: 0,
  };
  const errors: string[] = [];

  // Ключи, у которых остаётся хотя бы одна живая/сохранённая версия объекта
  // (текущая IsLatest=true ИЛИ неактуальная младше retentionHours ИЛИ не удалось удалить).
  // Для таких ключей НЕЛЬЗЯ удалять delete marker с IsLatest=true, иначе старый файл «воскреснет»!
  const keysWithRemainingObjectVersions = new Set<string>();
  const versionsToDelete: CandidateVersion[] = [];
  const markersToEvaluate: CandidateDeleteMarker[] = [];

  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;

  try {
    while (pagesScanned < maxPages) {
      pagesScanned += 1;
      const page = await clientInfo.s3.send(
        new ListObjectVersionsCommand({
          Bucket: clientInfo.bucket,
          ...(options.prefix ? { Prefix: options.prefix } : {}),
          ...(keyMarker ? { KeyMarker: keyMarker } : {}),
          ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
          MaxKeys: 1000,
        })
      );

      for (const v of page.Versions || []) {
        scannedVersions += 1;
        const key = typeof v.Key === 'string' ? v.Key : '';
        const versionId = typeof v.VersionId === 'string' ? v.VersionId : '';
        if (!key) continue;

        // ЖЁСТКИЙ ИНВАРИАНТ: актуальную (current) версию никогда не трогаем!
        if (v.IsLatest === true) {
          skippedCurrentVersions += 1;
          keysWithRemainingObjectVersions.add(key);
          continue;
        }

        if (!versionId) {
          keysWithRemainingObjectVersions.add(key);
          continue;
        }

        const lastModifiedMs = v.LastModified ? new Date(v.LastModified).getTime() : NaN;
        const isExpired =
          retentionHours === 0 || (Number.isFinite(lastModifiedMs) && lastModifiedMs <= cutoffMs);

        if (!isExpired) {
          skippedRecentNoncurrentVersions += 1;
          keysWithRemainingObjectVersions.add(key);
          continue;
        }

        versionsToDelete.push({
          key,
          versionId,
          sizeBytes: Math.max(0, Number(v.Size) || 0),
          lastModifiedMs,
        });
      }

      for (const dm of page.DeleteMarkers || []) {
        scannedMarkers += 1;
        const key = typeof dm.Key === 'string' ? dm.Key : '';
        const versionId = typeof dm.VersionId === 'string' ? dm.VersionId : '';
        if (!key || !versionId) continue;
        const lastModifiedMs = dm.LastModified ? new Date(dm.LastModified).getTime() : NaN;
        markersToEvaluate.push({
          key,
          versionId,
          isLatest: dm.IsLatest === true,
          lastModifiedMs,
        });
      }

      if (!page.IsTruncated) break;
      const nextKey = page.NextKeyMarker;
      const nextVer = page.NextVersionIdMarker;
      if (!nextKey && !nextVer) break;
      if (nextKey === keyMarker && nextVer === versionIdMarker) break;
      keyMarker = nextKey;
      versionIdMarker = nextVer;
    }

    // Шаг 1: удаляем все подходящие неактуальные версии объектов с явным VersionId
    for (const item of versionsToDelete) {
      try {
        await clientInfo.s3.send(
          new DeleteObjectCommand({
            Bucket: clientInfo.bucket,
            Key: item.key,
            VersionId: item.versionId,
          })
        );
        deletedVersions += 1;
        freedBytes += item.sizeBytes;
        const group = classifyVersionKeyGroup(item.key);
        breakdownByGroup[group] += 1;
      } catch (delErr: any) {
        // Если удалить неактуальную версию не удалось — помечаем ключ, чтобы не удалять его delete marker
        keysWithRemainingObjectVersions.add(item.key);
        const msg = `DeleteObject(${item.key}, v=${item.versionId}): ${delErr?.Code || delErr?.message || String(delErr)}`;
        if (errors.length < 25) errors.push(msg);
      }
    }

    // Шаг 2: удаляем старые delete markers (неактуальные — всегда старше порога;
    // актуальные IsLatest=true — только если для ключа не осталось ни одной объектной версии)
    for (const dm of markersToEvaluate) {
      const isExpired =
        retentionHours === 0 ||
        (Number.isFinite(dm.lastModifiedMs) && dm.lastModifiedMs <= cutoffMs);

      if (!isExpired) {
        skippedRecentOrProtectedMarkers += 1;
        continue;
      }

      if (dm.isLatest && keysWithRemainingObjectVersions.has(dm.key)) {
        skippedRecentOrProtectedMarkers += 1;
        continue;
      }

      try {
        await clientInfo.s3.send(
          new DeleteObjectCommand({
            Bucket: clientInfo.bucket,
            Key: dm.key,
            VersionId: dm.versionId,
          })
        );
        deletedMarkers += 1;
      } catch (delErr: any) {
        const msg = `DeleteMarker(${dm.key}, v=${dm.versionId}): ${delErr?.Code || delErr?.message || String(delErr)}`;
        if (errors.length < 25) errors.push(msg);
      }
    }
  } catch (listErr: any) {
    const errMsg = `ListObjectVersions(${clientInfo.bucket}): ${listErr?.Code || listErr?.name || listErr?.message || String(listErr)}`;
    errors.push(errMsg);
    options.appendLog?.(
      'error',
      'cleanup',
      `[S3 Versions Cleanup] Ошибка перечисления версий бакета "${clientInfo.bucket}": ${listErr?.message || listErr}`,
      errMsg
    );
    return {
      ok: false,
      s3Configured: true,
      bucket: clientInfo.bucket,
      ranAt,
      retentionHours,
      versioningStatus,
      pagesScanned,
      scannedVersions,
      scannedMarkers,
      skippedCurrentVersions,
      skippedRecentNoncurrentVersions,
      skippedRecentOrProtectedMarkers,
      deletedVersions,
      deletedMarkers,
      freedBytes,
      breakdownByGroup,
      errors,
    };
  }

  const totalDeleted = deletedVersions + deletedMarkers;
  const freedReadable = formatBytesReadable(freedBytes);
  const summaryDetails =
    `bucket=${clientInfo.bucket}, versioning=${versioningStatus || 'unknown'}, ` +
    `retentionHours=${retentionHours}, pages=${pagesScanned}, ` +
    `deletedVersions=${deletedVersions} (dataStore=${breakdownByGroup.dataStoreVersions}, ` +
    `hallInbox=${breakdownByGroup.hallInboxVersions}, other=${breakdownByGroup.otherVersions}), ` +
    `deletedMarkers=${deletedMarkers}, freedBytes=${freedBytes} (${freedReadable}), ` +
    `keptCurrent=${skippedCurrentVersions}, keptRecentNoncurrent=${skippedRecentNoncurrentVersions}, ` +
    `errors=${errors.length}`;

  if (totalDeleted > 0 || errors.length > 0) {
    options.appendLog?.(
      errors.length > 0 ? 'warning' : 'success',
      'cleanup',
      `[S3 Versions Cleanup] Очистка неактуальных версий S3 завершена: удалено версий=${deletedVersions}, delete markers=${deletedMarkers}, освобождено ${freedReadable} (порог ${retentionHours} ч; актуальные версии не затронуты: ${skippedCurrentVersions}).`,
      summaryDetails
    );
  } else {
    options.appendLog?.(
      'info',
      'cleanup',
      `[S3 Versions Cleanup] Неактуальных версий старше ${retentionHours} ч не найдено (проверено версий=${scannedVersions}, delete markers=${scannedMarkers}, актуальных=${skippedCurrentVersions}).`,
      summaryDetails
    );
  }

  console.log(`[S3 Versions Cleanup] ${summaryDetails}`);

  return {
    ok: errors.length === 0,
    s3Configured: true,
    bucket: clientInfo.bucket,
    ranAt,
    retentionHours,
    versioningStatus,
    pagesScanned,
    scannedVersions,
    scannedMarkers,
    skippedCurrentVersions,
    skippedRecentNoncurrentVersions,
    skippedRecentOrProtectedMarkers,
    deletedVersions,
    deletedMarkers,
    freedBytes,
    breakdownByGroup,
    errors,
  };
}

export function toLastRunSummary(res: S3VersionCleanupResult): HallS3VersionCleanupLastRun {
  return {
    ranAt: res.ranAt,
    deletedVersions: res.deletedVersions,
    deletedMarkers: res.deletedMarkers,
    freedBytes: res.freedBytes,
    scannedVersions: res.scannedVersions,
    scannedMarkers: res.scannedMarkers,
    skippedCurrentVersions: res.skippedCurrentVersions,
    retentionHours: res.retentionHours,
    versioningStatus: res.versioningStatus,
    error: res.errors.length > 0 ? res.errors[0] : null,
  };
}

let s3VersionCleanupInFlight = false;
let s3VersionCleanupInterval: NodeJS.Timeout | null = null;
let s3VersionCleanupStartupTimeout: NodeJS.Timeout | null = null;

export interface S3VersionCleanupSchedulerDeps {
  readStore: () => Promise<AppDatabase> | AppDatabase;
  writeStore: (db: AppDatabase) => Promise<void> | void;
  appendLog?: (
    type: LogEntry['type'],
    module: LogEntry['module'],
    message: string,
    details?: string
  ) => void;
}

/**
 * Безопасный запуск одного цикла очистки версий с блокировкой повторного вхождения
 * и сохранением статистики последнего запуска в `store.config.hallS3VersionCleanupLastRun`.
 */
export async function executeManagedS3VersionCleanup(
  deps: S3VersionCleanupSchedulerDeps,
  overrides?: { retentionHours?: number; force?: boolean }
): Promise<S3VersionCleanupResult & { skippedBusy?: boolean; skippedDisabled?: boolean }> {
  const nowIso = new Date().toISOString();
  if (s3VersionCleanupInFlight) {
    return {
      ok: true,
      s3Configured: Boolean(getArchiveS3Client()),
      ranAt: nowIso,
      retentionHours: overrides?.retentionHours ?? HALL_S3_VERSION_CLEANUP_DEFAULTS.retentionHours,
      pagesScanned: 0,
      scannedVersions: 0,
      scannedMarkers: 0,
      skippedCurrentVersions: 0,
      skippedRecentNoncurrentVersions: 0,
      skippedRecentOrProtectedMarkers: 0,
      deletedVersions: 0,
      deletedMarkers: 0,
      freedBytes: 0,
      breakdownByGroup: { dataStoreVersions: 0, hallInboxVersions: 0, otherVersions: 0 },
      errors: [],
      skippedBusy: true,
    };
  }

  const store = await deps.readStore();
  const settings = getHallS3VersionCleanupSettings(store.config);
  if (!overrides?.force && !settings.cleanupEnabled) {
    return {
      ok: true,
      s3Configured: Boolean(getArchiveS3Client()),
      ranAt: nowIso,
      retentionHours: settings.retentionHours,
      pagesScanned: 0,
      scannedVersions: 0,
      scannedMarkers: 0,
      skippedCurrentVersions: 0,
      skippedRecentNoncurrentVersions: 0,
      skippedRecentOrProtectedMarkers: 0,
      deletedVersions: 0,
      deletedMarkers: 0,
      freedBytes: 0,
      breakdownByGroup: { dataStoreVersions: 0, hallInboxVersions: 0, otherVersions: 0 },
      errors: [],
      skippedDisabled: true,
    };
  }

  s3VersionCleanupInFlight = true;
  try {
    const retentionHours =
      overrides?.retentionHours !== undefined
        ? overrides.retentionHours
        : settings.retentionHours;
    const result = await runS3NoncurrentVersionCleanup({
      retentionHours,
      appendLog: deps.appendLog,
    });

    if (result.s3Configured) {
      const freshStore = await deps.readStore();
      freshStore.config.hallS3VersionCleanupLastRun = toLastRunSummary(result);
      await deps.writeStore(freshStore);
    }

    return result;
  } finally {
    s3VersionCleanupInFlight = false;
  }
}

/**
 * Периодический планировщик очистки неактуальных версий S3.
 * Проверяет расписание раз в час и запускает цикл, если с последнего запуска прошло >= `intervalHours`
 * (по умолчанию 6 ч). Первый фоновый прогон выполняется через 90 секунд после старта сервера.
 */
export function initS3VersionCleanupScheduler(deps: S3VersionCleanupSchedulerDeps): void {
  if (s3VersionCleanupInterval) return;

  const maybeRunIfDue = async (isStartup: boolean) => {
    try {
      if (!getArchiveS3Client()) return;
      const store = await deps.readStore();
      const settings = getHallS3VersionCleanupSettings(store.config);
      if (!settings.cleanupEnabled) return;

      const lastRanIso = store.config.hallS3VersionCleanupLastRun?.ranAt;
      const lastRanMs = lastRanIso ? Date.parse(lastRanIso) : NaN;
      const intervalMs = settings.intervalHours * 3600_000;
      const due = !Number.isFinite(lastRanMs) || Date.now() - lastRanMs >= intervalMs;

      if (isStartup || due) {
        await executeManagedS3VersionCleanup(deps);
      }
    } catch (err: any) {
      console.error('[S3 Versions Cleanup Scheduler Error]', err?.message || err);
    }
  };

  s3VersionCleanupStartupTimeout = setTimeout(() => {
    void maybeRunIfDue(true);
  }, 90_000);
  if (typeof s3VersionCleanupStartupTimeout.unref === 'function') {
    s3VersionCleanupStartupTimeout.unref();
  }

  s3VersionCleanupInterval = setInterval(() => {
    void maybeRunIfDue(false);
  }, 60 * 60 * 1000);
  if (typeof s3VersionCleanupInterval.unref === 'function') {
    s3VersionCleanupInterval.unref();
  }
}

export function stopS3VersionCleanupScheduler(): void {
  if (s3VersionCleanupStartupTimeout) {
    clearTimeout(s3VersionCleanupStartupTimeout);
    s3VersionCleanupStartupTimeout = null;
  }
  if (s3VersionCleanupInterval) {
    clearInterval(s3VersionCleanupInterval);
    s3VersionCleanupInterval = null;
  }
}
