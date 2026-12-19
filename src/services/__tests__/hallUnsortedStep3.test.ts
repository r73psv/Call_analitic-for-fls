/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppDatabase } from '../../store/store.js';
import {
  HallS3InboxAdapter,
  runHallInboxPollCycle,
  S3InboxDownloadedObject,
  S3InboxObjectSummary,
} from '../hallInboxPoller.js';
import {
  configureHallSegmentPersistenceForTesting,
  ensureHallRegistryInitialized,
  flushHallSegmentStoreSave,
  upsertHallSegmentSummary,
} from '../hallRegistry.js';
import {
  checkHallSegmentDuplicateOrConflict,
  classifyHallInboxObject,
  moveObjectToHallUnsorted,
} from '../hallUnsortedManager.js';

function createValidWavBuffer(durationSec = 2, byteTag = 0x11): Buffer {
  const sampleRate = 16000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const dataSize = sampleRate * numChannels * (bitsPerSample / 8) * durationSec;
  const buf = Buffer.alloc(44 + dataSize, byteTag);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function createInMemoryS3(initial: Record<string, { buffer: Buffer; contentType?: string }>) {
  const objects = new Map<string, { buffer: Buffer; contentType: string }>();
  for (const [k, v] of Object.entries(initial)) {
    objects.set(k, { buffer: v.buffer, contentType: v.contentType || 'application/octet-stream' });
  }

  const adapter: HallS3InboxAdapter = {
    bucket: 'test-hall-bucket',
    keyPrefix: '',
    async listObjects(prefix: string): Promise<S3InboxObjectSummary[]> {
      const out: S3InboxObjectSummary[] = [];
      for (const [key, val] of objects.entries()) {
        if (key.startsWith(prefix)) {
          out.push({ key, size: val.buffer.length });
        }
      }
      return out;
    },
    async getObject(key: string): Promise<S3InboxDownloadedObject> {
      const item = objects.get(key);
      if (!item) throw new Error(`NoSuchKey: ${key}`);
      return { buffer: item.buffer, contentType: item.contentType, metadata: {} };
    },
    async copyObject(sourceKey: string, destKey: string): Promise<void> {
      const item = objects.get(sourceKey);
      if (!item) throw new Error(`NoSuchKey: ${sourceKey}`);
      objects.set(destKey, { buffer: Buffer.from(item.buffer), contentType: item.contentType });
    },
    async deleteObject(key: string): Promise<void> {
      objects.delete(key);
    },
  };

  return {
    objects,
    adapter,
    ops: {
      copyObject: adapter.copyObject,
      deleteObject: adapter.deleteObject,
      objectExists: async (key: string) => objects.has(key),
      listObjects: adapter.listObjects,
    },
  };
}

function createDbWithPhoneCall(): AppDatabase {
  const db: AppDatabase = {
    calls: [
      {
        call_id: 'phone-call-isolated-999',
        timestamp: '2026-12-18T09:00:00.000Z',
        duration_seconds: 120,
        model_used: 'GigaChat:Lite',
        audio_sha256: 'deadbeef'.repeat(8),
        transcript: 'Менеджер: Салон\nКлиент: Здравствуйте',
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
        operator_score: 9,
        operator_comment: 'Ок',
        status: 'completed',
      },
    ],
    logs: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      hallStrictContractEnabled: false,
      megafon: {
        apiVersion: 'json_rpc',
        token: 'secret-phone-token',
        webhookUrl: '/api/calls/webhook',
        autoImport: true,
        active: true,
      },
      vk: { token: '', chatId: '', enabled: false, template: '' },
      yclients: { partnerToken: '', salonId: '', enabled: false },
    },
  };
  ensureHallRegistryInitialized(db);
  return db;
}

