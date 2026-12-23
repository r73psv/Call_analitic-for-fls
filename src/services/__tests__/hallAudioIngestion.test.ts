/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import { AddressInfo } from 'node:net';
import { CallRecord, LogEntry } from '../../types.js';
import {
  buildHallArchiveS3Key,
  buildHallInboxRecorderS3Key,
  buildHallNoSpeechCallUpdate,
  buildTimewebHallInboxIamPolicy,
  computeAudioSha256,
  detectHallAudioFormat,
  estimateHallSegmentCount,
  findDuplicateHallRecord,
  formatHallLongRecordingVkAlert,
  generateHallRecorderKeyPair,
  HALL_LONG_RECORDING_ERROR,
  HALL_MAX_DURATION_SECONDS,
  HALL_MAX_FILE_SIZE_BYTES,
  HALL_NO_SPEECH_MESSAGE,
  HALL_NO_SPEECH_STATUS_LABEL,
  HALL_NO_SPEECH_TRANSCRIPT,
  isAsrNoSpeechMessage,
  isHallTranscriptNoSpeech,
  normalizeHallSource,
  parseStartedAtFromFilename,
  sanitizeHallDeviceId,
  validateHallAudioFile,
  verifyHallRecorderKeyCredentials,
} from '../hallAudioIngestion.js';
import {
  HallS3InboxAdapter,
  runHallInboxPollCycle,
  S3InboxDownloadedObject,
  S3InboxObjectSummary,
} from '../hallInboxPoller.js';
import {
  buildPhoneArchiveS3Key,
  decryptAudioBufferPayload,
  encryptAudioBufferPayload,
  ensureEncryptedS3Key,
  probeAndConfigureHallBucketProtection,
} from '../s3-archive.js';
import { createHallRouter } from '../../routes/hall.js';
import { createHallSequentialPipelineQueue } from '../hallPipelineQueue.js';
import { runCleanup } from '../../store/cleanup.js';
import type { AppDatabase } from '../../store/store.js';
import {
  aggregateDailyCallsReport,
  formatNaiveDateTimeInputWithSalonOffset,
  parseHallStartedAtInput,
  resolveReportTimeZone,
} from '../vkDailyReport.js';
import { sortCallsPreservingHallClassRules } from '../hallUiUtils.js';
import { convertToWav16kMono, detectAudioFormat, getAudioDuration } from '../speechkit.js';
import { convertHallAudioToWavPcm16k } from '../hallAudioPipeline.js';
import { resolveGigaAmFileMeta } from '../gigaam-asr.js';

function createMockWavBuffer(options?: {
  durationSeconds?: number;
  byteRate?: number;
  dataTagPayload?: string;
}): Buffer {
  const sampleRate = 8000;
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = options?.byteRate ?? sampleRate * channels * (bitsPerSample / 8); // 16000 B/s
  const durationSeconds = options?.durationSeconds ?? 120;
  const declaredDataSize = Math.floor(durationSeconds * byteRate);
  const payload = Buffer.from(options?.dataTagPayload || 'hall-audio-test-frame', 'utf8');

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + payload.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM subchunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(declaredDataSize, 40);

  return Buffer.concat([header, payload]);
}

test('hallAudioIngestion: detectHallAudioFormat validates WAV and MP3 strictly', () => {
  const wav = createMockWavBuffer({ durationSeconds: 60 });
  assert.equal(detectHallAudioFormat('REC_20261207_091530.wav', 'audio/wav', wav), 'wav');

  const mp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00]), Buffer.alloc(32, 0x11)]);
  assert.equal(detectHallAudioFormat('track.mp3', 'audio/mpeg', mp3), 'mp3');

  const ogg = Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00');
  assert.equal(detectHallAudioFormat('bad.ogg', 'audio/ogg', ogg), null);
  assert.equal(detectHallAudioFormat('bad.wav', 'audio/wav', Buffer.from('not-audio')), null);
});

test('hallAudioIngestion: parseStartedAtFromFilename parses REC_20261207_091530.wav and handles fallback', () => {
  const res1 = parseStartedAtFromFilename('REC_20261207_091530.wav');
  assert.equal(res1.parsed, true);
  assert.ok(res1.startedAt);
  // 2026-12-07 09:15:30 UTC+4 -> 05:15:30Z
  assert.equal(res1.startedAt, '2026-12-07T05:15:30.000Z');

  const res2 = parseStartedAtFromFilename('hall2/REC-2026-12-07_14-05-00.mp3');
  assert.equal(res2.parsed, true);
  assert.equal(res2.startedAt, '2026-12-07T10:05:00.000Z');

  // Invalid calendar date (Feb 31)
  const invalidDate = parseStartedAtFromFilename('REC_20260231_091530.wav');
  assert.equal(invalidDate.parsed, false);

  // Arbitrary filename without timestamp
  const unparseable = parseStartedAtFromFilename('reception_voice_memo.wav');
  assert.equal(unparseable.parsed, false);
});

test('hallAudioIngestion: SHA-256 deduplication and segment/duration limits (>13h + VK alert, >40 segments)', () => {
  const wavShort = createMockWavBuffer({ durationSeconds: 300, dataTagPayload: 'unique-hall-sample-1' });
  const hash1 = computeAudioSha256(wavShort);
  assert.equal(hash1.length, 64);

  const okValidation = validateHallAudioFile({
    buffer: wavShort,
    filename: 'REC_20261207_091530.wav',
    mimeType: 'audio/wav',
    existingCalls: [],
  });
  assert.equal(okValidation.valid, true);
  assert.equal(okValidation.format, 'wav');
  assert.equal(okValidation.segmentCount, 1);

  const existing: CallRecord[] = [
    {
      call_id: 'hall-existing-1',
      timestamp: '2026-12-07T06:00:00.000Z',
      duration_seconds: 300,
      model_used: 'GigaChat:Ultra',
      transcript: 'ok',
      summary: 'ok',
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
      status: 'completed',
      source: 'hall',
      hall_source: 'dictaphone',
      audio_sha256: hash1,
    },
  ];
  assert.equal(findDuplicateHallRecord(existing, hash1)?.call_id, 'hall-existing-1');

  const dupValidation = validateHallAudioFile({
    buffer: wavShort,
    filename: 'REC_20261207_091530_copy.wav',
    mimeType: 'audio/wav',
    existingCalls: existing,
  });
  assert.equal(dupValidation.valid, false);
  assert.equal(dupValidation.errorCode, 'duplicate_sha256');
  assert.equal(dupValidation.duplicateCallId, 'hall-existing-1');

  // > 13 hours validation & exact VK alert text
  const over13hWav = createMockWavBuffer({
    durationSeconds: HALL_MAX_DURATION_SECONDS + 120,
    dataTagPayload: 'forgotten-dictaphone-13h',
  });
  const longValidation = validateHallAudioFile({
    buffer: over13hWav,
    filename: 'REC_20261207_091530.wav',
    mimeType: 'audio/wav',
    existingCalls: [],
    durationSecondsOverride: HALL_MAX_DURATION_SECONDS + 120,
  });
  assert.equal(longValidation.valid, false);
  assert.equal(longValidation.errorCode, 'duration_exceeded_13h');
  assert.equal(longValidation.errorMessage, HALL_LONG_RECORDING_ERROR);
  assert.equal(longValidation.triggerVkAlert, true);

  const vkAlert = formatHallLongRecordingVkAlert({
    filename: 'REC_20261207_091530.wav',
    durationSeconds: HALL_MAX_DURATION_SECONDS + 120,
    hallId: 'hall-main',
    deviceId: 'REC-01',
    hallSource: 'petlichka',
  });
  assert.ok(vkAlert.includes(HALL_LONG_RECORDING_ERROR));
  assert.ok(vkAlert.includes('Петличка'));

  // Segment calculation <= 40 vs > 40
  assert.equal(estimateHallSegmentCount(1800), 1);
  assert.ok(estimateHallSegmentCount(12 * 3600) <= 40);

  const tooManySegWav = createMockWavBuffer({
    durationSeconds: 3600,
    dataTagPayload: 'too-many-segs',
  });
  const segExceeded = validateHallAudioFile({
    buffer: tooManySegWav,
    filename: 'REC_20261207_091530.wav',
    mimeType: 'audio/wav',
    existingCalls: [],
    durationSecondsOverride: 3600,
    segmentSecondsOverride: 60,
    overlapSecondsOverride: 0,
    maxSegmentsOverride: 40,
  });
  assert.equal(segExceeded.valid, false);
  assert.equal(segExceeded.errorCode, 'segments_exceeded');
});

test('hallAudioIngestion: write-only recorder key issuance, scrypt verification, and strict s3:PutObject IAM policy', () => {
  const issued = generateHallRecorderKeyPair({
    hallId: 'hall-1',
    deviceId: 'iphone-rec',
    defaultHallSource: 'petlichka',
    inboxPrefix: 'hall-inbox',
  });

  assert.equal(issued.config.prefix, 'hall-inbox/');
  assert.deepEqual(issued.config.permissions, ['s3:PutObject']);
  assert.ok(issued.config.secretHash);
  assert.notEqual(issued.config.secretHash, issued.plainSecretKey);

  assert.equal(
    verifyHallRecorderKeyCredentials(issued.config, issued.plainKeyId, issued.plainSecretKey),
    true
  );
  assert.equal(
    verifyHallRecorderKeyCredentials(issued.config, issued.plainKeyId, 'wrong-secret'),
    false
  );
  assert.equal(
    verifyHallRecorderKeyCredentials({ ...issued.config, enabled: false }, issued.plainKeyId, issued.plainSecretKey),
    false
  );

  const policy = JSON.parse(buildTimewebHallInboxIamPolicy('my-salon-bucket', 'hall-inbox/'));
  assert.deepEqual(policy.Statement[0].Action, ['s3:PutObject']);
  assert.deepEqual(policy.Statement[0].Resource, ['arn:aws:s3:::my-salon-bucket/hall-inbox/*']);

  assert.equal(normalizeHallSource('petlichka'), 'petlichka');
  assert.equal(normalizeHallSource('dictaphone'), 'dictaphone');
  const archiveKey = buildHallArchiveS3Key({
    keyPrefix: 'lik28/data/',
    startedAt: '2026-12-07T05:15:30.000Z',
    hallId: 'hall-1',
    callId: 'hall-123',
    filename: 'REC_20261207_091530.wav',
  });
  assert.equal(archiveKey, 'lik28/data/hall-archive/2026/12/07/hall-1/hall-123_REC_20261207_091530.wav.enc');
});

