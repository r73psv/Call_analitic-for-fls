/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type {
  HallPendingDialogueWindow,
  HallPendingWindowSegment,
} from '../types.js';
import type { HallUnsortedDbSlice } from './hallUnsortedManager.js';
import {
  HALL_ESTIMATED_SPEECH_CHARS_PER_SEC,
  type HallDialogueWindowSettings,
} from './hallVadWindowConfig.js';

export const CANONICAL_HALL_SAMPLE_RATE = 16000;
export const CANONICAL_HALL_CHANNELS = 1;
export const CANONICAL_HALL_BITS_PER_SAMPLE = 16;
export const CANONICAL_HALL_BYTES_PER_SAMPLE = 2;
export const CANONICAL_HALL_BYTE_RATE =
  CANONICAL_HALL_SAMPLE_RATE * CANONICAL_HALL_CHANNELS * CANONICAL_HALL_BYTES_PER_SAMPLE;

/**
 * Максимальная вставка тишины между склеенными сегментами одного диалогового окна.
 * Сохраняет естественную паузу между репликами для ASR/диаризации, не раздувая биллинг STT.
 */
export const DEFAULT_STITCH_MAX_GAP_SPACER_SEC = 1.5;
export const DEFAULT_STITCH_MIN_GAP_SPACER_SEC = 0.4;

export interface ParsedWavPcmChunk {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  pcmData: Buffer;
  durationSec: number;
}

/**
 * Безопасный разбор RIFF/WAVE буфера без внешних процессов (поддерживает произвольный порядок чанков).
 */
export function extractPcmFromWavBuffer(wavBuffer: Buffer): ParsedWavPcmChunk | null {
  if (!wavBuffer || wavBuffer.length < 44) return null;
  if (
    wavBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    wavBuffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return null;
  }

  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let pcmData: Buffer | null = null;

  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;

    if (chunkId === 'fmt ' && payloadStart + 16 <= wavBuffer.length) {
      audioFormat = wavBuffer.readUInt16LE(payloadStart);
      channels = wavBuffer.readUInt16LE(payloadStart + 2);
      sampleRate = wavBuffer.readUInt32LE(payloadStart + 4);
      bitsPerSample = wavBuffer.readUInt16LE(payloadStart + 14);
    } else if (chunkId === 'data') {
      const available = Math.max(0, wavBuffer.length - payloadStart);
      const effectiveSize = chunkSize > 0 && chunkSize <= available ? chunkSize : available;
      // Выравниваем по размеру кадра (для 16-bit mono — кратно 2 байтам)
      const alignedSize = effectiveSize - (effectiveSize % 2);
      pcmData = wavBuffer.subarray(payloadStart, payloadStart + alignedSize);
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    const step = 8 + paddedSize;
    if (step <= 8 || offset + step > wavBuffer.length + 1) break;
    offset += step;
  }

  if (
    audioFormat !== 1 ||
    !pcmData ||
    channels <= 0 ||
    sampleRate <= 0 ||
    bitsPerSample <= 0
  ) {
    return null;
  }

  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const durationSec = byteRate > 0 ? pcmData.length / byteRate : 0;

  return {
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    pcmData,
    durationSec,
  };
}

/**
 * Упаковывает сырой PCM16 буфер в канонический 44-байтный RIFF/WAVE.
 */
export function buildCanonicalPcm16Wav(
  pcmData: Buffer,
  sampleRate: number = CANONICAL_HALL_SAMPLE_RATE,
  channels: number = CANONICAL_HALL_CHANNELS
): Buffer {
  const bitsPerSample = CANONICAL_HALL_BITS_PER_SAMPLE;
  const blockAlign = channels * (bitsPerSample / 8);
  const alignedLength = pcmData.length - (pcmData.length % blockAlign);
  const payload = alignedLength === pcmData.length ? pcmData : pcmData.subarray(0, alignedLength);
  const byteRate = sampleRate * blockAlign;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + payload.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(payload.length, 40);

  return Buffer.concat([header, payload]);
}

export interface StitchableWavSegmentInput {
  startedAtIso: string;
  endedAtIso: string;
  wavBuffer: Buffer;
}