test('Шаг 3 (блокирующее): объекты старого формата (_mix, _rx1, диктофон) не трогаются и доступны старому поллеру, а чужеродные уходят в _unsorted/', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 20, maxWaitMs: 50, persistFn: async () => {} });
  const db = createDbWithPhoneCall();
  const phoneSnapshot = JSON.stringify(db.calls);

  const legacyMixKey = 'hall-inbox/pc-01/seg_20261218_1435_mix.wav';
  const legacyRx1Key = 'hall-inbox/pc-01/seg_20261218_1440_rx1.wav';
  const legacyRootDictKey = 'hall-inbox/20261218_143000_dict.wav';
  const newContractKey = 'hall-inbox/hall1/20261218/pc-hall1/seg_143512_000.wav';
  const foreignTextKey = 'hall-inbox/readme.txt';
  const foreignImageKey = 'hall-inbox/hall1/photo.jpg';
  const badContractNameKey = 'hall-inbox/hall1/20261218/pc-hall1/wrong_name.wav';

  // 1. Классификация при hallStrictContractEnabled = false
  assert.equal(classifyHallInboxObject(legacyMixKey, db).route, 'legacy_compatible');
  assert.equal(classifyHallInboxObject(legacyRx1Key, db).route, 'legacy_compatible');
  assert.equal(classifyHallInboxObject(legacyRootDictKey, db).route, 'legacy_compatible');
  assert.equal(classifyHallInboxObject(newContractKey, db).route, 'new_contract');

  const foreignRes = classifyHallInboxObject(foreignTextKey, db);
  assert.equal(foreignRes.route, 'unsorted');
  if (foreignRes.route === 'unsorted') assert.equal(foreignRes.reason, 'foreign_object');

  const badNameRes = classifyHallInboxObject(badContractNameKey, db);
  assert.equal(badNameRes.route, 'unsorted');
  if (badNameRes.route === 'unsorted') assert.equal(badNameRes.reason, 'invalid_segment_filename');

  // 2. Развёртываем S3 с legacy + чужеродными файлами
  const { objects, adapter, ops } = createInMemoryS3({
    [legacyMixKey]: { buffer: createValidWavBuffer(2, 0x21), contentType: 'audio/wav' },
    [legacyRx1Key]: { buffer: createValidWavBuffer(2, 0x22), contentType: 'audio/wav' },
    [legacyRootDictKey]: { buffer: createValidWavBuffer(2, 0x23), contentType: 'audio/wav' },
    [foreignTextKey]: { buffer: Buffer.from('hand-uploaded note', 'utf-8'), contentType: 'text/plain' },
    [foreignImageKey]: { buffer: Buffer.from([0xff, 0xd8, 0xff]), contentType: 'image/jpeg' },
  });

  // Защита: даже при попытке переместить legacyMixKey без force — он остаётся на месте!
  const blockedLegacy = await moveObjectToHallUnsorted({
    db,
    ops,
    sourceKey: legacyMixKey,
    reason: 'invalid_contract',
  });
  assert.equal(blockedLegacy.moved, false);
  assert.equal(blockedLegacy.skippedLegacy, true);
  assert.equal(objects.has(legacyMixKey), true);

  // Маршрутизируем все ключи через классификатор (переносим только route === 'unsorted')
  for (const key of Array.from(objects.keys())) {
    const decision = classifyHallInboxObject(key, db);
    if (decision.route === 'unsorted') {
      await moveObjectToHallUnsorted({
        db,
        ops,
        sourceKey: key,
        reason: decision.reason,
        reasonDetails: decision.details,
        detectedHallId: decision.detectedHallId,
        detectedSourceId: decision.detectedSourceId,
        detectedDateYmd: decision.detectedDateYmd,
        sizeBytes: objects.get(key)?.buffer.length,
      });
    }
  }

  // Чужеродные ушли в _unsorted/, старые остались нетронутыми в hall-inbox/
  assert.equal(objects.has(foreignTextKey), false);
  assert.equal(objects.has(foreignImageKey), false);
  assert.equal(objects.has(legacyMixKey), true);
  assert.equal(objects.has(legacyRx1Key), true);
  assert.equal(objects.has(legacyRootDictKey), true);
  assert.equal(db.hallUnsorted?.length, 2);

  const unsortedKeys = Array.from(objects.keys()).filter((k) => k.startsWith('hall-inbox/_unsorted/'));
  assert.equal(unsortedKeys.length, 2);

  // 3. Старый поллер runHallInboxPollCycle видит и успешно забирает все 3 старых файла и не трогает _unsorted/
  const ingestedFiles: string[] = [];
  let seqId = 1;
  const pollRes = await runHallInboxPollCycle({
    createS3Adapter: () => adapter,
    getExistingCalls: () => db.calls,
    appendLog: () => {},
    getDurationSeconds: () => 2,
    ingestValidatedFile: async (p) => {
      ingestedFiles.push(p.filename);
      const id = `hall-call-${seqId++}`;
      return {
        callId: id,
        startedAt: p.startedAt,
        requiresConfirmation: false,
      };
    },
  });

  assert.equal(pollRes.scannedCount, 3);
  assert.equal(pollRes.processedCount, 3);
  assert.equal(pollRes.failedCount, 0);
  assert.deepEqual(ingestedFiles.sort(), [
    '20261218_143000_dict.wav',
    'seg_20261218_1435_mix.wav',
    'seg_20261218_1440_rx1.wav',
  ]);
  // Файлы в _unsorted/ остались нетронутыми поллером
  for (const uk of unsortedKeys) {
    assert.equal(objects.has(uk), true);
  }

  // 4. Переключение флага в конфиге (hallStrictContractEnabled = true): старый формат становится нарушением
  db.config.hallStrictContractEnabled = true;
  const strictLegacy = classifyHallInboxObject(legacyMixKey, db);
  assert.equal(strictLegacy.route, 'unsorted');
  if (strictLegacy.route === 'unsorted') {
    assert.equal(strictLegacy.reason, 'legacy_format_deprecated');
  }

  // Телефонные записи не изменены
  assert.equal(JSON.stringify(db.calls), phoneSnapshot);
  await flushHallSegmentStoreSave();
  configureHallSegmentPersistenceForTesting(null);
});

