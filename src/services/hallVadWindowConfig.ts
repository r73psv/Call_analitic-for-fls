/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SystemConfig } from '../types.js';

/**
 * Настройки клиентского детектора речи (VAD) и серверной склейки диалоговых окон.
 * Единый источник правды для:
 * - Admin API (`GET/PATCH /api/admin/hall-settings`, `GET /api/admin/halls`)
 * - Client Handshake / Heartbeat (`POST /api/hall/ingest/verify`, `POST /api/hall/ingest`)
 * - Server Dialogue Window Stitcher (`src/services/hallDialogueWindowStitcher.ts`)
 */

export interface HallClientVadSettings {
  /** Включён ли детектор речи (VAD) на мобильном клиенте */
  enabled: boolean;
  /** Минимальный порог RMS (0.002..0.25, по умолчанию 0.008 ≈ -42 dBFS для спокойной речи вполголоса) */
  minRms: number;
  /** Адаптивный запас над уровнем фонового шума (дБ, 3..24, по умолчанию 6 дБ) */
  adaptiveMarginDb: number;
  /** Длительность тишины после речи для закрытия сегмента (сек, 2..30, по умолчанию 8 с) */
  silenceStopSec: number;
  /** Пре-ролл буфер до первой детекции речи (мс, 500..3000, по умолчанию 1500 мс) */
  preRollMs: number;
  /** Верхний предел длины непрерывного сегмента речи (сек, 15..60, по умолчанию 60 с) */
  maxSegmentSec: number;
  /** Минимальная длительность отправляемого сегмента до очереди (сек, 0..20, по умолчанию 6 с) */
  minSegmentSec: number;
}

export interface HallDialogueWindowSettings {
  /** Включена ли склейка подряд идущих сегментов одного источника в диалоговое окно перед ASR */
  enabled: boolean;
  /** Максимальная длительность диалогового окна (мин, 2..30, по умолчанию 10 мин) */
  maxWindowMin: number;
  /** Максимальный расчётный бюджет текста на окно (символов, 2000..100000, по умолчанию 12000) */
  maxWindowChars: number;
  /** Разрыв диалогового окна при большой тишине между сегментами (сек, 60..1800, по умолчанию 120 с) */
  gapSplitSec: number;
  /** Минимальная длительность закрытого окна для отправки в ASR/GigaChat (сек, 0..60, по умолчанию 10 с) */
  minWindowSec: number;
}

export const HALL_VAD_DEFAULTS: Readonly<HallClientVadSettings> = {
  enabled: true,
  minRms: 0.008,
  adaptiveMarginDb: 6,
  silenceStopSec: 8,
  preRollMs: 1500,
  maxSegmentSec: 60,
  minSegmentSec: 6,
};

export const HALL_VAD_BOUNDS = {
  minRms: { min: 0.002, max: 0.25 },
  adaptiveMarginDb: { min: 3, max: 24 },
  silenceStopSec: { min: 2, max: 30 },
  preRollMs: { min: 500, max: 3000 },
  maxSegmentSec: { min: 15, max: 60 },
  minSegmentSec: { min: 0, max: 20 },
} as const;

export const HALL_DIALOGUE_WINDOW_DEFAULTS: Readonly<HallDialogueWindowSettings> = {
  enabled: true,
  maxWindowMin: 10,
  maxWindowChars: 12000,
  gapSplitSec: 120,
  minWindowSec: 10,
};

export const HALL_DIALOGUE_WINDOW_BOUNDS = {
  maxWindowMin: { min: 2, max: 30 },
  maxWindowChars: { min: 2000, max: 100000 },
  gapSplitSec: { min: 60, max: 1800 },
  minWindowSec: { min: 0, max: 60 },
} as const;

/** Средняя скорость русской разговорной речи для оценки символьного бюджета окна до ASR */
export const HALL_ESTIMATED_SPEECH_CHARS_PER_SEC = 15;

function clampNumber(raw: unknown, fallback: number, min: number, max: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  return Math.round(clampNumber(raw, fallback, min, max));
}

