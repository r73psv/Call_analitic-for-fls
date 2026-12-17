/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CallRecord, HallAudioSource, HallConsultationClass } from '../types.js';

export interface HallClassScaleMeta {
  code: HallConsultationClass;
  label: string;
  shortLabel: string;
  tone: 'neutral' | 'yellow' | 'green';
  badgeClass: string;
  dotClass: string;
  isEvaluable: boolean;
}

/**
 * Полная шкала классов зальных записей H-A…H-D:
 * - H-A, H-B — нейтральный серый (не оцениваются баллом)
 * - H-C — жёлтый (полноценная консультация, оценивается)
 * - H-D — зелёный (запись оформлена в зале, лучший класс)
 */
export const HALL_CLASS_SCALE_META: Record<HallConsultationClass, HallClassScaleMeta> = {
  'H-A': {
    code: 'H-A',
    label: 'Пустая запись / разговор не состоялся',
    shortLabel: 'Пустая запись',
    tone: 'neutral',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
    dotClass: 'bg-slate-400',
    isEvaluable: false,
  },
  'H-B': {
    code: 'H-B',
    label: 'Фрагмент / частичный контакт',
    shortLabel: 'Фрагмент',
    tone: 'neutral',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
    dotClass: 'bg-slate-500',
    isEvaluable: false,
  },
  'H-C': {
    code: 'H-C',
    label: 'Полноценная консультация',
    shortLabel: 'Консультация',
    tone: 'yellow',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-300',
    dotClass: 'bg-amber-500',
    isEvaluable: true,
  },
  'H-D': {
    code: 'H-D',
    label: 'Запись оформлена в зале',
    shortLabel: 'Запись в зале',
    tone: 'green',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-300',
    dotClass: 'bg-emerald-500',
    isEvaluable: true,
  },
};

export function getHallClassMeta(hallClass?: HallConsultationClass | null): HallClassScaleMeta | null {
  if (!hallClass) return null;
  return HALL_CLASS_SCALE_META[hallClass] || null;
}

export function getHallSourceLabel(hallSource?: HallAudioSource | string): string {
  switch (hallSource) {
    case 'petlichka':
      return 'Петличка';
    case 'pc_recorder':
      return 'ПК-рекордер';
    case 'dictaphone':
    default:
      return 'Диктофон';
  }
}

export function getHallRoleSourceLabel(roleSource?: string): string {
  switch (roleSource) {
    case 'channels':
      return 'каналы L/R (channels)';
    case 'device':
      return 'устройства rx1/rx2 (device)';
    case 'mixed':
    case 'diarization':
    default:
      return 'моно-микс (диаризация)';
  }
}

