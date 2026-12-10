/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  getHallRuntimeLimits,
  getHallDefaultId,
  getHallS3KeyPattern,
  getHallInboxPollIntervalMs,
  getTtlPolicyDays,
  HALL_DEFAULT_SEGMENT_SECONDS,
  HALL_DEFAULT_SEGMENT_OVERLAP,
} from '../hallAudioIngestion.js';
import {
  getAsrMaxConcurrent,
  getAsrRetrySequenceMinutes,
  getAsrRetryResetMinutes,
  getAsrSilenceProbeIntervalMs,
} from '../gigaam-asr.js';
import { getHallClassMinWords } from '../hallConsultationPrompt.js';
import { getHallConcurrency } from '../hallPipelineQueue.js';
import { computeHallAudioCoverage } from '../transcriptUtils.js';
import {
  HALL_CLASS_SCALE_META,
  getHallClassMeta,
  getHallSourceLabel,
  getHallRoleSourceLabel,
  parseTimecodeToSeconds,
  formatHallUtteranceWallClock,
  isHallUnrecognizedSegmentLine,
  formatTtlReglamentNotice,
  sortCallsPreservingHallClassRules,
} from '../hallUiUtils.js';
import { revokeConsent } from '../../store/consents.js';
import {
  aggregateDailyCallsReport,
  formatVkDailyReportMessage,
  sanitizeHallRemarkForVk,
} from '../vkDailyReport.js';
import type { CallRecord, ConsentRecord } from '../../types.js';
import type { AppDatabase } from '../../store/store.js';

function withTempEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 1. ENV Registry Synchronization (Code + .env.example + Dockerfile)
// ---------------------------------------------------------------------------

test('ENV registry: defaults in runtime config match reconciled specification', () => {
  withTempEnv(
    {
      HALL_DEFAULT_ID: undefined,
      HALL_INBOX_POLL_INTERVAL_MIN: undefined,
      HALL_MAX_FILE_MB: undefined,
      HALL_MAX_SEGMENTS: undefined,
      HALL_MAX_DURATION_HOURS: undefined,
      HALL_PAIR_WAIT_MINUTES: undefined,
      HALL_S3_KEY_PATTERN: undefined,
      HALL_SEGMENT_SECONDS: undefined,
      HALL_SEGMENT_OVERLAP: undefined,
      HALL_COVERAGE_GAP_MINUTES: undefined,
      HALL_COVERAGE_MAX_GAP_RATIO: undefined,
      HALL_CLASS_MIN_WORDS: undefined,
      HALL_CONCURRENCY: undefined,
      ASR_MAX_CONCURRENT: undefined,
      ASR_RETRY_SEQUENCE_MIN: undefined,
      ASR_RETRY_RESET_MIN: undefined,
      ASR_SILENCE_PROBE_MINUTES: undefined,
      TTL_AUDIO_DAYS: undefined,
      TTL_TRANSCRIPT_DAYS: undefined,
      TTL_FULL_DELETE_DAYS: undefined,
    },
    () => {
      assert.equal(HALL_DEFAULT_SEGMENT_SECONDS, 1800);
      assert.equal(HALL_DEFAULT_SEGMENT_OVERLAP, 60);

      const limits = getHallRuntimeLimits();
      assert.equal(getHallDefaultId(), 'hall-default');
      assert.equal(limits.defaultHallId, 'hall-default');
      assert.equal(getHallInboxPollIntervalMs(), 5 * 60 * 1000);
      assert.equal(limits.inboxPollIntervalMinutes, 5);
      assert.equal(limits.maxFileSizeMb, 200);
      assert.equal(limits.maxFileSizeBytes, 200 * 1024 * 1024);
      assert.equal(limits.maxSegments, 40);
      assert.equal(limits.maxDurationHours, 13);
      assert.equal(limits.pairWaitMinutes, 120);
      assert.equal(
        getHallS3KeyPattern(),
        'hall-inbox/${device_id}/YYYYMMDD_HHMMSS_${uuid}<ext>'
      );
      assert.equal(limits.segmentSeconds, 1800);
      assert.equal(limits.overlapSeconds, 60);
      assert.equal(limits.coverageGapMinutes, 20);
      assert.equal(limits.coverageMaxGapRatioPct, 30);
      assert.equal(limits.classMinWords, 20);
      assert.equal(getHallClassMinWords(), 20);
      assert.equal(getHallConcurrency(), 1);
      assert.equal(getAsrMaxConcurrent(), 1);
      assert.deepEqual(getAsrRetrySequenceMinutes(), [30, 60, 180]);
      assert.equal(getAsrRetryResetMinutes(), 15);
      assert.equal(getAsrSilenceProbeIntervalMs(), 60 * 60 * 1000);
      assert.deepEqual(getTtlPolicyDays(), {
        audioDays: 30,
        transcriptDays: 90,
        fullDeleteDays: 1095,
      });
    }
  );
});

