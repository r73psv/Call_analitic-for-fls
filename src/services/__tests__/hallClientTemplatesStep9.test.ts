/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildPowerShellThinClientScript,
  buildTokenEnvVarName,
  generateHallClientBundle,
  type HallClientTemplatePlatform,
} from '../hallClientTemplates.js';

const FORBIDDEN_S3_AND_SECRET_PATTERNS: RegExp[] = [
  /AWS_SECRET/i,
  /S3_SECRET/i,
  /secretAccessKey/i,
  /accessKeyId/i,
  /PutObject/i,
  /s3\.timeweb/i,
  /htok_[a-f0-9]{16,}/i,
];

function assertNoS3SecretsOrHardcodedTokens(text: string, label: string) {
  for (const pattern of FORBIDDEN_S3_AND_SECRET_PATTERNS) {
    assert.equal(
      pattern.test(text),
      false,
      `${label} must not contain S3 credentials or hardcoded tokens (matched ${pattern})`
    );
  }
}

test('Step 9: PC and Radio-RX bundles use POST /api/hall/ingest, env-var token, contract paths, manifest sha256, offline queue & pause heartbeat', () => {
  const pcBundle = generateHallClientBundle({
    serverUrl: 'https://audit.salon.local/',
    hallId: 'hall1',
    hallName: 'Зал 1',
    sourceId: 'pc_dongle_01',
    sourceName: 'ПК ресепшн',
    sourceKind: 'pc_ffmpeg',
    tokenHint: 'htok_ab...ef12',
    audioDevice: 'Микрофон (USB Dongle 1)',
    maxSegmentMb: 40,
  });

  assert.equal(pcBundle.platform, 'pc_ffmpeg');
  assert.equal(pcBundle.ingestUrl, 'https://audit.salon.local/api/hall/ingest');
  assert.equal(pcBundle.tokenEnvVar, 'HALL_TOKEN_HALL1');
  assert.equal(pcBundle.tokenPlaceholder, '{HALL_TOKEN}');
  assert.equal(pcBundle.tokenHint, 'htok_ab...ef12');
  assert.equal(pcBundle.scriptFilename, 'hall-thin-client.ps1');
  assert.ok(pcBundle.scriptContent, 'PC bundle must include PowerShell script');

  // Launch command passes token strictly via env var placeholder
  assert.match(pcBundle.launchCommand, /\$env:HALL_TOKEN_HALL1\s*=\s*"\{HALL_TOKEN\}"/);
  assert.match(pcBundle.launchCommand, /hall-thin-client\.ps1/);

  // Generated JSON config parses cleanly and has no S3 secrets or plain token
  const parsedCfg = JSON.parse(pcBundle.configJson);
  assert.equal(parsedCfg.ingest_url, 'https://audit.salon.local/api/hall/ingest');
  assert.equal(parsedCfg.max_segment_mb, 40);
  assert.equal(parsedCfg.sources.length, 1);
  assert.equal(parsedCfg.sources[0].hall_id, 'hall1');
  assert.equal(parsedCfg.sources[0].source_id, 'pc_dongle_01');
  assert.equal(parsedCfg.sources[0].source_kind, 'pc_ffmpeg');
  assert.equal(parsedCfg.sources[0].token_env_var, 'HALL_TOKEN_HALL1');
  assert.equal(parsedCfg.sources[0].audio_device, 'Микрофон (USB Dongle 1)');

  // PowerShell script verifies contract naming, client sha256/duration/started_at, offline queue & pause heartbeat
  const script = pcBundle.scriptContent!;
  assert.match(script, /\/api\/hall\/ingest/);
  assert.match(script, /seg_\$\{hms\}_\$\{ms\}/);
  assert.match(script, /Get-FileHash\s+-LiteralPath\s+\$wavDest\s+-Algorithm\s+SHA256/);
  assert.match(script, /duration_sec/);
  assert.match(script, /started_at/);
  assert.match(script, /heartbeat_only\s*=\s*\$true/);
  assert.match(script, /pause_flag_file/);
  assert.match(script, /Flush-LocalQueueForSource/);
  assert.match(script, /RetryAfter/);
  assert.match(script, /if \(\$rf\.Name -match '\^raw_\\d\{8\}_\\d\{6\}\\\.wav\$'\)|if \(\$rf\.Name -match '\^raw_\(\\d\{8\}\)_\(\\d\{6\}\)\\\.wav\$'\)/);
  assert.match(script, /-match '\\s'/);
  assert.equal(script.includes('htok_ab...ef12'), false, 'Script body must not embed hall-specific token data');

  assertNoS3SecretsOrHardcodedTokens(pcBundle.configJson, 'pc configJson');
  assertNoS3SecretsOrHardcodedTokens(script, 'pc scriptContent');
  assertNoS3SecretsOrHardcodedTokens(pcBundle.launchCommand, 'pc launchCommand');

  // Radio-RX uses the same PC PowerShell script with its own source_id and source_kind: 'radio_rx'
  const rxBundle = generateHallClientBundle({
    serverUrl: 'https://audit.salon.local',
    hallId: 'hall2',
    sourceId: 'radio_rx_master_02',
    sourceName: 'Радиопетличка 2',
    sourceKind: 'radio_rx',
    tokenHint: 'htok_99...00aa',
  });

  assert.equal(rxBundle.platform, 'radio_rx');
  assert.equal(rxBundle.scriptFilename, 'hall-thin-client.ps1');
  const rxCfg = JSON.parse(rxBundle.configJson);
  assert.equal(rxCfg.sources[0].hall_id, 'hall2');
  assert.equal(rxCfg.sources[0].source_id, 'radio_rx_master_02');
  assert.equal(rxCfg.sources[0].source_kind, 'radio_rx');
  assert.equal(rxCfg.sources[0].token_env_var, 'HALL_TOKEN_HALL2');
  assert.ok(
    rxBundle.requirements.some((r) => /радио-rx/i.test(r.title) && /source_id/i.test(r.details)),
    'Radio-RX requirements must explain separate source_id as PC script input'
  );
  assertNoS3SecretsOrHardcodedTokens(rxBundle.configJson, 'radio_rx configJson');
});

