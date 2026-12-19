/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { AppDatabase } from '../../store/store.js';
import type { CallRecord, HallSourceKind, LogEntry } from '../../types.js';
import { createHallRouter } from '../../routes/hall.js';
import { createAdminHallRouter } from '../../routes/adminHall.js';
import { computeAudioSha256, buildHallArchiveS3Key } from '../hallAudioIngestion.js';
import {
  HALL_LOUDNORM_FILTER,
  normalizeHallSegmentAudioBuffer,
  parseWavHeaderInfo,
  type HallNormalizedAudioResult,
} from '../hallAudioNormalizer.js';
import { buildHallSegmentManifest, parseHallInboxContractKey } from '../hallInboxContract.js';
import { runHallInboxPollCycle, type HallS3InboxAdapter } from '../hallInboxPoller.js';
import { HallIngestRateLimiter, type HallIngestS3Adapter } from '../hallIngestService.js';
import { getHallSourceMonitorStatus } from '../hallMonitoring.js';
import {
  configureHallSegmentPersistenceForTesting,
  ensureHallRegistryInitialized,
  flushHallSegmentStoreSave,
  generatePlainHallIngestToken,
  issueNewHallIngestToken,
} from '../hallRegistry.js';
import { buildPhoneArchiveS3Key } from '../s3-archive.js';

function createStereo44kWav(durationSec = 1, seedByte = 0): Buffer {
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
    const sample = Math.round(Math.sin((2 * Math.PI * (440 + (seedByte % 17) * 5) * i) / sampleRate) * 1800);
    const pos = 44 + i * 4;
    buf.writeInt16LE(sample, pos);
    buf.writeInt16LE(sample, pos + 2);
  }
  if (dataSize >= 4) {
    buf.writeInt16LE((seedByte * 31) % 30000, 44);
    buf.writeInt16LE((seedByte * 97) % 30000, 44 + dataSize - 2);
  }
  return buf;
}

function createCompact16kMonoWav(durationSec = 0.25, uniqueIndex = 0): Buffer {
  const sampleRate = 16000;
  const channels = 1;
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
  buf.writeInt32LE(uniqueIndex + 1, 44);
  return buf;
}

class UnifiedMockS3 implements HallS3InboxAdapter, HallIngestS3Adapter {
  bucket = 'step10-test-bucket';
  keyPrefix = 'salon/data/';
  objects = new Map<
    string,
    { buffer: Buffer; contentType?: string; metadata?: Record<string, string>; lastModified?: string }
  >();
  accessedKeys = new Set<string>();
  encryptedArchiveKeys = new Set<string>();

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
    this.encryptedArchiveKeys.add(destKey);
    this.objects.set(destKey, {
      buffer: Buffer.from(buffer),
      contentType: 'application/octet-stream',
      metadata: { ...(meta.metadata || {}), 'x-encryption': 'aes-256-gcm' },
      lastModified: new Date().toISOString(),
    });
  }

  async deleteObject(key: string) {
    this.accessedKeys.add(key);
    this.objects.delete(key);
  }
}

function createPhoneCallFixture(id = 'phone-call-step10-1'): CallRecord {
  return {
    call_id: id,
    timestamp: '2026-12-18T08:00:00.000Z',
    duration_seconds: 140,
    model_used: 'GigaChat:Ultra',
    transcript: 'Администратор: Добрый день, салон! Клиент: Хочу записаться на стрижку.',
    summary: 'Телефонный звонок клиента (запись подтверждена)',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: ['Перезвонить за час до визита'],
      tone_client: 'нейтральный',
      tone_manager: 'вежливый',
      call_outcome: 'запись',
      booking_status: 'согласие',
      client_issue: 'Стрижка',
    },
    trigger_phrases: [],
    recommendations: [],
    operator_score: 9,
    operator_comment: 'Корректная консультация',
    client_name: 'Елена',
    operator_name: 'Анна',
    client_phone_masked: '+7999***4455',
    audio_url: 'https://cp.megafon.ru/record/phone-call-step10-1.mp3',
    status: 'completed',
    type: 'incoming',
    is_answered: true,
    source: 'phone',
  };
}

