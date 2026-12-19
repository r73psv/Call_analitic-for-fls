/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppDatabase } from '../../store/store.js';
import type { CallRecord, LogEntry } from '../../types.js';
import { computeAudioSha256 } from '../hallAudioIngestion.js';
import { parseWavHeaderInfo } from '../hallAudioNormalizer.js';
import { buildHallSegmentManifest } from '../hallInboxContract.js';
import {
  isManagedInboxSubfolder,
  runHallInboxPollCycle,
  type HallS3InboxAdapter,
} from '../hallInboxPoller.js';
import {
  HallIngestRateLimiter,
  processHallIngestRequest,
} from '../hallIngestService.js';
import {
  getHallSourceMonitorStatus,
  summarizeHallMonitoring,
} from '../hallMonitoring.js';
import {
  configureHallSegmentPersistenceForTesting,
  ensureHallRegistryInitialized,
  flushHallSegmentStoreSave,
  generatePlainHallIngestToken,
  issueNewHallIngestToken,
} from '../hallRegistry.js';

function createStereo44kWav(durationSec = 1): Buffer {
  const sampleRate = 44100;
  const channels = 2;
  const bitsPerSample = 16;
  const totalSamples = Math.round(sampleRate * durationSec);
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

  for (let i = 0; i < totalSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 1800);
    const pos = 44 + i * 4;
    buf.writeInt16LE(sample, pos);
    buf.writeInt16LE(sample, pos + 2);
  }
  return buf;
}

function createFixtureDb(): { db: AppDatabase; hall1Token: string } {
  const db: AppDatabase = {
    calls: [
      {
        call_id: 'phone-call-isolated-601',
        timestamp: '2026-12-18T08:00:00.000Z',
        duration_seconds: 110,
        model_used: 'GigaChat:Lite',
        transcript: 'Менеджер: Добрый день, салон красоты!',
        summary: 'Телефонный звонок (изолирован)',
        key_facts: {
          is_dispute: false,
          dispute_reason: null,
          promises: [],
          tone_client: 'нейтральный',
          tone_manager: 'спокойный',
          call_outcome: 'запись',
          booking_status: 'согласие',
          client_issue: 'Маникюр',
        },
        trigger_phrases: [],
        recommendations: [],
        operator_score: 9,
        operator_comment: 'Ок',
        client_name: 'Мария',
        operator_name: 'Ольга',
        client_phone_masked: '+7999***1122',
        audio_url: '',
        status: 'completed',
        type: 'incoming',
        is_answered: true,
        source: 'phone',
      },
    ],
    logs: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: { apiVersion: 'json_rpc', token: '', webhookUrl: '', autoImport: false, active: false },
      vk: { token: '', chatId: '', enabled: false, template: '' },
      yclients: { login: '', password: '', userToken: '', partnerToken: '', salonId: '', enabled: false },
      hallStrictContractEnabled: false,
      hallOrphanGraceMs: 120_000,
    },
  };

  ensureHallRegistryInitialized(db);
  const hall1 = db.halls!.find((h) => h.id === 'hall1')!;
  hall1.heartbeat_timeout_minutes = 10;
  const hall1Token = generatePlainHallIngestToken();
  issueNewHallIngestToken(hall1, hall1Token);

  return { db, hall1Token };
}

class MockPollerS3 implements HallS3InboxAdapter {
  bucket = 'test-bucket';
  keyPrefix = 'salon/data/';
  objects = new Map<
    string,
    { buffer: Buffer; contentType?: string; metadata?: Record<string, string>; lastModified?: string }
  >();
  accessedKeys = new Set<string>();

