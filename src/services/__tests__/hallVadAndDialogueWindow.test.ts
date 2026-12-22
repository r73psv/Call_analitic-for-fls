/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { CallRecord, HallRecord, LogEntry } from '../../types.js';
import { createAdminHallRouter } from '../../routes/adminHall.js';
import {
  HallIngestRateLimiter,
  processHallIngestRequest,
  verifyHallIngestTokenRequest,
} from '../hallIngestService.js';
import { ensureHallRegistryInitialized, issueNewHallIngestToken } from '../hallRegistry.js';
import { runHallInboxPollCycle, type HallS3InboxAdapter } from '../hallInboxPoller.js';
import {
  buildCanonicalPcm16Wav,
  extractPcmFromWavBuffer,
  stitchNormalizedMono16kWavBuffers,
} from '../hallDialogueWindowStitcher.js';
import { computeAudioSha256 } from '../hallAudioIngestion.js';
import { buildHallContractSegmentKeys, buildHallSegmentManifest } from '../hallInboxContract.js';

function createToneMono16kWav(durationSec: number, freqHz = 440, amplitude = 0.25): Buffer {
  const sampleRate = 16000;
  const totalSamples = Math.round(sampleRate * durationSec);
  const pcm = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767);
    pcm.writeInt16LE(sample, i * 2);
  }
  return buildCanonicalPcm16Wav(pcm, sampleRate, 1);
}

class InMemoryHallS3Adapter implements HallS3InboxAdapter {
  bucket = 'test-hall-bucket';
  keyPrefix = 'lik28/data/';
  objects = new Map<string, { buffer: Buffer; contentType?: string; metadata?: Record<string, string>; encrypted?: boolean }>();

  async listObjects(prefix: string) {
    const out: Array<{ key: string; size: number; lastModified: string }> = [];
    for (const [key, val] of this.objects.entries()) {
      if (key.startsWith(prefix)) {
        out.push({ key, size: val.buffer.length, lastModified: new Date().toISOString() });
      }
    }
    return out;
  }

  async getObject(key: string) {
    const found = this.objects.get(key);
    if (!found) throw new Error(`S3 NotFound: ${key}`);
    return { buffer: found.buffer, contentType: found.contentType, metadata: found.metadata };
  }

  async copyObject(sourceKey: string, destKey: string) {
    const found = this.objects.get(sourceKey);
    if (!found) throw new Error(`S3 copy NotFound: ${sourceKey}`);
    this.objects.set(destKey, { ...found, buffer: Buffer.from(found.buffer) });
  }

  async putObject(destKey: string, body: Buffer, options?: { contentType?: string; metadata?: Record<string, string> }) {
    this.objects.set(destKey, {
      buffer: Buffer.from(body),
      contentType: options?.contentType,
      metadata: options?.metadata,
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
      contentType: meta.mimeType,
      metadata: meta.metadata,
      encrypted: true,
    });
  }

  async deleteObject(key: string) {
    this.objects.delete(key);
  }
}

async function putContractSegmentPair(
  s3: InMemoryHallS3Adapter,
  params: { hallId: string; sourceId: string; startedAtIso: string; wavBuffer: Buffer; durationSec: number }
) {
  const keys = buildHallContractSegmentKeys({
    hallId: params.hallId,
    sourceId: params.sourceId,
    startedAt: params.startedAtIso,
  });
  const sha256 = computeAudioSha256(params.wavBuffer);
  const manifest = buildHallSegmentManifest({
    hallId: params.hallId,
    sourceId: params.sourceId,
    startedAt: params.startedAtIso,
    durationSec: params.durationSec,
    sampleRate: 16000,
    channels: 1,
    sha256,
    sizeBytes: params.wavBuffer.length,
    sourceKind: 'android',
    normalized: false,
  });
  await s3.putObject(keys.audioKey, params.wavBuffer, { contentType: 'audio/wav' });
  await s3.putObject(keys.manifestKey, Buffer.from(JSON.stringify(manifest), 'utf8'), {
    contentType: 'application/json',
  });
  return { keys, sha256 };
}

