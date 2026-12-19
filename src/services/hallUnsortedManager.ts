/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  CallRecord,
  HallRecord,
  HallSegmentSummary,
  HallUnsortedRecord,
  SystemConfig,
} from '../types.js';
import {
  getHallInboxPrefix,
  getHallOrphanGraceMs,
  parsePcRecorderFilename,
  parseStartedAtFromFilename,
} from './hallAudioIngestion.js';
import {
  buildHallUnsortedKey,
  HallContractViolationReason,
  isValidCalendarYmd,
  parseHallInboxContractKey,
  ParsedHallSegmentContractKey,
} from './hallInboxContract.js';
import {
  DEFAULT_HALL_UNSORTED_LIMIT,
  ensureHallRegistryInitialized,
  HallRegistryPersistFn,
  HallRegistryStoreSlice,
  scheduleHallSegmentStoreSave,
} from './hallRegistry.js';

export type HallInboxRoutingOutcome =
  | {
      route: 'ignore_managed';
      subfolder: string;
      key: string;
    }
  | {
      route: 'new_contract';
      key: string;
      parsed: ParsedHallSegmentContractKey;
    }
  | {
      route: 'legacy_compatible';
      key: string;
      legacyKind: 'pc_rx_pair' | 'pc_mono_mix' | 'legacy_hall_audio';
      reason: string;
    }
  | {
      route: 'unsorted';
      key: string;
      reason: HallContractViolationReason | 'foreign_object' | 'legacy_format_deprecated' | 'duplicate_conflict';
      details: string;
      detectedHallId?: string | null;
      detectedSourceId?: string | null;
      detectedDateYmd?: string | null;
    };

export interface HallUnsortedDbSlice extends HallRegistryStoreSlice {
  calls?: CallRecord[];
  config?: Partial<SystemConfig>;
}

const LEGACY_AUDIO_EXT_RE = /\.(wav|mp3|m4a)$/i;
const PC_LEGACY_SUFFIX_RE = /(?:_rx1|_rx2|_mix)\.(wav|mp3|m4a)$/i;

export function isStrictHallContractEnabled(
  dbOrConfig?: HallUnsortedDbSlice | Partial<SystemConfig> | null
): boolean {
  if (process.env.HALL_STRICT_CONTRACT_ENABLED === 'true') return true;
  if (!dbOrConfig) return false;
  if ('hallStrictContractEnabled' in dbOrConfig) {
    return Boolean(dbOrConfig.hallStrictContractEnabled);
  }
  const slice = dbOrConfig as HallUnsortedDbSlice;
  return Boolean(slice.config?.hallStrictContractEnabled);
}

/**
 * Проверяет, относится ли объект в `hall-inbox/` к старому формату текущего поллера `hallInboxPoller.ts`:
 * - ПК-схема `_rx1`, `_rx2`, `_mix`
 * - файлы диктофона/рекордера (.wav/.mp3/.m4a) по старой структуре `hall-inbox/<file>` или `hall-inbox/<device_id>/<file>`
 * Не относит к старому формату чужеродные не-аудио файлы (.txt, .jpg, .pdf, неконтрактные .json)
 * и 4-уровневые пути в структуре нового контракта `{hall}/{YYYYMMDD}/{source}/...`.
 */
