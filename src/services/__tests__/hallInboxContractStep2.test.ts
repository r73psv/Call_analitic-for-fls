/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppDatabase } from '../../store/store.js';
import {
  buildHallContractSegmentKeys,
  buildHallSegmentManifest,
  buildHallUnsortedKey,
  isValidCalendarYmd,
  parseHallInboxContractKey,
  validateHallContractAgainstRegistry,
  validateHallSegmentManifest,
} from '../hallInboxContract.js';
import {
  configureHallSegmentPersistenceForTesting,
  ensureHallRegistryInitialized,
  getHallDailyStats,
  upsertHallSegmentSummary,
} from '../hallRegistry.js';

function createDbFixture(): AppDatabase {
  const db: AppDatabase = {
    calls: [
      {
        call_id: 'megafon-isolation-check-1',
        timestamp: '2026-12-18T08:00:00.000Z',
        duration_seconds: 65,
        model_used: 'GigaChat:Lite',
        transcript: 'Менеджер: Добрый день',
        summary: 'Телефонный звонок',
        key_facts: {
          is_dispute: false,
          dispute_reason: null,
          promises: [],
          tone_client: 'нейтральный',
          tone_manager: 'позитивный',
          call_outcome: 'запись',
        },
        trigger_phrases: [],
        recommendations: [],
        operator_score: 10,
        operator_comment: 'Ок',
        status: 'completed',
      },
    ],
    logs: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: {
        apiVersion: 'json_rpc',
        token: 'phone-token-untouched',
        webhookUrl: '/api/calls/webhook',
        autoImport: true,
        active: true,
      },
      vk: { token: '', chatId: '', enabled: false, template: '' },
      yclients: { partnerToken: '', salonId: '', enabled: false },
    },
  };
  ensureHallRegistryInitialized(db, { nowIso: '2026-12-18T00:00:00.000Z' });
  return db;
}

test('Шаг 2: строгий парсинг контрактных ключей S3 hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.wav|.json', () => {
  const wav = parseHallInboxContractKey('hall-inbox/hall1/20261218/pc-hall1/seg_143512_250.wav');
  assert.equal(wav.valid, true);
  if (wav.valid) {
    assert.equal(wav.kind, 'segment_audio');
    assert.equal(wav.hallId, 'hall1');
    assert.equal(wav.dateYmd, '20261218');
    assert.equal(wav.sourceId, 'pc-hall1');
    assert.equal(wav.stem, 'seg_143512_250');
    assert.equal(wav.hours, 14);
    assert.equal(wav.minutes, 35);
    assert.equal(wav.seconds, 12);
    assert.equal(wav.millis, 250);
    assert.equal(wav.audioKey, 'hall-inbox/hall1/20261218/pc-hall1/seg_143512_250.wav');
    assert.equal(wav.manifestKey, 'hall-inbox/hall1/20261218/pc-hall1/seg_143512_250.json');
  }

  const manifest = parseHallInboxContractKey('hall-inbox/hall2/20261218/android-01/seg_090501_007.json');
  assert.equal(manifest.valid, true);
  if (manifest.valid) {
    assert.equal(manifest.kind, 'segment_manifest');
    assert.equal(manifest.audioKey, 'hall-inbox/hall2/20261218/android-01/seg_090501_007.wav');
  }

  const unsortedSub = parseHallInboxContractKey('hall-inbox/_unsorted/20261218/unknown_hall/foo.wav');
  assert.equal(unsortedSub.valid, false);
  assert.equal(unsortedSub.kind, 'managed_subfolder');
});

