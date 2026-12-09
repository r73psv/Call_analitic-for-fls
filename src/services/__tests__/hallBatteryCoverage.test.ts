import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeHallAudioCoverage,
  HALL_COVERAGE_PAUSE_LABEL,
  HALL_INCOMPLETE_COVERAGE_LABEL,
  isHallCoverageMisinterpretationPhrase,
  filterHallCoverageMisinterpretationMistakes,
  sanitizeHallCoverageMisinterpretations,
} from '../transcriptUtils.js';
import {
  getHallRuntimeLimits,
  HALL_DEFAULT_COVERAGE_GAP_MINUTES,
} from '../hallAudioIngestion.js';
import {
  buildHallCoveragePromptBlock,
  applyHallCoverageGuardToAnalysisResult,
  generateLocalFallbackAnalysis,
} from '../gigachat.js';
import {
  aggregateDailyCallsReport,
  formatVkDailyReportMessage,
} from '../vkDailyReport.js';
import { transcribeHallAudioWithPipeline } from '../hallAudioPipeline.js';
import type { AnalysisResult, CallRecord } from '../../types.js';

function makeTimecode(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `[${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}]`;
}

test('HALL_COVERAGE_GAP_MINUTES defaults to 20 and respects env override', () => {
  const prev = process.env.HALL_COVERAGE_GAP_MINUTES;
  try {
    delete process.env.HALL_COVERAGE_GAP_MINUTES;
    assert.equal(getHallRuntimeLimits().coverageGapMinutes, HALL_DEFAULT_COVERAGE_GAP_MINUTES);
    assert.equal(getHallRuntimeLimits().coverageGapMinutes, 20);

    process.env.HALL_COVERAGE_GAP_MINUTES = '30';
    assert.equal(getHallRuntimeLimits().coverageGapMinutes, 30);
  } finally {
    if (prev === undefined) delete process.env.HALL_COVERAGE_GAP_MINUTES;
    else process.env.HALL_COVERAGE_GAP_MINUTES = prev;
  }
});

test('computeHallAudioCoverage ignores gaps <= 20 min and flags gaps > 20 min as «пауза покрытия»', () => {
  // 1-hour recording (3600s): utterances at 5m, 25m (exact 20m gap — NOT a pause), 46m (21m gap — PAUSE), 55m
  const transcript = [
    `${makeTimecode(5 * 60)} Менеджер: Добрый день, проходите на ресепшен.`,
    `${makeTimecode(25 * 60)} Гость: Здравствуйте, я на маникюр.`,
    `${makeTimecode(46 * 60)} Менеджер: Присаживайтесь, мастер сейчас подойдёт.`,
    `${makeTimecode(55 * 60)} Гость: Спасибо большое.`,
  ].join('\n');

  const cov = computeHallAudioCoverage({
    transcript,
    durationSeconds: 3600,
    roleSource: 'diarization',
    gapThresholdMinutes: 20,
  });

  assert.equal(cov.pauses.length, 1);
  assert.equal(cov.pauses[0].label, HALL_COVERAGE_PAUSE_LABEL);
  assert.equal(cov.pauses[0].startSec, 25 * 60);
  assert.equal(cov.pauses[0].endSec, 46 * 60);
  assert.equal(cov.pauses[0].durationSec, 21 * 60);
  assert.equal(cov.incompleteShiftCoverage, true); // 21/60 = 35% > 30%
  assert.equal(cov.incompleteLabel, HALL_INCOMPLETE_COVERAGE_LABEL);
  assert.equal(cov.coveredSeconds, 3600 - 21 * 60);
  assert.equal(cov.coveragePct, 65);
});