test('Admin Hall Settings API валидирует и сохраняет пороги VAD и параметры склейки окон + отдаёт их клиенту', async () => {
  const store: any = {
    calls: [],
    logs: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: {},
      vk: {},
      yclients: {},
    },
  };
  ensureHallRegistryInitialized(store);
  const hall1: HallRecord = store.halls.find((h: HallRecord) => h.id === 'hall1');
  const issued = issueNewHallIngestToken(hall1);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const role = req.headers['x-user-role'];
    if (typeof role === 'string' && role) {
      (req as any).user = { id: 'test-admin', username: 'test-admin', role };
    }
    next();
  });
  app.use(
    '/api/admin',
    createAdminHallRouter({
      readStore: async () => store,
      writeStore: async () => {},
      logAccess: async () => {},
    })
  );

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Значения по умолчанию (повышенная чувствительность к тихой речи и анти-дробление)
    const getRes = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      headers: { 'x-user-role': 'admin' },
    });
    assert.equal(getRes.status, 200);
    const initialBody: any = await getRes.json();
    assert.equal(initialBody.settings.hallVadEnabled, true);
    assert.equal(initialBody.settings.hallVadMinRms, 0.008);
    assert.equal(initialBody.settings.hallVadAdaptiveMarginDb, 6);
    assert.equal(initialBody.settings.hallVadSilenceStopSec, 8);
    assert.equal(initialBody.settings.hallVadPreRollMs, 1500);
    assert.equal(initialBody.settings.hallVadMaxSegmentSec, 60);
    assert.equal(initialBody.settings.hallVadMinSegmentSec, 6);
    assert.equal(initialBody.settings.hallDialogueWindowEnabled, true);
    assert.equal(initialBody.settings.hallDialogueWindowMaxMin, 10);
    assert.equal(initialBody.settings.hallDialogueWindowMaxChars, 12000);
    assert.equal(initialBody.settings.hallDialogueGapSplitSec, 120);
    assert.equal(initialBody.settings.hallDialogueMinWindowSec, 10);

    // 2. Отклонение невалидных границ (400)
    const badRes = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      method: 'PATCH',
      headers: { 'x-user-role': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ hallVadSilenceStopSec: 999 }),
    });
    assert.equal(badRes.status, 400);

    const badWindowRes = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      method: 'PATCH',
      headers: { 'x-user-role': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ hallDialogueWindowMaxMin: 1 }),
    });
    assert.equal(badWindowRes.status, 400);

    const badGapRes = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      method: 'PATCH',
      headers: { 'x-user-role': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ hallDialogueGapSplitSec: 30 }),
    });
    assert.equal(badGapRes.status, 400);

    const badMinSegRes = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      method: 'PATCH',
      headers: { 'x-user-role': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ hallVadMinSegmentSec: 50 }),
    });
    assert.equal(badMinSegRes.status, 400);

    const badMinWinRes = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      method: 'PATCH',
      headers: { 'x-user-role': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ hallDialogueMinWindowSec: 120 }),
    });
    assert.equal(badMinWinRes.status, 400);

    // 3. Успешное обновление параметров VAD и диалоговых окон
    const patchRes = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      method: 'PATCH',
      headers: { 'x-user-role': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hallVadEnabled: true,
        hallVadMinRms: 0.012,
        hallVadAdaptiveMarginDb: 7.5,
        hallVadSilenceStopSec: 9,
        hallVadPreRollMs: 1800,
        hallVadMaxSegmentSec: 55,
        hallVadMinSegmentSec: 7,
        hallDialogueWindowEnabled: true,
        hallDialogueWindowMaxMin: 12,
        hallDialogueWindowMaxChars: 15000,
        hallDialogueGapSplitSec: 150,
        hallDialogueMinWindowSec: 12,
      }),
    });
    assert.equal(patchRes.status, 200);
    const updated: any = await patchRes.json();
    assert.equal(updated.settings.hallVadMinRms, 0.012);
    assert.equal(updated.settings.hallVadAdaptiveMarginDb, 7.5);
    assert.equal(updated.settings.hallVadSilenceStopSec, 9);
    assert.equal(updated.settings.hallVadPreRollMs, 1800);
    assert.equal(updated.settings.hallVadMaxSegmentSec, 55);
    assert.equal(updated.settings.hallVadMinSegmentSec, 7);
    assert.equal(updated.settings.hallDialogueWindowMaxMin, 12);
    assert.equal(updated.settings.hallDialogueWindowMaxChars, 15000);
    assert.equal(updated.settings.hallDialogueGapSplitSec, 150);
    assert.equal(updated.settings.hallDialogueMinWindowSec, 12);

    // 4. Клиент получает актуальные vad_settings через /api/hall/ingest/verify и heartbeat_only
    const rateLimiter = new HallIngestRateLimiter();
    const verifyRes = verifyHallIngestTokenRequest({
      db: store,
      ip: '127.0.0.1',
      token: issued.plainToken,
      hallId: 'hall1',
      sourceId: 'android_hall1_01',
      rateLimiter,
    });
    assert.equal(verifyRes.httpStatus, 200);
    assert.deepEqual(verifyRes.body.vad_settings, {
      enabled: true,
      min_rms: 0.012,
      adaptive_margin_db: 7.5,
      silence_stop_sec: 9,
      pre_roll_ms: 1800,
      max_segment_sec: 55,
      min_segment_sec: 7,
      merge_gap_sec: 18,
    });
    assert.deepEqual(verifyRes.body.dialogue_window_settings, {
      enabled: true,
      max_window_min: 12,
      max_window_chars: 15000,
      gap_split_sec: 150,
      min_window_sec: 12,
    });
    assert.equal(verifyRes.body.segment_seconds, 55);
    assert.equal(typeof verifyRes.body.server_time_utc, 'string');
    assert.ok(Number.isFinite(Date.parse(String(verifyRes.body.server_time_utc))));

    const hbRes = await processHallIngestRequest({
      db: store,
      ip: '127.0.0.1',
      hallId: 'hall1',
      sourceId: 'android_hall1_01',
      token: issued.plainToken,
      heartbeatOnly: true,
      rateLimiter,
    });
    assert.equal(hbRes.httpStatus, 200);
    assert.deepEqual(hbRes.body.vad_settings, verifyRes.body.vad_settings);
    assert.deepEqual(
      hbRes.body.dialogue_window_settings,
      verifyRes.body.dialogue_window_settings
    );
    assert.equal(typeof hbRes.body.server_time_utc, 'string');
    assert.ok(Number.isFinite(Date.parse(String(hbRes.body.server_time_utc))));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('stitchNormalizedMono16kWavBuffers склеивает сегменты в хронологическом порядке с ограниченной паузой', () => {
  const seg1 = createToneMono16kWav(2, 300);
  const seg2 = createToneMono16kWav(3, 500);
  const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);

  // Передаём в обратном порядке, чтобы проверить сортировку
  const stitched = stitchNormalizedMono16kWavBuffers([
    {
      startedAtIso: new Date(t0 + 12_000).toISOString(), // разрыв 10 с > 1.5 с -> вставка ограничена 1.5 с
      endedAtIso: new Date(t0 + 15_000).toISOString(),
      wavBuffer: seg2,
    },
    {
      startedAtIso: new Date(t0).toISOString(),
      endedAtIso: new Date(t0 + 2_000).toISOString(),
      wavBuffer: seg1,
    },
  ]);

  assert.equal(stitched.segmentCount, 2);
  assert.equal(stitched.sampleRate, 16000);
  assert.equal(stitched.channels, 1);
  assert.equal(stitched.insertedSilenceSec, 1.5);
  assert.ok(Math.abs(stitched.durationSec - 6.5) < 0.01);

  const parsed = extractPcmFromWavBuffer(stitched.wavBuffer);
  assert.ok(parsed);
  assert.equal(parsed!.sampleRate, 16000);
  assert.equal(parsed!.channels, 1);
  assert.equal(parsed!.bitsPerSample, 16);
  assert.ok(Math.abs(parsed!.durationSec - 6.5) < 0.01);
});

