/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppDatabase } from '../../store/store.js';
import {
  configureHallSegmentPersistenceForTesting,
  DEFAULT_HALL_SEGMENT_DEBOUNCE_MS,
  DEFAULT_SEEDED_HALL_IDS,
  ensureHallRegistryInitialized,
  flushHallSegmentStoreSave,
  getHallSegmentDebounceMs,
  getHallSegmentPersistencePendingState,
  HALL_SEGMENT_DEBOUNCE_MAX_MS,
  HALL_SEGMENT_DEBOUNCE_MIN_MS,
  issueNewHallIngestToken,
  recordHallSegmentAndScheduleSave,
  touchHallSourceHeartbeat,
  verifyHallIngestToken,
} from '../hallRegistry.js';

function makeMinimalDbWithPhoneCall(): AppDatabase {
  return {
    calls: [
      {
        call_id: 'megafon-phone-1',
        timestamp: '2026-12-01T10:00:00.000Z',
        duration_seconds: 95,
        model_used: 'GigaChat:Lite',
        transcript: 'Менеджер: Алло\nКлиент: Добрый день',
        summary: 'Запись на маникюр',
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
        operator_score: 9,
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
        token: 'test-megafon-token',
        webhookUrl: '/api/calls/webhook',
        autoImport: true,
        active: true,
      },
      vk: {
        token: '',
        chatId: '',
        enabled: false,
        template: '',
      },
      yclients: {
        partnerToken: '',
        salonId: '',
        enabled: false,
      },
    },
  };
}

test('Шаг 1: стартовый сидинг hall1..hall5 и дефолтных источников без изменения телефонных записей', () => {
  const db = makeMinimalDbWithPhoneCall();
  const callsSnapshotBefore = JSON.stringify(db.calls);
  const megafonSnapshotBefore = JSON.stringify(db.config.megafon);

  const initRes = ensureHallRegistryInitialized(db);
  assert.equal(initRes.seededHalls, true);
  assert.equal(initRes.seededSources, true);
  assert.equal(initRes.initializedSegments, true);
  assert.equal(initRes.initializedUnsorted, true);

  assert.equal(db.halls?.length, 5);
  assert.deepEqual(
    db.halls?.map((h) => h.id),
    [...DEFAULT_SEEDED_HALL_IDS]
  );
  assert.equal(db.hallSources?.length, 5);
  assert.deepEqual(
    db.hallSources?.map((s) => s.hall_id),
    ['hall1', 'hall2', 'hall3', 'hall4', 'hall5']
  );
  assert.equal(db.hallSources?.[0]?.last_seen_at, null);
  assert.deepEqual(db.hallSegments, []);
  assert.deepEqual(db.hallUnsorted, []);

  // Проверка изоляции телефонного модуля
  assert.equal(JSON.stringify(db.calls), callsSnapshotBefore);
  assert.equal(JSON.stringify(db.config.megafon), megafonSnapshotBefore);
});

test('Шаг 1: динамический список залов — добавление/удаление не затираются повторной инициализацией', () => {
  const db = makeMinimalDbWithPhoneCall();
  ensureHallRegistryInitialized(db);

  // Админ добавляет hall6 и удаляет hall5
  db.halls = db.halls!.filter((h) => h.id !== 'hall5');
  db.halls.push({
    id: 'hall6',
    name: 'VIP-кабинет 6',
    enabled: true,
    heartbeat_timeout_minutes: 15,
    auto_register_sources: true,
    ingest_token_hash: 'h',
    ingest_token_salt: 's',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  });

  const secondInit = ensureHallRegistryInitialized(db);
  assert.equal(secondInit.seededHalls, false);
  assert.equal(secondInit.seededSources, false);
  assert.deepEqual(
    db.halls.map((h) => h.id),
    ['hall1', 'hall2', 'hall3', 'hall4', 'hall6']
  );
});

