/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  convertHallAudioToWavPcm16k,
  findOverlapPrefixCount,
  formatHallGlobalTimecode,
  mergeHallChannelUtterances,
  planHallSegments,
  probeAudioMediaInfo,
  segmentHallMonoWavTrack,
  splitHallStereoWavChannels,
  stitchHallSegmentTranscripts,
  transcribeHallAudioWithPipeline,
  transcribeHallPcPairWithPipeline,
} from '../hallAudioPipeline.js';
import { computeHallSttBillingStats } from '../callUtils.js';
import { refineTranscriptRoles } from '../transcriptUtils.js';
import { HALL_NO_SPEECH_TRANSCRIPT } from '../hallAudioIngestion.js';
import { analyzeWithGigaChat } from '../gigachat.js';
import type { CallRecord } from '../../types.js';

/**
 * Генерирует валидный PCM 16-bit WAV буфер с синусоидами заданных частот для моно или стерео.
 */
function buildSyntheticWav(options: {
  sampleRate: number;
  channels: 1 | 2;
  durationSec: number;
  leftFreqHz?: number;
  rightFreqHz?: number;
}): Buffer {
  const { sampleRate, channels, durationSec } = options;
  const leftFreq = options.leftFreqHz ?? 440;
  const rightFreq = options.rightFreqHz ?? 880;
  const numFrames = Math.floor(sampleRate * durationSec);
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numFrames; i++) {
    const t = i / sampleRate;
    const sampleL = Math.round(Math.sin(2 * Math.PI * leftFreq * t) * 14000);
    const offset = 44 + i * blockAlign;
    buf.writeInt16LE(sampleL, offset);
    if (channels === 2) {
      const sampleR = Math.round(Math.sin(2 * Math.PI * rightFreq * t) * 14000);
      buf.writeInt16LE(sampleR, offset + 2);
    }
  }
  return buf;
}

