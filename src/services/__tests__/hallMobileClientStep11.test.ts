/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { AppDatabase } from '../../store/store.js';
import { createHallRouter } from '../../routes/hall.js';
import {
  configureHallSegmentPersistenceForTesting,
  ensureHallRegistryInitialized,
  issueNewHallIngestToken,
} from '../hallRegistry.js';
import {
  HallIngestRateLimiter,
  HallIngestS3Adapter,
  normalizeSourceKindInput,
} from '../hallIngestService.js';
import { validateHallSegmentManifest } from '../hallInboxContract.js';
import { getHallSourceMonitorStatus } from '../hallMonitoring.js';
import type { LogEntry } from '../../types.js';

function createValidMonoWavBuffer(durationMs = 500, seedByte = 0): Buffer {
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
    const sample = Math.round(Math.sin((2 * Math.PI * (440 + seedByte) * i) / sampleRate) * 2000);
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
    this.objects.set(key, {
      body: Buffer.from(body),
      contentType: options?.contentType,
      metadata: options?.metadata,
    });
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
  phoneCallSnapshot: string;
  megafonConfigSnapshot: string;
} {
  const db: AppDatabase = {
    calls: [
      {
        call_id: 'megafon-phone-step11',
        timestamp: '2026-12-21T08:00:00.000Z',
        duration_seconds: 95,
        model_used: 'GigaChat:Lite',
        transcript: 'Менеджер: Добрый день, салон красоты',
        summary: 'Неприкосновенный телефонный звонок',
        key_facts: {
          is_dispute: false,
          dispute_reason: null,
          promises: [],
          tone_client: 'нейтральный',
          tone_manager: 'доброжелательный',
          call_outcome: 'запись',
          booking_status: 'записан',
          client_issue: 'Маникюр',
        },
        trigger_phrases: [],
        recommendations: [],
        operator_score: 10,
        operator_comment: 'Отлично',
        client_name: 'Мария',
        operator_name: 'Ольга',
        client_phone_masked: '+7999***1122',
        audio_url: '/api/megafon-ats/record-proxy?callId=megafon-phone-step11',
        status: 'completed',
        source: 'phone',
      },
    ],
    config: {
      megafon: {
        domain: 'pbx.example.megafon.ru',
        token: 'untouched-phone-token',
      } as any,
      hallIngestMaxSegmentMb: 50,
    },
    logs: [],
  } as unknown as AppDatabase;

  ensureHallRegistryInitialized(db, { nowIso: '2026-12-21T07:00:00.000Z' });
  const hall1 = db.halls!.find((h) => h.id === 'hall1')!;
  const hall2 = db.halls!.find((h) => h.id === 'hall2')!;
  hall1.auto_register_sources = true;
  hall1.heartbeat_timeout_minutes = 10;
  hall2.auto_register_sources = false;

  const { plainToken: hall1Token } = issueNewHallIngestToken(hall1);
  const { plainToken: hall2Token } = issueNewHallIngestToken(hall2);

  return {
    db,
    hall1Token,
    hall2Token,
    phoneCallSnapshot: JSON.stringify(db.calls),
    megafonConfigSnapshot: JSON.stringify((db.config as any).megafon),
  };
}

async function startTestServer(params: {
  db: AppDatabase;
  s3: InMemoryHallS3Adapter;
  rateLimiter?: HallIngestRateLimiter;
  logs: Array<{ type: string; module: string; message: string; details?: string }>;
}): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(
    '/api/hall',
    createHallRouter({
      readDb: () => params.db,
      writeDb: () => {},
      appendLog: (type, module, message, details) => {
        params.logs.push({ type, module, message, details });
      },
      saveAudioToCache: () => {},
      triggerPipeline: () => {},
      sendVkAlert: async () => {},
      runInboxPollNow: async () => ({
        polledAt: new Date().toISOString(),
        configured: true,
        inboxPrefix: 'hall-inbox/',
        scannedCount: 0,
        processedCount: 0,
        duplicateCount: 0,
        failedCount: 0,
        awaitingConfirmationCount: 0,
        outcomes: [],
      }),
      getSalonName: () => 'Test Salon',
      hallIngestRateLimiter:
        params.rateLimiter ||
        new HallIngestRateLimiter({
          windowMs: 60_000,
          maxFailedAttempts: 3,
          baseCooldownMs: 20_000,
          maxCooldownMs: 300_000,
        }),
      hallIngestStorage: params.s3,
      persistHallRegistryDebounced: () => {},
    })
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}