export function classifyLegacyHallInboxFormat(
  rawKey: string,
  options: {
    inboxPrefix?: string;
    knownHallIds?: ReadonlySet<string>;
  } = {}
): { isLegacy: boolean; kind?: 'pc_rx_pair' | 'pc_mono_mix' | 'legacy_hall_audio'; reason?: string } {
  const inboxPrefix = getHallInboxPrefix(options.inboxPrefix);
  const key = String(rawKey || '').replace(/^\/+/, '');
  if (!key.startsWith(inboxPrefix) || key.endsWith('/')) {
    return { isLegacy: false };
  }

  const relative = key.slice(inboxPrefix.length);
  const parts = relative.split('/').filter((p) => p.length > 0);
  if (parts.length === 0) return { isLegacy: false };

  const filename = parts[parts.length - 1];
  if (!LEGACY_AUDIO_EXT_RE.test(filename)) {
    return { isLegacy: false };
  }

  // Если это явно 4-уровневый путь под {hall_id}/{YYYYMMDD}/{source_id}/... — это контур нового контракта
  if (parts.length >= 4 && isValidCalendarYmd(parts[1])) {
    return { isLegacy: false };
  }
  if (parts.length >= 3 && options.knownHallIds?.has(parts[0]) && isValidCalendarYmd(parts[1])) {
    return { isLegacy: false };
  }

  const pcParsed = parsePcRecorderFilename(filename);
  if (pcParsed.matched) {
    return {
      isLegacy: true,
      kind: pcParsed.isMonoMix ? 'pc_mono_mix' : 'pc_rx_pair',
      reason: pcParsed.isMonoMix
        ? 'Старый формат ПК-схемы (_mix)'
        : `Старый формат ПК-схемы (${pcParsed.rxChannel || 'rx'})`,
    };
  }

  if (PC_LEGACY_SUFFIX_RE.test(filename)) {
    return {
      isLegacy: true,
      kind: /_mix\./i.test(filename) ? 'pc_mono_mix' : 'pc_rx_pair',
      reason: 'Старый формат суффикса ПК-рекордера (_rx1/_rx2/_mix)',
    };
  }

  // Старый поллер принимает WAV/MP3/M4A из корня hall-inbox/ или hall-inbox/{device_id}/
  if (parts.length <= 2) {
    const parsedTs = parseStartedAtFromFilename(filename);
    return {
      isLegacy: true,
      kind: 'legacy_hall_audio',
      reason: parsedTs.parsed
        ? 'Старый формат зального аудио (глубина <= 2, дата в имени файла)'
        : 'Старый формат зального аудио (глубина <= 2, ручное/мета-подтверждение)',
    };
  }

  return { isLegacy: false };
}

/**
 * Классифицирует объект в `hall-inbox/`:
 * (a) `new_contract` — строго соответствует `hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.wav|.json`
 * (b) `legacy_compatible` — при выключенном `hallStrictContractEnabled` файлы старого поллера НЕ трогаются
 * (c) `unsorted` — чужеродные файлы, нарушения нового контракта или устаревший формат после полного переключения флага
 */
export function classifyHallInboxObject(
  rawKey: string,
  db?: HallUnsortedDbSlice | null,
  options: {
    inboxPrefix?: string;
    strictContract?: boolean;
  } = {}
): HallInboxRoutingOutcome {
  const inboxPrefix = getHallInboxPrefix(options.inboxPrefix);
  const key = String(rawKey || '').replace(/^\/+/, '');
  const strict =
    options.strictContract !== undefined
      ? options.strictContract
      : isStrictHallContractEnabled(db);

  const parsed = parseHallInboxContractKey(key, inboxPrefix);

  if (parsed.kind === 'managed_subfolder') {
    return {
      route: 'ignore_managed',
      subfolder: parsed.subfolder,
      key,
    };
  }

  if (parsed.kind !== 'contract_violation') {
    return {
      route: 'new_contract',
      key,
      parsed,
    };
  }

  if (!strict) {
    const knownHallIds = new Set(
      (Array.isArray(db?.halls) ? db!.halls : []).map((h: HallRecord) => h.id)
    );
    const legacy = classifyLegacyHallInboxFormat(key, {
      inboxPrefix,
      knownHallIds,
    });
    if (legacy.isLegacy && legacy.kind) {
      return {
        route: 'legacy_compatible',
        key,
        legacyKind: legacy.kind,
        reason: legacy.reason || 'Старый формат зального аудио',
      };
    }
  } else {
    const knownHallIds = new Set(
      (Array.isArray(db?.halls) ? db!.halls : []).map((h: HallRecord) => h.id)
    );
    const legacy = classifyLegacyHallInboxFormat(key, {
      inboxPrefix,
      knownHallIds,
    });
    if (legacy.isLegacy) {
      return {
        route: 'unsorted',
        key,
        reason: 'legacy_format_deprecated',
        details: `Включён строгий режим контракта: файл старого формата ("${key}") перенаправлен в _unsorted/.`,
        detectedHallId: parsed.detectedHallId ?? null,
        detectedSourceId: parsed.detectedSourceId ?? null,
        detectedDateYmd: parsed.detectedDateYmd ?? null,
      };
    }
  }

  const ext = path.extname(key).toLowerCase();
  const isForeignExtension = ext !== '.wav' && ext !== '.json';
  const finalReason =
    isForeignExtension && parsed.reason === 'invalid_path_depth'
      ? 'foreign_object'
      : isForeignExtension && parsed.reason === 'invalid_segment_filename'
      ? 'foreign_object'
      : parsed.reason;

  return {
    route: 'unsorted',
    key,
    reason: finalReason,
    details: parsed.details,
    detectedHallId: parsed.detectedHallId ?? null,
    detectedSourceId: parsed.detectedSourceId ?? null,
    detectedDateYmd: parsed.detectedDateYmd ?? null,
  };
}