  async listObjects(prefix: string) {
    return Array.from(this.objects.entries())
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => ({
        key,
        size: val.buffer.length,
        lastModified: val.lastModified,
      }));
  }

  async getObject(key: string) {
    this.accessedKeys.add(key);
    const item = this.objects.get(key);
    if (!item) throw new Error(`NoSuchKey: ${key}`);
    return {
      buffer: Buffer.from(item.buffer),
      contentType: item.contentType,
      metadata: item.metadata,
    };
  }

  async copyObject(sourceKey: string, destKey: string) {
    this.accessedKeys.add(sourceKey);
    const item = this.objects.get(sourceKey);
    if (!item) throw new Error(`NoSuchKey: ${sourceKey}`);
    this.objects.set(destKey, { ...item, buffer: Buffer.from(item.buffer) });
  }

  async putObject(
    destKey: string,
    body: Buffer,
    options?: { contentType?: string; metadata?: Record<string, string> }
  ) {
    this.objects.set(destKey, {
      buffer: Buffer.from(body),
      contentType: options?.contentType,
      metadata: options?.metadata,
      lastModified: new Date().toISOString(),
    });
  }

  async objectExists(key: string) {
    return this.objects.has(key);
  }

  async putEncryptedObject(
    destKey: string,
    buffer: Buffer,
    meta: { mimeType: string; originalFilename?: string; sha256?: string; metadata?: Record<string, string> }
  ) {
    this.objects.set(destKey, {
      buffer: Buffer.from(buffer),
      contentType: 'application/octet-stream',
      metadata: { ...(meta.metadata || {}), 'x-encryption': 'aes-256-gcm' },
    });
  }

  async deleteObject(key: string) {
    this.accessedKeys.add(key);
    this.objects.delete(key);
  }
}

test('Шаг 6.1: Единая функция getHallSourceMonitorStatus (online / silent / never_seen / disabled)', () => {
  const hallActive = { id: 'hall1', enabled: true, heartbeat_timeout_minutes: 10 };
  const hallDisabled = { id: 'hall2', enabled: false, heartbeat_timeout_minutes: 10 };
  const baseNow = Date.UTC(2026, 11, 18, 12, 0, 0);

  // online (5 минут назад <= 10 минут)
  const online = getHallSourceMonitorStatus(
    hallActive,
    { enabled: true, last_seen_at: new Date(baseNow - 5 * 60_000).toISOString() },
    baseNow
  );
  assert.equal(online.status, 'online');
  assert.equal(online.isAlert, false);
  assert.equal(online.silentMinutes, 5);

  // ровно на границе (10 минут ровно <= 10 минут -> ещё online)
  const boundary = getHallSourceMonitorStatus(
    hallActive,
    { enabled: true, last_seen_at: new Date(baseNow - 10 * 60_000).toISOString() },
    baseNow
  );
  assert.equal(boundary.status, 'online');
  assert.equal(boundary.isAlert, false);

  // silent (10 минут 1 секунда > 10 минут -> silent + alert)
  const silent = getHallSourceMonitorStatus(
    hallActive,
    { enabled: true, last_seen_at: new Date(baseNow - (10 * 60_000 + 1000)).toISOString() },
    baseNow
  );
  assert.equal(silent.status, 'silent');
  assert.equal(silent.isAlert, true);
  assert.equal(silent.silentMinutes, 10);
  assert.ok(silent.label.includes('10'));

  // never_seen
  const neverSeen = getHallSourceMonitorStatus(
    hallActive,
    { enabled: true, last_seen_at: null },
    baseNow
  );
  assert.equal(neverSeen.status, 'never_seen');
  assert.equal(neverSeen.isAlert, false);

  // disabled (отключён источник или отключён зал)
  const disabledSrc = getHallSourceMonitorStatus(
    hallActive,
    { enabled: false, last_seen_at: new Date(baseNow - 60 * 60_000).toISOString() },
    baseNow
  );
  assert.equal(disabledSrc.status, 'disabled');
  assert.equal(disabledSrc.isAlert, false);

  const disabledHall = getHallSourceMonitorStatus(
    hallDisabled,
    { enabled: true, last_seen_at: new Date(baseNow - 60 * 60_000).toISOString() },
    baseNow
  );
  assert.equal(disabledHall.status, 'disabled');
  assert.equal(disabledHall.isAlert, false);

  const summary = summarizeHallMonitoring(
    [hallActive, hallDisabled],
    [
      { hall_id: 'hall1', enabled: true, last_seen_at: new Date(baseNow - 2 * 60_000).toISOString() },
      { hall_id: 'hall1', enabled: true, last_seen_at: new Date(baseNow - 25 * 60_000).toISOString() },
      { hall_id: 'hall1', enabled: true, last_seen_at: null },
      { hall_id: 'hall2', enabled: true, last_seen_at: new Date(baseNow - 60 * 60_000).toISOString() },
    ],
    baseNow
  );
  assert.deepEqual(summary, {
    totalSources: 4,
    onlineCount: 1,
    silentCount: 1,
    neverSeenCount: 1,
    disabledCount: 1,
  });
});