test('Step 9: Android and iOS bundles include segmented recording, offline buffering/retry, secure token storage & heartbeat_only without S3 keys', () => {
  const platforms: HallClientTemplatePlatform[] = ['android', 'ios'];
  for (const plat of platforms) {
    const bundle = generateHallClientBundle({
      serverUrl: 'https://audit.salon.local',
      hallId: 'hall-vip',
      sourceId: `${plat}_phone_01`,
      sourceName: `Телефон ${plat}`,
      sourceKind: plat,
      tokenHint: 'htok_12...34cd',
      maxSegmentMb: 35,
    });

    assert.equal(bundle.platform, plat);
    assert.equal(bundle.tokenEnvVar, buildTokenEnvVarName('hall-vip'));
    assert.equal(bundle.scriptContent, undefined);

    const profile = JSON.parse(bundle.configJson);
    assert.equal(profile.ingest_url, 'https://audit.salon.local/api/hall/ingest');
    assert.equal(profile.auth.token_placeholder, '{HALL_TOKEN}');
    assert.equal(profile.source.hall_id, 'hall-vip');
    assert.equal(profile.source.source_id, `${plat}_phone_01`);
    assert.equal(profile.source.source_kind, plat);
    assert.equal(profile.recording.max_segment_mb, 35);
    assert.equal(profile.offline_queue.enabled, true);
    assert.equal(profile.offline_queue.persist_segments_locally, true);
    assert.equal(profile.offline_queue.delete_local_only_after_2xx, true);
    assert.equal(profile.heartbeat.enabled, true);
    assert.equal(profile.heartbeat.payload.heartbeat_only, true);

    assert.equal(bundle.requirements.length, 3);
    assert.ok(
      bundle.requirements.some((r) => /сегмент/i.test(r.title)),
      `${plat} must specify segmented recording`
    );
    assert.ok(
      bundle.requirements.some((r) => /офлайн/i.test(r.title) && /retry-after|повторн/i.test(r.details)),
      `${plat} must specify offline buffering and retry`
    );
    assert.ok(
      bundle.requirements.some((r) => /heartbeat/i.test(r.title) && /heartbeat_only/i.test(r.details)),
      `${plat} must specify heartbeat_only during pauses`
    );

    assert.match(bundle.uploadCurl, /POST "https:\/\/audit\.salon\.local\/api\/hall\/ingest"/);
    assert.match(bundle.uploadCurl, /HALL_TOKEN="\{HALL_TOKEN\}"/);
    assert.match(bundle.heartbeatCurl, /"heartbeat_only":true/);

    assertNoS3SecretsOrHardcodedTokens(bundle.configJson, `${plat} configJson`);
    assertNoS3SecretsOrHardcodedTokens(bundle.uploadCurl, `${plat} uploadCurl`);
    assertNoS3SecretsOrHardcodedTokens(bundle.heartbeatCurl, `${plat} heartbeatCurl`);
  }
});

test('Step 9: standalone /scripts/hall-thin-client.ps1 and multi-hall example config stay synced and secret-free', () => {
  const scriptPath = path.resolve(process.cwd(), 'scripts/hall-thin-client.ps1');
  const exampleCfgPath = path.resolve(process.cwd(), 'scripts/hall-client.config.example.json');

  assert.equal(fs.existsSync(scriptPath), true, 'scripts/hall-thin-client.ps1 must exist');
  assert.equal(fs.existsSync(exampleCfgPath), true, 'scripts/hall-client.config.example.json must exist');

  const diskScript = fs.readFileSync(scriptPath, 'utf-8').replace(/\r\n/g, '\n');
  const generatedScript = buildPowerShellThinClientScript().replace(/\r\n/g, '\n');
  assert.equal(diskScript, generatedScript, 'scripts/hall-thin-client.ps1 must match buildPowerShellThinClientScript()');
  assertNoS3SecretsOrHardcodedTokens(diskScript, 'scripts/hall-thin-client.ps1');

  const rawExample = fs.readFileSync(exampleCfgPath, 'utf-8');
  assertNoS3SecretsOrHardcodedTokens(rawExample, 'scripts/hall-client.config.example.json');
  const parsedExample = JSON.parse(rawExample);
  assert.match(parsedExample.ingest_url, /\/api\/hall\/ingest$/);
  assert.ok(Array.isArray(parsedExample.sources) && parsedExample.sources.length >= 3);
  assert.ok(
    parsedExample.sources.some((s: any) => s.source_kind === 'pc_ffmpeg'),
    'Example config must include pc_ffmpeg source'
  );
  assert.ok(
    parsedExample.sources.some((s: any) => s.source_kind === 'radio_rx'),
    'Example config must include radio_rx source as PC script input'
  );
  for (const src of parsedExample.sources) {
    assert.ok(src.token_env_var, 'Each source in example config must reference token_env_var');
    assert.equal('token' in src, false, 'Example config must never contain raw token field');
    assert.equal('plain_token' in src, false, 'Example config must never contain plain_token field');
  }
});
