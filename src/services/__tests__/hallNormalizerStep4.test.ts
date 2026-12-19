/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppDatabase } from '../../store/store.js';
import { computeAudioSha256 } from '../hallAudioIngestion.js';
import {
  buildHallNormalizedProcessingKey,
  HALL_LOUDNORM_FILTER,
  HALL_NORMALIZED_CHANNELS,
  HALL_NORMALIZED_SAMPLE_RATE,
  normalizeHallContractSegmentInS3,
  normalizeHallSegmentAudioBuffer,
  parseWavHeaderInfo,
} from '../hallAudioNormalizer.js';
import {
  configureHallSegmentPersistenceForTesting,
  ensureHallRegistryInitialized,
  flushHallSegmentStoreSave,
  upsertHallSegmentSummary,
} from '../hallRegistry.js';
import {
  checkHallSegmentDuplicateOrConflict,
  reconcileHallContractPairsAndOrphans,
  verifyS3KeyAbsentBeforeUpload,
} from '../hallUnsortedManager.js';

/**
 * Создаёт 44.1 kHz стерео PCM WAV (1 сек тона 440 Гц на -30 dBFS + 2 сек чистой тишины = 3.0 сек)
 * для проверки loudnorm, ресемплинга в 16 kHz mono и сохранения тишины.
 */
function createStereo44kWavWithSilence(toneSec = 1, silenceSec = 2): Buffer {
  const sampleRate = 44100;
  const channels = 2;
  const bitsPerSample = 16;
  const totalSamples = (toneSec + silenceSec) * sampleRate;
  const toneSamples = toneSec * sampleRate;
  const dataSize = totalSamples * channels * (bitsPerSample / 8);

  const buf = Buffer.alloc(44 + dataSize, 0);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < toneSamples; i++) {
    const sampleVal = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 1200);
    const bytePos = 44 + i * 4;
    buf.writeInt16LE(sampleVal, bytePos);
    buf.writeInt16LE(sampleVal, bytePos + 2);
  }
  return buf;
}

function createDbFixture(): AppDatabase {
  const db: AppDatabase = {
    calls: [
      {
        call_id: 'phone-call-untouched-401',
        timestamp: '2026-12-18T08:00:00.000Z',
        duration_seconds: 90,
        model_used: 'GigaChat:Lite',
        transcript: 'Менеджер: Алло',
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
      megafon: { apiVersion: 'json_rpc', token: 't', webhookUrl: '/api/calls/webhook', autoImport: true, active: true },
      vk: { token: '', chatId: '', enabled: false, template: '' },
      yclients: { partnerToken: '', salonId: '', enabled: false },
    },
  };
  ensureHallRegistryInitialized(db);
  return db;
}

test('Шаг 3→4 (дополнение 1): сироты .wav без .json (orphaned_audio) и .json без .wav (orphaned_manifest) уходят в _unsorted/ после окна ожидания', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 20, maxWaitMs: 50, persistFn: async () => {} });
  const db = createDbFixture();

  const objects = new Map<string, { buffer: Buffer; lastModified: string }>([
    // Полная пара -> readyPairs
    ['hall-inbox/hall1/20261218/pc-hall1/seg_100000_000.wav', { buffer: Buffer.from('wav1'), lastModified: '2026-12-18T10:00:00.000Z' }],
    ['hall-inbox/hall1/20261218/pc-hall1/seg_100000_000.json', { buffer: Buffer.from('{}'), lastModified: '2026-12-18T10:00:01.000Z' }],
    // Свежий одиночный .wav (30 сек назад при grace=120s) -> waitingPairs
    ['hall-inbox/hall1/20261218/pc-hall1/seg_100500_000.wav', { buffer: Buffer.from('fresh-wav'), lastModified: '2026-12-18T10:09:30.000Z' }],
    // Просроченный .wav без .json (5 мин назад) -> orphaned_audio
    ['hall-inbox/hall1/20261218/pc-hall1/seg_100100_000.wav', { buffer: Buffer.from('orphan-wav'), lastModified: '2026-12-18T10:05:00.000Z' }],
    // Просроченный .json без .wav (5 мин назад) -> orphaned_manifest
    ['hall-inbox/hall2/20261218/pc-hall2/seg_100200_000.json', { buffer: Buffer.from('{"hall_id":"hall2"}'), lastModified: '2026-12-18T10:05:00.000Z' }],
  ]);

  const ops = {
    copyObject: async (src: string, dest: string) => {
      const item = objects.get(src)!;
      objects.set(dest, { buffer: Buffer.from(item.buffer), lastModified: item.lastModified });
    },
    deleteObject: async (k: string) => {
      objects.delete(k);
    },
    objectExists: async (k: string) => objects.has(k),
  };

  const res = await reconcileHallContractPairsAndOrphans({
    objects: Array.from(objects.entries()).map(([key, v]) => ({
      key,
      size: v.buffer.length,
      lastModified: v.lastModified,
    })),
    db,
    ops,
    orphanGraceMs: 120_000,
    now: new Date('2026-12-18T10:10:00.000Z'),
  });

  assert.equal(res.readyPairs.length, 1);
  assert.equal(res.readyPairs[0].stem, 'seg_100000_000');

  assert.equal(res.waitingPairs.length, 1);
  assert.equal(res.waitingPairs[0].pairKey, 'hall1/20261218/pc-hall1/seg_100500_000');

  assert.equal(res.orphansMoved.length, 2);
  const reasons = res.orphansMoved.map((o) => o.reason).sort();
  assert.deepEqual(reasons, ['orphaned_audio', 'orphaned_manifest']);

  const audioOrphan = res.orphansMoved.find((o) => o.reason === 'orphaned_audio')!;
  const manifestOrphan = res.orphansMoved.find((o) => o.reason === 'orphaned_manifest')!;
  assert.ok(audioOrphan.unsortedKey!.includes('hall-inbox/_unsorted/20261218/orphaned_audio/'));
  assert.ok(manifestOrphan.unsortedKey!.includes('hall-inbox/_unsorted/20261218/orphaned_manifest/'));

  assert.equal(objects.has(audioOrphan.object.key), false);
  assert.equal(objects.has(manifestOrphan.object.key), false);
  assert.equal(objects.has(audioOrphan.unsortedKey!), true);
  assert.equal(objects.has(manifestOrphan.unsortedKey!), true);

  await flushHallSegmentStoreSave();
  configureHallSegmentPersistenceForTesting(null);
});

