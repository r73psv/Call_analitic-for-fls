/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { AppDatabase } from '../../store/store.js';
import { createHallRouter } from '../../routes/hall.js';
import { getHallOrphanGraceMs, HALL_DEFAULT_ORPHAN_GRACE_MS } from '../hallAudioIngestion.js';
import {
  configureHallSegmentPersistenceForTesting,
  ensureHallRegistryInitialized,
  flushHallSegmentStoreSave,
  generatePlainHallIngestToken,
  issueNewHallIngestToken,
} from '../hallRegistry.js';
import {
  HallIngestRateLimiter,
  HallIngestS3Adapter,
  verifyHallTokenConstantTime,
} from '../hallIngestService.js';
import { reconcileHallContractPairsAndOrphans } from '../hallUnsortedManager.js';
import type { LogEntry } from '../../types.js';

function createValidMonoWavBuffer(durationMs = 500): Buffer {
  const sampleRate = 16000;
  const channels = 1;
  const bitsPerSample = 16;
  const totalSamples = Math.max(160, Math.round((sampleRate * durationMs) / 1000));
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
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 2000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

class InMemoryHallS3Adapter implements HallIngestS3Adapter {
  objects = new Map<string, { body: Buffer; contentType?: string; metadata?: Record<string, string> }>();

  async putObject(
    key: string,
    body: Buffer,
    options?: { contentType?: string; metadata?: Record<string, string> }
  ): Promise<void> {
    this.objects.set(key, { body: Buffer.from(body), contentType: options?.contentType, metadata: options?.metadata });
  }

  async copyObject(sourceKey: string, destKey: string): Promise<void> {
    const item = this.objects.get(sourceKey);
    if (!item) throw new Error(`NoSuchKey: ${sourceKey}`);
    this.objects.set(destKey, { ...item, body: Buffer.from(item.body) });
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async objectExists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async listObjects(prefix: string): Promise<Array<{ key: string }>> {
    return Array.from(this.objects.keys())
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((key) => ({ key }));
  }
}

function createFixtureDb(): {
  db: AppDatabase;
  hall1Token: string;
  hall2Token: string;
} {
  const db: AppDatabase = {
    calls: [
      {
        call_id: 'megafon-call-501',
        timestamp: '2026-12-18T08:00:00.000Z',
        duration_seconds: 120,
        model_used: 'GigaChat:Lite',
        transcript: 'Менеджер: Добрый день',
        summary: 'Телефонный звонок (неприкосновенный)',
        key_facts: {
          is_dispute: false,
          dispute_reason: null,
          promises: [],
          tone_client: 'нейтральный',
          tone_manager: 'спокойный',
          call_outcome: 'консультация',
          booking_status: 'консультация',
          client_issue: 'Стрижка',
        },
        trigger_phrases: [],
        recommendations: [],
        operator_score: 9,
        operator_comment: 'Ок',
        client_name: 'Анна',
        operator_name: 'Елена',
        client_phone_masked: '+7999***0001',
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
      hallOrphanGraceMs: 120_000,
    },
  };

  ensureHallRegistryInitialized(db);

  // hall1: саморегистрация включена; hall2: саморегистрация выключена
  const hall1 = db.halls!.find((h) => h.id === 'hall1')!;
  hall1.auto_register_sources = true;
  const hall1Token = generatePlainHallIngestToken();
  issueNewHallIngestToken(hall1, hall1Token);

  const hall2 = db.halls!.find((h) => h.id === 'hall2')!;
  hall2.auto_register_sources = false;
  const hall2Token = generatePlainHallIngestToken();
  issueNewHallIngestToken(hall2, hall2Token);

  return { db, hall1Token, hall2Token };
}

async function startTestHallServer(opts: {
  db: AppDatabase;
  s3: InMemoryHallS3Adapter;
  rateLimiter?: HallIngestRateLimiter;
}) {
  let persistCalls = 0;
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(
    '/api/hall',
    createHallRouter({
      readDb: () => opts.db,
      writeDb: () => {
        persistCalls += 1;
      },
      appendLog: (type, module, message, details) => {
        const entry: LogEntry = {
          id: `log-${Date.now()}-${Math.random()}`,
          timestamp: new Date().toISOString(),
          type,
          module,
          message,
          details,
        };
        opts.db.logs.push(entry);
      },
      saveAudioToCache: () => {},
      triggerPipeline: () => {},
      sendVkAlert: async () => {},
      runInboxPollNow: async () => ({
        configured: true,
        inboxPrefix: 'hall-inbox/',
        scannedCount: 0,
        processedCount: 0,
        duplicateCount: 0,
        failedCount: 0,
        awaitingConfirmationCount: 0,
        outcomes: [],
        errors: [],
        polledAt: new Date().toISOString(),
      }),
      getSalonName: () => 'Test Salon',
      hallIngestRateLimiter: opts.rateLimiter,
      hallIngestStorage: opts.s3,
      persistHallRegistryDebounced: () => {
        persistCalls += 1;
      },
    })
  );

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/hall`,
    getPersistCalls: () => persistCalls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('Шаг 5.1: Constant-time проверка токена, отсутствие утечки в логах и rate-limit с экспоненциальной задержкой', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 50, maxWaitMs: 100 });
  const { db, hall1Token } = createFixtureDb();
  const s3 = new InMemoryHallS3Adapter();
  const rateLimiter = new HallIngestRateLimiter({
    windowMs: 60_000,
    maxFailedAttempts: 3,
    baseCooldownMs: 2_000,
    maxCooldownMs: 30_000,
  });

  // Прямая проверка constant-time (существующий и несуществующий зал)
  const hall1 = db.halls!.find((h) => h.id === 'hall1')!;
  assert.equal(verifyHallTokenConstantTime(hall1Token, hall1), true);
  assert.equal(verifyHallTokenConstantTime('wrong-secret-token', hall1), false);
  assert.equal(verifyHallTokenConstantTime(hall1Token, null), false);

  // Проверка экспоненциальной задержки rate-limiter
  const nowBase = 1_770_000_000_000;
  assert.equal(rateLimiter.recordFailure('10.0.0.5', 'bad1', nowBase).blocked, false);
  assert.equal(rateLimiter.recordFailure('10.0.0.5', 'bad1', nowBase + 100).blocked, false);
  const block1 = rateLimiter.recordFailure('10.0.0.5', 'bad1', nowBase + 200);
  assert.equal(block1.blocked, true);
  assert.equal(block1.retryAfterMs, 2_000);

  // После окончания первой блокировки новая неверная попытка удваивает задержку (2s -> 4s -> 8s)
  const block2 = rateLimiter.recordFailure('10.0.0.5', 'bad1', nowBase + 2_500);
  assert.equal(block2.blocked, true);
  assert.equal(block2.retryAfterMs, 4_000);

  const block3 = rateLimiter.recordFailure('10.0.0.5', 'bad1', nowBase + 6_600);
  assert.equal(block3.blocked, true);
  assert.equal(block3.retryAfterMs, 8_000);

  // Проверка HTTP 401 -> 429 с Retry-After и отсутствия токена в логах/ответах
  rateLimiter.clear();
  const srv = await startTestHallServer({ db, s3, rateLimiter });
  const leakedWrongSecret = 'super-secret-wrong-token-XYZ987';
  try {
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${srv.baseUrl}/ingest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${leakedWrongSecret}`,
        },
        body: JSON.stringify({
          hall_id: 'hall1',
          source_id: 'pc-hall1',
          heartbeat_only: true,
        }),
      });
      assert.equal(res.status, 401);
      const bodyText = await res.text();
      assert.equal(bodyText.includes(leakedWrongSecret), false);
    }

    const blockedRes = await fetch(`${srv.baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${leakedWrongSecret}`,
      },
      body: JSON.stringify({
        hall_id: 'hall1',
        source_id: 'pc-hall1',
        heartbeat_only: true,
      }),
    });
    assert.equal(blockedRes.status, 429);
    assert.ok(Number(blockedRes.headers.get('retry-after')) >= 1);

    const allLogsJoined = JSON.stringify(db.logs);
    assert.equal(allLogsJoined.includes(leakedWrongSecret), false);
    assert.equal(allLogsJoined.includes(hall1Token), false);
  } finally {
    await srv.close();
    configureHallSegmentPersistenceForTesting(null);
  }
});