test('Склейка диалоговых окон перед ASR: 2 диалога с разрывом по тишине, 152-ФЗ архив каждого сегмента сохранён', async () => {
  const s3 = new InMemoryHallS3Adapter();
  const db: any = {
    calls: [] as CallRecord[],
    logs: [] as LogEntry[],
    config: {
      hallDialogueWindowEnabled: true,
      hallDialogueWindowMaxMin: 10,
      hallDialogueWindowMaxChars: 12000,
      hallDialogueGapSplitSec: 120,
      hallDialogueMinWindowSec: 10,
    },
  };
  ensureHallRegistryInitialized(db);

  const baseMs = Date.UTC(2026, 11, 22, 9, 0, 0);

  // Диалог 1: 3 речевых сегмента с паузами 15 с (< 120 с) — должны склеиться в 1 окно (15 с речи >= 10 с)!
  await putContractSegmentPair(s3, {
    hallId: 'hall1',
    sourceId: 'android_hall1_01',
    startedAtIso: new Date(baseMs).toISOString(),
    wavBuffer: createToneMono16kWav(4, 320),
    durationSec: 4,
  });
  await putContractSegmentPair(s3, {
    hallId: 'hall1',
    sourceId: 'android_hall1_01',
    startedAtIso: new Date(baseMs + 19_000).toISOString(), // gap 15 s
    wavBuffer: createToneMono16kWav(5, 420),
    durationSec: 5,
  });
  await putContractSegmentPair(s3, {
    hallId: 'hall1',
    sourceId: 'android_hall1_01',
    startedAtIso: new Date(baseMs + 39_000).toISOString(), // gap 15 s
    wavBuffer: createToneMono16kWav(6, 520),
    durationSec: 6,
  });

  // Большая пауза тишины: +200 с (> 120 с) -> Диалог 2 (2 речевых сегмента: 6 с + 5 с = 11 с >= 10 с)
  await putContractSegmentPair(s3, {
    hallId: 'hall1',
    sourceId: 'android_hall1_01',
    startedAtIso: new Date(baseMs + 245_000).toISOString(),
    wavBuffer: createToneMono16kWav(6, 620),
    durationSec: 6,
  });
  await putContractSegmentPair(s3, {
    hallId: 'hall1',
    sourceId: 'android_hall1_01',
    startedAtIso: new Date(baseMs + 262_000).toISOString(), // gap 11 s
    wavBuffer: createToneMono16kWav(5, 720),
    durationSec: 5,
  });

  const asrTriggeredCalls: string[] = [];
  const archivedKeysByCall = new Map<string, string>();
  const ingestedWindows: Array<{
    callId: string;
    segmentCount: number;
    archiveKeys: string[];
    durationSec: number;
  }> = [];
  let seq = 1;

  const makePollerDeps = (nowDate: Date) => ({
    createS3Adapter: () => s3,
    getDb: () => db,
    getExistingCalls: () => db.calls,
    getInboxPrefix: () => 'hall-inbox/',
    enableDialogueWindowStitching: true,
    now: () => nowDate,
    normalizeContractAudio: (buffer: Buffer) => {
      const parsed = extractPcmFromWavBuffer(buffer);
      const durationSec = parsed?.durationSec ?? 1;
      const sha256 = computeAudioSha256(buffer);
      return {
        normalizedBuffer: buffer,
        durationSec,
        sourceDurationSec: durationSec,
        sampleRate: 16000,
        sourceSampleRate: 16000,
        channels: 1,
        sourceChannels: 1,
        sizeBytes: buffer.length,
        sha256,
        sourceSha256: sha256,
        loudnormFilter: 'mock',
        silenceTrimmed: false as const,
        ffmpegArgs: [],
        tempDirCleaned: true,
      };
    },
    appendLog: () => {},
    ingestValidatedFile: async (p: any) => {
      const callId = `hall-window-${seq++}`;
      ingestedWindows.push({
        callId,
        segmentCount: p.dialogueWindowMeta?.segmentCount ?? 1,
        archiveKeys: p.dialogueWindowMeta?.archiveKeys ?? [],
        durationSec: p.validation.durationSeconds,
      });
      db.calls.push({
        call_id: callId,
        timestamp: p.startedAt || nowDate.toISOString(),
        duration_seconds: Math.round(p.validation.durationSeconds),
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
        device_id: p.deviceId,
        hall_source: p.hallSource,
        audio_sha256: p.validation.sha256,
        hall_dialogue_window_id: p.dialogueWindowMeta?.windowId,
        hall_stitched_segment_ids: p.dialogueWindowMeta?.segmentIds,
        hall_stitched_segment_count: p.dialogueWindowMeta?.segmentCount,
        hall_stitched_archive_keys: p.dialogueWindowMeta?.archiveKeys,
        hall_window_ended_at: p.dialogueWindowMeta?.windowEndedAt,
      });
      return { callId, startedAt: p.startedAt, requiresConfirmation: false };
    },
    setArchiveKey: (callId: string, archiveKey: string) => {
      archivedKeysByCall.set(callId, archiveKey);
    },
    triggerPipeline: (callId: string) => {
      asrTriggeredCalls.push(callId);
    },
  });

  // Цикл 1: момент времени +270 с (всего 7 с после окончания Диалога 2 -> Диалог 1 закрывается по разрыву 200 с,
  // а Диалог 2 ещё открыт и ждёт продолжения речи!)
  const poll1 = await runHallInboxPollCycle(makePollerDeps(new Date(baseMs + 270_000)));
  assert.equal(poll1.failedCount, 0);
  assert.equal(poll1.contractProcessedCount, 5); // все 5 сегментов приняты, нормализованы и заархивированы
  assert.equal(poll1.dialogueWindowsFlushedCount, 1); // только Диалог 1 ушёл в ASR
  assert.equal(asrTriggeredCalls.length, 1);
  assert.equal(ingestedWindows[0].segmentCount, 3);
  assert.equal(ingestedWindows[0].archiveKeys.length, 3);
  assert.equal(db.hallPendingDialogueWindows.length, 1); // Диалог 2 ждёт тишину >= 90 с

  // Все 5 оригиналов сегментов УЖЕ зашифрованы и лежат в S3-архиве (152-ФЗ), инбокс чист!
  const encryptedArchiveKeys = Array.from(s3.objects.entries())
    .filter(([k, v]) => k.includes('/hall-archive/') && k.endsWith('.enc') && v.encrypted === true)
    .map(([k]) => k);
  assert.equal(encryptedArchiveKeys.length, 5);

  const inboxLeftovers = (await s3.listObjects('hall-inbox/')).filter(
    (o) => !o.key.startsWith('hall-inbox/processing/')
  );
  assert.equal(inboxLeftovers.length, 0);

  // Цикл 2: инбокс ПУСТОЙ, но прошло +130 с тишины после Диалога 2 (>= 120 с) -> Диалог 2 склеивается и уходит в ASR!
  const poll2 = await runHallInboxPollCycle(makePollerDeps(new Date(baseMs + 400_000)));
  assert.equal(poll2.failedCount, 0);
  assert.equal(poll2.dialogueWindowsFlushedCount, 1);
  assert.equal(asrTriggeredCalls.length, 2); // Итого 2 вызова ASR вместо 5!
  assert.equal(ingestedWindows[1].segmentCount, 2);
  assert.equal(ingestedWindows[1].archiveKeys.length, 2);
  assert.equal(db.hallPendingDialogueWindows.length, 0);

  // Проверяем связность hallSegments -> call_id
  const processedSegs = db.hallSegments.filter((s: any) => s.status === 'processed');
  assert.equal(processedSegs.length, 5);
  assert.equal(
    processedSegs.filter((s: any) => s.call_id === ingestedWindows[0].callId).length,
    3
  );
  assert.equal(
    processedSegs.filter((s: any) => s.call_id === ingestedWindows[1].callId).length,
    2
  );
  assert.equal(archivedKeysByCall.size, 2);
});

