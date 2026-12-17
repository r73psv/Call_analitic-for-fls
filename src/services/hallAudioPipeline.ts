/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { HallAudioCoverageReport, HallAudioSource, LogEntry, SttProvider } from '../types.js';
import { hasSoftSubstringCoverage } from './callVerifier.js';
import {
  getHallRuntimeLimits,
  HALL_DEFAULT_SEGMENT_OVERLAP,
  HALL_DEFAULT_SEGMENT_SECONDS,
  HALL_NO_SPEECH_TRANSCRIPT,
  HALL_SEGMENTATION_THRESHOLD_SECONDS,
  isAsrNoSpeechMessage,
} from './hallAudioIngestion.js';
import type { TimedUtterance } from './speechkit.js';
import {
  computeHallAudioCoverage,
  fixDuplicatedTranscript,
  refineTranscriptRoles,
} from './transcriptUtils.js';
import { transcribeAudio, TranscriptionResult } from './transcriptionService.js';

export type HallChannelTag = 'L' | 'R' | 'mono';

export interface HallConvertedAudio {
  wavBuffer: Buffer;
  channels: number;
  sourceChannels?: number;
  durationSeconds: number;
}

export interface HallStereoSplitChannels {
  leftWav: Buffer;
  rightWav: Buffer;
  leftDurationSeconds: number;
  rightDurationSeconds: number;
}

export interface HallSegmentPlan {
  segmentIndex: number;
  startOffsetSec: number;
  durationSec: number;
}

export interface HallSegmentedTrackChunk extends HallSegmentPlan {
  buffer: Buffer;
}

export interface HallSegmentTranscriptInput {
  segmentIndex: number;
  startOffsetSec: number;
  durationSec: number;
  channel: HallChannelTag;
  text?: string;
  utterances?: TimedUtterance[];
  failed?: boolean;
  error?: string;
}

export interface HallFailedSegmentInfo {
  segmentIndex: number;
  channel: HallChannelTag;
  startSec: number;
  endSec: number;
  error?: string;
}

export interface HallStitchedUtterance {
  channel: HallChannelTag;
  speaker?: 'Менеджер' | 'Гость';
  globalStartSec: number;
  timecode: string;
  text: string;
  isFailedMarker?: boolean;
  segmentIndex: number;
  seq: number;
}

export interface HallPipelineResult {
  transcript: string;
  roleSource: 'channels' | 'diarization' | 'device' | 'mixed';
  engine: string;
  attemptedProvider: SttProvider;
  channelsDetected: number;
  sttChannelsCount: number;
  sourceDurationSeconds: number;
  sttBilledSeconds: number;
  sttBilledHours: number;
  segmentCount: number;
  succeededSegmentsCount: number;
  transcriptIncomplete: boolean;
  failedSegments: HallFailedSegmentInfo[];
  syncOffsetSec?: number;
  syncMethod?: 'control_marker' | 'start_minute' | 'single_track';
  missingPairTrack?: boolean;
  coverage?: HallAudioCoverageReport;
  lastError?: string;
  lastErrorStatus?: number;
  lastAsrFailReason?: string;
  lastFailedModel?: string;
  lastRequestId?: string;
  lastEndpointPath?: string;
  lastCatalogVerdict?: string;
  lastCatalogSummary?: string;
  noSpeechDetected?: boolean;
  tempDirCleaned: boolean;
}

export interface HallMonoSegmentTranscriberParams {
  buffer: Buffer;
  channel: HallChannelTag;
  segmentIndex: number;
  totalSegments: number;
  startOffsetSec: number;
  durationSec: number;
  skipRoleRefinement: boolean;
  callId?: string;
  sttProviderOverride?: SttProvider | string;
}

export type HallMonoSegmentTranscriber = (
  params: HallMonoSegmentTranscriberParams
) => Promise<TranscriptionResult>;

export interface HallPipelineDeps {
  convertAudio?: (
    audioBuffer: Buffer,
    tempDir: string,
    options?: { forceMono?: boolean }
  ) => HallConvertedAudio;
  splitStereoChannels?: (wavBuffer: Buffer, tempDir: string) => HallStereoSplitChannels;
  segmentMonoTrack?: (
    wavBuffer: Buffer,
    options: {
      segmentSeconds: number;
      overlapSeconds: number;
      thresholdSeconds: number;
      durationSecondsOverride?: number;
      tempDir: string;
    }
  ) => HallSegmentedTrackChunk[];
  transcribeMonoSegment?: HallMonoSegmentTranscriber;
  appendLog?: (
    type: LogEntry['type'],
    module: LogEntry['module'],
    message: string,
    details?: string
  ) => void;
  segmentSeconds?: number;
  overlapSeconds?: number;
  thresholdSeconds?: number;
  segmentMaxRetries?: number;
  retryDelayMs?: number;
}

