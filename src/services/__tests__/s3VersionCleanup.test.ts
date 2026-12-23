/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import type { AccessLogEntry, LogEntry } from '../../types.js';
import type { AppDatabase } from '../../store/store.js';
import { createAdminHallRouter } from '../../routes/adminHall.js';
import {
  getHallS3VersionCleanupSettings,
  runS3NoncurrentVersionCleanup,
  type S3VersionCleanupResult,
} from '../s3VersionCleanup.js';
import { deleteS3KeyPermanently } from '../s3-archive.js';

interface MockS3Version {
  Key: string;
  VersionId: string;
  IsLatest: boolean;
  LastModified: Date;
  Size: number;
}

interface MockS3DeleteMarker {
  Key: string;
  VersionId: string;
  IsLatest: boolean;
  LastModified: Date;
}

function createMockVersionedS3(
  initialVersions: MockS3Version[],
  initialMarkers: MockS3DeleteMarker[],
  options: { pageSize?: number; versioningStatus?: 'Enabled' | 'Suspended' } = {}
) {
  let versions = [...initialVersions];
  let markers = [...initialMarkers];
  const deletedCalls: Array<{ Key: string; VersionId?: string }> = [];
  const pageSize = options.pageSize ?? 2;

  const client = {
    send: async (cmd: any) => {
      const name = cmd?.constructor?.name;
      if (name === 'GetBucketVersioningCommand') {
        return { Status: options.versioningStatus ?? 'Enabled' };
      }
      if (name === 'ListObjectVersionsCommand') {
        const allItems = [
          ...versions.map((v) => ({ kind: 'v' as const, item: v })),
          ...markers.map((m) => ({ kind: 'm' as const, item: m })),
        ].sort((a, b) => {
          const kc = a.item.Key.localeCompare(b.item.Key);
          if (kc !== 0) return kc;
          return a.item.VersionId.localeCompare(b.item.VersionId);
        });

        let startIdx = 0;
        if (cmd.input?.KeyMarker || cmd.input?.VersionIdMarker) {
          const foundIdx = allItems.findIndex(
            (x) =>
              x.item.Key === cmd.input.KeyMarker &&
              x.item.VersionId === cmd.input.VersionIdMarker
          );
          startIdx = foundIdx >= 0 ? foundIdx + 1 : allItems.length;
        }

        const slice = allItems.slice(startIdx, startIdx + pageSize);
        const hasMore = startIdx + pageSize < allItems.length;
        const last = slice[slice.length - 1];

        return {
          Versions: slice.filter((x) => x.kind === 'v').map((x) => x.item),
          DeleteMarkers: slice.filter((x) => x.kind === 'm').map((x) => x.item),
          IsTruncated: hasMore,
          NextKeyMarker: hasMore && last ? last.item.Key : undefined,
          NextVersionIdMarker: hasMore && last ? last.item.VersionId : undefined,
        };
      }
      if (name === 'DeleteObjectCommand') {
        const key = String(cmd.input?.Key || '');
        const vid = cmd.input?.VersionId ? String(cmd.input.VersionId) : undefined;
        deletedCalls.push({ Key: key, VersionId: vid });
        if (vid) {
          versions = versions.filter((v) => !(v.Key === key && v.VersionId === vid));
          markers = markers.filter((m) => !(m.Key === key && m.VersionId === vid));
        }
        return {};
      }
      return {};
    },
  };

  return {
    client,
    getVersions: () => versions,
    getMarkers: () => markers,
    deletedCalls,
  };
}