function measureWavRms(wavBuf: Buffer): number {
  const dataOffset = wavBuf.indexOf(Buffer.from('data')) + 8;
  let sumSq = 0;
  let count = 0;
  for (let off = dataOffset; off + 1 < wavBuf.length; off += 2) {
    const s = wavBuf.readInt16LE(off) / 32768;
    sumSq += s * s;
    count += 1;
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

test('convertHallAudioToWavPcm16k preserves stereo (2ch) at 16kHz PCM and converts mono to 1ch 16kHz PCM', () => {
  const stereo44k = buildSyntheticWav({ sampleRate: 44100, channels: 2, durationSec: 1.5 });
  const convertedStereo = convertHallAudioToWavPcm16k(stereo44k);
  assert.equal(convertedStereo.channels, 2, 'Stereo input must NOT be forced to mono');
  assert.ok(convertedStereo.durationSeconds >= 1.4 && convertedStereo.durationSeconds <= 1.7);
  // Check WAV header sample rate = 16000 Hz, channels = 2
  assert.equal(convertedStereo.wavBuffer.readUInt16LE(22), 2);
  assert.equal(convertedStereo.wavBuffer.readUInt32LE(24), 16000);

  const mono48k = buildSyntheticWav({ sampleRate: 48000, channels: 1, durationSec: 1.2 });
  const convertedMono = convertHallAudioToWavPcm16k(mono48k);
  assert.equal(convertedMono.channels, 1, 'Mono input stays mono 16kHz');
  assert.equal(convertedMono.wavBuffer.readUInt16LE(22), 1);
  assert.equal(convertedMono.wavBuffer.readUInt32LE(24), 16000);
});

test('splitHallStereoWavChannels uses ffmpeg channelsplit to isolate L and R mono tracks cleanly', () => {
  // Left channel has 440Hz tone, Right channel is silent (0Hz)
  const stereo = buildSyntheticWav({
    sampleRate: 16000,
    channels: 2,
    durationSec: 1.0,
    leftFreqHz: 440,
    rightFreqHz: 0,
  });

  const split = splitHallStereoWavChannels(stereo);
  assert.equal(split.leftWav.readUInt16LE(22), 1, 'Left split track must be mono');
  assert.equal(split.rightWav.readUInt16LE(22), 1, 'Right split track must be mono');
  assert.equal(split.leftWav.readUInt32LE(24), 16000);
  assert.equal(split.rightWav.readUInt32LE(24), 16000);

  const rmsL = measureWavRms(split.leftWav);
  const rmsR = measureWavRms(split.rightWav);
  assert.ok(rmsL > 0.2, `Expected strong signal on L channel, got RMS=${rmsL}`);
  assert.ok(rmsR < 0.01, `Expected silence on R channel, got RMS=${rmsR}`);
});

test('planHallSegments splits recordings > 30 min using default 1800s segments and 60s overlap', () => {
  // 25 min (1500s <= 1800s threshold) -> single segment
  const shortPlan = planHallSegments(1500);
  assert.equal(shortPlan.length, 1);
  assert.equal(shortPlan[0].startOffsetSec, 0);

  // 65 min (3900s > 1800s) with 1800s segments & 60s overlap -> step = 1740s -> offsets: 0, 1740, 3480
  const hourPlan = planHallSegments(3900);
  assert.equal(hourPlan.length, 3);
  assert.deepEqual(
    hourPlan.map((p) => ({ idx: p.segmentIndex, start: p.startOffsetSec, dur: p.durationSec })),
    [
      { idx: 1, start: 0, dur: 1800 },
      { idx: 2, start: 1740, dur: 1800 },
      { idx: 3, start: 3480, dur: 420 },
    ]
  );
  assert.equal(formatHallGlobalTimecode(1740), '[00:29:00]');
  assert.equal(formatHallGlobalTimecode(3665), '[01:01:05]');
});

test('segmentHallMonoWavTrack cuts real WAV with overlap and cleans temporary working directory', () => {
  const wav = buildSyntheticWav({ sampleRate: 16000, channels: 1, durationSec: 6.0 });
  const tempRoot = path.join(process.cwd(), 'temp', `hall-seg-test-${Date.now()}`);
  const chunks = segmentHallMonoWavTrack(wav, {
    thresholdSeconds: 3,
    segmentSeconds: 3,
    overlapSeconds: 1,
    tempDir: tempRoot,
  });

  // 6s audio, segment=3s, overlap=1s -> step=2s -> [0..3], [2..5], [4..6]
  assert.equal(chunks.length, 3);
  assert.deepEqual(
    chunks.map((c) => c.startOffsetSec),
    [0, 2, 4]
  );
  for (const ch of chunks) {
    assert.ok(ch.buffer.length > 44);
    assert.equal(ch.buffer.readUInt16LE(22), 1);
    assert.equal(ch.buffer.readUInt32LE(24), 16000);
  }
  // Subdirectory inside tempRoot must already be cleaned up
  assert.equal(fs.readdirSync(tempRoot).length, 0);
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('stitchHallSegmentTranscripts deduplicates overlap via hasSoftSubstringCoverage and preserves non-overlapping boundaries', () => {
  // Overlapping tail/head
  const stitchedOverlap = stitchHallSegmentTranscripts(
    [
      {
        segmentIndex: 1,
        startOffsetSec: 0,
        durationSec: 1200,
        channel: 'L',
        utterances: [
          { start: 5, text: 'Добрый день, салон красоты, проходите пожалуйста' },
          { start: 1175, text: 'Мы можем подобрать для вас удобное время на окрашивание в пятницу утром' },
        ],
      },
      {
        segmentIndex: 2,
        startOffsetSec: 1170,
        durationSec: 1200,
        channel: 'L',
        utterances: [
          // Duplicate phrase inside the 30s overlap window
          { start: 6, text: 'Мы можем подобрать для вас удобное время на окрашивание в пятницу утром' },
          { start: 40, text: 'Давайте я сразу запишу вас к мастеру Елене на одиннадцать часов' },
        ],
      },
    ],
    { speakerRole: 'Менеджер' }
  );

  assert.equal(stitchedOverlap.length, 3);
  assert.equal(stitchedOverlap[0].timecode, '[00:00:05]');
  assert.equal(stitchedOverlap[1].timecode, '[00:19:35]');
  assert.equal(stitchedOverlap[2].timecode, '[00:20:10]');
  assert.match(stitchedOverlap[2].text, /Елене/);

  // Non-overlapping boundary: must NOT delete any line ("лишняя пауза не страшна")
  const dropCountNoMatch = findOverlapPrefixCount(
    [
      {
        channel: 'mono',
        globalStartSec: 1190,
        timecode: '[00:19:50]',
        text: 'Спасибо за ожидание, сейчас уточню у мастера',
        segmentIndex: 1,
        seq: 0,
      },
    ],
    [
      {
        channel: 'mono',
        globalStartSec: 1205,
        timecode: '[00:20:05]',
        text: 'Подскажите стоимость мужской стрижки и укладки',
        segmentIndex: 2,
        seq: 0,
      },
    ]
  );
  assert.equal(dropCountNoMatch, 0);
});

test('transcribeHallAudioWithPipeline (stereo Schema v2): sequential L then R, role_source=channels, L=Менеджер, R=Гость, billing 2x, temp cleaned', async () => {
  const stereoWav = buildSyntheticWav({ sampleRate: 16000, channels: 2, durationSec: 5.0 });
  const callOrder: string[] = [];
  let activeCalls = 0;
  let maxConcurrentCalls = 0;
  const logs: Array<{ type: string; module: string; message: string }> = [];

  const result = await transcribeHallAudioWithPipeline({
    audioBuffer: stereoWav,
    callId: 'hall-stereo-test-1',
    hallSource: 'petlichka',
    deps: {
      thresholdSeconds: 3,
      segmentSeconds: 3,
      overlapSeconds: 1,
      segmentMaxRetries: 0,
      retryDelayMs: 0,
      appendLog: (type, module, message) => logs.push({ type, module, message }),
      transcribeMonoSegment: async (p) => {
        activeCalls += 1;
        maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
        callOrder.push(`${p.channel}:seg${p.segmentIndex}:skipRole=${p.skipRoleRefinement}`);
        await new Promise((r) => setTimeout(r, 5));
        activeCalls -= 1;

        if (p.channel === 'L' && p.segmentIndex === 1) {
          return {
            text: 'Добрый день! Чем могу помочь?',
            engine: 'yandex_speechkit',
            attemptedProvider: 'yandex_speechkit',
            timedUtterances: [{ start: 1, text: 'Добрый день! Чем могу помочь?' }],
          };
        }
        if (p.channel === 'L' && p.segmentIndex === 2) {
          return {
            text: 'Да, конечно, стоимость стрижки две тысячи рублей.',
            engine: 'yandex_speechkit',
            attemptedProvider: 'yandex_speechkit',
            timedUtterances: [{ start: 2, text: 'Да, конечно, стоимость стрижки две тысячи рублей.' }],
          };
        }
        if (p.channel === 'R' && p.segmentIndex === 1) {
          return {
            text: 'Здравствуйте, хочу узнать цену на стрижку.',
            engine: 'yandex_speechkit',
            attemptedProvider: 'yandex_speechkit',
            timedUtterances: [{ start: 2, text: 'Здравствуйте, хочу узнать цену на стрижку.' }],
          };
        }
        return {
          text: 'Отлично, запишите меня на завтра.',
          engine: 'yandex_speechkit',
          attemptedProvider: 'yandex_speechkit',
          timedUtterances: [{ start: 3, text: 'Отлично, запишите меня на завтра.' }],
        };
      },
    },
  });

  // Strict sequential ASR execution: max concurrency = 1, all L segments finish before R starts
  assert.equal(maxConcurrentCalls, 1, 'ASR must run strictly sequentially (concurrency = 1)');
  assert.deepEqual(callOrder, [
    'L:seg1:skipRole=true',
    'L:seg2:skipRole=true',
    'R:seg1:skipRole=true',
    'R:seg2:skipRole=true',
  ]);

  assert.equal(result.roleSource, 'channels');
  assert.equal(result.sttChannelsCount, 2);
  assert.equal(result.transcriptIncomplete, false);
  assert.equal(result.tempDirCleaned, true);

  // Billing must count both channels (2 * 5s = 10s)
  assert.equal(result.sttBilledSeconds, 10);
  assert.ok(
    logs.some((l) => l.module === 'hall' && l.message.includes('[Hall STT Billing]') && l.message.includes('каналов=2')),
    'Expected [Hall STT Billing] log entry for 2 channels'
  );

  // Chronological merge: [00:00:01] Менеджер -> [00:00:02] Гость -> [00:00:04] Менеджер -> [00:00:05] Гость
  const lines = result.transcript.split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[0], '[00:00:01] Менеджер: Добрый день! Чем могу помочь?');
  assert.equal(lines[1], '[00:00:02] Гость: Здравствуйте, хочу узнать цену на стрижку.');
  assert.equal(lines[2], '[00:00:04] Менеджер: Да, конечно, стоимость стрижки две тысячи рублей.');
  assert.equal(lines[3], '[00:00:05] Гость: Отлично, запишите меня на завтра.');
});

test('transcribeHallAudioWithPipeline fault tolerance: failed segment inserts marker and marks transcriptIncomplete=true without failing whole call', async () => {
  const monoWav = buildSyntheticWav({ sampleRate: 16000, channels: 1, durationSec: 6.0 });
  const attemptsBySeg: Record<number, number> = {};

  const result = await transcribeHallAudioWithPipeline({
    audioBuffer: monoWav,
    callId: 'hall-mono-fault-1',
    deps: {
      thresholdSeconds: 3,
      segmentSeconds: 3,
      overlapSeconds: 1,
      segmentMaxRetries: 1,
      retryDelayMs: 1,
      transcribeMonoSegment: async (p) => {
        attemptsBySeg[p.segmentIndex] = (attemptsBySeg[p.segmentIndex] || 0) + 1;
        if (p.segmentIndex === 2) {
          return {
            text: '',
            engine: 'none',
            attemptedProvider: 'gigaam_v3',
            error: 'Временный таймаут сегмента 2',
          };
        }
        if (p.segmentIndex === 1) {
          return {
            text: 'Добрый день, салон красоты, чем могу помочь?',
            engine: 'gigaam_v3',
            attemptedProvider: 'gigaam_v3',
            timedUtterances: [{ start: 0, text: 'Добрый день, салон красоты, чем могу помочь?' }],
          };
        }
        return {
          text: 'Спасибо большое, всего доброго, до встречи!',
          engine: 'gigaam_v3',
          attemptedProvider: 'gigaam_v3',
          timedUtterances: [{ start: 1, text: 'Спасибо большое, всего доброго, до встречи!' }],
        };
      },
    },
  });

  // Segment 2 was retried once (total 2 attempts), segments 1 and 3 succeeded
  assert.equal(attemptsBySeg[2], 2);
  assert.equal(result.roleSource, 'diarization');
  assert.equal(result.succeededSegmentsCount, 2);
  assert.equal(result.transcriptIncomplete, true);
  assert.equal(result.failedSegments.length, 1);
  assert.equal(result.failedSegments[0].segmentIndex, 2);
  assert.equal(result.tempDirCleaned, true);

  assert.match(result.transcript, /сегмент 2 не расшифрован/);
  assert.match(result.transcript, /\[00:00:00\]/);
  assert.match(result.transcript, /\[00:00:05\]/);
});

test('computeHallSttBillingStats aggregates 8h stereo (16h STT) and mono hall recordings accurately', () => {
  const sampleCalls: CallRecord[] = [
    {
      call_id: 'hall-8h-stereo',
      timestamp: '2026-12-07T05:15:30.000Z',
      duration_seconds: 8 * 3600,
      model_used: 'GigaChat:Ultra',
      transcript: '[00:00:01] Менеджер: Добрый день',
      summary: 'Смена 8ч',
      key_facts: { is_dispute: false, dispute_reason: null, promises: [], tone_client: 'нейтральный', tone_manager: 'нейтральный', call_outcome: 'консультация' },
      trigger_phrases: [],
      recommendations: [],
      operator_score: 9,
      operator_comment: 'Ок',
      status: 'completed',
      source: 'hall',
      hall_source: 'petlichka',
      role_source: 'channels',
      stt_channels_count: 2,
      stt_billed_seconds: 16 * 3600,
    },
    {
      call_id: 'hall-2h-mono',
      timestamp: '2026-12-07T14:00:00.000Z',
      duration_seconds: 2 * 3600,
      model_used: 'GigaChat:Ultra',
      transcript: '[00:00:01] Менеджер: Здравствуйте\n[00:19:30] сегмент 2 не расшифрован',
      summary: 'Смена 2ч',
      key_facts: { is_dispute: false, dispute_reason: null, promises: [], tone_client: 'нейтральный', tone_manager: 'нейтральный', call_outcome: 'консультация' },
      trigger_phrases: [],
      recommendations: [],
      operator_score: 8,
      operator_comment: 'Ок',
      status: 'completed',
      source: 'hall',
      hall_source: 'dictaphone',
      role_source: 'diarization',
      stt_channels_count: 1,
      stt_billed_seconds: 2 * 3600,
      transcript_incomplete: true,
    },
    {
      // Telephone call must NOT be counted in hallSttBilling
      call_id: 'phone-1',
      timestamp: '2026-12-07T10:00:00.000Z',
      duration_seconds: 600,
      model_used: 'GigaChat:Ultra',
      transcript: 'Менеджер: Алло',
      summary: 'Звонок',
      key_facts: { is_dispute: false, dispute_reason: null, promises: [], tone_client: 'нейтральный', tone_manager: 'нейтральный', call_outcome: 'запись' },
      trigger_phrases: [],
      recommendations: [],
      operator_score: 10,
      operator_comment: 'Ок',
      status: 'completed',
      source: 'phone',
    },
  ];

  const stats = computeHallSttBillingStats(sampleCalls);
  assert.equal(stats.callsCount, 2);
  assert.equal(stats.stereoCallsCount, 1);
  assert.equal(stats.monoCallsCount, 1);
  assert.equal(stats.incompleteCallsCount, 1);
  assert.equal(stats.totalSourceSeconds, 10 * 3600);
  assert.equal(stats.totalBilledSeconds, 18 * 3600);
  assert.equal(stats.totalBilledHours, 18);
});

test('refineTranscriptRoles preserves leading [HH:MM:SS] timecodes and failed segment markers', () => {
  const input = [
    '[00:00:05] Добрый день! Чем могу вам помочь?',
    '[00:19:30] сегмент 2 не расшифрован',
    '[00:20:00] Хотел записаться на завтра к мастеру.',
  ].join('\n');

  const refined = refineTranscriptRoles(input);
  const lines = refined.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\[00:00:05\] Менеджер:/);
  assert.equal(lines[1], '[00:19:30] сегмент 2 не расшифрован');
  assert.match(lines[2], /^\[00:20:00\] (Клиент|Менеджер):/);
});

test('mergeHallChannelUtterances sorts L and R utterances chronologically with stable tie-breaking', () => {
  const merged = mergeHallChannelUtterances(
    [
      {
        channel: 'L',
        speaker: 'Менеджер',
        globalStartSec: 1200,
        timecode: '[00:20:00]',
        text: 'Проходите, пожалуйста',
        segmentIndex: 2,
        seq: 0,
      },
    ],
    [
      {
        channel: 'R',
        speaker: 'Гость',
        globalStartSec: 60,
        timecode: '[00:01:00]',
        text: 'Спасибо, я на маникюр',
        segmentIndex: 1,
        seq: 0,
      },
    ]
  );

  assert.equal(
    merged,
    '[00:01:00] Гость: Спасибо, я на маникюр\n[00:20:00] Менеджер: Проходите, пожалуйста'
  );
});

test('probeAudioMediaInfo accurately reads channels and duration on synthetic WAV', () => {
  const tmpFile = path.join(process.cwd(), 'temp', `probe-test-${Date.now()}.wav`);
  fs.mkdirSync(path.dirname(tmpFile), { recursive: true });
  fs.writeFileSync(tmpFile, buildSyntheticWav({ sampleRate: 16000, channels: 2, durationSec: 2.0 }));
  try {
    const info = probeAudioMediaInfo(tmpFile);
    assert.equal(info.channels, 2);
    assert.ok(info.durationSeconds >= 1.9 && info.durationSeconds <= 2.1);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('Acceptance: stereo WAV from dictaphone is forced to mono (-ac 1), role_source="mixed", billing 1x, channelsplit NOT called; same WAV with petlichka -> channelsplit, role_source="channels", billing 2x', async () => {
  const stereoWav = buildSyntheticWav({ sampleRate: 16000, channels: 2, durationSec: 5.0 });

  // 1) Dictaphone stereo -> forced mono (-ac 1), role_source: 'mixed', billing x1, NO channelsplit
  let dictaphoneSplitCalled = false;
  const dictaphoneCapturedChannels: number[] = [];
  const dictaphoneResult = await transcribeHallAudioWithPipeline({
    audioBuffer: stereoWav,
    callId: 'hall-dictaphone-stereo-1',
    hallSource: 'dictaphone',
    deps: {
      thresholdSeconds: 30,
      splitStereoChannels: () => {
        dictaphoneSplitCalled = true;
        throw new Error('channelsplit MUST NOT be called for dictaphone');
      },
      transcribeMonoSegment: async (p) => {
        dictaphoneCapturedChannels.push(p.buffer.readUInt16LE(22));
        return {
          text: 'Добрый день! Хочу записаться на стрижку.',
          engine: 'yandex_speechkit',
          attemptedProvider: 'yandex_speechkit',
          timedUtterances: [{ start: 1, text: 'Добрый день! Хочу записаться на стрижку.' }],
        };
      },
    },
  });

  assert.equal(dictaphoneSplitCalled, false, 'channelsplit must NOT run for hall_source="dictaphone"');
  assert.deepEqual(dictaphoneCapturedChannels, [1], 'WAV sent to STT for dictaphone must be mono (-ac 1)');
  assert.equal(dictaphoneResult.roleSource, 'mixed');
  assert.equal(dictaphoneResult.channelsDetected, 2);
  assert.equal(dictaphoneResult.sttChannelsCount, 1);
  assert.equal(dictaphoneResult.sttBilledSeconds, 5, 'Dictaphone stereo must be billed 1x (5s)');

  // 2) Safety fallback: stereo WAV WITHOUT explicit hall_source -> treated as dictaphone (mono -ac 1, role_source: 'mixed', billing x1)
  let unspecifiedSplitCalled = false;
  const unspecifiedCapturedChannels: number[] = [];
  const unspecifiedResult = await transcribeHallAudioWithPipeline({
    audioBuffer: stereoWav,
    callId: 'hall-unspecified-stereo-1',
    deps: {
      thresholdSeconds: 30,
      splitStereoChannels: () => {
        unspecifiedSplitCalled = true;
        throw new Error('channelsplit MUST NOT be called when hallSource is omitted');
      },
      transcribeMonoSegment: async (p) => {
        unspecifiedCapturedChannels.push(p.buffer.readUInt16LE(22));
        return {
          text: 'Здравствуйте, можно на маникюр?',
          engine: 'yandex_speechkit',
          attemptedProvider: 'yandex_speechkit',
          timedUtterances: [{ start: 1, text: 'Здравствуйте, можно на маникюр?' }],
        };
      },
    },
  });

  assert.equal(unspecifiedSplitCalled, false, 'channelsplit must NOT run when hallSource is missing');
  assert.deepEqual(unspecifiedCapturedChannels, [1], 'Unspecified stereo must be forced to mono (-ac 1)');
  assert.equal(unspecifiedResult.roleSource, 'mixed');
  assert.equal(unspecifiedResult.sttChannelsCount, 1);
  assert.equal(unspecifiedResult.sttBilledSeconds, 5);

  // 3) Same stereo WAV with hallSource='petlichka' -> channelsplit runs, role_source='channels', billing x2 (10s)
  const petlichkaChannelsSent: string[] = [];
  const petlichkaResult = await transcribeHallAudioWithPipeline({
    audioBuffer: stereoWav,
    callId: 'hall-petlichka-stereo-1',
    hallSource: 'petlichka',
    deps: {
      thresholdSeconds: 30,
      transcribeMonoSegment: async (p) => {
        petlichkaChannelsSent.push(`${p.channel}:${p.buffer.readUInt16LE(22)}ch`);
        return {
          text: p.channel === 'L' ? 'Добрый день!' : 'Здравствуйте!',
          engine: 'yandex_speechkit',
          attemptedProvider: 'yandex_speechkit',
          timedUtterances: [{ start: 1, text: p.channel === 'L' ? 'Добрый день!' : 'Здравствуйте!' }],
        };
      },
    },
  });

  assert.deepEqual(petlichkaChannelsSent, ['L:1ch', 'R:1ch']);
  assert.equal(petlichkaResult.roleSource, 'channels');
  assert.equal(petlichkaResult.sttChannelsCount, 2);
  assert.equal(petlichkaResult.sttBilledSeconds, 10, 'Petlichka stereo must be billed 2x (10s)');
});

test('PC-recorder paired rx1/rx2 tracks never invoke channelsplit even if raw WAV has 2 channels', async () => {
  const stereoTrack = buildSyntheticWav({ sampleRate: 16000, channels: 2, durationSec: 3.0 });
  let splitCalled = false;
  const capturedAudioChannels: number[] = [];

  const res = await transcribeHallPcPairWithPipeline({
    rx1Buffer: stereoTrack,
    rx2Buffer: stereoTrack,
    callId: 'hall-pc-no-split-1',
    deps: {
      thresholdSeconds: 30,
      splitStereoChannels: () => {
        splitCalled = true;
        throw new Error('PC-recorder rx1/rx2 MUST NEVER call channelsplit');
      },
      transcribeMonoSegment: async (p) => {
        capturedAudioChannels.push(p.buffer.readUInt16LE(22));
        return {
          text: p.channel === 'L' ? 'Добрый день!' : 'Здравствуйте!',
          engine: 'yandex_speechkit',
          attemptedProvider: 'yandex_speechkit',
          timedUtterances: [{ start: 1, text: p.channel === 'L' ? 'Добрый день!' : 'Здравствуйте!' }],
        };
      },
    },
  });

  assert.equal(splitCalled, false);
  assert.deepEqual(capturedAudioChannels, [1, 1], 'Each rx1/rx2 track must be normalized to mono (-ac 1)');
  assert.equal(res.roleSource, 'device');
  assert.equal(res.sttChannelsCount, 2);
});

test('Task B: hall pipeline marks ASR no-speech as noSpeechDetected without retries, preserves real STT errors, and GigaChat skips LLM call', async () => {
  const monoWav = buildSyntheticWav({ sampleRate: 16000, channels: 1, durationSec: 4.0 });

  // 1. ASR вернул вердикт «не содержит разборчивой речи» -> noSpeechDetected=true, без лишних ретраев
  let noSpeechAttempts = 0;
  const noSpeechResult = await transcribeHallAudioWithPipeline({
    audioBuffer: monoWav,
    callId: 'hall-music-only-1',
    hallSource: 'dictaphone',
    deps: {
      thresholdSeconds: 30,
      segmentMaxRetries: 2,
      retryDelayMs: 5,
      transcribeMonoSegment: async () => {
        noSpeechAttempts += 1;
        return {
          text: '',
          engine: 'gigaam_v3',
          attemptedProvider: 'gigaam_v3',
          error: HALL_NO_SPEECH_TRANSCRIPT,
        };
      },
    },
  });

  assert.equal(noSpeechAttempts, 1, 'No-speech ASR verdict must not trigger wasted retries');
  assert.equal(noSpeechResult.noSpeechDetected, true);
  assert.equal(noSpeechResult.succeededSegmentsCount, 0);
  assert.equal(noSpeechResult.transcriptIncomplete, false);
  assert.deepEqual(noSpeechResult.failedSegments, []);
  assert.equal(noSpeechResult.engine, 'gigaam_v3');
  assert.equal(noSpeechResult.lastAsrFailReason, 'empty_audio');

  // 2. Реальный сбой STT (HTTP 503) НЕ маскируется под no_speech
  const sttOutageResult = await transcribeHallAudioWithPipeline({
    audioBuffer: monoWav,
    callId: 'hall-stt-outage-1',
    hallSource: 'dictaphone',
    deps: {
      thresholdSeconds: 30,
      segmentMaxRetries: 0,
      retryDelayMs: 5,
      transcribeMonoSegment: async () => ({
        text: '',
        engine: 'none',
        attemptedProvider: 'gigaam_v3',
        httpStatus: 503,
        error: 'HTTP 503 Service Unavailable',
        asrFailReason: 'service_unavailable',
      }),
    },
  });

  assert.equal(sttOutageResult.noSpeechDetected, false);
  assert.equal(sttOutageResult.transcriptIncomplete, true);
  assert.equal(sttOutageResult.failedSegments.length, 1);

  // 3. Defense-in-depth: analyzeWithGigaChat для hall no-speech не делает вызов GigaChat
  //    (даже с throwOnUnavailable: true возвращает пустой null-score результат без ошибки ключа)
  const skippedAnalysis = await analyzeWithGigaChat(
    HALL_NO_SPEECH_TRANSCRIPT,
    'GigaChat:Ultra',
    45,
    'Тест Салон',
    undefined,
    '2026-12-16T10:35:12.000Z',
    {
      throwOnUnavailable: true,
      hallContext: { isHall: true, roleSource: 'mixed' },
    }
  );
  assert.equal(skippedAnalysis.is_conversation, false);
  assert.equal(skippedAnalysis.operator_score, null);
  assert.equal(skippedAnalysis.transcript_summary, '');
  assert.deepEqual(skippedAnalysis.recommendations, []);
  assert.deepEqual(skippedAnalysis.operator_mistakes, []);
  assert.equal(skippedAnalysis.key_facts.call_outcome, 'речь не обнаружена');
});