test('ENV registry: runtime overrides are honored across hall, ASR, coverage, and TTL modules', () => {
  withTempEnv(
    {
      HALL_DEFAULT_ID: 'hall-samara-1',
      HALL_INBOX_POLL_INTERVAL_MIN: '10',
      HALL_MAX_FILE_MB: '150',
      HALL_MAX_SEGMENTS: '30',
      HALL_MAX_DURATION_HOURS: '10',
      HALL_PAIR_WAIT_MINUTES: '90',
      HALL_SEGMENT_SECONDS: '1500',
      HALL_SEGMENT_OVERLAP: '45',
      HALL_COVERAGE_GAP_MINUTES: '15',
      HALL_COVERAGE_MAX_GAP_RATIO: '25',
      HALL_CLASS_MIN_WORDS: '35',
      HALL_CONCURRENCY: '2',
      ASR_MAX_CONCURRENT: '2',
      ASR_RETRY_SEQUENCE_MIN: '10,20,40',
      ASR_RETRY_RESET_MIN: '5',
      ASR_SILENCE_PROBE_MINUTES: '30',
      TTL_AUDIO_DAYS: '14',
      TTL_TRANSCRIPT_DAYS: '60',
      TTL_FULL_DELETE_DAYS: '730',
    },
    () => {
      const limits = getHallRuntimeLimits();
      assert.equal(limits.defaultHallId, 'hall-samara-1');
      assert.equal(getHallInboxPollIntervalMs(), 10 * 60 * 1000);
      assert.equal(limits.maxFileSizeMb, 150);
      assert.equal(limits.maxSegments, 30);
      assert.equal(limits.maxDurationHours, 10);
      assert.equal(limits.pairWaitMinutes, 90);
      assert.equal(limits.segmentSeconds, 1500);
      assert.equal(limits.overlapSeconds, 45);
      assert.equal(limits.coverageGapMinutes, 15);
      assert.equal(limits.coverageMaxGapRatioPct, 25);
      assert.equal(getHallClassMinWords(), 35);
      assert.equal(getHallConcurrency(), 2);
      assert.equal(getAsrMaxConcurrent(), 2);
      assert.deepEqual(getAsrRetrySequenceMinutes(), [10, 20, 40]);
      assert.equal(getAsrRetryResetMinutes(), 5);
      assert.equal(getAsrSilenceProbeIntervalMs(), 30 * 60 * 1000);
      assert.deepEqual(getTtlPolicyDays(), {
        audioDays: 14,
        transcriptDays: 60,
        fullDeleteDays: 730,
      });

      // Verify HALL_COVERAGE_GAP_MINUTES=15 and HALL_COVERAGE_MAX_GAP_RATIO=25 affect computeHallAudioCoverage
      // Single 17-minute gap (00:01 -> 00:18) inside 60 min (28.3%):
      // > 15m custom gap threshold & > 25% custom ratio threshold (would NOT trigger under default 20m / 30%)
      const cov = computeHallAudioCoverage({
        transcript: [
          '[00:01:00] Менеджер: Добрый день, проходите пожалуйста.',
          '[00:18:00] Менеджер: Подскажите, какой оттенок вам нравится?',
          '[00:32:00] Менеджер: Давайте посмотрим палитру при дневном свете.',
          '[00:46:00] Менеджер: Отлично, записываю вас на завтра в двенадцать.',
          '[00:59:00] Менеджер: До встречи, хорошего дня!',
        ].join('\n'),
        durationSeconds: 3600,
        roleSource: 'mixed',
      });
      assert.equal(cov.gapThresholdMinutes, 15);
      assert.equal(cov.pauses.length, 1);
      assert.equal(cov.incompleteShiftCoverage, true);
    }
  );
});

