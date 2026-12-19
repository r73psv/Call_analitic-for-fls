/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'crypto';
import path from 'path';
import { CallRecord, HallAudioSource, HallRecorderKeyConfig } from '../types.js';
import { detectAudioFormat, getAudioDuration } from './speechkit.js';
import { resolveReportTimeZone, zonedWallClockToSalonTimestamps } from './vkDailyReport.js';

export const HALL_DEFAULT_MAX_FILE_MB = 200;
export const HALL_MAX_FILE_SIZE_BYTES = HALL_DEFAULT_MAX_FILE_MB * 1024 * 1024; // 200 МБ
export const HALL_DEFAULT_MAX_SEGMENTS = 40;
export const HALL_DEFAULT_SEGMENT_SECONDS = 1800; // 30 минут (реестр ENV: HALL_SEGMENT_SECONDS=1800)
export const HALL_DEFAULT_SEGMENT_OVERLAP = 60; // 60 секунд (реестр ENV: HALL_SEGMENT_OVERLAP=60)
export const HALL_SEGMENTATION_THRESHOLD_SECONDS = 1800; // 30 минут
export const HALL_DEFAULT_MAX_DURATION_HOURS = 13;
export const HALL_MAX_DURATION_SECONDS = HALL_DEFAULT_MAX_DURATION_HOURS * 3600; // 13 часов (46800 сек)
export const HALL_DEFAULT_INBOX_PREFIX = 'hall-inbox/';
export const HALL_DEFAULT_ID = 'hall-default';
export const HALL_DEFAULT_S3_KEY_PATTERN = 'hall-inbox/${device_id}/YYYYMMDD_HHMMSS_${uuid}<ext>';
export const HALL_DEFAULT_INBOX_POLL_INTERVAL_MIN = 5;
export const HALL_INBOX_POLL_INTERVAL_MS = HALL_DEFAULT_INBOX_POLL_INTERVAL_MIN * 60 * 1000; // 5 минут
export const HALL_DEFAULT_PAIR_WAIT_MINUTES = 120; // Ожидание парного трека ПК-рекордера (мин)
export const HALL_DEFAULT_COVERAGE_GAP_MINUTES = 20; // Порог «паузы покрытия» (подзарядка передатчика, мин)
export const HALL_DEFAULT_COVERAGE_MAX_GAP_RATIO_PCT = 30; // Порог «неполное покрытие смены» (%)
export const HALL_DEFAULT_CLASS_MIN_WORDS = 20; // Порог слов H-A/H-B
export const HALL_DEFAULT_CONCURRENCY = 1; // Последовательная FIFO-очередь

export const HALL_LONG_RECORDING_ERROR =
  'Запись длиннее 13 часов — вероятно, диктофон забыли выключить';

export const HALL_CONFIRMATION_STATUS_LABEL = 'Требует подтверждения';
export const HALL_MISSING_PAIR_NOTE = 'второй трек не получен';
export const HALL_COVERAGE_PAUSE_LABEL = 'пауза покрытия';
export const HALL_INCOMPLETE_COVERAGE_LABEL = 'неполное покрытие смены';
export const HALL_NO_SPEECH_STATUS_LABEL = 'Речь не обнаружена';
export const HALL_NO_SPEECH_MESSAGE =
  'Аудиозапись не содержит разборчивой речи — оценка качества менеджера не проводилась';
export const HALL_NO_SPEECH_TRANSCRIPT =
  'Аудиозапись не содержит разборчивой речи (тишина или звуковой сигнал).';

export type HallAudioFileFormat = 'wav' | 'mp3' | 'm4a';
export type PcRecorderRxChannel = 'rx1' | 'rx2';

/**
 * Определяет, является ли строка/вердикт ASR сообщением об отсутствии разборчивой речи
 * (тишина, фоновая музыка или звуковой сигнал), а не техническим сбоем провайдера.
 */
export function isAsrNoSpeechMessage(text?: string | null): boolean {
  const raw = String(text || '').trim().toLowerCase();
  if (!raw) return false;
  return (
    raw.includes('не содержит разборчивой речи') ||
    raw.includes('тишина или звуковой сигнал') ||
    raw.includes('речь не обнаружена') ||
    raw.includes('отсутствует разборчивая речь') ||
    raw.includes('отсутствует речь') ||
    raw.includes('вернуло пустой текст') ||
    raw.includes('пустой результат распознавания') ||
    raw === 'empty_audio'
  );
}

/**
 * Проверяет, содержит ли стенограмма зальной записи реальную разборчивую речь.
 * Возвращает `true`, если речь отсутствует (пустая строка, вердикт ASR «нет речи»
 * или только таймкоды/метки дикторов/шума без слов).
 * НЕ маскирует технические ошибки STT (404/503/таймауты/ошибки авторизации).
 */
export function isHallTranscriptNoSpeech(
  transcript?: string | null,
  sttErrorReason?: string | null,
  asrFailReason?: string | null
): boolean {
  if (asrFailReason === 'empty_audio') return true;

  const rawTranscript = String(transcript || '').trim();
  const rawError = String(sttErrorReason || '').trim();

  if (isAsrNoSpeechMessage(rawTranscript)) return true;

  // Убираем таймкоды, служебные маркеры сегментов, метки ролей и теги шума/музыки
  const stripped = rawTranscript
    .replace(/\[\d{1,3}:\d{2}(?::\d{2})?\]/g, ' ')
    .replace(/\[?\s*сегмент\s+\d+\s+не\s+расшифрован[^\]]*\]?/gi, ' ')
    .replace(/(?:^|\n)\s*(?:менеджер|гость|оператор|клиент|сотрудник|собеседник|спикер\s*\d*)\s*:/gi, ' ')
    .replace(/\[(?:музыка|тишина|шум|фоновый\s+шум|аплодисменты|смех|гудки|пауза|неразборчиво|music|silence|noise|applause)[^\]]*\]/gi, ' ')
    .replace(/\((?:музыка|тишина|шум|фоновый\s+шум|гудки|пауза|неразборчиво|music|silence|noise)[^)]*\)/gi, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim();

  const speechWords = stripped
    .split(/\s+/)
    .filter((w) => w.length >= 2 && /\p{L}/u.test(w));

  if (speechWords.length > 0) {
    return false;
  }

  // Если текста речи нет, но была техническая ошибка STT (не вердикт «нет речи») — это технический сбой, а не no_speech
  if (rawError && !isAsrNoSpeechMessage(rawError)) {
    return false;
  }

  return true;
}