test('getHallS3VersionCleanupSettings: defaults to preserve, 24h retention, 6h interval, and honors env override', () => {
  const defaults = getHallS3VersionCleanupSettings({}, {});
  assert.equal(defaults.versioningMode, 'preserve');
  assert.equal(defaults.versioningModeEnvForced, false);
  assert.equal(defaults.cleanupEnabled, true);
  assert.equal(defaults.retentionHours, 24);
  assert.equal(defaults.intervalHours, 6);

  const fromConfig = getHallS3VersionCleanupSettings(
    {
      hallS3VersioningMode: 'suspended',
      hallS3VersionCleanupEnabled: false,
      hallS3VersionRetentionHours: 48,
      hallS3VersionCleanupIntervalHours: 12,
    },
    {}
  );
  assert.equal(fromConfig.versioningMode, 'suspended');
  assert.equal(fromConfig.versioningModeEnvForced, false);
  assert.equal(fromConfig.cleanupEnabled, false);
  assert.equal(fromConfig.retentionHours, 48);
  assert.equal(fromConfig.intervalHours, 12);

  // Env override takes precedence over config for versioningMode
  const envForced = getHallS3VersionCleanupSettings(
    { hallS3VersioningMode: 'enabled' },
    { S3_BUCKET_VERSIONING_MODE: 'suspended', S3_VERSION_RETENTION_HOURS: '12' }
  );
  assert.equal(envForced.versioningMode, 'suspended');
  assert.equal(envForced.versioningModeEnvForced, true);
  assert.equal(envForced.retentionHours, 12);
});