test('Step 11.1: source_kind validation accepts android, phone_android, ios, phone_ios across ingest and manifest', () => {
  assert.equal(normalizeSourceKindInput('android'), 'android');
  assert.equal(normalizeSourceKindInput('phone_android'), 'android');
  assert.equal(normalizeSourceKindInput('mobile_android'), 'android');
  assert.equal(normalizeSourceKindInput('ios'), 'ios');
  assert.equal(normalizeSourceKindInput('phone_ios'), 'ios');

  const wav = createValidMonoWavBuffer(500, 1);
  const sha = createHash('sha256').update(wav).digest('hex');

  for (const kind of ['android', 'phone_android', 'ios', 'phone_ios']) {
    const res = validateHallSegmentManifest(
      {
        schema_version: '1.0',
        hall_id: 'hall1',
        source_id: 'android_hall1_01',
        started_at: '2026-12-21T10:00:00.000Z',
        duration_sec: 60,
        sample_rate: 16000,
        channels: 1,
        format: 'wav',
        sha256: sha,
        size_bytes: wav.length,
        source_kind: kind,
        normalized: false,
      },
      {
        hallId: 'hall1',
        sourceId: 'android_hall1_01',
        actualSha256: sha,
        actualSizeBytes: wav.length,
      }
    );
    assert.equal(res.valid, true, `source_kind=${kind} must be valid`);
    if (res.valid) {
      assert.equal(res.manifest.source_kind, kind.includes('android') ? 'android' : 'ios');
    }
  }
});

test('Step 11.2: lightweight POST/GET /api/hall/ingest/verify resolves hall by token without mutating registry or S3, enforces 401 and 429 Retry-After', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 50, maxWaitMs: 100 });
  const { db, hall1Token, hall2Token } = createFixtureDb();
  const s3 = new InMemoryHallS3Adapter();
  const logs: Array<{ type: string; module: string; message: string; details?: string }> = [];
  const srv = await startTestServer({ db, s3, logs });

  try {
    const initialSourcesCount = db.hallSources!.length;

    // 1. Валидный токен без hall_id -> сервер находит hall1 и отдаёт его имя и параметры
    const okRes = await fetch(`${srv.baseUrl}/api/hall/ingest/verify`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hall1Token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ source_id: 'android_hall1_01' }),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as any;
    assert.equal(okJson.valid, true);
    assert.equal(okJson.hall_id, 'hall1');
    assert.equal(okJson.hall_name, 'Зал 1');
    assert.equal(okJson.segment_seconds, 60);
    assert.equal(okJson.max_segment_mb, 50);
    assert.equal(okJson.source_status, 'will_auto_register');

    // Read-only: источник НЕ создан, в S3 ничего не записано
    assert.equal(db.hallSources!.length, initialSourcesCount);
    assert.equal(s3.objects.size, 0);

    // 2. Зал 2 (auto_register_sources=false) -> source_status=requires_admin_approval
    const ok2Res = await fetch(
      `${srv.baseUrl}/api/hall/ingest/verify?source_id=android_hall2_01`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${hall2Token}` },
      }
    );
    assert.equal(ok2Res.status, 200);
    const ok2Json = (await ok2Res.json()) as any;
    assert.equal(ok2Json.hall_id, 'hall2');
    assert.equal(ok2Json.source_status, 'requires_admin_approval');

    // 3. Неверный/отозванный токен -> 401, затем после 3 попыток -> 429 с Retry-After; токен не попадает в логи
    const badToken = 'htok_super_secret_invalid_value_999';
    const r1 = await fetch(`${srv.baseUrl}/api/hall/ingest/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${badToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(r1.status, 401);

    const r2 = await fetch(`${srv.baseUrl}/api/hall/ingest/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${badToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(r2.status, 401);

    const r3 = await fetch(`${srv.baseUrl}/api/hall/ingest/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${badToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(r3.status, 429);
    const retryAfter = Number(r3.headers.get('retry-after'));
    assert.ok(Number.isFinite(retryAfter) && retryAfter >= 15, `Expected Retry-After >= 15, got ${retryAfter}`);

    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes(badToken), false, 'Plain token must never appear in logs');
    assert.equal(serializedLogs.includes(hall1Token), false, 'Valid token must never appear in logs');
  } finally {
    await srv.close();
    configureHallSegmentPersistenceForTesting(null);
  }
});