/**
 * Формирует чистую структуру обновления CallRecord для зальной записи без разборчивой речи (`no_speech`):
 * - без вызова GigaChat, без резюме, без Next Steps, без тегов и без оценки по 10-балльной шкале;
 * - исключается из VK-алертов и средних показателей оценки менеджеров.
 */
export function buildHallNoSpeechCallUpdate(params?: {
  transcript?: string;
  engine?: string;
  hallPipelineMeta?: Partial<CallRecord>;
}): Partial<CallRecord> {
  const cleanMsg =
    params?.transcript && isAsrNoSpeechMessage(params.transcript)
      ? params.transcript.trim()
      : HALL_NO_SPEECH_TRANSCRIPT;

  return {
    status: 'no_speech',
    transcription_status: HALL_NO_SPEECH_STATUS_LABEL,
    hall_status_label: HALL_NO_SPEECH_STATUS_LABEL,
    hall_class: undefined,
    hall_record_class: undefined,
    hall_consultation: undefined,
    transcript: cleanMsg,
    summary: '',
    booking_status: 'не применимо',
    structured_summary: undefined,
    evaluation: undefined,
    criteria_scores: undefined,
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'нейтральный',
      tone_manager: 'нейтральный',
      call_outcome: 'речь не обнаружена',
      booking_status: 'не применимо',
      client_issue: HALL_NO_SPEECH_MESSAGE,
    },
    trigger_phrases: [],
    recommendations: [],
    tags: [],
    next_steps: [],
    next_steps_items: [],
    operator_score: null,
    operator_comment: '',
    operator_mistakes: [],
    missed_opportunities: undefined,
    verification_report: undefined,
    verification_flags: undefined,
    summary_source: undefined,
    mistakes_source: undefined,
    feedback_source: undefined,
    feedback_reason: undefined,
    fallback_reason: undefined,
    error_message: undefined,
    ...(params?.engine ? { transcription_engine: params.engine } : {}),
    ...(params?.hallPipelineMeta || {}),
  };
}

export function getHallAudioMimeType(format?: HallAudioFileFormat | null): string {
  if (format === 'wav') return 'audio/wav';
  if (format === 'm4a') return 'audio/mp4';
  return 'audio/mpeg';
}

/**
 * Проверка сигнатуры контейнера ISO BMFF / MP4 / M4A: байты 4–7 равны 'ftyp' (0x66 0x74 0x79 0x70).
 * Исключает заголовки RIFF (WAV) и OggS (OGG).
 */
export function isMp4FtypBuffer(buffer?: Buffer | null): boolean {
  if (!buffer || buffer.length < 8) return false;
  const isRiff =
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46;
  const isOgg =
    buffer[0] === 0x4f &&
    buffer[1] === 0x67 &&
    buffer[2] === 0x67 &&
    buffer[3] === 0x53;
  if (isRiff || isOgg) return false;

  return (
    buffer[4] === 0x66 && // f
    buffer[5] === 0x74 && // t
    buffer[6] === 0x79 && // y
    buffer[7] === 0x70 // p
  );
}

export const HALL_FORMAT_CONFLICT_WARNING = 'конфликт форматов в одной минуте';

export interface ParsedPcRecorderFilename {
  matched: boolean;
  isMonoMix?: boolean;
  rxChannel?: PcRecorderRxChannel;
  deviceId?: 'pc-rx1' | 'pc-rx2' | 'pc-mix';
  role?: 'Менеджер' | 'Гость';
  roleSource?: 'device' | 'mixed';
  hallSource?: 'pc_recorder';
  pairKey?: string;
  startedAt?: string;
  startedAtLocal?: string;
  startedAtTimezone?: string;
  startedAtOffset?: string;
  matchedPattern?: string;
}

export interface ParsedFilenameStartedAt {
  parsed: boolean;
  startedAt?: string;
  startedAtLocal?: string;
  startedAtTimezone?: string;
  startedAtOffset?: string;
  matchedPattern?: string;
  pcRecorder?: ParsedPcRecorderFilename;
}

export interface HallValidationResult {
  valid: boolean;
  sha256: string;
  format?: HallAudioFileFormat;
  fileSizeBytes: number;
  durationSeconds: number;
  segmentCount: number;
  errorCode?:
    | 'empty_file'
    | 'size_exceeded'
    | 'invalid_format'
    | 'duplicate_sha256'
    | 'duration_exceeded_13h'
    | 'segments_exceeded';
  errorMessage?: string;
  duplicateCallId?: string;
  triggerVkAlert?: boolean;
}

export function getHallDefaultId(override?: string): string {
  const raw = (override || process.env.HALL_DEFAULT_ID || HALL_DEFAULT_ID).trim();
  return raw || HALL_DEFAULT_ID;
}

export function getHallS3KeyPattern(): string {
  const raw = (process.env.HALL_S3_KEY_PATTERN || HALL_DEFAULT_S3_KEY_PATTERN).trim();
  return raw || HALL_DEFAULT_S3_KEY_PATTERN;
}