export interface HallUnsortedS3Operations {
  copyObject: (sourceKey: string, destKey: string) => Promise<void>;
  deleteObject: (key: string) => Promise<void>;
  objectExists?: (key: string) => Promise<boolean>;
  listObjects?: (prefix: string) => Promise<Array<{ key: string }>>;
}

/**
 * Гарантирует уникальный ключ в `_unsorted/` без перезаписи уже существующих объектов.
 */
export async function ensureNonOverwritingDestinationKey(
  candidateKey: string,
  ops: Pick<HallUnsortedS3Operations, 'objectExists' | 'listObjects'>
): Promise<string> {
  let exists = false;
  if (ops.objectExists) {
    exists = await ops.objectExists(candidateKey);
  } else if (ops.listObjects) {
    const dirPrefix = `${path.posix.dirname(candidateKey)}/`;
    const list = await ops.listObjects(dirPrefix);
    exists = list.some((item) => item.key === candidateKey);
  }

  if (!exists) return candidateKey;

  const parsedPath = path.posix.parse(candidateKey);
  for (let attempt = 0; attempt < 10; attempt++) {
    const suffix = randomBytes(3).toString('hex');
    const nextKey = path.posix.join(
      parsedPath.dir,
      `${parsedPath.name}_${suffix}${parsedPath.ext}`
    );
    let nextExists = false;
    if (ops.objectExists) {
      nextExists = await ops.objectExists(nextKey);
    } else if (ops.listObjects) {
      const list = await ops.listObjects(`${parsedPath.dir}/`);
      nextExists = list.some((item) => item.key === nextKey);
    }
    if (!nextExists) return nextKey;
  }

  return path.posix.join(
    parsedPath.dir,
    `${parsedPath.name}_${Date.now()}_${randomBytes(4).toString('hex')}${parsedPath.ext}`
  );
}

/**
 * Переносит объект в `hall-inbox/_unsorted/` без перезаписи и фиксирует запись в `db.hallUnsorted`.
 * Защищено от случайного переноса файлов старого формата (пока не включён `hallStrictContractEnabled`).
 */