test('Шаг 5.2: Валидация Content-Type (415), пустого payload (400) и лимита размера сегмента (413)', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 50, maxWaitMs: 100 });
  const { db, hall1Token } = createFixtureDb();
  // Выставляем лимит сегмента 1 МБ в конфиге для теста превышения 413
  db.config.hallIngestMaxSegmentMb = 1;
  const s3 = new InMemoryHallS3Adapter();
  const srv = await startTestHallServer({ db, s3 });

  try {
    // 1. Недопустимый Content-Type самого запроса -> 415
    const badCtRes = await fetch(`${srv.baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        Authorization: `Bearer ${hall1Token}`,
      },
      body: 'not-audio',
    });
    assert.equal(badCtRes.status, 415);

    // 2. Multipart-файл с недопустимым типом (text/plain вместо audio/*) -> 415
    const badForm = new FormData();
    badForm.set('hall_id', 'hall1');
    badForm.set('source_id', 'pc-hall1');
    badForm.set('file', new Blob([Buffer.from('hello')], { type: 'text/plain' }), 'notes.txt');
    const badFileCtRes = await fetch(`${srv.baseUrl}/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hall1Token}` },
      body: badForm,
    });
    assert.equal(badFileCtRes.status, 415);

    // 3. JSON без heartbeat_only и без s3_audio_key -> 400
    const emptyJsonRes = await fetch(`${srv.baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hall1Token}`,
      },
      body: JSON.stringify({ hall_id: 'hall1', source_id: 'pc-hall1' }),
    });
    assert.equal(emptyJsonRes.status, 400);

    // 4. Сегмент > 1 МБ -> 413
    const oversizedBuf = Buffer.alloc(1024 * 1024 + 8192, 1);
    const bigForm = new FormData();
    bigForm.set('hall_id', 'hall1');
    bigForm.set('source_id', 'pc-hall1');
    bigForm.set('file', new Blob([oversizedBuf], { type: 'audio/wav' }), 'too_big.wav');
    const tooBigRes = await fetch(`${srv.baseUrl}/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hall1Token}` },
      body: bigForm,
    });
    assert.equal(tooBigRes.status, 413);
  } finally {
    await srv.close();
    configureHallSegmentPersistenceForTesting(null);
  }
});

test('Шаг 5.3: Саморегистрация источника (auto_register_sources=true vs false карантин) и touchHallSourceHeartbeat', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 50, maxWaitMs: 100 });
  const { db, hall1Token, hall2Token } = createFixtureDb();
  const s3 = new InMemoryHallS3Adapter();
  const srv = await startTestHallServer({ db, s3 });

  try {
    const wavBuf = createValidMonoWavBuffer(600);

    // ─── Ветка А: auto_register_sources = true (hall1) ───
    const formAuto = new FormData();
    formAuto.set('hall_id', 'hall1');
    formAuto.set('source_id', 'android-master-01');
    formAuto.set('source_name', 'Телефон мастера #1');
    formAuto.set('source_kind', 'android');
    formAuto.set('started_at', '2026-12-18T10:15:30.250Z');
    formAuto.set('duration_sec', '60');
    formAuto.set('file', new Blob([wavBuf], { type: 'audio/wav' }), 'seg_client.wav');

    const resAuto = await fetch(`${srv.baseUrl}/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hall1Token}` },
      body: formAuto,
    });
    assert.equal(resAuto.status, 202);
    const jsonAuto: any = await resAuto.json();
    assert.equal(jsonAuto.ok, true);
    assert.equal(jsonAuto.self_registered, true);
    assert.ok(String(jsonAuto.audio_key).startsWith('hall-inbox/hall1/'));
    assert.ok(String(jsonAuto.audio_key).includes('/android-master-01/seg_'));
    assert.ok(s3.objects.has(jsonAuto.audio_key));
    assert.ok(s3.objects.has(jsonAuto.manifest_key));

    const createdSrc = db.hallSources!.find((s) => s.id === 'android-master-01' && s.hall_id === 'hall1');
    assert.ok(createdSrc, 'Источник должен автоматически создаться при auto_register_sources=true');
    assert.equal(createdSrc!.self_registered, true);
    assert.equal(createdSrc!.kind, 'android');
    assert.ok(createdSrc!.last_seen_at, 'touchHallSourceHeartbeat должен обновить last_seen_at');
    const prevHeartbeat = createdSrc!.last_seen_at!;

    // Явный heartbeat_only с небольшой задержкой обновляет last_seen_at
    await new Promise((r) => setTimeout(r, 15));
    const hbRes = await fetch(`${srv.baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hall-token': hall1Token,
      },
      body: JSON.stringify({
        hall_id: 'hall1',
        source_id: 'android-master-01',
        heartbeat_only: true,
      }),
    });
    assert.equal(hbRes.status, 200);
    const hbJson: any = await hbRes.json();
    assert.equal(hbJson.status, 'heartbeat_ok');
    assert.notEqual(createdSrc!.last_seen_at, prevHeartbeat);

    // ─── Ветка Б: auto_register_sources = false (hall2) ───
    const formStrict = new FormData();
    formStrict.set('hall_id', 'hall2');
    formStrict.set('source_id', 'unknown-iphone-77');
    formStrict.set('source_kind', 'ios');
    formStrict.set('started_at', '2026-12-18T10:16:00.000Z');
    formStrict.set('file', new Blob([wavBuf], { type: 'audio/wav' }), 'rogue.wav');

    const resStrict = await fetch(`${srv.baseUrl}/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hall2Token}` },
      body: formStrict,
    });
    assert.equal(resStrict.status, 202);
    const jsonStrict: any = await resStrict.json();
    assert.equal(jsonStrict.ok, false);
    assert.equal(jsonStrict.quarantined, true);
    assert.equal(jsonStrict.status, 'quarantined_unsorted');
    assert.equal(jsonStrict.reason, 'unknown_source');
    assert.equal(jsonStrict.requires_admin_approval, true);
    assert.ok(String(jsonStrict.unsorted_key).includes('/_unsorted/'));
    assert.ok(String(jsonStrict.unsorted_key).includes('/unknown_source/'));
    assert.ok(s3.objects.has(jsonStrict.unsorted_key));

    // Источник НЕ создан в db.hallSources!
    assert.equal(
      db.hallSources!.some((s) => s.id === 'unknown-iphone-77'),
      false,
      'При auto_register_sources=false неизвестный источник не должен попадать в db.hallSources'
    );
    // Но запись карантина создана в db.hallUnsorted
    assert.ok(
      db.hallUnsorted!.some(
        (u) =>
          u.reason === 'unknown_source' &&
          u.detected_hall_id === 'hall2' &&
          u.detected_source_id === 'unknown-iphone-77' &&
          u.status === 'pending'
      )
    );

    // Heartbeat от неизвестного источника при auto_register_sources=false -> 403
    const hbUnknownRes = await fetch(`${srv.baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hall2Token}`,
      },
      body: JSON.stringify({
        hall_id: 'hall2',
        source_id: 'unknown-iphone-77',
        heartbeat_only: true,
      }),
    });
    assert.equal(hbUnknownRes.status, 403);

    // Дожидаемся срабатывания дебаунс-сохранения и проверяем изоляцию телефонного модуля
    await flushHallSegmentStoreSave();
    assert.ok(srv.getPersistCalls() >= 1);
    const phoneCall = db.calls.find((c) => c.call_id === 'megafon-call-501');
    assert.ok(phoneCall);
    assert.equal(phoneCall.summary, 'Телефонный звонок (неприкосновенный)');
  } finally {
    await srv.close();
    configureHallSegmentPersistenceForTesting(null);
  }
});

