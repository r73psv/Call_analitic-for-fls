import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:hall_recorder_client/models/segment_manifest.dart';
import 'package:hall_recorder_client/services/event_logger.dart';
import 'package:hall_recorder_client/services/offline_segment_queue.dart';

Uint8List _fakeWavBytes(int seed) {
  final bytes = Uint8List(44 + 320);
  bytes.setRange(0, 4, 'RIFF'.codeUnits);
  bytes.setRange(8, 12, 'WAVE'.codeUnits);
  bytes.setRange(12, 16, 'fmt '.codeUnits);
  final view = ByteData.sublistView(bytes);
  view.setUint32(4, 36 + 320, Endian.little);
  view.setUint32(16, 16, Endian.little);
  view.setUint16(20, 1, Endian.little);
  view.setUint16(22, 1, Endian.little);
  view.setUint32(24, 16000, Endian.little);
  view.setUint32(28, 32000, Endian.little);
  view.setUint16(32, 2, Endian.little);
  view.setUint16(34, 16, Endian.little);
  bytes.setRange(36, 40, 'data'.codeUnits);
  view.setUint32(40, 320, Endian.little);
  bytes[44] = seed & 0xFF;
  bytes[45] = (seed >> 8) & 0xFF;
  return bytes;
}

void main() {
  group('OfflineSegmentQueue', () {
    late Directory tmpDir;
    late HallEventLogger logger;

    setUp(() async {
      tmpDir = await Directory.systemTemp.createTemp('hall_queue_test_');
      logger = HallEventLogger(logFile: File('${tmpDir.path}/client.log'));
    });

    tearDown(() async {
      if (await tmpDir.exists()) {
        await tmpDir.delete(recursive: true);
      }
    });

    test('delivers pending segments strictly in ascending started_at order without duplicates', () async {
      final queue = OfflineSegmentQueue(
        queueDir: Directory('${tmpDir.path}/queue'),
        maxSegments: 500,
        logger: logger,
      );
      await queue.initialize();

      // Кладём сегменты вразнобой
      final times = [
        DateTime.utc(2026, 12, 21, 10, 2, 0),
        DateTime.utc(2026, 12, 21, 10, 0, 0),
        DateTime.utc(2026, 12, 21, 10, 1, 0),
      ];
      for (var i = 0; i < times.length; i++) {
        final wav = _fakeWavBytes(i + 1);
        final manifest = SegmentContractHelper.buildManifestForWav(
          hallId: 'hall1',
          sourceId: 'android_01',
          startedAt: times[i],
          wavBytes: wav,
        );
        await queue.enqueueWavBytes(wavBytes: wav, manifest: manifest);
      }

      expect(queue.pendingCount, equals(3));

      final deliveredOrder = <String>[];
      while (true) {
        final next = queue.peekOldestPending();
        if (next == null) break;
        deliveredOrder.add(next.manifest.startedAtIsoUtc);
        await queue.markDelivered(next);
      }

      expect(deliveredOrder, equals([
        '2026-12-21T10:00:00.000Z',
        '2026-12-21T10:01:00.000Z',
        '2026-12-21T10:02:00.000Z',
      ]));
      expect(queue.pendingCount, equals(0));

      // Повторная постановка уже доставленного сегмента игнорируется (нет дублей)
      final dupWav = _fakeWavBytes(2);
      final dupManifest = SegmentContractHelper.buildManifestForWav(
        hallId: 'hall1',
        sourceId: 'android_01',
        startedAt: times[1],
        wavBytes: dupWav,
      );
      final dupRes = await queue.enqueueWavBytes(
        wavBytes: dupWav,
        manifest: dupManifest,
      );
      expect(dupRes.skippedAsAlreadyDelivered, isTrue);
      expect(queue.pendingCount, equals(0));
    });

    test('evicts oldest segments on overflow (> maxSegments) and writes queue_overflow_evicted log', () async {
      final queue = OfflineSegmentQueue(
        queueDir: Directory('${tmpDir.path}/queue_cap'),
        maxSegments: 3,
        logger: logger,
      );
      await queue.initialize();

      for (var i = 0; i < 5; i++) {
        final ts = DateTime.utc(2026, 12, 21, 11, i, 0);
        final wav = _fakeWavBytes(100 + i);
        final manifest = SegmentContractHelper.buildManifestForWav(
          hallId: 'hall1',
          sourceId: 'android_01',
          startedAt: ts,
          wavBytes: wav,
        );
        await queue.enqueueWavBytes(wavBytes: wav, manifest: manifest);
      }

      expect(queue.pendingCount, equals(3));
      expect(queue.overflowEvictionsTotal, equals(2));

      final remainingTimes = queue.pendingSnapshot
          .map((e) => e.manifest.startedAtIsoUtc)
          .toList();
      expect(remainingTimes, equals([
        '2026-12-21T11:02:00.000Z',
        '2026-12-21T11:03:00.000Z',
        '2026-12-21T11:04:00.000Z',
      ]));

      final overflowLogs = logger.recentEntries
          .where((line) => line.contains('[queue_overflow_evicted]'))
          .toList();
      expect(overflowLogs.length, equals(2));
    });

    test('recovers pending pairs from disk after reboot and removes .tmp files', () async {
      final qDir = Directory('${tmpDir.path}/queue_reboot');
      final queue1 = OfflineSegmentQueue(
        queueDir: qDir,
        maxSegments: 500,
        logger: logger,
      );
      await queue1.initialize();

      final wav = _fakeWavBytes(77);
      final ts = DateTime.utc(2026, 12, 21, 12, 0, 0);
      final manifest = SegmentContractHelper.buildManifestForWav(
        hallId: 'hall2',
        sourceId: 'android_02',
        startedAt: ts,
        wavBytes: wav,
      );
      await queue1.enqueueWavBytes(wavBytes: wav, manifest: manifest);

      // Имитируем незавершённый .tmp файл при внезапном выключении питания
      final tmpFile = File('${qDir.path}/seg_120100_000.recording.tmp');
      await tmpFile.writeAsBytes([1, 2, 3]);

      final queue2 = OfflineSegmentQueue(
        queueDir: qDir,
        maxSegments: 500,
        logger: logger,
      );
      await queue2.initialize();

      expect(queue2.pendingCount, equals(1));
      expect(await tmpFile.exists(), isFalse);
      expect(queue2.peekOldestPending()?.manifest.hallId, equals('hall2'));
    });
  });
}