test('Шаг 6.2: Поллер обрабатывает новый контракт через нормализацию в processing/, не трогает legacy и не сканирует управляемые подпапки', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 30, maxWaitMs: 60 });
  const { db } = createFixtureDb();
  const s3 = new MockPollerS3();
  const nowIso = '2026-12-18T10:20:00.000Z';

  // 1. Контрактная пара (44.1 kHz stereo WAV + валидный JSON-манифест)
  const stereoWav = createStereo44kWav(1);
  const stereoSha = computeAudioSha256(stereoWav);
  const contractAudioKey = 'hall-inbox/hall1/20261218/pc-hall1/seg_101500_000.wav';
  const contractManifestKey = 'hall-inbox/hall1/20261218/pc-hall1/seg_101500_000.json';
  const manifestObj = buildHallSegmentManifest({
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    startedAt: '2026-12-18T10:15:00.000Z',
    durationSec: 1,
    sha256: stereoSha,
    sizeBytes: stereoWav.length,
    sourceKind: 'pc_ffmpeg',
    normalized: false,
  });
  await s3.putObject(contractAudioKey, stereoWav, { contentType: 'audio/wav' });
  await s3.putObject(contractManifestKey, Buffer.from(JSON.stringify(manifestObj), 'utf-8'), {
    contentType: 'application/json',
  });

  // 2. Legacy-файлы (_mix и _rx1) — должны идти по старой ветке, не в _unsorted/
  const legacyMixWav = createStereo44kWav(1);
  legacyMixWav[legacyMixWav.length - 1] = 17;
  const legacyRx1Wav = createStereo44kWav(1);
  legacyRx1Wav[legacyRx1Wav.length - 1] = 33;
  const legacyMixKey = 'hall-inbox/pc-desk/seg_20261218_1016_mix.wav';
  const legacyRx1Key = 'hall-inbox/pc-desk/seg_20261218_1017_rx1.wav';
  await s3.putObject(legacyMixKey, legacyMixWav, { contentType: 'audio/wav' });
  await s3.putObject(legacyRx1Key, legacyRx1Wav, { contentType: 'audio/wav' });

  // 3. Чужеродный файл -> в _unsorted/
  const foreignKey = 'hall-inbox/random_notes.txt';
  await s3.putObject(foreignKey, Buffer.from('not an audio file'), { contentType: 'text/plain' });

  // 4. Все 5 управляемых подпапок — НЕ должны сканироваться и трогаться
  const managedKeys = [
    'hall-inbox/_unsorted/20261218/foreign_object/old.txt',
    'hall-inbox/processing/hall1/20261218/pc-hall1/prev.norm.wav',
    'hall-inbox/failed/20261218_bad.wav',
    'hall-inbox/archive/20261218_arch.wav',
    'hall-inbox/_probe/healthcheck.txt',
  ];
  for (const mk of managedKeys) {
    assert.equal(isManagedInboxSubfolder('hall-inbox/', mk), true);
    await s3.putObject(mk, Buffer.from('managed-sentinel'), { contentType: 'application/octet-stream' });
  }

  const ingestedRecords: Array<{
    callId: string;
    sourceS3Key: string;
    processingS3Key: string;
    wavInfo: ReturnType<typeof parseWavHeaderInfo>;
  }> = [];
  const logs: LogEntry[] = [];
  let seq = 1;

  const res = await runHallInboxPollCycle({
    createS3Adapter: () => s3,
    getDb: () => db,
    getExistingCalls: () => db.calls,
    getInboxPrefix: () => 'hall-inbox/',
    now: () => new Date(nowIso),
    appendLog: (type, module, message, details) => {
      logs.push({ id: `l-${logs.length}`, timestamp: nowIso, type, module, message, details });
    },
    ingestValidatedFile: async (p) => {
      const callId = `hall-step6-${seq++}`;
      ingestedRecords.push({
        callId,
        sourceS3Key: p.sourceS3Key,
        processingS3Key: p.processingS3Key,
        wavInfo: parseWavHeaderInfo(p.buffer),
      });
      const rec: CallRecord = {
        call_id: callId,
        timestamp: p.startedAt || nowIso,
        duration_seconds: p.validation.durationSeconds,
        model_used: 'GigaChat:Ultra',
        transcript: '',
        summary: '',
        key_facts: {
          is_dispute: false,
          dispute_reason: null,
          promises: [],
          tone_client: 'нейтральный',
          tone_manager: 'нейтральный',
          call_outcome: 'консультация',
        },
        trigger_phrases: [],
        recommendations: [],
        operator_score: null,
        operator_comment: '',
        status: 'processing',
        source: 'hall',
        hall_source: p.hallSource,
        audio_sha256: p.validation.sha256,
      };
      db.calls.push(rec);
      return {
        callId,
        startedAt: p.startedAt,
        requiresConfirmation: false,
      };
    },
  });

  // 1) Управляемые подпапки полностью проигнорированы
  assert.equal(res.scannedCount, 5); // 2 контрактных файла + 2 legacy + 1 foreign
  for (const mk of managedKeys) {
    assert.equal(s3.accessedKeys.has(mk), false, `Управляемый объект ${mk} не должен сканироваться`);
    assert.equal(s3.objects.has(mk), true, `Управляемый объект ${mk} должен остаться на месте`);
  }

  // 2) Контрактный сегмент нормализован в processing/ в 16 kHz mono WAV
  assert.equal(res.contractProcessedCount, 1);
  assert.equal(res.processedCount, 3); // 1 контракт + 2 legacy
  assert.equal(res.unsortedMovedCount, 1); // random_notes.txt

  const contractIngested = ingestedRecords.find((r) => r.sourceS3Key === contractAudioKey);
  assert.ok(contractIngested, 'Контрактный сегмент должен быть передан в ingestValidatedFile');
  assert.ok(
    contractIngested!.processingS3Key.startsWith('hall-inbox/processing/hall1/20261218/pc-hall1/seg_101500_000.norm.wav')
  );
  assert.equal(s3.objects.has(contractIngested!.processingS3Key), true);
  assert.equal(contractIngested!.wavInfo?.sampleRate, 16000);
  assert.equal(contractIngested!.wavInfo?.channels, 1);

  // Сводка в реестре обновлена
  const segSummary = db.hallSegments!.find((s) => s.s3_audio_key === contractAudioKey);
  assert.ok(segSummary);
  assert.equal(segSummary!.status, 'processed');
  assert.equal(segSummary!.normalized, true);
  assert.equal(segSummary!.processing_s3_key, contractIngested!.processingS3Key);

  // 3) Legacy-файлы не ушли в _unsorted/ и прошли старую ветку
  assert.ok(ingestedRecords.some((r) => r.sourceS3Key === legacyMixKey));
  assert.ok(ingestedRecords.some((r) => r.sourceS3Key === legacyRx1Key));

  // 4) Чужеродный файл ушёл в _unsorted/
  assert.equal(s3.objects.has(foreignKey), false);
  assert.ok(
    Array.from(s3.objects.keys()).some(
      (k) => k.startsWith('hall-inbox/_unsorted/') && k.includes('random_notes.txt')
    )
  );

  // 5) Изоляция телефонного модуля
  const phone = db.calls.find((c) => c.call_id === 'phone-call-isolated-601');
  assert.ok(phone);
  assert.equal(phone!.summary, 'Телефонный звонок (изолирован)');

  await flushHallSegmentStoreSave();
  configureHallSegmentPersistenceForTesting(null);
});