export function getHallInboxPollIntervalMs(): number {
  const rawMin = parseInt(process.env.HALL_INBOX_POLL_INTERVAL_MIN || '', 10);
  const mins =
    Number.isFinite(rawMin) && rawMin >= 1 ? rawMin : HALL_DEFAULT_INBOX_POLL_INTERVAL_MIN;
  return mins * 60 * 1000;
}

export const HALL_DEFAULT_ORPHAN_GRACE_MS = 120_000;

export function getHallOrphanGraceMs(configOverride?: { hallOrphanGraceMs?: number } | null): number {
  const fromConfig = Number(configOverride?.hallOrphanGraceMs);
  if (Number.isFinite(fromConfig) && fromConfig >= 0) {
    return Math.floor(fromConfig);
  }
  const fromEnv = Number(process.env.HALL_ORPHAN_GRACE_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) {
    return Math.floor(fromEnv);
  }
  return HALL_DEFAULT_ORPHAN_GRACE_MS;
}

export function getTtlPolicyDays() {
  const audioRaw = parseInt(process.env.TTL_AUDIO_DAYS || '', 10);
  const transcriptRaw = parseInt(process.env.TTL_TRANSCRIPT_DAYS || '', 10);
  const fullDeleteRaw = parseInt(process.env.TTL_FULL_DELETE_DAYS || '', 10);
  return {
    audioDays: Number.isFinite(audioRaw) && audioRaw >= 1 ? audioRaw : 30,
    transcriptDays: Number.isFinite(transcriptRaw) && transcriptRaw >= 1 ? transcriptRaw : 90,
    fullDeleteDays: Number.isFinite(fullDeleteRaw) && fullDeleteRaw >= 1 ? fullDeleteRaw : 1095,
  };
}

export function getHallRuntimeLimits() {
  const segmentSecRaw = parseInt(process.env.HALL_SEGMENT_SECONDS || '', 10);
  const overlapSecRaw = parseInt(process.env.HALL_SEGMENT_OVERLAP || '', 10);
  const maxSegRaw = parseInt(process.env.HALL_MAX_SEGMENTS || '', 10);
  const maxFileMbRaw = parseInt(process.env.HALL_MAX_FILE_MB || '', 10);
  const maxDurHoursRaw = parseFloat(process.env.HALL_MAX_DURATION_HOURS || '');
  const pairWaitMinRaw = parseInt(process.env.HALL_PAIR_WAIT_MINUTES || '', 10);
  const coverageGapMinRaw = parseInt(process.env.HALL_COVERAGE_GAP_MINUTES || '', 10);
  const coverageMaxGapRatioRaw = parseFloat(process.env.HALL_COVERAGE_MAX_GAP_RATIO || '');
  const classMinWordsRaw = parseInt(process.env.HALL_CLASS_MIN_WORDS || '', 10);
  const pollIntervalMinRaw = parseInt(process.env.HALL_INBOX_POLL_INTERVAL_MIN || '', 10);
  const concurrencyRaw = parseInt(process.env.HALL_CONCURRENCY || '', 10);

  const segmentSeconds =
    Number.isFinite(segmentSecRaw) && segmentSecRaw >= 60 ? segmentSecRaw : HALL_DEFAULT_SEGMENT_SECONDS;
  const overlapSeconds =
    Number.isFinite(overlapSecRaw) && overlapSecRaw >= 0 && overlapSecRaw < segmentSeconds
      ? overlapSecRaw
      : HALL_DEFAULT_SEGMENT_OVERLAP;
  const maxSegments =
    Number.isFinite(maxSegRaw) && maxSegRaw >= 1 ? maxSegRaw : HALL_DEFAULT_MAX_SEGMENTS;
  const maxFileMb =
    Number.isFinite(maxFileMbRaw) && maxFileMbRaw >= 1 ? maxFileMbRaw : HALL_DEFAULT_MAX_FILE_MB;
  const maxDurationHours =
    Number.isFinite(maxDurHoursRaw) && maxDurHoursRaw > 0
      ? maxDurHoursRaw
      : HALL_DEFAULT_MAX_DURATION_HOURS;
  const pairWaitMinutes =
    Number.isFinite(pairWaitMinRaw) && pairWaitMinRaw >= 1
      ? pairWaitMinRaw
      : HALL_DEFAULT_PAIR_WAIT_MINUTES;
  const coverageGapMinutes =
    Number.isFinite(coverageGapMinRaw) && coverageGapMinRaw >= 1
      ? coverageGapMinRaw
      : HALL_DEFAULT_COVERAGE_GAP_MINUTES;
  const coverageMaxGapRatioPct =
    Number.isFinite(coverageMaxGapRatioRaw) && coverageMaxGapRatioRaw > 0 && coverageMaxGapRatioRaw < 100
      ? coverageMaxGapRatioRaw
      : HALL_DEFAULT_COVERAGE_MAX_GAP_RATIO_PCT;
  const classMinWords =
    Number.isFinite(classMinWordsRaw) && classMinWordsRaw >= 1
      ? classMinWordsRaw
      : HALL_DEFAULT_CLASS_MIN_WORDS;
  const inboxPollIntervalMinutes =
    Number.isFinite(pollIntervalMinRaw) && pollIntervalMinRaw >= 1
      ? pollIntervalMinRaw
      : HALL_DEFAULT_INBOX_POLL_INTERVAL_MIN;
  const concurrency =
    Number.isFinite(concurrencyRaw) && concurrencyRaw >= 1
      ? concurrencyRaw
      : HALL_DEFAULT_CONCURRENCY;

  return {
    maxFileSizeMb: maxFileMb,
    maxFileSizeBytes: maxFileMb * 1024 * 1024,
    maxSegments,
    segmentSeconds,
    overlapSeconds,
    pairWaitMinutes,
    coverageGapMinutes,
    coverageMaxGapRatioPct,
    coverageMaxGapRatio: coverageMaxGapRatioPct / 100,
    classMinWords,
    inboxPollIntervalMinutes,
    inboxPollIntervalMs: inboxPollIntervalMinutes * 60 * 1000,
    concurrency,
    maxDurationHours,
    maxDurationSeconds: Math.round(maxDurationHours * 3600),
    defaultHallId: getHallDefaultId(),
    s3KeyPattern: getHallS3KeyPattern(),
    inboxPrefix: getHallInboxPrefix(),
    ttlPolicy: getTtlPolicyDays(),
  };
}