test('Step 11.3: multipart wav+json upload validates honest manifest, quarantines mismatch, drains 30-min queue without duplicates, and preserves phone isolation', async () => {
  configureHallSegmentPersistenceForTesting({ debounceMs: 50, maxWaitMs: 100 });
  const { db, hall1Token, phoneCallSnapshot, megafonConfigSnapshot } = createFixtureDb();
  const s3 = new InMemoryHallS3Adapter();
  const logs: Array<{ type: string; module: string; message: string; details?: string }> = [];
  const srv = await startTestServer({ db, s3, logs });

  try {
    // 1. Честная пара WAV + JSON манифест (как шлёт Flutter-клиент)
    const wav1 = createValidMonoWavBuffer(1000, 7);
    const sha1 = createHash('sha256').update(wav1).digest('hex');
    const startedAt1 = '2026-12-21T10:00:00.000Z';
    const manifest1 = {
      schema_version: '1.0',
      hall_id: 'hall1',
      source_id: 'android_hall1_01',
      started_at: startedAt1,
      duration_sec: 60,
      sample_rate: 16000,
      channels: 1,
      format: 'wav',
      sha256: sha1,
      size_bytes: wav1.length,
      source_kind: 'android',
      normalized: false,
      client_meta: { device_model: 'Redmi 13C', audio_focus_policy: 'pause_with_clean_cut_and_heartbeat' },
      created_at: '2026-12-21T10:01:00.050Z',
    };

    const form1 = new FormData();
    form1.set('hall_id', 'hall1');
    form1.set('source_id', 'android_hall1_01');
    form1.set('source_name', 'Телефон Зал 1');
    form1.set('source_kind', 'android');
    form1.set('started_at', startedAt1);
    form1.set('duration_sec', '60');
    form1.set('sha256', sha1);
    form1.set('size_bytes', String(wav1.length));
    form1.set('audio', new Blob([wav1], { type: 'audio/wav' }), 'seg_100000_000.wav');
    form1.set(
      'manifest',
      new Blob([JSON.stringify(manifest1)], { type: 'application/json' }),
      'seg_100000_000.json'
    );

    const res1 = await fetch(`${srv.baseUrl}/api/hall/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hall1Token}` },
      body: form1,
    });
    assert.equal(res1.status, 202);
    const body1 = (await res1.json()) as any;
    assert.equal(body1.ok, true);
    assert.equal(body1.accepted, true);
    assert.equal(body1.stored_in_s3, true);
    assert.equal(body1.sha256, sha1);

    // Проверяем, что источник зарегистрировался с kind='android' и online через getHallSourceMonitorStatus
    const hall1 = db.halls!.find((h) => h.id === 'hall1')!;
    const src = db.hallSources!.find((s) => s.id === 'android_hall1_01')!;
    assert.ok(src);
    assert.equal(src.kind, 'android');
    const monitorSnap = getHallSourceMonitorStatus(hall1, src, new Date());
    assert.equal(monitorSnap.status, 'online');

    // 2. Расхождение sha256 в манифесте -> карантин _unsorted/ (manifest_sha256_mismatch)
    const wavBad = createValidMonoWavBuffer(1000, 99);
    const badManifest = {
      ...manifest1,
      started_at: '2026-12-21T10:01:00.000Z',
      sha256: '0'.repeat(64),
      size_bytes: wavBad.length,
    };
    const formBad = new FormData();
    formBad.set('hall_id', 'hall1');
    formBad.set('source_id', 'android_hall1_01');
    formBad.set('started_at', '2026-12-21T10:01:00.000Z');
    formBad.set('audio', new Blob([wavBad], { type: 'audio/wav' }), 'seg_100100_000.wav');
    formBad.set(
      'manifest',
      new Blob([JSON.stringify(badManifest)], { type: 'application/json' }),
      'seg_100100_000.json'
    );
    const resBad = await fetch(`${srv.baseUrl}/api/hall/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hall1Token}` },
      body: formBad,
    });
    assert.equal(resBad.status, 202);
    const bodyBad = (await resBad.json()) as any;
    assert.equal(bodyBad.quarantined, true);
    assert.equal(bodyBad.reason, 'manifest_sha256_mismatch');
    assert.ok(String(bodyBad.unsorted_key).includes('_unsorted/'));

    // 3. Эмуляция досылки 30-минутной офлайн-очереди (30 сегментов) + повторная отправка без дублей
    const baseMs = Date.parse('2026-12-21T11:00:00.000Z');
    const sentPayloads: Array<{ wav: Buffer; sha: string; startedAt: string }> = [];
    for (let i = 0; i < 30; i++) {
      const wav = createValidMonoWavBuffer(250, 10 + i);
      const sha = createHash('sha256').update(wav).digest('hex');
      const startedAt = new Date(baseMs + i * 60_000).toISOString();
      sentPayloads.push({ wav, sha, startedAt });

      const f = new FormData();
      f.set('hall_id', 'hall1');
      f.set('source_id', 'android_hall1_01');
      f.set('source_kind', 'android');
      f.set('started_at', startedAt);
      f.set('duration_sec', '60');
      f.set('sha256', sha);
      f.set('size_bytes', String(wav.length));
      f.set('audio', new Blob([wav], { type: 'audio/wav' }), `seg_11${String(i).padStart(2, '0')}00_000.wav`);

      const r = await fetch(`${srv.baseUrl}/api/hall/ingest`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${hall1Token}` },
        body: f,
      });
      assert.equal(r.status, 202);
      const b = (await r.json()) as any;
      assert.equal(b.accepted, true);
    }

    // Повторная отправка первого сегмента из очереди -> идемпотентный дубликат (200 duplicate=true, без дубля в S3)
    const s3CountBeforeDup = s3.objects.size;
    const replayForm = new FormData();
    replayForm.set('hall_id', 'hall1');
    replayForm.set('source_id', 'android_hall1_01');
    replayForm.set('source_kind', 'android');
    replayForm.set('started_at', sentPayloads[0].startedAt);
    replayForm.set('duration_sec', '60');
    replayForm.set('sha256', sentPayloads[0].sha);
    replayForm.set('size_bytes', String(sentPayloads[0].wav.length));
    replayForm.set('audio', new Blob([sentPayloads[0].wav], { type: 'audio/wav' }), 'seg_110000_000.wav');
    const replayRes = await fetch(`${srv.baseUrl}/api/hall/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hall1Token}` },
      body: replayForm,
    });
    assert.equal(replayRes.status, 200);
    const replayBody = (await replayRes.json()) as any;
    assert.equal(replayBody.duplicate, true);
    assert.equal(s3.objects.size, s3CountBeforeDup);

    // 4. Heartbeat-only во время паузы из-за звонка -> 200 heartbeat_ok
    const hbRes = await fetch(`${srv.baseUrl}/api/hall/ingest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hall1Token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        hall_id: 'hall1',
        source_id: 'android_hall1_01',
        source_kind: 'android',
        heartbeat_only: true,
        device_meta: { state: 'paused_audio_focus' },
      }),
    });
    assert.equal(hbRes.status, 200);
    const hbBody = (await hbRes.json()) as any;
    assert.equal(hbBody.status, 'heartbeat_ok');

    // 5. Изоляция телефонного модуля: db.calls и config.megafon не изменились ни на байт, ключей phone/ в S3 нет
    assert.equal(JSON.stringify(db.calls), phoneCallSnapshot);
    assert.equal(JSON.stringify((db.config as any).megafon), megafonConfigSnapshot);
    for (const key of s3.objects.keys()) {
      assert.equal(key.startsWith('phone/'), false, `Unexpected phone S3 key: ${key}`);
    }
  } finally {
    await srv.close();
    configureHallSegmentPersistenceForTesting(null);
  }
});

