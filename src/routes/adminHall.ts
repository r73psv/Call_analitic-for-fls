/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Router, Request, Response } from 'express';
import path from 'node:path';
import type {
  AccessLogEntry,
  HallAudioSource,
  HallRecord,
  HallS3VersioningMode,
  HallSourceKind,
  HallSourceRecord,
  HallUnsortedRecord,
  HallUnsortedStatus,
  LogEntry,
} from '../types.js';
import { readStore, writeStore, type AppDatabase } from '../store/store.js';
import { getCurrentUser, logAccess, requireRole } from './auth.js';
import {
  computeAudioSha256,
  getHallInboxPrefix,
  getHallOrphanGraceMs,
  normalizeHallSource,
} from '../services/hallAudioIngestion.js';
import {
  buildHallContractSegmentKeys,
  buildHallSegmentManifest,
  HALL_UNSORTED_SUBFOLDER,
  isValidContractSlug,
} from '../services/hallInboxContract.js';
import {
  DEFAULT_HALL_HEARTBEAT_TIMEOUT_MINUTES,
  ensureHallRegistryInitialized,
  getHallDailyStats,
  issueNewHallIngestToken,
  normalizeHallId,
  normalizeHallSourceId,
} from '../services/hallRegistry.js';
import {
  getHallSourceMonitorStatus,
  getHallSourceNormalizedMetrics,
  summarizeHallMonitoring,
  type HallMonitoringSummary,
  type HallNormalizedSourceMetrics,
  type HallSourceMonitorSnapshot,
  type HallSourceMonitorStatus,
} from '../services/hallMonitoring.js';
import {
  mergeSourceDeviceMeta,
  sanitizeIncomingDeviceMeta,
} from '../services/hallSourceMetrics.js';
import {
  ensureNonOverwritingDestinationKey,
} from '../services/hallUnsortedManager.js';
import {
  createS3InboxAdapterFromArchiveClient,
  type HallInboxPollResult,
  type HallS3InboxAdapter,
} from '../services/hallInboxPoller.js';
import { mapSourceKindToLegacyHallSource } from '../services/hallIngestService.js';
import {
  getHallClientVadSettings,
  getHallDialogueWindowSettings,
  HALL_DIALOGUE_WINDOW_BOUNDS,
  HALL_VAD_BOUNDS,
} from '../services/hallVadWindowConfig.js';
import {
  executeManagedS3VersionCleanup,
  getHallS3VersionCleanupSettings,
  HALL_S3_VERSION_CLEANUP_BOUNDS,
  HALL_S3_VERSIONING_MODES,
  parseHallS3VersioningMode,
  type S3VersionCleanupResult,
} from '../services/s3VersionCleanup.js';
import {
  getArchiveS3Client,
  probeAndConfigureHallBucketProtection,
} from '../services/s3-archive.js';
import { getEnvValue } from '../services/serverEnv.js';
import { resolveReportTimeZone } from '../services/vkDailyReport.js';

const VALID_SOURCE_KINDS: ReadonlySet<HallSourceKind> = new Set<HallSourceKind>([
  'pc_ffmpeg',
  'android',
  'ios',
  'radio_rx',
  'dictaphone',
  'legacy',
  'other',
]);

const VALID_MONITOR_STATUSES: ReadonlySet<HallSourceMonitorStatus> = new Set([
  'online',
  'silent',
  'never_seen',
  'disabled',
]);

const VALID_UNSORTED_STATUSES: ReadonlySet<HallUnsortedStatus> = new Set([
  'pending',
  'reassigned',
  'ignored',
  'deleted',
]);

const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac']);

export const MIN_HEARTBEAT_TIMEOUT_MINUTES = 1;
export const MAX_HEARTBEAT_TIMEOUT_MINUTES = 1440;
export const MIN_ORPHAN_GRACE_MS = 1_000;
export const MAX_ORPHAN_GRACE_MS = 3_600_000;
export const MIN_INGEST_MAX_SEGMENT_MB = 1;
export const MAX_INGEST_MAX_SEGMENT_MB = 200;
export const DEFAULT_INGEST_MAX_SEGMENT_MB = 50;

export interface SanitizedHallRecord {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  heartbeat_timeout_minutes: number;
  auto_register_sources: boolean;
  ingest_token_hint?: string;
  ingest_token_updated_at?: string;
  has_token: boolean;
  is_seeded?: boolean;
  created_at: string;
  updated_at: string;
}

export interface EnrichedHallSourceRecord extends HallSourceRecord {
  monitor: HallSourceMonitorSnapshot;
  metrics: HallNormalizedSourceMetrics;
}

export interface EnrichedHallWithSources extends SanitizedHallRecord {
  sources: EnrichedHallSourceRecord[];
  monitoring: HallMonitoringSummary;
}

export type AdminHallPollTrigger = () => Promise<HallInboxPollResult>;

let registeredAdminHallPollTrigger: AdminHallPollTrigger | null = null;

/**
 * Регистрирует колбэк запуска поллера `hall-inbox/`, чтобы переназначение объекта из `_unsorted/`
 * сразу запускало повторную обработку сегмента.
 */
export function registerAdminHallPollTrigger(fn: AdminHallPollTrigger | null): void {
  registeredAdminHallPollTrigger = fn;
}

export interface AdminHallRouterDeps {
  readStore?: () => Promise<AppDatabase>;
  writeStore?: (db: AppDatabase) => Promise<void>;
  logAccess?: (
    user: string,
    action: AccessLogEntry['action'],
    resource: string,
    ip: string,
    extra?: {
      category?: AccessLogEntry['category'];
      details?: string;
      role?: string;
      userId?: string;
    }
  ) => Promise<void>;
  createS3Adapter?: () => HallS3InboxAdapter | null;
  triggerPoll?: () => Promise<HallInboxPollResult | null>;
  runS3VersionCleanup?: (opts: {
    retentionHours?: number;
  }) => Promise<S3VersionCleanupResult & { skippedBusy?: boolean; skippedDisabled?: boolean }>;
  applyBucketVersioningMode?: (
    mode: HallS3VersioningMode,
    inboxPrefix: string
  ) => Promise<{
    s3Configured: boolean;
    versioningStatus: string;
    versioningChangedByApp: boolean;
    error?: string;
  }>;
  now?: () => Date;
  getInboxPrefix?: (store: AppDatabase) => string;
}

/**
 * Возвращает публичное (админское) представление зала строго БЕЗ `ingest_token_hash` и `ingest_token_salt`.
 */
export function sanitizeHallRecord(hall: HallRecord): SanitizedHallRecord {
  return {
    id: hall.id,
    name: hall.name,
    description: hall.description,
    enabled: Boolean(hall.enabled),
    heartbeat_timeout_minutes: hall.heartbeat_timeout_minutes,
    auto_register_sources: Boolean(hall.auto_register_sources),
    ingest_token_hint: hall.ingest_token_hint,
    ingest_token_updated_at: hall.ingest_token_updated_at,
    has_token: Boolean(hall.ingest_token_hash && hall.ingest_token_salt),
    is_seeded: hall.is_seeded,
    created_at: hall.created_at,
    updated_at: hall.updated_at,
  };
}

/**
 * Проверяет, что S3-ключ строго находится внутри `{inboxPrefix}_unsorted/` и не содержит traversal-сегментов.
 * Гарантирует, что админские операции над `_unsorted` никогда не затронут телефонные ключи или другие префиксы.
 */
export function isConfinedHallUnsortedKey(s3Key: string, inboxPrefix: string): boolean {
  const key = String(s3Key || '').trim();
  if (!key || key.startsWith('/') || key.includes('\\') || key.includes('\0')) {
    return false;
  }
  const normalizedPrefix = getHallInboxPrefix(inboxPrefix);
  const unsortedPrefix = `${normalizedPrefix}${HALL_UNSORTED_SUBFOLDER}/`;
  if (!key.startsWith(unsortedPrefix)) {
    return false;
  }
  const relative = key.slice(unsortedPrefix.length);
  if (!relative || relative.endsWith('/')) {
    return false;
  }
  const segments = relative.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }
  return true;
}

function sanitizeDeviceMeta(raw: unknown): Record<string, string> | undefined {
  const sanitized = sanitizeIncomingDeviceMeta(raw);
  if (!sanitized) return undefined;
  return mergeSourceDeviceMeta(undefined, sanitized);
}

function parseHeartbeatTimeout(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return {
      ok: false,
      error: `heartbeat_timeout_minutes должен быть целым числом от ${MIN_HEARTBEAT_TIMEOUT_MINUTES} до ${MAX_HEARTBEAT_TIMEOUT_MINUTES}.`,
    };
  }
  if (num < MIN_HEARTBEAT_TIMEOUT_MINUTES || num > MAX_HEARTBEAT_TIMEOUT_MINUTES) {
    return {
      ok: false,
      error: `heartbeat_timeout_minutes должен быть в диапазоне ${MIN_HEARTBEAT_TIMEOUT_MINUTES}..${MAX_HEARTBEAT_TIMEOUT_MINUTES} мин.`,
    };
  }
  return { ok: true, value: num };
}