test('computeHallAudioCoverage detects leading/trailing gaps and excludes failed segment markers from speech', () => {
  // 2-hour recording (7200s):
  // - leading silence 0..25m (1500s > 1200s -> pause)
  // - failed segment marker at 12m must NOT break the leading gap!
  // - speech at 25m, 40m, 55m, 70m, 85m, 95m
  // - trailing silence 95m..120m (1500s > 1200s -> pause)
  // Total gaps = 3000s / 7200s = 41.67% > 30% -> incompleteShiftCoverage = true
  const transcript = [
    `${makeTimecode(12 * 60)} сегмент 2 не расшифрован`,
    `${makeTimecode(25 * 60)} Менеджер: Добрый день!`,
    `${makeTimecode(40 * 60)} Гость: Подскажите цену стрижки.`,
    `${makeTimecode(55 * 60)} Менеджер: Стрижка стоит две тысячи рублей.`,
    `${makeTimecode(70 * 60)} Гость: Хорошо, запишите меня.`,
    `${makeTimecode(85 * 60)} Менеджер: Записала вас на четверг.`,
    `${makeTimecode(95 * 60)} Гость: До свидания.`,
  ].join('\n');

  const cov = computeHallAudioCoverage({
    transcript,
    durationSeconds: 7200,
    roleSource: 'diarization',
    gapThresholdMinutes: 20,
  });

  assert.equal(cov.pauses.length, 2);
  assert.equal(cov.pauses[0].startSec, 0);
  assert.equal(cov.pauses[0].endSec, 25 * 60);
  assert.equal(cov.pauses[1].startSec, 95 * 60);
  assert.equal(cov.pauses[1].endSec, 120 * 60);
  assert.equal(cov.totalGapSeconds, 3000);
  assert.equal(cov.incompleteShiftCoverage, true);
  assert.equal(cov.incompleteLabel, 'неполное покрытие смены');
});

test('computeHallAudioCoverage keeps incompleteShiftCoverage=false when total pauses <= 30%', () => {
  // 10-hour recording (36000s) with one 25-min pause (1500s = 4.17% <= 30%)
  const lines: string[] = [];
  for (let m = 5; m <= 595; m += 10) {
    if (m > 100 && m < 125) continue; // 25-min gap (100m -> 125m)
    lines.push(`${makeTimecode(m * 60)} Менеджер: Обслуживание гостей у стойки.`);
  }

  const cov = computeHallAudioCoverage({
    transcript: lines.join('\n'),
    durationSeconds: 36000,
    roleSource: 'diarization',
    gapThresholdMinutes: 20,
  });

  assert.equal(cov.pauses.length, 1);
  assert.equal(cov.pauses[0].durationSec, 30 * 60); // 95m -> 125m = 30m
  assert.equal(cov.incompleteShiftCoverage, false);
  assert.equal(cov.incompleteLabel, undefined);
  assert.equal(cov.hasAnyPauses, true);
});

test('role_source="channels": manager silent > 20 min (even > 30%) while guest track records -> manager pause only, NOT incomplete whole recording', () => {
  // 6-hour recording (21600s = 360 min):
  // - Guest channel speaks every 10 minutes across the entire 6 hours (0 pauses!)
  // - Manager transmitter is charging from minute 60 to minute 240 (180 min = 50% of shift!)
  const lines: string[] = [];
  for (let m = 5; m <= 355; m += 10) {
    lines.push(`${makeTimecode(m * 60)} Гость: Разговор или звук у стойки ресепшена.`);
    if (m <= 60 || m >= 240) {
      lines.push(`${makeTimecode(m * 60 + 5)} Менеджер: Добрый день, чем могу помочь?`);
    }
  }

  const cov = computeHallAudioCoverage({
    transcript: lines.join('\n'),
    durationSeconds: 21600,
    roleSource: 'channels',
    gapThresholdMinutes: 20,
  });

  assert.equal(cov.perChannelMonitored, true);
  assert.ok(cov.channels);
  // Manager channel detects the battery charging pause
  assert.equal(cov.channels!.manager.pauses.length, 1);
  assert.equal(cov.channels!.manager.pauses[0].channel, 'manager');
  assert.equal(cov.channels!.manager.pauses[0].label, 'пауза покрытия');
  assert.ok(cov.channels!.manager.pauses[0].durationSec >= 170 * 60);
  // Guest channel kept recording without gaps
  assert.equal(cov.channels!.guest.pauses.length, 0);
  assert.equal(cov.channels!.guest.coveragePct, 100);
  // Whole recording is NOT marked incomplete because guest track kept recording!
  assert.equal(cov.pauses.length, 0);
  assert.equal(cov.incompleteShiftCoverage, false);
  assert.equal(cov.incompleteLabel, undefined);
  assert.equal(cov.managerOnlyPauseDetected, true);
  assert.equal(cov.hasAnyPauses, true);
});

