/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildPowerShellTaskInstallerScript,
  buildPowerShellThinClientScript,
  generateHallClientBundle,
} from '../hallClientTemplates.js';
import {
  HALL_SOURCE_METRICS_SCHEMA_VERSION,
  mergeSourceDeviceMeta,
  normalizeHallSourceMetrics,
  sanitizeIncomingDeviceMeta,
} from '../hallSourceMetrics.js';
import {
  getHallSourceMonitorWithMetrics,
  getHallSourceNormalizedMetrics,
} from '../hallMonitoring.js';
import {
  HallIngestRateLimiter,
  processHallIngestRequest,
} from '../hallIngestService.js';
import {
  ensureHallRegistryInitialized,
  issueNewHallIngestToken,
} from '../hallRegistry.js';
import type { HallRecord, HallSourceRecord } from '../../types.js';

const FORBIDDEN_SECRET_PATTERNS = [
  /AWS_SECRET/i,
  /S3_SECRET/i,
  /secretAccessKey/i,
  /htok_[a-f0-9]{16,}/i,
];

test('PC thin-client parity: Task Scheduler installer script stays synced, configures AtStartup + AtLogOn, RestartCount & Mutex without secrets', () => {
  const installerPath = path.resolve(process.cwd(), 'scripts/install-hall-client-task.ps1');
  assert.equal(fs.existsSync(installerPath), true, 'scripts/install-hall-client-task.ps1 must exist');

  const diskInstaller = fs.readFileSync(installerPath, 'utf-8').replace(/\r\n/g, '\n');
  const generatedInstaller = buildPowerShellTaskInstallerScript().replace(/\r\n/g, '\n');
  assert.equal(
    diskInstaller,
    generatedInstaller,
    'scripts/install-hall-client-task.ps1 must match buildPowerShellTaskInstallerScript()'
  );

  // Dual triggers (AtStartup + AtLogOn), single-instance protection, auto-restart & deploy controls
  assert.match(diskInstaller, /New-ScheduledTaskTrigger\s+-AtStartup/);
  assert.match(diskInstaller, /New-ScheduledTaskTrigger\s+-AtLogOn/);
  assert.match(diskInstaller, /-MultipleInstances\s+IgnoreNew/);
  assert.match(diskInstaller, /-RestartCount\s+999/);
  assert.match(diskInstaller, /Register-ScheduledTask/);
  assert.match(diskInstaller, /-Uninstall/);
  assert.match(diskInstaller, /-Verify/);

  for (const pat of FORBIDDEN_SECRET_PATTERNS) {
    assert.equal(pat.test(diskInstaller), false, `Installer must not contain secrets (${pat})`);
  }

  const bundle = generateHallClientBundle({
    serverUrl: 'https://salon.example.com',
    hallId: 'hall1',
    sourceId: 'pc_01',
    sourceKind: 'pc_ffmpeg',
    tokenHint: 'htok_ab...cd12',
    vadThresholdDb: -40,
    vadMinSoundDurationMs: 2000,
  });

  assert.equal(bundle.installerScriptFilename, 'install-hall-client-task.ps1');
  assert.ok(bundle.installerScriptContent);
  assert.ok(bundle.deployCommand);
  assert.match(bundle.deployCommand!, /install-hall-client-task\.ps1/);
  assert.match(bundle.deployCommand!, /HALL_TOKEN_HALL1/);

  const parsedCfg = JSON.parse(bundle.configJson);
  assert.equal(parsedCfg.verify_url, 'https://salon.example.com/api/hall/ingest/verify');
  assert.equal(parsedCfg.vad.enabled, true);
  assert.equal(parsedCfg.vad.threshold_db, -40);
  assert.equal(parsedCfg.vad.min_sound_duration_ms, 2000);
  assert.equal(parsedCfg.vad.sync_from_server, true);
  assert.equal(parsedCfg.autostart_task_name, 'HallThinClientRecorder');
});