export async function moveObjectToHallUnsorted<T extends HallUnsortedDbSlice>(params: {
  db: T;
  ops: HallUnsortedS3Operations;
  sourceKey: string;
  reason: string;
  reasonDetails?: string;
  detectedHallId?: string | null;
  detectedSourceId?: string | null;
  detectedDateYmd?: string | null;
  sizeBytes?: number | null;
  sha256?: string | null;
  inboxPrefix?: string;
  now?: Date;
  force?: boolean;
  persistFn?: HallRegistryPersistFn<T>;
}): Promise<{
  moved: boolean;
  skippedLegacy?: boolean;
  unsortedKey?: string;
  record?: HallUnsortedRecord;
}> {
  const { db, ops, sourceKey } = params;
  ensureHallRegistryInitialized(db);

  if (!params.force) {
    const check = classifyHallInboxObject(sourceKey, db, {
      inboxPrefix: params.inboxPrefix,
    });
    if (check.route === 'legacy_compatible') {
      return {
        moved: false,
        skippedLegacy: true,
      };
    }
  }

  const now = params.now || new Date();
  const nowIso = now.toISOString();
  const initialDestKey = buildHallUnsortedKey({
    originalKey: sourceKey,
    reason: params.reason,
    inboxPrefix: params.inboxPrefix,
    now,
  });
  const destKey = await ensureNonOverwritingDestinationKey(initialDestKey, ops);

  await ops.copyObject(sourceKey, destKey);
  await ops.deleteObject(sourceKey);

  const record: HallUnsortedRecord = {
    id: `unsorted-${randomUUID()}`,
    s3_key: destKey,
    original_s3_key: sourceKey,
    reason: params.reason,
    reason_details: params.reasonDetails,
    detected_hall_id: params.detectedHallId ?? null,
    detected_source_id: params.detectedSourceId ?? null,
    size_bytes: params.sizeBytes ?? null,
    sha256: params.sha256 ?? null,
    status: 'pending',
    created_at: nowIso,
    updated_at: nowIso,
  };

  db.hallUnsorted!.unshift(record);
  if (db.hallUnsorted!.length > DEFAULT_HALL_UNSORTED_LIMIT) {
    db.hallUnsorted!.length = DEFAULT_HALL_UNSORTED_LIMIT;
  }

  // Если известны hall_id и date_ymd — учитываем в дневном агрегате
  if (params.detectedHallId && params.detectedDateYmd && Array.isArray(db.hallDailyStats)) {
    let entry = db.hallDailyStats.find(
      (r) => r.hall_id === params.detectedHallId && r.date_ymd === params.detectedDateYmd
    );
    if (!entry) {
      entry = {
        hall_id: params.detectedHallId,
        date_ymd: params.detectedDateYmd,
        segments_count: 0,
        processed_count: 0,
        duplicate_count: 0,
        failed_count: 0,
        unsorted_count: 0,
        total_duration_sec: 0,
        total_size_bytes: 0,
        updated_at: nowIso,
      };
      db.hallDailyStats.unshift(entry);
    }
    entry.unsorted_count += 1;
    entry.updated_at = nowIso;
  }

  scheduleHallSegmentStoreSave(db, params.persistFn);

  return {
    moved: true,
    unsortedKey: destKey,
    record,
  };
}

export type HallDuplicateCheckResult =
  | { verdict: 'unique' }
  | {
      verdict: 'idempotent_duplicate';
      reason: 'same_key_and_sha256' | 'same_idempotency_tuple_and_sha256';
      existingSegment: HallSegmentSummary;
    }
  | {
      verdict: 'duplicate_sha256';
      existingSegment?: HallSegmentSummary;
      existingCallId?: string;
    }
  | {
      verdict: 'overwrite_conflict';
      reason: 'key_exists_different_sha256' | 'tuple_exists_different_sha256';
      existingSegment: HallSegmentSummary;
    };

/**
 * Проверка на дубликаты и защита от перезаписи существующих сегментов.
 * Проверяет только зальные сущности (`hallSegments` и `calls` с `source === 'hall'`) —
 * телефонный модуль не читается и не затрагивается.
 */
