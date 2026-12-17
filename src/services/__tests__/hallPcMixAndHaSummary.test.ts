import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HALL_FORMAT_CONFLICT_WARNING,
  parsePcRecorderFilename,
  parseStartedAtFromFilename,
  type HallValidationResult,
} from '../hallAudioIngestion.js';
import {
  ingestHallFileWithPairing,
  releaseExpiredWaitingHallPairs,
} from '../../routes/hall.js';
import { transcribeHallAudioWithPipeline } from '../hallAudioPipeline.js';
import { getHallRoleSourceLabel } from '../hallUiUtils.js';
import {
  getHallConsultationSystemPrompt,
  parseHallConsultationJson,
  generateLocalHallFallbackAnalysis,
  generateLocalFallbackAnalysis,
  generateLocalNextSteps,
  generateNextStepsWithAI,
  sanitizeHallRecommendations,
} from '../gigachat.js';
import { extractStructuredCallSummary } from '../summaryUtils.js';
import type { CallRecord } from '../../types.js';

function makeSyntheticMonoWav(durationSec: number, sampleRate = 16000): Buffer {
  const numSamples = Math.max(1600, Math.round(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function makeValidation(sha256: string, durationSeconds = 180): HallValidationResult {
  return {
    valid: true,
    sha256,
    format: 'wav',
    fileSizeBytes: 5760044,
    durationSeconds,
    segmentCount: 1,
    triggerVkAlert: false,
  };
}

// ============================================================================
// 1. Одиночный файл ПК-рекордера _mix -> немедленная обработка, pc-mix, mixed
// ============================================================================

test('PC-recorder _mix filename parses as mono-mix (pc-mix, role_source=mixed, no rxChannel)', () => {
  const parsed = parsePcRecorderFilename('seg_20261216_1435_mix.wav', 'Europe/Samara');
  assert.equal(parsed.matched, true);
  assert.equal(parsed.isMonoMix, true);
  assert.equal(parsed.rxChannel, undefined);
  assert.equal(parsed.deviceId, 'pc-mix');
  assert.equal(parsed.role, undefined);
  assert.equal(parsed.roleSource, 'mixed');
  assert.equal(parsed.hallSource, 'pc_recorder');
  assert.equal(parsed.pairKey, '20261216_1435');
  assert.equal(parsed.startedAt, '2026-12-16T10:35:00.000Z');
  assert.equal(parsed.startedAtLocal, '2026-12-16T14:35:00+04:00');

  const fromName = parseStartedAtFromFilename('seg_20261216_1435_MIX.m4a', 'Europe/Samara');
  assert.equal(fromName.parsed, true);
  assert.equal(fromName.pcRecorder?.isMonoMix, true);
  assert.equal(fromName.pcRecorder?.deviceId, 'pc-mix');
  assert.equal(fromName.pcRecorder?.roleSource, 'mixed');
});

test('Single seg_YYYYMMDD_HHMM_mix.wav starts processing immediately without waiting for pair', async () => {
  const db: { calls: CallRecord[] } = { calls: [] };
  const wav = makeSyntheticMonoWav(3);

  const ingested = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1435_mix.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-mix-single-001', 180),
    hallSource: 'pc_recorder',
    hallId: 'hall-1',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
  });

  assert.equal(ingested.waitingForPair, false);
  assert.equal(ingested.paired, false);
  assert.equal(ingested.readyForPipeline, true);
  assert.equal(ingested.isMonoMix, true);
  assert.equal(ingested.rxChannel, undefined);
  assert.equal(ingested.formatConflict, false);

  assert.equal(ingested.record.source, 'hall');
  assert.equal(ingested.record.hall_source, 'pc_recorder');
  assert.equal(ingested.record.role_source, 'mixed');
  assert.equal(ingested.record.device_id, 'pc-mix');
  assert.equal(ingested.record.status, 'processing');
  assert.equal(ingested.record.requires_confirmation, false);
  assert.equal(ingested.record.hall_pair_status, undefined);
  assert.equal(ingested.record.hall_pair_tracks, undefined);
  assert.equal(ingested.record.hall_format_conflict, undefined);

  // Проверка UI-подписи role_source для моно-микса
  assert.equal(getHallRoleSourceLabel(ingested.record.role_source), 'моно-микс (диаризация)');

  // Проверка аудиоконвейера для pc_recorder _mix: моно (без channelsplit), roleSource='mixed', роли через диаризацию
  let splitCalled = false;
  let forceMonoFlag: boolean | undefined;
  const pipeRes = await transcribeHallAudioWithPipeline({
    audioBuffer: wav,
    callId: ingested.record.call_id,
    hallSource: 'pc_recorder',
    durationSecondsHint: 180,
    deps: {
      convertAudio: (buf, _dir, opts) => {
        forceMonoFlag = opts?.forceMono;
        return { wavBuffer: buf, channels: 1, sourceChannels: 1, durationSeconds: 180 };
      },
      splitStereoChannels: () => {
        splitCalled = true;
        throw new Error('channelsplit must NEVER be called for pc_recorder _mix');
      },
      segmentMonoTrack: (buf) => [
        { segmentIndex: 1, startOffsetSec: 0, durationSec: 180, buffer: buf },
      ],
      transcribeMonoSegment: async () => ({
        text: 'Добрый день, салон красоты, чем помочь? Здравствуйте, хочу записаться на маникюр на завтра.',
        engine: 'gigaam_v3',
        attemptedProvider: 'gigaam_v3',
      }),
    },
  });

  assert.equal(splitCalled, false, 'channelsplit must not run for _mix');
  assert.equal(forceMonoFlag, true, 'mono downmix must be enforced for _mix');
  assert.equal(pipeRes.roleSource, 'mixed');
  assert.equal(pipeRes.sttChannelsCount, 1);
  assert.equal(pipeRes.sttBilledSeconds, 180);
  assert.match(pipeRes.transcript, /(Менеджер|Клиент|Гость):/i);
});

// ============================================================================
// 2. Конфликт форматов в одной минуте (_mix + _rx1 / _rx2)
// ============================================================================

test('Same-minute _rx1 followed by _mix processes both independently and marks both with format conflict warning', () => {
  const db: { calls: CallRecord[] } = { calls: [] };
  const wav = makeSyntheticMonoWav(2);

  const rx1Res = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1510_rx1.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-conflict-rx1-a', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
  });

  assert.equal(rx1Res.waitingForPair, true);
  assert.equal(rx1Res.readyForPipeline, false);
  assert.equal(rx1Res.formatConflict, false);

  const mixRes = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1510_mix.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-conflict-mix-a', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
  });

  // _mix НЕ склеился с _rx1 — в базе две независимые записи
  assert.equal(db.calls.length, 2);
  assert.equal(mixRes.waitingForPair, false);
  assert.equal(mixRes.paired, false);
  assert.equal(mixRes.readyForPipeline, true);
  assert.equal(mixRes.record.device_id, 'pc-mix');
  assert.equal(mixRes.record.role_source, 'mixed');
  assert.equal(mixRes.formatConflict, true);
  assert.equal(mixRes.formatConflictWarning, HALL_FORMAT_CONFLICT_WARNING);

  const storedMix = db.calls.find((c) => c.call_id === mixRes.record.call_id)!;
  const storedRx1 = db.calls.find((c) => c.call_id === rx1Res.record.call_id)!;
  assert.equal(storedMix.hall_format_conflict, true);
  assert.equal(storedMix.hall_format_conflict_warning, 'конфликт форматов в одной минуте');
  assert.equal(storedRx1.hall_format_conflict, true);
  assert.equal(storedRx1.hall_format_conflict_warning, 'конфликт форматов в одной минуте');
  assert.equal(storedRx1.hall_pair_status, 'waiting_pair');
});