test('PC thin-client parity: hall-thin-client.ps1 includes Mutex, clock_offset_ms RTT/2 sync, VAD silence cutoff, unified metrics & startup heartbeat', () => {
  const scriptPath = path.resolve(process.cwd(), 'scripts/hall-thin-client.ps1');
  const diskScript = fs.readFileSync(scriptPath, 'utf-8').replace(/\r\n/g, '\n');
  assert.equal(diskScript, buildPowerShellThinClientScript().replace(/\r\n/g, '\n'));

  // 1. Single-instance Mutex for safe AtStartup + AtLogOn coexistence
  assert.match(diskScript, /System\.Threading\.Mutex/);
  // 2. Server clock offset synchronization (verify + ingest server_time_utc, RTT/2, EMA)
  assert.match(diskScript, /Update-ClockOffsetFromServerTime/);
  assert.match(diskScript, /Invoke-ServerClockAndVadSync/);
  assert.match(diskScript, /clock_offset_ms/);
  assert.match(diskScript, /server_time_utc/);
  assert.match(diskScript, /AddMilliseconds\(\[double\]\$script:clockOffsetMs\)/);
  // 3. Local VAD silence cutoff with configurable threshold & min_sound_duration_ms
  assert.match(diskScript, /Test-WavHasSpeechVad/);
  assert.match(diskScript, /min_sound_duration_ms/);
  assert.match(diskScript, /threshold_db/);
  assert.match(diskScript, /rms_threshold/);
  assert.match(diskScript, /VAD: пропущен тихий сегмент/);
  // 4. Unified metrics schema with separated `source` object
  assert.match(diskScript, /Build-UnifiedSourceMeta/);
  assert.match(diskScript, /category\s*=\s*'pc_dongle'/);
  assert.match(diskScript, /vad_silence_skipped/);
  assert.match(diskScript, /queue_pending/);
  // 5. Startup heartbeat so reboot recovery immediately reports online to monitoring
  assert.match(diskScript, /Стартовая синхронизация часов и стартовый heartbeat/);
});