export function checkHallSegmentDuplicateOrConflict(
  db: HallUnsortedDbSlice,
  candidate: {
    hallId: string;
    sourceId: string;
    startedAt: string;
    s3AudioKey: string;
    sha256?: string | null;
  }
): HallDuplicateCheckResult {
  const segments = Array.isArray(db.hallSegments) ? db.hallSegments : [];
  const normSha = candidate.sha256 ? candidate.sha256.trim().toLowerCase() : '';

  const sameKey = segments.find((s) => s.s3_audio_key === candidate.s3AudioKey);
  if (sameKey) {
    const existingSha = sameKey.sha256 ? sameKey.sha256.trim().toLowerCase() : '';
    if (normSha && existingSha && normSha !== existingSha) {
      return {
        verdict: 'overwrite_conflict',
        reason: 'key_exists_different_sha256',
        existingSegment: sameKey,
      };
    }
    return {
      verdict: 'idempotent_duplicate',
      reason: 'same_key_and_sha256',
      existingSegment: sameKey,
    };
  }

  const sameTuple = segments.find(
    (s) =>
      s.hall_id === candidate.hallId &&
      s.source_id === candidate.sourceId &&
      s.started_at === candidate.startedAt
  );
  if (sameTuple) {
    const existingSha = sameTuple.sha256 ? sameTuple.sha256.trim().toLowerCase() : '';
    if (normSha && existingSha && normSha !== existingSha) {
      return {
        verdict: 'overwrite_conflict',
        reason: 'tuple_exists_different_sha256',
        existingSegment: sameTuple,
      };
    }
    return {
      verdict: 'idempotent_duplicate',
      reason: 'same_idempotency_tuple_and_sha256',
      existingSegment: sameTuple,
    };
  }

  if (normSha) {
    const sameShaSegment = segments.find(
      (s) => s.sha256 && s.sha256.trim().toLowerCase() === normSha
    );
    if (sameShaSegment) {
      return {
        verdict: 'duplicate_sha256',
        existingSegment: sameShaSegment,
      };
    }

    // Проверяем только зальные записи из CallRecord (source === 'hall')
    const hallCalls = (Array.isArray(db.calls) ? db.calls : []).filter(
      (c) => c.source === 'hall'
    );
    const sameShaCall = hallCalls.find(
      (c) =>
        (c.audio_sha256 && c.audio_sha256.trim().toLowerCase() === normSha) ||
        (Array.isArray(c.hall_pair_sha256s) &&
          c.hall_pair_sha256s.some((h) => String(h).trim().toLowerCase() === normSha))
    );
    if (sameShaCall) {
      return {
        verdict: 'duplicate_sha256',
        existingCallId: sameShaCall.call_id,
      };
    }
  }

  return { verdict: 'unique' };
}

/**
 * Проверяет отсутствие S3-ключа перед записью/переносом.
 * Обеспечивает защиту от перезаписи и дублей на уровне S3 даже для старых сегментов,
 * уже вытесненных из скользящего 500-элементного окна `hallSegments` в AppDatabase.
 */
export async function verifyS3KeyAbsentBeforeUpload(
  targetKey: string,
  ops: Pick<HallUnsortedS3Operations, 'objectExists' | 'listObjects'>
): Promise<{ exists: boolean }> {
  if (ops.objectExists) {
    return { exists: await ops.objectExists(targetKey) };
  }
  if (ops.listObjects) {
    const dirPrefix = `${path.posix.dirname(targetKey)}/`;
    const list = await ops.listObjects(dirPrefix);
    return { exists: list.some((item) => item.key === targetKey) };
  }
  return { exists: false };
}

export interface HallContractObjectRef {
  key: string;
  size?: number;
  lastModified?: string;
}

export interface HallContractReadyPair {
  pairKey: string;
  hallId: string;
  dateYmd: string;
  sourceId: string;
  stem: string;
  audio: HallContractObjectRef;
  manifest: HallContractObjectRef;
}

export interface HallContractOrphanItem {
  pairKey: string;
  reason: 'orphaned_audio' | 'orphaned_manifest';
  hallId: string;
  dateYmd: string;
  sourceId: string;
  object: HallContractObjectRef;
  unsortedKey?: string;
}

export interface HallContractPairReconcileResult {
  readyPairs: HallContractReadyPair[];
  waitingPairs: Array<{
    pairKey: string;
    presentKind: 'segment_audio' | 'segment_manifest';
    object: HallContractObjectRef;
  }>;
  orphansDetected: HallContractOrphanItem[];
  orphansMoved: HallContractOrphanItem[];
}

/**
 * Собирает пары `seg_{HHMMSS}_{мс}.wav` + `seg_{HHMMSS}_{мс}.json` по новому контракту
 * и выявляет сирот:
 * - `.wav` без `.json` -> `orphaned_audio`
 * - `.json` без `.wav` -> `orphaned_manifest`
 * Если переданы `db` и `ops`, просроченные сироты (старше `orphanGraceMs`) переносятся в `_unsorted/`.
 */