test('hallInboxPoller: processes valid -> processing/ -> archive, unparseable -> confirmation, duplicate/oversized/>13h -> failed/', async () => {
  const validWav = createMockWavBuffer({ durationSeconds: 90, dataTagPayload: 's3-inbox-valid-1' });
  const unparseableWav = createMockWavBuffer({ durationSeconds: 90, dataTagPayload: 's3-inbox-unparseable-2' });
  const duplicateWav = createMockWavBuffer({ durationSeconds: 90, dataTagPayload: 's3-inbox-valid-1' });
  const long14hWav = createMockWavBuffer({
    durationSeconds: HALL_MAX_DURATION_SECONDS + 3600,
    dataTagPayload: 's3-inbox-too-long-14h',
  });

  const s3Objects = new Map<string, S3InboxDownloadedObject & { size?: number }>([
    [
      'hall-inbox/REC_20261207_091530.wav',
      {
        buffer: validWav,
        contentType: 'audio/wav',
        metadata: { 'hall-source': 'petlichka', 'hall-id': 'hall-1', 'device-id': 'MIC-01' },
      },
    ],
    [
      'hall-inbox/no_timestamp_memo.wav',
      {
        buffer: unparseableWav,
        contentType: 'audio/wav',
        metadata: { 'hall-source': 'dictaphone', 'hall-id': 'hall-2' },
      },
    ],
    [
      'hall-inbox/duplicate_file.wav',
      {
        buffer: duplicateWav,
        contentType: 'audio/wav',
        metadata: {},
      },
    ],
    [
      'hall-inbox/oversized_file.wav',
      {
        buffer: Buffer.from('small-placeholder'),
        size: HALL_MAX_FILE_SIZE_BYTES + 1024,
        contentType: 'audio/wav',
        metadata: {},
      },
    ],
    [
      'hall-inbox/REC_20261207_100000.wav',
      {
        buffer: long14hWav,
        contentType: 'audio/wav',
        metadata: { 'hall-source': 'dictaphone', 'device-id': 'REC-99' },
      },
    ],
    // Managed subfolders should be ignored by scanner
    [
      'hall-inbox/failed/already_failed.wav',
      {
        buffer: validWav,
        contentType: 'audio/wav',
        metadata: {},
      },
    ],
  ]);

  const mockAdapter: HallS3InboxAdapter = {
    bucket: 'test-bucket',
    keyPrefix: 'salon/data/',
    async listObjects(prefix: string): Promise<S3InboxObjectSummary[]> {
      const list: S3InboxObjectSummary[] = [];
      for (const [k, v] of s3Objects.entries()) {
        if (k.startsWith(prefix)) {
          list.push({ key: k, size: v.size ?? v.buffer.length });
        }
      }
      return list;
    },
    async getObject(key: string): Promise<S3InboxDownloadedObject> {
      const item = s3Objects.get(key);
      if (!item) throw new Error(`Missing key ${key}`);
      return { buffer: item.buffer, contentType: item.contentType, metadata: item.metadata };
    },
    async copyObject(sourceKey: string, destKey: string): Promise<void> {
      const item = s3Objects.get(sourceKey);
      if (!item) throw new Error(`Missing source ${sourceKey}`);
      s3Objects.set(destKey, { ...item });
    },
    async deleteObject(key: string): Promise<void> {
      s3Objects.delete(key);
    },
  };

  const calls: CallRecord[] = [];
  const logs: LogEntry[] = [];
  const vkAlerts: string[] = [];
  const triggeredCallIds: string[] = [];
  let seq = 1;

  const result = await runHallInboxPollCycle({
    createS3Adapter: () => mockAdapter,
    getExistingCalls: () => calls,
    getSalonName: () => 'Test Salon',
    getInboxPrefix: () => 'hall-inbox/',
    getDurationSeconds: (_buf, fname) =>
      fname.includes('100000') ? HALL_MAX_DURATION_SECONDS + 3600 : 90,
    appendLog: (type, module, message, details) => {
      logs.push({
        id: `l-${logs.length}`,
        timestamp: new Date().toISOString(),
        type,
        module,
        message,
        details,
      });
    },
    sendVkAlert: async (msg) => {
      vkAlerts.push(msg);
    },
    ingestValidatedFile: async (params) => {
      const callId = `hall-test-${seq++}`;
      const record: CallRecord = {
        call_id: callId,
        timestamp: params.startedAt || new Date().toISOString(),
        duration_seconds: params.validation.durationSeconds,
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
        status: params.startedAtParsed ? 'processing' : 'needs_transcription',
        source: 'hall',
        hall_source: params.hallSource,
        audio_sha256: params.validation.sha256,
        requires_confirmation: !params.startedAtParsed,
      };
      calls.push(record);
      return {
        callId,
        startedAt: params.startedAt,
        requiresConfirmation: !params.startedAtParsed,
      };
    },
    setArchiveKey: (callId, archiveKey) => {
      const found = calls.find((c) => c.call_id === callId);
      if (found) found.hall_archive_s3_key = archiveKey;
    },
    triggerPipeline: (callId) => {
      triggeredCallIds.push(callId);
    },
  });

  assert.equal(result.configured, true);
  assert.equal(result.scannedCount, 5);
  assert.equal(result.processedCount, 1);
  assert.equal(result.awaitingConfirmationCount, 1);
  assert.equal(result.duplicateCount, 1);
  assert.equal(result.failedCount, 2); // oversized + >13h

  // Pipeline triggered only for parsed valid recording, NOT for awaiting_confirmation
  assert.deepEqual(triggeredCallIds, ['hall-test-1']);
  assert.equal(calls.find((c) => c.call_id === 'hall-test-2')?.requires_confirmation, true);

  // Verify no objects left in processing/ and archive + failed/ match expectations
  const remainingKeys = Array.from(s3Objects.keys());
  assert.equal(remainingKeys.some((k) => k.startsWith('hall-inbox/processing/')), false);
  assert.equal(
    remainingKeys.filter((k) => k.startsWith('salon/data/hall-archive/')).length,
    2
  );
  // 1 pre-existing failed + 3 new failed (duplicate, oversized, >13h)
  assert.equal(remainingKeys.filter((k) => k.startsWith('hall-inbox/failed/')).length, 4);

  // VK alert emitted for >13h recording with exact message
  assert.equal(vkAlerts.length, 1);
  assert.ok(vkAlerts[0].includes(HALL_LONG_RECORDING_ERROR));

  // SystemLogs captured all outcomes under module 'hall'
  assert.ok(logs.length >= 5);
  assert.ok(logs.every((l) => l.module === 'hall'));
});

test('s3-archive encryption: AES-256-GCM .enc payload hides raw audio bytes, prevents key collisions, and decrypts cleanly', async () => {
  const rawAudio = createMockWavBuffer({ durationSeconds: 45, dataTagPayload: 'secret-client-voice-152fz' });
  const encJson = encryptAudioBufferPayload(rawAudio, {
    mimeType: 'audio/wav',
    originalFilename: 'REC_20261207_091530.wav',
    sha256: computeAudioSha256(rawAudio),
  });

  // Encrypted payload is JSON with AES-256-GCM and MUST NOT contain plaintext WAV headers
  const parsed = JSON.parse(encJson);
  assert.equal(parsed.algorithm, 'aes-256-gcm');
  assert.equal(parsed.compliance, '152-FZ');
  assert.ok(parsed.encrypted && parsed.iv && parsed.tag);
  assert.equal(encJson.includes('RIFF'), false);
  assert.equal(encJson.includes('secret-client-voice-152fz'), false);

  // Decryption recovers exact bytes and MIME metadata
  const dec = decryptAudioBufferPayload(Buffer.from(encJson, 'utf8'));
  assert.equal(dec.wasEncrypted, true);
  assert.equal(dec.mimeType, 'audio/wav');
  assert.equal(dec.originalFilename, 'REC_20261207_091530.wav');
  assert.equal(dec.buffer.equals(rawAudio), true);

  // Tampering with GCM tag must throw instead of leaking ciphertext
  const tampered = JSON.stringify({ ...parsed, tag: Buffer.alloc(16, 0).toString('base64') });
  assert.throws(() => decryptAudioBufferPayload(Buffer.from(tampered, 'utf8')));

  // Unique call_id prevents S3 overwrite collisions for both hall and phone archives even with identical filenames/timestamps
  const hallKeyA = buildHallArchiveS3Key({
    keyPrefix: 'salon/data/',
    startedAt: '2026-12-07T09:00:00.000Z',
    hallId: 'hall-1',
    callId: 'hall-call-A',
    filename: 'REC_20261207_091530.wav',
  });
  const hallKeyB = buildHallArchiveS3Key({
    keyPrefix: 'salon/data/',
    startedAt: '2026-12-07T09:00:00.000Z',
    hallId: 'hall-1',
    callId: 'hall-call-B',
    filename: 'REC_20261207_091530.wav',
  });
  assert.notEqual(hallKeyA, hallKeyB);
  assert.ok(hallKeyA.endsWith('.enc') && hallKeyB.endsWith('.enc'));

  const phoneKeyA = buildPhoneArchiveS3Key({
    keyPrefix: 'salon/data/',
    timestamp: '2026-12-07T09:00:00.000Z',
    callId: 'megafon-call-1',
    ext: 'mp3',
  });
  const phoneKeyB = buildPhoneArchiveS3Key({
    keyPrefix: 'salon/data/',
    timestamp: '2026-12-07T09:00:00.000Z',
    callId: 'megafon-call-2',
    ext: 'mp3',
  });
  assert.notEqual(phoneKeyA, phoneKeyB);
  assert.ok(phoneKeyA.endsWith('.enc') && phoneKeyB.endsWith('.enc'));
});

