/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import axios from 'axios';
import * as fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { getYandexAuthHeader, getYandexFolderId, isYandexAuthConfigured } from './yandex-auth.js';
import { uploadToObjectStorage, deleteFromObjectStorage, getYandexStorageBucket } from './object-storage.js';
import {
  calculateTextSimilarity,
  splitConjoinedLines,
  refineTranscriptRoles,
  fixDuplicatedTranscript,
  shouldMergeDuplicate,
  isIvrUtterance,
  extractIvrPrefix,
  stripIvrFromTranscript
} from './transcriptUtils.js';
import {
  withSttRetry,
  isTransientSttError,
  formatSttNetworkError,
} from './sttRetry.js';

export {
  calculateTextSimilarity,
  splitConjoinedLines,
  refineTranscriptRoles,
  fixDuplicatedTranscript,
  shouldMergeDuplicate,
  isIvrUtterance,
  extractIvrPrefix,
  stripIvrFromTranscript
};

interface TranscriptSegment {
  speaker: 'manager' | 'client';
  text: string;
  startTime: number;
  endTime: number;
}

/**
 * П. 3.3 ТЗ: параметры поллинга операции асинхронного распознавания.
 * 60 итераций по 3 с (3 мин) было недостаточно для записей 15-30 минут:
 * операция оставалась активной, клиент отваливался по таймауту.
 * 200 итераций x 3 с = ~10 минут.
 */
const POLL_INTERVAL_MS = 3000;
const MAX_POLL_ITERATIONS = 200;

/**
 * П. 3.4 ТЗ: частота дискретизации для LPCM (телефония 8 кГц).
 * Вынесена в константу для возможности переопределения.
 */
const LPCM_SAMPLE_RATE_HERTZ = 8000;

/**
 * П. 3.9 ТЗ: соответствие канала и роли в стерео-записи.
 * Зависит от настроек АТС: у некоторых конфигураций первый канал — клиент.
 * Для инверсии достаточно поменять значения местами.
 */
const CHANNEL_ROLE_MAP: Record<number, 'manager' | 'client'> = {
  1: 'manager',
  2: 'client',
};

/**
 * П. 3.6 ТЗ: параметры нарезки по паузам.
 * Граница 24-секундного окна смещается к ближайшей паузе в диапазоне
 * [-CUT_POINT_BACK_TOLERANCE, +CUT_POINT_FORWARD_TOLERANCE] секунд.
 */
const SEGMENT_SECONDS = 24;
const CUT_POINT_BACK_TOLERANCE = 4;
const CUT_POINT_FORWARD_TOLERANCE = 3;
const SILENCE_NOISE_DB = '-30dB';
const SILENCE_MIN_DURATION = '0.6';

/**
 * Определение формата аудио по первым сигнатурным байтам (magic numbers)
 */
export function detectAudioFormat(buffer: Buffer): 'mp3' | 'oggopus' | 'lpcm' {
  if (!buffer || buffer.length < 4) return 'mp3';
  // MP3: ID3 (0x49 0x44 0x33) или MPEG sync (0xFF 0xEx/0xFx)
  if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return 'mp3';
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return 'mp3';
  // OGG: OggS (0x4F 0x67 0x67 0x53)
  if (buffer[0] === 0x4f && buffer[1] === 0x67 && buffer[2] === 0x67 && buffer[3] === 0x53) return 'oggopus';
  // WAV: RIFF
  if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) return 'lpcm';
  return 'mp3';
}

/**
 * Определение длительности аудиофайла в секундах через ffprobe
 */