test('Normalized ingest metrics schema: PC dongle and Android phone share identical required fields, separate differences into `source`, and never crash on missing fields', () => {
  // 1. PC dongle structured metrics (new hall-thin-client.ps1 v2.0 format)
  const pcRaw = sanitizeIncomingDeviceMeta({
    schema_version: '1.0',
    client_version: 'thin-ps-2.0',
    state: 'recording',
    clock_offset_ms: -420,
    clock_synced: true,
    queue_pending: 2,
    vad_enabled: true,
    vad_silence_skipped: 14,
    source: {
      category: 'pc_dongle',
      kind: 'pc_ffmpeg',
      platform: 'windows',
      host: 'HALL1-PC',
      audio_device: 'USB Dongle Hall 1',
      capture_backend: 'dshow',
      autostart_task: 'HallThinClientRecorder',
    },
  });

  const pcMetrics = normalizeHallSourceMetrics({
    kind: 'pc_ffmpeg',
    deviceMeta: pcRaw,
    lastSeenAt: '2026-12-25T10:00:00.000Z',
  });

  // 2. Android phone flat legacy/current metrics (no PC fields at all)
  const phoneRaw = sanitizeIncomingDeviceMeta({
    platform: 'android',
    client_version: '1.2.0+5',
    state: 'paused_audio_focus',
    clock_offset_ms: '180',
    clock_synced: 'true',
    queue_pending: '0',
    vad_enabled: 'true',
    device_model: 'Samsung SM-A155F',
    android_sdk: '35',
    audio_focus_policy: 'pause_with_clean_cut_and_heartbeat',
    boot_recovery: 'direct_fgs',
  });

  const phoneMetrics = normalizeHallSourceMetrics({
    kind: 'android',
    deviceMeta: phoneRaw,
    lastSeenAt: '2026-12-25T10:00:05.000Z',
  });

  // Identical top-level mandatory keys for both source types
  const pcKeys = Object.keys(pcMetrics).sort();
  const phoneKeys = Object.keys(phoneMetrics).sort();
  assert.deepEqual(pcKeys, phoneKeys);
  assert.deepEqual(pcKeys, [
    'client_version',
    'clock_offset_ms',
    'clock_synced',
    'last_reported_at',
    'queue_pending',
    'schema_version',
    'source',
    'state',
    'vad_enabled',
    'vad_silence_skipped',
  ]);

  assert.equal(pcMetrics.schema_version, HALL_SOURCE_METRICS_SCHEMA_VERSION);
  assert.equal(pcMetrics.clock_offset_ms, -420);
  assert.equal(pcMetrics.clock_synced, true);
  assert.equal(pcMetrics.queue_pending, 2);
  assert.equal(pcMetrics.vad_enabled, true);
  assert.equal(pcMetrics.vad_silence_skipped, 14);
  assert.equal(pcMetrics.source.category, 'pc_dongle');
  assert.equal(pcMetrics.source.host, 'HALL1-PC');
  assert.equal(pcMetrics.source.audio_device, 'USB Dongle Hall 1');
  assert.equal(pcMetrics.source.autostart_task, 'HallThinClientRecorder');
  assert.equal(pcMetrics.source.device_model, null);
  assert.equal(pcMetrics.source.android_sdk, null);

  assert.equal(phoneMetrics.schema_version, HALL_SOURCE_METRICS_SCHEMA_VERSION);
  assert.equal(phoneMetrics.clock_offset_ms, 180);
  assert.equal(phoneMetrics.clock_synced, true);
  assert.equal(phoneMetrics.queue_pending, 0);
  assert.equal(phoneMetrics.vad_enabled, true);
  assert.equal(phoneMetrics.source.category, 'phone');
  assert.equal(phoneMetrics.source.device_model, 'Samsung SM-A155F');
  assert.equal(phoneMetrics.source.android_sdk, 35);
  assert.equal(phoneMetrics.source.audio_focus_policy, 'pause_with_clean_cut_and_heartbeat');
  assert.equal(phoneMetrics.source.host, null);
  assert.equal(phoneMetrics.source.audio_device, null);

  // Merge preserves nested source fields safely without "[object Object]"
  const mergedFlat = mergeSourceDeviceMeta(undefined, pcRaw);
  assert.equal(mergedFlat['source.host'], 'HALL1-PC');
  assert.equal(mergedFlat['source.autostart_task'], 'HallThinClientRecorder');
  assert.equal(Object.values(mergedFlat).some((v) => v.includes('[object Object]')), false);

  // Round-trip from flattened storage back to normalized metrics preserves all source fields
  const roundTripped = normalizeHallSourceMetrics({
    kind: 'pc_ffmpeg',
    deviceMeta: mergedFlat,
    lastSeenAt: '2026-12-25T10:00:00.000Z',
  });
  assert.equal(roundTripped.source.host, 'HALL1-PC');
  assert.equal(roundTripped.source.audio_device, 'USB Dongle Hall 1');
  assert.equal(roundTripped.clock_offset_ms, -420);

  // Missing / null / malformed metadata never throws in monitoring
  const hall: HallRecord = {
    id: 'hall1',
    name: 'Зал 1',
    enabled: true,
    heartbeat_timeout_minutes: 10,
    auto_register_sources: true,
    ingest_token_hash: 'h',
    ingest_token_salt: 's',
    created_at: '2026-12-25T00:00:00.000Z',
    updated_at: '2026-12-25T00:00:00.000Z',
  };
  const emptySource: HallSourceRecord = {
    id: 'bare_src',
    hall_id: 'hall1',
    name: 'Голый источник',
    kind: 'other',
    enabled: true,
    last_seen_at: null,
    created_at: '2026-12-25T00:00:00.000Z',
    updated_at: '2026-12-25T00:00:00.000Z',
  };
  const combined = getHallSourceMonitorWithMetrics(hall, emptySource, '2026-12-25T10:00:00.000Z');
  assert.equal(combined.monitor.status, 'never_seen');
  assert.equal(combined.metrics.client_version, 'unknown');
  assert.equal(combined.metrics.clock_offset_ms, null);
  assert.equal(combined.metrics.clock_synced, false);
  assert.equal(combined.metrics.queue_pending, 0);
  assert.equal(combined.metrics.source.host, null);
  assert.equal(combined.metrics.source.device_model, null);
  assert.equal(getHallSourceNormalizedMetrics(null).schema_version, '1.0');
});

