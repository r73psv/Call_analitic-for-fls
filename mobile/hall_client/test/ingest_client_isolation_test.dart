import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:hall_recorder_client/models/client_config.dart';
import 'package:hall_recorder_client/models/segment_manifest.dart';
import 'package:hall_recorder_client/services/event_logger.dart';
import 'package:hall_recorder_client/services/hall_ingest_api_client.dart';
import 'package:hall_recorder_client/services/offline_segment_queue.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

http.Response _jsonUtf8Response(
  Map<String, dynamic> payload,
  int statusCode, {
  Map<String, String> extraHeaders = const {},
}) {
  return http.Response.bytes(
    utf8.encode(jsonEncode(payload)),
    statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  );
}

void main() {
  group('HallIngestApiClient protocol & strict isolation', () {
    final recordedUris = <Uri>[];

    setUp(() {
      recordedUris.clear();
    });

    test('verifyToken calls ONLY /api/hall/ingest/verify and parses hall metadata', () async {
      final mockHttp = MockClient((req) async {
        recordedUris.add(req.url);
        expect(req.headers['authorization'] ?? req.headers['Authorization'],
            equals('Bearer htok_test_valid'));
        return _jsonUtf8Response(
          {
            'ok': true,
            'valid': true,
            'hall_id': 'hall1',
            'hall_name': 'Зал 1',
            'heartbeat_timeout_minutes': 10,
            'recommended_heartbeat_sec': 180,
            'max_segment_mb': 50,
            'segment_seconds': 60,
            'auto_register_sources': true,
            'source_status': 'will_auto_register',
          },
          200,
        );
      });

      final client = HallIngestApiClient(httpClient: mockHttp);
      final res = await client.verifyToken(
        serverBaseUrl: 'https://server.local/',
        token: 'htok_test_valid',
        sourceId: 'android_hall1_01',
      );

      expect(res.valid, isTrue);
      expect(res.hallId, equals('hall1'));
      expect(res.hallName, equals('Зал 1'));
      expect(recordedUris.single.path, equals('/api/hall/ingest/verify'));
    });

    test('handles 401 token revoked, 429 Retry-After, and heartbeat_only strictly via /api/hall/ingest', () async {
      var mode = '401';
      final mockHttp = MockClient((req) async {
        recordedUris.add(req.url);
        if (mode == '401') {
          return _jsonUtf8Response({'ok': false, 'error': 'Revoked'}, 401);
        }
        if (mode == '429') {
          return _jsonUtf8Response(
            {'ok': false, 'error': 'Rate limit'},
            429,
            extraHeaders: {'retry-after': '75'},
          );
        }
        return _jsonUtf8Response(
          {
            'ok': true,
            'status': 'heartbeat_ok',
            'last_seen_at': '2026-12-21T12:00:00.000Z',
          },
          200,
        );
      });

      final client = HallIngestApiClient(httpClient: mockHttp);
      const cfg = HallClientConfig(
        serverBaseUrl: 'https://server.local',
        hallId: 'hall1',
        hallName: 'Зал 1',
        sourceId: 'android_hall1_01',
        sourceName: 'Телефон Зал 1',
      );

      final r401 = await client.sendHeartbeat(
        config: cfg,
        token: 'htok_revoked',
        stateLabel: 'paused',
      );
      expect(r401.kind, equals(IngestOutcomeKind.tokenRevoked));

      mode = '429';
      final r429 = await client.sendHeartbeat(
        config: cfg,
        token: 'htok_valid',
        stateLabel: 'paused',
      );
      expect(r429.kind, equals(IngestOutcomeKind.rateLimited));
      expect(r429.retryAfter, equals(const Duration(seconds: 75)));

      mode = '200';
      final r200 = await client.sendHeartbeat(
        config: cfg,
        token: 'htok_valid',
        stateLabel: 'paused_audio_focus',
      );
      expect(r200.isSuccess, isTrue);

      // Изоляция: ВСЕ запросы шли исключительно на /api/hall/ingest
      for (final uri in recordedUris) {
        expect(uri.path, equals('/api/hall/ingest'));
        expect(uri.path, isNot(contains('/api/calls')));
        expect(uri.path, isNot(contains('/api/megafon')));
        expect(uri.host, isNot(contains('s3')));
      }
    });

    test('uploads multipart wav + json pair to /api/hall/ingest', () async {
      final tmpDir = await Directory.systemTemp.createTemp('hall_upload_test_');
      try {
        final queue = OfflineSegmentQueue(
          queueDir: Directory('${tmpDir.path}/q'),
          logger: HallEventLogger(),
        );
        await queue.initialize();

        final wavBytes = Uint8List(44 + 640);
        wavBytes.setRange(0, 4, 'RIFF'.codeUnits);
        wavBytes.setRange(8, 12, 'WAVE'.codeUnits);
        final manifest = SegmentContractHelper.buildManifestForWav(
          hallId: 'hall1',
          sourceId: 'android_hall1_01',
          startedAt: DateTime.utc(2026, 12, 21, 14, 0, 0),
          wavBytes: wavBytes,
          measuredDurationSec: 60,
        );
        final enq = await queue.enqueueWavBytes(
          wavBytes: wavBytes,
          manifest: manifest,
        );

        final mockHttp = MockClient((req) async {
          recordedUris.add(req.url);
          expect(req.method, equals('POST'));
          expect(req.url.path, equals('/api/hall/ingest'));
          return _jsonUtf8Response(
            {'ok': true, 'accepted': true, 'status': 'accepted'},
            202,
          );
        });

        final client = HallIngestApiClient(httpClient: mockHttp);
        const cfg = HallClientConfig(
          serverBaseUrl: 'https://server.local',
          hallId: 'hall1',
          hallName: 'Зал 1',
          sourceId: 'android_hall1_01',
          sourceName: 'Телефон Зал 1',
        );

        final res = await client.uploadQueuedSegment(
          config: cfg,
          token: 'htok_valid',
          item: enq.item,
        );
        expect(res.kind, equals(IngestOutcomeKind.delivered));
        expect(recordedUris.single.path, equals('/api/hall/ingest'));
      } finally {
        if (await tmpDir.exists()) {
          await tmpDir.delete(recursive: true);
        }
      }
    });
  });
}