test('Шаг 2: классификация нарушений контракта S3-ключей для отправки в _unsorted/', () => {
  assert.equal(isValidCalendarYmd('20261218'), true);
  assert.equal(isValidCalendarYmd('20260230'), false);
  assert.equal(isValidCalendarYmd('20261301'), false);

  const outside = parseHallInboxContractKey('audio-archive/phone/call1.wav');
  assert.equal(outside.valid, false);
  if (!outside.valid && outside.kind === 'contract_violation') {
    assert.equal(outside.reason, 'outside_inbox_prefix');
  }

  const badDepth = parseHallInboxContractKey('hall-inbox/hall1/seg_143512_000.wav');
  assert.equal(badDepth.valid, false);
  if (!badDepth.valid && badDepth.kind === 'contract_violation') {
    assert.equal(badDepth.reason, 'invalid_path_depth');
  }

  const badHall = parseHallInboxContractKey('hall-inbox/Hall One/20261218/pc-hall1/seg_143512_000.wav');
  assert.equal(badHall.valid, false);
  if (!badHall.valid && badHall.kind === 'contract_violation') {
    assert.equal(badHall.reason, 'invalid_hall_id');
  }

  const badDate = parseHallInboxContractKey('hall-inbox/hall1/20260230/pc-hall1/seg_143512_000.wav');
  assert.equal(badDate.valid, false);
  if (!badDate.valid && badDate.kind === 'contract_violation') {
    assert.equal(badDate.reason, 'invalid_date_ymd');
  }

  const badFilename = parseHallInboxContractKey('hall-inbox/hall1/20261218/pc-hall1/random_voice.mp3');
  assert.equal(badFilename.valid, false);
  if (!badFilename.valid && badFilename.kind === 'contract_violation') {
    assert.equal(badFilename.reason, 'invalid_segment_filename');
  }

  const badTime = parseHallInboxContractKey('hall-inbox/hall1/20261218/pc-hall1/seg_256100_000.wav');
  assert.equal(badTime.valid, false);
  if (!badTime.valid && badTime.kind === 'contract_violation') {
    assert.equal(badTime.reason, 'invalid_segment_time');
  }

  const unsortedKey = buildHallUnsortedKey({
    originalKey: 'hall-inbox/hall1/20261218/pc-hall1/random_voice.mp3',
    reason: 'invalid_segment_filename',
    now: new Date('2026-12-18T10:20:30.400Z'),
  });
  assert.ok(unsortedKey.startsWith('hall-inbox/_unsorted/20261218/invalid_segment_filename/'));
  assert.ok(unsortedKey.endsWith('_random_voice.mp3'));
});

test('Шаг 2: построение ключей сегмента по контракту с учётом часового пояса салона', () => {
  const keys = buildHallContractSegmentKeys({
    hallId: 'hall3',
    sourceId: 'android-hall3',
    startedAt: '2026-12-18T10:35:12.045Z',
    timeZone: 'Europe/Samara', // UTC+4 -> 14:35:12
  });
  assert.equal(keys.dateYmd, '20261218');
  assert.equal(keys.stem, 'seg_143512_045');
  assert.equal(keys.audioKey, 'hall-inbox/hall3/20261218/android-hall3/seg_143512_045.wav');
  assert.equal(keys.manifestKey, 'hall-inbox/hall3/20261218/android-hall3/seg_143512_045.json');
});

test('Шаг 2: валидация JSON-манифеста seg_{HHMMSS}_{мс}.json и сверка контрольной суммы', () => {
  const sha = 'a'.repeat(64);
  const manifestObj = buildHallSegmentManifest({
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    startedAt: '2026-12-18T14:35:12.250+04:00',
    durationSec: 60,
    sampleRate: 16000,
    channels: 1,
    sha256: sha,
    sizeBytes: 1920044,
    sourceKind: 'pc_ffmpeg',
    normalized: true,
  });

  const ok = validateHallSegmentManifest(Buffer.from(JSON.stringify(manifestObj), 'utf-8'), {
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    actualSha256: sha,
    actualSizeBytes: 1920044,
  });
  assert.equal(ok.valid, true);
  if (ok.valid) {
    assert.equal(ok.manifest.hall_id, 'hall1');
    assert.equal(ok.manifest.duration_sec, 60);
    assert.equal(ok.manifest.normalized, true);
  }

  const badJson = validateHallSegmentManifest('{not-json');
  assert.equal(badJson.valid, false);
  if (!badJson.valid) assert.equal(badJson.reason, 'invalid_manifest_json');

  const mismatchHall = validateHallSegmentManifest(manifestObj as unknown as Record<string, unknown>, {
    hallId: 'hall2',
    sourceId: 'pc-hall1',
  });
  assert.equal(mismatchHall.valid, false);
  if (!mismatchHall.valid) assert.equal(mismatchHall.reason, 'manifest_mismatch');

  const badSha = validateHallSegmentManifest(manifestObj as unknown as Record<string, unknown>, {
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    actualSha256: 'b'.repeat(64),
  });
  assert.equal(badSha.valid, false);
  if (!badSha.valid) assert.equal(badSha.reason, 'manifest_sha256_mismatch');
});

