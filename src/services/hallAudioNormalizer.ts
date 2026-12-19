/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HallSegmentSummary } from '../types.js';
import { computeAudioSha256, getHallInboxPrefix } from './hallAudioIngestion.js';
import { parseHallInboxContractKey } from './hallInboxContract.js';
import {
  ensureHallRegistryInitialized,
  HallRegistryPersistFn,
  HallRegistryStoreSlice,
  recordHallSegmentAndScheduleSave,
} from './hallRegistry.js';
import { ensureNonOverwritingDestinationKey } from './hallUnsortedManager.js';

export const HALL_NORMALIZED_SAMPLE_RATE = 16000;
export const HALL_NORMALIZED_CHANNELS = 1;
export const HALL_LOUDNORM_FILTER = 'loudnorm=I=-16:TP=-1.5:LRA=11';

export interface HallAudioTechnicalMeta {
  sampleRate: number;
  channels: number;
  durationSec: number;
  codec?: string;
}

export interface HallNormalizedAudioResult {
  normalizedBuffer: Buffer;
  sampleRate: number;
  channels: number;
  durationSec: number;
  sourceDurationSec: number;
  sourceChannels: number;
  sourceSampleRate: number;
  sizeBytes: number;
  sha256: string;
  sourceSha256: string;
  loudnormFilter: string;
  silenceTrimmed: false;
  ffmpegArgs: string[];
  tempDirCleaned: boolean;
}

/**
 * Разбирает базовый RIFF/WAVE заголовок PCM без вызова внешних процессов (резерв и быстрая проверка WAV).
 */
export function parseWavHeaderInfo(buffer: Buffer): HallAudioTechnicalMeta | null {
  if (!buffer || buffer.length < 44) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let channels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const bodyOffset = offset + 8;

    if (chunkId === 'fmt ' && bodyOffset + 16 <= buffer.length) {
      channels = buffer.readUInt16LE(bodyOffset + 2);
      sampleRate = buffer.readUInt32LE(bodyOffset + 4);
      byteRate = buffer.readUInt32LE(bodyOffset + 8);
    } else if (chunkId === 'data') {
      dataSize = Math.min(chunkSize, Math.max(0, buffer.length - bodyOffset));
    }

    offset = bodyOffset + chunkSize + (chunkSize % 2);
  }

  if (!channels || !sampleRate) return null;
  const durationSec = byteRate > 0 ? Number((dataSize / byteRate).toFixed(3)) : 0;
  return { sampleRate, channels, durationSec, codec: 'pcm_wav' };
}

export function probeAudioTechnicalMeta(filePath: string): HallAudioTechnicalMeta {
  let sampleRate = 0;
  let channels = 0;
  let durationSec = 0;
  let codec: string | undefined;

  // Быстрый путь для стандартного PCM WAV: разбираем RIFF/WAVE заголовок в памяти без спауна ffprobe
  try {
    const buf = fs.readFileSync(filePath);
    const wavMeta = parseWavHeaderInfo(buf);
    if (wavMeta && wavMeta.sampleRate > 0 && wavMeta.channels > 0 && wavMeta.durationSec > 0) {
      return wavMeta;
    }
    if (wavMeta) {
      sampleRate = wavMeta.sampleRate;
      channels = wavMeta.channels;
      durationSec = wavMeta.durationSec;
      codec = wavMeta.codec;
    }
  } catch {
    // Продолжаем через ffprobe
  }

  try {
    const out = execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=sample_rate,channels,codec_name:format=duration',
        '-of',
        'json',
        filePath,
      ],
      { timeout: 15000 }
    );
    const parsed = JSON.parse(out.toString('utf-8'));
    const stream = Array.isArray(parsed?.streams) ? parsed.streams[0] : undefined;
    if (stream) {
      const sr = Number(stream.sample_rate);
      const ch = Number(stream.channels);
      if (Number.isFinite(sr) && sr > 0) sampleRate = sr;
      if (Number.isFinite(ch) && ch > 0) channels = ch;
      if (typeof stream.codec_name === 'string') codec = stream.codec_name;
    }
    const dur = Number(parsed?.format?.duration);
    if (Number.isFinite(dur) && dur > 0) {
      durationSec = Number(dur.toFixed(3));
    }
  } catch {
    // Возвращаем уже разобранные метаданные (если есть)
  }

  return { sampleRate, channels, durationSec, codec };
}