test('Same-minute _mix followed by _rx1 and _rx2 keeps _mix separate, pairs _rx1+_rx2, and marks both with conflict warning', () => {
  const db: { calls: CallRecord[] } = { calls: [] };
  const wav = makeSyntheticMonoWav(2);

  const mixRes = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1520_mix.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-conflict-mix-b', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
  });

  const rx1Res = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1520_rx1.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-conflict-rx1-b', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
  });

  assert.equal(rx1Res.waitingForPair, true);
  assert.equal(rx1Res.formatConflict, true);
  assert.equal(rx1Res.record.hall_format_conflict_warning, 'конфликт форматов в одной минуте');

  const rx2Res = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1520_rx2.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-conflict-rx2-b', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
  });

  assert.equal(db.calls.length, 2, '_mix stays separate while _rx1+_rx2 merge into one pair');
  assert.equal(rx2Res.paired, true);
  assert.equal(rx2Res.readyForPipeline, true);
  assert.equal(rx2Res.record.device_id, 'pc-rx1+pc-rx2');
  assert.equal(rx2Res.record.role_source, 'device');
  assert.equal(rx2Res.record.hall_format_conflict, true);
  assert.equal(rx2Res.record.hall_format_conflict_warning, 'конфликт форматов в одной минуте');

  const storedMix = db.calls.find((c) => c.call_id === mixRes.record.call_id)!;
  assert.equal(storedMix.hall_format_conflict, true);
  assert.equal(storedMix.hall_format_conflict_warning, 'конфликт форматов в одной минуте');
});