function resolveTempSubdir(baseDir?: string, prefix: string = 'hall-pipe'): { dir: string; ownsDir: boolean } {
  if (baseDir) {
    const resolved = path.resolve(baseDir);
    fs.mkdirSync(resolved, { recursive: true });
    return { dir: resolved, ownsDir: false };
  }
  const rootTemp = path.join(process.cwd(), 'temp');
  fs.mkdirSync(rootTemp, { recursive: true });
  const dir = path.join(rootTemp, `${prefix}-${Date.now()}-${crypto.randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, ownsDir: true };
}

function cleanupTempDirSafe(dir: string): boolean {
  try {
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return !fs.existsSync(dir);
  } catch {
    return false;
  }
}

export function probeAudioMediaInfo(filePath: string): { channels: number; durationSeconds: number } {
  let channels = 1;
  let durationSeconds = 0;

  try {
    const chOut = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=channels',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 15000 }
    );
    const parsedChannels = parseInt(chOut.toString().trim(), 10);
    if (Number.isFinite(parsedChannels) && parsedChannels > 0) {
      channels = parsedChannels;
    }
  } catch {
    channels = 1;
  }

  try {
    const durOut = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 15000 }
    );
    const parsedDur = parseFloat(durOut.toString().trim());
    if (Number.isFinite(parsedDur) && parsedDur > 0) {
      durationSeconds = parsedDur;
    }
  } catch {
    durationSeconds = 0;
  }

  return { channels, durationSeconds };
}

/**
 * Конвертирует входной аудиофайл зала в WAV PCM 16 кГц:
 * - при `options?.forceMono === true` (диктофон, ПК-треки, неопознанный hall_source) принудительно сводит стерео в моно (`-ac 1`);
 * - при `options?.forceMono !== true` и числе каналов >= 2 (стерео-петличка) сохраняет стерео (`-ac 2`);
 * - при моно-источнике конвертирует в моно 16 кГц (`-ac 1`).
 */
export function convertHallAudioToWavPcm16k(
  audioBuffer: Buffer,
  parentTempDir?: string,
  options?: { forceMono?: boolean }
): HallConvertedAudio {
  const { dir, ownsDir } = resolveTempSubdir(parentTempDir, 'hall-conv');
  const workDir = ownsDir ? dir : path.join(dir, `conv-${crypto.randomUUID()}`);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const inPath = path.join(workDir, 'source.bin');
    const outPath = path.join(workDir, 'converted_16k.wav');
    fs.writeFileSync(inPath, audioBuffer);

    const info = probeAudioMediaInfo(inPath);
    const targetChannels = options?.forceMono ? 1 : info.channels >= 2 ? 2 : 1;

    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-i', inPath,
        '-vn',
        '-acodec', 'pcm_s16le',
        '-ar', '16000',
        '-ac', String(targetChannels),
        outPath,
      ],
      { timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    if (!fs.existsSync(outPath)) {
      throw new Error('ffmpeg не создал сконвертированный WAV 16кГц файл.');
    }

    const wavBuffer = fs.readFileSync(outPath);
    const outInfo = probeAudioMediaInfo(outPath);

    return {
      wavBuffer,
      channels: outInfo.channels || targetChannels,
      sourceChannels: info.channels,
      durationSeconds: outInfo.durationSeconds || info.durationSeconds,
    };
  } finally {
    if (ownsDir) {
      cleanupTempDirSafe(dir);
    } else {
      cleanupTempDirSafe(workDir);
    }
  }
}

/**
 * Разделяет двухканальный WAV (схема v2: L = Менеджер на одежде, R = Гость/капсюль у стойки)
 * через `ffmpeg channelsplit` на два независимых моно 16 кГц PCM WAV трека.
 */
export function splitHallStereoWavChannels(
  wavBuffer: Buffer,
  parentTempDir?: string
): HallStereoSplitChannels {
  const { dir, ownsDir } = resolveTempSubdir(parentTempDir, 'hall-split');
  const workDir = ownsDir ? dir : path.join(dir, `split-${crypto.randomUUID()}`);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const inPath = path.join(workDir, 'stereo.wav');
    const leftPath = path.join(workDir, 'channel_L.wav');
    const rightPath = path.join(workDir, 'channel_R.wav');
    fs.writeFileSync(inPath, wavBuffer);

    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-i', inPath,
        '-filter_complex', 'channelsplit=channel_layout=stereo[left][right]',
        '-map', '[left]',
        '-vn',
        '-acodec', 'pcm_s16le',
        '-ar', '16000',
        '-ac', '1',
        leftPath,
        '-map', '[right]',
        '-vn',
        '-acodec', 'pcm_s16le',
        '-ar', '16000',
        '-ac', '1',
        rightPath,
      ],
      { timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    if (!fs.existsSync(leftPath) || !fs.existsSync(rightPath)) {
      throw new Error('ffmpeg channelsplit не создал моно-треки L и R.');
    }

    const leftWav = fs.readFileSync(leftPath);
    const rightWav = fs.readFileSync(rightPath);
    if (leftWav.length <= 44 || rightWav.length <= 44) {
      throw new Error('Разделённые каналы L/R пусты.');
    }

    const leftInfo = probeAudioMediaInfo(leftPath);
    const rightInfo = probeAudioMediaInfo(rightPath);

    return {
      leftWav,
      rightWav,
      leftDurationSeconds: leftInfo.durationSeconds,
      rightDurationSeconds: rightInfo.durationSeconds,
    };
  } finally {
    if (ownsDir) {
      cleanupTempDirSafe(dir);
    } else {
      cleanupTempDirSafe(workDir);
    }
  }
}

/**
 * Рассчитывает окна нарезки аудио длиннее thresholdSeconds (по умолчанию 30 мин = 1800 с)
 * на сегменты HALL_SEGMENT_SECONDS (1200 с) с перекрытием HALL_SEGMENT_OVERLAP (30 с).
 */
export function planHallSegments(
  durationSeconds: number,
  options?: {
    segmentSeconds?: number;
    overlapSeconds?: number;
    thresholdSeconds?: number;
  }
): HallSegmentPlan[] {
  const segmentSeconds = Math.max(
    1,
    Math.floor(options?.segmentSeconds ?? HALL_DEFAULT_SEGMENT_SECONDS)
  );
  const overlapSeconds = Math.max(
    0,
    Math.min(Math.floor(options?.overlapSeconds ?? HALL_DEFAULT_SEGMENT_OVERLAP), segmentSeconds - 1)
  );
  const thresholdSeconds = Math.max(
    1,
    options?.thresholdSeconds ?? HALL_SEGMENTATION_THRESHOLD_SECONDS
  );

  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return [{ segmentIndex: 1, startOffsetSec: 0, durationSec: 0 }];
  }

  if (durationSeconds <= thresholdSeconds) {
    return [{ segmentIndex: 1, startOffsetSec: 0, durationSec: Number(durationSeconds.toFixed(3)) }];
  }

  const step = Math.max(1, segmentSeconds - overlapSeconds);
  const plans: HallSegmentPlan[] = [];
  let start = 0;
  let index = 1;

  while (start < durationSeconds - 0.05) {
    const remaining = durationSeconds - start;
    const segDur = Math.min(segmentSeconds, remaining);
    plans.push({
      segmentIndex: index,
      startOffsetSec: Number(start.toFixed(3)),
      durationSec: Number(segDur.toFixed(3)),
    });
    if (start + segDur >= durationSeconds - 0.05) {
      break;
    }
    start += step;
    index += 1;
  }

  return plans;
}

/**
 * Нарезает моно 16 кГц WAV трек на сегменты по окнам `planHallSegments` через ffmpeg.
 */
export function segmentHallMonoWavTrack(
  wavBuffer: Buffer,
  options?: {
    segmentSeconds?: number;
    overlapSeconds?: number;
    thresholdSeconds?: number;
    durationSecondsOverride?: number;
    tempDir?: string;
  }
): HallSegmentedTrackChunk[] {
  const { dir, ownsDir } = resolveTempSubdir(options?.tempDir, 'hall-seg');
  const workDir = ownsDir ? dir : path.join(dir, `seg-${crypto.randomUUID()}`);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const inPath = path.join(workDir, 'track.wav');
    fs.writeFileSync(inPath, wavBuffer);
    const info = probeAudioMediaInfo(inPath);
    const duration =
      typeof options?.durationSecondsOverride === 'number' && options.durationSecondsOverride > 0
        ? options.durationSecondsOverride
        : info.durationSeconds;

    const plans = planHallSegments(duration, options);
    if (plans.length <= 1) {
      return [
        {
          segmentIndex: 1,
          startOffsetSec: 0,
          durationSec: duration || plans[0]?.durationSec || 0,
          buffer: wavBuffer,
        },
      ];
    }

    const chunks: HallSegmentedTrackChunk[] = [];
    for (const plan of plans) {
      const segPath = path.join(workDir, `seg_${String(plan.segmentIndex).padStart(3, '0')}.wav`);
      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-ss', String(plan.startOffsetSec),
          '-t', String(plan.durationSec),
          '-i', inPath,
          '-vn',
          '-acodec', 'pcm_s16le',
          '-ar', '16000',
          '-ac', '1',
          segPath,
        ],
        { timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      if (!fs.existsSync(segPath)) {
        throw new Error(`ffmpeg не создал сегмент ${plan.segmentIndex}.`);
      }
      chunks.push({
        ...plan,
        buffer: fs.readFileSync(segPath),
      });
    }
    return chunks;
  } finally {
    if (ownsDir) {
      cleanupTempDirSafe(dir);
    } else {
      cleanupTempDirSafe(workDir);
    }
  }
}

export function formatHallGlobalTimecode(totalSeconds: number): string {
  const safeSec = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const hours = Math.floor(safeSec / 3600);
  const minutes = Math.floor((safeSec % 3600) / 60);
  const seconds = safeSec % 60;
  return `[${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}]`;
}

function parseLeadingTimecode(line: string): { localSeconds?: number; rest: string } {
  const match = line.trim().match(/^\[(\d{1,3}):(\d{2})(?::(\d{2}))?\]\s*(.*)$/);
  if (!match) {
    return { rest: line.trim() };
  }
  const p1 = Number(match[1]);
  const p2 = Number(match[2]);
  const p3 = match[3] !== undefined ? Number(match[3]) : undefined;
  const totalSec = p3 !== undefined ? p1 * 3600 + p2 * 60 + p3 : p1 * 60 + p2;
  return {
    localSeconds: totalSec,
    rest: (match[4] || '').trim(),
  };
}

function stripSpeakerPrefixForChannel(text: string): string {
  return text
    .replace(/^(?:Менеджер|Клиент|Администратор|Оператор|Автоинформатор|Гость|Неизвестный)\s*:\s*/i, '')
    .trim();
}

function normalizeForBoundaryOverlap(s: string): string {
  return (s || '')
    .replace(/\[\d{1,3}:\d{2}(?::\d{2})?\]\s*/g, ' ')
    .replace(/(?:^|\s)(?:менеджер|клиент|оператор|администратор|автоинформатор|сотрудник|гость)\s*:\s*/gi, ' ')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function expandSegmentToUtterances(
  seg: HallSegmentTranscriptInput,
  roleOverride?: 'Менеджер' | 'Гость'
): HallStitchedUtterance[] {
  if (seg.failed) {
    const channelHint =
      seg.channel === 'L'
        ? ' (канал L · Менеджер)'
        : seg.channel === 'R'
        ? ' (канал R · Гость)'
        : '';
    return [
      {
        channel: seg.channel,
        globalStartSec: seg.startOffsetSec,
        timecode: formatHallGlobalTimecode(seg.startOffsetSec),
        text: `сегмент ${seg.segmentIndex} не расшифрован${channelHint}`,
        isFailedMarker: true,
        segmentIndex: seg.segmentIndex,
        seq: 0,
      },
    ];
  }

  const out: HallStitchedUtterance[] = [];
  let seq = 0;

  if (Array.isArray(seg.utterances) && seg.utterances.length > 0) {
    for (const utt of seg.utterances) {
      const subLines = String(utt.text || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      for (const rawLine of subLines) {
        const parsedTc = parseLeadingTimecode(rawLine);
        const localSec =
          parsedTc.localSeconds !== undefined
            ? parsedTc.localSeconds
            : typeof utt.start === 'number' && Number.isFinite(utt.start)
            ? utt.start
            : 0;
        const cleanBody = roleOverride ? stripSpeakerPrefixForChannel(parsedTc.rest) : parsedTc.rest;
        if (!cleanBody) continue;
        const globalStartSec = seg.startOffsetSec + Math.max(0, localSec);
        out.push({
          channel: seg.channel,
          speaker: roleOverride,
          globalStartSec,
          timecode: formatHallGlobalTimecode(globalStartSec),
          text: cleanBody,
          segmentIndex: seg.segmentIndex,
          seq: seq++,
        });
      }
    }
    return out;
  }

  const rawLines = String(seg.text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  for (const rawLine of rawLines) {
    const parsedTc = parseLeadingTimecode(rawLine);
    const localSec = parsedTc.localSeconds ?? 0;
    const cleanBody = roleOverride ? stripSpeakerPrefixForChannel(parsedTc.rest) : parsedTc.rest;
    if (!cleanBody) continue;
    const globalStartSec = seg.startOffsetSec + Math.max(0, localSec);
    out.push({
      channel: seg.channel,
      speaker: roleOverride,
      globalStartSec,
      timecode: formatHallGlobalTimecode(globalStartSec),
      text: cleanBody,
      segmentIndex: seg.segmentIndex,
      seq: seq++,
    });
  }

  return out;
}

/**
 * Определяет число начальных реплик сегмента k+1, дублирующих хвост сегмента k в зоне перекрытия,
 * используя существующую функцию `hasSoftSubstringCoverage` из `src/services/callVerifier.ts`.
 * Если совпадение не найдено — возвращает 0 (склейка без удаления: «лишняя пауза не страшна»).
 */
export function findOverlapPrefixCount(
  prevSegmentUtterances: HallStitchedUtterance[],
  nextSegmentUtterances: HallStitchedUtterance[]
): number {
  const validPrev = prevSegmentUtterances.filter((u) => !u.isFailedMarker);
  const validNext = nextSegmentUtterances.filter((u) => !u.isFailedMarker);
  if (validPrev.length === 0 || validNext.length === 0) return 0;

  const tailSlice = validPrev.slice(-8);
  const normTail = normalizeForBoundaryOverlap(tailSlice.map((u) => u.text).join(' '));
  if (!normTail) return 0;

  const maxCheck = Math.min(8, nextSegmentUtterances.length);
  // Начинаем проверку только пока в начале nextSegment нет маркера сбоя
  let effectiveMax = 0;
  for (let i = 0; i < maxCheck; i++) {
    if (nextSegmentUtterances[i].isFailedMarker) break;
    effectiveMax += 1;
  }
  if (effectiveMax === 0) return 0;

  for (let len = effectiveMax; len >= 1; len--) {
    const candidateLines = nextSegmentUtterances.slice(0, len);
    const normHead = normalizeForBoundaryOverlap(candidateLines.map((u) => u.text).join(' '));
    if (!normHead) continue;
    const wordCount = normHead.split(' ').filter(Boolean).length;

    if (wordCount >= 6 && hasSoftSubstringCoverage(normTail, normHead, 0.7, 6)) {
      return len;
    }
    if (wordCount >= 3 && wordCount < 6 && hasSoftSubstringCoverage(normTail, normHead, 0.85, 3)) {
      return len;
    }
    if (len === 1 && wordCount > 0 && wordCount < 3) {
      const lastPrevNorm = normalizeForBoundaryOverlap(tailSlice[tailSlice.length - 1].text);
      if (lastPrevNorm && lastPrevNorm === normHead) {
        return 1;
      }
    }
  }

  return 0;
}

/**
 * Склеивает расшифровки сегментов одного канала (mono, L или R):
 * - пересчитывает глобальный таймкод (локальный + startOffsetSec);
 * - удаляет дублирование на границе перекрытия через `hasSoftSubstringCoverage`;
 * - сохраняет маркеры `сегмент N не расшифрован`.
 */
export function stitchHallSegmentTranscripts(
  segments: HallSegmentTranscriptInput[],
  options?: { speakerRole?: 'Менеджер' | 'Гость' }
): HallStitchedUtterance[] {
  const ordered = [...segments].sort((a, b) => a.segmentIndex - b.segmentIndex);
  const stitched: HallStitchedUtterance[] = [];
  let prevExpanded: HallStitchedUtterance[] = [];

  for (const seg of ordered) {
    const expanded = expandSegmentToUtterances(seg, options?.speakerRole);
    if (seg.failed) {
      stitched.push(...expanded);
      prevExpanded = [];
      continue;
    }

    const dropCount = findOverlapPrefixCount(prevExpanded, expanded);
    const kept = dropCount > 0 ? expanded.slice(dropCount) : expanded;
    stitched.push(...kept);
    if (expanded.length > 0) {
      prevExpanded = expanded;
    }
  }

  return stitched;
}

/**
 * Объединяет реплики двухканальной записи (L = Менеджер, R = Гость) в хронологическом порядке
 * по глобальному таймкоду, без вызова диаризации/восстановления ролей.
 */
export function mergeHallChannelUtterances(
  leftUtterances: HallStitchedUtterance[],
  rightUtterances: HallStitchedUtterance[]
): string {
  const tagged = [
    ...leftUtterances.map((u, idx) => ({ ...u, channelOrder: 0, channelIdx: idx })),
    ...rightUtterances.map((u, idx) => ({ ...u, channelOrder: 1, channelIdx: idx })),
  ];

  tagged.sort((a, b) => {
    if (a.globalStartSec !== b.globalStartSec) {
      return a.globalStartSec - b.globalStartSec;
    }
    if (a.channelOrder !== b.channelOrder) {
      return a.channelOrder - b.channelOrder;
    }
    return a.channelIdx - b.channelIdx;
  });

  return tagged
    .map((u) => {
      if (u.isFailedMarker) {
        return `${u.timecode} ${u.text}`;
      }
      const speaker = u.speaker || (u.channel === 'L' ? 'Менеджер' : 'Гость');
      return `${u.timecode} ${speaker}: ${u.text}`;
    })
    .join('\n');
}

function formatMonoStitchedTranscript(utterances: HallStitchedUtterance[]): string {
  // Разметка ролей применяется только к обычным репликам, маркеры сбоев и [HH:MM:SS] сохраняются.
  const lines: string[] = [];
  let batchToDiarize: HallStitchedUtterance[] = [];

  const flushBatch = () => {
    if (batchToDiarize.length === 0) return;
    const rawBlock = batchToDiarize.map((u) => `${u.timecode} ${u.text}`).join('\n');
    const diarized = refineTranscriptRoles(fixDuplicatedTranscript(rawBlock));
    if (diarized.trim()) {
      lines.push(...diarized.split('\n').map((l) => l.trim()).filter(Boolean));
    }
    batchToDiarize = [];
  };

  for (const u of utterances) {
    if (u.isFailedMarker) {
      flushBatch();
      lines.push(`${u.timecode} ${u.text}`);
    } else {
      batchToDiarize.push(u);
    }
  }
  flushBatch();

  return lines.join('\n');
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function isPermanentAuthOrConfigError(resultOrErr: { httpStatus?: number; error?: string; asrFailReason?: string }): boolean {
  const status = resultOrErr.httpStatus;
  if (status === 401 || status === 403 || status === 404) return true;
  if (resultOrErr.asrFailReason === 'service_unavailable' || resultOrErr.asrFailReason === 'model_not_found') {
    return true;
  }
  const msg = (resultOrErr.error || '').toLowerCase();
  return /не настроен|укажите api|unauthorized|forbidden|отсутствует/i.test(msg);
}

/**
 * Полный конвейер аудиообработки зальных записей:
 * 1) ffmpeg -> WAV PCM 16 кГц;
 * 2) channelsplit на L (Менеджер) и R (Гость), role_source: "channels", применяется СТРОГО при hall_source === "petlichka"
 *    и наличии >= 2 каналов; для dictaphone (и при отсутствии явного hall_source — страховка против ложного разделения)
 *    стерео принудительно сводится в моно (-ac 1) до транскрибации с role_source: "mixed" и биллингом ×1;
 * 3) нарезка записей > 30 мин на сегменты HALL_SEGMENT_SECONDS (1200 с) с перекрытием HALL_SEGMENT_OVERLAP (30 с);
 * 4) склейка через hasSoftSubstringCoverage + глобальные таймкоды [HH:MM:SS];
 * 5) отказоустойчивость сегментов («сегмент N не расшифрован» + transcript_incomplete = true);
 * 6) биллинг протранскрибированных каналов и обязательная очистка всех временных файлов.
 */
export async function transcribeHallAudioWithPipeline(params: {
  audioBuffer: Buffer;
  callId?: string;
  hallSource?: HallAudioSource;
  sttProviderOverride?: SttProvider | string;
  durationSecondsHint?: number;
  deps?: HallPipelineDeps;
}): Promise<HallPipelineResult> {
  const deps = params.deps || {};
  const limits = getHallRuntimeLimits();
  const segmentSeconds = deps.segmentSeconds ?? limits.segmentSeconds;
  const overlapSeconds = deps.overlapSeconds ?? limits.overlapSeconds;
  const thresholdSeconds = deps.thresholdSeconds ?? HALL_SEGMENTATION_THRESHOLD_SECONDS;
  const segmentMaxRetries = deps.segmentMaxRetries ?? 1;
  const retryDelayMs = deps.retryDelayMs ?? 1000;
  const appendLog = deps.appendLog;

  // Страховка: при отсутствии явного hall_source считаем запись диктофоном (моно-сведение),
  // а не петличкой — ложное разделение каналов опаснее недоразделения.
  const effectiveHallSource: HallAudioSource = params.hallSource || 'dictaphone';
  const allowStereoChannelSplit = effectiveHallSource === 'petlichka';

  const tempWorkDir = path.join(
    process.cwd(),
    'temp',
    `hall-pipe-${Date.now()}-${crypto.randomUUID()}`
  );
  fs.mkdirSync(tempWorkDir, { recursive: true });

  const defaultTranscribeSegment: HallMonoSegmentTranscriber = async (segParams) => {
    return transcribeAudio(
      segParams.buffer,
      'audio/wav',
      appendLog
        ? (type, msg) => appendLog(type, 'speechkit', msg)
        : undefined,
      segParams.sttProviderOverride,
      undefined,
      {
        callId: segParams.callId
          ? `${segParams.callId}-${segParams.channel}-seg${segParams.segmentIndex}`
          : undefined,
        isPreparedWav: true,
        emitIncidentSummary: false,
        skipRoleRefinement: segParams.skipRoleRefinement,
      }
    );
  };

  const transcribeSegmentFn = deps.transcribeMonoSegment || defaultTranscribeSegment;
  const convertFn =
    deps.convertAudio ||
    ((buf, dir, opts) => convertHallAudioToWavPcm16k(buf, dir, opts));
  const splitFn = deps.splitStereoChannels || ((buf, dir) => splitHallStereoWavChannels(buf, dir));
  const segmentFn =
    deps.segmentMonoTrack ||
    ((buf, opts) => segmentHallMonoWavTrack(buf, opts));

  let tempDirCleaned = false;
  let resultObj: HallPipelineResult | undefined;

  try {
    // 1. Конвертация в WAV PCM 16 кГц:
    // - только для hall_source === 'petlichka' сохраняем стерео (-ac 2) для channelsplit;
    // - для dictaphone и файлов без явного hall_source принудительно сводим стерео в моно (-ac 1).
    const converted = convertFn(params.audioBuffer, tempWorkDir, {
      forceMono: !allowStereoChannelSplit,
    });
    const sourceDurationSeconds =
      converted.durationSeconds > 0
        ? converted.durationSeconds
        : params.durationSecondsHint || 0;
    const originalChannels = converted.sourceChannels ?? converted.channels;
    const isStereoChannels = allowStereoChannelSplit && converted.channels >= 2;
    const wasStereoDownmixed = !allowStereoChannelSplit && originalChannels >= 2;
    const isPcRecorderMonoMix = effectiveHallSource === 'pc_recorder';
    const roleSource: 'channels' | 'diarization' | 'mixed' = isStereoChannels
      ? 'channels'
      : wasStereoDownmixed || isPcRecorderMonoMix
      ? 'mixed'
      : 'diarization';

    appendLog?.(
      'info',
      'hall',
      `[Hall Audio] Конвертация ${params.callId || 'file'} (hall_source=${effectiveHallSource}${params.hallSource ? '' : ', default=dictaphone'}) -> WAV PCM 16кГц: исходных каналов=${originalChannels}, рабочих каналов=${isStereoChannels ? 2 : 1} (режим=${roleSource}${wasStereoDownmixed ? ', стерео сведено в моно -ac 1' : ''}), длительность=${sourceDurationSeconds.toFixed(1)} сек.`
    );

    const runSegmentsSequentially = async (
      chunks: HallSegmentedTrackChunk[],
      channel: HallChannelTag,
      skipRoleRefinement: boolean
    ): Promise<{
      outputs: HallSegmentTranscriptInput[];
      succeeded: number;
      noSpeechCount: number;
      hardFailureCount: number;
      failed: HallFailedSegmentInfo[];
      engine: string;
      attemptedProvider: SttProvider;
      lastError?: string;
      lastErrorStatus?: number;
      lastAsrFailReason?: string;
      lastFailedModel?: string;
      lastRequestId?: string;
      lastEndpointPath?: string;
      lastCatalogVerdict?: string;
      lastCatalogSummary?: string;
    }> => {
      const outputs: HallSegmentTranscriptInput[] = [];
      const failed: HallFailedSegmentInfo[] = [];
      let succeeded = 0;
      let noSpeechCount = 0;
      let hardFailureCount = 0;
      let engine = 'none';
      let attemptedProvider: SttProvider = 'yandex_speechkit';
      let lastError: string | undefined;
      let lastErrorStatus: number | undefined;
      let lastAsrFailReason: string | undefined;
      let lastFailedModel: string | undefined;
      let lastRequestId: string | undefined;
      let lastEndpointPath: string | undefined;
      let lastCatalogVerdict: string | undefined;
      let lastCatalogSummary: string | undefined;

      for (const chunk of chunks) {
        let segResult: TranscriptionResult | null = null;
        let segError: string | undefined;
        let segNoSpeech = false;

        for (let attempt = 0; attempt <= segmentMaxRetries; attempt++) {
          try {
            const res = await transcribeSegmentFn({
              buffer: chunk.buffer,
              channel,
              segmentIndex: chunk.segmentIndex,
              totalSegments: chunks.length,
              startOffsetSec: chunk.startOffsetSec,
              durationSec: chunk.durationSec,
              skipRoleRefinement,
              callId: params.callId,
              sttProviderOverride: params.sttProviderOverride,
            });
            attemptedProvider = res.attemptedProvider;
            if (res.engine !== 'none') {
              engine = res.engine;
            }
            if (res.text && res.text.trim()) {
              segResult = res;
              break;
            }
            const isNoSpeechSeg =
              !res.httpStatus &&
              (!res.asrFailReason || res.asrFailReason === 'empty_audio') &&
              (!res.error || isAsrNoSpeechMessage(res.error));
            if (isNoSpeechSeg) {
              segNoSpeech = true;
              segError = res.error || HALL_NO_SPEECH_TRANSCRIPT;
              lastError = segError;
              lastAsrFailReason = res.asrFailReason || 'empty_audio';
              break;
            }
            const errText = res.error || 'Пустой результат распознавания сегмента';
            segError = errText;
            lastError = errText;
            lastErrorStatus = res.httpStatus;
            lastAsrFailReason = res.asrFailReason;
            lastFailedModel = res.failedModel;
            lastRequestId = res.requestId;
            lastEndpointPath = res.endpointPath;
            lastCatalogVerdict = res.catalogVerdict;
            lastCatalogSummary = res.catalogSummary;

            if (isPermanentAuthOrConfigError(res)) {
              break;
            }
          } catch (err: any) {
            segError = err?.message || String(err);
            lastError = segError;
            lastErrorStatus = typeof err?.status === 'number' ? err.status : undefined;
            lastAsrFailReason = typeof err?.asrFailReason === 'string' ? err.asrFailReason : undefined;
            if (isPermanentAuthOrConfigError({ httpStatus: lastErrorStatus, error: segError, asrFailReason: lastAsrFailReason })) {
              break;
            }
          }

          if (attempt < segmentMaxRetries) {
            await sleepMs(retryDelayMs);
          }
        }

        if (segResult && segResult.text.trim()) {
          succeeded += 1;
          outputs.push({
            segmentIndex: chunk.segmentIndex,
            startOffsetSec: chunk.startOffsetSec,
            durationSec: chunk.durationSec,
            channel,
            text: segResult.text,
            utterances: segResult.timedUtterances,
            failed: false,
          });
        } else if (segNoSpeech) {
          noSpeechCount += 1;
          outputs.push({
            segmentIndex: chunk.segmentIndex,
            startOffsetSec: chunk.startOffsetSec,
            durationSec: chunk.durationSec,
            channel,
            text: '',
            failed: false,
          });
        } else {
          hardFailureCount += 1;
          const reason = segError || 'Ошибка распознавания сегмента';
          failed.push({
            segmentIndex: chunk.segmentIndex,
            channel,
            startSec: Math.round(chunk.startOffsetSec),
            endSec: Math.round(chunk.startOffsetSec + chunk.durationSec),
            error: reason,
          });
          outputs.push({
            segmentIndex: chunk.segmentIndex,
            startOffsetSec: chunk.startOffsetSec,
            durationSec: chunk.durationSec,
            channel,
            failed: true,
            error: reason,
          });
          appendLog?.(
            'warning',
            'hall',
            `[Hall Pipeline] ${params.callId || 'hall'}: сегмент ${chunk.segmentIndex} (${channel}) не расшифрован: ${reason}. Конвейер продолжен.`
          );
        }
      }

      return {
        outputs,
        succeeded,
        noSpeechCount,
        hardFailureCount,
        failed,
        engine,
        attemptedProvider,
        lastError,
        lastErrorStatus,
        lastAsrFailReason,
        lastFailedModel,
        lastRequestId,
        lastEndpointPath,
        lastCatalogVerdict,
        lastCatalogSummary,
      };
    };

    if (isStereoChannels) {
      // Схема v2: channelsplit на L (Менеджер) и R (Гость), независимая сегментация, последовательная транскрибация
      const split = splitFn(converted.wavBuffer, tempWorkDir);
      const leftDur = split.leftDurationSeconds > 0 ? split.leftDurationSeconds : sourceDurationSeconds;
      const rightDur = split.rightDurationSeconds > 0 ? split.rightDurationSeconds : sourceDurationSeconds;

      const leftChunks = segmentFn(split.leftWav, {
        segmentSeconds,
        overlapSeconds,
        thresholdSeconds,
        durationSecondsOverride: leftDur,
        tempDir: tempWorkDir,
      });
      const rightChunks = segmentFn(split.rightWav, {
        segmentSeconds,
        overlapSeconds,
        thresholdSeconds,
        durationSecondsOverride: rightDur,
        tempDir: tempWorkDir,
      });

      // Строго последовательно через очередь ASR: сначала весь L, затем весь R
      const leftRun = await runSegmentsSequentially(leftChunks, 'L', true);
      const rightRun = await runSegmentsSequentially(rightChunks, 'R', true);

      const totalSucceeded = leftRun.succeeded + rightRun.succeeded;
      const allFailed = [...leftRun.failed, ...rightRun.failed];
      const totalSegments = leftChunks.length + rightChunks.length;
      const billedSeconds = Math.round(leftDur + rightDur);
      const billedHours = Number((billedSeconds / 3600).toFixed(4));

      if (totalSucceeded === 0) {
        const isPureNoSpeech =
          leftRun.noSpeechCount + rightRun.noSpeechCount > 0 &&
          leftRun.hardFailureCount + rightRun.hardFailureCount === 0;
        const resolvedEngine =
          isPureNoSpeech
            ? (leftRun.engine !== 'none' ? leftRun.engine : rightRun.engine)
            : 'none';
        if (isPureNoSpeech) {
          appendLog?.(
            'info',
            'hall',
            `[Hall Pipeline] ${params.callId || 'hall'}: разборчивая речь не обнаружена (тишина/фоновый звук), статус no_speech.`
          );
        }
        resultObj = {
          transcript: '',
          roleSource: 'channels',
          engine: resolvedEngine,
          attemptedProvider: rightRun.attemptedProvider || leftRun.attemptedProvider,
          channelsDetected: converted.channels,
          sttChannelsCount: 2,
          sourceDurationSeconds,
          sttBilledSeconds: billedSeconds,
          sttBilledHours: billedHours,
          segmentCount: leftChunks.length,
          succeededSegmentsCount: 0,
          transcriptIncomplete: !isPureNoSpeech,
          failedSegments: isPureNoSpeech ? [] : allFailed,
          noSpeechDetected: isPureNoSpeech,
          lastError: isPureNoSpeech
            ? HALL_NO_SPEECH_TRANSCRIPT
            : rightRun.lastError || leftRun.lastError || 'Не удалось расшифровать ни один сегмент записи.',
          lastErrorStatus: isPureNoSpeech ? undefined : (rightRun.lastErrorStatus ?? leftRun.lastErrorStatus),
          lastAsrFailReason: isPureNoSpeech ? 'empty_audio' : (rightRun.lastAsrFailReason || leftRun.lastAsrFailReason),
          lastFailedModel: rightRun.lastFailedModel || leftRun.lastFailedModel,
          lastRequestId: rightRun.lastRequestId || leftRun.lastRequestId,
          lastEndpointPath: rightRun.lastEndpointPath || leftRun.lastEndpointPath,
          lastCatalogVerdict: rightRun.lastCatalogVerdict || leftRun.lastCatalogVerdict,
          lastCatalogSummary: rightRun.lastCatalogSummary || leftRun.lastCatalogSummary,
          tempDirCleaned: false,
        };
        return resultObj;
      }

      const leftStitched = stitchHallSegmentTranscripts(leftRun.outputs, { speakerRole: 'Менеджер' });
      const rightStitched = stitchHallSegmentTranscripts(rightRun.outputs, { speakerRole: 'Гость' });
      const mergedTranscript = mergeHallChannelUtterances(leftStitched, rightStitched);
      const coverage = computeHallAudioCoverage({
        transcript: mergedTranscript,
        durationSeconds: sourceDurationSeconds,
        roleSource: 'channels',
        gapThresholdMinutes: limits.coverageGapMinutes,
      });

      appendLog?.(
        'info',
        'hall',
        `[Hall STT Billing] ${params.callId || 'hall'}: провайдер=${rightRun.engine !== 'none' ? rightRun.engine : leftRun.engine}, каналов=2 (channels: L=Менеджер, R=Гость), файл=${(sourceDurationSeconds / 3600).toFixed(2)}ч (${Math.round(sourceDurationSeconds)}с), тарифицировано в STT=${billedHours.toFixed(2)}ч (${billedSeconds}с), сегментов=${totalSegments}, сбоев=${allFailed.length}.`
      );
      if (coverage.hasAnyPauses || coverage.incompleteShiftCoverage) {
        appendLog?.(
          coverage.incompleteShiftCoverage ? 'warning' : 'info',
          'hall',
          `[Hall Coverage] ${params.callId || 'hall'}: покрытие=${coverage.coveragePct}% (${(coverage.coveredSeconds / 3600).toFixed(1)}ч из ${(coverage.expectedDurationSeconds / 3600).toFixed(1)}ч), пауз общих=${coverage.pauses.length}, канал Менеджер=${coverage.channels?.manager.pauses.length ?? 0}, канал Гость=${coverage.channels?.guest.pauses.length ?? 0}${coverage.incompleteShiftCoverage ? ' [неполное покрытие смены]' : ''}.`
        );
      }

      resultObj = {
        transcript: mergedTranscript,
        roleSource: 'channels',
        engine: leftRun.engine !== 'none' ? leftRun.engine : rightRun.engine,
        attemptedProvider: leftRun.attemptedProvider,
        channelsDetected: converted.channels,
        sttChannelsCount: 2,
        sourceDurationSeconds,
        sttBilledSeconds: billedSeconds,
        sttBilledHours: billedHours,
        segmentCount: Math.max(leftChunks.length, rightChunks.length),
        succeededSegmentsCount: totalSucceeded,
        transcriptIncomplete: allFailed.length > 0,
        failedSegments: allFailed,
        coverage,
        lastError: allFailed.length > 0 ? (rightRun.lastError || leftRun.lastError) : undefined,
        tempDirCleaned: false,
      };
      return resultObj;
    }

    // Моно-режим: сегментация непрерывной записи + склейка + диаризация
    const monoChunks = segmentFn(converted.wavBuffer, {
      segmentSeconds,
      overlapSeconds,
      thresholdSeconds,
      durationSecondsOverride: sourceDurationSeconds,
      tempDir: tempWorkDir,
    });

    const monoRun = await runSegmentsSequentially(monoChunks, 'mono', true);
    const billedSeconds = Math.round(sourceDurationSeconds);
    const billedHours = Number((billedSeconds / 3600).toFixed(4));

    if (monoRun.succeeded === 0) {
      const isPureNoSpeech = monoRun.noSpeechCount > 0 && monoRun.hardFailureCount === 0;
      if (isPureNoSpeech) {
        appendLog?.(
          'info',
          'hall',
          `[Hall Pipeline] ${params.callId || 'hall'}: разборчивая речь не обнаружена (тишина/фоновый звук), статус no_speech.`
        );
      }
      resultObj = {
        transcript: '',
        roleSource,
        engine: isPureNoSpeech ? monoRun.engine : 'none',
        attemptedProvider: monoRun.attemptedProvider,
        channelsDetected: originalChannels,
        sttChannelsCount: 1,
        sourceDurationSeconds,
        sttBilledSeconds: billedSeconds,
        sttBilledHours: billedHours,
        segmentCount: monoChunks.length,
        succeededSegmentsCount: 0,
        transcriptIncomplete: !isPureNoSpeech,
        failedSegments: isPureNoSpeech ? [] : monoRun.failed,
        noSpeechDetected: isPureNoSpeech,
        lastError: isPureNoSpeech
          ? HALL_NO_SPEECH_TRANSCRIPT
          : monoRun.lastError || 'Не удалось расшифровать ни один сегмент записи.',
        lastErrorStatus: isPureNoSpeech ? undefined : monoRun.lastErrorStatus,
        lastAsrFailReason: isPureNoSpeech ? 'empty_audio' : monoRun.lastAsrFailReason,
        lastFailedModel: monoRun.lastFailedModel,
        lastRequestId: monoRun.lastRequestId,
        lastEndpointPath: monoRun.lastEndpointPath,
        lastCatalogVerdict: monoRun.lastCatalogVerdict,
        lastCatalogSummary: monoRun.lastCatalogSummary,
        tempDirCleaned: false,
      };
      return resultObj;
    }

    const stitchedMono = stitchHallSegmentTranscripts(monoRun.outputs);
    const finalTranscript = formatMonoStitchedTranscript(stitchedMono);
    const coverage = computeHallAudioCoverage({
      transcript: finalTranscript,
      durationSeconds: sourceDurationSeconds,
      roleSource,
      gapThresholdMinutes: limits.coverageGapMinutes,
    });

    appendLog?.(
      'info',
      'hall',
      `[Hall STT Billing] ${params.callId || 'hall'}: провайдер=${monoRun.engine}, каналов=1 (${roleSource}), файл=${(sourceDurationSeconds / 3600).toFixed(2)}ч (${billedSeconds}с), тарифицировано в STT=${billedHours.toFixed(2)}ч (${billedSeconds}с), сегментов=${monoChunks.length}, сбоев=${monoRun.failed.length}.`
    );
    if (coverage.hasAnyPauses || coverage.incompleteShiftCoverage) {
      appendLog?.(
        coverage.incompleteShiftCoverage ? 'warning' : 'info',
        'hall',
        `[Hall Coverage] ${params.callId || 'hall'}: покрытие=${coverage.coveragePct}% (${(coverage.coveredSeconds / 3600).toFixed(1)}ч из ${(coverage.expectedDurationSeconds / 3600).toFixed(1)}ч), пауз=${coverage.pauses.length}${coverage.incompleteShiftCoverage ? ' [неполное покрытие смены]' : ''}.`
      );
    }

    resultObj = {
      transcript: finalTranscript,
      roleSource,
      engine: monoRun.engine,
      attemptedProvider: monoRun.attemptedProvider,
      channelsDetected: originalChannels,
      sttChannelsCount: 1,
      sourceDurationSeconds,
      sttBilledSeconds: billedSeconds,
      sttBilledHours: billedHours,
      segmentCount: monoChunks.length,
      succeededSegmentsCount: monoRun.succeeded,
      transcriptIncomplete: monoRun.failed.length > 0,
      failedSegments: monoRun.failed,
      coverage,
      lastError: monoRun.failed.length > 0 ? monoRun.lastError : undefined,
      tempDirCleaned: false,
    };
    return resultObj;
  } finally {
    tempDirCleaned = cleanupTempDirSafe(tempWorkDir);
    if (resultObj) {
      resultObj.tempDirCleaned = tempDirCleaned;
    }
    if (!tempDirCleaned) {
      appendLog?.('warning', 'hall', `[Hall Audio] Не удалось полностью удалить временную директорию ${tempWorkDir}.`);
    }
  }
}

export const HALL_CONTROL_MARKER_PHRASE = 'контрольная отметка';

export interface HallPairAlignmentResult {
  alignedRightUtterances: HallStitchedUtterance[];
  offsetSec: number;
  method: 'control_marker' | 'start_minute';
  rx1MarkerSec?: number;
  rx2MarkerSec?: number;
}

/**
 * Ищет реплику с контрольной отметкой («контрольная отметка») в треке через мягкий поиск
 * `hasSoftSubstringCoverage` из `src/services/callVerifier.ts`.
 */
export function findControlMarkerTimestamp(
  utterances: HallStitchedUtterance[],
  markerPhrase: string = HALL_CONTROL_MARKER_PHRASE
): { found: boolean; globalStartSec?: number; text?: string } {
  const normMarker = normalizeForBoundaryOverlap(markerPhrase);
  if (!normMarker) return { found: false };
  const markerWords = normMarker.split(' ').filter(Boolean).length;

  for (const utt of utterances) {
    if (utt.isFailedMarker) continue;
    const normText = normalizeForBoundaryOverlap(utt.text);
    if (!normText) continue;
    if (
      normText.includes(normMarker) ||
      hasSoftSubstringCoverage(normText, normMarker, 0.7, Math.max(2, markerWords))
    ) {
      return {
        found: true,
        globalStartSec: utt.globalStartSec,
        text: utt.text,
      };
    }
  }

  return { found: false };
}

/**
 * Выравнивает таймкоды пары треков ПК-рекордера (`rx1` = Менеджер, `rx2` = Гость) по контрольной отметке:
 * если в обоих треках найдена фраза «контрольная отметка» (через `hasSoftSubstringCoverage`),
 * сдвигает временную ось второго трека (`rx2`) на разницу `t(rx1) - t(rx2)`.
 */
export function alignHallPairUtterancesByControlMarker(
  rx1Utterances: HallStitchedUtterance[],
  rx2Utterances: HallStitchedUtterance[],
  markerPhrase: string = HALL_CONTROL_MARKER_PHRASE
): HallPairAlignmentResult {
  const m1 = findControlMarkerTimestamp(rx1Utterances, markerPhrase);
  const m2 = findControlMarkerTimestamp(rx2Utterances, markerPhrase);

  if (
    !m1.found ||
    !m2.found ||
    typeof m1.globalStartSec !== 'number' ||
    typeof m2.globalStartSec !== 'number'
  ) {
    return {
      alignedRightUtterances: rx2Utterances,
      offsetSec: 0,
      method: 'start_minute',
    };
  }

  const offsetSec = Number((m1.globalStartSec - m2.globalStartSec).toFixed(3));
  const alignedRightUtterances = rx2Utterances.map((u) => {
    const shifted = Math.max(0, u.globalStartSec + offsetSec);
    return {
      ...u,
      globalStartSec: shifted,
      timecode: formatHallGlobalTimecode(shifted),
    };
  });

  return {
    alignedRightUtterances,
    offsetSec,
    method: 'control_marker',
    rx1MarkerSec: m1.globalStartSec,
    rx2MarkerSec: m2.globalStartSec,
  };
}

/**
 * Конвейер аудиообработки для ПК-рекордера (ноутбук ресепшена с двумя USB-приёмниками 2.4 ГГц):
 * - `rx1` -> трек менеджера («Менеджер»), `rx2` -> трек стойки/гостя («Гость»);
 * - `role_source: "device"` (диаризация и эвристика восстановления ролей не применяются);
 * - последовательная транскрибация сегментов обоих треков через очередь ASR с общим прогрессом (X/N);
 * - выравнивание таймкодов пары по «контрольной отметке» через `hasSoftSubstringCoverage`;
 * - поддержка одиночного трека при истечении `HALL_PAIR_WAIT_MINUTES` («второй трек не получен»).
 */
export async function transcribeHallPcPairWithPipeline(params: {
  rx1Buffer?: Buffer;
  rx2Buffer?: Buffer;
  callId?: string;
  sttProviderOverride?: SttProvider | string;
  rx1DurationHint?: number;
  rx2DurationHint?: number;
  onProgress?: (completedSegments: number, totalSegments: number) => void;
  deps?: HallPipelineDeps;
}): Promise<HallPipelineResult> {
  const deps = params.deps || {};
  const limits = getHallRuntimeLimits();
  const segmentSeconds = deps.segmentSeconds ?? limits.segmentSeconds;
  const overlapSeconds = deps.overlapSeconds ?? limits.overlapSeconds;
  const thresholdSeconds = deps.thresholdSeconds ?? HALL_SEGMENTATION_THRESHOLD_SECONDS;
  const segmentMaxRetries = deps.segmentMaxRetries ?? 1;
  const retryDelayMs = deps.retryDelayMs ?? 1000;
  const appendLog = deps.appendLog;

  if (!params.rx1Buffer && !params.rx2Buffer) {
    throw new Error('Для конвейера ПК-рекордера требуется хотя бы один трек (rx1 или rx2).');
  }

  const tempWorkDir = path.join(
    process.cwd(),
    'temp',
    `hall-pc-pair-${Date.now()}-${crypto.randomUUID()}`
  );
  fs.mkdirSync(tempWorkDir, { recursive: true });

  const defaultTranscribeSegment: HallMonoSegmentTranscriber = async (segParams) => {
    return transcribeAudio(
      segParams.buffer,
      'audio/wav',
      appendLog ? (type, msg) => appendLog(type, 'speechkit', msg) : undefined,
      segParams.sttProviderOverride,
      undefined,
      {
        callId: segParams.callId
          ? `${segParams.callId}-${segParams.channel}-seg${segParams.segmentIndex}`
          : undefined,
        isPreparedWav: true,
        emitIncidentSummary: false,
        skipRoleRefinement: true,
      }
    );
  };

  const transcribeSegmentFn = deps.transcribeMonoSegment || defaultTranscribeSegment;
  const convertFn =
    deps.convertAudio ||
    ((buf, dir, opts) => convertHallAudioToWavPcm16k(buf, dir, opts));
  const segmentFn = deps.segmentMonoTrack || ((buf, opts) => segmentHallMonoWavTrack(buf, opts));

  let tempDirCleaned = false;
  let resultObj: HallPipelineResult | undefined;

  try {
    const prepareSingleReceiverTrack = (buf: Buffer, durationHint?: number) => {
      // Парные файлы ПК-рекордера (rx1/rx2) моно по построению и НИКОГДА не проходят через channelsplit:
      // принудительно нормализуем в моно 16 кГц (-ac 1).
      const converted = convertFn(buf, tempWorkDir, { forceMono: true });
      const monoWav = converted.wavBuffer;
      const durationSec = converted.durationSeconds > 0 ? converted.durationSeconds : durationHint || 0;
      const chunks = segmentFn(monoWav, {
        segmentSeconds,
        overlapSeconds,
        thresholdSeconds,
        durationSecondsOverride: durationSec,
        tempDir: tempWorkDir,
      });
      return { durationSec, chunks };
    };

    const rx1Prepared = params.rx1Buffer
      ? prepareSingleReceiverTrack(params.rx1Buffer, params.rx1DurationHint)
      : null;
    const rx2Prepared = params.rx2Buffer
      ? prepareSingleReceiverTrack(params.rx2Buffer, params.rx2DurationHint)
      : null;

    const totalSegments =
      (rx1Prepared?.chunks.length || 0) + (rx2Prepared?.chunks.length || 0);
    let completedSegments = 0;
    params.onProgress?.(0, totalSegments);

    const runTrackSegments = async (
      chunks: HallSegmentedTrackChunk[],
      channel: 'L' | 'R'
    ) => {
      const outputs: HallSegmentTranscriptInput[] = [];
      const failed: HallFailedSegmentInfo[] = [];
      let succeeded = 0;
      let noSpeechCount = 0;
      let hardFailureCount = 0;
      let engine = 'none';
      let attemptedProvider: SttProvider = 'yandex_speechkit';
      let lastError: string | undefined;
      let lastErrorStatus: number | undefined;
      let lastAsrFailReason: string | undefined;
      let lastFailedModel: string | undefined;
      let lastRequestId: string | undefined;
      let lastEndpointPath: string | undefined;
      let lastCatalogVerdict: string | undefined;
      let lastCatalogSummary: string | undefined;

      for (const chunk of chunks) {
        let segResult: TranscriptionResult | null = null;
        let segError: string | undefined;
        let segNoSpeech = false;

        for (let attempt = 0; attempt <= segmentMaxRetries; attempt++) {
          try {
            const res = await transcribeSegmentFn({
              buffer: chunk.buffer,
              channel,
              segmentIndex: chunk.segmentIndex,
              totalSegments,
              startOffsetSec: chunk.startOffsetSec,
              durationSec: chunk.durationSec,
              skipRoleRefinement: true,
              callId: params.callId,
              sttProviderOverride: params.sttProviderOverride,
            });
            attemptedProvider = res.attemptedProvider;
            if (res.engine !== 'none') engine = res.engine;
            const hasSpeech = Boolean(
              (res.text && res.text.trim()) ||
              (Array.isArray(res.timedUtterances) && res.timedUtterances.some((u) => u.text && u.text.trim()))
            );
            if (hasSpeech) {
              segResult = res;
              break;
            }
            const isNoSpeechSeg =
              !res.httpStatus &&
              (!res.asrFailReason || res.asrFailReason === 'empty_audio') &&
              (!res.error || isAsrNoSpeechMessage(res.error));
            if (isNoSpeechSeg) {
              segNoSpeech = true;
              segError = res.error || HALL_NO_SPEECH_TRANSCRIPT;
              lastError = segError;
              lastAsrFailReason = res.asrFailReason || 'empty_audio';
              break;
            }
            const errText = res.error || 'Пустой результат распознавания сегмента';
            segError = errText;
            lastError = errText;
            lastErrorStatus = res.httpStatus;
            lastAsrFailReason = res.asrFailReason;
            lastFailedModel = res.failedModel;
            lastRequestId = res.requestId;
            lastEndpointPath = res.endpointPath;
            lastCatalogVerdict = res.catalogVerdict;
            lastCatalogSummary = res.catalogSummary;
            if (isPermanentAuthOrConfigError(res)) break;
          } catch (err: any) {
            segError = err?.message || String(err);
            lastError = segError;
            lastErrorStatus = typeof err?.status === 'number' ? err.status : undefined;
            lastAsrFailReason = typeof err?.asrFailReason === 'string' ? err.asrFailReason : undefined;
            if (
              isPermanentAuthOrConfigError({
                httpStatus: lastErrorStatus,
                error: segError,
                asrFailReason: lastAsrFailReason,
              })
            ) {
              break;
            }
          }
          if (attempt < segmentMaxRetries) {
            await sleepMs(retryDelayMs);
          }
        }

        const hasSegSpeech = Boolean(
          segResult &&
          ((segResult.text && segResult.text.trim()) ||
            (Array.isArray(segResult.timedUtterances) &&
              segResult.timedUtterances.some((u) => u.text && u.text.trim())))
        );
        if (segResult && hasSegSpeech) {
          succeeded += 1;
          outputs.push({
            segmentIndex: chunk.segmentIndex,
            startOffsetSec: chunk.startOffsetSec,
            durationSec: chunk.durationSec,
            channel,
            text: segResult.text,
            utterances: segResult.timedUtterances,
            failed: false,
          });
        } else if (segNoSpeech) {
          noSpeechCount += 1;
          outputs.push({
            segmentIndex: chunk.segmentIndex,
            startOffsetSec: chunk.startOffsetSec,
            durationSec: chunk.durationSec,
            channel,
            text: '',
            failed: false,
          });
        } else {
          hardFailureCount += 1;
          const reason = segError || 'Ошибка распознавания сегмента';
          failed.push({
            segmentIndex: chunk.segmentIndex,
            channel,
            startSec: Math.round(chunk.startOffsetSec),
            endSec: Math.round(chunk.startOffsetSec + chunk.durationSec),
            error: reason,
          });
          outputs.push({
            segmentIndex: chunk.segmentIndex,
            startOffsetSec: chunk.startOffsetSec,
            durationSec: chunk.durationSec,
            channel,
            failed: true,
            error: reason,
          });
          appendLog?.(
            'warning',
            'hall',
            `[Hall PC-Recorder] ${params.callId || 'hall'}: сегмент ${chunk.segmentIndex} (${channel === 'L' ? 'rx1' : 'rx2'}) не расшифрован: ${reason}. Конвейер продолжен.`
          );
        }

        completedSegments += 1;
        params.onProgress?.(completedSegments, totalSegments);
      }

      return {
        outputs,
        succeeded,
        noSpeechCount,
        hardFailureCount,
        failed,
        engine,
        attemptedProvider,
        lastError,
        lastErrorStatus,
        lastAsrFailReason,
        lastFailedModel,
        lastRequestId,
        lastEndpointPath,
        lastCatalogVerdict,
        lastCatalogSummary,
      };
    };

    // Строго последовательная транскрибация: сначала rx1 (Менеджер), затем rx2 (Гость)
    const rx1Run = rx1Prepared ? await runTrackSegments(rx1Prepared.chunks, 'L') : null;
    const rx2Run = rx2Prepared ? await runTrackSegments(rx2Prepared.chunks, 'R') : null;

    const totalSucceeded = (rx1Run?.succeeded || 0) + (rx2Run?.succeeded || 0);
    const totalNoSpeech = (rx1Run?.noSpeechCount || 0) + (rx2Run?.noSpeechCount || 0);
    const totalHardFailures = (rx1Run?.hardFailureCount || 0) + (rx2Run?.hardFailureCount || 0);
    const allFailed = [...(rx1Run?.failed || []), ...(rx2Run?.failed || [])];
    const hasBothTracks = Boolean(rx1Prepared && rx2Prepared);
    const sttChannelsCount = hasBothTracks ? 2 : 1;
    const rx1Dur = rx1Prepared?.durationSec || 0;
    const rx2Dur = rx2Prepared?.durationSec || 0;
    const sourceDurationSeconds = Math.max(rx1Dur, rx2Dur);
    const billedSeconds = Math.round(rx1Dur + rx2Dur);
    const billedHours = Number((billedSeconds / 3600).toFixed(4));
    const effectiveEngine =
      (rx1Run && rx1Run.engine !== 'none' ? rx1Run.engine : undefined) ||
      (rx2Run && rx2Run.engine !== 'none' ? rx2Run.engine : undefined) ||
      'none';
    const attemptedProvider =
      rx1Run?.attemptedProvider || rx2Run?.attemptedProvider || 'yandex_speechkit';

    if (totalSucceeded === 0) {
      const isPureNoSpeech = totalNoSpeech > 0 && totalHardFailures === 0;
      if (isPureNoSpeech) {
        appendLog?.(
          'info',
          'hall',
          `[Hall PC-Recorder] ${params.callId || 'hall'}: разборчивая речь не обнаружена (тишина/фоновый звук), статус no_speech.`
        );
      }
      resultObj = {
        transcript: '',
        roleSource: 'device',
        engine: isPureNoSpeech ? effectiveEngine : 'none',
        attemptedProvider,
        channelsDetected: sttChannelsCount,
        sttChannelsCount,
        sourceDurationSeconds,
        sttBilledSeconds: billedSeconds,
        sttBilledHours: billedHours,
        segmentCount: totalSegments,
        succeededSegmentsCount: 0,
        transcriptIncomplete: !isPureNoSpeech,
        failedSegments: isPureNoSpeech ? [] : allFailed,
        noSpeechDetected: isPureNoSpeech,
        syncOffsetSec: 0,
        syncMethod: hasBothTracks ? 'start_minute' : 'single_track',
        missingPairTrack: !hasBothTracks,
        lastError: isPureNoSpeech
          ? HALL_NO_SPEECH_TRANSCRIPT
          : rx2Run?.lastError ||
            rx1Run?.lastError ||
            'Не удалось расшифровать ни один сегмент записи ПК-рекордера.',
        lastErrorStatus: isPureNoSpeech ? undefined : (rx2Run?.lastErrorStatus ?? rx1Run?.lastErrorStatus),
        lastAsrFailReason: isPureNoSpeech ? 'empty_audio' : (rx2Run?.lastAsrFailReason || rx1Run?.lastAsrFailReason),
        lastFailedModel: rx2Run?.lastFailedModel || rx1Run?.lastFailedModel,
        lastRequestId: rx2Run?.lastRequestId || rx1Run?.lastRequestId,
        lastEndpointPath: rx2Run?.lastEndpointPath || rx1Run?.lastEndpointPath,
        lastCatalogVerdict: rx2Run?.lastCatalogVerdict || rx1Run?.lastCatalogVerdict,
        lastCatalogSummary: rx2Run?.lastCatalogSummary || rx1Run?.lastCatalogSummary,
        tempDirCleaned: false,
      };
      return resultObj;
    }

    const rx1Stitched = rx1Run
      ? stitchHallSegmentTranscripts(rx1Run.outputs, { speakerRole: 'Менеджер' })
      : [];
    const rx2Stitched = rx2Run
      ? stitchHallSegmentTranscripts(rx2Run.outputs, { speakerRole: 'Гость' })
      : [];

    let finalTranscript = '';
    let syncOffsetSec = 0;
    let syncMethod: 'control_marker' | 'start_minute' | 'single_track' = 'single_track';

    if (hasBothTracks) {
      const alignment = alignHallPairUtterancesByControlMarker(rx1Stitched, rx2Stitched);
      syncOffsetSec = alignment.offsetSec;
      syncMethod = alignment.method;
      if (alignment.method === 'control_marker') {
        appendLog?.(
          'info',
          'hall',
          `[Hall Pair Sync] ${params.callId || 'hall'}: найдена «контрольная отметка» (rx1=${alignment.rx1MarkerSec}с, rx2=${alignment.rx2MarkerSec}с), ось rx2 сдвинута на ${syncOffsetSec >= 0 ? '+' : ''}${syncOffsetSec}с.`
        );
      }
      finalTranscript = mergeHallChannelUtterances(rx1Stitched, alignment.alignedRightUtterances);
    } else {
      finalTranscript = mergeHallChannelUtterances(rx1Stitched, rx2Stitched);
    }

    const coverage = computeHallAudioCoverage({
      transcript: finalTranscript,
      durationSeconds: sourceDurationSeconds,
      roleSource: 'device',
      gapThresholdMinutes: limits.coverageGapMinutes,
    });

    appendLog?.(
      'info',
      'hall',
      `[Hall STT Billing] ${params.callId || 'hall'}: провайдер=${effectiveEngine}, каналов=${sttChannelsCount} (device: ${hasBothTracks ? 'rx1=Менеджер, rx2=Гость' : rx1Prepared ? 'rx1=Менеджер, второй трек не получен' : 'rx2=Гость, второй трек не получен'}), файл=${(sourceDurationSeconds / 3600).toFixed(2)}ч (${Math.round(sourceDurationSeconds)}с), тарифицировано в STT=${billedHours.toFixed(2)}ч (${billedSeconds}с), сегментов=${totalSegments}, сбоев=${allFailed.length}.`
    );
    if (coverage.hasAnyPauses || coverage.incompleteShiftCoverage) {
      appendLog?.(
        coverage.incompleteShiftCoverage ? 'warning' : 'info',
        'hall',
        `[Hall Coverage] ${params.callId || 'hall'}: покрытие=${coverage.coveragePct}% (${(coverage.coveredSeconds / 3600).toFixed(1)}ч из ${(coverage.expectedDurationSeconds / 3600).toFixed(1)}ч), пауз общих=${coverage.pauses.length}, канал Менеджер=${coverage.channels?.manager.pauses.length ?? 0}, канал Гость=${coverage.channels?.guest.pauses.length ?? 0}${coverage.incompleteShiftCoverage ? ' [неполное покрытие смены]' : ''}.`
      );
    }

    resultObj = {
      transcript: finalTranscript,
      roleSource: 'device',
      engine: effectiveEngine,
      attemptedProvider,
      channelsDetected: sttChannelsCount,
      sttChannelsCount,
      sourceDurationSeconds,
      sttBilledSeconds: billedSeconds,
      sttBilledHours: billedHours,
      segmentCount: totalSegments,
      succeededSegmentsCount: totalSucceeded,
      transcriptIncomplete: allFailed.length > 0,
      failedSegments: allFailed,
      syncOffsetSec,
      syncMethod,
      missingPairTrack: !hasBothTracks,
      coverage,
      lastError: allFailed.length > 0 ? (rx2Run?.lastError || rx1Run?.lastError) : undefined,
      tempDirCleaned: false,
    };
    return resultObj;
  } finally {
    tempDirCleaned = cleanupTempDirSafe(tempWorkDir);
    if (resultObj) {
      resultObj.tempDirCleaned = tempDirCleaned;
    }
    if (!tempDirCleaned) {
      appendLog?.('warning', 'hall', `[Hall Audio] Не удалось полностью удалить временную директорию ${tempWorkDir}.`);
    }
  }
}
