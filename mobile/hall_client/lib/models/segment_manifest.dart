import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

/// Серверный контракт JSON-манифеста `seg_{HHMMSS}_{мс}.json` (schema_version: "1.0").
/// Полностью соответствует `docs/HALL_RECORDING_MODULE.md` и `src/services/hallInboxContract.ts`.
class HallSegmentManifest {
  static const String schemaVersion = '1.0';
  static const String defaultSourceKind = 'android';

  final String hallId;
  final String sourceId;
  final String startedAtIsoUtc;
  final double durationSec;
  final int sampleRate;
  final int channels;
  final String format;
  final String sha256Hex;
  final int sizeBytes;
  final String sourceKind;
  final bool normalized;
  final Map<String, String> clientMeta;
  final String createdAtIsoUtc;

  const HallSegmentManifest({
    required this.hallId,
    required this.sourceId,
    required this.startedAtIsoUtc,
    required this.durationSec,
    this.sampleRate = 16000,
    this.channels = 1,
    this.format = 'wav',
    required this.sha256Hex,
    required this.sizeBytes,
    this.sourceKind = defaultSourceKind,
    this.normalized = false,
    this.clientMeta = const {},
    required this.createdAtIsoUtc,
  });

  Map<String, dynamic> toJson() => {
        'schema_version': schemaVersion,
        'hall_id': hallId,
        'source_id': sourceId,
        'started_at': startedAtIsoUtc,
        'duration_sec': double.parse(durationSec.toStringAsFixed(3)),
        'sample_rate': sampleRate,
        'channels': channels,
        'format': format,
        'sha256': sha256Hex.toLowerCase(),
        'size_bytes': sizeBytes,
        'source_kind': sourceKind,
        'normalized': normalized,
        if (clientMeta.isNotEmpty) 'client_meta': clientMeta,
        'created_at': createdAtIsoUtc,
      };

  String toJsonString({bool pretty = true}) => pretty
      ? const JsonEncoder.withIndent('  ').convert(toJson())
      : jsonEncode(toJson());

  factory HallSegmentManifest.fromJson(Map<String, dynamic> json) {
    final rawMeta = json['client_meta'];
    final meta = <String, String>{};
    if (rawMeta is Map) {
      for (final entry in rawMeta.entries) {
        if (entry.value != null) {
          meta[entry.key.toString()] = entry.value.toString();
        }
      }
    }
    return HallSegmentManifest(
      hallId: (json['hall_id'] as String? ?? '').trim(),
      sourceId: (json['source_id'] as String? ?? '').trim(),
      startedAtIsoUtc: (json['started_at'] as String? ?? '').trim(),
      durationSec: (json['duration_sec'] as num?)?.toDouble() ?? 0,
      sampleRate: (json['sample_rate'] as num?)?.toInt() ?? 16000,
      channels: (json['channels'] as num?)?.toInt() ?? 1,
      format: (json['format'] as String? ?? 'wav').trim(),
      sha256Hex: (json['sha256'] as String? ?? '').trim().toLowerCase(),
      sizeBytes: (json['size_bytes'] as num?)?.toInt() ?? 0,
      sourceKind:
          (json['source_kind'] as String? ?? defaultSourceKind).trim(),
      normalized: json['normalized'] as bool? ?? false,
      clientMeta: meta,
      createdAtIsoUtc: (json['created_at'] as String? ?? '').trim(),
    );
  }
}

/// Информация о разобранном заголовке WAV PCM.
class WavHeaderInfo {
  final int sampleRate;
  final int channels;
  final int bitsPerSample;
  final int dataSizeBytes;
  final double durationSec;

  const WavHeaderInfo({
    required this.sampleRate,
    required this.channels,
    required this.bitsPerSample,
    required this.dataSizeBytes,
    required this.durationSec,
  });
}

/// Утилиты локальной подготовки пары `seg_{HHMMSS}_{мс}.wav` + `.json`.
class SegmentContractHelper {
  static final RegExp segmentStemRegExp =
      RegExp(r'^seg_(\d{2})(\d{2})(\d{2})_(\d{3})$');

  /// Формирует контрактное имя без расширения: `seg_{HHMMSS}_{мс}` в UTC.
  static String buildSegmentStem(DateTime startedAt) {
    final utc = startedAt.toUtc();
    final hh = utc.hour.toString().padLeft(2, '0');
    final mm = utc.minute.toString().padLeft(2, '0');
    final ss = utc.second.toString().padLeft(2, '0');
    final ms = utc.millisecond.toString().padLeft(3, '0');
    return 'seg_$hh$mm${ss}_$ms';
  }

  /// Формирует дату `YYYYMMDD` (UTC) для локального каталога сегментов.
  static String buildDateYmd(DateTime startedAt) {
    final utc = startedAt.toUtc();
    final y = utc.year.toString().padLeft(4, '0');
    final m = utc.month.toString().padLeft(2, '0');
    final d = utc.day.toString().padLeft(2, '0');
    return '$y$m$d';
  }