export function getAudioDuration(buffer: Buffer): number {
  try {
    const tempDir = path.join(process.cwd(), 'temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const inPath = path.join(tempDir, `dur-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    fs.writeFileSync(inPath, buffer);
    const out = execSync(`ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${inPath}" 2>/dev/null`, { timeout: 10000 });
    try { fs.unlinkSync(inPath); } catch {}
    const duration = parseFloat(out.toString().trim());
    return isNaN(duration) ? 0 : duration;
  } catch {
    return 0;
  }
}

/**
 * Преобразование аудиозаписи в компактный моно OGG Opus 16kHz 24kbps.
 * Формат OGG Opus является нативным и наиболее стабильным для синхронного API Yandex SpeechKit.
 */
export function convertToOggOpus(buffer: Buffer): Buffer | null {
  try {
    const tempDir = path.join(process.cwd(), 'temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const inPath = path.join(tempDir, `cv-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    const outPath = path.join(tempDir, `cv-${Date.now()}-${Math.random().toString(36).slice(2)}.ogg`);
    fs.writeFileSync(inPath, buffer);
    execSync(`ffmpeg -y -i "${inPath}" -vn -c:a libopus -b:a 24k -ar 16000 -ac 1 "${outPath}" 2>/dev/null`, { timeout: 30000 });
    if (fs.existsSync(outPath)) {
      const result = fs.readFileSync(outPath);
      try { fs.unlinkSync(inPath); } catch {}
      try { fs.unlinkSync(outPath); } catch {}
      return result;
    }
    try { fs.unlinkSync(inPath); } catch {}
  } catch (err: any) {
    console.warn('[SpeechKit] Ошибка ffmpeg конвертации в oggopus:', err.message);
  }
  return null;
}

/**
 * Преобразование аудиозаписи в стандартный моно WAV (16 кГц, 16-bit PCM).
 * Универсальный формат, нативно поддерживаемый всеми российскими ASR-моделями (включая sber/GigaASR и GigaAM v3).
 */
export function convertToWav16kMono(buffer: Buffer): Buffer | null {
  try {
    const tempDir = path.join(process.cwd(), 'temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const inPath = path.join(tempDir, `wav-in-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    const outPath = path.join(tempDir, `wav-out-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
    fs.writeFileSync(inPath, buffer);
    execSync(`ffmpeg -y -i "${inPath}" -vn -acodec pcm_s16le -ar 16000 -ac 1 "${outPath}" 2>/dev/null`, { timeout: 45000 });
    if (fs.existsSync(outPath)) {
      const result = fs.readFileSync(outPath);
      try { fs.unlinkSync(inPath); } catch {}
      try { fs.unlinkSync(outPath); } catch {}
      return result;
    }
    try { fs.unlinkSync(inPath); } catch {}
  } catch (err: any) {
    console.warn('[Audio] Ошибка ffmpeg конвертации в WAV 16kHz mono:', err.message);
  }
  return null;
}

export interface TimedUtterance {
  text: string;
  start?: number;
  end?: number;
}

export interface StereoSplitResult {
  ch0: Buffer;
  ch1: Buffer;
  isDualMono: boolean;
}

/**
 * Определяет количество аудиоканалов файла через ffprobe (1 = моно, 2 = стерео).
 */
export function probeAudioChannels(buffer: Buffer): number {
  let inPath = '';
  try {
    const tempDir = path.join(process.cwd(), 'temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    inPath = path.join(tempDir, `ch-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    fs.writeFileSync(inPath, buffer);
    const out = execSync(
      `ffprobe -v error -select_streams a:0 -show_entries stream=channels -of default=noprint_wrappers=1:nokey=1 "${inPath}" 2>/dev/null`,
      { timeout: 10000 }
    );
    const channels = parseInt(out.toString().trim(), 10);
    return !isNaN(channels) && channels > 0 ? channels : 1;
  } catch {
    return 1;
  } finally {
    if (inPath) {
      try { fs.unlinkSync(inPath); } catch {}
    }
  }
}

/**
 * Проверяет, содержат ли два 16-bit PCM WAV буфера практически идентичный сигнал (dual-mono).
 */
function checkWavDualMono(wav0: Buffer, wav1: Buffer): boolean {
  const HEADER_BYTES = 44;
  if (wav0.length <= HEADER_BYTES + 320 || wav1.length <= HEADER_BYTES + 320) {
    return false;
  }
  const len = Math.min(wav0.length, wav1.length);
  const sampleCount = Math.floor((len - HEADER_BYTES) / 2);
  if (sampleCount < 160) return false;

  const step = Math.max(1, Math.floor(sampleCount / 4000));
  let sum0Sq = 0;
  let sum1Sq = 0;
  let dot = 0;
  let diffSq = 0;
  let count = 0;

  for (let s = 0; s < sampleCount; s += step) {
    const offset = HEADER_BYTES + s * 2;
    const v0 = wav0.readInt16LE(offset);
    const v1 = wav1.readInt16LE(offset);
    sum0Sq += v0 * v0;
    sum1Sq += v1 * v1;
    dot += v0 * v1;
    const d = v0 - v1;
    diffSq += d * d;
    count++;
  }

  if (count === 0) return false;
  const rms0 = Math.sqrt(sum0Sq / count);
  const rms1 = Math.sqrt(sum1Sq / count);

  // Если оба канала почти тихие — трактуем как моно
  if (rms0 < 20 && rms1 < 20) return true;
  // Если один канал почти полностью тихий, а второй содержит речь — это истинное стерео (односторонняя или раздельная запись)
  if (rms0 < 20 || rms1 < 20) return false;

  const denom = Math.sqrt(sum0Sq) * Math.sqrt(sum1Sq);
  const corr = denom > 0 ? dot / denom : 0;
  const rmsDiff = Math.sqrt(diffSq / count);
  const relDiff = rmsDiff / Math.max(rms0, rms1, 1);

  return corr > 0.985 && relDiff < 0.08;
}

/**
 * Разделяет стерео-аудиозапись (2 канала) на два независимых моно WAV 16kHz PCM файла через ffmpeg.
 * Возвращает null, если вход не стерео или возникла ошибка ffmpeg.
 */
export function splitStereoToMonoWavChannels(buffer: Buffer): StereoSplitResult | null {
  let tempDir = '';
  try {
    const channels = probeAudioChannels(buffer);
    if (channels < 2) {
      return null;
    }

    tempDir = path.join(process.cwd(), 'temp', `stereo-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const inPath = path.join(tempDir, 'stereo_in.tmp');
    const leftPath = path.join(tempDir, 'ch0.wav');
    const rightPath = path.join(tempDir, 'ch1.wav');
    fs.writeFileSync(inPath, buffer);

    execSync(
      `ffmpeg -y -i "${inPath}" -filter_complex "channelsplit=channel_layout=stereo[left][right]" -map "[left]" -vn -acodec pcm_s16le -ar 16000 -ac 1 "${leftPath}" -map "[right]" -vn -acodec pcm_s16le -ar 16000 -ac 1 "${rightPath}" 2>/dev/null`,
      { timeout: 45000 }
    );

    if (!fs.existsSync(leftPath) || !fs.existsSync(rightPath)) {
      return null;
    }

    const ch0 = fs.readFileSync(leftPath);
    const ch1 = fs.readFileSync(rightPath);
    if (ch0.length <= 44 || ch1.length <= 44) {
      return null;
    }

    const isDualMono = checkWavDualMono(ch0, ch1);
    return { ch0, ch1, isDualMono };
  } catch (err: any) {
    console.warn('[Audio StereoSplit] Ошибка разделения стерео-каналов:', err.message);
    return null;
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function scoreChannelAsManager(utterances: TimedUtterance[]): number {
  const joined = utterances
    .map((u) => u.text)
    .filter((t) => !isIvrUtterance(t))
    .join(' ')
    .toLowerCase();
  if (!joined) return 0;

  let score = 0;
  const managerPatterns = [
    /салон(?:\s+красоты)?/i,
    /лук\s+студ|фэшн\s+лук|fashion\s+look|лик\s*28/i,
    /администратор/i,
    /чем\s+(?:я\s+)?могу\s+(?:вам\s+)?помочь/i,
    /слушаю\s+вас/i,
    /записал[аи]?\s+вас|записываю\s+вас/i,
    /будем\s+(?:вас\s+)?ожидать|жд[её]м\s+вас/i,
    /свободн(?:ое|ые)\s+(?:время|окошк|слот)/i,
    /по\s+стоимости/i,
    /данный\s+мастер/i,
  ];
  const clientPatterns = [
    /хотел[а]?\s+бы\s+записаться|хочу\s+записаться/i,
    /подскажите,?\s+пожалуйста/i,
    /сколько\s+стоит/i,
    /мо[её]\s+имя|меня\s+зовут/i,
    /я\s+у\s+вас\s+была/i,
    /у\s+меня\s+(?:вот\s+)?запись/i,
    /опоздаю|задержусь/i,
    /давайте\s+я\s+продиктую/i,
  ];

  for (const pat of managerPatterns) {
    if (pat.test(joined)) score += 3;
  }
  for (const pat of clientPatterns) {
    if (pat.test(joined)) score -= 3;
  }
  return score;
}

/**
 * Склеивает транскрипты двух раздельно распознанных моно-каналов стерео-записи
 * с определением роли каждого канала:
 * 1) по речевым маркерам салона/клиента;
 * 2) при равенстве: правило «менеджер отвечает первым (приветствие), клиент перезвонил».
 */
export function mergeDualChannelTranscripts(
  ch0Segments: TimedUtterance[],
  ch1Segments: TimedUtterance[]
): string {
  const clean0 = ch0Segments
    .map((s) => ({ ...s, text: (s.text || '').trim() }))
    .filter((s) => s.text.length > 0);
  const clean1 = ch1Segments
    .map((s) => ({ ...s, text: (s.text || '').trim() }))
    .filter((s) => s.text.length > 0);

  if (clean0.length === 0 && clean1.length === 0) return '';
  if (clean0.length === 0) {
    return refineTranscriptRoles(clean1.map((s) => s.text).join('\n'));
  }
  if (clean1.length === 0) {
    return refineTranscriptRoles(clean0.map((s) => s.text).join('\n'));
  }

  const score0 = scoreChannelAsManager(clean0);
  const score1 = scoreChannelAsManager(clean1);

  let managerChannel: 0 | 1 = 0;
  if (score0 > score1) {
    managerChannel = 0;
  } else if (score1 > score0) {
    managerChannel = 1;
  } else {
    // Правило по умолчанию: менеджер отвечает первым (приветствие), клиент перезвонил
    const firstNonIvr0 = clean0.find((u) => !isIvrUtterance(u.text));
    const firstNonIvr1 = clean1.find((u) => !isIvrUtterance(u.text));
    const t0 = firstNonIvr0?.start;
    const t1 = firstNonIvr1?.start;
    if (typeof t0 === 'number' && typeof t1 === 'number' && Math.abs(t0 - t1) > 0.05) {
      managerChannel = t0 <= t1 ? 0 : 1;
    } else {
      managerChannel = 0;
    }
  }

  const hasValidTimestamps =
    clean0.some((s) => typeof s.start === 'number' && s.start > 0) ||
    clean1.some((s) => typeof s.start === 'number' && s.start > 0);

  type TaggedSegment = { role: 'Менеджер' | 'Клиент'; text: string; start: number; seq: number };
  const tagged: TaggedSegment[] = [];

  if (hasValidTimestamps) {
    clean0.forEach((s, idx) => {
      tagged.push({
        role: managerChannel === 0 ? 'Менеджер' : 'Клиент',
        text: s.text,
        start: typeof s.start === 'number' ? s.start : idx * 2,
        seq: idx,
      });
    });
    clean1.forEach((s, idx) => {
      tagged.push({
        role: managerChannel === 1 ? 'Менеджер' : 'Клиент',
        text: s.text,
        start: typeof s.start === 'number' ? s.start : idx * 2 + 0.5,
        seq: idx,
      });
    });
    tagged.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.seq - b.seq));
  } else {
    // Если ASR не вернул таймкоды сегментов, чередуем реплики, начиная с канала менеджера
    const mgrSegs = managerChannel === 0 ? clean0 : clean1;
    const cliSegs = managerChannel === 0 ? clean1 : clean0;
    const mgrLines = mgrSegs.flatMap((s) => s.text.split(/\n+/).map((l) => l.trim()).filter(Boolean));
    const cliLines = cliSegs.flatMap((s) => s.text.split(/\n+/).map((l) => l.trim()).filter(Boolean));
    const maxLen = Math.max(mgrLines.length, cliLines.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < mgrLines.length) {
        tagged.push({ role: 'Менеджер', text: mgrLines[i], start: i * 2, seq: i * 2 });
      }
      if (i < cliLines.length) {
        tagged.push({ role: 'Клиент', text: cliLines[i], start: i * 2 + 1, seq: i * 2 + 1 });
      }
    }
  }

  const finalLines: string[] = [];
  for (const item of tagged) {
    const cleanText = item.text.replace(/^(?:Менеджер|Клиент|Администратор|Оператор|Автоинформатор)\s*:\s*/i, '').trim();
    if (!cleanText) continue;
    if (isIvrUtterance(cleanText)) {
      finalLines.push(`Автоинформатор: ${cleanText}`);
      continue;
    }
    const { ivr, rest } = extractIvrPrefix(cleanText);
    if (ivr) finalLines.push(`Автоинформатор: ${ivr}`);
    if (rest) finalLines.push(`${item.role}: ${rest}`);
  }

  return finalLines.join('\n');
}

/**
 * П. 3.6 ТЗ: детекция пауз в аудио через ffmpeg silencedetect.
 * Возвращает список времён (в секундах) середин обнаруженных пауз.
 */
export function detectSilenceMidpoints(buffer: Buffer): number[] {
  try {
    const tempDir = path.join(process.cwd(), 'temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const inPath = path.join(tempDir, `sil-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    fs.writeFileSync(inPath, buffer);
    const out = execSync(
      `ffmpeg -i "${inPath}" -af silencedetect=noise=${SILENCE_NOISE_DB}:d=${SILENCE_MIN_DURATION} -f null - 2>&1`,
      { timeout: 30000 }
    );
    try { fs.unlinkSync(inPath); } catch {}

    const text = out.toString();
    const starts: number[] = [];
    const ends: number[] = [];
    const startRe = /silence_start:\s*([0-9.]+)/g;
    const endRe = /silence_end:\s*([0-9.]+)/g;
    let m: RegExpExecArray | null;
    while ((m = startRe.exec(text)) !== null) starts.push(parseFloat(m[1]));
    while ((m = endRe.exec(text)) !== null) ends.push(parseFloat(m[1]));

    const midpoints: number[] = [];
    for (let i = 0; i < starts.length; i++) {
      // Если silence_end не найден (тишина до конца файла) — берём начало паузы
      const end = ends[i] !== undefined ? ends[i] : starts[i];
      midpoints.push((starts[i] + end) / 2);
    }
    return midpoints;
  } catch (err: any) {
    console.warn('[SpeechKit] Ошибка детекции пауз (silencedetect):', err.message);
    return [];
  }
}

/**
 * П. 3.6 ТЗ: вычисление точек резки по паузам.
 * Для каждой границы кратной SEGMENT_SECONDS ищет ближайшую паузу
 * в допустимом диапазоне смещения. Если пауз нет — граница остаётся
 * на таймерной позиции (fallback на прежнее поведение).
 */
export function computeSilenceCutPoints(midpoints: number[], totalDuration: number): number[] {
  const cutPoints: number[] = [];
  let boundary = SEGMENT_SECONDS;
  while (boundary < totalDuration - SEGMENT_SECONDS * 0.5) {
    const lo = boundary - CUT_POINT_BACK_TOLERANCE;
    const hi = boundary + CUT_POINT_FORWARD_TOLERANCE;
    const candidates = midpoints.filter(mp => mp >= lo && mp <= hi);
    if (candidates.length > 0) {
      const nearest = candidates.reduce((best, cur) =>
        Math.abs(cur - boundary) < Math.abs(best - boundary) ? cur : best
      );
      cutPoints.push(nearest);
    } else {
      cutPoints.push(boundary); // Fallback: резать по таймеру
    }
    boundary += SEGMENT_SECONDS;
  }
  return cutPoints;
}

/**
 * Разбиение аудиозаписи на сегменты в формате Ogg Opus.
 * П. 3.6 ТЗ: резка выполняется по паузам (ближайшая тишина к границе
 * 24-секундного окна), чтобы не обрывать слова на стыках сегментов.
 * Fallback: если детекция пауз недоступна или пауз не найдено —
 * прежняя нарезка строго по таймеру (-segment_time).
 */
export function splitAudioIntoOpusChunks(buffer: Buffer, chunkSeconds: number = SEGMENT_SECONDS): Buffer[] {
  const chunks: Buffer[] = [];
  let tempDir = '';
  try {
    tempDir = path.join(process.cwd(), 'temp', `chunks-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const inPath = path.join(tempDir, 'source.tmp');
    fs.writeFileSync(inPath, buffer);

    const duration = getAudioDuration(buffer);
    const midpoints = duration > 0 ? detectSilenceMidpoints(buffer) : [];
    const cutPoints = midpoints.length > 0 ? computeSilenceCutPoints(midpoints, duration) : [];
    const timesArg = cutPoints.length > 0 ? cutPoints.join(',') : null;

    if (timesArg) {
      console.log(`[SpeechKit] Нарезка по паузам: ${cutPoints.length} границ (${timesArg})`);
      execSync(
        `ffmpeg -y -i "${inPath}" -vn -c:a libopus -b:a 24k -ar 16000 -ac 1 -f segment -segment_times ${timesArg} "${path.join(tempDir, 'chunk_%03d.ogg')}" 2>/dev/null`,
        { timeout: 60000 }
      );
    } else {
      console.log('[SpeechKit] Нарезка по таймеру (паузы не найдены или детекция недоступна)');
      execSync(
        `ffmpeg -y -i "${inPath}" -vn -c:a libopus -b:a 24k -ar 16000 -ac 1 -f segment -segment_time ${chunkSeconds} "${path.join(tempDir, 'chunk_%03d.ogg')}" 2>/dev/null`,
        { timeout: 60000 }
      );
    }

    const files = fs.readdirSync(tempDir).filter(f => f.startsWith('chunk_') && f.endsWith('.ogg')).sort();
    for (const f of files) {
      chunks.push(fs.readFileSync(path.join(tempDir, f)));
    }
  } catch (err: any) {
    console.warn('[SpeechKit] Ошибка ffmpeg разбиения аудио на Opus-сегменты:', err.message);
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
  return chunks;
}

/**
 * Разбиение аудиозаписи на WAV-сегменты (16 кГц моно 16-bit PCM) по паузам.
 * Используется для sber/GigaASR и GigaAM v3, где WAV PCM поддерживается без ограничений кодеков.
 */
export function splitAudioIntoWavChunks(buffer: Buffer, chunkSeconds: number = SEGMENT_SECONDS): Buffer[] {
  const chunks: Buffer[] = [];
  let tempDir = '';
  try {
    tempDir = path.join(process.cwd(), 'temp', `wav-chunks-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const inPath = path.join(tempDir, 'source.tmp');
    fs.writeFileSync(inPath, buffer);

    const duration = getAudioDuration(buffer);
    const midpoints = duration > 0 ? detectSilenceMidpoints(buffer) : [];
    const cutPoints = midpoints.length > 0 ? computeSilenceCutPoints(midpoints, duration) : [];
    const timesArg = cutPoints.length > 0 ? cutPoints.join(',') : null;

    if (timesArg) {
      console.log(`[Audio] Нарезка WAV 16кГц по паузам: ${cutPoints.length} границ (${timesArg})`);
      execSync(
        `ffmpeg -y -i "${inPath}" -vn -acodec pcm_s16le -ar 16000 -ac 1 -f segment -segment_times ${timesArg} "${path.join(tempDir, 'chunk_%03d.wav')}" 2>/dev/null`,
        { timeout: 60000 }
      );
    } else {
      console.log(`[Audio] Нарезка WAV 16кГц по таймеру (${chunkSeconds}с)`);
      execSync(
        `ffmpeg -y -i "${inPath}" -vn -acodec pcm_s16le -ar 16000 -ac 1 -f segment -segment_time ${chunkSeconds} "${path.join(tempDir, 'chunk_%03d.wav')}" 2>/dev/null`,
        { timeout: 60000 }
      );
    }

    const files = fs.readdirSync(tempDir).filter(f => f.startsWith('chunk_') && f.endsWith('.wav')).sort();
    for (const f of files) {
      chunks.push(fs.readFileSync(path.join(tempDir, f)));
    }
  } catch (err: any) {
    console.warn('[Audio] Ошибка ffmpeg разбиения аудио на WAV-сегменты:', err.message);
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
  return chunks;
}

/**
 * Проверяет, является ли распознавание dual-mono (когда в оба канала записан один и тот же звук)
 */
export function isDualMonoChunks(chunks: any[]): boolean {
  if (!chunks || !Array.isArray(chunks) || chunks.length === 0) return false;

  const ch1 = chunks.filter(c => Number(c.channelTag) === 1);
  const ch2 = chunks.filter(c => Number(c.channelTag) === 2);

  if (ch1.length === 0 || ch2.length === 0) {
    return false; // Только один канал
  }

  const texts1 = ch1.map(c => (c.alternatives?.[0]?.text || '').trim().toLowerCase()).filter(Boolean);
  const texts2 = ch2.map(c => (c.alternatives?.[0]?.text || '').trim().toLowerCase()).filter(Boolean);

  if (texts1.length === 0 || texts2.length === 0) return false;

  // Проверяем, сколько фраз из канала 1 имеют дубликат в канале 2
  let duplicateCount = 0;
  for (const t1 of texts1) {
    if (texts2.some(t2 => t1 === t2 || calculateTextSimilarity(t1, t2) > 0.6)) {
      duplicateCount++;
    }
  }

  const matchRatio = duplicateCount / Math.min(texts1.length, texts2.length);
  return matchRatio >= 0.25; // Если 25%+ фраз одинаковы, это dual-mono
}

/**
 * Интеллектуальное разделение ролей (Менеджер / Клиент) для моно-диалога
 * П. 3.5 ТЗ: дедупликация через shouldMergeDuplicate — короткие фразы
 * (менее 3 слов) не считаются дубликатами и никогда не удаляются.
 */
export function diarizeMonoUtterances(
  utterances: { text: string; startTime?: number; endTime?: number }[]
): string {
  if (!utterances || utterances.length === 0) return '';

  // 1. Устраняем последовательные дубликаты / эхо
  const cleanList: string[] = [];
  for (let i = 0; i < utterances.length; i++) {
    const rawText = utterances[i].text.trim();
    if (!rawText) continue;

    if (cleanList.length > 0) {
      const prev = cleanList[cleanList.length - 1];
      // П. 3.5 ТЗ: короткие повторы ("Да", "Да") сохраняются
      if (shouldMergeDuplicate(rawText, prev)) {
        // Оставляем более полную фразу
        if (rawText.length > prev.length) {
          cleanList[cleanList.length - 1] = rawText;
        }
        continue;
      }
    }
    cleanList.push(rawText);
  }

  if (cleanList.length === 0) return '';

  return refineTranscriptRoles(cleanList.join('\n'));
}

function getChunkTimes(chunk: any): { startTime: number; endTime: number } {
  if (chunk.startMs !== undefined && chunk.startMs !== null) {
    const start = (Number(chunk.startMs) || 0) / 1000;
    const end = ((Number(chunk.startMs) || 0) + (Number(chunk.lengthMs) || 0)) / 1000;
    return { startTime: start, endTime: end };
  }
  const words = chunk.alternatives?.[0]?.words;
  if (Array.isArray(words) && words.length > 0) {
    const startStr = words[0]?.startTime || '0s';
    const endStr = words[words.length - 1]?.endTime || '0s';
    const start = parseFloat(String(startStr).replace('s', '')) || 0;
    const end = parseFloat(String(endStr).replace('s', '')) || 0;
    return { startTime: start, endTime: end };
  }
  return { startTime: 0, endTime: 0 };
}

export interface SpeechKitTranscribeOptions {
  skipRoleRefinement?: boolean;
  isPreparedWav?: boolean;
  onTimedUtterances?: (utterances: TimedUtterance[]) => void;
}

export function buildTranscript(chunks: any[], options?: SpeechKitTranscribeOptions): string {
  if (!chunks || !Array.isArray(chunks) || chunks.length === 0) {
    return '';
  }

  // Проверка: это dual-mono (одинаковый звук в двух каналах) или один канал?
  if (isDualMonoChunks(chunks)) {
    console.log('[SpeechKit] Обнаружена одноканальная/дублированная аудиозапись (dual-mono). Исключаем дублирование каналов и применяем ролевую диаризацию.');
    // Берём только сегменты первого канала
    const ch1Chunks = chunks
      .filter(c => Number(c.channelTag) === 1)
      .map(c => {
        const times = getChunkTimes(c);
        return {
          text: (c.alternatives?.[0]?.text || '').trim(),
          startTime: times.startTime,
          endTime: times.endTime,
        };
      })
      .filter(s => s.text.length > 0)
      .sort((a, b) => a.startTime - b.startTime);

    return diarizeMonoUtterances(ch1Chunks);
  }

  // Проверяем, есть ли только 1 канал
  const uniqueChannels = new Set(chunks.map(c => Number(c.channelTag)));
  if (uniqueChannels.size <= 1) {
    const monoChunks = chunks
      .map(c => {
        const times = getChunkTimes(c);
        return {
          text: (c.alternatives?.[0]?.text || '').trim(),
          startTime: times.startTime,
          endTime: times.endTime,
        };
      })
      .filter(s => s.text.length > 0)
      .sort((a, b) => a.startTime - b.startTime);

    if (options?.onTimedUtterances) {
      options.onTimedUtterances(
        monoChunks.map((c) => ({ text: c.text, start: c.startTime, end: c.endTime }))
      );
    }
    if (options?.skipRoleRefinement) {
      return monoChunks.map((c) => c.text).join('\n');
    }
    return diarizeMonoUtterances(monoChunks);
  }

  // Истинный стерео-режим (2 независимых аудиоканала)
  // П. 3.9 ТЗ: соответствие канала и роли берётся из CHANNEL_ROLE_MAP,
  // а не зашивается в код — у разных настроек АТС первый канал может
  // принадлежать клиенту.
  const segments: TranscriptSegment[] = chunks
    .map(chunk => {
      const channel = Number(chunk.channelTag);
      const speaker: 'manager' | 'client' = CHANNEL_ROLE_MAP[channel] || 'client';
      const text = chunk.alternatives?.[0]?.text || '';
      const times = getChunkTimes(chunk);
      return { speaker, text: text.trim(), startTime: times.startTime, endTime: times.endTime };
    })
    .filter(s => s.text.length > 0);

  if (segments.length === 0) {
    return '';
  }

  // Sort chronologically by start time so the dialogue flows naturally
  segments.sort((a, b) => a.startTime - b.startTime);

  const stereoLines: string[] = [];
  for (const s of segments) {
    if (isIvrUtterance(s.text)) {
      stereoLines.push(`Автоинформатор: ${s.text}`);
      continue;
    }
    const { ivr, rest } = extractIvrPrefix(s.text);
    if (ivr) {
      stereoLines.push(`Автоинформатор: ${ivr}`);
    }
    if (rest) {
      stereoLines.push(`${s.speaker === 'manager' ? 'Менеджер' : 'Клиент'}: ${rest}`);
    }
  }

  return stereoLines.join('\n');
}

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 2000;

export async function transcribeWithRetry(
  audioBuffer: Buffer,
  options?: SpeechKitTranscribeOptions
): Promise<string> {
  try {
    return await withSttRetry(
      () => transcribeWithSpeechKit(audioBuffer, options),
      {
        providerName: 'Yandex SpeechKit',
        operationName: 'transcribe',
        maxAttempts: MAX_RETRIES,
        baseDelayMs: BASE_DELAY_MS,
        maxDelayMs: 16000,
        shouldRetry: (err) => isTransientSttError(err),
      }
    );
  } catch (error: any) {
    const detail = formatSttNetworkError(error);
    const attempts = typeof error?.sttAttempts === 'number' ? error.sttAttempts : MAX_RETRIES;
    console.error(`[SpeechKit] Транскрибация завершилась ошибкой (попыток: ${attempts}):`, detail);
    const wrapped: any = new Error(
      attempts > 1
        ? `SpeechKit недоступен после ${attempts} попыток: ${detail}`
        : `SpeechKit недоступен: ${detail}`
    );
    if (error?.status) wrapped.status = error.status;
    if (error?.response?.status) wrapped.status = error.response.status;
    if (error?.code) wrapped.code = error.code;
    wrapped.cause = error;
    throw wrapped;
  }
}

/**
 * П. 3.1 ТЗ: карта соответствия формата аудио и спецификации асинхронного запроса.
 * sampleRateHertz задаётся только для LPCM (по документации SpeechKit для MP3/OGG
 * параметр не указывается).
 */
const ASYNC_ENCODING_MAP = {
  mp3: { audioEncoding: 'MP3' } as Record<string, unknown>,
  oggopus: { audioEncoding: 'OGG_OPUS' } as Record<string, unknown>,
  lpcm: { audioEncoding: 'LPCM', sampleRateHertz: LPCM_SAMPLE_RATE_HERTZ } as Record<string, unknown>,
};

const AUDIO_FORMAT_EXTENSIONS = {
  mp3: '.mp3',
  oggopus: '.ogg',
  lpcm: '.wav',
} as const;

export async function transcribeWithSpeechKit(
  audioBuffer: Buffer,
  options?: SpeechKitTranscribeOptions
): Promise<string> {
  if (!isYandexAuthConfigured()) {
    throw new Error('Yandex Cloud SpeechKit не настроен: укажите API-ключ (YC_API_KEY) или загрузите authorized_key.json в разделе настроек системы');
  }

  const authHeader = await getYandexAuthHeader();
  const bucket = getYandexStorageBucket();
  const audioFormat = detectAudioFormat(audioBuffer);
  const duration = getAudioDuration(audioBuffer);
  console.log(`[SpeechKit] Подготовка аудиозаписи (${Math.round(audioBuffer.length / 1024)} КБ, ${duration.toFixed(1)} сек., формат: ${audioFormat})`);

  // 1. Если настроен Yandex Object Storage и запись длиннее 25 секунд, используем асинхронное двухканальное распознавание
  if (bucket && duration >= 25) {
    try {
      // П. 3.1 ТЗ: расширение объекта соответствует фактическому формату,
      // а не всегда .mp3
      const objectKey = `audio/${Date.now()}-${Math.random().toString(36).slice(2)}${AUDIO_FORMAT_EXTENSIONS[audioFormat]}`;
      await uploadToObjectStorage(audioBuffer, objectKey);
      const audioUri = `https://storage.yandexcloud.net/${bucket}/${objectKey}`;

      try {
        return await requestAndPollLongRunning(audioUri, authHeader, audioFormat, options);
      } finally {
        await deleteFromObjectStorage(objectKey).catch(err =>
          console.error('[Object Storage] Ошибка удаления временного аудиофайла:', err.message)
        );
      }
    } catch (asyncErr: any) {
      console.warn('[SpeechKit] Ошибка асинхронного распознавания через Object Storage:', asyncErr.message);
      console.log('[SpeechKit] Переключение на синхронное распознавание...');
    }
  }

  // 2. Перед синхронным распознаванием проверяем: если запись стерео — разделяем на два моно-канала
  const channelsCount = options?.isPreparedWav ? 1 : probeAudioChannels(audioBuffer);
  if (channelsCount >= 2) {
    const split = splitStereoToMonoWavChannels(audioBuffer);
    if (split && !split.isDualMono) {
      console.log(`[SpeechKit Sync] Стереозапись (${channelsCount} канала) разделена на 2 моно-канала для раздельного распознавания`);
      const transcribeMonoWavChannel = async (wavBuf: Buffer): Promise<TimedUtterance[]> => {
        const chDur = getAudioDuration(wavBuf);
        if (chDur > 0 && chDur < 28) {
          const ogg = convertToOggOpus(wavBuf);
          if (ogg) {
            const text = await transcribeSynchronous(ogg, authHeader, 'oggopus');
            return text && text.trim() ? [{ text: text.trim(), start: 0, end: chDur }] : [];
          }
        }
        const chChunks = splitAudioIntoOpusChunks(wavBuf);
        const out: TimedUtterance[] = [];
        for (let idx = 0; idx < chChunks.length; idx++) {
          try {
            const text = await transcribeSynchronous(chChunks[idx], authHeader, 'oggopus');
            if (text && text.trim()) {
              out.push({ text: text.trim(), start: idx * SEGMENT_SECONDS, end: (idx + 1) * SEGMENT_SECONDS });
            }
          } catch (chunkErr: any) {
            console.warn(`[SpeechKit Sync Channel] Ошибка сегмента ${idx + 1}/${chChunks.length}:`, chunkErr.message);
          }
        }
        return out;
      };

      try {
        const [ch0Segs, ch1Segs] = await Promise.all([
          transcribeMonoWavChannel(split.ch0),
          transcribeMonoWavChannel(split.ch1),
        ]);
        const merged = mergeDualChannelTranscripts(ch0Segs, ch1Segs);
        if (merged.trim()) {
          return merged;
        }
      } catch (stereoErr: any) {
        console.warn('[SpeechKit Sync] Ошибка раздельного распознавания каналов, переключение на моно:', stereoErr.message);
      }
    }
  }

  // 3. Моно-режим: если запись короче 28 секунд (лимит синхронного SpeechKit v1 — строго менее 30 секунд):
  // Конвертируем в нативный OGG Opus и распознаем напрямую
  if (duration > 0 && duration < 28) {
    try {
      const oggBuf = convertToOggOpus(audioBuffer);
      if (oggBuf) {
        const result = await transcribeSynchronous(oggBuf, authHeader, 'oggopus');
        if (result && result.trim()) {
          const trimmed = result.trim();
          options?.onTimedUtterances?.([{ text: trimmed, start: 0, end: duration }]);
          return options?.skipRoleRefinement ? trimmed : refineTranscriptRoles(trimmed);
        }
      }
    } catch (syncErr: any) {
      console.warn('[SpeechKit] Прямое распознавание OGG Opus завершилось с ошибкой:', syncErr.message);
    }
  }

  // 4. Для длинных разговоров (или если прямое распознавание не сработало):
  // Разделение на сегменты (п. 3.6 ТЗ: по паузам, с fallback на таймер),
  // гарантирует отсутствие ошибки 400 "audio duration should be less than 30s"
  console.log(`[SpeechKit] Разделение аудио (${duration.toFixed(1)} сек.) на сегменты для пошагового распознавания...`);
  const chunks = splitAudioIntoOpusChunks(audioBuffer);
  if (chunks.length > 0) {
    const chunkTexts: string[] = [];
    const timedUtts: TimedUtterance[] = [];
    let chunkOffsetSec = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunkDur = getAudioDuration(chunks[i]) || SEGMENT_SECONDS;
      try {
        const text = await transcribeSynchronous(chunks[i], authHeader, 'oggopus');
        if (text && text.trim()) {
          const clean = text.trim();
          chunkTexts.push(clean);
          timedUtts.push({ text: clean, start: chunkOffsetSec, end: chunkOffsetSec + chunkDur });
        }
      } catch (chunkErr: any) {
        console.warn(`[SpeechKit] Ошибка распознавания сегмента ${i + 1}/${chunks.length}:`, chunkErr.message);
      }
      chunkOffsetSec += chunkDur;
    }
    if (chunkTexts.length > 0) {
      // П. 3.2 ТЗ: склейка ТОЛЬКО через '\n'. Прежний join(' ') давал одну
      // гигантскую строку без переносов, из-за чего refineTranscriptRoles
      // (работающий построчно) назначал весь текст одной роли.
      const fullText = chunkTexts.join('\n');
      console.log(`[SpeechKit] Успешно расшифровано ${chunkTexts.length} сегментов (${fullText.length} симв.)`);
      options?.onTimedUtterances?.(timedUtts);
      return options?.skipRoleRefinement ? fullText : refineTranscriptRoles(fullText);
    }
  }

  throw new Error('Не удалось расшифровать аудиозапись через Yandex SpeechKit. Проверьте правильность настроек API-ключа или бакета Object Storage.');
}

async function requestAndPollLongRunning(
  audioUri: string,
  authHeader: string,
  audioFormat: 'mp3' | 'oggopus' | 'lpcm' = 'mp3',
  options?: SpeechKitTranscribeOptions
): Promise<string> {
  const folderId = getYandexFolderId();
  // Важно: в API v2 параметр folderId передается внутри JSON тела config.folderId, а не в query string!
  const url = 'https://transcribe.api.cloud.yandex.net/speech/stt/v2/longRunningRecognize';

  console.log(`[SpeechKit] Отправка запроса на асинхронное распознавание: ${audioUri} (формат: ${audioFormat})`);

  // П. 3.1 ТЗ: кодек определяется по фактическому формату (magic bytes),
  // а не зашивается константой 'MP3'. Для LPCM обязателен sampleRateHertz.
  const specification: Record<string, unknown> = {
    languageCode: 'ru-RU',
    model: 'general',
    profanityFilter: false,
    literatureText: true,
    rawResults: false,
    ...(ASYNC_ENCODING_MAP[audioFormat] || ASYNC_ENCODING_MAP.mp3),
  };

  // Для формата MP3 параметр sampleRateHertz не указывается по официальной документации Yandex Cloud
  const startRes = await withSttRetry(
    () =>
      axios.post(
        url,
        {
          config: {
            specification,
            folderId: folderId || undefined,
          },
          audio: {
            uri: audioUri,
          },
        },
        {
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/json',
          },
          timeout: 30000,
        }
      ),
    {
      providerName: 'Yandex SpeechKit',
      operationName: 'longRunningRecognize',
      maxAttempts: 4,
      baseDelayMs: 1000,
      maxDelayMs: 12000,
    }
  );

  const operationId = startRes.data.id;
  if (!operationId) {
    throw new Error('SpeechKit не вернул operationId при запуске асинхронного распознавания');
  }

  console.log(`[SpeechKit] Запущена операция распознавания: ${operationId}. Ожидание результатов...`);

  // П. 3.3 ТЗ: поллинг до MAX_POLL_ITERATIONS (~10 минут) — записи
  // длительностью 15-30 минут SpeechKit обрабатывает дольше 3 минут.
  for (let i = 0; i < MAX_POLL_ITERATIONS; i++) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
    const poll = await withSttRetry(
      () =>
        axios.get(
          `https://operation.api.cloud.yandex.net/operations/${operationId}`,
          { headers: { Authorization: authHeader }, timeout: 15000 }
        ),
      {
        providerName: 'Yandex SpeechKit',
        operationName: 'operations:poll',
        maxAttempts: 4,
        baseDelayMs: 1000,
        maxDelayMs: 10000,
      }
    );

    if (poll.data.done) {
      if (poll.data.error) {
        throw new Error(`SpeechKit error: ${JSON.stringify(poll.data.error)}`);
      }
      const chunks = poll.data.response?.chunks || [];
      const transcript = buildTranscript(chunks, options);
      console.log(`[SpeechKit] Операция ${operationId} успешно завершена (${chunks.length} сегментов)`);
      return transcript;
    }
  }

  // П. 3.3 ТЗ: при таймауте печатаем operationId, чтобы операцию можно
  // было допросить вручную (деньги за обработку не пропадают).
  console.error(
    `[SpeechKit] Таймаут поллинга операции (${(MAX_POLL_ITERATIONS * POLL_INTERVAL_MS / 1000 / 60).toFixed(0)} мин). ` +
    `Операция ${operationId} может быть ещё активна: https://operation.api.cloud.yandex.net/operations/${operationId}`
  );
  throw new Error(`SpeechKit: таймаут поллинга операции распознавания (${MAX_POLL_ITERATIONS * POLL_INTERVAL_MS / 1000} секунд). operationId: ${operationId}`);
}

async function transcribeSynchronous(
  audioBuffer: Buffer,
  authHeader: string,
  format: 'oggopus' | 'lpcm' = 'oggopus'
): Promise<string> {
  const folderId = getYandexFolderId();
  const query = new URLSearchParams({
    lang: 'ru-RU',
    topic: 'general',
    profanityFilter: 'false',
    format: format,
  });
  if (folderId) {
    query.set('folderId', folderId);
  }

  const syncRes = await withSttRetry(
    () =>
      axios.post(
        `https://stt.api.cloud.yandex.net/speech/v1/stt:recognize?${query.toString()}`,
        audioBuffer,
        {
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/octet-stream',
          },
          timeout: 120000,
        }
      ),
    {
      providerName: 'Yandex SpeechKit',
      operationName: 'stt:recognize',
      maxAttempts: 4,
      baseDelayMs: 1000,
      maxDelayMs: 12000,
    }
  );

  // П. 3.4 ТЗ: различаем три исхода.
  // 1. Ошибка API в теле 200-ответа — НЕ маскируется под "тишину",
  //    логируется и пробрасывается как ошибка.
  // 2. Пустой результат без ошибки — возвращается пустая строка с
  //    предупреждением в лог (возможна тишина в записи).
  // 3. Валидный текст — возвращается как есть.
  if (syncRes.data?.error) {
    const apiError = `SpeechKit вернул ошибку в ответе синхронного распознавания: ${JSON.stringify(syncRes.data.error)}`;
    console.error(`[SpeechKit] ${apiError}`);
    throw new Error(apiError);
  }

  if (syncRes.data?.result) {
    return syncRes.data.result;
  }

  console.warn('[SpeechKit] Синхронное распознавание вернуло пустой результат (без ошибки в ответе). Возможна тишина в записи.');
  return '';
}
