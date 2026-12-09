/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  HALL_DEFAULT_PAIR_WAIT_MINUTES,
  HALL_MISSING_PAIR_NOTE,
  getHallRuntimeLimits,
  getHallSourceLabel,
  normalizeHallSource,
  parsePcRecorderFilename,
  parseStartedAtFromFilename,
  validateHallAudioFile,
} from '../hallAudioIngestion.js';
import {
  alignHallPairUtterancesByControlMarker,
  transcribeHallPcPairWithPipeline,
} from '../hallAudioPipeline.js';
import {
  ingestHallFileWithPairing,
  releaseExpiredWaitingHallPairs,
  setHallTrackArchiveKey,
} from '../../routes/hall.js';
import { runHallInboxPollCycle, type HallS3InboxAdapter } from '../hallInboxPoller.js';
import { createHallSequentialPipelineQueue } from '../hallPipelineQueue.js';
import { runCleanup } from '../../store/cleanup.js';
import { CallRecord, LogEntry } from '../../types.js';

function createSyntheticPcmWav(options: {
  durationSec: number;
  channels?: number;
  sampleRate?: number;
  seedByte?: number;
}): Buffer {
  const channels = options.channels ?? 1;
  const sampleRate = options.sampleRate ?? 16000;
  const bitsPerSample = 16;
  const numSamples = Math.max(1, Math.round(options.durationSec * sampleRate));
  const dataSize = numSamples * channels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  const seed = options.seedByte ?? 17;
  for (let i = 0; i < dataSize; i += 2) {
    buf.writeInt16LE(((i + seed * 31) % 2000) - 1000, 44 + i);
  }
  return buf;
}

test('PC-recorder filename parsing uses SALON_TIMEZONE (Europe/Samara UTC+4) and maps rx1/rx2 to pc-rx1/pc-rx2', () => {
  const rx1 = parsePcRecorderFilename('seg_20261207_0915_rx1.wav', 'Europe/Samara');
  assert.equal(rx1.matched, true);
  assert.equal(rx1.rxChannel, 'rx1');
  assert.equal(rx1.deviceId, 'pc-rx1');
  assert.equal(rx1.role, 'Менеджер');
  assert.equal(rx1.roleSource, 'device');
  assert.equal(rx1.pairKey, '20261207_0915');
  assert.equal(rx1.startedAt, '2026-12-07T05:15:00.000Z');
  assert.equal(rx1.startedAtLocal, '2026-12-07T09:15:00+04:00');
  assert.equal(rx1.startedAtOffset, '+04:00');

  const rx2 = parseStartedAtFromFilename('seg_20261207_0915_rx2.mp3', 'Europe/Samara');
  assert.equal(rx2.parsed, true);
  assert.equal(rx2.startedAt, '2026-12-07T05:15:00.000Z');
  assert.equal(rx2.pcRecorder?.matched, true);
  assert.equal(rx2.pcRecorder?.deviceId, 'pc-rx2');
  assert.equal(rx2.pcRecorder?.role, 'Гость');
  assert.equal(rx2.pcRecorder?.pairKey, '20261207_0915');

  // Regression: existing REC_YYYYMMDD_HHMMSS.wav remains identical
  const legacy = parseStartedAtFromFilename('REC_20261207_091530.wav', 'Europe/Samara');
  assert.equal(legacy.parsed, true);
  assert.equal(legacy.startedAt, '2026-12-07T05:15:30.000Z');
  assert.equal(legacy.pcRecorder, undefined);

  assert.equal(normalizeHallSource('pc_recorder'), 'pc_recorder');
  assert.equal(normalizeHallSource('pc'), 'pc_recorder');
  assert.equal(getHallSourceLabel('pc_recorder'), 'ПК-рекордер');
  assert.equal(getHallRuntimeLimits().pairWaitMinutes, HALL_DEFAULT_PAIR_WAIT_MINUTES);
});