test('Шаг 5.4: Конфигурируемый orphanGraceMs управляет окном сирот из SystemConfig', async () => {
  const { db } = createFixtureDb();
  assert.equal(getHallOrphanGraceMs(undefined), HALL_DEFAULT_ORPHAN_GRACE_MS);

  db.config.hallOrphanGraceMs = 45_000;
  assert.equal(getHallOrphanGraceMs(db.config), 45_000);

  const s3 = new InMemoryHallS3Adapter();
  const orphanKey = 'hall-inbox/hall1/20261218/pc-hall1/seg_101500_000.wav';
  await s3.putObject(orphanKey, createValidMonoWavBuffer(200), { contentType: 'audio/wav' });

  const nowMs = Date.UTC(2026, 11, 18, 10, 16, 0);
  // 1) При 40 сек (меньше 45 сек из config) — файл ждёт пару
  const resWait = await reconcileHallContractPairsAndOrphans({
    db,
    ops: s3,
    objects: [{ key: orphanKey, lastModified: new Date(nowMs - 40_000).toISOString(), size: 1000 }],
    now: new Date(nowMs),
  });
  assert.equal(resWait.waitingPairs.length, 1);
  assert.equal(resWait.orphansMoved.length, 0);

  // 2) При 46 сек (больше 45 сек из config) — уходит в _unsorted/ с причиной orphaned_audio
  const resOrphan = await reconcileHallContractPairsAndOrphans({
    db,
    ops: s3,
    objects: [{ key: orphanKey, lastModified: new Date(nowMs - 46_000).toISOString(), size: 1000 }],
    now: new Date(nowMs),
  });
  assert.equal(resOrphan.orphansMoved.length, 1);
  assert.ok(String(resOrphan.orphansMoved[0].unsortedKey).includes('/orphaned_audio/'));
});