test('hallInboxPoller + TTL cleanup: poller writes .enc object and runCleanup removes expired hall & phone S3 objects', async () => {
  const sampleWav = createMockWavBuffer({ durationSeconds: 60, dataTagPayload: 'ttl-lifecycle-sample' });
  const inboxKey = 'hall-inbox/REC_20261101_090000.wav';
  const s3Bucket = new Map<string, { buffer: Buffer; contentType?: string; metadata?: Record<string, string> }>([
    [
      inboxKey,
      {
        buffer: sampleWav,
        contentType: 'audio/wav',
        metadata: { 'hall-source': 'dictaphone', 'hall-id': 'hall-vip' },
      },
    ],
    [
      'salon/data/phone-archive/2026/11/01/phone-expired_original.mp3.enc',
      {
        buffer: Buffer.from(encryptAudioBufferPayload(sampleWav, { mimeType: 'audio/mpeg' }), 'utf8'),
        contentType: 'application/octet-stream',
      },
    ],
    [
      'salon/data/pending-asr/phone-expired.mp3.enc',
      {
        buffer: Buffer.from('encrypted-pending', 'utf8'),
        contentType: 'application/octet-stream',
      },
    ],
    [
      'salon/data/phone-archive/2026/12/08/phone-fresh_original.mp3.enc',
      {
        buffer: Buffer.from(encryptAudioBufferPayload(sampleWav, { mimeType: 'audio/mpeg' }), 'utf8'),
        contentType: 'application/octet-stream',
      },
    ],
  ]);

  const adapter: HallS3InboxAdapter = {
    bucket: 'test-bucket',
    keyPrefix: 'salon/data/',
    async listObjects(prefix) {
      return Array.from(s3Bucket.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => ({ key: k, size: v.buffer.length }));
    },
    async getObject(key) {
      const hit = s3Bucket.get(key);
      if (!hit) throw new Error(`Missing ${key}`);
      return { buffer: hit.buffer, contentType: hit.contentType, metadata: hit.metadata };
    },
    async copyObject(src, dest) {
      const hit = s3Bucket.get(src);
      if (!hit) throw new Error(`Missing ${src}`);
      s3Bucket.set(dest, { ...hit });
    },
    async putEncryptedObject(destKey, buf, meta) {
      const finalKey = ensureEncryptedS3Key(destKey);
      const encryptedBody = encryptAudioBufferPayload(buf, {
        mimeType: meta.mimeType,
        originalFilename: meta.originalFilename,
        sha256: meta.sha256,
      });
      s3Bucket.set(finalKey, {
        buffer: Buffer.from(encryptedBody, 'utf8'),
        contentType: 'application/octet-stream',
        metadata: { ...(meta.metadata || {}), 'x-encryption': 'aes-256-gcm' },
      });
    },
    async deleteObject(key) {
      s3Bucket.delete(key);
    },
  };

  let memoryDb: AppDatabase = {
    calls: [
      {
        call_id: 'phone-expired',
        timestamp: '2026-11-01T08:00:00.000Z',
        duration_seconds: 60,
        model_used: 'GigaChat:Ultra',
        transcript: 'text',
        summary: 'sum',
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
        status: 'completed',
        source: 'phone',
        audio_url: '/api/megafon-ats/record-proxy?callId=phone-expired',
        phone_archive_s3_key: 'salon/data/phone-archive/2026/11/01/phone-expired_original.mp3.enc',
        pending_asr_s3_key: 'salon/data/pending-asr/phone-expired.mp3.enc',
        audio_archive_encrypted: true,
      },
      {
        call_id: 'phone-fresh',
        timestamp: '2026-12-08T08:00:00.000Z',
        duration_seconds: 60,
        model_used: 'GigaChat:Ultra',
        transcript: 'text',
        summary: 'sum',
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
        status: 'completed',
        source: 'phone',
        audio_url: '/api/megafon-ats/record-proxy?callId=phone-fresh',
        phone_archive_s3_key: 'salon/data/phone-archive/2026/12/08/phone-fresh_original.mp3.enc',
        audio_archive_encrypted: true,
      },
    ],
    logs: [],
    access_log: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: { apiVersion: 'json_rpc', token: '', webhookUrl: '', autoImport: false, active: false },
      vk: { token: '', chatId: '', enabled: false, template: '' },
      yclients: { partnerToken: '', userToken: '', salonId: '', enabled: false },
      autoCleanup: { enabled: true, logRetentionDays: 30, tempFilesRetentionDays: 30, autoRunDaily: true },
    },
  };

  let createdHallCallId = '';
  const pollRes = await runHallInboxPollCycle({
    createS3Adapter: () => adapter,
    getExistingCalls: () => memoryDb.calls,
    getDurationSeconds: () => 60,
    appendLog: () => {},
    ingestValidatedFile: async (params) => {
      createdHallCallId = 'hall-enc-expired-1';
      memoryDb.calls.push({
        call_id: createdHallCallId,
        timestamp: params.startedAt || '2026-11-01T05:00:00.000Z',
        duration_seconds: 60,
        model_used: 'GigaChat:Ultra',
        transcript: 'ok',
        summary: 'ok',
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
        hall_source: params.hallSource,
        audio_url: `/api/megafon-ats/record-proxy?callId=${createdHallCallId}`,
      });
      return { callId: createdHallCallId, startedAt: params.startedAt, requiresConfirmation: false };
    },
    setArchiveKey: (cid, archiveKey, encrypted) => {
      const hit = memoryDb.calls.find((c) => c.call_id === cid);
      if (hit) {
        hit.hall_archive_s3_key = archiveKey;
        hit.audio_archive_encrypted = encrypted;
      }
    },
  });

  assert.equal(pollRes.processedCount, 1);
  const hallCall = memoryDb.calls.find((c) => c.call_id === createdHallCallId)!;
  assert.ok(hallCall.hall_archive_s3_key?.endsWith('.enc'));
  assert.equal(hallCall.audio_archive_encrypted, true);

  // Verify the S3 object stored at hall_archive_s3_key is encrypted JSON and NOT readable raw WAV
  const storedObj = s3Bucket.get(hallCall.hall_archive_s3_key!);
  assert.ok(storedObj);
  assert.equal(storedObj!.buffer.toString('utf8').includes('RIFF'), false);
  const decryptedHall = decryptAudioBufferPayload(storedObj!.buffer);
  assert.equal(decryptedHall.wasEncrypted, true);
  assert.equal(decryptedHall.buffer.equals(sampleWav), true);

  const expectedHallArchiveKey = hallCall.hall_archive_s3_key!;

  // Simulate TTL cleanup at 2026-12-09 (records from 2026-11-01 are >30 days old; 2026-12-08 is fresh)
  const deletedKeys: string[] = [];
  const cleanupStats = await runCleanup({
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
      return s3Bucket.delete(key);
    },
  });

  // Expired hall + expired phone + expired pending-asr = 3 S3 objects deleted; fresh call untouched
  assert.equal(cleanupStats.s3AudioArchivesDeleted, 3);
  assert.equal(deletedKeys.includes(expectedHallArchiveKey), true);
  assert.equal(s3Bucket.has(expectedHallArchiveKey), false);
  assert.equal(hallCall.hall_archive_s3_key, undefined);
  assert.equal(hallCall.audio_deleted, true);
  assert.ok(hallCall.audio_archive_deleted_at);

  const expiredPhone = memoryDb.calls.find((c) => c.call_id === 'phone-expired')!;
  assert.equal(expiredPhone.phone_archive_s3_key, undefined);
  assert.equal(expiredPhone.pending_asr_s3_key, undefined);
  assert.equal(expiredPhone.audio_deleted, true);

  const freshPhone = memoryDb.calls.find((c) => c.call_id === 'phone-fresh')!;
  assert.equal(freshPhone.phone_archive_s3_key, 'salon/data/phone-archive/2026/12/08/phone-fresh_original.mp3.enc');
  assert.equal(Boolean(freshPhone.audio_deleted), false);
  assert.equal(s3Bucket.has('salon/data/phone-archive/2026/12/08/phone-fresh_original.mp3.enc'), true);
  assert.equal(s3Bucket.size, 1); // Only the fresh recording remains in S3 bucket
});