export interface StitchedDialogueWavResult {
  wavBuffer: Buffer;
  durationSec: number;
  segmentCount: number;
  insertedSilenceSec: number;
  sampleRate: number;
  channels: number;
}

/**
 * Склеивает нормализованные 16 kHz mono WAV сегменты одного диалогового окна
 * в единый валидный WAV-файл в хронологическом порядке.
 * Если сегмент один — возвращает его как есть (валидируя заголовок).
 */
export function stitchNormalizedMono16kWavBuffers(
  inputs: StitchableWavSegmentInput[],
  options?: {
    minGapSpacerSec?: number;
    maxGapSpacerSec?: number;
  }
): StitchedDialogueWavResult {
  if (!inputs || inputs.length === 0) {
    throw new Error('Невозможно склеить пустое диалоговое окно.');
  }

  const sorted = [...inputs].sort(
    (a, b) => Date.parse(a.startedAtIso) - Date.parse(b.startedAtIso)
  );

  if (sorted.length === 1) {
    const parsed = extractPcmFromWavBuffer(sorted[0].wavBuffer);
    if (!parsed) {
      throw new Error('Нормализованный WAV-сегмент имеет некорректный заголовок PCM.');
    }
    return {
      wavBuffer: sorted[0].wavBuffer,
      durationSec: parsed.durationSec,
      segmentCount: 1,
      insertedSilenceSec: 0,
      sampleRate: parsed.sampleRate,
      channels: parsed.channels,
    };
  }

  const minSpacerSec = options?.minGapSpacerSec ?? DEFAULT_STITCH_MIN_GAP_SPACER_SEC;
  const maxSpacerSec = options?.maxGapSpacerSec ?? DEFAULT_STITCH_MAX_GAP_SPACER_SEC;

  const chunks: Buffer[] = [];
  let targetSampleRate = CANONICAL_HALL_SAMPLE_RATE;
  let targetChannels = CANONICAL_HALL_CHANNELS;
  let totalInsertedSilenceSec = 0;
  let prevEndedMs: number | null = null;

  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    const parsed = extractPcmFromWavBuffer(item.wavBuffer);
    if (!parsed) {
      throw new Error(`Сегмент #${i + 1} (${item.startedAtIso}) не является валидным PCM WAV.`);
    }
    if (i === 0) {
      targetSampleRate = parsed.sampleRate;
      targetChannels = parsed.channels;
    } else if (
      parsed.sampleRate !== targetSampleRate ||
      parsed.channels !== targetChannels ||
      parsed.bitsPerSample !== CANONICAL_HALL_BITS_PER_SAMPLE
    ) {
      throw new Error(
        `Несовместимые параметры WAV при склейке окна: ожидалось ${targetSampleRate}Hz/${targetChannels}ch/16bit, получено ${parsed.sampleRate}Hz/${parsed.channels}ch/${parsed.bitsPerSample}bit.`
      );
    }

    const startMs = Date.parse(item.startedAtIso);
    const endMs = Date.parse(item.endedAtIso);

    if (prevEndedMs !== null && Number.isFinite(startMs) && Number.isFinite(prevEndedMs)) {
      const gapSec = (startMs - prevEndedMs) / 1000;
      if (gapSec >= minSpacerSec && maxSpacerSec > 0) {
        const spacerSec = Math.min(gapSec, maxSpacerSec);
        const spacerSamples = Math.round(spacerSec * targetSampleRate);
        const spacerBytes = spacerSamples * targetChannels * CANONICAL_HALL_BYTES_PER_SAMPLE;
        if (spacerBytes > 0) {
          chunks.push(Buffer.alloc(spacerBytes)); // 0x0000 = тишина PCM16
          totalInsertedSilenceSec += spacerSamples / targetSampleRate;
        }
      }
    }

    chunks.push(parsed.pcmData);
    prevEndedMs = Number.isFinite(endMs)
      ? endMs
      : Number.isFinite(startMs)
      ? startMs + Math.round(parsed.durationSec * 1000)
      : prevEndedMs;
  }

  const combinedPcm = Buffer.concat(chunks);
  const wavBuffer = buildCanonicalPcm16Wav(combinedPcm, targetSampleRate, targetChannels);
  const byteRate = targetSampleRate * targetChannels * CANONICAL_HALL_BYTES_PER_SAMPLE;
  const durationSec = byteRate > 0 ? combinedPcm.length / byteRate : 0;

  return {
    wavBuffer,
    durationSec,
    segmentCount: sorted.length,
    insertedSilenceSec: Number(totalInsertedSilenceSec.toFixed(3)),
    sampleRate: targetSampleRate,
    channels: targetChannels,
  };
}