test('Different minutes (_mix in 15:30 and _rx1 in 15:31) do NOT trigger format conflict warning', () => {
  const db: { calls: CallRecord[] } = { calls: [] };
  const wav = makeSyntheticMonoWav(2);

  const mixRes = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1530_mix.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-diffmin-mix', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
  });

  const rx1Res = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1531_rx1.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-diffmin-rx1', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
  });

  assert.equal(mixRes.formatConflict, false);
  assert.equal(rx1Res.formatConflict, false);
  assert.equal(mixRes.record.hall_format_conflict, undefined);
  assert.equal(rx1Res.record.hall_format_conflict, undefined);
});

// ============================================================================
// 3. Регрессия _rx1/_rx2: склейка пары и ожидание 120 мин без изменений
// ============================================================================

test('Regression: _rx1/_rx2 pairing and 120-minute single-track wait behave identically to before', () => {
  const db: { calls: CallRecord[] } = { calls: [] };
  const wav = makeSyntheticMonoWav(2);
  const t0 = Date.parse('2026-12-16T12:00:00.000Z');

  // Пара склеивается
  const r1 = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1600_rx1.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-reg-rx1', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
    nowMs: t0,
    pairWaitMinutes: 120,
  });
  assert.equal(r1.waitingForPair, true);
  assert.equal(r1.readyForPipeline, false);
  assert.equal(r1.record.hall_pair_wait_until, new Date(t0 + 120 * 60_000).toISOString());

  const r2 = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1600_rx2.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-reg-rx2', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
    nowMs: t0 + 5_000,
    pairWaitMinutes: 120,
  });
  assert.equal(r2.paired, true);
  assert.equal(r2.readyForPipeline, true);
  assert.equal(r2.record.call_id, r1.record.call_id);
  assert.equal(r2.record.role_source, 'device');
  assert.equal(r2.record.device_id, 'pc-rx1+pc-rx2');

  // Одиночный _rx1 ждёт 120 минут и только потом освобождается
  const orphan = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    saveAudioToCache: () => {},
    buffer: wav,
    filename: 'seg_20261216_1700_rx1.wav',
    mimeType: 'audio/wav',
    validation: makeValidation('sha-reg-orphan-rx1', 120),
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
    nowMs: t0,
    pairWaitMinutes: 120,
  });
  assert.equal(orphan.waitingForPair, true);

  const enqueued: string[] = [];
  const beforeExpiry = releaseExpiredWaitingHallPairs({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    appendLog: () => {},
    enqueueCall: (id) => enqueued.push(id),
    nowMs: t0 + 119 * 60_000,
  });
  assert.equal(beforeExpiry.length, 0);

  const afterExpiry = releaseExpiredWaitingHallPairs({
    readDb: () => db,
    writeDb: (next) => {
      db.calls = next.calls;
    },
    appendLog: () => {},
    enqueueCall: (id) => enqueued.push(id),
    nowMs: t0 + 121 * 60_000,
  });
  assert.equal(afterExpiry.length, 1);
  assert.equal(afterExpiry[0].call_id, orphan.record.call_id);
  assert.equal(afterExpiry[0].hall_missing_pair_track, true);
  assert.deepEqual(enqueued, [orphan.record.call_id]);
});