test('Шаг 1: выдача и криптопроверка токена подключения зала без хранения plain-секрета', () => {
  const db = makeMinimalDbWithPhoneCall();
  ensureHallRegistryInitialized(db);
  const hall1 = db.halls![0];

  const { plainToken } = issueNewHallIngestToken(hall1);
  assert.ok(plainToken.startsWith('htok_'));
  assert.equal(verifyHallIngestToken(plainToken, hall1), true);
  assert.equal(verifyHallIngestToken(`${plainToken}-wrong`, hall1), false);
  assert.equal(verifyHallIngestToken('', hall1), false);

  // В сериализованном HallRecord исходного токена нет
  const serialized = JSON.stringify(hall1);
  assert.equal(serialized.includes(plainToken), false);
});

test('Шаг 1: дебаунс-сохранение стора по сегментам (окно 30–60 с в проде, пакетная запись и rolling window)', async () => {
  // Проверяем дефолтные границы 30–60 с при отсутствии тестовых переопределений
  configureHallSegmentPersistenceForTesting(null);
  assert.equal(DEFAULT_HALL_SEGMENT_DEBOUNCE_MS, 45_000);
  const prodDebounce = getHallSegmentDebounceMs();
  assert.ok(prodDebounce >= HALL_SEGMENT_DEBOUNCE_MIN_MS);
  assert.ok(prodDebounce <= HALL_SEGMENT_DEBOUNCE_MAX_MS);

  let persistCalls = 0;
  let lastPersistedSegmentCount = 0;

  configureHallSegmentPersistenceForTesting({
    debounceMs: 40,
    maxWaitMs: 120,
    summaryLimit: 5,
    persistFn: async (savedDb) => {
      persistCalls += 1;
      lastPersistedSegmentCount = savedDb.hallSegments?.length || 0;
    },
  });

  const db = makeMinimalDbWithPhoneCall();
  ensureHallRegistryInitialized(db);

  // Поступают 8 сегментов подряд — в памяти обновление мгновенно, на диск сброс отложен
  for (let i = 1; i <= 8; i++) {
    recordHallSegmentAndScheduleSave(db, {
      id: `seg-${i}`,
      hall_id: 'hall1',
      source_id: 'pc-hall1',
      date_ymd: '20261218',
      s3_audio_key: `hall-inbox/hall1/20261218/pc-hall1/seg_10000${i}_000.wav`,
      s3_manifest_key: `hall-inbox/hall1/20261218/pc-hall1/seg_10000${i}_000.json`,
      started_at: `2026-12-18T10:00:0${i}.000Z`,
      duration_sec: 60,
      size_bytes: 1920044,
      status: 'received',
      received_at: `2026-12-18T10:01:0${i}.000Z`,
    });
  }

  // Сразу после пачки: 0 физических записей, но в памяти всё обновлено
  assert.equal(persistCalls, 0);
  assert.equal(db.hallSegments?.length, 5); // rolling window = 5
  assert.equal(db.hallSegments?.[0]?.id, 'seg-8');

  const src = db.hallSources!.find((s) => s.id === 'pc-hall1')!;
  assert.equal(src.last_seen_at, '2026-12-18T10:01:08.000Z');
  assert.equal(src.total_segments, 8);
  assert.equal(getHallSegmentPersistencePendingState().dirtyCount, 8);

  // Ждём срабатывания дебаунса
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(persistCalls, 1);
  assert.equal(lastPersistedSegmentCount, 5);
  assert.equal(getHallSegmentPersistencePendingState().dirtyCount, 0);

  // Проверяем heartbeat + явный flush перед остановкой
  const touched = touchHallSourceHeartbeat(db, 'pc-hall2', 'hall2', '2026-12-18T11:00:00.000Z');
  assert.equal(touched?.last_seen_at, '2026-12-18T11:00:00.000Z');
  assert.equal(persistCalls, 1);

  await flushHallSegmentStoreSave();
  assert.equal(persistCalls, 2);

  configureHallSegmentPersistenceForTesting(null);
});