test('PC-recorder S3 inbox pairing groups rx1 + rx2 with same minute into one CallRecord and preserves SHA-256 dedup & encryption', async () => {
  const rx1Buf = createSyntheticPcmWav({ durationSec: 25, seedByte: 11 });
  const rx2Buf = createSyntheticPcmWav({ durationSec: 28, seedByte: 29 });

  const s3Store = new Map<string, { buffer: Buffer; contentType?: string; metadata?: Record<string, string> }>();
  s3Store.set('hall-inbox/seg_20261207_0915_rx1.wav', { buffer: rx1Buf, contentType: 'audio/wav', metadata: {} });
  s3Store.set('hall-inbox/seg_20261207_0915_rx2.wav', { buffer: rx2Buf, contentType: 'audio/wav', metadata: {} });

  const encryptedKeys: string[] = [];
  const adapter: HallS3InboxAdapter = {
    bucket: 'test-bucket',
    keyPrefix: 'salon/',
    async listObjects(prefix) {
      return Array.from(s3Store.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, val]) => ({ key, size: val.buffer.length }));
    },
    async getObject(key) {
      const obj = s3Store.get(key);
      if (!obj) throw new Error(`Not found: ${key}`);
      return obj;
    },
    async copyObject(src, dest) {
      const obj = s3Store.get(src);
      if (!obj) throw new Error(`Not found: ${src}`);
      s3Store.set(dest, { ...obj });
    },
    async putEncryptedObject(destKey, buf, meta) {
      encryptedKeys.push(destKey);
      s3Store.set(destKey, { buffer: buf, contentType: 'application/octet-stream', metadata: meta.metadata });
    },
    async deleteObject(key) {
      s3Store.delete(key);
    },
  };

  const db: { calls: CallRecord[] } = { calls: [] };
  const cachedIds: string[] = [];
  const enqueuedIds: string[] = [];
  const logs: Array<{ type: LogEntry['type']; msg: string }> = [];
  const consentsRegistered: string[] = [];

  const queue = createHallSequentialPipelineQueue(async (callId) => {
    enqueuedIds.push(callId);
  });

  const pollRes = await runHallInboxPollCycle({
    createS3Adapter: () => adapter,
    getExistingCalls: () => db.calls,
    getSalonTimeZone: () => 'Europe/Samara',
    appendLog: (type, _mod, msg) => logs.push({ type, msg }),
    ingestValidatedFile: async (params) => {
      const res = ingestHallFileWithPairing({
        readDb: () => db,
        writeDb: () => {},
        saveAudioToCache: (_b, _m, cid) => {
          if (cid) cachedIds.push(cid);
        },
        buffer: params.buffer,
        filename: params.filename,
        mimeType: params.mimeType,
        validation: params.validation,
        hallSource: params.hallSource,
        hallId: params.hallId,
        deviceId: params.deviceId,
        startedAt: params.startedAt,
        startedAtLocal: params.startedAtLocal,
        startedAtTimezone: params.startedAtTimezone,
        startedAtOffset: params.startedAtOffset,
        startedAtParseStatus: params.startedAtParsed ? 'parsed' : 'manual_required',
        ingestionChannel: 's3_inbox',
        salonId: 'salon-ulyanovsk',
        salonTimeZone: 'Europe/Samara',
        sourceS3Key: params.sourceS3Key,
        onHallConsent: (call) => {
          consentsRegistered.push(`${call.call_id}:${call.consent_method}`);
        },
      });
      return {
        callId: res.record.call_id,
        startedAt: res.record.started_at,
        requiresConfirmation: Boolean(res.record.requires_confirmation),
        waitingForPair: res.waitingForPair,
        paired: res.paired,
        rxChannel: res.rxChannel,
      };
    },
    setArchiveKey: (callId, archiveS3Key, encrypted, rxChannel) => {
      setHallTrackArchiveKey({
        readDb: () => db,
        writeDb: () => {},
        callId,
        archiveS3Key,
        encrypted,
        rxChannel,
      });
    },
    pipelineQueue: queue,
  });

  await queue.waitForIdle();

  assert.equal(pollRes.scannedCount, 2);
  assert.equal(pollRes.waitingPairCount, 1);
  assert.equal(pollRes.processedCount, 1);
  assert.equal(db.calls.length, 1, 'rx1 and rx2 with same minute must form ONE logical CallRecord');

  const call = db.calls[0];
  assert.equal(call.hall_source, 'pc_recorder');
  assert.equal(call.role_source, 'device');
  assert.equal(call.hall_pair_status, 'paired');
  assert.equal(call.device_id, 'pc-rx1+pc-rx2');
  assert.equal(call.consent_status, 'active');
  assert.equal(call.consent_method, 'hall_signage');
  assert.equal(consentsRegistered.length, 1);
  assert.ok(consentsRegistered[0].endsWith(':hall_signage'));
  assert.equal(enqueuedIds.length, 1, 'Pipeline must be triggered ONCE after pair completes');
  assert.equal(enqueuedIds[0], call.call_id);
  assert.equal(encryptedKeys.length, 2, 'Both rx1 and rx2 originals must be encrypted as .enc in S3');
  assert.ok(call.hall_pair_tracks?.rx1?.archiveS3Key?.endsWith('.enc'));
  assert.ok(call.hall_pair_tracks?.rx2?.archiveS3Key?.endsWith('.enc'));
  assert.ok(cachedIds.includes(`${call.call_id}__rx1`));
  assert.ok(cachedIds.includes(`${call.call_id}__rx2`));

  // SHA-256 deduplication must reject re-upload of EITHER rx1 or rx2
  const dupRx1 = validateHallAudioFile({
    buffer: rx1Buf,
    filename: 'seg_20261207_0915_rx1.wav',
    existingCalls: db.calls,
  });
  const dupRx2 = validateHallAudioFile({
    buffer: rx2Buf,
    filename: 'seg_20261207_0915_rx2.wav',
    existingCalls: db.calls,
  });
  assert.equal(dupRx1.valid, false);
  assert.equal(dupRx1.errorCode, 'duplicate_sha256');
  assert.equal(dupRx2.valid, false);
  assert.equal(dupRx2.errorCode, 'duplicate_sha256');

  // 13h limit still applies to PC-recorder files
  const over13h = validateHallAudioFile({
    buffer: createSyntheticPcmWav({ durationSec: 5, seedByte: 77 }),
    filename: 'seg_20261207_1015_rx1.wav',
    existingCalls: db.calls,
    durationSecondsOverride: 14 * 3600,
  });
  assert.equal(over13h.valid, false);
  assert.equal(over13h.errorCode, 'duration_exceeded_13h');
  assert.equal(over13h.triggerVkAlert, true);
});