// ============================================================================
// 4. Резюме и рекомендации зальных записей H-A без телефонных действий;
//    телефонные звонки остаются без изменений
// ============================================================================

const FORBIDDEN_HALL_PHONE_RE =
  /дозвон|перезвон|проверить\s+(?:контактн|актуальность\s+)?номер|проверить\s+контакт|отправить\s+(?:смс|sms|whatsapp|ватсап)|sms\s*\/\s*whatsapp/iu;

test('Hall H-A prompt, repair, local fallback, and next-steps contain NO telephone recommendations', async () => {
  const prompt = getHallConsultationSystemPrompt({ salonName: 'Fashion Look Studio' });
  assert.ok(prompt.includes('ЗАПРЕЩЕНО предлагать телефонные рекомендации'));

  // 1) LLM вернула телефонные рекомендации в H-A -> Repair полностью очищает и резюме, и next_steps
  const rawHaJson = JSON.stringify({
    hall_class: 'H-A',
    role_confidence: 'high',
    manager_name: 'Анна',
    summary: {
      service_interest: 'не озвучено',
      consultation_outcome: 'не озвучено',
      objections: 'не озвучено',
      personal_details: 'не озвучено',
      manager_promises: '',
      mentioned_services_prices: 'не озвучено',
      offered_upsells: 'не озвучено',
      guest_mood: 'не озвучено',
    },
    short_summary:
      'Разговор не состоялся. Рекомендуется повторить дозвон клиенту, проверить номер в CRM и отправить SMS/WhatsApp.',
    criteria: [],
    overall_score: null,
    auditor_verdict: 'Оценка не производится: требуется перезвонить клиенту.',
    mistakes: [],
    next_steps: [
      'Повторить попытку дозвона клиенту',
      'Проверить номер телефона в CRM',
      'Перезвонить клиенту позже',
      'Отправить SMS/WhatsApp клиенту',
    ],
  });

  const parsedHa = parseHallConsultationJson(rawHaJson, '[00:00:02] Менеджер: Угу...');
  assert.equal(parsedHa.hall_class, 'H-A');
  assert.deepEqual(parsedHa.recommendations, []);
  assert.deepEqual(parsedHa.hall_consultation?.next_steps, []);
  assert.deepEqual(parsedHa.structured_summary?.manager_next_steps, []);
  assert.ok(
    !FORBIDDEN_HALL_PHONE_RE.test(parsedHa.transcript_summary),
    `Hall H-A transcript_summary must not contain phone actions: ${parsedHa.transcript_summary}`
  );
  assert.ok(
    !FORBIDDEN_HALL_PHONE_RE.test(parsedHa.hall_consultation?.short_summary || ''),
    `Hall H-A short_summary must not contain phone actions: ${parsedHa.hall_consultation?.short_summary}`
  );
  assert.ok(
    !FORBIDDEN_HALL_PHONE_RE.test(parsedHa.operator_comment || ''),
    `Hall H-A auditor_verdict must not contain phone actions: ${parsedHa.operator_comment}`
  );

  // 2) Локальный резервный анализ для зальной H-A
  const localHa = generateLocalHallFallbackAnalysis('[00:00:01] Гость: ...музыка...', 'GigaChat:Ultra', 10);
  assert.equal(localHa.hall_class, 'H-A');
  assert.deepEqual(localHa.recommendations, []);
  assert.deepEqual(localHa.structured_summary?.manager_next_steps, []);
  assert.ok(!FORBIDDEN_HALL_PHONE_RE.test(localHa.transcript_summary));

  // 3) extractStructuredCallSummary(..., { isHall: true }) не генерирует телефонный дозвон
  const hallStruct = extractStructuredCallSummary('', '', undefined, 'Fashion Look Studio', 'не применимо', undefined, {
    isHall: true,
  });
  assert.deepEqual(hallStruct.manager_next_steps, []);

  // 4) generateLocalNextSteps и generateNextStepsWithAI для зальной H-A возвращают пустой список
  const haCallRecord: CallRecord = {
    call_id: 'hall-ha-test-1',
    timestamp: '2026-12-16T10:35:00.000Z',
    duration_seconds: 12,
    model_used: 'GigaChat:Ultra',
    transcript: '[00:00:02] Менеджер: Угу...',
    summary: localHa.transcript_summary,
    booking_status: 'не применимо',
    key_facts: {
      ...localHa.key_facts,
      promises: localHa.key_facts.promises || [],
    },
    trigger_phrases: [],
    recommendations: [],
    operator_score: null,
    operator_comment: localHa.operator_comment,
    status: 'completed',
    source: 'hall',
    hall_source: 'pc_recorder',
    device_id: 'pc-mix',
    role_source: 'mixed',
    hall_class: 'H-A',
  };
  assert.deepEqual(generateLocalNextSteps(haCallRecord, 'Fashion Look Studio'), []);
  const aiStepsRes = await generateNextStepsWithAI(haCallRecord, 'Fashion Look Studio');
  assert.deepEqual(aiStepsRes.steps, []);

  // 5) sanitizeHallRecommendations заменяет телефонные шаблоны на очные действия для H-C/H-D
  const sanitizedHC = sanitizeHallRecommendations(
    ['Повторить дозвон клиенту', 'Проверить номер в CRM', 'Отправить SMS/WhatsApp'],
    'H-C',
    '[00:00:01] Гость: Сколько стоит стрижка? [00:00:05] Менеджер: 2500 рублей.'
  );
  assert.ok(sanitizedHC.length >= 1);
  assert.ok(sanitizedHC.every((s) => !FORBIDDEN_HALL_PHONE_RE.test(s)));
});

