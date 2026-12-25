/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HallRecord, HallSourceRecord } from '../types.js';
import {
  normalizeHallSourceMetrics,
  type HallNormalizedSourceMetrics,
} from './hallSourceMetrics.js';

export type { HallNormalizedSourceMetrics };

export const DEFAULT_MONITOR_HEARTBEAT_TIMEOUT_MINUTES = 10;

export type HallSourceMonitorStatus = 'online' | 'silent' | 'never_seen' | 'disabled';

export interface HallSourceMonitorSnapshot {
  status: HallSourceMonitorStatus;
  label: string;
  timeoutMinutes: number;
  silentMs: number | null;
  silentMinutes: number | null;
  lastSeenAt: string | null;
  isAlert: boolean;
}

export interface HallMonitoringSummary {
  totalSources: number;
  onlineCount: number;
  silentCount: number;
  neverSeenCount: number;
  disabledCount: number;
}

function resolveNowMs(now?: Date | number | string): number {
  if (now instanceof Date) {
    const ms = now.getTime();
    return Number.isFinite(ms) ? ms : Date.now();
  }
  if (typeof now === 'number' && Number.isFinite(now)) {
    return now;
  }
  if (typeof now === 'string') {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

/**
 * Единая чистая функция расчёта статуса мониторинга источника зала.
 * Безопасна для переиспользования в backend API (Шаг 7), UI админ-панели (Шаг 8)
 * и будущих системных алертах (без Node-зависимостей).
 */
export function getHallSourceMonitorStatus(
  hall: Pick<HallRecord, 'enabled' | 'heartbeat_timeout_minutes'> | null | undefined,
  source: Pick<HallSourceRecord, 'enabled' | 'last_seen_at'>,
  now?: Date | number | string
): HallSourceMonitorSnapshot {
  const rawTimeout = Number(hall?.heartbeat_timeout_minutes);
  const timeoutMinutes =
    Number.isFinite(rawTimeout) && rawTimeout >= 1
      ? Math.floor(rawTimeout)
      : DEFAULT_MONITOR_HEARTBEAT_TIMEOUT_MINUTES;

  const lastSeenAt =
    typeof source.last_seen_at === 'string' && source.last_seen_at.trim()
      ? source.last_seen_at.trim()
      : null;

  if (!source.enabled || (hall && !hall.enabled)) {
    return {
      status: 'disabled',
      label: hall && !hall.enabled ? 'Зал отключён' : 'Источник отключён',
      timeoutMinutes,
      silentMs: null,
      silentMinutes: null,
      lastSeenAt,
      isAlert: false,
    };
  }

  if (!lastSeenAt) {
    return {
      status: 'never_seen',
      label: 'Ещё не выходил на связь',
      timeoutMinutes,
      silentMs: null,
      silentMinutes: null,
      lastSeenAt: null,
      isAlert: false,
    };
  }

  const lastSeenMs = Date.parse(lastSeenAt);
  if (!Number.isFinite(lastSeenMs)) {
    return {
      status: 'never_seen',
      label: 'Ещё не выходил на связь',
      timeoutMinutes,
      silentMs: null,
      silentMinutes: null,
      lastSeenAt: null,
      isAlert: false,
    };
  }

  const nowMs = resolveNowMs(now);
  const silentMs = Math.max(0, nowMs - lastSeenMs);
  const silentMinutes = Math.floor(silentMs / 60_000);
  const thresholdMs = timeoutMinutes * 60_000;

  if (silentMs > thresholdMs) {
    return {
      status: 'silent',
      label: `Молчит дольше ${timeoutMinutes} мин (${silentMinutes} мин)`,
      timeoutMinutes,
      silentMs,
      silentMinutes,
      lastSeenAt,
      isAlert: true,
    };
  }

  return {
    status: 'online',
    label: 'В сети',
    timeoutMinutes,
    silentMs,
    silentMinutes,
    lastSeenAt,
    isAlert: false,
  };
}

/**
 * Сводка статусов мониторинга по набору источников (для API и шапки админки).
 */
export function summarizeHallMonitoring(
  halls: ReadonlyArray<Pick<HallRecord, 'id' | 'enabled' | 'heartbeat_timeout_minutes'>>,
  sources: ReadonlyArray<Pick<HallSourceRecord, 'hall_id' | 'enabled' | 'last_seen_at'>>,
  now?: Date | number | string
): HallMonitoringSummary {
  const hallById = new Map(halls.map((h) => [h.id, h]));
  const summary: HallMonitoringSummary = {
    totalSources: sources.length,
    onlineCount: 0,
    silentCount: 0,
    neverSeenCount: 0,
    disabledCount: 0,
  };

  for (const src of sources) {
    const hall = hallById.get(src.hall_id);
    const snap = getHallSourceMonitorStatus(hall, src, now);
    if (snap.status === 'online') summary.onlineCount += 1;
    else if (snap.status === 'silent') summary.silentCount += 1;
    else if (snap.status === 'never_seen') summary.neverSeenCount += 1;
    else summary.disabledCount += 1;
  }

  return summary;
}

/**
 * Безопасно извлекает нормализованные метрики для любого типа источника (ПК-донгл / телефон).
 * Гарантирует одинаковый набор обязательных полей и не падает при отсутствии платформенных полей.
 */
export function getHallSourceNormalizedMetrics(
  source: Pick<HallSourceRecord, 'kind' | 'device_meta' | 'metrics' | 'last_seen_at'> | null | undefined
): HallNormalizedSourceMetrics {
  return normalizeHallSourceMetrics({
    kind: source?.kind,
    deviceMeta: source?.metrics ?? source?.device_meta,
    lastSeenAt: source?.last_seen_at ?? null,
  });
}

/**
 * Единая точка мониторинга: возвращает и статус online/silent, и нормализованные метрики источника.
 */
export function getHallSourceMonitorWithMetrics(
  hall: Pick<HallRecord, 'enabled' | 'heartbeat_timeout_minutes'> | null | undefined,
  source: Pick<HallSourceRecord, 'enabled' | 'last_seen_at' | 'kind' | 'device_meta' | 'metrics'>,
  now?: Date | number | string
): {
  monitor: HallSourceMonitorSnapshot;
  metrics: HallNormalizedSourceMetrics;
} {
  return {
    monitor: getHallSourceMonitorStatus(hall, source, now),
    metrics: getHallSourceNormalizedMetrics(source),
  };
}