export function getHallInboxPrefix(override?: string): string {
  const raw = (override || process.env.HALL_INBOX_PREFIX || HALL_DEFAULT_INBOX_PREFIX).trim();
  const clean = raw.replace(/^\/+/, '') || HALL_DEFAULT_INBOX_PREFIX;
  return clean.endsWith('/') ? clean : `${clean}/`;
}

export function normalizeHallSource(raw?: string | null): HallAudioSource {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'petlichka' || val === 'lapel' || val === 'петличка') {
    return 'petlichka';
  }
  if (
    val === 'pc_recorder' ||
    val === 'pc-recorder' ||
    val === 'pc' ||
    val === 'пк-рекордер' ||
    val === 'пк' ||
    val === 'laptop'
  ) {
    return 'pc_recorder';
  }
  return 'dictaphone';
}

export function getHallSourceLabel(source?: HallAudioSource | string): string {
  if (source === 'petlichka') return 'Петличка';
  if (source === 'pc_recorder') return 'ПК-рекордер';
  return 'Диктофон';
}

/**
 * Вычисляет криптографический SHA-256 хэш аудиофайла для дедупликации.
 */
export function computeAudioSha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Поиск ранее загруженной записи по SHA-256 хэшу аудиофайла
 * (учитывает как одиночные файлы, так и оба трека пары rx1/rx2 ПК-рекордера).
 */
export function findDuplicateHallRecord(calls: CallRecord[], sha256: string): CallRecord | null {
  if (!sha256 || !Array.isArray(calls)) return null;
  const cleanHash = sha256.trim().toLowerCase();
  return (
    calls.find((c) => {
      if (typeof c.audio_sha256 === 'string' && c.audio_sha256.trim().toLowerCase() === cleanHash) {
        return true;
      }
      if (
        Array.isArray(c.hall_pair_sha256s) &&
        c.hall_pair_sha256s.some((h) => typeof h === 'string' && h.trim().toLowerCase() === cleanHash)
      ) {
        return true;
      }
      const rx1Hash = c.hall_pair_tracks?.rx1?.sha256;
      if (typeof rx1Hash === 'string' && rx1Hash.trim().toLowerCase() === cleanHash) {
        return true;
      }
      const rx2Hash = c.hall_pair_tracks?.rx2?.sha256;
      if (typeof rx2Hash === 'string' && rx2Hash.trim().toLowerCase() === cleanHash) {
        return true;
      }
      return false;
    }) || null
  );
}

/**
 * Валидация формата аудиофайла: строго WAV, MP3 или M4A (приоритет у сигнатуры заголовка + проверка расширения/MIME).
 */
export function detectHallAudioFormat(
  filename: string,
  mimeType: string | undefined,
  buffer: Buffer
): HallAudioFileFormat | null {
  if (!buffer || buffer.length < 4) return null;

  const ext = path.extname(filename || '').toLowerCase();
  const mime = (mimeType || '').toLowerCase();

  const isWavHeader =
    buffer.length >= 12 &&
    buffer[0] === 0x52 && // R
    buffer[1] === 0x49 && // I
    buffer[2] === 0x46 && // F
    buffer[3] === 0x46 && // F
    buffer[8] === 0x57 && // W
    buffer[9] === 0x41 && // A
    buffer[10] === 0x56 && // V
    buffer[11] === 0x45; // E

  const isId3Mp3 =
    buffer.length >= 3 &&
    buffer[0] === 0x49 && // I
    buffer[1] === 0x44 && // D
    buffer[2] === 0x33; // 3

  const isMpegFrameSync =
    buffer.length >= 2 &&
    buffer[0] === 0xff &&
    (buffer[1] & 0xe0) === 0xe0;

  if (isWavHeader) {
    return 'wav';
  }
  if (isId3Mp3 || isMpegFrameSync) {
    // Предохранитель от RIFF/Ogg перепутанных расширений
    if (ext === '.ogg' || ext === '.flac') return null;
    return 'mp3';
  }
  if (isMp4FtypBuffer(buffer)) {
    // Предохранитель от Ogg/FLAC перепутанных расширений; приоритет — магические байты ftyp
    if (ext === '.ogg' || ext === '.flac') return null;
    return 'm4a';
  }

  // Дополнительный фолбэк через общий детектор (на случай нестандартных WAV/MP3 контейнеров)
  const detected = detectAudioFormat(buffer);
  if (detected === 'lpcm' && (ext === '.wav' || mime.includes('wav'))) return 'wav';
  if (detected === 'mp3' && (ext === '.mp3' || mime.includes('mpeg') || mime.includes('mp3'))) return 'mp3';

  return null;
}