test('Regression: telephone call summary and recommendations remain completely unchanged', () => {
  const phoneStruct = extractStructuredCallSummary(
    'Алло.',
    '',
    undefined,
    'Fashion Look Studio',
    'не применимо'
  );
  assert.ok(
    phoneStruct.manager_next_steps.some((s) => /повторить попытку дозвона/i.test(s)),
    'Telephone call must keep standard redial recommendation'
  );
  assert.ok(
    phoneStruct.manager_next_steps.some((s) => /проверить контактный номер/i.test(s)),
    'Telephone call must keep CRM phone number check recommendation'
  );

  const phoneFallback = generateLocalFallbackAnalysis(
    'Менеджер: Алло.\nКлиент: Алло.',
    'GigaChat:Ultra',
    8,
    'Fashion Look Studio'
  );
  const phoneRecs = Array.isArray(phoneFallback.recommendations)
    ? phoneFallback.recommendations
    : [phoneFallback.recommendations];
  assert.ok(
    phoneRecs.some((r) => /повторить попытку дозвона/i.test(String(r))),
    'Telephone fallback analysis recommendations must remain unchanged'
  );

  const phoneCall: CallRecord = {
    call_id: 'phone-test-1',
    timestamp: '2026-12-16T10:35:00.000Z',
    duration_seconds: 8,
    model_used: 'GigaChat:Ultra',
    transcript: 'Алло.',
    summary: '',
    booking_status: 'не применимо',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'нейтральный',
      tone_manager: 'нейтральный',
      call_outcome: 'не состоялся',
    },
    trigger_phrases: [],
    recommendations: [],
    operator_score: null,
    operator_comment: '',
    status: 'completed',
    source: 'phone',
  };
  const phoneNextSteps = generateLocalNextSteps(phoneCall, 'Fashion Look Studio');
  assert.ok(phoneNextSteps.some((s) => /повторить попытку дозвона/i.test(s)));
});