function createFixtureDb(): { db: AppDatabase; hallTokens: Map<string, string> } {
  const db: AppDatabase = {
    calls: [createPhoneCallFixture()],
    logs: [],
    access_log: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: {
        apiVersion: 'rest_wcgp',
        token: 'megafon-secret-token-untouched',
        webhookUrl: 'https://example.local/api/calls/webhook',
        autoImport: true,
        active: true,
      },
      vk: { token: '', chatId: '', enabled: false, template: '' },
      yclients: { login: '', password: '', userToken: '', partnerToken: '', salonId: '', enabled: false },
      hallStrictContractEnabled: false,
      hallOrphanGraceMs: 120_000,
      hallIngestMaxSegmentMb: 50,
    },
  };

  ensureHallRegistryInitialized(db);
  const hallTokens = new Map<string, string>();
  for (const hall of db.halls!) {
    hall.heartbeat_timeout_minutes = 10;
    const token = generatePlainHallIngestToken();
    issueNewHallIngestToken(hall, token);
    hallTokens.set(hall.id, token);
  }
  return { db, hallTokens };
}

async function startTestServer(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

// ─── 1. Сквозной E2E-тест полной цепочки ───

test('Шаг 10.1 (E2E): эмуляция клиента -> POST /api/hall/ingest -> S3 по контракту -> поллер -> реальный ffmpeg -> сводка -> getHallSourceMonitorStatus', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 25, maxWaitMs: 50 });
  const { db, hallTokens } = createFixtureDb();
  const s3 = new UnifiedMockS3();
  const rateLimiter = new HallIngestRateLimiter();
  const logs: LogEntry[] = [];
  const triggeredPipelines: string[] = [];

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(
    '/api/hall',
    createHallRouter({
      readDb: () => db,
      writeDb: () => {},
      appendLog: (type, module, message, details) => {
        logs.push({ id: `l-${logs.length}`, timestamp: new Date().toISOString(), type, module, message, details });
      },
      saveAudioToCache: () => {},
      triggerPipeline: (callId) => {
        triggeredPipelines.push(callId);
      },
      sendVkAlert: async () => {},
      runInboxPollNow: async () => {
        throw new Error('not used');
      },
      getSalonName: () => 'Test Salon',
      hallIngestRateLimiter: rateLimiter,
      hallIngestStorage: s3,
    })
  );

  const { server, baseUrl } = await startTestServer(app);
  try {
    const hall1Token = hallTokens.get('hall1')!;
    const hall1 = db.halls!.find((h) => h.id === 'hall1')!;
    const wavBuf = createStereo44kWav(1, 7);
    const wavSha = computeAudioSha256(wavBuf);
    const startedAt = '2026-12-18T10:15:30.250Z';

    // 1) Клиент отправляет сегмент через HTTP POST /api/hall/ingest (multipart/form-data + Bearer token)
    const form = new FormData();
    form.append('hall_id', 'hall1');
    form.append('source_id', 'radio_rx_e2e_01');
    form.append('source_name', 'Радио-RX E2E');
    form.append('source_kind', 'radio_rx');
    form.append('started_at', startedAt);
    form.append('duration_sec', '1');
    form.append('sha256', wavSha);
    form.append('size_bytes', String(wavBuf.length));
    form.append('device_meta', JSON.stringify({ host: 'RECEPTION-PC', audio_device: 'USB Radio RX' }));
    form.append('audio', new Blob([new Uint8Array(wavBuf)], { type: 'audio/wav' }), 'seg_101530_250.wav');

    const ingestResp = await fetch(`${baseUrl}/api/hall/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hall1Token}` },
      body: form,
    });
    assert.equal(ingestResp.status, 202, 'POST /api/hall/ingest должен принять сегмент с HTTP 202');
    const ingestJson = (await ingestResp.json()) as any;
    assert.equal(ingestJson.ok, true);
    assert.equal(ingestJson.accepted, true);
    assert.equal(ingestJson.status, 'accepted');
    assert.equal(ingestJson.self_registered, true);
    assert.equal(ingestJson.stored_in_s3, true);

    // 2) Проверяем, что в S3 лежат контрактные .wav и .json
    const audioKey: string = ingestJson.audio_key;
    const manifestKey: string = ingestJson.manifest_key;
    const parsedKey = parseHallInboxContractKey(audioKey);
    assert.equal(parsedKey.kind, 'segment_audio');
    assert.equal(parsedKey.hallId, 'hall1');
    assert.equal(parsedKey.sourceId, 'radio_rx_e2e_01');
    assert.equal(s3.objects.has(audioKey), true);
    assert.equal(s3.objects.has(manifestKey), true);

    // Саморегистрация источника сработала
    const registeredSource = db.hallSources!.find(
      (s) => s.id === 'radio_rx_e2e_01' && s.hall_id === 'hall1'
    );
    assert.ok(registeredSource, 'Источник должен быть автозарегистрирован');
    assert.equal(registeredSource!.kind, 'radio_rx');
    assert.equal(registeredSource!.self_registered, true);

    // 3) Поллер забирает контрактную пару и прогоняет РЕАЛЬНУЮ ffmpeg-нормализацию в processing/
    const pollTime = new Date(Date.now() + 2_000);
    let capturedOriginalDuringProcessing = false;
    let capturedNormalizedMeta: ReturnType<typeof parseWavHeaderInfo> = null;

    const pollRes = await runHallInboxPollCycle({
      createS3Adapter: () => s3,
      getDb: () => db,
      getExistingCalls: () => db.calls,
      getInboxPrefix: () => 'hall-inbox/',
      now: () => pollTime,
      appendLog: (type, module, message, details) => {
        logs.push({ id: `l-${logs.length}`, timestamp: pollTime.toISOString(), type, module, message, details });
      },
      normalizeContractAudio: (buf) => normalizeHallSegmentAudioBuffer(buf, { inputExt: '.wav' }),
      ingestValidatedFile: async (p) => {
        // Оригинал в hall-inbox/ должен всё ещё существовать в момент создания записи и обработки!
        capturedOriginalDuringProcessing = s3.objects.has(p.sourceS3Key);
        capturedNormalizedMeta = parseWavHeaderInfo(p.buffer);
        const callId = 'hall-e2e-call-1';
        db.calls.push({
          call_id: callId,
          timestamp: p.startedAt || pollTime.toISOString(),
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
          hall_id: p.hallId,
          hall_source: p.hallSource,
          audio_sha256: p.validation.sha256,
        });
        return { callId, startedAt: p.startedAt, requiresConfirmation: false };
      },
      triggerPipeline: (callId) => {
        triggeredPipelines.push(callId);
      },
    });

    assert.equal(pollRes.contractProcessedCount, 1);
    assert.equal(pollRes.failedCount, 0);
    assert.equal(pollRes.unsortedMovedCount, 0);
    assert.equal(capturedOriginalDuringProcessing, true, 'Оригинал сохраняется до успешного архивирования');
    assert.equal(capturedNormalizedMeta?.sampleRate, 16000);
    assert.equal(capturedNormalizedMeta?.channels, 1);

    // После завершения: нормализованный WAV в processing/, оригинал в шифрованном архиве, инбокс очищен
    const outcome = pollRes.outcomes[0];
    assert.equal(outcome.status, 'contract_normalized');
    assert.ok(outcome.processingKey?.startsWith('hall-inbox/processing/hall1/'));
    assert.equal(s3.objects.has(outcome.processingKey!), true);
    assert.equal(s3.encryptedArchiveKeys.has(outcome.archiveKey!), true);
    assert.equal(s3.objects.has(audioKey), false);
    assert.equal(s3.objects.has(manifestKey), false);
    assert.deepEqual(triggeredPipelines, ['hall-e2e-call-1']);

    // 4) Сводка сегмента и дневная статистика обновлены
    const segSummary = db.hallSegments!.find((s) => s.s3_audio_key === audioKey);
    assert.ok(segSummary);
    assert.equal(segSummary!.status, 'processed');
    assert.equal(segSummary!.normalized, true);
    assert.equal(segSummary!.call_id, 'hall-e2e-call-1');

    const dayStat = db.hallDailyStats!.find((d) => d.hall_id === 'hall1');
    assert.ok(dayStat);
    assert.equal(dayStat!.segments_count, 1);
    assert.equal(dayStat!.processed_count, 1);

    // 5) Статус источника через единую функцию getHallSourceMonitorStatus: online -> heartbeat -> silent
    const snapNow = getHallSourceMonitorStatus(hall1, registeredSource!, pollTime);
    assert.equal(snapNow.status, 'online');
    assert.equal(snapNow.isAlert, false);

    // Клиент шлёт heartbeat_only в паузе через HTTP POST /api/hall/ingest
    const hbResp = await fetch(`${baseUrl}/api/hall/ingest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hall1Token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        hall_id: 'hall1',
        source_id: 'radio_rx_e2e_01',
        source_kind: 'radio_rx',
        heartbeat_only: true,
        device_meta: { state: 'paused' },
      }),
    });
    assert.equal(hbResp.status, 200);
    const hbTimeMs = Date.parse(registeredSource!.last_seen_at!);
    assert.equal(getHallSourceMonitorStatus(hall1, registeredSource!, hbTimeMs + 5 * 60_000).status, 'online');
    const silentSnap = getHallSourceMonitorStatus(hall1, registeredSource!, hbTimeMs + 12 * 60_000);
    assert.equal(silentSnap.status, 'silent');
    assert.equal(silentSnap.isAlert, true);
    assert.equal(silentSnap.silentMinutes, 12);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await flushHallSegmentStoreSave();
    configureHallSegmentPersistenceForTesting(null);
  }
});

// ─── 2. Финальная проверка изоляции телефонного модуля (коллекции + S3-ключи + роуты) одним тестом ───

test('Шаг 10.2 (Изоляция телефонного модуля): коллекции БД, S3-ключи и HTTP-роуты полностью изолированы от зального модуля', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 25, maxWaitMs: 50 });
  const { db, hallTokens } = createFixtureDb();
  const s3 = new UnifiedMockS3();
  const phoneCallBefore = JSON.stringify(db.calls[0]);
  const megafonCfgBefore = JSON.stringify(db.config.megafon);

  // 1) Проверка изоляции S3-ключей: телефонный ключ vs зальные ключи (inbox, archive, unsorted, processing)
  const phoneArchiveKey = buildPhoneArchiveS3Key({
    keyPrefix: 'salon/data/',
    timestamp: '2026-12-18T08:00:00.000Z',
    callId: 'phone-call-step10-1',
    ext: '.mp3',
  });
  const hallArchiveKey = buildHallArchiveS3Key({
    keyPrefix: 'salon/data/',
    startedAt: '2026-12-18T10:00:00.000Z',
    hallId: 'hall1',
    callId: 'hall-call-1',
    filename: 'seg_100000_000.wav',
  });
  assert.equal(phoneArchiveKey.startsWith('hall-inbox/'), false);
  assert.notEqual(phoneArchiveKey, hallArchiveKey);
  assert.equal(phoneArchiveKey.includes('/hall/'), false);
  assert.equal(hallArchiveKey.includes('/phone/'), false);

  // Кладём телефонный архив в тот же бакет S3 + чужеродный файл в hall-inbox/
  await s3.putObject(phoneArchiveKey, Buffer.from('encrypted-phone-audio'), {
    contentType: 'application/octet-stream',
  });
  await s3.putObject('hall-inbox/stray_garbage.txt', Buffer.from('garbage'), {
    contentType: 'text/plain',
  });

  // Запускаем поллер зального модуля
  await runHallInboxPollCycle({
    createS3Adapter: () => s3,
    getDb: () => db,
    getExistingCalls: () => db.calls,
    getInboxPrefix: () => 'hall-inbox/',
    appendLog: () => {},
    ingestValidatedFile: async () => ({ callId: 'unused', requiresConfirmation: false }),
  });

  // Поллер НИКОГДА не прикасается к телефонному ключу в S3
  assert.equal(s3.accessedKeys.has(phoneArchiveKey), false, 'Зальный поллер не должен обращаться к телефонному S3-ключу');
  assert.equal(s3.objects.has(phoneArchiveKey), true, 'Телефонный S3-объект должен остаться нетронутым');

  // 2) Проверка изоляции HTTP-роутов: /api/calls (телефония) vs /api/hall/* и /api/admin/halls* (зал)
  const app = express();
  app.use(express.json());
  // Телефонный роут (возвращает только телефонные звонки)
  app.get('/api/calls', (_req, res) => {
    res.json({ calls: db.calls.filter((c) => (c.source || 'phone') === 'phone') });
  });
  app.use(
    '/api/hall',
    createHallRouter({
      readDb: () => db,
      writeDb: () => {},
      appendLog: () => {},
      saveAudioToCache: () => {},
      triggerPipeline: () => {},
      sendVkAlert: async () => {},
      runInboxPollNow: async () => {
        throw new Error('not used');
      },
      getSalonName: () => 'Test Salon',
      hallIngestStorage: s3,
    })
  );
  app.use(
    '/api/admin',
    createAdminHallRouter({
      readStore: async () => db,
      writeStore: async () => {},
      createS3Adapter: () => s3,
      logAccess: async () => {},
      triggerPoll: async () => ({
        polledAt: new Date().toISOString(),
        configured: true,
        inboxPrefix: 'hall-inbox/',
        scannedCount: 0,
        processedCount: 0,
        awaitingConfirmationCount: 0,
        duplicateCount: 0,
        failedCount: 0,
        outcomes: [],
      }),
    })
  );

  const { server, baseUrl } = await startTestServer(app);
  try {
    // Отправляем зальный heartbeat, создаём зал, удаляем мусор из _unsorted
    const hb = await fetch(`${baseUrl}/api/hall/ingest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hallTokens.get('hall1')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hall_id: 'hall1', source_id: 'pc-hall1', heartbeat_only: true }),
    });
    assert.equal(hb.status, 200);

    const createHallResp = await fetch(`${baseUrl}/api/admin/halls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-user-role': 'admin' },
      body: JSON.stringify({ id: 'hall-iso', name: 'Зал изоляции' }),
    });
    assert.equal(createHallResp.status, 201);

    const unsortedItem = db.hallUnsorted![0];
    assert.ok(unsortedItem, 'stray_garbage.txt должен попасть в _unsorted');
    const delUnsortedResp = await fetch(`${baseUrl}/api/admin/hall-unsorted/${unsortedItem.id}`, {
      method: 'DELETE',
      headers: { 'x-user-role': 'admin' },
    });
    assert.equal(delUnsortedResp.status, 200);

    // 3) Финальная сверка: телефонные коллекции, звонки, megafon-конфиг и /api/calls абсолютно не затронуты
    const callsResp = await fetch(`${baseUrl}/api/calls`);
    assert.equal(callsResp.status, 200);
    const callsJson = (await callsResp.json()) as { calls: CallRecord[] };
    assert.equal(callsJson.calls.length, 1);
    assert.equal(JSON.stringify(callsJson.calls[0]), phoneCallBefore);
    assert.equal(JSON.stringify(db.calls[0]), phoneCallBefore);
    assert.equal(JSON.stringify(db.config.megafon), megafonCfgBefore);
    assert.equal(s3.objects.has(phoneArchiveKey), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await flushHallSegmentStoreSave();
    configureHallSegmentPersistenceForTesting(null);
  }
});

// ─── 3. Проверка Dockerfile, .dockerignore и наличия ffmpeg/ffprobe ───

test('Шаг 10.3 (Dockerfile и рантайм): ffmpeg/ffprobe доступны, dist/server.cjs собирается, секреты и data/ не копируются', () => {
  const root = process.cwd();
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf-8');
  const dockerignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf-8');

  // 1) Runtime image installs & verifies ffmpeg and ffprobe
  assert.match(dockerfile, /apk add --no-cache[^\n]*\bffmpeg\b/);
  assert.match(dockerfile, /ffmpeg -version/);
  assert.match(dockerfile, /ffprobe -version/);

  // 2) Multi-stage build runs npm run build and runs dist/server.cjs on 0.0.0.0:3000 with /app/data
  assert.match(dockerfile, /RUN npm run build/);
  assert.match(dockerfile, /COPY --from=builder[^\n]*\/app\/dist \.\/dist/);
  assert.match(dockerfile, /CMD \["node", "dist\/server\.cjs"\]/);
  assert.match(dockerfile, /ENV PORT=3000/);
  assert.match(dockerfile, /ENV HOST=0\.0\.0\.0/);
  assert.match(dockerfile, /ENV DATA_PATH=\/app\/data\/data-store\.json/);
  assert.match(dockerfile, /VOLUME \[[^\]]*"\/app\/data"/);
  assert.match(dockerfile, /HEALTHCHECK/);

  // 3) Secrets and data/ are NEVER copied into the Docker image
  assert.equal(/^\s*COPY\s+\.\s+\./m.test(dockerfile), false, 'Dockerfile must not use blanket COPY . .');
  assert.equal(/^\s*COPY[^\n]*\.env\b/m.test(dockerfile), false, 'Dockerfile must not COPY .env');
  assert.equal(/^\s*COPY[^\n]*\bdata\b/m.test(dockerfile), false, 'Dockerfile must not COPY data/');
  assert.equal(/^\s*COPY[^\n]*\bkeys\b/m.test(dockerfile), false, 'Dockerfile must not COPY keys/');

  for (const requiredIgnore of ['.env', '.env.*', 'data/', 'keys/', '*.enc', '*.pem', '*.key', 'data-store*.json']) {
    assert.ok(
      dockerignore.split(/\r?\n/).some((line) => line.trim() === requiredIgnore),
      `.dockerignore must exclude ${requiredIgnore}`
    );
  }

  // 4) Runtime verification in current environment: ffmpeg & ffprobe execute cleanly
  const ffmpegOut = execFileSync('ffmpeg', ['-version'], { encoding: 'utf-8', timeout: 5000 });
  const ffprobeOut = execFileSync('ffprobe', ['-version'], { encoding: 'utf-8', timeout: 5000 });
  assert.match(ffmpegOut, /ffmpeg version/i);
  assert.match(ffprobeOut, /ffprobe version/i);
});

// ─── 4. Проверка полноты README зального модуля ───

test('Шаг 10.4 (README): docs/HALL_RECORDING_MODULE.md документирует контракт путей, manifest.json, подключение и причины _unsorted', () => {
  const readmePath = path.join(process.cwd(), 'docs/HALL_RECORDING_MODULE.md');
  assert.equal(fs.existsSync(readmePath), true, 'docs/HALL_RECORDING_MODULE.md must exist');
  const content = fs.readFileSync(readmePath, 'utf-8');

  assert.match(content, /hall-inbox\/\{hall_id\}\/\{YYYYMMDD\}\/\{source_id\}\/seg_\{HHMMSS\}_\{мс\}\.wav/);
  assert.match(content, /manifest\.json/);
  assert.match(content, /POST \/api\/hall\/ingest/);
  assert.match(content, /radio_rx/);
  assert.match(content, /Android/);
  assert.match(content, /iOS/);
  assert.match(content, /orphaned_audio/);
  assert.match(content, /orphaned_manifest/);
  assert.match(content, /unknown_source/);
  assert.match(content, /legacy_format_deprecated/);
  assert.match(content, /getHallSourceMonitorStatus/);
});

// ─── 5. Нагрузочный сценарий: 10 источников × 60 оффлайн-сегментов = 600 сегментов (1200 S3-объектов) ───

test('Шаг 10.5 (Нагрузка): 10 источников x 60 оффлайн-сегментов (600 пар = 1200 объектов S3) разгребаются без деградации', async () => {
  let persistCalls = 0;
  configureHallSegmentPersistenceForTesting({
    debounceMs: 500,
    maxWaitMs: 1000,
    persistFn: async () => {
      persistCalls += 1;
    },
  });

  const { db } = createFixtureDb();
  const s3 = new UnifiedMockS3();
  const dateYmd = '20261218';

  // Подготавливаем 10 источников (по 2 на каждый из 5 залов: pc_ffmpeg + radio_rx)
  const sourcesSpec: Array<{ hallId: string; sourceId: string; kind: HallSourceKind }> = [];
  for (let h = 1; h <= 5; h++) {
    const hallId = `hall${h}`;
    sourcesSpec.push({ hallId, sourceId: `pc-${hallId}`, kind: 'pc_ffmpeg' });
    const rxId = `rx-${hallId}`;
    sourcesSpec.push({ hallId, sourceId: rxId, kind: 'radio_rx' });
    db.hallSources!.push({
      id: rxId,
      hall_id: hallId,
      name: `Радио-RX (Зал ${h})`,
      kind: 'radio_rx',
      hall_source: 'pc_recorder',
      enabled: true,
      self_registered: false,
      last_seen_at: null,
      last_segment_at: null,
      last_segment_key: null,
      total_segments: 0,
      created_at: '2026-12-18T00:00:00.000Z',
      updated_at: '2026-12-18T00:00:00.000Z',
    });
  }
  assert.equal(sourcesSpec.length, 10);

  // Загружаем в S3-инбокс по 60 накопленных оффлайн-сегментов от каждого из 10 источников = 600 пар (1200 объектов)
  const SEGMENTS_PER_SOURCE = 60;
  let globalIdx = 0;
  for (const src of sourcesSpec) {
    for (let s = 0; s < SEGMENTS_PER_SOURCE; s++) {
      globalIdx += 1;
      const hh = String(9 + Math.floor(s / 60)).padStart(2, '0');
      const mm = String(s % 60).padStart(2, '0');
      const ss = '00';
      const ms = String((globalIdx % 900) + 100).padStart(3, '0');
      const stem = `seg_${hh}${mm}${ss}_${ms}`;
      const startedAt = `2026-12-18T${hh}:${mm}:${ss}.${ms}Z`;

      const wav = createCompact16kMonoWav(0.25, globalIdx);
      const sha = computeAudioSha256(wav);
      const audioKey = `hall-inbox/${src.hallId}/${dateYmd}/${src.sourceId}/${stem}.wav`;
      const manifestKey = `hall-inbox/${src.hallId}/${dateYmd}/${src.sourceId}/${stem}.json`;

      const manifest = buildHallSegmentManifest({
        hallId: src.hallId,
        sourceId: src.sourceId,
        startedAt,
        durationSec: 60,
        sha256: sha,
        sizeBytes: wav.length,
        sourceKind: src.kind,
        normalized: false,
      });

      await s3.putObject(audioKey, wav, { contentType: 'audio/wav' });
      await s3.putObject(manifestKey, Buffer.from(JSON.stringify(manifest), 'utf-8'), {
        contentType: 'application/json',
      });
    }
  }

  assert.equal(s3.objects.size, 1200, 'В S3 должно быть ровно 1200 объектов (600 .wav + 600 .json)');

  // Замеряем длительность каждого сегмента (для проверки отсутствия деградации между первой и последней сотней)
  const perSegmentDurationsMs: number[] = [];
  let lastMark = performance.now();
  let callSeq = 0;
  const pollNow = new Date('2026-12-18T11:30:00.000Z');

  // Быстрая детерминированная нормализация (имитирует выход 16 kHz mono WAV для 600-сегментного стресс-цикла поллера)
  const fastDeterministicNormalizer = (buf: Buffer): HallNormalizedAudioResult => {
    const outBuf = Buffer.from(buf);
    // Меняем 1 служебный байт в data-секции, чтобы sha256 нормализованного WAV отличался от исходного (как после loudnorm)
    if (outBuf.length > 48) {
      outBuf[48] = outBuf[48] ^ 0x5a;
    }
    return {
      normalizedBuffer: outBuf,
      sampleRate: 16000,
      channels: 1,
      durationSec: 60,
      sourceDurationSec: 60,
      sourceChannels: 1,
      sourceSampleRate: 16000,
      sizeBytes: outBuf.length,
      sha256: computeAudioSha256(outBuf),
      sourceSha256: computeAudioSha256(buf),
      loudnormFilter: HALL_LOUDNORM_FILTER,
      silenceTrimmed: false,
      ffmpegArgs: [],
      tempDirCleaned: true,
    };
  };

  const tStart = performance.now();
  const pollRes = await runHallInboxPollCycle({
    createS3Adapter: () => s3,
    getDb: () => db,
    getExistingCalls: () => db.calls,
    getInboxPrefix: () => 'hall-inbox/',
    now: () => pollNow,
    appendLog: () => {},
    normalizeContractAudio: fastDeterministicNormalizer,
    ingestValidatedFile: async (p) => {
      callSeq += 1;
      const callId = `hall-load-${callSeq}`;
      db.calls.push({
        call_id: callId,
        timestamp: p.startedAt || pollNow.toISOString(),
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
        hall_id: p.hallId,
        hall_source: p.hallSource,
        audio_sha256: p.validation.sha256,
      });
      const nowMark = performance.now();
      perSegmentDurationsMs.push(nowMark - lastMark);
      lastMark = nowMark;
      return { callId, startedAt: p.startedAt, requiresConfirmation: false };
    },
  });
  const totalElapsedMs = performance.now() - tStart;

  // 1) Все 600 сегментов разгреблись без потерь и ошибок
  assert.equal(pollRes.scannedCount, 1200);
  assert.equal(pollRes.contractProcessedCount, 600);
  assert.equal(pollRes.processedCount, 600);
  assert.equal(pollRes.failedCount, 0);
  assert.equal(pollRes.unsortedMovedCount, 0);
  assert.equal(pollRes.duplicateCount, 0);

  // 2) Все входные пары удалены из инбокса, 600 нормализованных в processing/, 600 зашифрованных в архиве
  const remainingInboxKeys = Array.from(s3.objects.keys()).filter(
    (k) => k.startsWith('hall-inbox/') && !k.startsWith('hall-inbox/processing/')
  );
  assert.equal(remainingInboxKeys.length, 0, 'Входная очередь hall-inbox/ должна быть полностью очищена');
  const processingKeys = Array.from(s3.objects.keys()).filter((k) =>
    k.startsWith('hall-inbox/processing/')
  );
  assert.equal(processingKeys.length, 600);
  assert.equal(s3.encryptedArchiveKeys.size, 600);

  // 3) Скользящее окно hallSegments ограничено 500, но дневная статистика hallDailyStats точно хранит все 600!
  assert.equal(db.hallSegments!.length, 500, 'Окно hallSegments должно оставаться ограниченным 500 записями');
  const totalDailySegments = db.hallDailyStats!.reduce((acc, r) => acc + r.segments_count, 0);
  const totalDailyProcessed = db.hallDailyStats!.reduce((acc, r) => acc + r.processed_count, 0);
  assert.equal(totalDailySegments, 600, 'Дневная статистика должна учитывать все 600 сегментов');
  assert.equal(totalDailyProcessed, 600, 'Дневная статистика должна учитывать все 600 обработанных');

  // 4) Все 10 источников получили по 60 сегментов и имеют статус online
  for (const spec of sourcesSpec) {
    const hall = db.halls!.find((h) => h.id === spec.hallId)!;
    const src = db.hallSources!.find((s) => s.id === spec.sourceId && s.hall_id === spec.hallId)!;
    assert.equal(src.total_segments, 60, `Источник ${spec.sourceId} должен иметь 60 сегментов`);
    assert.equal(getHallSourceMonitorStatus(hall, src, pollNow).status, 'online');
  }

  // 5) Проверка отсутствия деградации и эффективности пакетного сохранения
  const first100Avg =
    perSegmentDurationsMs.slice(0, 100).reduce((a, b) => a + b, 0) / 100;
  const last100Avg =
    perSegmentDurationsMs.slice(-100).reduce((a, b) => a + b, 0) / 100;

  assert.ok(
    totalElapsedMs < 10_000,
    `Цикл разбора 600 оффлайн-сегментов должен укладываться в 10 с (факт: ${totalElapsedMs.toFixed(1)} мс)`
  );
  assert.ok(
    last100Avg < Math.max(first100Avg * 5, 5),
    `Не должно быть деградации к концу очереди (первые 100: ${first100Avg.toFixed(2)} мс/сегм, последние 100: ${last100Avg.toFixed(2)} мс/сегм)`
  );

  await flushHallSegmentStoreSave();
  assert.ok(
    persistCalls <= 2,
    `Дебаунс-сохранение должно объединить 600 сегментов в <=2 записи стора (факт: ${persistCalls})`
  );

  // 6) Замер реального ffmpeg на одиночном сегменте для точной оценки реальной пропускной способности
  const sampleWav = createStereo44kWav(1, 3);
  const tFfmpegStart = performance.now();
  const realNorm = normalizeHallSegmentAudioBuffer(sampleWav, { inputExt: '.wav' });
  const realFfmpegMs = performance.now() - tFfmpegStart;
  assert.equal(realNorm.sampleRate, 16000);
  assert.equal(realNorm.channels, 1);

  console.log(
    `[Step 10 Load Benchmark] 600 segments (10 sources x 60): total=${totalElapsedMs.toFixed(1)}ms, avg=${(
      totalElapsedMs / 600
    ).toFixed(2)}ms/seg, first100=${first100Avg.toFixed(2)}ms/seg, last100=${last100Avg.toFixed(
      2
    )}ms/seg, storeFlushes=${persistCalls}, realFfmpeg1sWav=${realFfmpegMs.toFixed(1)}ms`
  );

  configureHallSegmentPersistenceForTesting(null);
});