/**
 * Парсер формата ПК-рекордера (ноутбук ресепшена + USB-приёмник петличек 2.4 ГГц, ffmpeg dshow -> rclone):
 *   - Стерео-комплект (раздельные каналы):
 *     * `seg_YYYYMMDD_HHMM_rx1.wav` -> трек менеджера (`device_id: "pc-rx1"`, `role: "Менеджер"`, `role_source: "device"`)
 *     * `seg_YYYYMMDD_HHMM_rx2.wav` -> трек стойки/гостя (`device_id: "pc-rx2"`, `role: "Гость"`, `role_source: "device"`)
 *   - Моно-комплект (суммарный моно-микс без аппаратного разделения):
 *     * `seg_YYYYMMDD_HHMM_mix.wav` -> одиночный моно-микс (`device_id: "pc-mix"`, `role_source: "mixed"`,
 *       роли определяются диаризацией как на диктофоне; не участвует в склейке пар `_rx1`/`_rx2`)
 *
 * Правило часового пояса:
 *   Время `YYYYMMDD_HHMM` в имени файла трактуется строго как локальное время салона (`SALON_TIMEZONE`,
 *   например UTC+4 Ульяновск / Europe/Samara), а не как наивное серверное UTC-время.
 *   ВАЖНО (регламент эксплуатации): на ноутбуке ресепшена должны быть включены автоматическая синхронизация
 *   времени (NTP) и корректный часовой пояс Windows — это условие корректной группировки пар rx1/rx2.
 */
export function parsePcRecorderFilename(
  filename: string,
  timeZoneOrOffset?: string | number
): ParsedPcRecorderFilename {
  const baseName = path.basename(filename || '').trim();
  if (!baseName) return { matched: false };

  const match = baseName.match(
    /(?:^|[^a-zA-Z0-9])seg_(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])_([01]\d|2[0-3])([0-5]\d)_(rx1|rx2|mix)\.(wav|mp3|m4a)$/i
  );
  if (!match) {
    return { matched: false };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const suffix = match[6].toLowerCase() as PcRecorderRxChannel | 'mix';

  const timeZone =
    typeof timeZoneOrOffset === 'string'
      ? resolveReportTimeZone(timeZoneOrOffset)
      : resolveReportTimeZone();
  const explicitOffsetMinutes = typeof timeZoneOrOffset === 'number' ? timeZoneOrOffset : undefined;

  const converted = zonedWallClockToSalonTimestamps(
    { year, month, day, hour, minute, second: 0 },
    timeZone,
    explicitOffsetMinutes
  );
  if (!converted) {
    return { matched: false };
  }

  const pairKey = `${match[1]}${match[2]}${match[3]}_${match[4]}${match[5]}`;
  if (suffix === 'mix') {
    return {
      matched: true,
      isMonoMix: true,
      rxChannel: undefined,
      deviceId: 'pc-mix',
      role: undefined,
      roleSource: 'mixed',
      hallSource: 'pc_recorder',
      pairKey,
      startedAt: converted.utcIso,
      startedAtLocal: converted.localIsoWithOffset,
      startedAtTimezone: converted.timeZone,
      startedAtOffset: converted.offset,
      matchedPattern: `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:00 (mix)`,
    };
  }

  const rxChannel: PcRecorderRxChannel = suffix;
  return {
    matched: true,
    isMonoMix: false,
    rxChannel,
    deviceId: rxChannel === 'rx1' ? 'pc-rx1' : 'pc-rx2',
    role: rxChannel === 'rx1' ? 'Менеджер' : 'Гость',
    roleSource: 'device',
    hallSource: 'pc_recorder',
    pairKey,
    startedAt: converted.utcIso,
    startedAtLocal: converted.localIsoWithOffset,
    startedAtTimezone: converted.timeZone,
    startedAtOffset: converted.offset,
    matchedPattern: `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:00 (${rxChannel})`,
  };
}

/**
 * Парсинг даты и времени начала записи `started_at` из имени файла.
 * В имени файла записано локальное время салона; смещение вычисляется динамически
 * из `SALON_TIMEZONE` через `resolveReportTimeZone()` на конкретную дату записи.
 * Поддерживает форматы:
 * - REC_20261207_091530.wav
 * - REC-2026-12-07_09-15-30.mp3
 * - 20261207_091530.wav
 * - hall1_20261207-091530.wav
 * - Голос 261216_143512.m4a / Voice 261216_143512.m4a / Запись 261216_143512.wav (YYMMDD_HHMMSS диктофона)
 * - Голос 20261216_143512.m4a (YYYYMMDD_HHMMSS с любым словом-префиксом)
 * - seg_20261207_0915_rx1.wav / seg_20261207_0915_rx2.wav (ПК-рекордер)
 */
