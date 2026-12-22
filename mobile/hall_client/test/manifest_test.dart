import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:hall_recorder_client/models/segment_manifest.dart';

Uint8List buildSyntheticMonoWav({
  int sampleRate = 16000,
  int channels = 1,
  int bitsPerSample = 16,
  int durationSec = 60,
}) {
  final byteRate = sampleRate * channels * (bitsPerSample ~/ 8);
  final dataSize = byteRate * durationSec;
  final totalSize = 44 + dataSize;
  final bytes = Uint8List(totalSize);
  final view = ByteData.sublistView(bytes);

  bytes.setRange(0, 4, ascii.encode('RIFF'));
  view.setUint32(4, 36 + dataSize, Endian.little);
  bytes.setRange(8, 12, ascii.encode('WAVE'));
  bytes.setRange(12, 16, ascii.encode('fmt '));
  view.setUint32(16, 16, Endian.little);
  view.setUint16(20, 1, Endian.little); // PCM
  view.setUint16(22, channels, Endian.little);
  view.setUint32(24, sampleRate, Endian.little);
  view.setUint32(28, byteRate, Endian.little);
  view.setUint16(32, channels * (bitsPerSample ~/ 8), Endian.little);
  view.setUint16(34, bitsPerSample, Endian.little);
  bytes.setRange(36, 40, ascii.encode('data'));
  view.setUint32(40, dataSize, Endian.little);

  return bytes;
}

void main() {
  group('SegmentContractHelper & HallSegmentManifest', () {
    test('builds exact contract stem seg_{HHMMSS}_{мс} in UTC', () {
      final startedAt = DateTime.utc(2026, 12, 21, 9, 5, 7, 42);
      expect(
        SegmentContractHelper.buildSegmentStem(startedAt),
        equals('seg_090507_042'),
      );
      expect(
        SegmentContractHelper.wavFilename(startedAt),
        equals('seg_090507_042.wav'),
      );
      expect(
        SegmentContractHelper.manifestFilename(startedAt),
        equals('seg_090507_042.json'),
      );
      expect(
        SegmentContractHelper.buildDateYmd(startedAt),
        equals('20261221'),
      );
    });

    test('computes honest sha256, size_bytes, and 60s duration from WAV bytes', () {
      final wavBytes = buildSyntheticMonoWav(durationSec: 60);
      final startedAt = DateTime.utc(2026, 12, 21, 10, 15, 0, 125);

      // 60s * 16000 Hz * 2 bytes/sample + 44 header = 1,920,044 bytes (~1.83 MiB)
      expect(wavBytes.length, equals(1920044));

      final manifest = SegmentContractHelper.buildManifestForWav(
        hallId: 'hall1',
        sourceId: 'android_hall1_01',
        startedAt: startedAt,
        wavBytes: wavBytes,
        clientMeta: {'device_model': 'Redmi 13C'},
      );

      final jsonMap = manifest.toJson();
      expect(jsonMap['schema_version'], equals('1.0'));
      expect(jsonMap['hall_id'], equals('hall1'));
      expect(jsonMap['source_id'], equals('android_hall1_01'));
      expect(jsonMap['started_at'], equals('2026-12-21T10:15:00.125Z'));
      expect(jsonMap['duration_sec'], equals(60.0));
      expect(jsonMap['sample_rate'], equals(16000));
      expect(jsonMap['channels'], equals(1));
      expect(jsonMap['format'], equals('wav'));
      expect(jsonMap['size_bytes'], equals(1920044));
      expect(jsonMap['source_kind'], equals('android'));
      expect(jsonMap['normalized'], isFalse);
      expect(
        RegExp(r'^[a-f0-9]{64}$').hasMatch(jsonMap['sha256'] as String),
        isTrue,
      );
      expect(
        jsonMap['sha256'],
        equals(SegmentContractHelper.computeSha256Hex(wavBytes)),
      );
    });
  });
}