test('Шаг 3→4 (дополнение 2): защита от дублей/перезаписи для сегмента, вытесненного из окна 500 (S3 + sha256 в db.calls[hall])', async () => {
  configureHallSegmentPersistenceForTesting({ summaryLimit: 2 });
  const db = createDbFixture();

  const evictedKey = 'hall-inbox/hall1/20261218/pc-hall1/seg_090000_000.wav';
  const evictedSha = 'abcd'.repeat(16);

  // Добавляем 3 сегмента при лимите окна 2 -> первый (seg_090000_000) вытесняется из hallSegments
  for (let i = 0; i < 3; i++) {
    upsertHallSegmentSummary(db, {
      id: `seg-evict-${i}`,
      hall_id: 'hall1',
      source_id: 'pc-hall1',
      date_ymd: '20261218',
      s3_audio_key:
        i === 0 ? evictedKey : `hall-inbox/hall1/20261218/pc-hall1/seg_09010${i}_000.wav`,
      started_at: `2026-12-18T09:0${i}:00.000Z`,
      sha256: i === 0 ? evictedSha : `${i}`.repeat(64),
      status: 'processed',
      received_at: `2026-12-18T09:0${i}:30.000Z`,
    });
  }
  assert.equal(db.hallSegments?.length, 2);
  assert.equal(db.hallSegments?.some((s) => s.s3_audio_key === evictedKey), false);

  // 1. Уровень S3 блокирует перезапись вытесненного ключа
  const s3Objects = new Set<string>([evictedKey]);
  const probe = await verifyS3KeyAbsentBeforeUpload(evictedKey, {
    objectExists: async (k) => s3Objects.has(k),
  });
  assert.equal(probe.exists, true);

  // 2. Уровень зальных записей db.calls (TTL) также блокирует повтор по audio_sha256 даже после вытеснения из окна 500
  db.calls.push({
    ...db.calls[0],
    call_id: 'hall-call-evicted-origin',
    source: 'hall',
    audio_sha256: evictedSha,
  });
  const dupCheck = checkHallSegmentDuplicateOrConflict(db, {
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    startedAt: '2026-12-18T09:59:00.000Z',
    s3AudioKey: 'hall-inbox/hall1/20261218/pc-hall1/seg_095900_000.wav',
    sha256: evictedSha,
  });
  assert.equal(dupCheck.verdict, 'duplicate_sha256');
  if (dupCheck.verdict === 'duplicate_sha256') {
    assert.equal(dupCheck.existingCallId, 'hall-call-evicted-origin');
  }

  configureHallSegmentPersistenceForTesting(null);
});