/**
 * Серверная нормализация аудиосегмента зала:
 * - приводит к 16 kHz mono WAV (pcm_s16le)
 * - выравнивает громкость фильтром EBU R128 `loudnorm`
 * - НЕ обрезает тишину (сохраняет 1:1 временную шкалу и таймкоды)
 */
export function normalizeHallSegmentAudioBuffer(
  audioBuffer: Buffer,
  options: {
    parentTempDir?: string;
    loudnormFilter?: string;
    inputExt?: string;
    ffmpegRunner?: (ffmpegArgs: string[]) => void;
  } = {}
): HallNormalizedAudioResult {
  if (!audioBuffer || audioBuffer.length === 0) {
    throw new Error('Пустой аудиобуфер для нормализации сегмента.');
  }

  const rootTemp = options.parentTempDir
    ? path.resolve(options.parentTempDir)
    : path.join(process.cwd(), 'temp');
  fs.mkdirSync(rootTemp, { recursive: true });
  const workDir = path.join(rootTemp, `hall-norm-${Date.now()}-${crypto.randomUUID()}`);
  fs.mkdirSync(workDir, { recursive: true });

  const loudnormFilter = (options.loudnormFilter || HALL_LOUDNORM_FILTER).trim();
  const safeExt =
    options.inputExt && /^\.[a-z0-9]{1,8}$/i.test(options.inputExt)
      ? options.inputExt.toLowerCase()
      : '.audio';
  const inPath = path.join(workDir, `source${safeExt}`);
  const outPath = path.join(workDir, 'normalized_16k_mono.wav');

  const ffmpegArgs = [
    '-y',
    '-i',
    inPath,
    '-vn',
    '-af',
    loudnormFilter,
    '-ar',
    String(HALL_NORMALIZED_SAMPLE_RATE),
    '-ac',
    String(HALL_NORMALIZED_CHANNELS),
    '-acodec',
    'pcm_s16le',
    outPath,
  ];

  let tempDirCleaned = false;
  try {
    fs.writeFileSync(inPath, audioBuffer);
    const sourceMeta = probeAudioTechnicalMeta(inPath);
    const sourceSha256 = computeAudioSha256(audioBuffer);

    if (options.ffmpegRunner) {
      options.ffmpegRunner(ffmpegArgs);
    } else {
      execFileSync('ffmpeg', ffmpegArgs, { timeout: 120_000, stdio: 'pipe' });
    }

    if (!fs.existsSync(outPath)) {
      throw new Error('FFmpeg не создал выходной нормализованный WAV-файл.');
    }

    const normalizedBuffer = fs.readFileSync(outPath);
    if (!normalizedBuffer.length) {
      throw new Error('Выходной нормализованный WAV-файл пуст.');
    }

    const outMeta = probeAudioTechnicalMeta(outPath);
    const sampleRate = outMeta.sampleRate || HALL_NORMALIZED_SAMPLE_RATE;
    const channels = outMeta.channels || HALL_NORMALIZED_CHANNELS;

    return {
      normalizedBuffer,
      sampleRate,
      channels,
      durationSec: outMeta.durationSec || sourceMeta.durationSec,
      sourceDurationSec: sourceMeta.durationSec,
      sourceChannels: sourceMeta.channels,
      sourceSampleRate: sourceMeta.sampleRate,
      sizeBytes: normalizedBuffer.length,
      sha256: computeAudioSha256(normalizedBuffer),
      sourceSha256,
      loudnormFilter,
      silenceTrimmed: false,
      ffmpegArgs,
      tempDirCleaned: true,
    };
  } finally {
    try {
      if (fs.existsSync(workDir)) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
      tempDirCleaned = !fs.existsSync(workDir);
    } catch {
      tempDirCleaned = false;
    }
    void tempDirCleaned;
  }
}

/**
 * Формирует отдельный ключ в `hall-inbox/processing/` для нормализованного WAV.
 * Оригинальный файл сегмента в `hall-inbox/{hall_id}/...` не перезаписывается и не удаляется.
 */