test('Шаг 3: защита от перезаписи в _unsorted/ при коллизии имён и времени', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 20, maxWaitMs: 50, persistFn: async () => {} });
  const db = createDbWithPhoneCall();
  const sameTime = new Date('2026-12-18T12:00:00.123Z');

  const { objects, ops } = createInMemoryS3({
    'hall-inbox/a/notes.txt': { buffer: Buffer.from('first note') },
    'hall-inbox/b/notes.txt': { buffer: Buffer.from('second note') },
  });

  const res1 = await moveObjectToHallUnsorted({
    db,
    ops,
    sourceKey: 'hall-inbox/a/notes.txt',
    reason: 'foreign_object',
    now: sameTime,
  });
  const res2 = await moveObjectToHallUnsorted({
    db,
    ops,
    sourceKey: 'hall-inbox/b/notes.txt',
    reason: 'foreign_object',
    now: sameTime,
  });

  assert.equal(res1.moved, true);
  assert.equal(res2.moved, true);
  assert.notEqual(res1.unsortedKey, res2.unsortedKey);
  assert.equal(objects.get(res1.unsortedKey!)?.buffer.toString('utf-8'), 'first note');
  assert.equal(objects.get(res2.unsortedKey!)?.buffer.toString('utf-8'), 'second note');

  await flushHallSegmentStoreSave();
  configureHallSegmentPersistenceForTesting(null);
});

test('Шаг 3: дедупликация sha256 и защита от перезаписи по (hall_id, source_id, started_at) с изоляцией от телефонных звонков', () => {
  const db = createDbWithPhoneCall();

  upsertHallSegmentSummary(db, {
    id: 'seg-existing-1',
    hall_id: 'hall1',
    source_id: 'pc-hall1',
    date_ymd: '20261218',
    s3_audio_key: 'hall-inbox/hall1/20261218/pc-hall1/seg_100000_000.wav',
    started_at: '2026-12-18T10:00:00.000+04:00',
    sha256: '1111'.repeat(16),
    status: 'processed',
    received_at: '2026-12-18T06:01:00.000Z',
  });

  // 1. Тот же ключ + тот же sha256 -> идемпотентный повтор
  const idemp = checkHallSegmentDuplicateOrConflict(db, {
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    startedAt: '2026-12-18T10:00:00.000+04:00',
    s3AudioKey: 'hall-inbox/hall1/20261218/pc-hall1/seg_100000_000.wav',
    sha256: '1111'.repeat(16),
  });
  assert.equal(idemp.verdict, 'idempotent_duplicate');

  // 2. Тот же (hall_id, source_id, started_at), но ДРУГОЙ sha256 -> конфликт перезаписи!
  const conflict = checkHallSegmentDuplicateOrConflict(db, {
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    startedAt: '2026-12-18T10:00:00.000+04:00',
    s3AudioKey: 'hall-inbox/hall1/20261218/pc-hall1/seg_100000_001.wav',
    sha256: '2222'.repeat(16),
  });
  assert.equal(conflict.verdict, 'overwrite_conflict');

  // 3. Другой ключ, но тот же sha256 -> duplicate_sha256
  const dupHash = checkHallSegmentDuplicateOrConflict(db, {
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    startedAt: '2026-12-18T10:05:00.000+04:00',
    s3AudioKey: 'hall-inbox/hall1/20261218/pc-hall1/seg_100500_000.wav',
    sha256: '1111'.repeat(16),
  });
  assert.equal(dupHash.verdict, 'duplicate_sha256');

  // 4. Совпадение с sha256 телефонного звонка игнорируется (телефонный модуль изолирован)
  const phoneHashIgnored = checkHallSegmentDuplicateOrConflict(db, {
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    startedAt: '2026-12-18T10:10:00.000+04:00',
    s3AudioKey: 'hall-inbox/hall1/20261218/pc-hall1/seg_101000_000.wav',
    sha256: 'deadbeef'.repeat(8),
  });
  assert.equal(phoneHashIgnored.verdict, 'unique');
});
