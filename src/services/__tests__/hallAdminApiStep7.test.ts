/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import type { AccessLogEntry, CallRecord } from '../../types.js';
import type { AppDatabase } from '../../store/store.js';
import { createAdminHallRouter } from '../../routes/adminHall.js';
import {
  ensureHallRegistryInitialized,
  verifyHallIngestToken,
} from '../hallRegistry.js';
import { getHallSourceMonitorStatus } from '../hallMonitoring.js';
import {
  parseHallInboxContractKey,
  validateHallSegmentManifest,
} from '../hallInboxContract.js';
import type { HallInboxPollResult, HallS3InboxAdapter } from '../hallInboxPoller.js';

function createMinimalWavBuffer(durationSec = 2): Buffer {
  const sampleRate = 16000;
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = Math.floor(durationSec * byteRate);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function createPhoneCallFixture(): CallRecord {
  return {
    call_id: 'phone-call-isolated-001',
    timestamp: '2026-04-12T09:00:00.000Z',
    duration_seconds: 95,
    model_used: 'GigaChat:Ultra',
    transcript: 'Клиент: Здравствуйте, хочу записаться на стрижку.',
    summary: 'Телефонная запись на стрижку',
    key_facts: {
      is_dispute: false,
      dispute_reason: null,
      promises: [],
      tone_client: 'нейтральный',
      tone_manager: 'спокойный',
      call_outcome: 'запись',
    },
    trigger_phrases: [],
    recommendations: [],
    operator_score: 9,
    operator_comment: 'Отлично',
    status: 'completed',
    source: 'phone',
    phone_archive_s3_key: 'lik28/data/audio-archive/phone-call-isolated-001.enc',
  };
}

function createMockDb(nowIso: string): AppDatabase {
  const db: AppDatabase = {
    calls: [createPhoneCallFixture()],
    logs: [],
    notifications: [],
    users: [],
    consents: [],
    access_log: [],
    config: {
      activeModel: 'GigaChat:Ultra',
      default_gigachat_model: 'GigaChat:Ultra',
      megafon: { token: '', webhookUrl: '', active: false, autoImport: false },
      vk: { token: '', chatId: '', template: '', enabled: false },
      yclients: { partnerToken: '', salonId: '', enabled: false, readOnly: true },
      hallStrictContractEnabled: false,
      hallOrphanGraceMs: 120_000,
      hallIngestMaxSegmentMb: 50,
    },
  };
  ensureHallRegistryInitialized(db, { nowIso });
  return db;
}

function createInMemoryS3(): {
  store: Map<string, { buffer: Buffer; contentType?: string }>;
  adapter: HallS3InboxAdapter;
} {
  const store = new Map<string, { buffer: Buffer; contentType?: string }>();
  const adapter: HallS3InboxAdapter = {
    bucket: 'test-bucket',
    keyPrefix: 'lik28/data/',
    async listObjects(prefix: string) {
      return Array.from(store.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => ({ key: k, size: v.buffer.length }));
    },
    async getObject(key: string) {
      const entry = store.get(key);
      if (!entry) throw new Error(`NoSuchKey: ${key}`);
      return { buffer: Buffer.from(entry.buffer), contentType: entry.contentType };
    },
    async copyObject(sourceKey: string, destKey: string) {
      const entry = store.get(sourceKey);
      if (!entry) throw new Error(`NoSuchKey: ${sourceKey}`);
      store.set(destKey, { buffer: Buffer.from(entry.buffer), contentType: entry.contentType });
    },
    async putObject(destKey: string, body: Buffer, options?: { contentType?: string }) {
      store.set(destKey, { buffer: Buffer.from(body), contentType: options?.contentType });
    },
    async objectExists(key: string) {
      return store.has(key);
    },
    async deleteObject(key: string) {
      if (!store.has(key)) throw new Error(`NoSuchKey: ${key}`);
      store.delete(key);
    },
  };
  return { store, adapter };
}

async function startTestServer(router: express.Router): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('Шаг 7: авторизация /api/admin/* блокирует неавторизованных (401) и не-админов (403)', async () => {
  const fixedNow = new Date('2026-04-12T12:00:00.000Z');
  const db = createMockDb(fixedNow.toISOString());
  const router = createAdminHallRouter({
    readStore: async () => db,
    writeStore: async () => {},
    logAccess: async () => {},
    now: () => fixedNow,
  });

  const { baseUrl, close } = await startTestServer(router);
  try {
    const unauthRes = await fetch(`${baseUrl}/api/admin/halls`);
    assert.equal(unauthRes.status, 401);

    const managerRes = await fetch(`${baseUrl}/api/admin/halls`, {
      headers: { 'x-user-role': 'manager' },
    });
    assert.equal(managerRes.status, 403);

    const operatorRes = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      headers: { 'x-user-role': 'operator' },
    });
    assert.equal(operatorRes.status, 403);

    const adminRes = await fetch(`${baseUrl}/api/admin/halls`, {
      headers: { 'x-user-role': 'admin' },
    });
    assert.equal(adminRes.status, 200);
    const data = await adminRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.halls.length, 5);
  } finally {
    await close();
  }
});