export function parseStartedAtFromFilename(
  filename: string,
  timeZoneOrOffset?: string | number
): ParsedFilenameStartedAt {
  const baseName = path.basename(filename || '').trim();
  if (!baseName) return { parsed: false };

  // Формат ПК-рекордера: seg_YYYYMMDD_HHMM_rx1.wav / seg_YYYYMMDD_HHMM_rx2.wav
  const pcParsed = parsePcRecorderFilename(baseName, timeZoneOrOffset);
  if (pcParsed.matched && pcParsed.startedAt) {
    return {
      parsed: true,
      startedAt: pcParsed.startedAt,
      startedAtLocal: pcParsed.startedAtLocal,
      startedAtTimezone: pcParsed.startedAtTimezone,
      startedAtOffset: pcParsed.startedAtOffset,
      matchedPattern: pcParsed.matchedPattern,
      pcRecorder: pcParsed,
    };
  }

  // Pattern 1: YYYYMMDD[_- T]HHMMSS (с необязательной UTC-меткой Z в конце)
  const compactMatch = baseName.match(
    /(?:^|[^0-9])(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[_\-\sT]([01]\d|2[0-3])([0-5]\d)([0-5]\d)(Z)?(?:[^0-9]|$)/
  );
  // Pattern 2: YYYY-MM-DD[_- T]HH[-.:]MM[-.:]SS (с необязательной UTC-меткой Z в конце)
  const separatedMatch = baseName.match(
    /(?:^|[^0-9])(20\d{2})[-._](0[1-9]|1[0-2])[-._](0[1-9]|[12]\d|3[01])[_\-\sT]([01]\d|2[0-3])[-.:]([0-5]\d)[-.:]([0-5]\d)(Z)?(?:[^0-9]|$)/
  );
  // Pattern 3: диктофон YYMMDD[_- T]HHMMSS (например «Голос 261216_143512.m4a», «Voice 261216_143512.m4a», «REC-OK_261216_143512.wav»)
  const compactShortYearMatch = baseName.match(
    /(?:^|[^0-9])(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[_\-\sT]([01]\d|2[0-3])([0-5]\d)([0-5]\d)(Z)?(?:[^0-9]|$)/
  );
  // Pattern 4: диктофон YY-MM-DD[_- T]HH[-.:]MM[-.:]SS
  const separatedShortYearMatch = baseName.match(
    /(?:^|[^0-9])(\d{2})[-._](0[1-9]|1[0-2])[-._](0[1-9]|[12]\d|3[01])[_\-\sT]([01]\d|2[0-3])[-.:]([0-5]\d)[-.:]([0-5]\d)(Z)?(?:[^0-9]|$)/
  );

  const fourDigitMatch = compactMatch || separatedMatch;
  const twoDigitMatch = !fourDigitMatch ? (compactShortYearMatch || separatedShortYearMatch) : null;
  const match = fourDigitMatch || twoDigitMatch;
  if (!match) {
    return { parsed: false };
  }

  const year = fourDigitMatch ? Number(match[1]) : 2000 + Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const isExplicitUtcZ = match[7] === 'Z';

  // Проверка реальной календарной даты (отсекаем, например, 30 февраля)
  const calCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    calCheck.getUTCFullYear() !== year ||
    calCheck.getUTCMonth() !== month - 1 ||
    calCheck.getUTCDate() !== day
  ) {
    return { parsed: false };
  }

  const yyyyStr = String(year).padStart(4, '0');
  const timeZone =
    typeof timeZoneOrOffset === 'string'
      ? resolveReportTimeZone(timeZoneOrOffset)
      : resolveReportTimeZone();
  const explicitOffsetMinutes =
    isExplicitUtcZ
      ? 0
      : typeof timeZoneOrOffset === 'number'
      ? timeZoneOrOffset
      : undefined;

  const converted = zonedWallClockToSalonTimestamps(
    { year, month, day, hour, minute, second },
    isExplicitUtcZ ? 'UTC' : timeZone,
    explicitOffsetMinutes
  );
  if (!converted) {
    return { parsed: false };
  }

  return {
    parsed: true,
    startedAt: converted.utcIso,
    startedAtLocal: converted.localIsoWithOffset,
    startedAtTimezone: converted.timeZone,
    startedAtOffset: converted.offset,
    matchedPattern: `${yyyyStr}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:${match[6]}${isExplicitUtcZ ? 'Z' : ''}`,
  };
}

/**
 * Расчёт количества сегментов для зальной записи:
 * - до 30 минут (1800 с) включительно — 1 сегмент;
 * - длиннее 30 минут — сегменты длиной segmentSeconds (по умолчанию 1200 с) с перекрытием overlapSeconds (30 с).
 */
export function estimateHallSegmentCount(
  durationSeconds: number,
  segmentSeconds: number = HALL_DEFAULT_SEGMENT_SECONDS,
  overlapSeconds: number = HALL_DEFAULT_SEGMENT_OVERLAP
): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return 1;
  }
  if (durationSeconds <= HALL_SEGMENTATION_THRESHOLD_SECONDS) {
    return 1;
  }
  const safeSegment = Math.max(60, segmentSeconds);
  const safeOverlap = Math.max(0, Math.min(overlapSeconds, safeSegment - 1));
  const step = Math.max(1, safeSegment - safeOverlap);
  return Math.max(1, Math.ceil((durationSeconds - safeOverlap) / step));
}

/**
 * Полная валидация зального аудиофайла:
 * - непустой буфер;
 * - <= 200 МБ;
 * - формат строго WAV, MP3 или M4A;
 * - SHA-256 дедупликация;
 * - длительность <= 13 часов (иначе точное сообщение + VK-алерт);
 * - число сегментов <= 40.
 */