function normalizeFilterDateYmd(raw: string): string | null {
  const trimmed = String(raw || '').trim();
  if (/^\d{8}$/.test(trimmed)) return trimmed;
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoMatch) return `${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}`;
  return null;
}

function extractUnsortedDateYmd(item: HallUnsortedRecord, inboxPrefix: string): string | null {
  const unsortedPrefix = `${getHallInboxPrefix(inboxPrefix)}${HALL_UNSORTED_SUBFOLDER}/`;
  if (item.s3_key.startsWith(unsortedPrefix)) {
    const firstPart = item.s3_key.slice(unsortedPrefix.length).split('/')[0] || '';
    if (/^\d{8}$/.test(firstPart)) return firstPart;
  }
  if (typeof item.created_at === 'string' && item.created_at.length >= 10) {
    const norm = normalizeFilterDateYmd(item.created_at.slice(0, 10));
    if (norm) return norm;
  }
  return null;
}

function appendSystemHallLog(
  store: AppDatabase,
  type: LogEntry['type'],
  message: string,
  details?: string
): void {
  if (!Array.isArray(store.logs)) store.logs = [];
  store.logs.unshift({
    id: `log-hall-admin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    type,
    module: 'hall',
    message,
    details,
  });
  if (store.logs.length > 500) {
    store.logs = store.logs.slice(0, 500);
  }
}

function getEffectiveMaxSegmentMb(store: AppDatabase): number {
  const fromConfig = Number(store.config?.hallIngestMaxSegmentMb);
  if (Number.isFinite(fromConfig) && fromConfig >= MIN_INGEST_MAX_SEGMENT_MB && fromConfig <= MAX_INGEST_MAX_SEGMENT_MB) {
    return Math.floor(fromConfig);
  }
  const fromEnv = Number(process.env.HALL_INGEST_MAX_SEGMENT_MB);
  if (Number.isFinite(fromEnv) && fromEnv >= MIN_INGEST_MAX_SEGMENT_MB && fromEnv <= MAX_INGEST_MAX_SEGMENT_MB) {
    return Math.floor(fromEnv);
  }
  return DEFAULT_INGEST_MAX_SEGMENT_MB;
}

function buildEffectiveHallSettingsPayload(store: AppDatabase, inboxPrefix: string) {
  const vad = getHallClientVadSettings(store.config);
  const dialogue = getHallDialogueWindowSettings(store.config);
  const s3Versions = getHallS3VersionCleanupSettings(store.config);
  return {
    hallStrictContractEnabled: Boolean(store.config?.hallStrictContractEnabled),
    hallStrictContractEnvForced: process.env.HALL_STRICT_CONTRACT_ENABLED === 'true',
    hallOrphanGraceMs: getHallOrphanGraceMs(store.config),
    hallIngestMaxSegmentMb: getEffectiveMaxSegmentMb(store),
    inboxPrefix,
    hallVadEnabled: vad.enabled,
    hallVadMinRms: vad.minRms,
    hallVadAdaptiveMarginDb: vad.adaptiveMarginDb,
    hallVadSilenceStopSec: vad.silenceStopSec,
    hallVadPreRollMs: vad.preRollMs,
    hallVadMaxSegmentSec: vad.maxSegmentSec,
    hallVadMinSegmentSec: vad.minSegmentSec,
    hallDialogueWindowEnabled: dialogue.enabled,
    hallDialogueWindowMaxMin: dialogue.maxWindowMin,
    hallDialogueWindowMaxChars: dialogue.maxWindowChars,
    hallDialogueGapSplitSec: dialogue.gapSplitSec,
    hallDialogueMinWindowSec: dialogue.minWindowSec,
    hallS3VersioningMode: s3Versions.versioningMode,
    hallS3VersioningModeEnvForced: s3Versions.versioningModeEnvForced,
    hallS3VersionCleanupEnabled: s3Versions.cleanupEnabled,
    hallS3VersionRetentionHours: s3Versions.retentionHours,
    hallS3VersionCleanupIntervalHours: s3Versions.intervalHours,
    hallS3VersionCleanupLastRun: store.config?.hallS3VersionCleanupLastRun ?? null,
  };
}

function estimateWavDurationSeconds(buffer: Buffer): number | null {
  if (buffer.length < 44) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  const byteRate = buffer.readUInt32LE(28);
  if (!byteRate || byteRate <= 0) return null;
  const dataBytes = Math.max(0, buffer.length - 44);
  const sec = dataBytes / byteRate;
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return Math.max(1, Math.round(sec * 10) / 10);
}

/**
 * Создаёт Express-роутер администрирования зального модуля (Шаг 7):
 * - CRUD `/halls` и перегенерация токена `/halls/:id/rotate-token`
 * - CRUD `/hall-sources`
 * - Настройки контракта `/hall-settings`
 * - Разбор карантина `/hall-unsorted` (фильтры, переназначение с повторным запуском обработки, удаление мусора)
 *
 * Защищён `requireRole(['admin'])`, все мутации пишутся в аудит (`access_log` + `store.logs`).
 */
export function createAdminHallRouter(deps: AdminHallRouterDeps = {}): Router {
  const router = Router();
  const loadStore = deps.readStore || readStore;
  const saveStore = deps.writeStore || writeStore;
  const writeAccessLog = deps.logAccess || logAccess;
  const getS3Adapter = deps.createS3Adapter || createS3InboxAdapterFromArchiveClient;
  const triggerPoll =
    deps.triggerPoll ||
    (async () => (registeredAdminHallPollTrigger ? registeredAdminHallPollTrigger() : null));
  const getNow = deps.now || (() => new Date());
  const resolveInboxPrefix =
    deps.getInboxPrefix ||
    ((store: AppDatabase) =>
      getHallInboxPrefix(
        getEnvValue('HALL_INBOX_PREFIX') ||
          store.config?.credentials?.hallInboxPrefix ||
          store.config?.hallRecorderAuth?.prefix
      ));

  // Гарантируем админ-авторизацию даже при автономном монтировании роутера
  router.use(requireRole(['admin']));

  async function recordAudit(
    req: Request,
    action: AccessLogEntry['action'],
    resource: string,
    extra: {
      category: AccessLogEntry['category'];
      details?: string;
    }
  ): Promise<void> {
    const currentUser = getCurrentUser(req);
    await writeAccessLog(
      currentUser?.name || currentUser?.username || 'Главный Администратор',
      action,
      resource,
      req.ip || '127.0.0.1',
      {
        category: extra.category,
        details: extra.details,
        role: currentUser?.role || 'admin',
        userId: currentUser?.id,
      }
    );
  }

  // ─────────────────────────────────────────────────────────────
  // 1. HALLS CRUD (/api/admin/halls)
  // ─────────────────────────────────────────────────────────────

  /**
   * GET /api/admin/halls
   * Возвращает список залов (без хэшей токенов), источники с расчётным статусом мониторинга
   * строго через `getHallSourceMonitorStatus`, сводку мониторинга и глобальные настройки контракта.
   */
  router.get('/halls', async (_req: Request, res: Response) => {
    try {
      const store = await loadStore();
      ensureHallRegistryInitialized(store);
      const now = getNow();
      const halls = store.halls || [];
      const sources = store.hallSources || [];
      const unsorted = store.hallUnsorted || [];

      const enrichedHalls: EnrichedHallWithSources[] = halls.map((hall) => {
        const hallSources: EnrichedHallSourceRecord[] = sources
          .filter((s) => s.hall_id === hall.id)
          .map((src) => ({
            ...src,
            monitor: getHallSourceMonitorStatus(hall, src, now),
            metrics: getHallSourceNormalizedMetrics(src),
          }));
        return {
          ...sanitizeHallRecord(hall),
          sources: hallSources,
          monitoring: summarizeHallMonitoring([hall], hallSources, now),
        };
      });

      return res.json({
        ok: true,
        generatedAt: now.toISOString(),
        halls: enrichedHalls,
        summary: summarizeHallMonitoring(halls, sources, now),
        settings: {
          ...buildEffectiveHallSettingsPayload(store, resolveInboxPrefix(store)),
          pendingUnsortedCount: unsorted.filter((u) => u.status === 'pending').length,
        },
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка загрузки списка залов.' });
    }
  });

  /**
   * POST /api/admin/halls
   * Создаёт новый зал, генерирует токен подключения и возвращает plain_token ОДИН РАЗ.
   */
  router.post('/halls', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const rawId = typeof body.id === 'string' ? body.id : '';
      const hallId = normalizeHallId(rawId);
      if (!hallId || !isValidContractSlug(hallId)) {
        return res.status(400).json({
          error:
            'Недопустимый идентификатор зала (id). Используйте латиницу, цифры, "-" или "_" (не служебные папки).',
        });
      }

      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
      if (!name) {
        return res.status(400).json({ error: 'Поле name (название зала) обязательно.' });
      }

      const description =
        typeof body.description === 'string' ? body.description.trim().slice(0, 500) : '';
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;
      const autoRegisterSources =
        body.auto_register_sources !== undefined ? Boolean(body.auto_register_sources) : true;

      let heartbeatTimeout = DEFAULT_HALL_HEARTBEAT_TIMEOUT_MINUTES;
      if (body.heartbeat_timeout_minutes !== undefined) {
        const parsedTimeout = parseHeartbeatTimeout(body.heartbeat_timeout_minutes);
        if (parsedTimeout.ok === false) {
          return res.status(400).json({ error: parsedTimeout.error });
        }
        heartbeatTimeout = parsedTimeout.value;
      }

      const store = await loadStore();
      ensureHallRegistryInitialized(store);

      if (store.halls!.some((h) => h.id === hallId)) {
        return res.status(409).json({ error: `Зал с идентификатором "${hallId}" уже существует.` });
      }

      const now = getNow();
      const nowIso = now.toISOString();

      const newHall: HallRecord = {
        id: hallId,
        name,
        description,
        enabled,
        heartbeat_timeout_minutes: heartbeatTimeout,
        auto_register_sources: autoRegisterSources,
        ingest_token_hash: '',
        ingest_token_salt: '',
        is_seeded: false,
        created_at: nowIso,
        updated_at: nowIso,
      };

      const { plainToken } = issueNewHallIngestToken(newHall, undefined, nowIso);
      store.halls!.push(newHall);

      appendSystemHallLog(
        store,
        'info',
        `Создан зал «${newHall.name}» (${newHall.id})`,
        `enabled=${newHall.enabled}, auto_register_sources=${newHall.auto_register_sources}, heartbeat_timeout_minutes=${newHall.heartbeat_timeout_minutes}, token_hint=${newHall.ingest_token_hint}`
      );

      await saveStore(store);

      await recordAudit(req, 'write', `Создан зал: ${newHall.id} («${newHall.name}»)`, {
        category: 'settings',
        details: `hall_id=${newHall.id}, enabled=${newHall.enabled}, auto_register_sources=${newHall.auto_register_sources}, heartbeat_timeout_minutes=${newHall.heartbeat_timeout_minutes}, token_hint=${newHall.ingest_token_hint}`,
      });

      return res.status(201).json({
        ok: true,
        hall: sanitizeHallRecord(newHall),
        plain_token: plainToken,
        one_time_token: true,
        one_time_token_notice:
          'Токен показан один раз и не хранится на сервере в открытом виде. Сохраните его сейчас или перевыпустите позже.',
        monitoring: summarizeHallMonitoring([newHall], [], now),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка создания зала.' });
    }
  });

  /**
   * PATCH /api/admin/halls/:id
   * Обновляет параметры зала: name, description, enabled, heartbeat_timeout_minutes, auto_register_sources.
   */
  router.patch('/halls/:id', async (req: Request, res: Response) => {
    try {
      const hallId = String(req.params.id || '').trim();
      const body = req.body || {};

      const store = await loadStore();
      ensureHallRegistryInitialized(store);

      const hall = store.halls!.find((h) => h.id === hallId);
      if (!hall) {
        return res.status(404).json({ error: `Зал "${hallId}" не найден.` });
      }

      const changes: string[] = [];

      if (body.name !== undefined) {
        const nextName = String(body.name || '').trim().slice(0, 120);
        if (!nextName) {
          return res.status(400).json({ error: 'Название зала (name) не может быть пустым.' });
        }
        if (nextName !== hall.name) {
          hall.name = nextName;
          changes.push(`name="${nextName}"`);
        }
      }

      if (body.description !== undefined) {
        const nextDesc = String(body.description ?? '').trim().slice(0, 500);
        if (nextDesc !== (hall.description || '')) {
          hall.description = nextDesc;
          changes.push('description updated');
        }
      }

      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') {
          return res.status(400).json({ error: 'Поле enabled должно быть булевым значением.' });
        }
        if (body.enabled !== hall.enabled) {
          hall.enabled = body.enabled;
          changes.push(`enabled=${body.enabled}`);
        }
      }

      if (body.auto_register_sources !== undefined) {
        if (typeof body.auto_register_sources !== 'boolean') {
          return res.status(400).json({ error: 'Поле auto_register_sources должно быть булевым значением.' });
        }
        if (body.auto_register_sources !== hall.auto_register_sources) {
          hall.auto_register_sources = body.auto_register_sources;
          changes.push(`auto_register_sources=${body.auto_register_sources}`);
        }
      }

      if (body.heartbeat_timeout_minutes !== undefined) {
        const parsedTimeout = parseHeartbeatTimeout(body.heartbeat_timeout_minutes);
        if (parsedTimeout.ok === false) {
          return res.status(400).json({ error: parsedTimeout.error });
        }
        if (parsedTimeout.value !== hall.heartbeat_timeout_minutes) {
          hall.heartbeat_timeout_minutes = parsedTimeout.value;
          changes.push(`heartbeat_timeout_minutes=${parsedTimeout.value}`);
        }
      }

      const now = getNow();
      hall.updated_at = now.toISOString();

      appendSystemHallLog(
        store,
        'info',
        `Обновлён зал «${hall.name}» (${hall.id})`,
        changes.length > 0 ? changes.join(', ') : 'без изменений полей'
      );

      await saveStore(store);

      await recordAudit(req, 'write', `Обновлён зал: ${hall.id} («${hall.name}»)`, {
        category: 'settings',
        details: changes.length > 0 ? changes.join(', ') : 'no_field_changes',
      });

      const hallSources = (store.hallSources || [])
        .filter((s) => s.hall_id === hall.id)
        .map((src) => ({
          ...src,
          monitor: getHallSourceMonitorStatus(hall, src, now),
          metrics: getHallSourceNormalizedMetrics(src),
        }));

      return res.json({
        ok: true,
        hall: sanitizeHallRecord(hall),
        sources: hallSources,
        monitoring: summarizeHallMonitoring([hall], hallSources, now),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка обновления зала.' });
    }
  });

  /**
   * POST /api/admin/halls/:id/rotate-token
   * Перегенерация токена зала. Требует явного подтверждения `{ confirm: true }`.
   * Возвращает новый plain_token ОДИН РАЗ и никогда не логирует его.
   */
  router.post('/halls/:id/rotate-token', async (req: Request, res: Response) => {
    try {
      const hallId = String(req.params.id || '').trim();
      if (req.body?.confirm !== true) {
        return res.status(400).json({
          error:
            'Требуется явное подтверждение перегенерации токена (передайте confirm: true). Старый токен сразу перестанет действовать.',
        });
      }

      const store = await loadStore();
      ensureHallRegistryInitialized(store);

      const hall = store.halls!.find((h) => h.id === hallId);
      if (!hall) {
        return res.status(404).json({ error: `Зал "${hallId}" не найден.` });
      }

      const previousHint = hall.ingest_token_hint || '—';
      const nowIso = getNow().toISOString();
      const { plainToken } = issueNewHallIngestToken(hall, undefined, nowIso);

      appendSystemHallLog(
        store,
        'warning',
        `Перегенерирован ingest-токен зала «${hall.name}» (${hall.id})`,
        `prev_hint=${previousHint}, new_hint=${hall.ingest_token_hint}`
      );

      await saveStore(store);

      await recordAudit(req, 'write', `Перегенерирован токен зала: ${hall.id}`, {
        category: 'settings',
        details: `hall_id=${hall.id}, prev_hint=${previousHint}, new_hint=${hall.ingest_token_hint}`,
      });

      return res.json({
        ok: true,
        hall: sanitizeHallRecord(hall),
        plain_token: plainToken,
        one_time_token: true,
        one_time_token_notice:
          'Новый токен показан один раз и не хранится на сервере в открытом виде. Обновите конфигурацию источников этого зала.',
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка перегенерации токена зала.' });
    }
  });

  /**
   * DELETE /api/admin/halls/:id
   * Удаление зала (требует подтверждения `confirm: true`).
   * При наличии привязанных источников запрос всегда отклоняется (409) — каскадное удаление запрещено.
   * Физические S3-файлы удалённого зала не уничтожаются.
   */
  router.delete('/halls/:id', async (req: Request, res: Response) => {
    try {
      const hallId = String(req.params.id || '').trim();
      const confirmed = req.body?.confirm === true || req.query?.confirm === 'true';
      if (!confirmed) {
        return res.status(400).json({
          error: 'Требуется явное подтверждение удаления зала (confirm: true).',
        });
      }

      const store = await loadStore();
      ensureHallRegistryInitialized(store);

      const hallIdx = store.halls!.findIndex((h) => h.id === hallId);
      if (hallIdx === -1) {
        return res.status(404).json({ error: `Зал "${hallId}" не найден.` });
      }

      const attachedSources = store.hallSources!.filter((s) => s.hall_id === hallId);
      if (attachedSources.length > 0) {
        return res.status(409).json({
          error: `Нельзя удалить зал "${hallId}": к нему привязано источников — ${attachedSources.length}. Сначала удалите или перенесите источники в другой зал.`,
          sourcesCount: attachedSources.length,
          attachedSourceIds: attachedSources.map((s) => s.id),
        });
      }

      const [removedHall] = store.halls!.splice(hallIdx, 1);

      appendSystemHallLog(
        store,
        'warning',
        `Удалён зал «${removedHall.name}» (${removedHall.id})`,
        's3FilesPreserved=true'
      );

      await saveStore(store);

      await recordAudit(req, 'delete', `Удалён зал: ${removedHall.id} («${removedHall.name}»)`, {
        category: 'delete',
        details: `hall_id=${removedHall.id}, s3FilesPreserved=true`,
      });

      return res.json({
        ok: true,
        deletedHallId: removedHall.id,
        s3FilesPreserved: true,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка удаления зала.' });
    }
  });

  // ─────────────────────────────────────────────────────────────
  // 2. HALL SOURCES CRUD (/api/admin/hall-sources)
  // ─────────────────────────────────────────────────────────────

  /**
   * GET /api/admin/hall-sources
   * Список источников записи с фильтрами по hall_id, status, enabled, kind.
   * Статус каждого источника вычисляется строго через `getHallSourceMonitorStatus`.
   */
  router.get('/hall-sources', async (req: Request, res: Response) => {
    try {
      const store = await loadStore();
      ensureHallRegistryInitialized(store);
      const now = getNow();
      const halls = store.halls || [];
      const hallById = new Map(halls.map((h) => [h.id, h]));

      const filterHallId = typeof req.query.hall_id === 'string' ? req.query.hall_id.trim() : '';
      const filterStatus = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const filterKind = typeof req.query.kind === 'string' ? req.query.kind.trim() : '';
      const filterEnabled = typeof req.query.enabled === 'string' ? req.query.enabled.trim() : '';

      if (filterStatus && !VALID_MONITOR_STATUSES.has(filterStatus as HallSourceMonitorStatus)) {
        return res.status(400).json({
          error: 'Недопустимый фильтр status. Допустимые значения: online, silent, never_seen, disabled.',
        });
      }

      const enriched: Array<EnrichedHallSourceRecord & { hall_name?: string }> = (
        store.hallSources || []
      ).map((src) => {
        const hall = hallById.get(src.hall_id);
        return {
          ...src,
          hall_name: hall?.name,
          monitor: getHallSourceMonitorStatus(hall, src, now),
          metrics: getHallSourceNormalizedMetrics(src),
        };
      });

      const filtered = enriched.filter((item) => {
        if (filterHallId && item.hall_id !== filterHallId) return false;
        if (filterStatus && item.monitor.status !== filterStatus) return false;
        if (filterKind && item.kind !== filterKind) return false;
        if (filterEnabled === 'true' && !item.enabled) return false;
        if (filterEnabled === 'false' && item.enabled) return false;
        return true;
      });

      return res.json({
        ok: true,
        generatedAt: now.toISOString(),
        total: filtered.length,
        sources: filtered,
        summary: summarizeHallMonitoring(halls, filtered, now),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка загрузки списка источников.' });
    }
  });

  /**
   * POST /api/admin/hall-sources
   * Ручное добавление источника записи в существующий зал.
   */
  router.post('/hall-sources', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const hallId = typeof body.hall_id === 'string' ? body.hall_id.trim() : '';
      const sourceId = normalizeHallSourceId(typeof body.id === 'string' ? body.id : '');

      if (!hallId) {
        return res.status(400).json({ error: 'Поле hall_id обязательно.' });
      }
      if (!sourceId || !isValidContractSlug(sourceId)) {
        return res.status(400).json({
          error:
            'Недопустимый идентификатор источника (id). Используйте латиницу, цифры, "-" или "_".',
        });
      }

      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
      if (!name) {
        return res.status(400).json({ error: 'Поле name (название источника) обязательно.' });
      }

      const kindRaw = typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim() : 'pc_ffmpeg';
      if (!VALID_SOURCE_KINDS.has(kindRaw as HallSourceKind)) {
        return res.status(400).json({
          error: `Недопустимый тип источника kind "${kindRaw}". Допустимые: ${Array.from(VALID_SOURCE_KINDS).join(', ')}.`,
        });
      }
      const kind = kindRaw as HallSourceKind;

      const store = await loadStore();
      ensureHallRegistryInitialized(store);

      const hall = store.halls!.find((h) => h.id === hallId);
      if (!hall) {
        return res.status(404).json({ error: `Зал "${hallId}" не найден.` });
      }

      if (store.hallSources!.some((s) => s.id === sourceId && s.hall_id === hallId)) {
        return res.status(409).json({
          error: `Источник "${sourceId}" уже зарегистрирован в зале "${hallId}".`,
        });
      }

      const now = getNow();
      const nowIso = now.toISOString();
      const hallSourceValue: HallAudioSource = body.hall_source
        ? normalizeHallSource(String(body.hall_source))
        : mapSourceKindToLegacyHallSource(kind);

      const newSource: HallSourceRecord = {
        id: sourceId,
        hall_id: hallId,
        name,
        kind,
        hall_source: hallSourceValue,
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
        self_registered: false,
        last_seen_at: null,
        last_segment_at: null,
        last_segment_key: null,
        total_segments: 0,
        device_meta: sanitizeDeviceMeta(body.device_meta),
        created_at: nowIso,
        updated_at: nowIso,
      };

      store.hallSources!.push(newSource);

      appendSystemHallLog(
        store,
        'info',
        `Добавлен источник «${newSource.name}» (${newSource.id}) в зал ${hall.id}`,
        `kind=${newSource.kind}, enabled=${newSource.enabled}`
      );

      await saveStore(store);

      await recordAudit(req, 'write', `Добавлен источник записи: ${newSource.id} (зал ${hall.id})`, {
        category: 'settings',
        details: `source_id=${newSource.id}, hall_id=${hall.id}, kind=${newSource.kind}, enabled=${newSource.enabled}`,
      });

      return res.status(201).json({
        ok: true,
        source: {
          ...newSource,
          monitor: getHallSourceMonitorStatus(hall, newSource, now),
          metrics: getHallSourceNormalizedMetrics(newSource),
        },
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка создания источника.' });
    }
  });

  /**
   * PATCH /api/admin/hall-sources/:id
   * Редактирование источника (название, тип, перенос в другой зал, включение/отключение, device_meta).
   */
  router.patch('/hall-sources/:id', async (req: Request, res: Response) => {
    try {
      const sourceId = String(req.params.id || '').trim();
      const body = req.body || {};
      const currentHallId =
        typeof body.current_hall_id === 'string'
          ? body.current_hall_id.trim()
          : typeof req.query.hall_id === 'string'
          ? req.query.hall_id.trim()
          : '';

      const store = await loadStore();
      ensureHallRegistryInitialized(store);

      const source = store.hallSources!.find(
        (s) => s.id === sourceId && (!currentHallId || s.hall_id === currentHallId)
      );
      if (!source) {
        return res.status(404).json({ error: `Источник "${sourceId}" не найден.` });
      }

      const changes: string[] = [];

      if (body.hall_id !== undefined) {
        const targetHallId = String(body.hall_id || '').trim();
        if (targetHallId !== source.hall_id) {
          const targetHall = store.halls!.find((h) => h.id === targetHallId);
          if (!targetHall) {
            return res.status(404).json({ error: `Целевой зал "${targetHallId}" не найден.` });
          }
          if (
            store.hallSources!.some(
              (s) => s !== source && s.id === source.id && s.hall_id === targetHallId
            )
          ) {
            return res.status(409).json({
              error: `В зале "${targetHallId}" уже существует источник с id "${source.id}".`,
            });
          }
          changes.push(`hall_id: ${source.hall_id} -> ${targetHallId}`);
          source.hall_id = targetHallId;
        }
      }

      if (body.name !== undefined) {
        const nextName = String(body.name || '').trim().slice(0, 120);
        if (!nextName) {
          return res.status(400).json({ error: 'Название источника (name) не может быть пустым.' });
        }
        if (nextName !== source.name) {
          source.name = nextName;
          changes.push(`name="${nextName}"`);
        }
      }

      if (body.kind !== undefined) {
        const nextKind = String(body.kind || '').trim();
        if (!VALID_SOURCE_KINDS.has(nextKind as HallSourceKind)) {
          return res.status(400).json({
            error: `Недопустимый тип источника kind "${nextKind}".`,
          });
        }
        if (nextKind !== source.kind) {
          source.kind = nextKind as HallSourceKind;
          source.hall_source = mapSourceKindToLegacyHallSource(source.kind);
          changes.push(`kind=${nextKind}`);
        }
      }

      if (body.hall_source !== undefined) {
        const nextHallSource = normalizeHallSource(String(body.hall_source));
        if (nextHallSource !== source.hall_source) {
          source.hall_source = nextHallSource;
          changes.push(`hall_source=${nextHallSource}`);
        }
      }

      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') {
          return res.status(400).json({ error: 'Поле enabled должно быть булевым значением.' });
        }
        if (body.enabled !== source.enabled) {
          source.enabled = body.enabled;
          changes.push(`enabled=${body.enabled}`);
        }
      }

      if (body.device_meta !== undefined) {
        source.device_meta = sanitizeDeviceMeta(body.device_meta);
        source.metrics = getHallSourceNormalizedMetrics({
          kind: source.kind,
          device_meta: source.device_meta,
          last_seen_at: source.last_seen_at,
        });
        changes.push('device_meta updated');
      }

      const now = getNow();
      source.updated_at = now.toISOString();

      appendSystemHallLog(
        store,
        'info',
        `Обновлён источник «${source.name}» (${source.id}, зал ${source.hall_id})`,
        changes.length > 0 ? changes.join(', ') : 'без изменений полей'
      );

      await saveStore(store);

      await recordAudit(req, 'write', `Обновлён источник записи: ${source.id} (зал ${source.hall_id})`, {
        category: 'settings',
        details: changes.length > 0 ? changes.join(', ') : 'no_field_changes',
      });

      const hall = store.halls!.find((h) => h.id === source.hall_id);
      return res.json({
        ok: true,
        source: {
          ...source,
          monitor: getHallSourceMonitorStatus(hall, source, now),
          metrics: getHallSourceNormalizedMetrics(source),
        },
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка обновления источника.' });
    }
  });

  /**
   * DELETE /api/admin/hall-sources/:id
   * Удаляет источник записи из реестра.
   */
  router.delete('/hall-sources/:id', async (req: Request, res: Response) => {
    try {
      const sourceId = String(req.params.id || '').trim();
      const hallIdFilter =
        typeof req.query.hall_id === 'string'
          ? req.query.hall_id.trim()
          : typeof req.body?.hall_id === 'string'
          ? req.body.hall_id.trim()
          : '';

      const store = await loadStore();
      ensureHallRegistryInitialized(store);

      const idx = store.hallSources!.findIndex(
        (s) => s.id === sourceId && (!hallIdFilter || s.hall_id === hallIdFilter)
      );
      if (idx === -1) {
        return res.status(404).json({ error: `Источник "${sourceId}" не найден.` });
      }

      const [removed] = store.hallSources!.splice(idx, 1);

      appendSystemHallLog(
        store,
        'warning',
        `Удалён источник «${removed.name}» (${removed.id}, зал ${removed.hall_id})`
      );

      await saveStore(store);

      await recordAudit(req, 'delete', `Удалён источник записи: ${removed.id} (зал ${removed.hall_id})`, {
        category: 'delete',
        details: `source_id=${removed.id}, hall_id=${removed.hall_id}`,
      });

      return res.json({
        ok: true,
        deletedSourceId: removed.id,
        hallId: removed.hall_id,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка удаления источника.' });
    }
  });

  // ─────────────────────────────────────────────────────────────
  // 3. GLOBAL HALL CONTRACT SETTINGS (/api/admin/hall-settings)
  // ─────────────────────────────────────────────────────────────

  /**
   * GET /api/admin/hall-settings
   * Возвращает глобальные настройки контракта зальной записи, сводку мониторинга и дневные агрегаты.
   */
  router.get('/hall-settings', async (_req: Request, res: Response) => {
    try {
      const store = await loadStore();
      ensureHallRegistryInitialized(store);
      const now = getNow();
      const halls = store.halls || [];
      const sources = store.hallSources || [];
      const unsorted = store.hallUnsorted || [];

      return res.json({
        ok: true,
        settings: buildEffectiveHallSettingsPayload(store, resolveInboxPrefix(store)),
        monitoringSummary: summarizeHallMonitoring(halls, sources, now),
        pendingUnsortedCount: unsorted.filter((u) => u.status === 'pending').length,
        recentSegmentsCount: (store.hallSegments || []).length,
        dailyStats: getHallDailyStats(store),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка загрузки настроек зального контракта.' });
    }
  });

  /**
   * PATCH /api/admin/hall-settings
   * Обновляет глобальные настройки контракта, клиентского VAD и склейки диалоговых окон перед ASR.
   */
  router.patch('/hall-settings', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const store = await loadStore();
      ensureHallRegistryInitialized(store);
      const changes: string[] = [];

      if (body.hallStrictContractEnabled !== undefined) {
        if (typeof body.hallStrictContractEnabled !== 'boolean') {
          return res.status(400).json({
            error: 'Поле hallStrictContractEnabled должно быть булевым значением (true/false).',
          });
        }
        store.config.hallStrictContractEnabled = body.hallStrictContractEnabled;
        changes.push(`hallStrictContractEnabled=${body.hallStrictContractEnabled}`);
      }

      if (body.hallOrphanGraceMs !== undefined) {
        const ms = Number(body.hallOrphanGraceMs);
        if (!Number.isFinite(ms) || !Number.isInteger(ms) || ms < MIN_ORPHAN_GRACE_MS || ms > MAX_ORPHAN_GRACE_MS) {
          return res.status(400).json({
            error: `Поле hallOrphanGraceMs должно быть целым числом в диапазоне ${MIN_ORPHAN_GRACE_MS}..${MAX_ORPHAN_GRACE_MS} мс.`,
          });
        }
        store.config.hallOrphanGraceMs = ms;
        changes.push(`hallOrphanGraceMs=${ms}`);
      }

      if (body.hallIngestMaxSegmentMb !== undefined) {
        const mb = Number(body.hallIngestMaxSegmentMb);
        if (
          !Number.isFinite(mb) ||
          !Number.isInteger(mb) ||
          mb < MIN_INGEST_MAX_SEGMENT_MB ||
          mb > MAX_INGEST_MAX_SEGMENT_MB
        ) {
          return res.status(400).json({
            error: `Поле hallIngestMaxSegmentMb должно быть целым числом в диапазоне ${MIN_INGEST_MAX_SEGMENT_MB}..${MAX_INGEST_MAX_SEGMENT_MB} МБ.`,
          });
        }
        store.config.hallIngestMaxSegmentMb = mb;
        changes.push(`hallIngestMaxSegmentMb=${mb}`);
      }

      if (body.hallVadEnabled !== undefined) {
        if (typeof body.hallVadEnabled !== 'boolean') {
          return res.status(400).json({
            error: 'Поле hallVadEnabled должно быть булевым значением (true/false).',
          });
        }
        store.config.hallVadEnabled = body.hallVadEnabled;
        changes.push(`hallVadEnabled=${body.hallVadEnabled}`);
      }

      if (body.hallVadMinRms !== undefined) {
        const val = Number(body.hallVadMinRms);
        if (
          !Number.isFinite(val) ||
          val < HALL_VAD_BOUNDS.minRms.min ||
          val > HALL_VAD_BOUNDS.minRms.max
        ) {
          return res.status(400).json({
            error: `Поле hallVadMinRms должно быть числом в диапазоне ${HALL_VAD_BOUNDS.minRms.min}..${HALL_VAD_BOUNDS.minRms.max}.`,
          });
        }
        store.config.hallVadMinRms = Number(val.toFixed(4));
        changes.push(`hallVadMinRms=${store.config.hallVadMinRms}`);
      }

      if (body.hallVadAdaptiveMarginDb !== undefined) {
        const val = Number(body.hallVadAdaptiveMarginDb);
        if (
          !Number.isFinite(val) ||
          val < HALL_VAD_BOUNDS.adaptiveMarginDb.min ||
          val > HALL_VAD_BOUNDS.adaptiveMarginDb.max
        ) {
          return res.status(400).json({
            error: `Поле hallVadAdaptiveMarginDb должно быть числом в диапазоне ${HALL_VAD_BOUNDS.adaptiveMarginDb.min}..${HALL_VAD_BOUNDS.adaptiveMarginDb.max} дБ.`,
          });
        }
        store.config.hallVadAdaptiveMarginDb = Number(val.toFixed(1));
        changes.push(`hallVadAdaptiveMarginDb=${store.config.hallVadAdaptiveMarginDb}`);
      }

      if (body.hallVadSilenceStopSec !== undefined) {
        const val = Number(body.hallVadSilenceStopSec);
        if (
          !Number.isFinite(val) ||
          val < HALL_VAD_BOUNDS.silenceStopSec.min ||
          val > HALL_VAD_BOUNDS.silenceStopSec.max
        ) {
          return res.status(400).json({
            error: `Поле hallVadSilenceStopSec должно быть числом в диапазоне ${HALL_VAD_BOUNDS.silenceStopSec.min}..${HALL_VAD_BOUNDS.silenceStopSec.max} сек.`,
          });
        }
        store.config.hallVadSilenceStopSec = Number(val.toFixed(1));
        changes.push(`hallVadSilenceStopSec=${store.config.hallVadSilenceStopSec}`);
      }

      if (body.hallVadPreRollMs !== undefined) {
        const val = Number(body.hallVadPreRollMs);
        if (
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < HALL_VAD_BOUNDS.preRollMs.min ||
          val > HALL_VAD_BOUNDS.preRollMs.max
        ) {
          return res.status(400).json({
            error: `Поле hallVadPreRollMs должно быть целым числом в диапазоне ${HALL_VAD_BOUNDS.preRollMs.min}..${HALL_VAD_BOUNDS.preRollMs.max} мс.`,
          });
        }
        store.config.hallVadPreRollMs = val;
        changes.push(`hallVadPreRollMs=${val}`);
      }

      if (body.hallVadMaxSegmentSec !== undefined) {
        const val = Number(body.hallVadMaxSegmentSec);
        if (
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < HALL_VAD_BOUNDS.maxSegmentSec.min ||
          val > HALL_VAD_BOUNDS.maxSegmentSec.max
        ) {
          return res.status(400).json({
            error: `Поле hallVadMaxSegmentSec должно быть целым числом в диапазоне ${HALL_VAD_BOUNDS.maxSegmentSec.min}..${HALL_VAD_BOUNDS.maxSegmentSec.max} сек.`,
          });
        }
        store.config.hallVadMaxSegmentSec = val;
        changes.push(`hallVadMaxSegmentSec=${val}`);
      }

      if (body.hallVadMinSegmentSec !== undefined) {
        const val = Number(body.hallVadMinSegmentSec);
        if (
          !Number.isFinite(val) ||
          val < HALL_VAD_BOUNDS.minSegmentSec.min ||
          val > HALL_VAD_BOUNDS.minSegmentSec.max
        ) {
          return res.status(400).json({
            error: `Поле hallVadMinSegmentSec должно быть числом в диапазоне ${HALL_VAD_BOUNDS.minSegmentSec.min}..${HALL_VAD_BOUNDS.minSegmentSec.max} сек.`,
          });
        }
        store.config.hallVadMinSegmentSec = Number(val.toFixed(1));
        changes.push(`hallVadMinSegmentSec=${store.config.hallVadMinSegmentSec}`);
      }

      if (body.hallDialogueWindowEnabled !== undefined) {
        if (typeof body.hallDialogueWindowEnabled !== 'boolean') {
          return res.status(400).json({
            error: 'Поле hallDialogueWindowEnabled должно быть булевым значением (true/false).',
          });
        }
        store.config.hallDialogueWindowEnabled = body.hallDialogueWindowEnabled;
        changes.push(`hallDialogueWindowEnabled=${body.hallDialogueWindowEnabled}`);
      }

      if (body.hallDialogueWindowMaxMin !== undefined) {
        const val = Number(body.hallDialogueWindowMaxMin);
        if (
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowMin.min ||
          val > HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowMin.max
        ) {
          return res.status(400).json({
            error: `Поле hallDialogueWindowMaxMin должно быть целым числом в диапазоне ${HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowMin.min}..${HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowMin.max} мин.`,
          });
        }
        store.config.hallDialogueWindowMaxMin = val;
        changes.push(`hallDialogueWindowMaxMin=${val}`);
      }

      if (body.hallDialogueWindowMaxChars !== undefined) {
        const val = Number(body.hallDialogueWindowMaxChars);
        if (
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowChars.min ||
          val > HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowChars.max
        ) {
          return res.status(400).json({
            error: `Поле hallDialogueWindowMaxChars должно быть целым числом в диапазоне ${HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowChars.min}..${HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowChars.max} символов.`,
          });
        }
        store.config.hallDialogueWindowMaxChars = val;
        changes.push(`hallDialogueWindowMaxChars=${val}`);
      }

      if (body.hallDialogueGapSplitSec !== undefined) {
        const val = Number(body.hallDialogueGapSplitSec);
        if (
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < HALL_DIALOGUE_WINDOW_BOUNDS.gapSplitSec.min ||
          val > HALL_DIALOGUE_WINDOW_BOUNDS.gapSplitSec.max
        ) {
          return res.status(400).json({
            error: `Поле hallDialogueGapSplitSec должно быть целым числом в диапазоне ${HALL_DIALOGUE_WINDOW_BOUNDS.gapSplitSec.min}..${HALL_DIALOGUE_WINDOW_BOUNDS.gapSplitSec.max} сек.`,
          });
        }
        store.config.hallDialogueGapSplitSec = val;
        changes.push(`hallDialogueGapSplitSec=${val}`);
      }

      if (body.hallDialogueMinWindowSec !== undefined) {
        const val = Number(body.hallDialogueMinWindowSec);
        if (
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < HALL_DIALOGUE_WINDOW_BOUNDS.minWindowSec.min ||
          val > HALL_DIALOGUE_WINDOW_BOUNDS.minWindowSec.max
        ) {
          return res.status(400).json({
            error: `Поле hallDialogueMinWindowSec должно быть целым числом в диапазоне ${HALL_DIALOGUE_WINDOW_BOUNDS.minWindowSec.min}..${HALL_DIALOGUE_WINDOW_BOUNDS.minWindowSec.max} сек.`,
          });
        }
        store.config.hallDialogueMinWindowSec = val;
        changes.push(`hallDialogueMinWindowSec=${val}`);
      }

      let requestedVersioningModeToApply: HallS3VersioningMode | null = null;
      if (body.hallS3VersioningMode !== undefined) {
        const parsedMode = parseHallS3VersioningMode(body.hallS3VersioningMode);
        if (!parsedMode) {
          return res.status(400).json({
            error: `Поле hallS3VersioningMode должно быть одним из значений: ${HALL_S3_VERSIONING_MODES.join(', ')}.`,
          });
        }
        const prevMode = store.config.hallS3VersioningMode;
        store.config.hallS3VersioningMode = parsedMode;
        changes.push(`hallS3VersioningMode=${parsedMode}`);
        if (parsedMode !== prevMode && (parsedMode === 'suspended' || parsedMode === 'enabled')) {
          requestedVersioningModeToApply = parsedMode;
        }
      }

      if (body.hallS3VersionCleanupEnabled !== undefined) {
        if (typeof body.hallS3VersionCleanupEnabled !== 'boolean') {
          return res.status(400).json({
            error: 'Поле hallS3VersionCleanupEnabled должно быть булевым значением (true/false).',
          });
        }
        store.config.hallS3VersionCleanupEnabled = body.hallS3VersionCleanupEnabled;
        changes.push(`hallS3VersionCleanupEnabled=${body.hallS3VersionCleanupEnabled}`);
      }

      if (body.hallS3VersionRetentionHours !== undefined) {
        const val = Number(body.hallS3VersionRetentionHours);
        if (
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.min ||
          val > HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.max
        ) {
          return res.status(400).json({
            error: `Поле hallS3VersionRetentionHours должно быть целым числом в диапазоне ${HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.min}..${HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.max} ч.`,
          });
        }
        store.config.hallS3VersionRetentionHours = val;
        changes.push(`hallS3VersionRetentionHours=${val}`);
      }

      if (body.hallS3VersionCleanupIntervalHours !== undefined) {
        const val = Number(body.hallS3VersionCleanupIntervalHours);
        if (
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < HALL_S3_VERSION_CLEANUP_BOUNDS.intervalHours.min ||
          val > HALL_S3_VERSION_CLEANUP_BOUNDS.intervalHours.max
        ) {
          return res.status(400).json({
            error: `Поле hallS3VersionCleanupIntervalHours должно быть целым числом в диапазоне ${HALL_S3_VERSION_CLEANUP_BOUNDS.intervalHours.min}..${HALL_S3_VERSION_CLEANUP_BOUNDS.intervalHours.max} ч.`,
          });
        }
        store.config.hallS3VersionCleanupIntervalHours = val;
        changes.push(`hallS3VersionCleanupIntervalHours=${val}`);
      }

      if (changes.length === 0) {
        return res.status(400).json({
          error:
            'Не передано ни одного допустимого параметра настроек зального модуля.',
        });
      }

      appendSystemHallLog(
        store,
        'info',
        'Обновлены настройки контракта зальной записи',
        changes.join(', ')
      );

      await saveStore(store);

      // Если администратор явно переключил политику версионирования на suspended/enabled
      // и она не зафиксирована переменной окружения — сразу применяем к S3-бакету (best-effort)
      let s3VersioningApplyResult: {
        s3Configured: boolean;
        versioningStatus: string;
        versioningChangedByApp: boolean;
        error?: string;
      } | null = null;
      const effectiveS3Settings = getHallS3VersionCleanupSettings(store.config);
      if (requestedVersioningModeToApply && !effectiveS3Settings.versioningModeEnvForced) {
        const inboxPrefix = resolveInboxPrefix(store);
        try {
          if (deps.applyBucketVersioningMode) {
            s3VersioningApplyResult = await deps.applyBucketVersioningMode(
              requestedVersioningModeToApply,
              inboxPrefix
            );
          } else if (getArchiveS3Client()) {
            const probe = await probeAndConfigureHallBucketProtection({
              inboxPrefix,
              desiredVersioningMode: requestedVersioningModeToApply,
            });
            s3VersioningApplyResult = {
              s3Configured: probe.s3Configured,
              versioningStatus: probe.versioningStatus,
              versioningChangedByApp: probe.versioningChangedByApp,
              error: probe.error,
            };
          }
        } catch (verErr: any) {
          s3VersioningApplyResult = {
            s3Configured: true,
            versioningStatus: 'Unsupported',
            versioningChangedByApp: false,
            error: verErr?.message || String(verErr),
          };
        }
      }

      await recordAudit(req, 'write', 'Обновлены настройки контракта зальной записи', {
        category: 'settings',
        details: changes.join(', '),
      });

      return res.json({
        ok: true,
        settings: buildEffectiveHallSettingsPayload(store, resolveInboxPrefix(store)),
        ...(s3VersioningApplyResult ? { s3VersioningApplyResult } : {}),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка сохранения настроек зального контракта.' });
    }
  });

  /**
   * POST /api/admin/hall-s3-versions/cleanup
   * Ручной запуск очистки неактуальных версий (`IsLatest !== true`) и delete markers в бакете S3
   * старше порога `retentionHours` (по умолчанию берётся из настроек `hallS3VersionRetentionHours`).
   * Актуальные версии (`IsLatest === true`) и зашифрованный архив 152-ФЗ не затрагиваются.
   */
  router.post('/hall-s3-versions/cleanup', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      let retentionHoursOverride: number | undefined;
      if (body.retentionHours !== undefined && body.retentionHours !== null && body.retentionHours !== '') {
        const val = Number(body.retentionHours);
        if (
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.min ||
          val > HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.max
        ) {
          return res.status(400).json({
            error: `Поле retentionHours должно быть целым числом в диапазоне ${HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.min}..${HALL_S3_VERSION_CLEANUP_BOUNDS.retentionHours.max} ч.`,
          });
        }
        retentionHoursOverride = val;
      }

      const pendingLogs: LogEntry[] = [];
      const result = deps.runS3VersionCleanup
        ? await deps.runS3VersionCleanup({ retentionHours: retentionHoursOverride })
        : await executeManagedS3VersionCleanup(
            {
              readStore: loadStore,
              writeStore: saveStore,
              appendLog: (type, module, message, details) => {
                pendingLogs.push({
                  id: `log-s3-ver-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  timestamp: new Date().toISOString(),
                  type,
                  module,
                  message,
                  details,
                });
              },
            },
            { retentionHours: retentionHoursOverride, force: true }
          );

      const freshStore = await loadStore();
      if (pendingLogs.length > 0) {
        if (!Array.isArray(freshStore.logs)) freshStore.logs = [];
        for (const entry of pendingLogs) {
          freshStore.logs.unshift(entry);
        }
        if (freshStore.logs.length > 500) {
          freshStore.logs = freshStore.logs.slice(0, 500);
        }
        await saveStore(freshStore);
      }

      await recordAudit(
        req,
        'delete',
        'Ручная очистка неактуальных версий S3',
        {
          category: 'cleanup',
          details: `deletedVersions=${result.deletedVersions}, deletedMarkers=${result.deletedMarkers}, freedBytes=${result.freedBytes}, retentionHours=${result.retentionHours}, keptCurrent=${result.skippedCurrentVersions}, errors=${result.errors.length}`,
        }
      );

      return res.json({
        ok: result.ok,
        result,
        settings: buildEffectiveHallSettingsPayload(freshStore, resolveInboxPrefix(freshStore)),
      });
    } catch (err: any) {
      return res.status(500).json({
        error: err?.message || 'Ошибка при очистке неактуальных версий S3.',
      });
    }
  });

  // ─────────────────────────────────────────────────────────────
  // 4. UNSORTED QUARANTINE MANAGEMENT (/api/admin/hall-unsorted)
  // ─────────────────────────────────────────────────────────────

  /**
   * GET /api/admin/hall-unsorted
   * Просмотр объектов в `hall-inbox/_unsorted/` с фильтрами по причине (`reason`),
   * дате (`date` — YYYYMMDD или YYYY-MM-DD), залу (`hall_id`), источнику (`source_id`) и статусу (`status`).
   */
  router.get('/hall-unsorted', async (req: Request, res: Response) => {
    try {
      const store = await loadStore();
      ensureHallRegistryInitialized(store);
      const inboxPrefix = resolveInboxPrefix(store);
      const allItems = store.hallUnsorted || [];

      const filterStatusRaw =
        typeof req.query.status === 'string' && req.query.status.trim()
          ? req.query.status.trim()
          : 'pending';
      if (
        filterStatusRaw !== 'all' &&
        !VALID_UNSORTED_STATUSES.has(filterStatusRaw as HallUnsortedStatus)
      ) {
        return res.status(400).json({
          error: 'Недопустимый фильтр status. Допустимые: pending, reassigned, ignored, deleted, all.',
        });
      }

      const filterReason = typeof req.query.reason === 'string' ? req.query.reason.trim() : '';
      const filterHallId = typeof req.query.hall_id === 'string' ? req.query.hall_id.trim() : '';
      const filterSourceId = typeof req.query.source_id === 'string' ? req.query.source_id.trim() : '';
      const filterDateRaw = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const filterDateYmd = filterDateRaw ? normalizeFilterDateYmd(filterDateRaw) : null;
      if (filterDateRaw && !filterDateYmd) {
        return res.status(400).json({
          error: 'Неверный формат фильтра date. Используйте YYYYMMDD или YYYY-MM-DD.',
        });
      }

      const countsByStatus: Record<HallUnsortedStatus, number> = {
        pending: 0,
        reassigned: 0,
        ignored: 0,
        deleted: 0,
      };
      const reasonSet = new Set<string>();
      const hallSet = new Set<string>();

      for (const item of allItems) {
        if (item.status in countsByStatus) {
          countsByStatus[item.status] += 1;
        }
        if (item.reason) reasonSet.add(item.reason);
        if (item.detected_hall_id) hallSet.add(item.detected_hall_id);
        if (item.resolved_hall_id) hallSet.add(item.resolved_hall_id);
      }

      const items = allItems
        .filter((item) => {
          if (filterStatusRaw !== 'all' && item.status !== filterStatusRaw) return false;
          if (filterReason && item.reason !== filterReason) return false;
          if (
            filterHallId &&
            item.detected_hall_id !== filterHallId &&
            item.resolved_hall_id !== filterHallId
          ) {
            return false;
          }
          if (
            filterSourceId &&
            item.detected_source_id !== filterSourceId &&
            item.resolved_source_id !== filterSourceId
          ) {
            return false;
          }
          if (filterDateYmd) {
            const itemDate = extractUnsortedDateYmd(item, inboxPrefix);
            if (itemDate !== filterDateYmd) return false;
          }
          return true;
        })
        .map((item) => ({
          ...item,
          date_ymd: extractUnsortedDateYmd(item, inboxPrefix),
        }));

      return res.json({
        ok: true,
        total: items.length,
        items,
        countsByStatus,
        availableReasons: Array.from(reasonSet).sort(),
        availableHalls: Array.from(hallSet).sort(),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка загрузки списка _unsorted.' });
    }
  });

  /**
   * POST /api/admin/hall-unsorted/:id/assign
   * Переназначает аудиосегмент из `_unsorted/` на указанные `(hall_id, source_id)`:
   * 1) копирует файл по контрактному пути `hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.wav` (без перезаписи),
   * 2) создаёт валидный парный манифест `.json`,
   * 3) удаляет исходный объект из `_unsorted/`,
   * 4) обновляет запись в `db.hallUnsorted` и пишет аудит,
   * 5) по умолчанию (`trigger_poll !== false`) сразу запускает повторный цикл обработки поллера.
   */
  router.post('/hall-unsorted/:id/assign', async (req: Request, res: Response) => {
    try {
      const recordId = String(req.params.id || '').trim();
      const body = req.body || {};
      const targetHallId = typeof body.hall_id === 'string' ? body.hall_id.trim() : '';
      const targetSourceId = normalizeHallSourceId(
        typeof body.source_id === 'string' ? body.source_id : ''
      );

      if (!targetHallId || !targetSourceId || !isValidContractSlug(targetSourceId)) {
        return res.status(400).json({
          error: 'Укажите корректные hall_id и source_id для переназначения сегмента.',
        });
      }

      const store = await loadStore();
      ensureHallRegistryInitialized(store);
      const inboxPrefix = resolveInboxPrefix(store);

      const record = store.hallUnsorted!.find((u) => u.id === recordId);
      if (!record) {
        return res.status(404).json({ error: `Запись _unsorted "${recordId}" не найдена.` });
      }
      if (record.status === 'deleted') {
        return res.status(409).json({ error: 'Нельзя переназначить уже удалённый объект _unsorted.' });
      }
      if (record.status === 'reassigned') {
        return res.status(409).json({
          error: 'Этот объект _unsorted уже был переназначен ранее.',
          reassigned_s3_key: record.reassigned_s3_key,
        });
      }

      if (!isConfinedHallUnsortedKey(record.s3_key, inboxPrefix)) {
        return res.status(400).json({
          error: `Отклонено: ключ "${record.s3_key}" находится вне защищённой директории ${inboxPrefix}${HALL_UNSORTED_SUBFOLDER}/.`,
        });
      }

      const ext = path.posix.extname(record.s3_key).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) {
        return res.status(400).json({
          error: `Объект "${path.posix.basename(record.s3_key)}" не является аудиофайлом (расширение "${ext || 'нет'}"). Для чужеродных файлов и осиротевших .json используйте удаление.`,
        });
      }

      const hall = store.halls!.find((h) => h.id === targetHallId);
      if (!hall) {
        return res.status(404).json({ error: `Целевой зал "${targetHallId}" не найден.` });
      }
      if (!hall.enabled) {
        return res.status(400).json({ error: `Целевой зал "${targetHallId}" отключён.` });
      }

      const now = getNow();
      const nowIso = now.toISOString();

      let source = store.hallSources!.find(
        (s) => s.id === targetSourceId && s.hall_id === targetHallId
      );
      let sourceAutoCreated = false;
      if (!source) {
        const allowCreate =
          body.auto_create_source === true ||
          (body.auto_create_source !== false && hall.auto_register_sources);
        if (!allowCreate) {
          return res.status(400).json({
            error: `Источник "${targetSourceId}" не найден в зале "${targetHallId}". Создайте источник или передайте auto_create_source: true.`,
          });
        }
        const kindCandidate =
          typeof body.source_kind === 'string' && VALID_SOURCE_KINDS.has(body.source_kind as HallSourceKind)
            ? (body.source_kind as HallSourceKind)
            : 'other';
        source = {
          id: targetSourceId,
          hall_id: targetHallId,
          name: typeof body.source_name === 'string' && body.source_name.trim()
            ? body.source_name.trim().slice(0, 120)
            : `${targetSourceId} (из _unsorted)`,
          kind: kindCandidate,
          hall_source: mapSourceKindToLegacyHallSource(kindCandidate),
          enabled: true,
          self_registered: false,
          last_seen_at: null,
          last_segment_at: null,
          last_segment_key: null,
          total_segments: 0,
          created_at: nowIso,
          updated_at: nowIso,
        };
        store.hallSources!.push(source);
        sourceAutoCreated = true;
      } else if (!source.enabled) {
        return res.status(400).json({
          error: `Источник "${targetSourceId}" в зале "${targetHallId}" отключён.`,
        });
      }

      const s3 = getS3Adapter();
      if (!s3 || !s3.putObject) {
        return res.status(503).json({
          error: 'S3-хранилище не настроено: невозможно перенести объект из _unsorted/.',
        });
      }

      const startedAtIso =
        typeof body.started_at === 'string' && Number.isFinite(Date.parse(body.started_at))
          ? new Date(body.started_at).toISOString()
          : Number.isFinite(Date.parse(record.created_at))
          ? new Date(record.created_at).toISOString()
          : nowIso;

      const downloaded = await s3.getObject(record.s3_key);
      if (!downloaded.buffer || downloaded.buffer.length === 0) {
        return res.status(400).json({ error: 'Исходный объект в S3 пуст или не найден.' });
      }

      const sha256 = computeAudioSha256(downloaded.buffer);
      const sizeBytes = downloaded.buffer.length;
      const requestedDuration = Number(body.duration_sec);
      const durationSec =
        Number.isFinite(requestedDuration) && requestedDuration > 0 && requestedDuration <= 86400
          ? requestedDuration
          : estimateWavDurationSeconds(downloaded.buffer) || 60;

      const builtKeys = buildHallContractSegmentKeys({
        hallId: targetHallId,
        sourceId: targetSourceId,
        startedAt: startedAtIso,
        timeZone: resolveReportTimeZone(),
        inboxPrefix,
      });

      const finalAudioKey = await ensureNonOverwritingDestinationKey(builtKeys.audioKey, {
        objectExists: s3.objectExists,
        listObjects: s3.listObjects,
      });
      const finalManifestKey = finalAudioKey.replace(/\.wav$/i, '.json');

      const manifest = buildHallSegmentManifest({
        hallId: targetHallId,
        sourceId: targetSourceId,
        startedAt: startedAtIso,
        durationSec,
        sha256,
        sizeBytes,
        sourceKind: source.kind,
        normalized: false,
        clientMeta: {
          reassigned_from_unsorted_id: record.id,
          original_s3_key: record.original_s3_key || record.s3_key,
        },
      });

      // Записываем аудио и манифест на контрактный путь (не перезаписывая), затем удаляем исходник в _unsorted/
      await s3.putObject(finalAudioKey, downloaded.buffer, {
        contentType: downloaded.contentType || 'audio/wav',
        metadata: {
          'hall-id': targetHallId,
          'source-id': targetSourceId,
          'reassigned-from': record.id,
        },
      });
      await s3.putObject(finalManifestKey, Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'), {
        contentType: 'application/json; charset=utf-8',
      });
      await s3.deleteObject(record.s3_key);

      const currentUser = getCurrentUser(req);
      record.status = 'reassigned';
      record.resolved_hall_id = targetHallId;
      record.resolved_source_id = targetSourceId;
      record.reassigned_s3_key = finalAudioKey;
      record.resolved_at = nowIso;
      record.resolved_by = currentUser?.name || currentUser?.username || 'admin';
      record.updated_at = nowIso;

      appendSystemHallLog(
        store,
        'info',
        `Переназначен объект _unsorted (${record.id}) -> ${targetHallId}/${targetSourceId}`,
        `from=${record.s3_key}, to=${finalAudioKey}, sourceAutoCreated=${sourceAutoCreated}`
      );

      await saveStore(store);

      await recordAudit(
        req,
        'write',
        `Привязка объекта _unsorted ${record.id} к залу ${targetHallId} / источнику ${targetSourceId}`,
        {
          category: 'settings',
          details: `from=${record.s3_key}, to=${finalAudioKey}, manifest=${finalManifestKey}`,
        }
      );

      let pollTriggered = false;
      let pollResult: HallInboxPollResult | null = null;
      let pollError: string | undefined;
      if (body.trigger_poll !== false) {
        try {
          pollResult = await triggerPoll();
          pollTriggered = Boolean(pollResult);
        } catch (pollErr: any) {
          pollError = pollErr?.message || 'Не удалось запустить повторный цикл поллера.';
        }
      }

      return res.json({
        ok: true,
        record,
        reassignedAudioKey: finalAudioKey,
        reassignedManifestKey: finalManifestKey,
        sourceAutoCreated,
        pollTriggered,
        pollResult,
        ...(pollError ? { pollError } : {}),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка переназначения объекта _unsorted.' });
    }
  });

  /**
   * DELETE /api/admin/hall-unsorted/:id
   * Удаляет чужеродный или ошибочный объект из `hall-inbox/_unsorted/` в S3 и помечает запись в БД.
   * Строго проверяет принадлежность ключа к `{inboxPrefix}_unsorted/`.
   */
  router.delete('/hall-unsorted/:id', async (req: Request, res: Response) => {
    try {
      const recordId = String(req.params.id || '').trim();
      const purge = req.query.purge === 'true' || req.body?.purge === true;

      const store = await loadStore();
      ensureHallRegistryInitialized(store);
      const inboxPrefix = resolveInboxPrefix(store);

      const idx = store.hallUnsorted!.findIndex((u) => u.id === recordId);
      if (idx === -1) {
        return res.status(404).json({ error: `Запись _unsorted "${recordId}" не найдена.` });
      }

      const record = store.hallUnsorted![idx];
      if (!isConfinedHallUnsortedKey(record.s3_key, inboxPrefix)) {
        return res.status(400).json({
          error: `Отклонено: ключ "${record.s3_key}" находится вне защищённой директории ${inboxPrefix}${HALL_UNSORTED_SUBFOLDER}/.`,
        });
      }

      let s3Deleted = false;
      const s3 = getS3Adapter();
      if (s3 && record.status !== 'deleted') {
        try {
          await s3.deleteObject(record.s3_key);
          s3Deleted = true;
        } catch (s3Err: any) {
          const msg = String(s3Err?.message || '');
          if (!/NoSuchKey|NotFound|404/i.test(msg)) {
            return res.status(502).json({
              error: `Не удалось удалить объект из S3 (${record.s3_key}): ${msg}`,
            });
          }
        }
      }

      const nowIso = getNow().toISOString();
      const currentUser = getCurrentUser(req);
      const deletedKey = record.s3_key;
      const reason = record.reason;

      if (purge) {
        store.hallUnsorted!.splice(idx, 1);
      } else {
        record.status = 'deleted';
        record.resolved_at = nowIso;
        record.resolved_by = currentUser?.name || currentUser?.username || 'admin';
        record.updated_at = nowIso;
      }

      appendSystemHallLog(
        store,
        'warning',
        `Удалён мусорный объект из _unsorted (${recordId})`,
        `s3_key=${deletedKey}, reason=${reason}, s3Deleted=${s3Deleted}, purge=${purge}`
      );

      await saveStore(store);

      await recordAudit(req, 'delete', `Удалён объект из _unsorted: ${deletedKey}`, {
        category: 'delete',
        details: `id=${recordId}, reason=${reason}, s3Deleted=${s3Deleted}, purge=${purge}`,
      });

      return res.json({
        ok: true,
        id: recordId,
        deletedS3Key: deletedKey,
        s3Deleted,
        status: 'deleted',
        purged: purge,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ошибка удаления объекта _unsorted.' });
    }
  });

  return router;
}