test('role_source="channels": both channels silent simultaneously > 30% marks whole recording as «неполное покрытие смены»', () => {
  // 2-hour recording (7200s): both manager and guest silent from 10m to 70m (60m = 50% > 30%)
  const lines: string[] = [
    `${makeTimecode(5 * 60)} Менеджер: Добрый день!`,
    `${makeTimecode(10 * 60)} Гость: Здравствуйте!`,
    `${makeTimecode(70 * 60)} Менеджер: Проходите, пожалуйста.`,
    `${makeTimecode(71 * 60)} Гость: Спасибо.`,
    `${makeTimecode(88 * 60)} Менеджер: Как вам результат?`,
    `${makeTimecode(89 * 60)} Гость: Очень нравится.`,
    `${makeTimecode(105 * 60)} Менеджер: Всего доброго!`,
    `${makeTimecode(106 * 60)} Гость: До свидания.`,
  ];

  const cov = computeHallAudioCoverage({
    transcript: lines.join('\n'),
    durationSeconds: 7200,
    roleSource: 'channels',
    gapThresholdMinutes: 20,
  });

  assert.equal(cov.pauses.length, 1);
  assert.equal(cov.incompleteShiftCoverage, true);
  assert.equal(cov.incompleteLabel, 'неполное покрытие смены');
  assert.equal(cov.channels?.manager.pauses.length, 1);
  assert.equal(cov.channels?.guest.pauses.length, 1);
});

test('Coverage prompt block and post-processing guard forbid «менеджер молчал» / «гость остался без внимания» and never alter score or class', () => {
  const coverage = computeHallAudioCoverage({
    transcript: [
      `${makeTimecode(2 * 60)} Менеджер: Здравствуйте, салон красоты Fashion Look Studio, меня зовут Алина. Чем могу помочь?`,
      `${makeTimecode(3 * 60)} Гость: Хочу записаться на маникюр завтра в 14:00.`,
      `${makeTimecode(4 * 60)} Менеджер: Отлично, записала вас на маникюр завтра в 14:00, стоимость 2200 рублей. Ждём вас!`,
      `${makeTimecode(50 * 60)} Менеджер: Добрый день, проходите!`,
    ].join('\n'),
    durationSeconds: 3600,
    roleSource: 'channels',
    gapThresholdMinutes: 20,
  });

  assert.equal(coverage.incompleteShiftCoverage, true);

  const promptBlock = buildHallCoveragePromptBlock(coverage);
  assert.ok(promptBlock.includes('пауза покрытия'));
  assert.ok(promptBlock.includes('менеджер молчал'));
  assert.ok(promptBlock.includes('гость остался без внимания'));
  assert.ok(promptBlock.includes('H-A/H-B'));

  // Test phrase detector & sanitizer
  assert.equal(isHallCoverageMisinterpretationPhrase('Менеджер молчал более 30 минут'), true);
  assert.equal(isHallCoverageMisinterpretationPhrase('Гость остался без внимания у стойки'), true);
  assert.equal(isHallCoverageMisinterpretationPhrase('Не уточнила имя гостя'), false);

  const filtered = filterHallCoverageMisinterpretationMistakes([
    'Менеджер молчал 45 минут во время смены',
    'Гость остался без внимания у стойки ресепшена',
    'Не озвучила точную длительность процедуры',
  ]);
  assert.deepEqual(filtered, ['Не озвучила точную длительность процедуры']);

  const sanitizedSummary = sanitizeHallCoverageMisinterpretations(
    'Успешная запись на маникюр. Менеджер молчал 45 минут в середине смены. Гость остался без внимания.'
  );
  assert.ok(sanitizedSummary.includes('Успешная запись на маникюр.'));
  assert.ok(!/менеджер\s+молчал/i.test(sanitizedSummary));
  assert.ok(!/без\s+внимания/i.test(sanitizedSummary));

  // Verify applyHallCoverageGuardToAnalysisResult preserves operator_score & booking_status
  const mockResult: AnalysisResult = {
    is_conversation: true,
    transcript_summary:
      'Клиент записался на маникюр. Гость остался без внимания в паузе.\n- Ошибки и недочеты: Менеджер молчал 40 минут',
    booking_status: 'согласие',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      tone_client: 'позитивный',
      tone_manager: 'позитивный',
      call_outcome: 'запись',
      booking_status: 'согласие',
      client_issue: 'Запись на маникюр',
    },
    operator_score: 8.7,
    operator_mistakes: [
      'Менеджер молчал 40 минут',
      'Не предложила уход для рук',
    ],
    operator_comment: 'Хорошая консультация. Менеджер молчал длительное время.',
    recommendations: [],
  };

  const guarded = applyHallCoverageGuardToAnalysisResult(mockResult, {
    isHall: true,
    coverage,
  });
  assert.equal(guarded.operator_score, 8.7);
  assert.equal(guarded.booking_status, 'согласие');
  assert.deepEqual(guarded.operator_mistakes, ['Не предложила уход для рук']);
  assert.ok(!/менеджер\s+молчал/i.test(guarded.operator_comment));
  assert.ok(!/без\s+внимания/i.test(guarded.transcript_summary));

  // Verify generateLocalFallbackAnalysis produces identical non-null score regardless of incomplete shift coverage
  const dialogue = [
    `${makeTimecode(1 * 60)} Менеджер: Здравствуйте, салон красоты Fashion Look Studio, меня зовут Алина! Чем могу помочь?`,
    `${makeTimecode(2 * 60)} Гость: Здравствуйте, хочу записаться на маникюр завтра на 15:00.`,
    `${makeTimecode(3 * 60)} Менеджер: Маникюр с покрытием стоит 2200 рублей. На 15:00 завтра есть свободное окно. Записать вас?`,
    `${makeTimecode(4 * 60)} Гость: Да, запишите меня, пожалуйста.`,
    `${makeTimecode(5 * 60)} Менеджер: Отлично, записала вас на завтра в 15:00. Будем ждать вас, до свидания!`,
  ].join('\n');

  const withoutCoverageCtx = generateLocalFallbackAnalysis(
    dialogue,
    'GigaChat:Ultra',
    3600,
    'Fashion Look Studio',
    'test'
  );
  const withIncompleteCoverageCtx = generateLocalFallbackAnalysis(
    dialogue,
    'GigaChat:Ultra',
    3600,
    'Fashion Look Studio',
    'test',
    undefined,
    undefined,
    { isHall: true, coverage }
  );

  assert.ok(withIncompleteCoverageCtx.operator_score !== null);
  assert.equal(withIncompleteCoverageCtx.operator_score, withoutCoverageCtx.operator_score);
  assert.equal(withIncompleteCoverageCtx.booking_status, withoutCoverageCtx.booking_status);
});