export function validateHallAudioFile(params: {
  buffer: Buffer;
  filename: string;
  mimeType?: string;
  existingCalls?: CallRecord[];
  durationSecondsOverride?: number;
  maxSegmentsOverride?: number;
  segmentSecondsOverride?: number;
  overlapSecondsOverride?: number;
}): HallValidationResult {
  const { buffer, filename, mimeType, existingCalls = [] } = params;
  const limits = getHallRuntimeLimits();
  const maxSegments = params.maxSegmentsOverride ?? limits.maxSegments;
  const segmentSeconds = params.segmentSecondsOverride ?? limits.segmentSeconds;
  const overlapSeconds = params.overlapSecondsOverride ?? limits.overlapSeconds;

  if (!buffer || buffer.length === 0) {
    return {
      valid: false,
      sha256: '',
      fileSizeBytes: 0,
      durationSeconds: 0,
      segmentCount: 0,
      errorCode: 'empty_file',
      errorMessage: 'Файл пуст (0 байт).',
    };
  }

  const sha256 = computeAudioSha256(buffer);

  if (buffer.length > limits.maxFileSizeBytes) {
    const sizeMb = (buffer.length / (1024 * 1024)).toFixed(1);
    return {
      valid: false,
      sha256,
      fileSizeBytes: buffer.length,
      durationSeconds: 0,
      segmentCount: 0,
      errorCode: 'size_exceeded',
      errorMessage: `Файл "${filename}" (${sizeMb} МБ) превышает допустимый лимит ${limits.maxFileSizeMb} МБ.`,
    };
  }

  const format = detectHallAudioFormat(filename, mimeType, buffer);
  if (!format) {
    return {
      valid: false,
      sha256,
      fileSizeBytes: buffer.length,
      durationSeconds: 0,
      segmentCount: 0,
      errorCode: 'invalid_format',
      errorMessage: `Неподдерживаемый формат файла "${filename}". Принимаются только аудиозаписи WAV, MP3 и M4A.`,
    };
  }

  const duplicate = findDuplicateHallRecord(existingCalls, sha256);
  if (duplicate) {
    return {
      valid: false,
      sha256,
      format,
      fileSizeBytes: buffer.length,
      durationSeconds: duplicate.duration_seconds || 0,
      segmentCount: duplicate.segment_count || 1,
      errorCode: 'duplicate_sha256',
      duplicateCallId: duplicate.call_id,
      errorMessage: `Дубликат аудиофайла (SHA-256 ${sha256.slice(0, 12)}… уже загружен в записи ${duplicate.call_id}).`,
    };
  }

  const durationSeconds =
    params.durationSecondsOverride !== undefined
      ? params.durationSecondsOverride
      : getAudioDuration(buffer);

  if (durationSeconds > limits.maxDurationSeconds) {
    return {
      valid: false,
      sha256,
      format,
      fileSizeBytes: buffer.length,
      durationSeconds,
      segmentCount: estimateHallSegmentCount(durationSeconds, segmentSeconds, overlapSeconds),
      errorCode: 'duration_exceeded_13h',
      errorMessage: HALL_LONG_RECORDING_ERROR,
      triggerVkAlert: true,
    };
  }

  const segmentCount = estimateHallSegmentCount(durationSeconds, segmentSeconds, overlapSeconds);
  if (segmentCount > maxSegments) {
    return {
      valid: false,
      sha256,
      format,
      fileSizeBytes: buffer.length,
      durationSeconds,
      segmentCount,
      errorCode: 'segments_exceeded',
      errorMessage: `Файл "${filename}" содержит ${segmentCount} сегментов (лимит: до ${maxSegments} сегментов на файл).`,
    };
  }

  return {
    valid: true,
    sha256,
    format,
    fileSizeBytes: buffer.length,
    durationSeconds,
    segmentCount,
  };
}

/**
 * Санитизирует идентификатор устройства для безопасного использования в S3-пути hall-inbox/${device_id}/...
 */
export function sanitizeHallDeviceId(raw?: string | null): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
}

/**
 * Формирует уникальный S3-ключ для загрузки с телефона-рекордера:
 *   hall-inbox/${device_id}/YYYYMMDD_HHMMSS_${uuid}<ext>
 * Исключает коллизии и перезапись при одновременных/повторных загрузках с одного или разных устройств.
 */
export function buildHallInboxRecorderS3Key(params: {
  inboxPrefix?: string;
  deviceId: string;
  filename: string;
  startedAt?: string | Date;
  timeZone?: string;
  uuid?: string;
}): string {
  const cleanInbox = getHallInboxPrefix(params.inboxPrefix).replace(/^\/+/, '');
  const safeDeviceId = sanitizeHallDeviceId(params.deviceId);
  if (!safeDeviceId) {
    throw new Error('device_id обязателен для формирования ключа загрузки рекордера в hall-inbox/.');
  }

  const dt =
    params.startedAt instanceof Date
      ? params.startedAt
      : params.startedAt
      ? new Date(params.startedAt)
      : new Date();
  const safeDate = isNaN(dt.getTime()) ? new Date() : dt;
  const tz = resolveReportTimeZone(params.timeZone);

  let yyyy: string;
  let mm: string;
  let dd: string;
  let hh: string;
  let min: string;
  let sec: string;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(safeDate);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
    yyyy = get('year');
    mm = get('month');
    dd = get('day');
    const rawHour = get('hour');
    hh = rawHour === '24' ? '00' : rawHour.padStart(2, '0');
    min = get('minute').padStart(2, '0');
    sec = get('second').padStart(2, '0');
  } catch {
    const shifted = new Date(safeDate.getTime() + 4 * 3600 * 1000);
    yyyy = String(shifted.getUTCFullYear());
    mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    dd = String(shifted.getUTCDate()).padStart(2, '0');
    hh = String(shifted.getUTCHours()).padStart(2, '0');
    min = String(shifted.getUTCMinutes()).padStart(2, '0');
    sec = String(shifted.getUTCSeconds()).padStart(2, '0');
  }

  const cleanUuid =
    String(params.uuid || crypto.randomUUID())
      .trim()
      .replace(/[^a-zA-Z0-9-]/g, '') || crypto.randomUUID();

  const rawExt = path.extname(params.filename || '').toLowerCase();
  const safeExt =
    rawExt === '.mp3'
      ? '.mp3'
      : rawExt === '.m4a' || rawExt === '.mp4'
      ? '.m4a'
      : rawExt === '.wav'
      ? '.wav'
      : '.wav';

  return `${cleanInbox}${safeDeviceId}/${yyyy}${mm}${dd}_${hh}${min}${sec}_${cleanUuid}${safeExt}`;
}

/**
 * Формирует безопасное имя S3-ключа для перемещения файла в архивную структуру после обработки.
 */