test('Шаг 4: реальная серверная нормализация ffmpeg в 16 kHz mono WAV + loudnorm БЕЗ обрезки тишины', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hall-norm-test-'));
  try {
    const stereo44k = createStereo44kWavWithSilence(1, 2); // 3.0 сек (1с тон + 2с тишина)
    const srcInfo = parseWavHeaderInfo(stereo44k);
    assert.equal(srcInfo?.sampleRate, 44100);
    assert.equal(srcInfo?.channels, 2);

    const norm = normalizeHallSegmentAudioBuffer(stereo44k, {
      parentTempDir: tempRoot,
      inputExt: '.wav',
    });

    assert.equal(norm.sampleRate, HALL_NORMALIZED_SAMPLE_RATE); // 16000
    assert.equal(norm.channels, HALL_NORMALIZED_CHANNELS); // 1
    assert.equal(norm.loudnormFilter, HALL_LOUDNORM_FILTER);
    assert.equal(norm.silenceTrimmed, false);
    assert.ok(norm.ffmpegArgs.includes('-af'));
    assert.ok(norm.ffmpegArgs.includes(HALL_LOUDNORM_FILTER));
    assert.equal(norm.ffmpegArgs.some((a) => a.includes('silenceremove')), false);

    // Проверяем заголовок выходного WAV
    const outInfo = parseWavHeaderInfo(norm.normalizedBuffer);
    assert.equal(outInfo?.sampleRate, 16000);
    assert.equal(outInfo?.channels, 1);

    // Тишина НЕ обрезана: итоговая длительность ~3.0 сек
    assert.ok(
      Math.abs(norm.durationSec - 3.0) < 0.25,
      `Ожидалась длительность ~3.0 сек (без обрезки тишины), получено ${norm.durationSec}`
    );

    // Рабочие подкаталоги внутри tempRoot полностью удалены
    assert.deepEqual(fs.readdirSync(tempRoot), []);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Шаг 4: нормализованный WAV пишется в отдельный ключ processing/, оригинал сохраняется нетронутым', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 20, maxWaitMs: 50, persistFn: async () => {} });
  const db = createDbFixture();
  const phoneCallsBefore = JSON.stringify(db.calls);

  const origKey = 'hall-inbox/hall1/20261218/pc-hall1/seg_150000_000.wav';
  const origBuf = createStereo44kWavWithSilence(1, 1);
  const origSha = computeAudioSha256(origBuf);

  const s3Store = new Map<string, { body: Buffer; metadata?: Record<string, string> }>([
    [origKey, { body: origBuf }],
  ]);

  const ops = {
    getObject: async (key: string) => {
      const item = s3Store.get(key);
      if (!item) throw new Error(`NoSuchKey: ${key}`);
      return { buffer: item.body, contentType: 'audio/wav', metadata: item.metadata };
    },
    putObject: async (key: string, body: Buffer, options?: { metadata?: Record<string, string> }) => {
      s3Store.set(key, { body: Buffer.from(body), metadata: options?.metadata });
    },
    objectExists: async (key: string) => s3Store.has(key),
  };

  const res = await normalizeHallContractSegmentInS3({
    db,
    ops,
    audioKey: origKey,
    startedAt: '2026-12-18T15:00:00.000+04:00',
  });

  const expectedProcKey = buildHallNormalizedProcessingKey({
    hallId: 'hall1',
    dateYmd: '20261218',
    sourceId: 'pc-hall1',
    stem: 'seg_150000_000',
  });
  assert.equal(expectedProcKey, 'hall-inbox/processing/hall1/20261218/pc-hall1/seg_150000_000.norm.wav');
  assert.equal(res.processingKey, expectedProcKey);
  assert.equal(res.originalKeyPreserved, origKey);

  // Оригинальный объект сохранён без изменений до завершения всего пайплайна
  assert.equal(s3Store.has(origKey), true);
  assert.equal(computeAudioSha256(s3Store.get(origKey)!.body), origSha);

  // Нормализованный объект лежит в processing/ в формате 16 kHz mono WAV
  assert.equal(s3Store.has(res.processingKey), true);
  const normWavMeta = parseWavHeaderInfo(s3Store.get(res.processingKey)!.body);
  assert.equal(normWavMeta?.sampleRate, 16000);
  assert.equal(normWavMeta?.channels, 1);

  // Сводка в сторе обновлена
  assert.equal(res.segmentSummary.normalized, true);
  assert.equal(res.segmentSummary.status, 'normalized');
  assert.equal(res.segmentSummary.processing_s3_key, res.processingKey);
  assert.equal(res.segmentSummary.s3_audio_key, origKey);

  // Изоляция телефонного модуля
  assert.equal(JSON.stringify(db.calls), phoneCallsBefore);

  await flushHallSegmentStoreSave();
  configureHallSegmentPersistenceForTesting(null);
});