test('Шаг 2: валидация против реестра Hall/Source и дневная агрегация (hall_id, date_ymd) поверх окна 500', () => {
  const db = createDbFixture();
  const phoneCallsBefore = JSON.stringify(db.calls);

  const validCheck = validateHallContractAgainstRegistry(
    { hallId: 'hall1', sourceId: 'pc-hall1' },
    db
  );
  assert.equal(validCheck.valid, true);

  const unknownHall = validateHallContractAgainstRegistry(
    { hallId: 'hall99', sourceId: 'pc-hall99' },
    db
  );
  assert.equal(unknownHall.valid, false);
  assert.equal(unknownHall.reason, 'unknown_hall');

  const unknownSource = validateHallContractAgainstRegistry(
    { hallId: 'hall1', sourceId: 'new-mic' },
    db
  );
  assert.equal(unknownSource.valid, false);
  assert.equal(unknownSource.reason, 'unknown_source');

  const autoRegAllowed = validateHallContractAgainstRegistry(
    { hallId: 'hall1', sourceId: 'new-mic' },
    db,
    { allowUnregisteredSource: true }
  );
  assert.equal(autoRegAllowed.valid, true);

  // Проверяем агрегацию (hall_id, date_ymd) при ограничении окна сводок
  configureHallSegmentPersistenceForTesting({ summaryLimit: 3 });
  for (let i = 1; i <= 6; i++) {
    upsertHallSegmentSummary(db, {
      id: `seg-${i}`,
      hall_id: 'hall1',
      source_id: 'pc-hall1',
      date_ymd: '20261218',
      s3_audio_key: `hall-inbox/hall1/20261218/pc-hall1/seg_10000${i}_000.wav`,
      started_at: `2026-12-18T10:00:0${i}.000Z`,
      duration_sec: 60,
      size_bytes: 1000,
      status: 'received',
      received_at: `2026-12-18T10:01:0${i}.000Z`,
    });
  }
  // Обновляем статус последнего сегмента -> не должно дублировать segments_count / duration
  upsertHallSegmentSummary(db, {
    id: 'seg-6',
    hall_id: 'hall1',
    source_id: 'pc-hall1',
    date_ymd: '20261218',
    s3_audio_key: 'hall-inbox/hall1/20261218/pc-hall1/seg_100006_000.wav',
    started_at: '2026-12-18T10:00:06.000Z',
    duration_sec: 60,
    size_bytes: 1000,
    status: 'processed',
    received_at: '2026-12-18T10:02:00.000Z',
  });

  assert.equal(db.hallSegments?.length, 3);
  const daily = getHallDailyStats(db, { hallId: 'hall1', dateYmd: '20261218' });
  assert.equal(daily.length, 1);
  assert.equal(daily[0].segments_count, 6);
  assert.equal(daily[0].processed_count, 1);
  assert.equal(daily[0].total_duration_sec, 360);
  assert.equal(daily[0].total_size_bytes, 6000);
  assert.equal(daily[0].first_segment_at, '2026-12-18T10:00:01.000Z');
  assert.equal(daily[0].last_segment_at, '2026-12-18T10:00:06.000Z');

  // Телефонный модуль не затронут
  assert.equal(JSON.stringify(db.calls), phoneCallsBefore);

  configureHallSegmentPersistenceForTesting(null);
});