export function buildHallArchiveS3Key(params: {
  keyPrefix: string;
  startedAt?: string;
  hallId?: string;
  callId: string;
  filename: string;
}): string {
  const cleanPrefix = (params.keyPrefix || 'lik28/data/').replace(/^\/+/, '').replace(/\/+$/, '');
  const dt = params.startedAt ? new Date(params.startedAt) : new Date();
  const safeDate = isNaN(dt.getTime()) ? new Date() : dt;
  const yyyy = safeDate.getUTCFullYear();
  const mm = String(safeDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(safeDate.getUTCDate()).padStart(2, '0');
  const safeHall = (params.hallId || getHallDefaultId()).replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeBase = path.basename(params.filename || 'recording.wav').replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeCallId = params.callId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const rawName = `${cleanPrefix}/hall-archive/${yyyy}/${mm}/${dd}/${safeHall}/${safeCallId}_${safeBase}`;
  return rawName.endsWith('.enc') ? rawName : `${rawName}.enc`;
}

/**
 * Формирует текст алерта в VK при отклонении зальной записи длиннее 13 часов (152-ФЗ).
 */
export function formatHallLongRecordingVkAlert(details: {
  filename: string;
  durationSeconds: number;
  hallId?: string;
  deviceId?: string;
  hallSource?: HallAudioSource;
  salonName?: string;
}): string {
  const hours = (details.durationSeconds / 3600).toFixed(1);
  const lines = [
    `⚠️ Зал (${getHallSourceLabel(details.hallSource)}): ${HALL_LONG_RECORDING_ERROR}`,
    `Файл: ${path.basename(details.filename || 'unknown')}`,
    `Длительность: ${hours} ч (${Math.round(details.durationSeconds)} сек)`,
  ];
  if (details.salonName) lines.push(`Салон: ${details.salonName}`);
  if (details.hallId) lines.push(`Зал / точка: ${details.hallId}`);
  if (details.deviceId) lines.push(`Устройство: ${details.deviceId}`);
  lines.push('Файл отклонён и не передан на распознавание (защита квот ASR и 152-ФЗ).');
  return lines.join('\n');
}

/**
 * Формирует минимально необходимую IAM-политику S3 (только s3:PutObject в hall-inbox/* или hall-inbox/${device_id}/*, 152-ФЗ).
 */
export function buildTimewebHallInboxIamPolicy(
  bucketName: string,
  inboxPrefix?: string,
  deviceId?: string
): string {
  const bucket = (bucketName || '<BUCKET_NAME>').trim();
  const cleanInbox = getHallInboxPrefix(inboxPrefix).replace(/^\/+/, '');
  const safeDevice = sanitizeHallDeviceId(deviceId);
  const scopedPath = safeDevice ? `${cleanInbox}${safeDevice}/*` : `${cleanInbox}*`;
  const policy = {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'AllowHallRecorderPutObjectInboxOnly152FZ',
        Effect: 'Allow',
        Action: ['s3:PutObject'],
        Resource: [`arn:aws:s3:::${bucket}/${scopedPath}`],
      },
    ],
  };
  return JSON.stringify(policy, null, 2);
}

/**
 * Выдаёт отдельный write-only ключ аутентификации рекордера (scrypt-хэш секрета хранится на сервере,
 * открытый секрет возвращается администратору ровно один раз при выдаче).
 */
export function generateHallRecorderKeyPair(params?: {
  hallId?: string;
  deviceId?: string;
  defaultHallSource?: HallAudioSource;
  inboxPrefix?: string;
}): {
  config: HallRecorderKeyConfig;
  plainKeyId: string;
  plainSecretKey: string;
} {
  const plainKeyId = `hall_put_${crypto.randomBytes(8).toString('hex')}`;
  const plainSecretKey = `hsec_${crypto.randomBytes(24).toString('hex')}`;
  const secretSalt = crypto.randomBytes(16).toString('hex');
  const secretHash = crypto.scryptSync(plainSecretKey, secretSalt, 64).toString('hex');
  const now = new Date().toISOString();

  const config: HallRecorderKeyConfig = {
    keyId: plainKeyId,
    secretHash,
    secretSalt,
    prefix: getHallInboxPrefix(params?.inboxPrefix),
    permissions: ['s3:PutObject'],
    enabled: true,
    hallId: params?.hallId?.trim() || undefined,
    deviceId: params?.deviceId?.trim() || undefined,
    defaultHallSource: params?.defaultHallSource ? normalizeHallSource(params.defaultHallSource) : 'dictaphone',
    createdAt: now,
    uploadCount: 0,
  };

  return { config, plainKeyId, plainSecretKey };
}

/**
 * Timing-safe проверка выданного write-only ключа рекордера.
 */
export function verifyHallRecorderKeyCredentials(
  stored: HallRecorderKeyConfig | undefined,
  providedKeyId: string | undefined,
  providedSecret: string | undefined
): boolean {
  if (!stored || !stored.enabled || !stored.keyId || !stored.secretHash || !stored.secretSalt) {
    return false;
  }
  const keyId = (providedKeyId || '').trim();
  const secret = (providedSecret || '').trim();
  if (!keyId || !secret) {
    return false;
  }

  const expectedKeyBuf = Buffer.from(stored.keyId, 'utf8');
  const providedKeyBuf = Buffer.from(keyId, 'utf8');
  if (
    expectedKeyBuf.length !== providedKeyBuf.length ||
    !crypto.timingSafeEqual(expectedKeyBuf, providedKeyBuf)
  ) {
    return false;
  }

  const derived = crypto.scryptSync(secret, stored.secretSalt, 64);
  const expectedHash = Buffer.from(stored.secretHash, 'hex');
  if (derived.length !== expectedHash.length) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expectedHash);
}