test('runS3NoncurrentVersionCleanup: paginates, deletes expired noncurrent versions & safe markers, NEVER touches IsLatest=true or archives, and second cycle is 0', async () => {
  const now = new Date('2026-04-20T12:00:00.000Z');
  const old48h = new Date(now.getTime() - 48 * 3600_000);
  const old30h = new Date(now.getTime() - 30 * 3600_000);
  const recent2h = new Date(now.getTime() - 2 * 3600_000);

  const mock = createMockVersionedS3(
    [
      // 1. data-store.enc: current (MUST KEEP), recent noncurrent (MUST KEEP), 2 old noncurrent (MUST DELETE)
      {
        Key: 'salon1/data-store.enc',
        VersionId: 'v-ds-current',
        IsLatest: true,
        LastModified: recent2h,
        Size: 5_000_000,
      },
      {
        Key: 'salon1/data-store.enc',
        VersionId: 'v-ds-recent',
        IsLatest: false,
        LastModified: recent2h,
        Size: 4_900_000,
      },
      {
        Key: 'salon1/data-store.enc',
        VersionId: 'v-ds-old-1',
        IsLatest: false,
        LastModified: old48h,
        Size: 4_800_000,
      },
      {
        Key: 'salon1/data-store.enc',
        VersionId: 'v-ds-old-2',
        IsLatest: false,
        LastModified: old30h,
        Size: 4_700_000,
      },
      // 2. 152-FZ encrypted archive segment: current (MUST NEVER BE TOUCHED even if older than 24h!)
      {
        Key: 'salon1/hall-archive/20260410/seg_100000_000.enc',
        VersionId: 'v-arch-current',
        IsLatest: true,
        LastModified: old48h,
        Size: 2_000_000,
      },
      // 3. Transient hall-inbox object already deleted without VersionId: old noncurrent + old IsLatest delete marker -> BOTH MUST BE DELETED
      {
        Key: 'hall-inbox/main/20260418/mic1/seg_100000_000.wav',
        VersionId: 'v-inbox-old',
        IsLatest: false,
        LastModified: old48h,
        Size: 1_500_000,
      },
      // 4. Recently-deleted hall-inbox object with a recent noncurrent version + old IsLatest delete marker:
      // noncurrent version is NOT expired -> IsLatest delete marker MUST NOT be deleted (prevents object resurrection!)
      {
        Key: 'hall-inbox/main/20260420/mic1/seg_101500_000.wav',
        VersionId: 'v-inbox-recent',
        IsLatest: false,
        LastModified: recent2h,
        Size: 1_200_000,
      },
      // 5. Probe object noncurrent 'null' version older than 24h -> MUST BE DELETED
      {
        Key: 'hall-inbox/_probe/if_none_match_123.txt',
        VersionId: 'null',
        IsLatest: false,
        LastModified: old48h,
        Size: 22,
      },
    ],
    [
      // Safe IsLatest delete marker whose only noncurrent version (v-inbox-old) is deleted in Pass 1 -> MUST DELETE
      {
        Key: 'hall-inbox/main/20260418/mic1/seg_100000_000.wav',
        VersionId: 'dm-inbox-old',
        IsLatest: true,
        LastModified: old30h,
      },
      // Old noncurrent delete marker on an active key -> MUST DELETE
      {
        Key: 'salon1/data-store.enc',
        VersionId: 'dm-ds-noncurrent',
        IsLatest: false,
        LastModified: old48h,
      },
      // Protected IsLatest delete marker because v-inbox-recent still remains -> MUST KEEP (no resurrection!)
      {
        Key: 'hall-inbox/main/20260420/mic1/seg_101500_000.wav',
        VersionId: 'dm-inbox-protected',
        IsLatest: true,
        LastModified: old30h,
      },
    ],
    { pageSize: 2 }
  );

  const logs: LogEntry[] = [];
  const res1 = await runS3NoncurrentVersionCleanup({
    s3Client: mock.client as any,
    bucket: 'salon-test-bucket',
    retentionHours: 24,
    now: () => now,
    appendLog: (type, module, message, details) => {
      logs.push({
        id: `log-${logs.length}`,
        timestamp: now.toISOString(),
        type,
        module,
        message,
        details,
      });
    },
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.s3Configured, true);
  assert.ok(res1.pagesScanned >= 5, `expected multi-page scan, got ${res1.pagesScanned}`);
  assert.equal(res1.deletedVersions, 4); // v-ds-old-1, v-ds-old-2, v-inbox-old, probe null
  assert.equal(res1.deletedMarkers, 2); // dm-inbox-old, dm-ds-noncurrent
  assert.equal(res1.freedBytes, 4_800_000 + 4_700_000 + 1_500_000 + 22);
  assert.equal(res1.skippedCurrentVersions, 2); // v-ds-current + v-arch-current
  assert.equal(res1.skippedRecentNoncurrentVersions, 2); // v-ds-recent + v-inbox-recent
  assert.equal(res1.skippedRecentOrProtectedMarkers, 1); // dm-inbox-protected
  assert.equal(res1.breakdownByGroup.dataStoreVersions, 2);
  assert.equal(res1.breakdownByGroup.hallInboxVersions, 2); // seg + _probe under hall-inbox/
  assert.equal(res1.breakdownByGroup.otherVersions, 0);
  assert.equal(res1.errors.length, 0);

  // Verify remaining versions strictly keep current versions & archive untouched
  const remainingVersionIds = mock.getVersions().map((v) => v.VersionId).sort();
  assert.deepEqual(remainingVersionIds, [
    'v-arch-current',
    'v-ds-current',
    'v-ds-recent',
    'v-inbox-recent',
  ]);
  const remainingMarkerIds = mock.getMarkers().map((m) => m.VersionId);
  assert.deepEqual(remainingMarkerIds, ['dm-inbox-protected']);

  // Verify logging includes freed bytes and counts
  assert.equal(logs.length, 1);
  assert.equal(logs[0].type, 'success');
  assert.ok(logs[0].message.includes('удалено версий=4'));
  assert.ok(logs[0].message.includes('delete markers=2'));

  // Cycle 2 immediately after: 0 dead versions older than 24h remain
  const res2 = await runS3NoncurrentVersionCleanup({
    s3Client: mock.client as any,
    bucket: 'salon-test-bucket',
    retentionHours: 24,
    now: () => now,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.deletedVersions, 0);
  assert.equal(res2.deletedMarkers, 0);
  assert.equal(res2.freedBytes, 0);
  assert.equal(res2.skippedCurrentVersions, 2);
});

function createAdminTestDb(): AppDatabase {
  return {
    calls: [],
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
    halls: [],
    hallSources: [],
    hallUnsorted: [],
    hallSegments: [],
    hallDailyStats: [],
  };
}

async function sendJsonRequest(
  server: http.Server,
  method: string,
  path: string,
  options: { role?: string; body?: unknown } = {}
): Promise<{ status: number; body: any }> {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Server not bound');
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers: {
          ...(options.role ? { 'x-user-role': options.role } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = text;
          try {
            json = JSON.parse(text);
          } catch {
            // keep text
          }
          resolve({ status: res.statusCode || 0, body: json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Admin Hall Settings API: validates & persists S3 versioning policy, triggers suspended mode, enforces admin auth, and runs manual cleanup', async () => {
  const db = createAdminTestDb();
  const auditLogs: AccessLogEntry[] = [];
  const appliedModes: string[] = [];
  const cleanupCalls: Array<number | undefined> = [];

  const mockCleanupResult: S3VersionCleanupResult = {
    ok: true,
    s3Configured: true,
    bucket: 'salon-bucket',
    ranAt: '2026-04-20T12:00:00.000Z',
    retentionHours: 12,
    versioningStatus: 'Suspended',
    pagesScanned: 2,
    scannedVersions: 50,
    scannedMarkers: 5,
    skippedCurrentVersions: 10,
    skippedRecentNoncurrentVersions: 0,
    skippedRecentOrProtectedMarkers: 0,
    deletedVersions: 40,
    deletedMarkers: 5,
    freedBytes: 125_000_000,
    breakdownByGroup: { dataStoreVersions: 35, hallInboxVersions: 5, otherVersions: 0 },
    errors: [],
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminHallRouter({
      readStore: async () => db,
      writeStore: async () => {},
      logAccess: async (user, action, resource, ip, extra) => {
        auditLogs.push({
          id: `aud-${auditLogs.length}`,
          timestamp: new Date().toISOString(),
          user,
          action,
          resource,
          ip,
          category: extra?.category,
          details: extra?.details,
          role: extra?.role,
        });
      },
      applyBucketVersioningMode: async (mode) => {
        appliedModes.push(mode);
        return {
          s3Configured: true,
          versioningStatus: mode === 'suspended' ? 'Suspended' : 'Enabled',
          versioningChangedByApp: true,
        };
      },
      runS3VersionCleanup: async ({ retentionHours }) => {
        cleanupCalls.push(retentionHours);
        db.config.hallS3VersionCleanupLastRun = {
          ranAt: mockCleanupResult.ranAt,
          deletedVersions: mockCleanupResult.deletedVersions,
          deletedMarkers: mockCleanupResult.deletedMarkers,
          freedBytes: mockCleanupResult.freedBytes,
          scannedVersions: mockCleanupResult.scannedVersions,
          scannedMarkers: mockCleanupResult.scannedMarkers,
          skippedCurrentVersions: mockCleanupResult.skippedCurrentVersions,
          retentionHours: retentionHours ?? 24,
          versioningStatus: mockCleanupResult.versioningStatus,
          error: null,
        };
        return { ...mockCleanupResult, retentionHours: retentionHours ?? 24 };
      },
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const prevEnvMode = process.env.S3_BUCKET_VERSIONING_MODE;
  delete process.env.S3_BUCKET_VERSIONING_MODE;

  try {
    // 1. Non-admin is forbidden (403)
    const forbidCleanup = await sendJsonRequest(server, 'POST', '/api/admin/hall-s3-versions/cleanup', {
      role: 'operator',
      body: { retentionHours: 24 },
    });
    assert.equal(forbidCleanup.status, 403);

    // 2. Default GET /hall-settings returns preserve / 24h / 6h / enabled=true
    const get1 = await sendJsonRequest(server, 'GET', '/api/admin/hall-settings', { role: 'admin' });
    assert.equal(get1.status, 200);
    assert.equal(get1.body.settings.hallS3VersioningMode, 'preserve');
    assert.equal(get1.body.settings.hallS3VersionCleanupEnabled, true);
    assert.equal(get1.body.settings.hallS3VersionRetentionHours, 24);
    assert.equal(get1.body.settings.hallS3VersionCleanupIntervalHours, 6);

    // 3. Invalid enum or out-of-bounds values return 400
    const badMode = await sendJsonRequest(server, 'PATCH', '/api/admin/hall-settings', {
      role: 'admin',
      body: { hallS3VersioningMode: 'delete-all' },
    });
    assert.equal(badMode.status, 400);

    const badRetention = await sendJsonRequest(server, 'PATCH', '/api/admin/hall-settings', {
      role: 'admin',
      body: { hallS3VersionRetentionHours: 9999 },
    });
    assert.equal(badRetention.status, 400);

    const badCleanupHours = await sendJsonRequest(server, 'POST', '/api/admin/hall-s3-versions/cleanup', {
      role: 'admin',
      body: { retentionHours: -5 },
    });
    assert.equal(badCleanupHours.status, 400);

    // 4. Valid PATCH updates config and applies suspended versioning to bucket
    const patchOk = await sendJsonRequest(server, 'PATCH', '/api/admin/hall-settings', {
      role: 'admin',
      body: {
        hallS3VersioningMode: 'suspended',
        hallS3VersionCleanupEnabled: true,
        hallS3VersionRetentionHours: 12,
        hallS3VersionCleanupIntervalHours: 4,
      },
    });
    assert.equal(patchOk.status, 200);
    assert.equal(patchOk.body.settings.hallS3VersioningMode, 'suspended');
    assert.equal(patchOk.body.settings.hallS3VersionRetentionHours, 12);
    assert.equal(patchOk.body.settings.hallS3VersionCleanupIntervalHours, 4);
    assert.deepEqual(appliedModes, ['suspended']);
    assert.equal(patchOk.body.s3VersioningApplyResult.versioningStatus, 'Suspended');

    // 5. Manual cleanup trigger runs and records audit + last run summary
    const cleanupOk = await sendJsonRequest(server, 'POST', '/api/admin/hall-s3-versions/cleanup', {
      role: 'admin',
      body: { retentionHours: 12 },
    });
    assert.equal(cleanupOk.status, 200);
    assert.equal(cleanupOk.body.ok, true);
    assert.equal(cleanupOk.body.result.deletedVersions, 40);
    assert.equal(cleanupOk.body.result.freedBytes, 125_000_000);
    assert.deepEqual(cleanupCalls, [12]);
    assert.equal(cleanupOk.body.settings.hallS3VersionCleanupLastRun.deletedVersions, 40);
    assert.ok(auditLogs.some((l) => l.resource.includes('Ручная очистка неактуальных версий S3')));
  } finally {
    if (prevEnvMode === undefined) {
      delete process.env.S3_BUCKET_VERSIONING_MODE;
    } else {
      process.env.S3_BUCKET_VERSIONING_MODE = prevEnvMode;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('deleteS3KeyPermanently: removes all versions and delete markers of exact key by VersionId without touching prefix-sharing siblings', async () => {
  const now = new Date('2026-04-20T12:00:00.000Z');
  const targetKey = 'hall-inbox/main/20260420/mic1/seg_100000_000.wav';
  const siblingKey = 'hall-inbox/main/20260420/mic1/seg_100000_000.wav.json';

  const mock = createMockVersionedS3(
    [
      { Key: targetKey, VersionId: 'v-target-2', IsLatest: true, LastModified: now, Size: 2048 },
      { Key: targetKey, VersionId: 'v-target-1', IsLatest: false, LastModified: now, Size: 2048 },
      { Key: siblingKey, VersionId: 'v-sibling-1', IsLatest: true, LastModified: now, Size: 256 },
    ],
    [
      { Key: targetKey, VersionId: 'dm-target-1', IsLatest: false, LastModified: now },
      { Key: siblingKey, VersionId: 'dm-sibling-1', IsLatest: false, LastModified: now },
    ],
    { pageSize: 2 }
  );

  const res = await deleteS3KeyPermanently(mock.client as any, 'salon-bucket', targetKey);
  assert.equal(res.deletedVersions, 2);
  assert.equal(res.deletedMarkers, 1);
  assert.equal(res.usedBareDelete, false);

  // Target key has zero remaining versions and zero delete markers; sibling is completely untouched
  assert.deepEqual(
    mock.getVersions().map((v) => `${v.Key}#${v.VersionId}`),
    [`${siblingKey}#v-sibling-1`]
  );
  assert.deepEqual(
    mock.getMarkers().map((m) => `${m.Key}#${m.VersionId}`),
    [`${siblingKey}#dm-sibling-1`]
  );

  // Object versions were deleted BEFORE delete markers, every call passed explicit VersionId
  assert.equal(mock.deletedCalls.length, 3);
  assert.ok(mock.deletedCalls.every((c) => c.Key === targetKey && Boolean(c.VersionId)));
  assert.equal(mock.deletedCalls[2].VersionId, 'dm-target-1');
});

test('deleteS3KeyPermanently: falls back to HeadObject VersionId when ListObjectVersions is unsupported, and bare delete when null VersionId rejected', async () => {
  // Case A: ListObjectVersions NotImplemented -> HeadObject returns VersionId -> DeleteObject uses VersionId
  const deletedA: Array<{ Key: string; VersionId?: string }> = [];
  const clientA = {
    send: async (cmd: any) => {
      const name = cmd?.constructor?.name;
      if (name === 'ListObjectVersionsCommand') {
        const err: any = new Error('NotImplemented');
        err.Code = 'NotImplemented';
        throw err;
      }
      if (name === 'HeadObjectCommand') {
        return { VersionId: 'v-head-99' };
      }
      if (name === 'DeleteObjectCommand') {
        deletedA.push({ Key: cmd.input.Key, VersionId: cmd.input.VersionId });
        return {};
      }
      return {};
    },
  };
  const resA = await deleteS3KeyPermanently(clientA as any, 'bucket-a', 'hall-inbox/temp.wav');
  assert.equal(resA.deletedVersions, 1);
  assert.equal(resA.usedBareDelete, false);
  assert.deepEqual(deletedA, [{ Key: 'hall-inbox/temp.wav', VersionId: 'v-head-99' }]);

  // Case B: Unversioned bucket where VersionId='null' throws -> falls back cleanly to bare DeleteObject
  const deletedB: Array<{ Key: string; VersionId?: string }> = [];
  const clientB = {
    send: async (cmd: any) => {
      const name = cmd?.constructor?.name;
      if (name === 'ListObjectVersionsCommand') {
        return {
          Versions: [{ Key: 'hall-inbox/plain.wav', VersionId: 'null', IsLatest: true }],
          DeleteMarkers: [],
          IsTruncated: false,
        };
      }
      if (name === 'DeleteObjectCommand') {
        deletedB.push({ Key: cmd.input.Key, VersionId: cmd.input.VersionId });
        if (cmd.input.VersionId === 'null') {
          const err: any = new Error('InvalidArgument');
          err.Code = 'InvalidArgument';
          throw err;
        }
        return {};
      }
      return {};
    },
  };
  const resB = await deleteS3KeyPermanently(clientB as any, 'bucket-b', 'hall-inbox/plain.wav');
  assert.equal(resB.deletedVersions, 1);
  assert.equal(resB.usedBareDelete, true);
  assert.deepEqual(deletedB, [
    { Key: 'hall-inbox/plain.wav', VersionId: 'null' },
    { Key: 'hall-inbox/plain.wav', VersionId: undefined },
  ]);
});