test('Шаг 6.3: Связка POST /api/hall/ingest -> runHallInboxPollCycle и «источник в паузе остаётся online»', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 30, maxWaitMs: 60 });
  const { db, hall1Token } = createFixtureDb();
  const s3 = new MockPollerS3();
  const rateLimiter = new HallIngestRateLimiter();

  const hall1 = db.halls!.find((h) => h.id === 'hall1')!;
  const pcHall1 = db.hallSources!.find((s) => s.id === 'pc-hall1' && s.hall_id === 'hall1')!;
  assert.equal(pcHall1.last_seen_at, null);

  // T0: Источник pc-hall1 в паузе (аудио нет), шлёт только heartbeat_only
  const t0 = new Date('2026-12-18T11:00:00.000Z');
  const hb0 = await processHallIngestRequest({
    db,
    ip: '127.0.0.1',
    now: t0,
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    token: hall1Token,
    heartbeatOnly: true,
    rateLimiter,
    s3Adapter: s3,
  });
  assert.equal(hb0.httpStatus, 200);
  assert.equal(pcHall1.last_seen_at, t0.toISOString());
  assert.equal(pcHall1.last_segment_at, null);

  // T0 + 4 мин: поллер запускается (инбокс пустой) — статус источника в паузе остаётся online
  const t4m = new Date(t0.getTime() + 4 * 60_000);
  await runHallInboxPollCycle({
    createS3Adapter: () => s3,
    getDb: () => db,
    getExistingCalls: () => db.calls,
    now: () => t4m,
    appendLog: () => {},
    ingestValidatedFile: async () => ({ callId: 'unused', requiresConfirmation: false }),
  });
  assert.equal(pcHall1.last_seen_at, t0.toISOString(), 'Поллер не должен сбрасывать last_seen_at');
  assert.equal(getHallSourceMonitorStatus(hall1, pcHall1, t4m).status, 'online');

  // T0 + 7 мин: ещё один heartbeat_only без аудио продлевает online-окно
  const t7m = new Date(t0.getTime() + 7 * 60_000);
  const hb1 = await processHallIngestRequest({
    db,
    ip: '127.0.0.1',
    now: t7m,
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    token: hall1Token,
    heartbeatOnly: true,
    rateLimiter,
    s3Adapter: s3,
  });
  assert.equal(hb1.httpStatus, 200);
  assert.equal(pcHall1.last_seen_at, t7m.toISOString());

  // T0 + 15 мин (8 мин с последнего heartbeat < 10 мин порога) + цикл поллера: всё ещё online без единого аудиофайла!
  const t15m = new Date(t0.getTime() + 15 * 60_000);
  await runHallInboxPollCycle({
    createS3Adapter: () => s3,
    getDb: () => db,
    getExistingCalls: () => db.calls,
    now: () => t15m,
    appendLog: () => {},
    ingestValidatedFile: async () => ({ callId: 'unused', requiresConfirmation: false }),
  });
  const snapPausedOnline = getHallSourceMonitorStatus(hall1, pcHall1, t15m);
  assert.equal(snapPausedOnline.status, 'online');
  assert.equal(snapPausedOnline.isAlert, false);
  assert.equal(pcHall1.total_segments, 0);

  // T0 + 18 мин (11 мин с последнего heartbeat > 10 мин порога): источник переходит в silent
  const t18m = new Date(t0.getTime() + 18 * 60_000);
  const snapSilent = getHallSourceMonitorStatus(hall1, pcHall1, t18m);
  assert.equal(snapSilent.status, 'silent');
  assert.equal(snapSilent.isAlert, true);
  assert.equal(snapSilent.silentMinutes, 11);

  // Проверка сквозного потока: ingest -> status 'received' -> поллер забирает и нормализует (не путает с дублем!)
  const wav = createStereo44kWav(1);
  const t19m = new Date(t0.getTime() + 19 * 60_000);
  const ingestRes = await processHallIngestRequest({
    db,
    ip: '127.0.0.1',
    now: t19m,
    hallId: 'hall1',
    sourceId: 'pc-hall1',
    token: hall1Token,
    startedAt: t19m.toISOString(),
    durationSec: 1,
    fileBuffer: wav,
    fileContentType: 'audio/wav',
    originalFilename: 'live.wav',
    rateLimiter,
    s3Adapter: s3,
  });
  assert.equal(ingestRes.httpStatus, 202);
  assert.equal(getHallSourceMonitorStatus(hall1, pcHall1, t19m).status, 'online');

  const pollAfterIngest = await runHallInboxPollCycle({
    createS3Adapter: () => s3,
    getDb: () => db,
    getExistingCalls: () => db.calls,
    now: () => new Date(t19m.getTime() + 5_000),
    appendLog: () => {},
    ingestValidatedFile: async (p) => {
      const id = 'hall-from-ingest-1';
      db.calls.push({
        call_id: id,
        timestamp: p.startedAt || t19m.toISOString(),
        duration_seconds: 1,
        model_used: 'GigaChat:Ultra',
        transcript: '',
        summary: '',
        key_facts: {
          is_dispute: false,
          dispute_reason: null,
          promises: [],
          tone_client: 'нейтральный',
          tone_manager: 'нейтральный',
          call_outcome: 'консультация',
        },
        trigger_phrases: [],
        recommendations: [],
        operator_score: null,
        operator_comment: '',
        status: 'processing',
        source: 'hall',
        audio_sha256: p.validation.sha256,
      });
      return { callId: id, startedAt: p.startedAt, requiresConfirmation: false };
    },
  });
  assert.equal(pollAfterIngest.contractProcessedCount, 1);
  assert.equal(pollAfterIngest.duplicateCount, 0);

  await flushHallSegmentStoreSave();
  configureHallSegmentPersistenceForTesting(null);
});