test('VK daily report includes «Зал» block with «Покрытие записи: N часов из M» when hall recordings exist, and leaves phone-only reports unchanged', () => {
  const phoneCall: CallRecord = {
    call_id: 'phone-1',
    timestamp: '2026-12-07T08:30:00.000Z', // 12:30 UTC+4
    duration_seconds: 120,
    model_used: 'GigaChat:Ultra',
    transcript: 'Менеджер: Добрый день!\nКлиент: Запишите на маникюр.',
    summary: 'Запись на маникюр',
    booking_status: 'согласие',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'позитивный',
      tone_manager: 'позитивный',
      call_outcome: 'запись',
      booking_status: 'согласие',
      service: 'Маникюр',
    },
    trigger_phrases: [],
    recommendations: [],
    operator_score: 9.0,
    operator_comment: 'Отлично',
    status: 'completed',
    type: 'incoming',
    is_answered: true,
    source: 'phone',
  };

  // 1. Phone-only regression check: NO «Зал» section
  const phoneOnlyMetrics = aggregateDailyCallsReport([phoneCall], '2026-12-07', {
    timeZone: 'Europe/Samara',
    salonName: 'Fashion Look Studio',
  });
  assert.equal(phoneOnlyMetrics.hallStats, undefined);
  const phoneOnlyMsg = formatVkDailyReportMessage(phoneOnlyMetrics);
  assert.ok(!phoneOnlyMsg.includes('Покрытие записи:'));
  assert.ok(!phoneOnlyMsg.includes('🏢 Зал:'));

  // 2. With a 10-hour hall recording having 7.5 hours covered (2.5h pauses)
  const hallCall: CallRecord = {
    ...phoneCall,
    call_id: 'hall-shift-1',
    source: 'hall',
    hall_source: 'petlichka',
    role_source: 'channels',
    duration_seconds: 36000, // 10 hours
    hall_coverage: {
      expectedDurationSeconds: 36000,
      coveredSeconds: 27000, // 7.5 hours
      totalGapSeconds: 9000,
      coverageRatio: 0.75,
      coveragePct: 75,
      gapRatio: 0.25,
      gapThresholdMinutes: 20,
      incompleteThresholdRatio: 0.3,
      incompleteShiftCoverage: false,
      pauses: [
        {
          startSec: 7200,
          endSec: 16200,
          durationSec: 9000,
          startTimecode: '02:00:00',
          endTimecode: '04:30:00',
          channel: 'overall',
          label: 'пауза покрытия',
          reason: 'Подзарядка передатчика',
        },
      ],
      hasAnyPauses: true,
      perChannelMonitored: true,
      roleSource: 'channels',
      utteranceCount: 120,
      hasTimedUtterances: true,
    },
    hall_coverage_pct: 75,
    hall_coverage_incomplete: false,
    hall_coverage_pauses_count: 1,
  };

  const withHallMetrics = aggregateDailyCallsReport([phoneCall, hallCall], '2026-12-07', {
    timeZone: 'Europe/Samara',
    salonName: 'Fashion Look Studio',
  });

  assert.ok(withHallMetrics.hallStats);
  assert.equal(withHallMetrics.hallStats!.totalHallRecords, 1);
  assert.equal(withHallMetrics.hallStats!.coveredHours, 7.5);
  assert.equal(withHallMetrics.hallStats!.expectedHours, 10);
  assert.equal(withHallMetrics.hallStats!.coveragePct, 75);

  const withHallMsg = formatVkDailyReportMessage(withHallMetrics);
  assert.ok(withHallMsg.includes('🏢 Зал:'));
  assert.ok(withHallMsg.includes('Покрытие записи: 7.5 часов из 10'));
});