test('SALON_TIMEZONE: regression for Europe/Samara, naive/explicit manual input, UI offset helper, and dynamic Europe/Kaliningrad switch', () => {
  const originalTz = process.env.SALON_TIMEZONE;
  try {
    // (a) Регрессия для Ульяновска (Europe/Samara, UTC+4)
    delete process.env.SALON_TIMEZONE;
    assert.equal(resolveReportTimeZone(), 'Europe/Samara');

    const ulyanovskFile = parseStartedAtFromFilename('REC_20261207_091530.wav');
    assert.equal(ulyanovskFile.parsed, true);
    assert.equal(ulyanovskFile.startedAt, '2026-12-07T05:15:30.000Z');
    assert.equal(ulyanovskFile.startedAtLocal, '2026-12-07T09:15:30+04:00');
    assert.equal(ulyanovskFile.startedAtTimezone, 'Europe/Samara');
    assert.equal(ulyanovskFile.startedAtOffset, '+04:00');

    // (b) Ручной ввод «07.12.2026 09:15» без зоны и datetime-local из UI
    const naiveRu = parseHallStartedAtInput('07.12.2026 09:15');
    assert.equal(naiveRu.valid, true);
    if (naiveRu.valid) {
      assert.equal(naiveRu.hadExplicitZone, false);
      assert.equal(naiveRu.utcIso, '2026-12-07T05:15:00.000Z');
      assert.equal(naiveRu.localIsoWithOffset, '2026-12-07T09:15:00+04:00');
      assert.equal(naiveRu.timeZone, 'Europe/Samara');
      assert.equal(naiveRu.offset, '+04:00');

      const displayedLocal = new Date(naiveRu.utcIso).toLocaleTimeString('ru-RU', {
        timeZone: naiveRu.timeZone,
        hour: '2-digit',
        minute: '2-digit',
      });
      assert.equal(displayedLocal, '09:15');
    }

    const naiveIso = parseHallStartedAtInput('2026-12-07T09:15');
    assert.equal(naiveIso.valid, true);
    if (naiveIso.valid) {
      assert.equal(naiveIso.hadExplicitZone, false);
      assert.equal(naiveIso.utcIso, '2026-12-07T05:15:00.000Z');
      assert.equal(naiveIso.localIsoWithOffset, '2026-12-07T09:15:00+04:00');
    }

    // Явное смещение (+04:00 или Z) используется как есть и канонизируется в UTC
    const explicitOffset = parseHallStartedAtInput('2026-12-07T09:15:00+04:00');
    assert.equal(explicitOffset.valid, true);
    if (explicitOffset.valid) {
      assert.equal(explicitOffset.hadExplicitZone, true);
      assert.equal(explicitOffset.utcIso, '2026-12-07T05:15:00.000Z');
      assert.equal(explicitOffset.localIsoWithOffset, '2026-12-07T09:15:00+04:00');
    }

    const explicitUtc = parseHallStartedAtInput('2026-12-07T05:15:00.000Z');
    assert.equal(explicitUtc.valid, true);
    if (explicitUtc.valid) {
      assert.equal(explicitUtc.hadExplicitZone, true);
      assert.equal(explicitUtc.utcIso, '2026-12-07T05:15:00.000Z');
      assert.equal(explicitUtc.localIsoWithOffset, '2026-12-07T09:15:00+04:00');
    }

    // Фронтенд-хелпер формирует строку со смещением салона
    assert.equal(
      formatNaiveDateTimeInputWithSalonOffset('2026-12-07T09:15', 'Europe/Samara'),
      '2026-12-07T09:15:00+04:00'
    );
    assert.equal(
      formatNaiveDateTimeInputWithSalonOffset('07.12.2026 09:15', 'Europe/Samara'),
      '2026-12-07T09:15:00+04:00'
    );

    // (c) Смена SALON_TIMEZONE в env на Europe/Kaliningrad (UTC+2) без правки кода
    process.env.SALON_TIMEZONE = 'Europe/Kaliningrad';
    assert.equal(resolveReportTimeZone(), 'Europe/Kaliningrad');

    const kaliningradFile = parseStartedAtFromFilename('REC_20261207_091530.wav');
    assert.equal(kaliningradFile.parsed, true);
    assert.equal(kaliningradFile.startedAt, '2026-12-07T07:15:30.000Z');
    assert.equal(kaliningradFile.startedAtLocal, '2026-12-07T09:15:30+02:00');
    assert.equal(kaliningradFile.startedAtTimezone, 'Europe/Kaliningrad');
    assert.equal(kaliningradFile.startedAtOffset, '+02:00');

    const kaliningradManual = parseHallStartedAtInput('07.12.2026 09:15');
    assert.equal(kaliningradManual.valid, true);
    if (kaliningradManual.valid) {
      assert.equal(kaliningradManual.utcIso, '2026-12-07T07:15:00.000Z');
      assert.equal(kaliningradManual.localIsoWithOffset, '2026-12-07T09:15:00+02:00');
      assert.equal(kaliningradManual.timeZone, 'Europe/Kaliningrad');
    }
  } finally {
    if (originalTz === undefined) {
      delete process.env.SALON_TIMEZONE;
    } else {
      process.env.SALON_TIMEZONE = originalTz;
    }
  }
});

test('hallInbox S3 key template & IAM policy: hall-inbox/${device_id}/YYYYMMDD_HHMMSS_${uuid}<ext> and device-scoped resource', () => {
  const safeDevice = sanitizeHallDeviceId('  REC/01:iphone ');
  assert.equal(safeDevice, 'REC_01_iphone');

  const key = buildHallInboxRecorderS3Key({
    inboxPrefix: 'hall-inbox/',
    deviceId: 'REC-01',
    filename: 'REC_20261207_091530.wav',
    startedAt: '2026-12-07T05:15:30.000Z',
    timeZone: 'Europe/Samara',
    uuid: '550e8400-e29b-41d4-a716-446655440000',
  });
  assert.equal(
    key,
    'hall-inbox/REC-01/20261207_091530_550e8400-e29b-41d4-a716-446655440000.wav'
  );

  const mp3Key = buildHallInboxRecorderS3Key({
    deviceId: 'MIC-02',
    filename: 'track.mp3',
    startedAt: '2026-12-07T05:15:30.000Z',
    timeZone: 'Europe/Kaliningrad',
    uuid: 'uuid-123',
  });
  assert.equal(mp3Key, 'hall-inbox/MIC-02/20261207_071530_uuid-123.mp3');

  const scopedPolicy = JSON.parse(
    buildTimewebHallInboxIamPolicy('my-salon-bucket', 'hall-inbox/', 'REC-01')
  );
  assert.deepEqual(scopedPolicy.Statement[0].Action, ['s3:PutObject']);
  assert.deepEqual(scopedPolicy.Statement[0].Resource, [
    'arn:aws:s3:::my-salon-bucket/hall-inbox/REC-01/*',
  ]);
});

test('probeAndConfigureHallBucketProtection: defaults to preserve (never re-enables versioning on deploy), supports suspended/enabled modes, deletes probe by VersionId, and falls back cleanly when unsupported', async () => {
  // Case 1a: Default preserve mode — bucket is Suspended -> NEVER calls PutBucketVersioningCommand
  const objects1 = new Map<string, { body: Buffer; versionId: string }>();
  const deletedProbeVersionIds: Array<string | undefined> = [];
  let versioningStatus1: 'Enabled' | 'Suspended' | undefined = 'Suspended';
  let putVersioningCalls = 0;
  const logs1: LogEntry[] = [];

  const supportedS3 = {
    send: async (cmd: any) => {
      const name = cmd?.constructor?.name;
      if (name === 'GetBucketVersioningCommand') {
        return { Status: versioningStatus1 };
      }
      if (name === 'PutBucketVersioningCommand') {
        putVersioningCalls += 1;
        versioningStatus1 = cmd.input.VersioningConfiguration.Status;
        return {};
      }
      if (name === 'PutObjectCommand') {
        const key = cmd.input.Key as string;
        if (cmd.input.IfNoneMatch === '*' && objects1.has(key)) {
          const err: any = new Error('PreconditionFailed');
          err.name = 'PreconditionFailed';
          err.Code = 'PreconditionFailed';
          err.$metadata = { httpStatusCode: 412 };
          throw err;
        }
        const versionId = `v-probe-${objects1.size + 1}`;
        objects1.set(key, { body: Buffer.from(cmd.input.Body), versionId });
        return { VersionId: versionId };
      }
      if (name === 'DeleteObjectCommand') {
        deletedProbeVersionIds.push(cmd.input.VersionId);
        objects1.delete(cmd.input.Key);
        return {};
      }
      return {};
    },
  };

  const prevEnvMode = process.env.S3_BUCKET_VERSIONING_MODE;
  delete process.env.S3_BUCKET_VERSIONING_MODE;

  try {
    const resPreserve = await probeAndConfigureHallBucketProtection({
      s3Client: supportedS3 as any,
      bucket: 'salon-hall-bucket',
      endpoint: 'https://s3.timeweb.cloud',
      inboxPrefix: 'hall-inbox/',
      appendLog: (type, module, message, details) => {
        logs1.push({
          id: `log-${logs1.length}`,
          timestamp: new Date().toISOString(),
          type,
          module,
          message,
          details,
        });
      },
    });

    assert.equal(resPreserve.s3Configured, true);
    assert.equal(resPreserve.conditionalWriteSupported, true);
    assert.equal(resPreserve.conditionalWriteStatusCode, 412);
    assert.equal(resPreserve.versioningSupported, true);
    assert.equal(resPreserve.versioningStatus, 'Suspended');
    assert.equal(resPreserve.versioningModeApplied, 'preserve');
    assert.equal(resPreserve.versioningChangedByApp, false);
    assert.equal(resPreserve.versioningEnabledByApp, false);
    assert.equal(putVersioningCalls, 0); // Manual console setting preserved!
    assert.equal(versioningStatus1, 'Suspended');
    assert.equal(objects1.size, 0);
    assert.equal(deletedProbeVersionIds.length, 1);
    assert.equal(deletedProbeVersionIds[0], 'v-probe-1'); // Probe deleted by exact VersionId
    assert.equal(logs1.length, 1);
    assert.equal(logs1[0].type, 'success');

    // Case 1b: Explicit desiredVersioningMode: 'enabled' -> calls PutBucketVersioning(Enabled)
    const resEnabled = await probeAndConfigureHallBucketProtection({
      s3Client: supportedS3 as any,
      bucket: 'salon-hall-bucket',
      endpoint: 'https://s3.timeweb.cloud',
      inboxPrefix: 'hall-inbox/',
      desiredVersioningMode: 'enabled',
    });
    assert.equal(resEnabled.versioningStatus, 'Enabled');
    assert.equal(resEnabled.versioningModeApplied, 'enabled');
    assert.equal(resEnabled.versioningChangedByApp, true);
    assert.equal(resEnabled.versioningEnabledByApp, true);
    assert.equal(versioningStatus1, 'Enabled');
    assert.equal(putVersioningCalls, 1);

    // Case 1c: Explicit desiredVersioningMode: 'suspended' -> calls PutBucketVersioning(Suspended)
    const resSuspended = await probeAndConfigureHallBucketProtection({
      s3Client: supportedS3 as any,
      bucket: 'salon-hall-bucket',
      endpoint: 'https://s3.timeweb.cloud',
      inboxPrefix: 'hall-inbox/',
      desiredVersioningMode: 'suspended',
    });
    assert.equal(resSuspended.versioningStatus, 'Suspended');
    assert.equal(resSuspended.versioningModeApplied, 'suspended');
    assert.equal(resSuspended.versioningChangedByApp, true);
    assert.equal(resSuspended.versioningEnabledByApp, false);
    assert.equal(versioningStatus1, 'Suspended');
    assert.equal(putVersioningCalls, 2);
  } finally {
    if (prevEnvMode === undefined) {
      delete process.env.S3_BUCKET_VERSIONING_MODE;
    } else {
      process.env.S3_BUCKET_VERSIONING_MODE = prevEnvMode;
    }
  }

  // Case 2: Provider rejects versioning & ignores If-None-Match: *
  const objects2 = new Map<string, Buffer>();
  const logs2: LogEntry[] = [];
  const unsupportedS3 = {
    send: async (cmd: any) => {
      const name = cmd?.constructor?.name;
      if (name === 'GetBucketVersioningCommand') {
        const err: any = new Error('NotImplemented');
        err.Code = 'NotImplemented';
        throw err;
      }
      if (name === 'PutObjectCommand') {
        objects2.set(cmd.input.Key, Buffer.from(cmd.input.Body));
        return {};
      }
      if (name === 'DeleteObjectCommand') {
        objects2.delete(cmd.input.Key);
        return {};
      }
      return {};
    },
  };

  const resUnsupported = await probeAndConfigureHallBucketProtection({
    s3Client: unsupportedS3 as any,
    bucket: 'salon-fallback-bucket',
    inboxPrefix: 'hall-inbox/',
    appendLog: (type, module, message, details) => {
      logs2.push({
        id: `log-${logs2.length}`,
        timestamp: new Date().toISOString(),
        type,
        module,
        message,
        details,
      });
    },
  });

  assert.equal(resUnsupported.conditionalWriteSupported, false);
  assert.equal(resUnsupported.conditionalWriteStatusCode, 200);
  assert.equal(resUnsupported.versioningSupported, false);
  assert.equal(resUnsupported.versioningStatus, 'Unsupported');
  assert.ok(resUnsupported.protectionSummary.includes('hall-inbox/${device_id}/YYYYMMDD_HHMMSS_${uuid}<ext>'));
  assert.equal(objects2.size, 0);
  assert.equal(logs2.length, 1);
  assert.equal(logs2[0].type, 'warning');
});