test('Step 11.4: static isolation audit of mobile/hall_client confirms zero S3 secrets, zero phone routes, and zero hardcoded tokens', () => {
  const mobileLibDir = path.resolve(process.cwd(), 'mobile/hall_client/lib');
  const androidManifestPath = path.resolve(
    process.cwd(),
    'mobile/hall_client/android/app/src/main/AndroidManifest.xml'
  );
  assert.equal(fs.existsSync(mobileLibDir), true, 'mobile/hall_client/lib must exist');
  assert.equal(fs.existsSync(androidManifestPath), true, 'AndroidManifest.xml must exist');

  const dartFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.dart')) dartFiles.push(full);
    }
  };
  walk(mobileLibDir);
  assert.ok(dartFiles.length >= 10, `Expected >= 10 Dart source files, found ${dartFiles.length}`);

  const forbiddenPatterns = [
    /\/api\/calls/i,
    /\/api\/megafon/i,
    /s3\.timeweb\.cloud/i,
    /S3_ACCESS_KEY|S3_SECRET_KEY|AWS_SECRET/i,
    /htok_[A-Za-z0-9_-]{16,}/,
  ];

  for (const filePath of dartFiles) {
    const content = fs.readFileSync(filePath, 'utf-8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(content),
        false,
        `Forbidden pattern ${pattern} matched in ${path.relative(process.cwd(), filePath)}`
      );
    }
  }

  // Проверяем, что в AndroidManifest отключены бэкапы и прописаны FOREGROUND_SERVICE_MICROPHONE + BOOT_COMPLETED
  const manifestXml = fs.readFileSync(androidManifestPath, 'utf-8');
  assert.ok(manifestXml.includes('android:allowBackup="false"'));
  assert.ok(manifestXml.includes('FOREGROUND_SERVICE_MICROPHONE'));
  assert.ok(manifestXml.includes('RECEIVE_BOOT_COMPLETED'));
  assert.ok(manifestXml.includes('BootCompletedReceiver'));
});