export function formatFileSizeHuman(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

/**
 * Парсит таймкод вида `[00:12:34]`, `00:12:34`, `[12:34]` в секунды от начала записи.
 */
export function parseTimecodeToSeconds(rawTimecode: string): number | null {
  if (!rawTimecode || typeof rawTimecode !== 'string') return null;
  const cleaned = rawTimecode.trim().replace(/^\[|\]$/g, '');
  const parts = cleaned.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return null;
}

/**
 * Вычисляет локальное время суток салона (`HH:MM`) для реплики по времени старта записи (`started_at`)
 * и смещению реплики в секундах (для подсказки на ховере рядом с таймкодом: `[00:12:34] · 09:27`).
 */
export function formatHallUtteranceWallClock(
  startedAtIso: string | undefined,
  offsetSeconds: number | null | undefined,
  timeZone: string = 'Europe/Samara'
): string | null {
  if (!startedAtIso || typeof offsetSeconds !== 'number' || !Number.isFinite(offsetSeconds) || offsetSeconds < 0) {
    return null;
  }
  const baseMs = new Date(startedAtIso).getTime();
  if (!Number.isFinite(baseMs)) return null;
  const targetDate = new Date(baseMs + Math.round(offsetSeconds) * 1000);
  try {
    const formatter = new Intl.DateTimeFormat('ru-RU', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const formatted = formatter.format(targetDate);
    // Intl can occasionally return 24:xx in some locales
    return formatted.startsWith('24:') ? `00:${formatted.slice(3)}` : formatted;
  } catch {
    const shifted = new Date(targetDate.getTime() + 4 * 3600 * 1000);
    const hh = String(shifted.getUTCHours()).padStart(2, '0');
    const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }
}

/**
 * Определяет технические маркеры нерасшифрованных сегментов в стенограмме зальной записи:
 * «[сегмент N не расшифрован]», «сегмент N не расшифрован», «[00:20:00] [сегмент 2 не расшифрован ...]».
 */
export function isHallUnrecognizedSegmentLine(line: string): boolean {
  if (!line || typeof line !== 'string') return false;
  return /сегмент\s+\d+\s+не\s+расшифрован/i.test(line);
}

/**
 * Форматирует строку о регламенте хранения по 152-ФЗ строго на основании переданных
 * констант/настроек TTL (без захардкоженных чисел в компонентах UI).
 */
export function formatTtlReglamentNotice(ttl?: {
  audioDays?: number;
  transcriptDays?: number;
  fullDeleteDays?: number;
}): string {
  const audioDays =
    typeof ttl?.audioDays === 'number' && Number.isFinite(ttl.audioDays) && ttl.audioDays > 0
      ? Math.round(ttl.audioDays)
      : 30;
  const transcriptDays =
    typeof ttl?.transcriptDays === 'number' && Number.isFinite(ttl.transcriptDays) && ttl.transcriptDays > 0
      ? Math.round(ttl.transcriptDays)
      : 90;
  const fullDeleteDays =
    typeof ttl?.fullDeleteDays === 'number' && Number.isFinite(ttl.fullDeleteDays) && ttl.fullDeleteDays > 0
      ? Math.round(ttl.fullDeleteDays)
      : 1095;

  const formatDaysRu = (n: number): string => {
    const mod100 = n % 100;
    const mod10 = n % 10;
    if (mod100 >= 11 && mod100 <= 14) return `${n} дней`;
    if (mod10 === 1) return `${n} день`;
    if (mod10 >= 2 && mod10 <= 4) return `${n} дня`;
    return `${n} дней`;
  };

  let fullDeleteStr: string;
  if (fullDeleteDays >= 365 && fullDeleteDays % 365 === 0) {
    const years = Math.round(fullDeleteDays / 365);
    const mod100 = years % 100;
    const mod10 = years % 10;
    const yearWord =
      mod100 >= 11 && mod100 <= 14
        ? 'лет'
        : mod10 === 1
          ? 'год'
          : mod10 >= 2 && mod10 <= 4
            ? 'года'
            : 'лет';
    fullDeleteStr = `${years} ${yearWord}`;
  } else {
    fullDeleteStr = formatDaysRu(fullDeleteDays);
  }

  return `Аудио удаляется через ${formatDaysRu(audioDays)}, стенограмма — через ${formatDaysRu(transcriptDays)}, полная очистка — через ${fullDeleteStr}`;
}

export type CallListSortMode = 'date_desc' | 'date_asc' | 'score_asc' | 'score_desc' | 'problematic';

/**
 * Сортировка списка звонков и зальных записей:
 * - По умолчанию — по времени (новые сверху), одинаково для телефона и зала.
 * - Пустые зальные записи H-A (и неоцениваемые H-B без балла) НИКОГДА не поднимаются
 *   наверх в сортировке «проблемные / низкий балл» — они всегда идут после оценённых записей.
 */
export function sortCallsPreservingHallClassRules(
  calls: CallRecord[],
  sortMode: CallListSortMode = 'date_desc'
): CallRecord[] {
  const list = [...(calls || [])];

  const getTimestampMs = (c: CallRecord): number => {
    const raw = c.started_at || c.timestamp;
    const ms = raw ? new Date(raw).getTime() : 0;
    return Number.isFinite(ms) ? ms : 0;
  };

  const isNonEvaluatedEmptyHall = (c: CallRecord): boolean => {
    if (c.source !== 'hall') return false;
    if (c.status === 'no_speech') return true;
    const cls = c.hall_consultation?.hall_class;
    return cls === 'H-A' || (cls === 'H-B' && c.operator_score === null);
  };

  if (sortMode === 'date_asc') {
    return list.sort((a, b) => getTimestampMs(a) - getTimestampMs(b));
  }

  if (sortMode === 'score_asc' || sortMode === 'problematic') {
    return list.sort((a, b) => {
      const aEmptyHall = isNonEvaluatedEmptyHall(a);
      const bEmptyHall = isNonEvaluatedEmptyHall(b);
      if (aEmptyHall !== bEmptyHall) return aEmptyHall ? 1 : -1;

      const aScore = typeof a.operator_score === 'number' ? a.operator_score : null;
      const bScore = typeof b.operator_score === 'number' ? b.operator_score : null;
      if (aScore !== null && bScore !== null) {
        if (aScore !== bScore) return aScore - bScore;
      } else if (aScore !== null || bScore !== null) {
        return aScore !== null ? -1 : 1;
      }
      return getTimestampMs(b) - getTimestampMs(a);
    });
  }

  if (sortMode === 'score_desc') {
    return list.sort((a, b) => {
      const aEmptyHall = isNonEvaluatedEmptyHall(a);
      const bEmptyHall = isNonEvaluatedEmptyHall(b);
      if (aEmptyHall !== bEmptyHall) return aEmptyHall ? 1 : -1;

      const aScore = typeof a.operator_score === 'number' ? a.operator_score : null;
      const bScore = typeof b.operator_score === 'number' ? b.operator_score : null;
      if (aScore !== null && bScore !== null) {
        if (aScore !== bScore) return bScore - aScore;
      } else if (aScore !== null || bScore !== null) {
        return aScore !== null ? -1 : 1;
      }
      return getTimestampMs(b) - getTimestampMs(a);
    });
  }

  return list.sort((a, b) => getTimestampMs(b) - getTimestampMs(a));
}