test('Шаг 7: CRUD залов, одноразовая выдача/перегенерация токена с подтверждением, аудит без утечки plain-токена', async () => {
  const fixedNow = new Date('2026-04-12T12:00:00.000Z');
  const db = createMockDb(fixedNow.toISOString());
  const accessLog: AccessLogEntry[] = [];
  let persistCount = 0;

  const router = createAdminHallRouter({
    readStore: async () => db,
    writeStore: async () => {
      persistCount += 1;
    },
    logAccess: async (user, action, resource, ip, extra) => {
      accessLog.push({
        id: `acc-${accessLog.length + 1}`,
        timestamp: fixedNow.toISOString(),
        user,
        action,
        category: extra?.category,
        resource,
        ip,
        details: extra?.details,
        role: extra?.role,
      });
    },
    now: () => fixedNow,
  });

  const { baseUrl, close } = await startTestServer(router);
  const adminHeaders = { 'content-type': 'application/json', 'x-user-role': 'admin' };

  try {
    // 1. Создание зала: одноразовый plain_token, без утечки hash/salt
    const createRes = await fetch(`${baseUrl}/api/admin/halls`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'vip-hall',
        name: 'VIP Зал',
        description: 'Кабинет косметологии',
        heartbeat_timeout_minutes: 15,
        auto_register_sources: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.equal(created.one_time_token, true);
    assert.equal(typeof created.plain_token, 'string');
    assert.ok(created.plain_token.startsWith('htok_'));
    assert.equal(created.hall.id, 'vip-hall');
    assert.equal(created.hall.heartbeat_timeout_minutes, 15);
    assert.equal(created.hall.auto_register_sources, false);
    assert.equal(created.hall.ingest_token_hash, undefined);
    assert.equal(created.hall.ingest_token_salt, undefined);

    const firstToken: string = created.plain_token;
    const storedHall = db.halls!.find((h) => h.id === 'vip-hall')!;
    assert.equal(verifyHallIngestToken(firstToken, storedHall), true);

    // 2. GET /halls никогда не возвращает plain_token или hash/salt
    const listRes = await fetch(`${baseUrl}/api/admin/halls`, { headers: adminHeaders });
    const listData = await listRes.json();
    const listedVip = listData.halls.find((h: any) => h.id === 'vip-hall');
    assert.ok(listedVip);
    assert.equal(listedVip.plain_token, undefined);
    assert.equal(listedVip.ingest_token_hash, undefined);
    assert.equal(listedVip.ingest_token_salt, undefined);
    assert.equal(listedVip.has_token, true);

    // 3. PATCH зала меняет heartbeat_timeout_minutes и auto_register_sources
    const patchRes = await fetch(`${baseUrl}/api/admin/halls/vip-hall`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'VIP Зал Премиум',
        heartbeat_timeout_minutes: 25,
        auto_register_sources: true,
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.hall.name, 'VIP Зал Премиум');
    assert.equal(patched.hall.heartbeat_timeout_minutes, 25);
    assert.equal(patched.hall.auto_register_sources, true);

    // 4. Ротация токена без confirm: true отклоняется (400)
    const unconfirmedRotate = await fetch(`${baseUrl}/api/admin/halls/vip-hall/rotate-token`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(unconfirmedRotate.status, 400);

    // 5. Ротация токена с confirm: true выдаёт новый токен и отзывает старый
    const rotateRes = await fetch(`${baseUrl}/api/admin/halls/vip-hall/rotate-token`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(rotateRes.status, 200);
    const rotated = await rotateRes.json();
    const secondToken: string = rotated.plain_token;
    assert.ok(secondToken.startsWith('htok_'));
    assert.notEqual(secondToken, firstToken);
    assert.equal(verifyHallIngestToken(firstToken, storedHall), false);
    assert.equal(verifyHallIngestToken(secondToken, storedHall), true);

    // 6. Удаление зала без confirm отклоняется (400)
    const unconfirmedDel = await fetch(`${baseUrl}/api/admin/halls/vip-hall`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(unconfirmedDel.status, 400);

    // 6a. При наличии привязанных источников удаление отклоняется (409) без каскадного удаления
    const attachedDel = await fetch(`${baseUrl}/api/admin/halls/hall1?confirm=true&delete_sources=true`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(attachedDel.status, 409);
    const attachedDelBody = await attachedDel.json();
    assert.equal(attachedDelBody.sourcesCount, 1);
    assert.equal(db.halls!.some((h) => h.id === 'hall1'), true);
    assert.equal(db.hallSources!.some((s) => s.hall_id === 'hall1'), true);

    // 6b. Зал без источников удаляется (физические S3-файлы сохраняются)
    const delRes = await fetch(`${baseUrl}/api/admin/halls/vip-hall?confirm=true`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.s3FilesPreserved, true);
    assert.equal(db.halls!.some((h) => h.id === 'vip-hall'), false);

    // 7. Проверка аудита: все 4 мутации записаны, plain-токены НИГДЕ не залогированы
    assert.equal(accessLog.length, 4);
    assert.equal(persistCount, 4);
    const serializedAudit = JSON.stringify({ accessLog, logs: db.logs });
    assert.equal(serializedAudit.includes(firstToken), false);
    assert.equal(serializedAudit.includes(secondToken), false);
  } finally {
    await close();
  }
});

test('Шаг 7: CRUD источников и статусы строго через getHallSourceMonitorStatus + настройки контракта', async () => {
  const fixedNow = new Date('2026-04-12T12:30:00.000Z');
  const db = createMockDb(fixedNow.toISOString());
  const accessLog: AccessLogEntry[] = [];

  // Настраиваем 4 состояния источников в hall1 (timeout=10 мин)
  const hall1 = db.halls!.find((h) => h.id === 'hall1')!;
  hall1.heartbeat_timeout_minutes = 10;

  // pc-hall1: online (3 мин назад)
  const srcOnline = db.hallSources!.find((s) => s.id === 'pc-hall1')!;
  srcOnline.last_seen_at = '2026-04-12T12:27:00.000Z';

  const router = createAdminHallRouter({
    readStore: async () => db,
    writeStore: async () => {},
    logAccess: async (user, action, resource, ip, extra) => {
      accessLog.push({
        id: `acc-${accessLog.length + 1}`,
        timestamp: fixedNow.toISOString(),
        user,
        action,
        category: extra?.category,
        resource,
        ip,
        details: extra?.details,
      });
    },
    now: () => fixedNow,
  });

  const { baseUrl, close } = await startTestServer(router);
  const adminHeaders = { 'content-type': 'application/json', 'x-user-role': 'admin' };

  try {
    // Создаём silent и disabled источники через API
    const createSilent = await fetch(`${baseUrl}/api/admin/hall-sources`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'android-hall1',
        hall_id: 'hall1',
        name: 'Телефон ресепшн 1',
        kind: 'android',
      }),
    });
    assert.equal(createSilent.status, 201);
    const createdSilentData = await createSilent.json();
    assert.equal(createdSilentData.source.monitor.status, 'never_seen');

    // Ставим last_seen_at 25 минут назад -> должен стать silent
    const storedSilent = db.hallSources!.find((s) => s.id === 'android-hall1')!;
    storedSilent.last_seen_at = '2026-04-12T12:05:00.000Z';

    // Создаём отключённый источник
    const createDisabled = await fetch(`${baseUrl}/api/admin/hall-sources`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'ios-hall1',
        hall_id: 'hall1',
        name: 'iPhone резервный',
        kind: 'ios',
        enabled: false,
      }),
    });
    assert.equal(createDisabled.status, 201);

    // Получаем список источников hall1 и сверяем 1:1 с getHallSourceMonitorStatus
    const listRes = await fetch(`${baseUrl}/api/admin/hall-sources?hall_id=hall1`, {
      headers: adminHeaders,
    });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.total, 3);

    for (const apiSrc of listData.sources) {
      const expected = getHallSourceMonitorStatus(hall1, apiSrc, fixedNow);
      assert.deepEqual(apiSrc.monitor, expected);
    }

    // Фильтр ?status=silent возвращает только android-hall1
    const silentOnlyRes = await fetch(`${baseUrl}/api/admin/hall-sources?status=silent`, {
      headers: adminHeaders,
    });
    const silentOnly = await silentOnlyRes.json();
    assert.equal(silentOnly.total, 1);
    assert.equal(silentOnly.sources[0].id, 'android-hall1');
    assert.equal(silentOnly.sources[0].monitor.isAlert, true);

    // Редактируем настройки контракта: hallStrictContractEnabled + hallOrphanGraceMs
    const patchSettings = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        hallStrictContractEnabled: true,
        hallOrphanGraceMs: 180_000,
        hallIngestMaxSegmentMb: 80,
      }),
    });
    assert.equal(patchSettings.status, 200);
    const settingsData = await patchSettings.json();
    assert.equal(settingsData.settings.hallStrictContractEnabled, true);
    assert.equal(settingsData.settings.hallOrphanGraceMs, 180_000);
    assert.equal(settingsData.settings.hallIngestMaxSegmentMb, 80);
    assert.equal(db.config.hallStrictContractEnabled, true);
    assert.equal(db.config.hallOrphanGraceMs, 180_000);

    // Некорректные значения настроек отклоняются (400)
    const badSettings = await fetch(`${baseUrl}/api/admin/hall-settings`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ hallOrphanGraceMs: 50 }),
    });
    assert.equal(badSettings.status, 400);

    // Удаление источника
    const delSrc = await fetch(`${baseUrl}/api/admin/hall-sources/ios-hall1?hall_id=hall1`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delSrc.status, 200);
    assert.equal(db.hallSources!.some((s) => s.id === 'ios-hall1'), false);

    assert.ok(accessLog.length >= 4);
  } finally {
    await close();
  }
});