export async function reconcileHallContractPairsAndOrphans<T extends HallUnsortedDbSlice>(params: {
  objects: HallContractObjectRef[];
  db?: T;
  ops?: HallUnsortedS3Operations;
  inboxPrefix?: string;
  orphanGraceMs?: number;
  now?: Date;
  persistFn?: HallRegistryPersistFn<T>;
}): Promise<HallContractPairReconcileResult> {
  const now = params.now || new Date();
  const orphanGraceMs = Math.max(
    0,
    params.orphanGraceMs ?? getHallOrphanGraceMs(params.db?.config)
  );
  const groups = new Map<
    string,
    {
      parsed: ParsedHallSegmentContractKey;
      audio?: HallContractObjectRef;
      manifest?: HallContractObjectRef;
    }
  >();

  for (const obj of params.objects) {
    const decision = classifyHallInboxObject(obj.key, params.db, {
      inboxPrefix: params.inboxPrefix,
    });
    if (decision.route !== 'new_contract') continue;
    const p = decision.parsed;
    const pairKey = `${p.hallId}/${p.dateYmd}/${p.sourceId}/${p.stem}`;
    const existing = groups.get(pairKey) || { parsed: p };
    if (p.kind === 'segment_audio') {
      existing.audio = obj;
    } else {
      existing.manifest = obj;
    }
    groups.set(pairKey, existing);
  }

  const readyPairs: HallContractReadyPair[] = [];
  const waitingPairs: HallContractPairReconcileResult['waitingPairs'] = [];
  const orphansDetected: HallContractOrphanItem[] = [];
  const orphansMoved: HallContractOrphanItem[] = [];

  for (const [pairKey, group] of groups.entries()) {
    if (group.audio && group.manifest) {
      readyPairs.push({
        pairKey,
        hallId: group.parsed.hallId,
        dateYmd: group.parsed.dateYmd,
        sourceId: group.parsed.sourceId,
        stem: group.parsed.stem,
        audio: group.audio,
        manifest: group.manifest,
      });
      continue;
    }

    const soloObj = group.audio || group.manifest;
    if (!soloObj) continue;
    const reason: 'orphaned_audio' | 'orphaned_manifest' = group.audio
      ? 'orphaned_audio'
      : 'orphaned_manifest';

    const modMs = soloObj.lastModified ? Date.parse(soloObj.lastModified) : NaN;
    const ageMs = Number.isFinite(modMs) ? now.getTime() - modMs : 0;
    const isExpired = orphanGraceMs === 0 || (Number.isFinite(modMs) && ageMs >= orphanGraceMs);

    if (!isExpired) {
      waitingPairs.push({
        pairKey,
        presentKind: group.audio ? 'segment_audio' : 'segment_manifest',
        object: soloObj,
      });
      continue;
    }

    const orphan: HallContractOrphanItem = {
      pairKey,
      reason,
      hallId: group.parsed.hallId,
      dateYmd: group.parsed.dateYmd,
      sourceId: group.parsed.sourceId,
      object: soloObj,
    };
    orphansDetected.push(orphan);

    if (params.db && params.ops) {
      const movedRes = await moveObjectToHallUnsorted({
        db: params.db,
        ops: params.ops,
        sourceKey: soloObj.key,
        reason,
        reasonDetails:
          reason === 'orphaned_audio'
            ? `Аудиосегмент без парного манифеста .json (${pairKey}).`
            : `Манифест .json без парного аудиосегмента .wav (${pairKey}).`,
        detectedHallId: group.parsed.hallId,
        detectedSourceId: group.parsed.sourceId,
        detectedDateYmd: group.parsed.dateYmd,
        sizeBytes: soloObj.size ?? null,
        inboxPrefix: params.inboxPrefix,
        now,
        force: true,
        persistFn: params.persistFn,
      });
      if (movedRes.moved && movedRes.unsortedKey) {
        orphansMoved.push({
          ...orphan,
          unsortedKey: movedRes.unsortedKey,
        });
      }
    }
  }

  return {
    readyPairs,
    waitingPairs,
    orphansDetected,
    orphansMoved,
  };
}