test('transcribeHallAudioWithPipeline computes and returns per-channel battery coverage metadata for stereo channels', async () => {
  const fakeWav = Buffer.from('RIFF0000WAVEfmt ', 'ascii');
  const res = await transcribeHallAudioWithPipeline({
    audioBuffer: fakeWav,
    callId: 'hall-cov-pipe-1',
    hallSource: 'petlichka',
    durationSecondsHint: 3600,
    deps: {
      convertAudio: () => ({ wavBuffer: fakeWav, channels: 2, durationSeconds: 3600 }),
      splitStereoChannels: () => ({
        leftWav: fakeWav,
        rightWav: fakeWav,
        leftDurationSeconds: 3600,
        rightDurationSeconds: 3600,
      }),
      segmentMonoTrack: (buf) => [{ segmentIndex: 1, startOffsetSec: 0, durationSec: 3600, buffer: buf }],
      transcribeMonoSegment: async (seg) => {
        if (seg.channel === 'L') {
          // Manager speaks at 2m and 58m -> 56-min gap on manager channel!
          return {
            text: 'Добрый день! Всего доброго!',
            engine: 'gigaam_v3',
            attemptedProvider: 'gigaam_v3',
            timedUtterances: [
              { start: 120, text: 'Добрый день!' },
              { start: 3480, text: 'Всего доброго!' },
            ],
          };
        }
        // Guest channel keeps recording every 10 minutes -> 0 gaps!
        return {
          text: 'Речь гостя у стойки',
          engine: 'gigaam_v3',
          attemptedProvider: 'gigaam_v3',
          timedUtterances: [
            { start: 300, text: 'Гость у стойки 1' },
            { start: 900, text: 'Гость у стойки 2' },
            { start: 1500, text: 'Гость у стойки 3' },
            { start: 2100, text: 'Гость у стойки 4' },
            { start: 2700, text: 'Гость у стойки 5' },
            { start: 3300, text: 'Гость у стойки 6' },
          ],
        };
      },
    },
  });

  assert.equal(res.roleSource, 'channels');
  assert.ok(res.coverage);
  assert.equal(res.coverage!.perChannelMonitored, true);
  assert.equal(res.coverage!.channels?.manager.pauses.length, 1);
  assert.equal(res.coverage!.channels?.guest.pauses.length, 0);
  // Manager channel paused, guest kept recording -> whole recording NOT incomplete!
  assert.equal(res.coverage!.incompleteShiftCoverage, false);
  assert.equal(res.coverage!.managerOnlyPauseDetected, true);
});