  static String wavFilename(DateTime startedAt) =>
      '${buildSegmentStem(startedAt)}.wav';

  static String manifestFilename(DateTime startedAt) =>
      '${buildSegmentStem(startedAt)}.json';

  /// Вычисляет честный SHA-256 (64 hex-символа в нижнем регистре) содержимого WAV.
  static String computeSha256Hex(List<int> bytes) {
    return sha256.convert(bytes).toString().toLowerCase();
  }

  /// Разбирает стандартный RIFF/WAVE заголовок и вычисляет фактическую длительность.
  /// Возвращает `null`, если байты не являются валидным PCM WAV.
  static WavHeaderInfo? parseWavHeader(Uint8List bytes) {
    if (bytes.length < 44) return null;
    final view = ByteData.sublistView(bytes);
    final riff = String.fromCharCodes(bytes.sublist(0, 4));
    final wave = String.fromCharCodes(bytes.sublist(8, 12));
    if (riff != 'RIFF' || wave != 'WAVE') return null;

    int offset = 12;
    int? channels;
    int? sampleRate;
    int? bitsPerSample;
    int? byteRate;
    int? dataSize;

    while (offset + 8 <= bytes.length) {
      final chunkId = String.fromCharCodes(bytes.sublist(offset, offset + 4));
      final chunkSize = view.getUint32(offset + 4, Endian.little);
      final payloadStart = offset + 8;

      if (chunkId == 'fmt ' && payloadStart + 16 <= bytes.length) {
        channels = view.getUint16(payloadStart + 2, Endian.little);
        sampleRate = view.getUint32(payloadStart + 4, Endian.little);
        byteRate = view.getUint32(payloadStart + 8, Endian.little);
        bitsPerSample = view.getUint16(payloadStart + 14, Endian.little);
      } else if (chunkId == 'data') {
        final available = bytes.length - payloadStart;
        dataSize = chunkSize > 0 && chunkSize <= available
            ? chunkSize
            : available;
        break;
      }

      // RIFF chunks are word-aligned (padded to even byte boundary)
      final step = 8 + chunkSize + (chunkSize.isOdd ? 1 : 0);
      if (step <= 8) break;
      offset += step;
    }

    if (channels == null ||
        sampleRate == null ||
        bitsPerSample == null ||
        dataSize == null ||
        channels <= 0 ||
        sampleRate <= 0 ||
        bitsPerSample <= 0) {
      return null;
    }

    final effectiveByteRate = (byteRate != null && byteRate > 0)
        ? byteRate
        : sampleRate * channels * (bitsPerSample ~/ 8);
    if (effectiveByteRate <= 0) return null;

    final durationSec = dataSize / effectiveByteRate;
    if (!durationSec.isFinite || durationSec <= 0) return null;

    return WavHeaderInfo(
      sampleRate: sampleRate,
      channels: channels,
      bitsPerSample: bitsPerSample,
      dataSizeBytes: dataSize,
      durationSec: durationSec,
    );
  }

  /// Собирает честный `HallSegmentManifest` по фактическим байтам WAV-файла.
  /// - `sha256` и `size_bytes` вычисляются строго по `wavBytes`.
  /// - `duration_sec`, `sample_rate`, `channels` берутся из WAV-заголовка
  ///   (с fallback на измеренную длительность записи, если заголовок нестандартный).
  static HallSegmentManifest buildManifestForWav({
    required String hallId,
    required String sourceId,
    required DateTime startedAt,
    required Uint8List wavBytes,
    double? measuredDurationSec,
    String sourceKind = HallSegmentManifest.defaultSourceKind,
    Map<String, String> clientMeta = const {},
    DateTime? now,
  }) {
    final wavInfo = parseWavHeader(wavBytes);
    final durationSec = wavInfo != null && wavInfo.durationSec > 0
        ? wavInfo.durationSec
        : (measuredDurationSec != null && measuredDurationSec > 0
            ? measuredDurationSec
            : 0.001);

    final createdAt = (now ?? DateTime.now()).toUtc();
    return HallSegmentManifest(
      hallId: hallId.trim(),
      sourceId: sourceId.trim(),
      startedAtIsoUtc: startedAt.toUtc().toIso8601String(),
      durationSec: durationSec,
      sampleRate: wavInfo?.sampleRate ?? 16000,
      channels: wavInfo?.channels ?? 1,
      format: 'wav',
      sha256Hex: computeSha256Hex(wavBytes),
      sizeBytes: wavBytes.length,
      sourceKind: sourceKind,
      normalized: false,
      clientMeta: clientMeta,
      createdAtIsoUtc: createdAt.toIso8601String(),
    );
  }
}