export function getHallClientVadSettings(
  config?: Partial<SystemConfig> | null
): HallClientVadSettings {
  const minRms = clampNumber(
    config?.hallVadMinRms,
    HALL_VAD_DEFAULTS.minRms,
    HALL_VAD_BOUNDS.minRms.min,
    HALL_VAD_BOUNDS.minRms.max
  );
  const maxSegmentSec = clampInt(
    config?.hallVadMaxSegmentSec,
    HALL_VAD_DEFAULTS.maxSegmentSec,
    HALL_VAD_BOUNDS.maxSegmentSec.min,
    HALL_VAD_BOUNDS.maxSegmentSec.max
  );
  const minSegmentSec = Number(
    clampNumber(
      config?.hallVadMinSegmentSec,
      HALL_VAD_DEFAULTS.minSegmentSec,
      HALL_VAD_BOUNDS.minSegmentSec.min,
      Math.min(HALL_VAD_BOUNDS.minSegmentSec.max, maxSegmentSec - 2)
    ).toFixed(1)
  );
  return {
    enabled:
      typeof config?.hallVadEnabled === 'boolean'
        ? config.hallVadEnabled
        : HALL_VAD_DEFAULTS.enabled,
    minRms: Number(minRms.toFixed(4)),
    adaptiveMarginDb: Number(
      clampNumber(
        config?.hallVadAdaptiveMarginDb,
        HALL_VAD_DEFAULTS.adaptiveMarginDb,
        HALL_VAD_BOUNDS.adaptiveMarginDb.min,
        HALL_VAD_BOUNDS.adaptiveMarginDb.max
      ).toFixed(1)
    ),
    silenceStopSec: Number(
      clampNumber(
        config?.hallVadSilenceStopSec,
        HALL_VAD_DEFAULTS.silenceStopSec,
        HALL_VAD_BOUNDS.silenceStopSec.min,
        HALL_VAD_BOUNDS.silenceStopSec.max
      ).toFixed(1)
    ),
    preRollMs: clampInt(
      config?.hallVadPreRollMs,
      HALL_VAD_DEFAULTS.preRollMs,
      HALL_VAD_BOUNDS.preRollMs.min,
      HALL_VAD_BOUNDS.preRollMs.max
    ),
    maxSegmentSec,
    minSegmentSec,
  };
}

export function getHallDialogueWindowSettings(
  config?: Partial<SystemConfig> | null
): HallDialogueWindowSettings {
  return {
    enabled:
      typeof config?.hallDialogueWindowEnabled === 'boolean'
        ? config.hallDialogueWindowEnabled
        : HALL_DIALOGUE_WINDOW_DEFAULTS.enabled,
    maxWindowMin: clampInt(
      config?.hallDialogueWindowMaxMin,
      HALL_DIALOGUE_WINDOW_DEFAULTS.maxWindowMin,
      HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowMin.min,
      HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowMin.max
    ),
    maxWindowChars: clampInt(
      config?.hallDialogueWindowMaxChars,
      HALL_DIALOGUE_WINDOW_DEFAULTS.maxWindowChars,
      HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowChars.min,
      HALL_DIALOGUE_WINDOW_BOUNDS.maxWindowChars.max
    ),
    gapSplitSec: clampInt(
      config?.hallDialogueGapSplitSec,
      HALL_DIALOGUE_WINDOW_DEFAULTS.gapSplitSec,
      HALL_DIALOGUE_WINDOW_BOUNDS.gapSplitSec.min,
      HALL_DIALOGUE_WINDOW_BOUNDS.gapSplitSec.max
    ),
    minWindowSec: clampInt(
      config?.hallDialogueMinWindowSec,
      HALL_DIALOGUE_WINDOW_DEFAULTS.minWindowSec,
      HALL_DIALOGUE_WINDOW_BOUNDS.minWindowSec.min,
      HALL_DIALOGUE_WINDOW_BOUNDS.minWindowSec.max
    ),
  };
}

/**
 * Сериализация клиентских VAD-настроек в snake_case для ответов `/api/hall/ingest/verify`
 * и `heartbeat_only` (контракт с мобильным клиентом).
 */
export function buildClientVadSettingsWirePayload(
  config?: Partial<SystemConfig> | null
): {
  enabled: boolean;
  min_rms: number;
  adaptive_margin_db: number;
  silence_stop_sec: number;
  pre_roll_ms: number;
  max_segment_sec: number;
  min_segment_sec: number;
  merge_gap_sec: number;
} {
  const vad = getHallClientVadSettings(config);
  const mergeGapSec = Math.min(30, Math.max(12, Math.round(vad.silenceStopSec * 2)));
  return {
    enabled: vad.enabled,
    min_rms: vad.minRms,
    adaptive_margin_db: vad.adaptiveMarginDb,
    silence_stop_sec: vad.silenceStopSec,
    pre_roll_ms: vad.preRollMs,
    max_segment_sec: vad.maxSegmentSec,
    min_segment_sec: vad.minSegmentSec,
    merge_gap_sec: mergeGapSec,
  };
}

/**
 * Сериализация серверных настроек склейки диалоговых окон в snake_case
 * для отображения только-чтение на экране статуса мобильного клиента.
 */
export function buildClientDialogueWindowSettingsWirePayload(
  config?: Partial<SystemConfig> | null
): {
  enabled: boolean;
  max_window_min: number;
  max_window_chars: number;
  gap_split_sec: number;
  min_window_sec: number;
} {
  const win = getHallDialogueWindowSettings(config);
  return {
    enabled: win.enabled,
    max_window_min: win.maxWindowMin,
    max_window_chars: win.maxWindowChars,
    gap_split_sec: win.gapSplitSec,
    min_window_sec: win.minWindowSec,
  };
}