test('Control marker alignment shifts rx2 time axis by t(rx1) - t(rx2) and merges chronologically without diarization', async () => {
  const rx1Wav = createSyntheticPcmWav({ durationSec: 120, seedByte: 3 });
  const rx2Wav = createSyntheticPcmWav({ durationSec: 120, seedByte: 5 });

  let activeCalls = 0;
  let maxActive = 0;
  const callOrder: string[] = [];
  const progressEvents: Array<[number, number]> = [];

  const result = await transcribeHallPcPairWithPipeline({
    rx1Buffer: rx1Wav,
    rx2Buffer: rx2Wav,
    callId: 'hall-pc-sync-test',
    onProgress: (done, total) => progressEvents.push([done, total]),
    deps: {
      thresholdSeconds: 1800,
      segmentSeconds: 1200,
      overlapSeconds: 30,
      transcribeMonoSegment: async (seg) => {
        activeCalls += 1;
        maxActive = Math.max(maxActive, activeCalls);
        callOrder.push(`${seg.channel}#${seg.segmentIndex}`);
        assert.equal(seg.skipRoleRefinement, true, 'Device roles must bypass diarization/role refinement');
        await new Promise((r) => setTimeout(r, 15));
        activeCalls -= 1;

        if (seg.channel === 'L') {
          return {
            text: 'Контрольная отметка начало смены\nЗдравствуйте, чем могу помочь?\nДа, у нас есть свободное окно на 15:00.',
            engine: 'yandex_speechkit',
            attemptedProvider: 'yandex_speechkit',
            timedUtterances: [
              { start: 10, text: 'Контрольная отметка начало смены' },
              { start: 25, text: 'Здравствуйте, чем могу помочь?' },
              { start: 45, text: 'Да, у нас есть свободное окно на 15:00.' },
            ],
          };
        }
        // rx2 started 6 seconds earlier -> marker appears at t=16s instead of t=10s (offset = 10 - 16 = -6s)
        return {
          text: 'Контрольная отметка начало смены\nДобрый день, хочу записаться на маникюр.',
          engine: 'yandex_speechkit',
          attemptedProvider: 'yandex_speechkit',
          timedUtterances: [
            { start: 16, text: 'Контрольная отметка начало смены' },
            { start: 41, text: 'Добрый день, хочу записаться на маникюр.' },
          ],
        };
      },
    },
  });

  assert.equal(maxActive, 1, 'ASR requests across rx1 and rx2 must execute strictly sequentially');
  assert.deepEqual(callOrder, ['L#1', 'R#1']);
  assert.deepEqual(progressEvents, [
    [0, 2],
    [1, 2],
    [2, 2],
  ]);
  assert.equal(result.roleSource, 'device');
  assert.equal(result.syncMethod, 'control_marker');
  assert.equal(result.syncOffsetSec, -6);
  assert.equal(result.missingPairTrack, false);
  assert.equal(result.tempDirCleaned, true);

  // Verify guest line at local 41s shifted by -6s => 35s, placed BETWEEN manager 25s and manager 45s!
  const lines = result.transcript.split('\n');
  const guestIdx = lines.findIndex((l) => l.includes('Гость: Добрый день, хочу записаться на маникюр.'));
  const mgr1Idx = lines.findIndex((l) => l.includes('Менеджер: Здравствуйте, чем могу помочь?'));
  const mgr2Idx = lines.findIndex((l) => l.includes('Менеджер: Да, у нас есть свободное окно на 15:00.'));
  assert.ok(mgr1Idx >= 0 && guestIdx > mgr1Idx && mgr2Idx > guestIdx);
  assert.ok(lines[guestIdx].startsWith('[00:00:35]'), `Expected shifted timecode [00:00:35], got: ${lines[guestIdx]}`);

  // Direct unit check for positive offset too (rx2 started 4s later -> offset = +4s)
  const directAlign = alignHallPairUtterancesByControlMarker(
    [{ channel: 'L', speaker: 'Менеджер', globalStartSec: 12, timecode: '[00:00:12]', text: 'контрольная отметка тест', segmentIndex: 1, seq: 0 }],
    [
      { channel: 'R', speaker: 'Гость', globalStartSec: 8, timecode: '[00:00:08]', text: 'контрольная отметка тест', segmentIndex: 1, seq: 0 },
      { channel: 'R', speaker: 'Гость', globalStartSec: 20, timecode: '[00:00:20]', text: 'Ответ гостя', segmentIndex: 1, seq: 1 },
    ]
  );
  assert.equal(directAlign.method, 'control_marker');
  assert.equal(directAlign.offsetSec, 4);
  assert.equal(directAlign.alignedRightUtterances[1].globalStartSec, 24);
  assert.equal(directAlign.alignedRightUtterances[1].timecode, '[00:00:24]');
});