test('Ingest E2E: PC dongle heartbeat with nested source and Android phone heartbeat normalize identically in store and response', async () => {
  const db: any = { config: {} };
  ensureHallRegistryInitialized(db);
  const hall = db.halls[0];
  hall.auto_register_sources = true;
  const issued = issueNewHallIngestToken(hall);
  const limiter = new HallIngestRateLimiter();

  const pcRes = await processHallIngestRequest({
    db,
    ip: '127.0.0.1',
    now: new Date('2026-12-25T10:00:00.000Z'),
    hallId: hall.id,
    sourceId: 'pc_hall1_dongle',
    sourceName: 'ПК Зал 1',
    sourceKind: 'pc_ffmpeg',
    token: issued.plainToken,
    heartbeatOnly: true,
    deviceMeta: {
      schema_version: '1.0',
      client_version: 'thin-ps-2.0',
      state: 'idle_silence',
      clock_offset_ms: -250,
      clock_synced: true,
      queue_pending: 0,
      vad_enabled: true,
      vad_silence_skipped: 7,
      source: {
        category: 'pc_dongle',
        kind: 'pc_ffmpeg',
        platform: 'windows',
        host: 'RECEPTION-01',
        audio_device: 'USB Mic 1',
        autostart_task: 'HallThinClientRecorder',
      },
    },
    rateLimiter: limiter,
  });

  assert.equal(pcRes.httpStatus, 200);
  assert.equal(pcRes.body.status, 'heartbeat_ok');
  assert.equal(typeof pcRes.body.server_time_utc, 'string');
  const pcRespMetrics = pcRes.body.metrics as any;
  assert.equal(pcRespMetrics.clock_offset_ms, -250);
  assert.equal(pcRespMetrics.vad_silence_skipped, 7);
  assert.equal(pcRespMetrics.source.category, 'pc_dongle');
  assert.equal(pcRespMetrics.source.host, 'RECEPTION-01');

  const androidRes = await processHallIngestRequest({
    db,
    ip: '127.0.0.1',
    now: new Date('2026-12-25T10:00:10.000Z'),
    hallId: hall.id,
    sourceId: 'android_hall2_phone',
    sourceName: 'Телефон Зал 2',
    sourceKind: 'android',
    token: issued.plainToken,
    heartbeatOnly: true,
    deviceMeta: {
      platform: 'android',
      client_version: '1.0.0+1',
      state: 'recording',
      clock_offset_ms: '120',
      clock_synced: 'true',
      queue_pending: '1',
      vad_enabled: 'true',
      device_model: 'Xiaomi Redmi 13',
      android_sdk: '34',
    },
    rateLimiter: limiter,
  });

  assert.equal(androidRes.httpStatus, 200);
  const phoneRespMetrics = androidRes.body.metrics as any;
  assert.equal(phoneRespMetrics.clock_offset_ms, 120);
  assert.equal(phoneRespMetrics.queue_pending, 1);
  assert.equal(phoneRespMetrics.source.category, 'phone');
  assert.equal(phoneRespMetrics.source.device_model, 'Xiaomi Redmi 13');
  assert.equal(phoneRespMetrics.source.host, null);

  // Both normalized records in store have identical required schema keys
  assert.deepEqual(Object.keys(pcRespMetrics).sort(), Object.keys(phoneRespMetrics).sort());
});