test('ENV registry: .env.example and Dockerfile declare every required Hall/ASR/TTL variable', () => {
  const rootDir = process.cwd();
  const envExample = fs.readFileSync(path.join(rootDir, '.env.example'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');

  const requiredEntries = [
    'HALL_DEFAULT_ID=hall-default',
    'HALL_INBOX_PREFIX=hall-inbox/',
    'HALL_INBOX_POLL_INTERVAL_MIN=5',
    'HALL_MAX_FILE_MB=200',
    'HALL_MAX_SEGMENTS=40',
    'HALL_MAX_DURATION_HOURS=13',
    'HALL_PAIR_WAIT_MINUTES=120',
    'HALL_SEGMENT_SECONDS=1800',
    'HALL_SEGMENT_OVERLAP=60',
    'HALL_COVERAGE_GAP_MINUTES=20',
    'HALL_COVERAGE_MAX_GAP_RATIO=30',
    'HALL_CLASS_MIN_WORDS=20',
    'HALL_CONCURRENCY=1',
    'ASR_MAX_CONCURRENT=1',
    'ASR_RETRY_SEQUENCE_MIN=30,60,180',
    'ASR_RETRY_RESET_MIN=15',
    'ASR_SILENCE_PROBE_MINUTES=60',
    'TTL_AUDIO_DAYS=30',
    'TTL_TRANSCRIPT_DAYS=90',
    'TTL_FULL_DELETE_DAYS=1095',
  ];

  for (const entry of requiredEntries) {
    assert.ok(envExample.includes(entry), `.env.example must include ${entry}`);
    assert.ok(dockerfile.includes(entry), `Dockerfile must include ${entry}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Section F — Hall UI Helpers (Class Badges, Wall-Clock Time, Markers, TTL, Sort)
// ---------------------------------------------------------------------------

test('Section F: class scale H-A..H-D maps to required tones (gray / yellow / green) and labels', () => {
  assert.equal(HALL_CLASS_SCALE_META['H-A'].tone, 'neutral');
  assert.equal(HALL_CLASS_SCALE_META['H-A'].isEvaluable, false);
  assert.equal(HALL_CLASS_SCALE_META['H-B'].tone, 'neutral');
  assert.equal(HALL_CLASS_SCALE_META['H-B'].isEvaluable, false);
  assert.equal(HALL_CLASS_SCALE_META['H-C'].tone, 'yellow');
  assert.equal(HALL_CLASS_SCALE_META['H-C'].isEvaluable, true);
  assert.equal(HALL_CLASS_SCALE_META['H-D'].tone, 'green');
  assert.equal(HALL_CLASS_SCALE_META['H-D'].isEvaluable, true);

  assert.equal(getHallClassMeta('H-D')?.label, 'Запись оформлена в зале');
  assert.equal(getHallSourceLabel('dictaphone'), 'Диктофон');
  assert.equal(getHallSourceLabel('petlichka'), 'Петличка');
  assert.equal(getHallSourceLabel('pc_recorder'), 'ПК-рекордер');
  assert.ok(getHallRoleSourceLabel('device').includes('device'));
});

test('Section F: utterance hover wall-clock time computes exact salon time from started_at + timecode', () => {
  const offsetSec = parseTimecodeToSeconds('[00:12:34]');
  assert.equal(offsetSec, 754);
  const wallClock = formatHallUtteranceWallClock(
    '2026-12-07T09:15:00+04:00',
    offsetSec,
    'Europe/Samara'
  );
  assert.equal(wallClock, '09:27');
});

test('Section F: unrecognized segment marker detector distinguishes markers from normal speech', () => {
  assert.equal(isHallUnrecognizedSegmentLine('[сегмент 2 не расшифрован]'), true);
  assert.equal(isHallUnrecognizedSegmentLine('[00:30:00] [сегмент 3 не расшифрован — ошибка ASR]'), true);
  assert.equal(isHallUnrecognizedSegmentLine('[00:05:10] Менеджер: Здравствуйте, присаживайтесь!'), false);
});

test('Section F/G: 152-FZ TTL notice formats dynamically from settings without hardcoded numbers', () => {
  const customNotice = formatTtlReglamentNotice({
    audioDays: 14,
    transcriptDays: 60,
    fullDeleteDays: 730,
  });
  assert.equal(
    customNotice,
    'Аудио удаляется через 14 дней, стенограмма — через 60 дней, полная очистка — через 2 года'
  );

  const defaultNotice = formatTtlReglamentNotice({
    audioDays: 30,
    transcriptDays: 90,
    fullDeleteDays: 1095,
  });
  assert.equal(
    defaultNotice,
    'Аудио удаляется через 30 дней, стенограмма — через 90 дней, полная очистка — через 3 года'
  );
});

test('Section F: CallList sorting never hoists empty H-A hall records above scored calls', () => {
  const calls: CallRecord[] = [
    {
      call_id: 'hall-ha-empty',
      source: 'hall',
      hall_source: 'dictaphone',
      timestamp: '2026-12-07T14:00:00+04:00',
      started_at: '2026-12-07T14:00:00+04:00',
      duration_seconds: 120,
      status: 'completed',
      operator_score: null,
      hall_consultation: {
        hall_class: 'H-A',
        overall_score: null,
        summary: {
          service: 'не указано',
          guest_request: 'не указано',
          manager_offer: 'не указано',
          price_quoted: 'не озвучено',
          consultation_outcome: 'пустая запись',
          booking_details: 'не применимо',
          objections: 'нет',
          personal_details: 'нет',
        },
        criteria: [],
        mistakes: [],
      },
    } as unknown as CallRecord,
    {
      call_id: 'phone-low-score',
      source: 'phone',
      timestamp: '2026-12-07T11:00:00+04:00',
      duration_seconds: 95,
      status: 'completed',
      operator_score: 4,
    } as unknown as CallRecord,
    {
      call_id: 'hall-hd-good',
      source: 'hall',
      hall_source: 'petlichka',
      timestamp: '2026-12-07T12:00:00+04:00',
      started_at: '2026-12-07T12:00:00+04:00',
      duration_seconds: 420,
      status: 'completed',
      operator_score: 9,
      hall_consultation: {
        hall_class: 'H-D',
        overall_score: 9,
        summary: {
          service: 'Окрашивание Airtouch',
          guest_request: 'Осветление',
          manager_offer: 'Airtouch с уходом',
          price_quoted: '9500 ₽',
          consultation_outcome: 'Запись оформлена',
          booking_details: 'Завтра 12:00',
          objections: 'нет',
          personal_details: 'Аллергия на аммиак',
        },
        criteria: [],
        mistakes: [],
      },
    } as unknown as CallRecord,
  ];

  // Default sort: newest first
  const byDateDesc = sortCallsPreservingHallClassRules(calls, 'date_desc');
  assert.deepEqual(
    byDateDesc.map((c) => c.call_id),
    ['hall-ha-empty', 'hall-hd-good', 'phone-low-score']
  );

  // Problematic / low-score sort: H-A empty record MUST stay at the bottom, never hoisted
  const byProblematic = sortCallsPreservingHallClassRules(calls, 'problematic');
  assert.deepEqual(
    byProblematic.map((c) => c.call_id),
    ['phone-low-score', 'hall-hd-good', 'hall-ha-empty']
  );

  const byScoreAsc = sortCallsPreservingHallClassRules(calls, 'score_asc');
  assert.deepEqual(
    byScoreAsc.map((c) => c.call_id),
    ['phone-low-score', 'hall-hd-good', 'hall-ha-empty']
  );
});

// ---------------------------------------------------------------------------
// 3. Section G — 152-FZ Right to Erasure for Hall Records + S3 Archives
// ---------------------------------------------------------------------------

test('Section G: revokeConsent erases matched hall record and its encrypted S3 archive keys (incl. rx1/rx2)', async () => {
  const consentId = 'consent-hall-001';
  const consentStoreState = {
    consents: [
      {
        consent_id: consentId,
        client_phone_masked: 'Зал (hall-samara)',
        client_phone_hash: 'hash-hall-001',
        consent_date: '2026-12-07T09:15:00+04:00',
        consent_method: 'hall_signage',
        consent_source: 'auto',
        call_id_origin: 'hall-pc-pair-1',
        hall_id: 'hall-samara',
        consent_text_version: '1.0',
        purposes: ['quality_control', 'ai_analysis'],
        data_categories: ['voice', 'call_content'],
        third_party_sharing: true,
        status: 'active',
        revoked_date: null,
        retention_period_days: 90,
        updated_at: '2026-12-07T09:15:00+04:00',
      } as ConsentRecord,
    ],
  };

  let dbState: AppDatabase = {
    calls: [
      {
        call_id: 'hall-pc-pair-1',
        source: 'hall',
        hall_source: 'pc_recorder',
        hall_id: 'hall-samara',
        consent_id: consentId,
        timestamp: '2026-12-07T09:15:00+04:00',
        duration_seconds: 1200,
        status: 'completed',
        hall_archive_s3_key: 'hall-archive/2026/12/07/hall-pc-pair-1.enc',
        hall_pair_tracks: {
          rx1: {
            deviceId: 'pc-rx1',
            filename: 'seg_20261207_0915_rx1.wav',
            archiveS3Key: 'hall-archive/2026/12/07/rx1.enc',
          },
          rx2: {
            deviceId: 'pc-rx2',
            filename: 'seg_20261207_0915_rx2.wav',
            archiveS3Key: 'hall-archive/2026/12/07/rx2.enc',
          },
        },
      } as unknown as CallRecord,
      {
        call_id: 'hall-other-keep',
        source: 'hall',
        hall_source: 'dictaphone',
        hall_id: 'hall-samara',
        consent_id: 'consent-other-999',
        timestamp: '2026-12-07T11:00:00+04:00',
        duration_seconds: 600,
        status: 'completed',
        hall_archive_s3_key: 'hall-archive/2026/12/07/other.enc',
      } as unknown as CallRecord,
      {
        call_id: 'phone-keep',
        source: 'phone',
        timestamp: '2026-12-07T12:00:00+04:00',
        duration_seconds: 180,
        status: 'completed',
        full_phone: '+79995554433',
      } as unknown as CallRecord,
    ],
  } as unknown as AppDatabase;

  const deletedS3KeysSpy: string[] = [];

  const result = await revokeConsent(consentId, {
    readConsentStoreFn: async () => consentStoreState,
    writeConsentStoreFn: async (next) => {
      consentStoreState.consents = next.consents;
    },
    readStoreFn: async () => dbState,
    writeStoreFn: async (next) => {
      dbState = next;
    },
    deleteS3Object: async (key: string) => {
      deletedS3KeysSpy.push(key);
      return true;
    },
  });

  assert.equal(result.deletedCallsCount, 1);
  assert.equal(result.deletedHallCallsCount, 1);
  assert.deepEqual(deletedS3KeysSpy.sort(), [
    'hall-archive/2026/12/07/hall-pc-pair-1.enc',
    'hall-archive/2026/12/07/rx1.enc',
    'hall-archive/2026/12/07/rx2.enc',
  ]);
  assert.deepEqual(
    dbState.calls.map((c) => c.call_id),
    ['hall-other-keep', 'phone-keep']
  );
  assert.equal(consentStoreState.consents[0].status, 'revoked');
  assert.ok(consentStoreState.consents[0].revoked_date);
});

// ---------------------------------------------------------------------------
// 4. Section H — Daily VK Report Hall Block (No-Zero, H-C+H-D Avg, Zero PII, Failures)
// ---------------------------------------------------------------------------

test('Section H: VK daily report completely omits Hall block when there are 0 hall records', () => {
  const phoneCalls: CallRecord[] = [
    {
      call_id: 'phone-1',
      source: 'phone',
      type: 'incoming',
      timestamp: '2026-12-07T10:30:00+04:00',
      duration_seconds: 150,
      is_answered: true,
      status: 'completed',
      booking_status: 'согласие',
      operator_score: 8,
    } as unknown as CallRecord,
  ];

  const metrics = aggregateDailyCallsReport(phoneCalls, '2026-12-07', {
    timeZone: 'Europe/Samara',
    salonName: 'Салон Красоты',
  });
  assert.equal(metrics.hallStats, undefined);

  const message = formatVkDailyReportMessage(metrics);
  assert.ok(!message.includes('🏢 Зал:'), 'VK report must not include Hall block when 0 hall records');
  assert.ok(!/Зал:\s*0/i.test(message), 'VK report must never display "Зал: 0"');
});

test('Section H: VK daily report Hall block computes H-C+H-D avg, strips all PII from remarks, and reports coverage + failures', () => {
  const calls: CallRecord[] = [
    {
      call_id: 'hall-hd-1',
      source: 'hall',
      hall_source: 'petlichka',
      timestamp: '2026-12-07T09:15:00+04:00',
      started_at: '2026-12-07T09:15:00+04:00',
      duration_seconds: 7200, // 2h
      is_answered: true,
      status: 'completed',
      operator_score: 9,
      hall_consultation: {
        hall_class: 'H-D',
        overall_score: 9,
        summary: {
          service: 'Airtouch',
          guest_request: 'Осветление',
          manager_offer: 'Airtouch + уход',
          price_quoted: '10 000 ₽',
          consultation_outcome: 'Запись оформлена',
          booking_details: '08.12 13:00',
          objections: 'нет',
          personal_details: 'Аллергия на аммиак',
        },
        criteria: [],
        mistakes: [
          {
            criterion_id: 'K6',
            title:
              'К6: Не уточнила бюджет у гостя Елена Иванова (+7 999 123-45-67) «у меня аллергия на аммиак»',
          },
        ],
      },
      hall_coverage: {
        expectedDurationSeconds: 7200,
        coveredSeconds: 6840, // 1.9h
        coverageRatio: 0.95,
        coveragePct: 95,
        gapThresholdMinutes: 20,
        pauses: [],
        incompleteShiftCoverage: false,
        perChannelMonitored: true,
      },
    } as unknown as CallRecord,
    {
      call_id: 'hall-hc-1',
      source: 'hall',
      hall_source: 'pc_recorder',
      timestamp: '2026-12-07T12:00:00+04:00',
      started_at: '2026-12-07T12:00:00+04:00',
      duration_seconds: 7200, // 2h
      is_answered: true,
      status: 'completed',
      transcript_incomplete: true,
      operator_score: 7,
      hall_consultation: {
        hall_class: 'H-C',
        overall_score: 7,
        summary: {
          service: 'Стрижка',
          guest_request: 'Обновить форму',
          manager_offer: 'Стрижка у стилиста',
          price_quoted: '3500 ₽',
          consultation_outcome: 'Ушла думать',
          booking_details: 'не применимо',
          objections: 'Дорого',
          personal_details: 'нет',
        },
        criteria: [],
        mistakes: [
          {
            criterion_id: 'K7',
            title: 'Не предложена конкретная дата следующего визита [00:14:20]',
          },
        ],
      },
      hall_coverage: {
        expectedDurationSeconds: 7200,
        coveredSeconds: 5760, // 1.6h
        coverageRatio: 0.8,
        coveragePct: 80,
        gapThresholdMinutes: 20,
        pauses: [{ startSec: 1200, endSec: 2640, durationSec: 1440 }],
        incompleteShiftCoverage: false,
        perChannelMonitored: true,
      },
    } as unknown as CallRecord,
    {
      call_id: 'hall-hb-1',
      source: 'hall',
      hall_source: 'dictaphone',
      timestamp: '2026-12-07T15:00:00+04:00',
      started_at: '2026-12-07T15:00:00+04:00',
      duration_seconds: 3600, // 1h
      is_answered: true,
      status: 'completed',
      operator_score: 1, // Deliberate low score on H-B — MUST NOT dilute H-C + H-D avg!
      hall_consultation: {
        hall_class: 'H-B',
        overall_score: null,
        summary: {
          service: 'Укладка',
          guest_request: 'Узнать цену',
          manager_offer: 'Озвучена цена',
          price_quoted: '2000 ₽',
          consultation_outcome: 'Короткий фрагмент',
          booking_details: 'не применимо',
          objections: 'нет',
          personal_details: 'нет',
        },
        criteria: [],
        mistakes: [],
      },
      hall_coverage: {
        expectedDurationSeconds: 3600,
        coveredSeconds: 3600,
        coverageRatio: 1,
        coveragePct: 100,
        gapThresholdMinutes: 20,
        pauses: [],
        incompleteShiftCoverage: false,
        perChannelMonitored: false,
      },
    } as unknown as CallRecord,
    {
      call_id: 'hall-ha-asr-fail',
      source: 'hall',
      hall_source: 'dictaphone',
      timestamp: '2026-12-07T17:00:00+04:00',
      started_at: '2026-12-07T17:00:00+04:00',
      duration_seconds: 3600, // 1h
      is_answered: true,
      status: 'needs_transcription',
      operator_score: null,
      hall_consultation: {
        hall_class: 'H-A',
        overall_score: null,
        summary: {
          service: 'не указано',
          guest_request: 'не указано',
          manager_offer: 'не указано',
          price_quoted: 'не озвучено',
          consultation_outcome: 'пустая запись',
          booking_details: 'не применимо',
          objections: 'нет',
          personal_details: 'нет',
        },
        criteria: [],
        mistakes: [],
      },
      hall_coverage: {
        expectedDurationSeconds: 3600,
        coveredSeconds: 1800,
        coverageRatio: 0.5,
        coveragePct: 50,
        gapThresholdMinutes: 20,
        pauses: [{ startSec: 0, endSec: 1800, durationSec: 1800 }],
        incompleteShiftCoverage: true,
        perChannelMonitored: false,
      },
    } as unknown as CallRecord,
  ];

  // Sanitizer unit assertion
  const cleanRemark = sanitizeHallRemarkForVk(
    'К6: Не уточнила бюджет у гостя Елена Иванова (+7 999 123-45-67) «у меня аллергия на аммиак»'
  );
  assert.ok(!cleanRemark.includes('Елена'), 'Guest first name must be stripped');
  assert.ok(!cleanRemark.includes('Иванова'), 'Guest surname must be stripped');
  assert.ok(!cleanRemark.includes('999'), 'Phone digits must be stripped');
  assert.ok(!cleanRemark.includes('аллергия'), 'Verbatim quote must be stripped');

  const metrics = aggregateDailyCallsReport(calls, '2026-12-07', {
    timeZone: 'Europe/Samara',
    salonName: 'Салон Красоты',
    hallInboxFailedCount: 2,
  });

  assert.ok(metrics.hallStats);
  assert.equal(metrics.hallStats!.classHDCount, 1);
  assert.equal(metrics.hallStats!.classHCCount, 1);
  assert.equal(metrics.hallStats!.classHBCount, 1);
  assert.equal(metrics.hallStats!.classHACount, 1);
  assert.equal(metrics.hallStats!.avgEvaluatedScore, 8);
  assert.equal(metrics.hallStats!.evaluatedScoredCount, 2);
  assert.equal(metrics.hallStats!.incompleteTranscriptCount, 1);
  assert.equal(metrics.hallStats!.asrUnavailableCount, 1);
  assert.equal(metrics.hallStats!.inboxFailedCount, 2);
  assert.ok(metrics.hallStats!.topRemarks.length >= 1 && metrics.hallStats!.topRemarks.length <= 2);

  const message = formatVkDailyReportMessage(metrics);
  assert.ok(message.includes('🏢 Зал:'));
  assert.ok(message.includes('Записей оформлено в зале: 1 (H-D), консультаций: 1 (H-C), фрагментов: 1, пустых (H-A): 1'));
  assert.ok(message.includes('Средний балл (H-C + H-D): 8/10 (оценено записей: 2)'));
  assert.ok(message.includes('Типовые замечания дня:'));
  assert.ok(message.includes('Покрытие записи: 5 часов из 6'));
  assert.ok(message.includes('Сбои: неполных записей: 1, недоступен ASR: 1, в failed/: 2'));

  // Zero PII assertions on entire VK payload
  assert.ok(!message.includes('Елена'));
  assert.ok(!message.includes('Иванова'));
  assert.ok(!message.includes('123-45-67'));
  assert.ok(!message.includes('аллергия'));
});