test('Missing pair timeout releases waiting track after HALL_PAIR_WAIT_MINUTES with marker «второй трек не получен» and no score', async () => {
  const rx1Buf = createSyntheticPcmWav({ durationSec: 30, seedByte: 42 });
  const db: { calls: CallRecord[] } = { calls: [] };
  const t0 = Date.parse('2026-12-07T06:00:00.000Z');

  const validation = validateHallAudioFile({
    buffer: rx1Buf,
    filename: 'seg_20261207_1000_rx1.wav',
    existingCalls: [],
  });
  assert.equal(validation.valid, true);

  const ingested = ingestHallFileWithPairing({
    readDb: () => db,
    writeDb: () => {},
    saveAudioToCache: () => {},
    buffer: rx1Buf,
    filename: 'seg_20261207_1000_rx1.wav',
    mimeType: 'audio/wav',
    validation,
    hallSource: 'pc_recorder',
    startedAtParseStatus: 'parsed',
    ingestionChannel: 's3_inbox',
    salonId: 'salon-ulyanovsk',
    salonTimeZone: 'Europe/Samara',
    nowMs: t0,
    pairWaitMinutes: 120,
  });

  assert.equal(ingested.waitingForPair, true);
  assert.equal(ingested.record.hall_pair_status, 'waiting_pair');

  const enqueued: string[] = [];
  // At +60 min (before 120 min timeout): must NOT release yet
  const early = releaseExpiredWaitingHallPairs({
    readDb: () => db,
    writeDb: () => {},
    appendLog: () => {},
    enqueueCall: (id) => enqueued.push(id),
    nowMs: t0 + 60 * 60_000,
  });
  assert.equal(early.length, 0);
  assert.equal(enqueued.length, 0);

  // At +121 min (past 120 min timeout): must release as single track without score
  const released = releaseExpiredWaitingHallPairs({
    readDb: () => db,
    writeDb: () => {},
    appendLog: () => {},
    enqueueCall: (id) => enqueued.push(id),
    nowMs: t0 + 121 * 60_000,
  });
  assert.equal(released.length, 1);
  assert.equal(enqueued.length, 1);
  assert.equal(released[0].hall_pair_status, 'single_track_timeout');
  assert.equal(released[0].hall_missing_pair_track, true);
  assert.equal(released[0].hall_missing_pair_note, HALL_MISSING_PAIR_NOTE);
  assert.equal(released[0].operator_score, null);

  // Single-track pipeline run preserves device role (Менеджер) and missingPairTrack=true
  const singleRes = await transcribeHallPcPairWithPipeline({
    rx1Buffer: rx1Buf,
    callId: released[0].call_id,
    deps: {
      transcribeMonoSegment: async () => ({
        text: 'Добрый день, проходите на процедуру.',
        engine: 'yandex_speechkit',
        attemptedProvider: 'yandex_speechkit',
      }),
    },
  });
  assert.equal(singleRes.missingPairTrack, true);
  assert.equal(singleRes.roleSource, 'device');
  assert.equal(singleRes.sttChannelsCount, 1);
  assert.ok(singleRes.transcript.includes('Менеджер: Добрый день, проходите на процедуру.'));
});