test('Шаг 7: разбор _unsorted (фильтры, переназначение с запуском поллера, удаление мусора, защита S3-границ и изоляция телефонии)', async () => {
  const fixedNow = new Date('2026-04-12T14:15:00.000Z');
  const db = createMockDb(fixedNow.toISOString());
  const phoneCallBefore = JSON.stringify(db.calls);
  const { store: s3Store, adapter: s3Adapter } = createInMemoryS3();
  const accessLog: AccessLogEntry[] = [];
  let pollTriggerCount = 0;

  // Телефонный объект в S3 (должен остаться неприкосновенным!)
  const phoneS3Key = 'lik28/data/audio-archive/phone-call-isolated-001.enc';
  s3Store.set(phoneS3Key, { buffer: Buffer.from('encrypted-phone-audio') });

  // 1) Аудиосегмент в _unsorted (причина unknown_source)
  const unsortedAudioKey =
    'hall-inbox/_unsorted/20260412/unknown_source/2026-04-12T14-00-00-000Z_seg_140000_000.wav';
  const wavBuf = createMinimalWavBuffer(3);
  s3Store.set(unsortedAudioKey, { buffer: wavBuf, contentType: 'audio/wav' });

  // 2) Чужеродный файл-мусор в _unsorted
  const unsortedJunkKey =
    'hall-inbox/_unsorted/20260411/foreign_object/2026-04-11T10-00-00-000Z_photo.jpg';
  s3Store.set(unsortedJunkKey, { buffer: Buffer.from('not-audio-jpg'), contentType: 'image/jpeg' });

  db.hallUnsorted = [
    {
      id: 'unsorted-audio-1',
      s3_key: unsortedAudioKey,
      original_s3_key: 'hall-inbox/hall2/20260412/new-phone/seg_140000_000.wav',
      reason: 'unknown_source',
      reason_details: 'Источник не зарегистрирован при auto_register_sources=false',
      detected_hall_id: 'hall2',
      detected_source_id: 'new-phone',
      size_bytes: wavBuf.length,
      status: 'pending',
      created_at: '2026-04-12T14:00:00.000Z',
      updated_at: '2026-04-12T14:00:00.000Z',
    },
    {
      id: 'unsorted-junk-1',
      s3_key: unsortedJunkKey,
      original_s3_key: 'hall-inbox/photo.jpg',
      reason: 'foreign_object',
      reason_details: 'Чужеродный файл',
      detected_hall_id: null,
      detected_source_id: null,
      size_bytes: 13,
      status: 'pending',
      created_at: '2026-04-11T10:00:00.000Z',
      updated_at: '2026-04-11T10:00:00.000Z',
    },
    {
      id: 'unsorted-escaped-attack',
      s3_key: phoneS3Key, // попытка указать ключ вне _unsorted/
      reason: 'foreign_object',
      status: 'pending',
      created_at: '2026-04-12T10:00:00.000Z',
      updated_at: '2026-04-12T10:00:00.000Z',
    },
  ];

  const router = createAdminHallRouter({
    readStore: async () => db,
    writeStore: async () => {},
    logAccess: async (user, action, resource, ip, extra) => {
      accessLog.push({
        id: `acc-${accessLog.length + 1}`,
        timestamp: fixedNow.toISOString(),
        user,
        action,
        category: extra?.category,
        resource,
        ip,
        details: extra?.details,
      });
    },
    createS3Adapter: () => s3Adapter,
    triggerPoll: async (): Promise<HallInboxPollResult> => {
      pollTriggerCount += 1;
      return {
        polledAt: fixedNow.toISOString(),
        configured: true,
        inboxPrefix: 'hall-inbox/',
        scannedCount: 2,
        processedCount: 1,
        contractProcessedCount: 1,
        awaitingConfirmationCount: 0,
        duplicateCount: 0,
        failedCount: 0,
        outcomes: [],
      };
    },
    now: () => fixedNow,
  });

  const { baseUrl, close } = await startTestServer(router);
  const adminHeaders = { 'content-type': 'application/json', 'x-user-role': 'admin' };

  try {
    // 1. Фильтрация по причине, дате и залу
    const byReason = await (
      await fetch(`${baseUrl}/api/admin/hall-unsorted?reason=unknown_source`, {
        headers: adminHeaders,
      })
    ).json();
    assert.equal(byReason.total, 1);
    assert.equal(byReason.items[0].id, 'unsorted-audio-1');

    const byDate = await (
      await fetch(`${baseUrl}/api/admin/hall-unsorted?date=2026-04-11`, {
        headers: adminHeaders,
      })
    ).json();
    assert.equal(byDate.total, 1);
    assert.equal(byDate.items[0].id, 'unsorted-junk-1');

    const byHall = await (
      await fetch(`${baseUrl}/api/admin/hall-unsorted?hall_id=hall2`, {
        headers: adminHeaders,
      })
    ).json();
    assert.equal(byHall.total, 1);
    assert.equal(byHall.items[0].id, 'unsorted-audio-1');

    // 2. Переназначение аудиосегмента на hall2 / pc-hall2 + повторный запуск поллера
    const assignRes = await fetch(`${baseUrl}/api/admin/hall-unsorted/unsorted-audio-1/assign`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        hall_id: 'hall2',
        source_id: 'pc-hall2',
        started_at: '2026-04-12T14:00:00.000Z',
        trigger_poll: true,
      }),
    });
    assert.equal(assignRes.status, 200);
    const assignData = await assignRes.json();
    assert.equal(assignData.ok, true);
    assert.equal(assignData.pollTriggered, true);
    assert.equal(pollTriggerCount, 1);
    assert.equal(assignData.record.status, 'reassigned');
    assert.equal(assignData.record.resolved_hall_id, 'hall2');
    assert.equal(assignData.record.resolved_source_id, 'pc-hall2');

    // Проверяем: исходный объект в _unsorted/ удалён, а на контрактном пути есть валидная пара .wav + .json
    assert.equal(s3Store.has(unsortedAudioKey), false);
    assert.equal(s3Store.has(assignData.reassignedAudioKey), true);
    assert.equal(s3Store.has(assignData.reassignedManifestKey), true);

    const parsedContract = parseHallInboxContractKey(assignData.reassignedAudioKey);
    assert.equal(parsedContract.valid, true);
    if (parsedContract.valid) {
      assert.equal(parsedContract.hallId, 'hall2');
      assert.equal(parsedContract.sourceId, 'pc-hall2');
    }

    const manifestObj = s3Store.get(assignData.reassignedManifestKey)!;
    const validatedManifest = validateHallSegmentManifest(manifestObj.buffer, {
      hallId: 'hall2',
      sourceId: 'pc-hall2',
      actualSizeBytes: wavBuf.length,
    });
    assert.equal(validatedManifest.valid, true);

    // 3. Удаление чужеродного файла из _unsorted/
    const delJunkRes = await fetch(`${baseUrl}/api/admin/hall-unsorted/unsorted-junk-1`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delJunkRes.status, 200);
    const delJunk = await delJunkRes.json();
    assert.equal(delJunk.ok, true);
    assert.equal(delJunk.s3Deleted, true);
    assert.equal(s3Store.has(unsortedJunkKey), false);

    // 4. Защита S3-границ: нельзя удалить или переназначить объект вне hall-inbox/_unsorted/
    const escapedDel = await fetch(`${baseUrl}/api/admin/hall-unsorted/unsorted-escaped-attack`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(escapedDel.status, 400);

    const escapedAssign = await fetch(
      `${baseUrl}/api/admin/hall-unsorted/unsorted-escaped-attack/assign`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ hall_id: 'hall1', source_id: 'pc-hall1' }),
      }
    );
    assert.equal(escapedAssign.status, 400);

    // 5. Изоляция телефонного модуля: звонки и S3-объект телефонии не тронуты
    assert.equal(s3Store.has(phoneS3Key), true);
    assert.equal(JSON.stringify(db.calls), phoneCallBefore);

    // Аудит зафиксировал привязку и удаление
    assert.equal(accessLog.length, 2);
  } finally {
    await close();
  }
});