test('PUT/POST /api/hall/recorder/upload: same filename twice from same device creates 2 objects, SHA-256 duplicate returns 409, key collision returns 412', async () => {
  const issued = generateHallRecorderKeyPair({
    hallId: 'hall-main',
    deviceId: 'REC-01',
    defaultHallSource: 'dictaphone',
    inboxPrefix: 'hall-inbox/',
  });

  let storeState: AppDatabase = {
    calls: [],
    logs: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: { apiVersion: 'json_rpc', token: '', webhookUrl: '', autoImport: false, active: false },
      vk: { token: '', chatId: '', enabled: false, template: '' },
      yclients: { partnerToken: '', userToken: '', salonId: '', enabled: false },
      hallRecorderAuth: issued.config,
    },
  };

  const mockBucket = new Map<string, { body: Buffer; metadata: Record<string, string>; ifNoneMatch?: string }>();
  const systemLogs: LogEntry[] = [];
  const uuidQueue = [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '11111111-1111-4111-8111-111111111111', // deliberate key collision test (same timestamp + uuid)
  ];

  const app = express();
  app.use(
    '/api/hall',
    createHallRouter({
      readDb: () => storeState,
      writeDb: (next) => {
        storeState = next;
      },
      readConfigStore: async () => storeState,
      writeConfigStore: async (next) => {
        storeState = next;
      },
      appendLog: (type, module, message, details) => {
        systemLogs.push({
          id: `sys-${systemLogs.length}`,
          timestamp: new Date().toISOString(),
          type,
          module,
          message,
          details,
        });
      },
      saveAudioToCache: () => {},
      triggerPipeline: () => {},
      sendVkAlert: async () => {},
      runInboxPollNow: async () => ({
        polledAt: new Date().toISOString(),
        inboxPrefix: 'hall-inbox/',
        configured: true,
        scannedCount: 0,
        processedCount: 0,
        awaitingConfirmationCount: 0,
        duplicateCount: 0,
        failedCount: 0,
        outcomes: [],
        errors: [],
      }),
      getSalonName: () => 'Test Salon',
      generateUuid: () => uuidQueue.shift() || '99999999-9999-4999-8999-999999999999',
      getRecorderS3Client: () => ({
        bucket: 'salon-hall-bucket',
        s3: {
          send: async (cmd: any) => {
            const key = cmd.input.Key as string;
            if (cmd.input.IfNoneMatch === '*' && mockBucket.has(key)) {
              const err: any = new Error('At least one of the pre-conditions you specified did not hold');
              err.name = 'PreconditionFailed';
              err.Code = 'PreconditionFailed';
              err.$metadata = { httpStatusCode: 412 };
              throw err;
            }
            mockBucket.set(key, {
              body: Buffer.from(cmd.input.Body),
              metadata: cmd.input.Metadata || {},
              ifNoneMatch: cmd.input.IfNoneMatch,
            });
            return {};
          },
        },
      }),
    })
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/api/hall/recorder/upload`;
    const authHeader = `Bearer ${issued.plainKeyId}:${issued.plainSecretKey}`;

    const wav1 = createMockWavBuffer({ durationSeconds: 45, dataTagPayload: 'take-1-same-filename' });
    const wav2 = createMockWavBuffer({ durationSeconds: 45, dataTagPayload: 'take-2-same-filename' });
    const wav3 = createMockWavBuffer({ durationSeconds: 45, dataTagPayload: 'take-3-collision-test' });

    // 1. First upload via PUT raw binary with identical filename REC_20261207_091530.wav (no explicit device_id -> from token)
    const res1 = await fetch(baseUrl, {
      method: 'PUT',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'audio/wav',
        'X-Filename': 'REC_20261207_091530.wav',
        'X-Started-At': '2026-12-07T09:15:30+04:00',
      },
      body: new Uint8Array(wav1),
    });
    assert.equal(res1.status, 201);
    const body1: any = await res1.json();
    assert.equal(body1.deviceId, 'REC-01');
    assert.equal(body1.ifNoneMatch, '*');
    assert.equal(
      body1.s3Key,
      'hall-inbox/REC-01/20261207_091530_11111111-1111-4111-8111-111111111111.wav'
    );

    // Register processed call record in DB with wav1 SHA-256 (simulating poller ingestion)
    storeState.calls.push({
      call_id: 'hall-ingested-1',
      timestamp: '2026-12-07T05:15:30.000Z',
      duration_seconds: 45,
      model_used: 'GigaChat:Ultra',
      transcript: 'ok',
      summary: 'ok',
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
      status: 'completed',
      source: 'hall',
      hall_source: 'dictaphone',
      audio_sha256: body1.sha256,
    });

    // 2. Second upload with the EXACT SAME filename from the SAME device (different audio content) -> must create a 2nd distinct object
    const res2 = await fetch(baseUrl, {
      method: 'PUT',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'audio/wav',
        'X-Filename': 'REC_20261207_091530.wav',
        'X-Started-At': '2026-12-07T09:15:30+04:00',
      },
      body: new Uint8Array(wav2),
    });
    assert.equal(res2.status, 201);
    const body2: any = await res2.json();
    assert.notEqual(body2.s3Key, body1.s3Key);
    assert.equal(
      body2.s3Key,
      'hall-inbox/REC-01/20261207_091530_22222222-2222-4222-8222-222222222222.wav'
    );
    assert.equal(mockBucket.size, 2);
    assert.equal(mockBucket.get(body1.s3Key)?.body.equals(wav1), true);
    assert.equal(mockBucket.get(body2.s3Key)?.body.equals(wav2), true);
    assert.equal(mockBucket.get(body1.s3Key)?.ifNoneMatch, '*');
    assert.equal(mockBucket.get(body2.s3Key)?.ifNoneMatch, '*');

    // 3. Re-uploading wav1 bytes (SHA-256 duplicate) -> still rejected with 409 Conflict
    const formDup = new FormData();
    formDup.append('file', new Blob([new Uint8Array(wav1)], { type: 'audio/wav' }), 'REC_20261207_091530.wav');
    const resDup = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: authHeader },
      body: formDup,
    });
    assert.equal(resDup.status, 409);
    const bodyDup: any = await resDup.json();
    assert.equal(bodyDup.errorCode, 'duplicate_sha256');
    assert.equal(bodyDup.duplicateCallId, 'hall-ingested-1');

    // 4. Forced key collision (same timestamp + uuid as body1.s3Key) -> S3 If-None-Match: * blocks overwrite and returns 412
    const resCollision = await fetch(baseUrl, {
      method: 'PUT',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'audio/wav',
        'X-Filename': 'REC_20261207_091530.wav',
        'X-Started-At': '2026-12-07T09:15:30+04:00',
      },
      body: new Uint8Array(wav3),
    });
    assert.equal(resCollision.status, 412);
    const bodyCollision: any = await resCollision.json();
    assert.equal(bodyCollision.errorCode, 'precondition_failed_412');
    assert.equal(bodyCollision.s3Key, body1.s3Key);
    // Original object at body1.s3Key remained untouched
    assert.equal(mockBucket.get(body1.s3Key)?.body.equals(wav1), true);
    assert.ok(systemLogs.some((l) => l.type === 'warning' && l.message.includes('412')));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('hall RBAC: /api/hall/audio/batch, /confirm, /inbox/status, and session /recorder/upload allow admin/manager and reject operator/viewer (403)', async () => {
  let storeState: AppDatabase = {
    calls: [
      {
        call_id: 'hall-confirm-1',
        timestamp: '2026-12-07T08:00:00.000Z',
        duration_seconds: 60,
        model_used: 'GigaChat:Ultra',
        transcript: 'Ожидает подтверждения',
        summary: 'Ожидает подтверждения',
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
        status: 'needs_transcription',
        source: 'hall',
        hall_source: 'dictaphone',
        requires_confirmation: true,
        started_at_parse_status: 'manual_required',
        salon_id: 'default',
      },
    ],
    logs: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: { apiVersion: 'json_rpc', token: '', webhookUrl: '', autoImport: false, active: false },
      vk: { token: '', chatId: '', enabled: false, template: '' },
      yclients: { partnerToken: '', userToken: '', salonId: '', enabled: false },
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/hall',
    createHallRouter({
      readDb: () => storeState,
      writeDb: (next) => {
        storeState = next;
      },
      readConfigStore: async () => storeState,
      writeConfigStore: async (next) => {
        storeState = next;
      },
      auditAccess: async () => {},
      appendLog: () => {},
      saveAudioToCache: () => {},
      triggerPipeline: () => {},
      sendVkAlert: async () => {},
      runInboxPollNow: async () => ({
        polledAt: new Date().toISOString(),
        inboxPrefix: 'hall-inbox/',
        configured: true,
        scannedCount: 0,
        processedCount: 0,
        awaitingConfirmationCount: 0,
        duplicateCount: 0,
        failedCount: 0,
        outcomes: [],
      }),
      getSalonName: () => 'Test Salon',
    })
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/api/hall`;
    const wavOperator = createMockWavBuffer({ durationSeconds: 30, dataTagPayload: 'rbac-operator-wav' });
    const wavManager = createMockWavBuffer({ durationSeconds: 30, dataTagPayload: 'rbac-manager-wav' });

    for (const forbiddenRole of ['operator', 'viewer'] as const) {
      const batchForm = new FormData();
      batchForm.append('files', new Blob([new Uint8Array(wavOperator)], { type: 'audio/wav' }), 'REC_20261207_091530.wav');
      const resBatch = await fetch(`${base}/audio/batch`, {
        method: 'POST',
        headers: { 'x-user-role': forbiddenRole },
        body: batchForm,
      });
      assert.equal(resBatch.status, 403, `POST /audio/batch should forbid ${forbiddenRole}`);

      const resConfirm = await fetch(`${base}/audio/hall-confirm-1/confirm`, {
        method: 'POST',
        headers: { 'x-user-role': forbiddenRole, 'Content-Type': 'application/json' },
        body: JSON.stringify({ started_at: '2026-12-07T09:15:00+04:00' }),
      });
      assert.equal(resConfirm.status, 403, `POST /audio/:id/confirm should forbid ${forbiddenRole}`);

      const resStatus = await fetch(`${base}/inbox/status`, {
        headers: { 'x-user-role': forbiddenRole },
      });
      assert.equal(resStatus.status, 403, `GET /inbox/status should forbid ${forbiddenRole}`);

      const resRecSession = await fetch(`${base}/recorder/upload`, {
        method: 'PUT',
        headers: {
          'x-user-role': forbiddenRole,
          'Content-Type': 'audio/wav',
          'X-Filename': 'REC_20261207_091530.wav',
        },
        body: new Uint8Array(wavOperator),
      });
      assert.equal(resRecSession.status, 403, `PUT /recorder/upload session should forbid ${forbiddenRole}`);
    }

    // Manager role succeeds on batch, status, and confirm
    const mgrForm = new FormData();
    mgrForm.append('files', new Blob([new Uint8Array(wavManager)], { type: 'audio/wav' }), 'REC_20261207_091530.wav');
    const resMgrBatch = await fetch(`${base}/audio/batch`, {
      method: 'POST',
      headers: { 'x-user-role': 'manager', 'x-salon-id': 'default' },
      body: mgrForm,
    });
    assert.equal(resMgrBatch.status, 200);
    const mgrBatchJson: any = await resMgrBatch.json();
    assert.equal(mgrBatchJson.summary.accepted, 1);

    const resMgrStatus = await fetch(`${base}/inbox/status`, {
      headers: { 'x-user-role': 'manager' },
    });
    assert.equal(resMgrStatus.status, 200);

    const resMgrConfirm = await fetch(`${base}/audio/hall-confirm-1/confirm`, {
      method: 'POST',
      headers: { 'x-user-role': 'manager', 'x-salon-id': 'default', 'Content-Type': 'application/json' },
      body: JSON.stringify({ started_at: '2026-12-07T09:15:00+04:00' }),
    });
    assert.equal(resMgrConfirm.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('hallSequentialPipelineQueue: strictly sequential FIFO execution (concurrency=1) for hall-inbox poller + /api/hall/audio/batch', async () => {
  let activeWorkers = 0;
  let maxConcurrentWorkers = 0;
  const trace: string[] = [];

  const sharedQueue = createHallSequentialPipelineQueue(async (callId, item) => {
    activeWorkers += 1;
    if (activeWorkers > maxConcurrentWorkers) maxConcurrentWorkers = activeWorkers;
    trace.push(`start:${item.channel}:${callId}`);
    await new Promise((r) => setTimeout(r, 12));
    if (callId.includes('fail-once')) {
      activeWorkers -= 1;
      trace.push(`error:${item.channel}:${callId}`);
      throw new Error('Simulated ASR error');
    }
    trace.push(`end:${item.channel}:${callId}`);
    activeWorkers -= 1;
  });

  let storeState: AppDatabase = {
    calls: [],
    logs: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: { apiVersion: 'json_rpc', token: '', webhookUrl: '', autoImport: false, active: false },
      vk: { token: '', chatId: '', enabled: false, template: '' },
      yclients: { partnerToken: '', userToken: '', salonId: '', enabled: false },
    },
  };

  const app = express();
  app.use(
    '/api/hall',
    createHallRouter({
      readDb: () => storeState,
      writeDb: (next) => {
        storeState = next;
      },
      readConfigStore: async () => storeState,
      writeConfigStore: async (next) => {
        storeState = next;
      },
      auditAccess: async () => {},
      appendLog: () => {},
      saveAudioToCache: () => {},
      triggerPipeline: (cid) => {
        sharedQueue.enqueue(cid, { channel: 'system' });
      },
      pipelineQueue: sharedQueue,
      sendVkAlert: async () => {},
      runInboxPollNow: async () => ({
        polledAt: new Date().toISOString(),
        inboxPrefix: 'hall-inbox/',
        configured: true,
        scannedCount: 0,
        processedCount: 0,
        awaitingConfirmationCount: 0,
        duplicateCount: 0,
        failedCount: 0,
        outcomes: [],
      }),
      getSalonName: () => 'Test Salon',
    })
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const form = new FormData();
    for (let i = 1; i <= 3; i += 1) {
      const wav = createMockWavBuffer({ durationSeconds: 40, dataTagPayload: `seq-batch-${i}` });
      form.append('files', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), `REC_20261207_09150${i}.wav`);
    }

    const resBatch = await fetch(`http://127.0.0.1:${port}/api/hall/audio/batch`, {
      method: 'POST',
      headers: { 'x-user-role': 'admin' },
      body: form,
    });
    assert.equal(resBatch.status, 200);
    const batchJson: any = await resBatch.json();
    assert.equal(batchJson.summary.accepted, 3);

    // Simultaneously simulate 3 files piled up in hall-inbox/
    const inboxObjects = new Map<string, { buffer: Buffer; contentType: string; metadata: Record<string, string> }>();
    for (let j = 1; j <= 3; j += 1) {
      inboxObjects.set(`hall-inbox/REC-02/REC_20261207_10150${j}.wav`, {
        buffer: createMockWavBuffer({ durationSeconds: 40, dataTagPayload: `seq-inbox-${j}` }),
        contentType: 'audio/wav',
        metadata: { 'hall-source': 'petlichka' },
      });
    }

    const mockAdapter: HallS3InboxAdapter = {
      bucket: 'test-bucket',
      keyPrefix: 'salon/',
      async listObjects(prefix) {
        return Array.from(inboxObjects.entries())
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => ({ key: k, size: v.buffer.length }));
      },
      async getObject(key) {
        const hit = inboxObjects.get(key);
        if (!hit) throw new Error(`Missing ${key}`);
        return hit;
      },
      async copyObject(src, dest) {
        const hit = inboxObjects.get(src);
        if (!hit) throw new Error(`Missing ${src}`);
        inboxObjects.set(dest, { ...hit });
      },
      async deleteObject(key) {
        inboxObjects.delete(key);
      },
    };

    let pollSeq = 0;
    const pollRes = await runHallInboxPollCycle({
      createS3Adapter: () => mockAdapter,
      getExistingCalls: () => storeState.calls,
      getDurationSeconds: () => 40,
      appendLog: () => {},
      pipelineQueue: sharedQueue,
      ingestValidatedFile: async (params) => {
        pollSeq += 1;
        const callId = pollSeq === 1 ? 'inbox-fail-once-1' : `inbox-call-${pollSeq}`;
        storeState.calls.push({
          call_id: callId,
          timestamp: params.startedAt || '2026-12-07T06:15:00.000Z',
          duration_seconds: 40,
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
          hall_source: params.hallSource,
          audio_sha256: params.validation.sha256,
        });
        return { callId, startedAt: params.startedAt, requiresConfirmation: false };
      },
    });
    assert.equal(pollRes.processedCount, 3);

    await sharedQueue.waitForIdle();
    const finalStatus = sharedQueue.getStatus();

    // Strict concurrency=1 across all 6 jobs (3 manual_batch + 3 s3_inbox), resilient across error on job 4
    assert.equal(maxConcurrentWorkers, 1);
    assert.equal(finalStatus.peakConcurrent, 1);
    assert.equal(finalStatus.processedCount, 5);
    assert.equal(finalStatus.failedCount, 1);
    assert.equal(finalStatus.pendingCount, 0);
    assert.equal(trace.length, 12);

    // Every start/end pair is strictly non-overlapping (start[2*k] -> end/error[2*k+1])
    for (let k = 0; k < 6; k += 1) {
      assert.ok(trace[2 * k].startsWith('start:'));
      assert.ok(trace[2 * k + 1].startsWith('end:') || trace[2 * k + 1].startsWith('error:'));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function createMockM4aBuffer(payloadTag = 'm4a-hall-recording'): Buffer {
  // Valid ISO BMFF / MP4 ftyp header: size=32 (0x00000020), type='ftyp', brand='M4A '
  const header = Buffer.from([
    0x00, 0x00, 0x00, 0x20,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x4d, 0x34, 0x41, 0x20, // M4A 
    0x00, 0x00, 0x00, 0x00, // minor_version
    0x4d, 0x34, 0x41, 0x20, // compatible_brand: M4A 
    0x6d, 0x70, 0x34, 0x32, // compatible_brand: mp42
    0x69, 0x73, 0x6f, 0x6d, // compatible_brand: isom
    0x00, 0x00, 0x00, 0x00,
  ]);
  return Buffer.concat([header, Buffer.from(payloadTag, 'utf8')]);
}

test('M4A: detectHallAudioFormat recognizes ftyp signature (magic-byte priority) and rejects text/probe/fake files', () => {
  const m4aBuf = createMockM4aBuffer('dictaphone-shift-1');

  assert.equal(detectHallAudioFormat('REC_20261207_101500.m4a', 'audio/mp4', m4aBuf), 'm4a');
  assert.equal(detectHallAudioFormat('REC_20261207_101500.M4A', 'audio/x-m4a', m4aBuf), 'm4a');
  assert.equal(detectHallAudioFormat('REC_20261207_101500.mp4', 'audio/m4a', m4aBuf), 'm4a');
  // Приоритет — магические байты ftyp независимо от расширения/MIME
  assert.equal(detectHallAudioFormat('raw_upload.bin', 'application/octet-stream', m4aBuf), 'm4a');
  assert.equal(detectHallAudioFormat('no_extension', undefined, m4aBuf), 'm4a');

  // Предохранитель от Ogg/FLAC и невалидных/текстовых файлов
  const probeText = Buffer.from('probe check ok\n', 'utf8');
  assert.equal(detectHallAudioFormat('_probe.txt', 'text/plain', probeText), null);
  assert.equal(detectHallAudioFormat('fake_text.m4a', 'audio/mp4', probeText), null);
  const oggBuf = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.from('ftyp', 'ascii'), Buffer.alloc(16)]);
  assert.equal(detectHallAudioFormat('voice.ogg', 'audio/ogg', oggBuf), null);
});

test('M4A: validateHallAudioFile accepts M4A, enforces SHA-256 dedup & limits, and rejects _probe.txt with updated message', () => {
  const m4aBuf = createMockM4aBuffer('unique-m4a-record-01');
  const ok = validateHallAudioFile({
    filename: '20261207_113000_dictaphone.m4a',
    mimeType: 'audio/mp4',
    buffer: m4aBuf,
    existingCalls: [],
    durationSecondsOverride: 600,
  });

  assert.equal(ok.valid, true);
  assert.equal(ok.format, 'm4a');
  assert.equal(ok.durationSeconds, 600);
  assert.equal(ok.segmentCount, 1);

  // Дедупликация по SHA-256 работает для M4A
  const dup = validateHallAudioFile({
    filename: '20261207_113000_dictaphone_copy.m4a',
    mimeType: 'audio/x-m4a',
    buffer: m4aBuf,
    existingCalls: [{ call_id: 'hall-m4a-existing', audio_sha256: ok.sha256 } as CallRecord],
    durationSecondsOverride: 600,
  });
  assert.equal(dup.valid, false);
  assert.equal(dup.errorCode, 'duplicate_sha256');
  assert.equal(dup.format, 'm4a');

  // Лимит 13 часов работает для M4A
  const tooLong = validateHallAudioFile({
    filename: 'forgotten_dictaphone.m4a',
    mimeType: 'audio/mp4',
    buffer: m4aBuf,
    existingCalls: [],
    durationSecondsOverride: HALL_MAX_DURATION_SECONDS + 120,
  });
  assert.equal(tooLong.valid, false);
  assert.equal(tooLong.errorCode, 'duration_exceeded_13h');
  assert.equal(tooLong.format, 'm4a');

  // Лимит сегментов работает для M4A
  const tooManySegs = validateHallAudioFile({
    filename: 'too_many_segments.m4a',
    mimeType: 'audio/mp4',
    buffer: m4aBuf,
    existingCalls: [],
    durationSecondsOverride: 36000,
    maxSegmentsOverride: 5,
  });
  assert.equal(tooManySegs.valid, false);
  assert.equal(tooManySegs.errorCode, 'segments_exceeded');

  // _probe.txt и произвольный текст отклоняются с обновлённым сообщением
  const probeRejected = validateHallAudioFile({
    filename: '_probe.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('s3-health-probe-text', 'utf8'),
    existingCalls: [],
    durationSecondsOverride: 10,
  });
  assert.equal(probeRejected.valid, false);
  assert.equal(probeRejected.errorCode, 'invalid_format');
  assert.match(probeRejected.errorMessage || '', /Принимаются только аудиозаписи WAV, MP3 и M4A\./);

  // Ключ рекордера в S3 сохраняет расширение .m4a
  const s3Key = buildHallInboxRecorderS3Key({
    inboxPrefix: 'hall-inbox/',
    deviceId: 'dictaphone-01',
    filename: 'REC_20261207_113000.m4a',
    startedAt: '2026-12-07T07:30:00.000Z',
    timeZone: 'Europe/Samara',
    uuid: '11111111-2222-3333-4444-555555555555',
  });
  assert.equal(
    s3Key,
    'hall-inbox/dictaphone-01/20261207_113000_11111111-2222-3333-4444-555555555555.m4a'
  );
});

test('M4A: S3 inbox poller ingests M4A dictaphone file without quarantining it while sending _probe.txt to failed/', async () => {
  const m4aBuf = createMockM4aBuffer('poller-m4a-payload');
  const objects = new Map<string, S3InboxDownloadedObject>([
    [
      'hall-inbox/dictaphone-01/REC_20261207_120500.m4a',
      {
        buffer: m4aBuf,
        contentType: 'application/octet-stream',
        metadata: { 'hall-source': 'dictaphone', 'hall-id': 'hall-1' },
      },
    ],
    [
      'hall-inbox/_probe.txt',
      {
        buffer: Buffer.from('probe-file-content', 'utf8'),
        contentType: 'text/plain',
      },
    ],
  ]);

  const adapter: HallS3InboxAdapter = {
    bucket: 'test-bucket',
    keyPrefix: 'salon/',
    async listObjects(prefix) {
      return Array.from(objects.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => ({ key: k, size: v.buffer.length }));
    },
    async getObject(key) {
      const hit = objects.get(key);
      if (!hit) throw new Error(`Not found: ${key}`);
      return hit;
    },
    async copyObject(src, dest) {
      const hit = objects.get(src);
      if (!hit) throw new Error(`Not found: ${src}`);
      objects.set(dest, { ...hit });
    },
    async deleteObject(key) {
      objects.delete(key);
    },
  };

  let ingestedMime = '';
  let ingestedFormat = '';
  const pollRes = await runHallInboxPollCycle({
    createS3Adapter: () => adapter,
    getExistingCalls: () => [],
    getDurationSeconds: () => 95,
    appendLog: () => {},
    ingestValidatedFile: async (params) => {
      ingestedMime = params.mimeType;
      ingestedFormat = params.validation.format || '';
      return { callId: 'hall-m4a-polled-1', startedAt: params.startedAt, requiresConfirmation: false };
    },
  });

  assert.equal(pollRes.processedCount, 1);
  assert.equal(pollRes.failedCount, 1);
  assert.equal(ingestedFormat, 'm4a');
  assert.equal(ingestedMime, 'audio/mp4');

  const remainingKeys = Array.from(objects.keys());
  assert.ok(remainingKeys.some((k) => k.startsWith('hall-inbox/failed/') && k.endsWith('_probe.txt')));
  assert.ok(!remainingKeys.some((k) => k.startsWith('hall-inbox/failed/') && k.endsWith('.m4a')));
});

test('M4A: real ffmpeg duration, WAV 16kHz mono conversion, hall pipeline conversion, and GigaASR routing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hall-m4a-test-'));
  try {
    const m4aPath = path.join(tmpDir, 'sample.m4a');
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=0.6',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
        '-movflags',
        '+faststart',
        m4aPath,
      ],
      { stdio: 'pipe', timeout: 15000 }
    );

    const realM4aBuf = fs.readFileSync(m4aPath);
    assert.ok(realM4aBuf.length > 100);

    // 1. Валидация формата
    assert.equal(detectHallAudioFormat('dictaphone_20261207_120000.m4a', 'audio/mp4', realM4aBuf), 'm4a');
    const validated = validateHallAudioFile({
      filename: 'dictaphone_20261207_120000.m4a',
      mimeType: 'audio/mp4',
      buffer: realM4aBuf,
      existingCalls: [],
    });
    assert.equal(validated.valid, true);
    assert.equal(validated.format, 'm4a');
    assert.ok(validated.durationSeconds > 0 && validated.durationSeconds <= 2);

    // 2. Определение длительности через getAudioDuration (ffprobe/ffmpeg)
    const duration = getAudioDuration(realM4aBuf);
    assert.ok(duration > 0 && duration <= 2);

    // 3. Конвертация в WAV 16кГц моно через speechkit.convertToWav16kMono
    const wav16k = convertToWav16kMono(realM4aBuf);
    assert.ok(wav16k && wav16k.length > 44);
    assert.equal(wav16k.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wav16k.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(wav16k.readUInt16LE(22), 1); // mono
    assert.equal(wav16k.readUInt32LE(24), 16000); // 16 kHz

    // 4. Конвертация в зальном пайплайне (hallAudioPipeline.convertHallAudioToWavPcm16k)
    const hallConverted = convertHallAudioToWavPcm16k(realM4aBuf, undefined, { forceMono: true });
    assert.equal(hallConverted.channels, 1);
    assert.equal(hallConverted.wavBuffer.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(hallConverted.wavBuffer.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(hallConverted.wavBuffer.readUInt16LE(22), 1);
    assert.equal(hallConverted.wavBuffer.readUInt32LE(24), 16000);

    // 5. GigaASR маршрутизация: detectAudioFormat остаётся нетронутым, но resolveGigaAmFileMeta определяет m4a -> audio/mp4
    //    даже без MIME, гарантируя прохождение через convertToWav16kMono до отправки в Cloud.ru
    const rawFormat = detectAudioFormat(realM4aBuf);
    assert.equal(rawFormat, 'mp3');
    const gigaMeta = resolveGigaAmFileMeta(rawFormat, 'application/octet-stream', realM4aBuf);
    assert.deepEqual(gigaMeta, { ext: 'm4a', mime: 'audio/mp4' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Task A: parseStartedAtFromFilename parses dictaphone YYMMDD_HHMMSS with Cyrillic/Latin prefixes and preserves regressions', () => {
  // Реальный кейс из инцидента: Голос 261216_143512.m4a -> 16.12.2026 14:35:12 Europe/Samara (UTC+4)
  const dictaphoneRu = parseStartedAtFromFilename('Голос 261216_143512.m4a', 'Europe/Samara');
  assert.equal(dictaphoneRu.parsed, true);
  assert.equal(dictaphoneRu.startedAt, '2026-12-16T10:35:12.000Z');
  assert.equal(dictaphoneRu.startedAtLocal, '2026-12-16T14:35:12+04:00');
  assert.equal(dictaphoneRu.startedAtTimezone, 'Europe/Samara');
  assert.equal(dictaphoneRu.startedAtOffset, '+04:00');
  assert.equal(dictaphoneRu.matchedPattern, '2026-12-16 14:35:12');

  // Произвольные префиксы кириллицей и латиницей + 4-значный год и разделители
  for (const name of [
    'Voice 261216_143512.m4a',
    'Запись 261216_143512.wav',
    'REC-OK_261216_143512.m4a',
    'Голос 20261216_143512.m4a',
    'Запись_26-12-16_14-35-12.m4a',
  ]) {
    const parsed = parseStartedAtFromFilename(name, 'Europe/Samara');
    assert.equal(parsed.parsed, true, `Expected ${name} to parse`);
    assert.equal(parsed.startedAt, '2026-12-16T10:35:12.000Z', `Wrong UTC for ${name}`);
    assert.equal(parsed.startedAtLocal, '2026-12-16T14:35:12+04:00', `Wrong local ISO for ${name}`);
  }

  // Регрессии: существующие форматы REC_YYYYMMDD_HHMMSS, PC-рекордер seg_YYYYMMDD_HHMM_rx1, явная метка UTC (Z)
  const rec = parseStartedAtFromFilename('REC_20261207_091530.wav', 'Europe/Samara');
  assert.equal(rec.parsed, true);
  assert.equal(rec.startedAt, '2026-12-07T05:15:30.000Z');

  const pcSeg = parseStartedAtFromFilename('seg_20261207_0915_rx1.wav', 'Europe/Samara');
  assert.equal(pcSeg.parsed, true);
  assert.equal(pcSeg.startedAt, '2026-12-07T05:15:00.000Z');

  const utcLabeled = parseStartedAtFromFilename('REC_20261216_103512Z.wav', 'Europe/Samara');
  assert.equal(utcLabeled.parsed, true);
  assert.equal(utcLabeled.startedAt, '2026-12-16T10:35:12.000Z');

  // Несуществующие календарные даты и файлы без даты отклоняются
  assert.equal(parseStartedAtFromFilename('Голос 260230_143512.m4a', 'Europe/Samara').parsed, false);
  assert.equal(parseStartedAtFromFilename('Голос 261301_143512.m4a', 'Europe/Samara').parsed, false);
  assert.equal(parseStartedAtFromFilename('voice_note.m4a', 'Europe/Samara').parsed, false);
  assert.equal(parseStartedAtFromFilename('Голос без даты.m4a', 'Europe/Samara').parsed, false);
});

test('Task A: S3 inbox poller ingests "Голос 261216_143512.m4a" without manual started_at confirmation', async () => {
  const m4aBuf = createMockM4aBuffer('dictaphone-cyrillic-yymmdd');
  const objects = new Map<string, S3InboxDownloadedObject>([
    [
      'hall-inbox/dictaphone-01/Голос 261216_143512.m4a',
      {
        buffer: m4aBuf,
        contentType: 'audio/mp4',
        metadata: { 'hall-source': 'dictaphone', 'hall-id': 'hall-1' },
      },
    ],
  ]);

  const adapter: HallS3InboxAdapter = {
    bucket: 'test-bucket',
    keyPrefix: 'salon/',
    async listObjects(prefix) {
      return Array.from(objects.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => ({ key: k, size: v.buffer.length }));
    },
    async getObject(key) {
      const hit = objects.get(key);
      if (!hit) throw new Error(`Not found: ${key}`);
      return hit;
    },
    async copyObject(src, dest) {
      const hit = objects.get(src);
      if (!hit) throw new Error(`Not found: ${src}`);
      objects.set(dest, { ...hit });
    },
    async deleteObject(key) {
      objects.delete(key);
    },
  };

  let capturedStartedAt: string | undefined;
  let capturedRequiresConfirmation: boolean | undefined;

  const pollRes = await runHallInboxPollCycle({
    createS3Adapter: () => adapter,
    getExistingCalls: () => [],
    getDurationSeconds: () => 42,
    appendLog: () => {},
    ingestValidatedFile: async (params) => {
      capturedStartedAt = params.startedAt;
      capturedRequiresConfirmation = !params.startedAtParsed;
      return {
        callId: 'hall-dictaphone-cyrillic-1',
        startedAt: params.startedAt,
        requiresConfirmation: !params.startedAtParsed,
      };
    },
  });

  assert.equal(pollRes.processedCount, 1);
  assert.equal(pollRes.awaitingConfirmationCount, 0);
  assert.equal(capturedRequiresConfirmation, false);
  assert.equal(capturedStartedAt, '2026-12-16T10:35:12.000Z');
});

test('Task B: no_speech detection, CallRecord builder, daily report stats exclusion, and list sorting', () => {
  // 1. Вердикты ASR об отсутствии речи распознаются, а технические ошибки STT — нет
  assert.equal(isAsrNoSpeechMessage(HALL_NO_SPEECH_TRANSCRIPT), true);
  assert.equal(isHallTranscriptNoSpeech('', HALL_NO_SPEECH_TRANSCRIPT), true);
  assert.equal(isHallTranscriptNoSpeech(HALL_NO_SPEECH_TRANSCRIPT), true);
  assert.equal(isHallTranscriptNoSpeech('[00:00:02] [музыка] [тишина]'), true);
  assert.equal(isHallTranscriptNoSpeech('', 'HTTP 503 Service Unavailable'), false);
  assert.equal(isHallTranscriptNoSpeech('[00:00:03] Менеджер: Добрый день! Подсказать по маникюру?'), false);

  // 2. buildHallNoSpeechCallUpdate не выставляет оценку, резюме, Next Steps, теги и класс консультации
  const noSpeechPatch = buildHallNoSpeechCallUpdate({
    transcript: HALL_NO_SPEECH_TRANSCRIPT,
    engine: 'gigaam_v3',
  });
  assert.equal(noSpeechPatch.status, 'no_speech');
  assert.equal(noSpeechPatch.hall_status_label, HALL_NO_SPEECH_STATUS_LABEL);
  assert.equal(noSpeechPatch.operator_score, null);
  assert.equal(noSpeechPatch.summary, '');
  assert.deepEqual(noSpeechPatch.tags, []);
  assert.deepEqual(noSpeechPatch.next_steps, []);
  assert.deepEqual(noSpeechPatch.recommendations, []);
  assert.equal(noSpeechPatch.hall_class, undefined);
  assert.equal(noSpeechPatch.hall_consultation, undefined);
  assert.equal(noSpeechPatch.evaluation, undefined);
  assert.equal(noSpeechPatch.key_facts?.client_issue, HALL_NO_SPEECH_MESSAGE);

  // 3. Ежедневный отчёт и средний балл менеджеров полностью исключают no_speech
  const normalHallCall: CallRecord = {
    call_id: 'hall-normal-1',
    timestamp: '2026-12-16T08:00:00.000Z',
    duration_seconds: 180,
    model_used: 'GigaChat:Ultra',
    transcript: '[00:00:01] Менеджер: Здравствуйте, я Анна! Чем могу помочь?\n[00:00:05] Гость: Хочу записаться на маникюр.',
    summary: 'Консультация и запись на маникюр',
    booking_status: 'согласие',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'нейтральный',
      tone_manager: 'спокойный',
      call_outcome: 'запись',
      booking_status: 'согласие',
    },
    trigger_phrases: [],
    recommendations: [],
    operator_score: 9,
    operator_comment: 'Отлично',
    operator_name: 'Анна',
    status: 'completed',
    source: 'hall',
    hall_source: 'dictaphone',
    hall_class: 'H-D',
    hall_consultation: {
      hall_class: 'H-D',
      manager_name: 'Анна',
      overall_score: 9,
      role_confidence: 'high',
      summary: {
        service_interest: 'маникюр',
        objections: 'нет',
        manager_promises: 'нет',
        mentioned_services_prices: 'маникюр 2000',
        offered_upsells: 'уход',
        guest_mood: 'позитивное',
        consultation_outcome: 'запись',
        personal_details: 'не озвучено',
      },
      criteria: [],
      mistakes: [],
      next_steps: [],
      short_summary: 'Консультация и запись на маникюр',
      auditor_verdict: 'Отличная работа менеджера',
    },
  };

  const silentHallCall: CallRecord = {
    call_id: 'hall-no-speech-1',
    timestamp: '2026-12-16T10:35:12.000Z',
    duration_seconds: 55,
    model_used: 'GigaChat:Ultra',
    transcript: HALL_NO_SPEECH_TRANSCRIPT,
    summary: '',
    booking_status: 'не применимо',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'нейтральный',
      tone_manager: 'нейтральный',
      call_outcome: 'речь не обнаружена',
      booking_status: 'не применимо',
      client_issue: HALL_NO_SPEECH_MESSAGE,
    },
    trigger_phrases: [],
    recommendations: [],
    tags: [],
    next_steps: [],
    operator_score: null,
    operator_comment: '',
    operator_name: 'Анна',
    status: 'no_speech',
    source: 'hall',
    hall_source: 'dictaphone',
    hall_status_label: HALL_NO_SPEECH_STATUS_LABEL,
  };

  const report = aggregateDailyCallsReport(
    [normalHallCall, silentHallCall],
    '2026-12-16',
    { timeZone: 'Europe/Samara' }
  );
  assert.equal(report.totalCalls, 1);
  assert.equal(report.consultationsCount, 0);
  assert.equal(report.bookingsCount, 1);
  assert.equal(report.avgOperatorScore, 9);
  assert.equal(report.hallStats?.totalHallRecords, 1);
  assert.equal(report.hallStats?.avgEvaluatedScore, 9);

  // 4. В сортировке «проблемные / низкий балл» no_speech не поднимается наверх перед оценёнными записями
  const sortedProblematic = sortCallsPreservingHallClassRules(
    [silentHallCall, normalHallCall],
    'problematic'
  );
  assert.equal(sortedProblematic[0].call_id, 'hall-normal-1');
  assert.equal(sortedProblematic[1].call_id, 'hall-no-speech-1');
});