test('Анти-дробление тихого разговора и отсев изолированных <10 с окон без вызовов ASR/GigaChat', async () => {
  const s3 = new InMemoryHallS3Adapter();
  const db: any = {
    calls: [] as CallRecord[],
    logs: [] as LogEntry[],
    config: {
      hallDialogueWindowEnabled: true,
      hallDialogueWindowMaxMin: 10,
      hallDialogueWindowMaxChars: 12000,
      hallDialogueGapSplitSec: 120,
      hallDialogueMinWindowSec: 10,
    },
  };
  ensureHallRegistryInitialized(db);

  const baseMs = Date.UTC(2026, 11, 22, 11, 0, 0);

  // Сценарий A: спокойный разговор из 3 коротких сегментов (4 с + 4 с + 5 с = 13 с) с паузами 45 с (< 120 с)
  // — паузы 45 с НЕ рвут окно, всё склеивается в ОДНУ запись в админке!
  await putContractSegmentPair(s3, {
    hallId: 'hall1',
    sourceId: 'android_hall1_01',
    startedAtIso: new Date(baseMs).toISOString(),
    wavBuffer: createToneMono16kWav(4, 300),
    durationSec: 4,
  });
  await putContractSegmentPair(s3, {
    hallId: 'hall1',
    sourceId: 'android_hall1_01',
    startedAtIso: new Date(baseMs + 49_000).toISOString(), // gap 45 s (< 120 s)
    wavBuffer: createToneMono16kWav(4, 360),
    durationSec: 4,
  });
  await putContractSegmentPair(s3, {
    hallId: 'hall1',
    sourceId: 'android_hall1_01',
    startedAtIso: new Date(baseMs + 98_000).toISOString(), // gap 45 s (< 120 s)
    wavBuffer: createToneMono16kWav(5, 420),
    durationSec: 5,
  });

  // Сценарий B: через 200 с тишины (>= 120 с) одиночный короткий всплеск 3 с без соседей
  // — должен остаться в 152-ФЗ S3-архиве, получить статус skipped_short и НЕ вызывать ASR/GigaChat!
  await putContractSegmentPair(s3, {
    hallId: 'hall1',
    sourceId: 'android_hall1_01',
    startedAtIso: new Date(baseMs + 303_000).toISOString(), // gap 200 s
    wavBuffer: createToneMono16kWav(3, 500),
    durationSec: 3,
  });

  const asrTriggeredCalls: string[] = [];
  const ingestedWindows: Array<{ callId: string; segmentCount: number }> = [];
  let seq = 1;

  const makeDeps = (nowDate: Date) => ({
    createS3Adapter: () => s3,
    getDb: () => db,
    getExistingCalls: () => db.calls,
    getInboxPrefix: () => 'hall-inbox/',
    enableDialogueWindowStitching: true,
    now: () => nowDate,
    normalizeContractAudio: (buffer: Buffer) => {
      const parsed = extractPcmFromWavBuffer(buffer);
      const durationSec = parsed?.durationSec ?? 1;
      const sha256 = computeAudioSha256(buffer);
      return {
        normalizedBuffer: buffer,
        durationSec,
        sourceDurationSec: durationSec,
        sampleRate: 16000,
        sourceSampleRate: 16000,
        channels: 1,
        sourceChannels: 1,
        sizeBytes: buffer.length,
        sha256,
        sourceSha256: sha256,
        loudnormFilter: 'mock',
        silenceTrimmed: false as const,
        ffmpegArgs: [],
        tempDirCleaned: true,
      };
    },
    appendLog: () => {},
    ingestValidatedFile: async (p: any) => {
      const callId = `hall-calm-${seq++}`;
      ingestedWindows.push({
        callId,
        segmentCount: p.dialogueWindowMeta?.segmentCount ?? 1,
      });
      db.calls.push({
        call_id: callId,
        timestamp: p.startedAt || nowDate.toISOString(),
        duration_seconds: Math.round(p.validation.durationSeconds),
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
        device_id: p.deviceId,
        hall_source: p.hallSource,
        audio_sha256: p.validation.sha256,
      });
      return { callId, startedAt: p.startedAt, requiresConfirmation: false };
    },
    setArchiveKey: () => {},
    triggerPipeline: (callId: string) => {
      asrTriggeredCalls.push(callId);
    },
  });

  // Цикл 1 (+310 с): Диалог A (3 сегмента, 13 с) закрывается по разрыву 200 с -> 1 вызов ASR!
  // Короткий всплеск B (3 с) пока удерживается в окне (ждёт возможных соседей в пределах 120 с).
  const poll1 = await runHallInboxPollCycle(makeDeps(new Date(baseMs + 310_000)));
  assert.equal(poll1.failedCount, 0);
  assert.equal(poll1.contractProcessedCount, 4);
  assert.equal(poll1.dialogueWindowsFlushedCount, 1);
  assert.equal(poll1.dialogueShortWindowsSkippedCount, 0);
  assert.equal(asrTriggeredCalls.length, 1);
  assert.equal(ingestedWindows.length, 1);
  assert.equal(ingestedWindows[0].segmentCount, 3);
  assert.equal(db.hallPendingDialogueWindows.length, 1);

  // Цикл 2 (+440 с, > 120 с после всплеска B): соседей не появилось -> окно B (< 10 с) отсеивается без ASR/GigaChat!
  const poll2 = await runHallInboxPollCycle(makeDeps(new Date(baseMs + 440_000)));
  assert.equal(poll2.failedCount, 0);
  assert.equal(poll2.dialogueWindowsFlushedCount, 0);
  assert.equal(poll2.dialogueShortWindowsSkippedCount, 1);
  assert.equal(asrTriggeredCalls.length, 1); // Ни одного лишнего вызова ASR/GigaChat!
  assert.equal(db.hallPendingDialogueWindows.length, 0);

  // Статусы сегментов: 3 сегмента разговора -> processed, 1 изолированный короткий -> skipped_short
  const processedSegs = db.hallSegments.filter((s: any) => s.status === 'processed');
  const skippedSegs = db.hallSegments.filter((s: any) => s.status === 'skipped_short');
  assert.equal(processedSegs.length, 3);
  assert.equal(skippedSegs.length, 1);
  assert.equal(skippedSegs[0].call_id, null);

  // Все 4 оригинала (включая отсеянный короткий) сохранены в зашифрованном S3-архиве (152-ФЗ)
  const encryptedArchiveKeys = Array.from(s3.objects.entries())
    .filter(([k, v]) => k.includes('/hall-archive/') && k.endsWith('.enc') && v.encrypted === true)
    .map(([k]) => k);
  assert.equal(encryptedArchiveKeys.length, 4);

  // Временный processing-файл короткого окна подчищен
  const skippedOutcome = poll2.outcomes.find((o) => o.status === 'dialogue_window_skipped_short');
  assert.ok(skippedOutcome?.processingKey);
  assert.equal(s3.objects.has(skippedOutcome!.processingKey!), false);
});