export function buildHallNormalizedProcessingKey(params: {
  hallId: string;
  dateYmd: string;
  sourceId: string;
  stem: string;
  inboxPrefix?: string;
}): string {
  const inboxPrefix = getHallInboxPrefix(params.inboxPrefix);
  return `${inboxPrefix}processing/${params.hallId}/${params.dateYmd}/${params.sourceId}/${params.stem}.norm.wav`;
}

export interface HallNormalizerS3Operations {
  getObject: (key: string) => Promise<{ buffer: Buffer; contentType?: string; metadata?: Record<string, string> }>;
  putObject: (
    key: string,
    body: Buffer,
    options?: { contentType?: string; metadata?: Record<string, string> }
  ) => Promise<void>;
  objectExists?: (key: string) => Promise<boolean>;
  listObjects?: (prefix: string) => Promise<Array<{ key: string }>>;
}

/**
 * Скачивает оригинальный сегмент из S3, выполняет серверную нормализацию (16 kHz mono WAV + loudnorm)
 * и сохраняет результат в отдельный ключ в `processing/`.
 * Оригинальный ключ `audioKey` остаётся нетронутым до успешного завершения всего пайплайна.
 */
export async function normalizeHallContractSegmentInS3<T extends HallRegistryStoreSlice>(params: {
  db: T;
  ops: HallNormalizerS3Operations;
  audioKey: string;
  startedAt?: string;
  manifestKey?: string;
  inboxPrefix?: string;
  persistFn?: HallRegistryPersistFn<T>;
  normalizer?: (buf: Buffer) => HallNormalizedAudioResult;
}): Promise<{
  processingKey: string;
  originalKeyPreserved: string;
  result: HallNormalizedAudioResult;
  segmentSummary: HallSegmentSummary;
}> {
  const { db, ops, audioKey } = params;
  ensureHallRegistryInitialized(db);

  const parsed = parseHallInboxContractKey(audioKey, params.inboxPrefix);
  if (parsed.kind !== 'segment_audio') {
    throw new Error(
      `Ключ "${audioKey}" не является контрактным аудиосегментом seg_{HHMMSS}_{мс}.wav.`
    );
  }

  const downloaded = await ops.getObject(audioKey);
  const normFn = params.normalizer || ((buf: Buffer) => normalizeHallSegmentAudioBuffer(buf, { inputExt: '.wav' }));
  const result = normFn(downloaded.buffer);

  const initialProcKey = buildHallNormalizedProcessingKey({
    hallId: parsed.hallId,
    dateYmd: parsed.dateYmd,
    sourceId: parsed.sourceId,
    stem: parsed.stem,
    inboxPrefix: params.inboxPrefix,
  });
  const processingKey = await ensureNonOverwritingDestinationKey(initialProcKey, {
    objectExists: ops.objectExists,
    listObjects: ops.listObjects,
  });

  await ops.putObject(processingKey, result.normalizedBuffer, {
    contentType: 'audio/wav',
    metadata: {
      'hall-id': parsed.hallId,
      'source-id': parsed.sourceId,
      'original-key': audioKey,
      'normalized-sample-rate': String(result.sampleRate),
      'normalized-channels': String(result.channels),
      'source-sha256': result.sourceSha256,
      'normalized-sha256': result.sha256,
    },
  });

  const existingSummary = db.hallSegments!.find(
    (s) => s.s3_audio_key === audioKey
  );
  const nowIso = new Date().toISOString();

  const summaryInput: HallSegmentSummary = {
    id: existingSummary?.id || `${parsed.hallId}:${parsed.sourceId}:${parsed.stem}`,
    hall_id: parsed.hallId,
    source_id: parsed.sourceId,
    date_ymd: parsed.dateYmd,
    s3_audio_key: audioKey,
    s3_manifest_key: params.manifestKey || parsed.manifestKey,
    processing_s3_key: processingKey,
    started_at: params.startedAt || existingSummary?.started_at || nowIso,
    duration_sec: result.durationSec,
    size_bytes: downloaded.buffer.length,
    sha256: result.sourceSha256,
    status: 'normalized',
    normalized: true,
    error: null,
    received_at: existingSummary?.received_at || nowIso,
  };

  const { summary } = recordHallSegmentAndScheduleSave(db, summaryInput, params.persistFn);

  return {
    processingKey,
    originalKeyPreserved: audioKey,
    result,
    segmentSummary: summary,
  };
}