test('TTL cleanup deletes BOTH rx1 and rx2 encrypted S3 originals when TTL_AUDIO_DAYS expires', async () => {
  const oldDate = '2026-10-01T09:00:00.000Z';
  let memoryDb: any = {
    calls: [
      {
        call_id: 'hall-pc-old-1',
        timestamp: oldDate,
        duration_seconds: 120,
        model_used: 'GigaChat:Ultra',
        transcript: '[00:00:01] Менеджер: Привет',
        summary: 'Тест',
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
        operator_score: 8,
        operator_comment: 'Ок',
        client_name: 'Зал',
        operator_name: 'ПК-рекордер',
        audio_url: '/api/megafon-ats/record-proxy?callId=hall-pc-old-1',
        status: 'completed',
        source: 'hall',
        hall_source: 'pc_recorder',
        role_source: 'device',
        hall_archive_s3_key: 'salon/hall-archive/rx1.wav.enc',
        hall_pair_tracks: {
          rx1: {
            rxChannel: 'rx1',
            deviceId: 'pc-rx1',
            filename: 'seg_20261001_0900_rx1.wav',
            sha256: 'aaa',
            mimeType: 'audio/wav',
            durationSeconds: 120,
            fileSizeBytes: 1000,
            segmentCount: 1,
            archiveS3Key: 'salon/hall-archive/rx1.wav.enc',
            cacheCallId: 'hall-pc-old-1__rx1',
            receivedAt: oldDate,
          },
          rx2: {
            rxChannel: 'rx2',
            deviceId: 'pc-rx2',
            filename: 'seg_20261001_0900_rx2.wav',
            sha256: 'bbb',
            mimeType: 'audio/wav',
            durationSeconds: 120,
            fileSizeBytes: 1000,
            segmentCount: 1,
            archiveS3Key: 'salon/hall-archive/rx2.wav.enc',
            cacheCallId: 'hall-pc-old-1__rx2',
            receivedAt: oldDate,
          },
        },
      },
    ],
    logs: [],
    accessLogs: [],
    notifications: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      gigachat_models: ['GigaChat:Ultra'],
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: { enabled: false, apiKey: '', baseUrl: '', apiVersion: 'legacy' },
      vk: { enabled: false, token: '', chatId: '' },
      yclients: { enabled: false, partnerToken: '', userToken: '', salonId: '' },
      autoAnalysis: false,
    },
  };

  const deletedKeys: string[] = [];
  const summary = await runCleanup({
    nowMs: Date.parse('2026-12-09T12:00:00.000Z'),
    skipS3CallsArchive: true,
    skipTempFilesCleanup: true,
    skipConsentCleanup: true,
    readStoreFn: async () => memoryDb,
    writeStoreFn: async (nextStore) => {
      memoryDb = nextStore;
    },
    deleteS3Object: async (key) => {
      deletedKeys.push(key);
      return true;
    },
  });

  assert.equal(summary.audioRemoved, 1);
  assert.equal(summary.s3AudioArchivesDeleted, 2);
  assert.deepEqual(deletedKeys.sort(), [
    'salon/hall-archive/rx1.wav.enc',
    'salon/hall-archive/rx2.wav.enc',
  ]);

  const updated = memoryDb.calls[0];
  assert.equal(updated.audio_deleted, true);
  assert.equal(updated.hall_archive_s3_key, undefined);
  assert.equal(updated.hall_pair_tracks.rx1.archiveS3Key, undefined);
  assert.equal(updated.hall_pair_tracks.rx2.archiveS3Key, undefined);
});