export function estimateDialogueWindowChars(totalSpeechSec: number): number {
  if (!Number.isFinite(totalSpeechSec) || totalSpeechSec <= 0) return 0;
  return Math.round(totalSpeechSec * HALL_ESTIMATED_SPEECH_CHARS_PER_SEC);
}

export function computeWindowSpanSeconds(window: HallPendingDialogueWindow): number {
  const firstMs = Date.parse(window.first_started_at);
  const lastMs = Date.parse(window.last_ended_at);
  if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs)) {
    return window.total_speech_sec;
  }
  return Math.max(window.total_speech_sec, Math.max(0, (lastMs - firstMs) / 1000));
}

function createPendingWindowFromSegment(
  segment: HallPendingWindowSegment
): HallPendingDialogueWindow {
  return {
    window_id: `hdw_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
    hall_id: segment.hall_id,
    source_id: segment.source_id,
    hall_source: segment.hall_source,
    source_kind: segment.source_kind,
    first_started_at: segment.started_at,
    last_ended_at: segment.ended_at,
    last_received_at: segment.received_at,
    total_speech_sec: Math.max(0, segment.duration_sec),
    segments: [segment],
  };
}

/**
 * Добавляет нормализованный и заархивированный сегмент в буфер открытого диалогового окна
 * источника `(hall_id, source_id)`.
 *
 * Возвращает список окон, которые необходимо немедленно закрыть и передать на ASR
 * (если новый сегмент отделился большой паузой тишины >= gapSplitSec либо превысил лимит
 * длительности maxWindowMin или символьного бюджета maxWindowChars).
 */
export function appendSegmentToPendingDialogueWindow(
  db: HallUnsortedDbSlice,
  segment: HallPendingWindowSegment,
  settings: HallDialogueWindowSettings
): {
  closedWindows: HallPendingDialogueWindow[];
  activeWindow: HallPendingDialogueWindow;
} {
  if (!Array.isArray(db.hallPendingDialogueWindows)) {
    db.hallPendingDialogueWindows = [];
  }

  const closedWindows: HallPendingDialogueWindow[] = [];
  const existingIdx = db.hallPendingDialogueWindows.findIndex(
    (w) => w.hall_id === segment.hall_id && w.source_id === segment.source_id
  );

  if (existingIdx === -1) {
    const created = createPendingWindowFromSegment(segment);
    db.hallPendingDialogueWindows.push(created);
    return { closedWindows, activeWindow: created };
  }

  const current = db.hallPendingDialogueWindows[existingIdx];

  // Защита от повторного добавления того же segment_id
  if (current.segments.some((s) => s.segment_id === segment.segment_id)) {
    return { closedWindows, activeWindow: current };
  }

  const maxWindowSec = settings.maxWindowMin * 60;
  const currentFirstMs = Date.parse(current.first_started_at);
  const currentLastMs = Date.parse(current.last_ended_at);
  const segStartMs = Date.parse(segment.started_at);
  const segEndMs = Date.parse(segment.ended_at);

  const gapSec =
    Number.isFinite(segStartMs) && Number.isFinite(currentLastMs)
      ? (segStartMs - currentLastMs) / 1000
      : 0;

  const isSignificantlyOlderOutOfOrder =
    Number.isFinite(segStartMs) &&
    Number.isFinite(currentFirstMs) &&
    segStartMs < currentFirstMs - settings.gapSplitSec * 1000;

  const candidateFirstMs =
    Number.isFinite(segStartMs) && Number.isFinite(currentFirstMs)
      ? Math.min(currentFirstMs, segStartMs)
      : currentFirstMs;
  const candidateLastMs =
    Number.isFinite(segEndMs) && Number.isFinite(currentLastMs)
      ? Math.max(currentLastMs, segEndMs)
      : currentLastMs;

  const candidateSpanSec =
    Number.isFinite(candidateFirstMs) && Number.isFinite(candidateLastMs)
      ? Math.max(0, (candidateLastMs - candidateFirstMs) / 1000)
      : current.total_speech_sec + segment.duration_sec;

  const candidateSpeechSec = current.total_speech_sec + Math.max(0, segment.duration_sec);
  const candidateChars = estimateDialogueWindowChars(candidateSpeechSec);

  const shouldSplitBeforeSegment =
    gapSec >= settings.gapSplitSec ||
    isSignificantlyOlderOutOfOrder ||
    candidateSpanSec > maxWindowSec ||
    candidateChars > settings.maxWindowChars;

  if (shouldSplitBeforeSegment) {
    closedWindows.push(current);
    const nextWindow = createPendingWindowFromSegment(segment);
    db.hallPendingDialogueWindows[existingIdx] = nextWindow;
    return { closedWindows, activeWindow: nextWindow };
  }

  // Добавляем сегмент в текущее диалоговое окно и поддерживаем хронологический порядок
  current.segments.push(segment);
  current.segments.sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
  current.first_started_at = current.segments[0].started_at;
  current.last_ended_at = current.segments.reduce((latest, item) => {
    return Date.parse(item.ended_at) > Date.parse(latest) ? item.ended_at : latest;
  }, current.segments[0].ended_at);
  current.last_received_at = segment.received_at;
  current.total_speech_sec = Number(
    current.segments.reduce((acc, s) => acc + Math.max(0, s.duration_sec), 0).toFixed(3)
  );

  return { closedWindows, activeWindow: current };
}

/**
 * Извлекает из `db.hallPendingDialogueWindows` все окна, готовые к отправке в ASR:
 * - прошла пауза тишины `>= gapSplitSec` после окончания последнего сегмента;
 * - либо окно достигло предела длительности `maxWindowMin` или символьного бюджета `maxWindowChars`;
 * - либо запрошен принудительный сброс `forceFlushAll`.
 */
export function popReadyPendingDialogueWindows(
  db: HallUnsortedDbSlice,
  nowMs: number,
  settings: HallDialogueWindowSettings,
  options?: { forceFlushAll?: boolean }
): HallPendingDialogueWindow[] {
  if (!Array.isArray(db.hallPendingDialogueWindows) || db.hallPendingDialogueWindows.length === 0) {
    return [];
  }

  const maxWindowSec = settings.maxWindowMin * 60;
  const ready: HallPendingDialogueWindow[] = [];
  const remaining: HallPendingDialogueWindow[] = [];

  for (const win of db.hallPendingDialogueWindows) {
    if (!win.segments || win.segments.length === 0) {
      continue;
    }

    const lastEndMs = Date.parse(win.last_ended_at);
    const idleSec = Number.isFinite(lastEndMs) ? (nowMs - lastEndMs) / 1000 : settings.gapSplitSec;
    const spanSec = computeWindowSpanSeconds(win);
    const estimatedChars = estimateDialogueWindowChars(win.total_speech_sec);

    const isReady =
      Boolean(options?.forceFlushAll) ||
      idleSec >= settings.gapSplitSec ||
      spanSec >= maxWindowSec ||
      estimatedChars >= settings.maxWindowChars;

    if (isReady) {
      ready.push(win);
    } else {
      remaining.push(win);
    }
  }

  db.hallPendingDialogueWindows = remaining;
  return ready;
}

/**
 * Формирует читаемое каноническое имя файла для склеенного диалогового окна.
 */
export function buildDialogueWindowFilename(window: HallPendingDialogueWindow): string {
  const dt = new Date(window.first_started_at);
  const hh = Number.isFinite(dt.getTime()) ? String(dt.getUTCHours()).padStart(2, '0') : '00';
  const mm = Number.isFinite(dt.getTime()) ? String(dt.getUTCMinutes()).padStart(2, '0') : '00';
  const ss = Number.isFinite(dt.getTime()) ? String(dt.getUTCSeconds()).padStart(2, '0') : '00';
  const safeHall = window.hall_id.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeSource = window.source_id.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `dialogue_${safeHall}_${safeSource}_${hh}${mm}${ss}_${window.segments.length}seg.wav`;
}
