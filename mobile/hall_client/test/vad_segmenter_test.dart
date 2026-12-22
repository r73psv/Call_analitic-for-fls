import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:hall_recorder_client/models/client_config.dart';
import 'package:hall_recorder_client/models/segment_manifest.dart';
import 'package:hall_recorder_client/services/hall_ingest_api_client.dart';
import 'package:hall_recorder_client/services/vad_segmenter.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// Генерирует сырой PCM16 16kHz mono буфер заданной длительности и амплитуды (0.0..1.0).
Uint8List _generateSinePcm16({
  required double durationSec,
  required double amplitude,
  double freqHz = 440.0,
  int sampleRate = 16000,
}) {
  final sampleCount = (durationSec * sampleRate).round();
  final out = Uint8List(sampleCount * 2);
  final view = ByteData.sublistView(out);
  for (int i = 0; i < sampleCount; i++) {
    final v = math.sin(2.0 * math.pi * freqHz * i / sampleRate) * amplitude;
    final sample = (v * 32767.0).round().clamp(-32768, 32767);
    view.setInt16(i * 2, sample, Endian.little);
  }
  return out;
}

Uint8List _generateSilencePcm16(double durationSec, {int sampleRate = 16000}) {
  return Uint8List((durationSec * sampleRate).round() * 2);
}

void main() {
  group('AdaptiveVadSegmenter', () {
    test('pure silence emits zero segments and reports 0% speech / 100% silence', () {
      final segmenter = AdaptiveVadSegmenter(
        config: const VadConfig(
          enabled: true,
          minRms: 0.015,
          adaptiveMarginDb: 9.0,
          silenceStopSec: 4.0,
          preRollMs: 1500,
          maxSegmentSec: 60,
        ),
      );

      final t0 = DateTime.utc(2026, 12, 22, 10, 0, 0);
      final emitted = <CompletedVadSegment>[];
      for (int sec = 1; sec <= 60; sec++) {
        final chunk = _generateSilencePcm16(1.0);
        emitted.addAll(
          segmenter.addPcmChunk(
            chunk,
            chunkEndedAtUtc: t0.add(Duration(seconds: sec)),
          ),
        );
      }
      final flushed = segmenter.flush(nowUtc: t0.add(const Duration(seconds: 60)));

      expect(emitted, isEmpty);
      expect(flushed, isNull);

      final stats = segmenter.hourlyTracker.snapshot(t0.add(const Duration(seconds: 60)));
      expect(stats.speechPercent, equals(0));
      expect(stats.silencePercent, equals(100));
      expect(stats.emittedSegmentsLastHour, equals(0));
    });

    test('preserves pre-roll before phrase start and closes after configured silence pause', () {
      final segmenter = AdaptiveVadSegmenter(
        config: const VadConfig(
          enabled: true,
          minRms: 0.015,
          adaptiveMarginDb: 9.0,
          silenceStopSec: 4.0,
          preRollMs: 1500,
          maxSegmentSec: 60,
          tailKeepMs: 500,
        ),
      );

      final t0 = DateTime.utc(2026, 12, 22, 10, 5, 0);
      final emitted = <CompletedVadSegment>[];
      var elapsedSec = 0.0;

      void pushChunk(Uint8List pcm, double sec) {
        elapsedSec += sec;
        emitted.addAll(
          segmenter.addPcmChunk(
            pcm,
            chunkEndedAtUtc: t0.add(Duration(milliseconds: (elapsedSec * 1000).round())),
          ),
        );
      }

      // 5 секунд тишины -> пре-ролл буфер наполнен на 1.5 с
      pushChunk(_generateSilencePcm16(5.0), 5.0);
      expect(emitted, isEmpty);

      // 6 секунд речи
      pushChunk(_generateSinePcm16(durationSec: 6.0, amplitude: 0.25), 6.0);
      expect(emitted, isEmpty);
      expect(segmenter.isSpeechActive, isTrue);

      // 3 секунды паузы (меньше порога 4.0 с) -> сегмент ещё открыт
      pushChunk(_generateSilencePcm16(3.0), 3.0);
      expect(emitted, isEmpty);

      // ещё 1.5 секунды паузы (итого 4.5 с >= 4.0 с) -> сегмент закрывается сам!
      pushChunk(_generateSilencePcm16(1.5), 1.5);
      expect(emitted.length, equals(1));
      expect(segmenter.isSpeechActive, isFalse);

      final seg = emitted.single;
      expect(seg.closedByMaxDuration, isFalse);
      // Длительность: 1.5 с пре-ролл + 6.0 с речь + 0.5 с оставленный хвост = ~8.0 с (значительно короче 60 с!)
      expect(seg.durationSec, closeTo(8.0, 0.25));
      // Время начала сдвинуто на пре-ролл 1.5 с назад от 5.0 с -> ~3.5 с от t0
      final startOffsetSec = seg.startedAtUtc.difference(t0).inMilliseconds / 1000.0;
      expect(startOffsetSec, closeTo(3.5, 0.25));

      // WAV заголовок валиден и соответствует серверному контракту 16 kHz mono
      final wavInfo = SegmentContractHelper.parseWavHeader(seg.wavBytes);
      expect(wavInfo, isNotNull);
      expect(wavInfo!.sampleRate, equals(16000));
      expect(wavInfo.channels, equals(1));
      expect(wavInfo.bitsPerSample, equals(16));
      expect(wavInfo.durationSec, closeTo(seg.durationSec, 0.05));
    });

    test('forces cut at 60s upper limit during continuous speech without losing samples', () {
      final segmenter = AdaptiveVadSegmenter(
        config: const VadConfig(
          enabled: true,
          minRms: 0.015,
          adaptiveMarginDb: 9.0,
          silenceStopSec: 4.0,
          preRollMs: 1000,
          maxSegmentSec: 60,
        ),
      );

      final t0 = DateTime.utc(2026, 12, 22, 11, 0, 0);
      final emitted = <CompletedVadSegment>[];
      var elapsedSec = 0;

      // 2 с тишины (пре-ролл 1 с) + 95 с непрерывной речи + 5 с тишины
      for (int i = 0; i < 2; i++) {
        elapsedSec += 1;
        emitted.addAll(
          segmenter.addPcmChunk(
            _generateSilencePcm16(1.0),
            chunkEndedAtUtc: t0.add(Duration(seconds: elapsedSec)),
          ),
        );
      }
      for (int i = 0; i < 95; i++) {
        elapsedSec += 1;
        emitted.addAll(
          segmenter.addPcmChunk(
            _generateSinePcm16(durationSec: 1.0, amplitude: 0.30),
            chunkEndedAtUtc: t0.add(Duration(seconds: elapsedSec)),
          ),
        );
      }
      for (int i = 0; i < 5; i++) {
        elapsedSec += 1;
        emitted.addAll(
          segmenter.addPcmChunk(
            _generateSilencePcm16(1.0),
            chunkEndedAtUtc: t0.add(Duration(seconds: elapsedSec)),
          ),
        );
      }

      expect(emitted.length, equals(2));
      expect(emitted[0].closedByMaxDuration, isTrue);
      expect(emitted[0].durationSec, closeTo(60.0, 0.2));
      expect(emitted[1].closedByMaxDuration, isFalse);
      // Остаток речи: 95 - (60 - 1 пре-ролл) = 36 с + 0.5 с хвост
      expect(emitted[1].durationSec, closeTo(36.5, 0.4));
    });

    test('50% speech / 50% silence hall emits zero empty segments and halves storage', () {
      final segmenter = AdaptiveVadSegmenter(
        config: const VadConfig(
          enabled: true,
          minRms: 0.015,
          adaptiveMarginDb: 9.0,
          silenceStopSec: 4.0,
          preRollMs: 1500,
          maxSegmentSec: 60,
          tailKeepMs: 500,
        ),
      );

      final t0 = DateTime.utc(2026, 12, 22, 12, 0, 0);
      final emitted = <CompletedVadSegment>[];
      var elapsedSec = 0;

      // 6 минут зала: 6 циклов по (30 с тишины + 30 с речи) = ровно 50% речи и 50% тишины
      for (int cycle = 0; cycle < 6; cycle++) {
        for (int s = 0; s < 30; s++) {
          elapsedSec += 1;
          emitted.addAll(
            segmenter.addPcmChunk(
              _generateSilencePcm16(1.0),
              chunkEndedAtUtc: t0.add(Duration(seconds: elapsedSec)),
            ),
          );
        }
        for (int s = 0; s < 30; s++) {
          elapsedSec += 1;
          emitted.addAll(
            segmenter.addPcmChunk(
              _generateSinePcm16(durationSec: 1.0, amplitude: 0.25),
              chunkEndedAtUtc: t0.add(Duration(seconds: elapsedSec)),
            ),
          );
        }
      }
      // Завершающая пауза 5 с для закрытия последнего речевого сегмента
      for (int s = 0; s < 5; s++) {
        elapsedSec += 1;
        emitted.addAll(
          segmenter.addPcmChunk(
            _generateSilencePcm16(1.0),
            chunkEndedAtUtc: t0.add(Duration(seconds: elapsedSec)),
          ),
        );
      }

      // Ровно 6 речевых сегментов (ни одного пустого!)
      expect(emitted.length, equals(6));
      for (final seg in emitted) {
        expect(seg.speechDurationSec, greaterThan(25.0));
      }

      // Суммарный объём WAV существенно меньше записи без VAD (6 мин * 32000 байт/с = 11.52 МБ)
      final totalVadBytes = emitted.fold<int>(0, (sum, s) => sum + s.wavBytes.length);
      final fullTimerBytes = elapsedSec * 16000 * 2;
      expect(totalVadBytes, lessThan((fullTimerBytes * 0.62).round()));

      final stats = segmenter.hourlyTracker.snapshot(t0.add(Duration(seconds: elapsedSec)));
      expect(stats.speechPercent, inInclusiveRange(45, 55));
      expect(stats.silencePercent, inInclusiveRange(45, 55));
      expect(stats.emittedSegmentsLastHour, equals(6));
    });

    test('adapts noise floor to steady room hum without false triggers and detects speech above margin', () {
      final segmenter = AdaptiveVadSegmenter(
        config: const VadConfig(
          enabled: true,
          minRms: 0.010,
          adaptiveMarginDb: 9.0, // ~2.82x above noise floor
          silenceStopSec: 3.0,
          preRollMs: 1000,
          maxSegmentSec: 60,
        ),
      );

      final t0 = DateTime.utc(2026, 12, 22, 13, 0, 0);
      final emitted = <CompletedVadSegment>[];
      var elapsedSec = 0;

      // Постоянный умеренный фоновый гул кондиционера (амплитуда 0.011 -> RMS ~0.0078, ниже порога 0.010)
      for (int s = 0; s < 15; s++) {
        elapsedSec += 1;
        emitted.addAll(
          segmenter.addPcmChunk(
            _generateSinePcm16(durationSec: 1.0, amplitude: 0.011, freqHz: 120),
            chunkEndedAtUtc: t0.add(Duration(seconds: elapsedSec)),
          ),
        );
      }
      expect(emitted, isEmpty);
      expect(segmenter.noiseFloorRms, greaterThan(0.005));

      // Речь существенно выше адаптивного порога (амплитуда 0.18 -> RMS ~0.127)
      for (int s = 0; s < 4; s++) {
        elapsedSec += 1;
        emitted.addAll(
          segmenter.addPcmChunk(
            _generateSinePcm16(durationSec: 1.0, amplitude: 0.18, freqHz: 500),
            chunkEndedAtUtc: t0.add(Duration(seconds: elapsedSec)),
          ),
        );
      }
      // Возврат к фоновому гулу на 4 секунды -> сегмент должен корректно закрыться
      for (int s = 0; s < 4; s++) {
        elapsedSec += 1;
        emitted.addAll(
          segmenter.addPcmChunk(
            _generateSinePcm16(durationSec: 1.0, amplitude: 0.011, freqHz: 120),
            chunkEndedAtUtc: t0.add(Duration(seconds: elapsedSec)),
          ),
        );
      }

      expect(emitted.length, equals(1));
      expect(emitted.single.speechDurationSec, closeTo(4.0, 0.3));
    });

    test('HallIngestApiClient parses server vad_settings from verify and heartbeat responses', () async {
      final mockHttp = MockClient((req) async {
        final payload = req.url.path.endsWith('/verify')
            ? {
                'ok': true,
                'valid': true,
                'hall_id': 'hall1',
                'hall_name': 'Зал 1',
                'segment_seconds': 55,
                'vad_settings': {
                  'enabled': true,
                  'min_rms': 0.02,
                  'adaptive_margin_db': 10.5,
                  'silence_stop_sec': 3.5,
                  'pre_roll_ms': 1800,
                  'max_segment_sec': 55,
                },
              }
            : {
                'ok': true,
                'status': 'heartbeat_ok',
                'last_seen_at': '2026-12-22T12:00:00.000Z',
                'vad_settings': {
                  'enabled': true,
                  'min_rms': 0.018,
                  'adaptive_margin_db': 8.5,
                  'silence_stop_sec': 4.5,
                  'pre_roll_ms': 1400,
                  'max_segment_sec': 60,
                },
              };

        return http.Response.bytes(
          utf8.encode(jsonEncode(payload)),
          200,
          headers: const {'content-type': 'application/json; charset=utf-8'},
        );
      });

      final client = HallIngestApiClient(httpClient: mockHttp);
      final verifyRes = await client.verifyToken(
        serverBaseUrl: 'https://server.local',
        token: 'htok_valid',
      );
      expect(verifyRes.valid, isTrue);
      expect(verifyRes.vadConfig, isNotNull);
      expect(verifyRes.vadConfig!.minRms, closeTo(0.02, 0.0001));
      expect(verifyRes.vadConfig!.silenceStopSec, closeTo(3.5, 0.01));
      expect(verifyRes.vadConfig!.preRollMs, equals(1800));
      expect(verifyRes.vadConfig!.maxSegmentSec, equals(55));

      const cfg = HallClientConfig(
        serverBaseUrl: 'https://server.local',
        hallId: 'hall1',
        hallName: 'Зал 1',
        sourceId: 'android_hall1_01',
        sourceName: 'Телефон Зал 1',
      );
      final hbRes = await client.sendHeartbeat(
        config: cfg,
        token: 'htok_valid',
        stateLabel: 'recording',
      );
      expect(hbRes.isSuccess, isTrue);
      expect(hbRes.vadConfig, isNotNull);
      expect(hbRes.vadConfig!.minRms, closeTo(0.018, 0.0001));
      expect(hbRes.vadConfig!.adaptiveMarginDb, closeTo(8.5, 0.01));
      expect(hbRes.vadConfig!.silenceStopSec, closeTo(4.5, 0.01));
      expect(hbRes.vadConfig!.preRollMs, equals(1400));
    });

    test('HallIngestApiClient estimates server clock offset using RTT midpoint and rejects high-RTT outliers', () async {
      // Устройство отстаёт от сервера на +120_000 мс (2 минуты), RTT = 200 мс
      final deviceTimes = <DateTime>[
        DateTime.utc(2026, 12, 22, 12, 0, 0, 0), // verify send
        DateTime.utc(2026, 12, 22, 12, 0, 0, 200), // verify recv (midpoint = 12:00:00.100)
        DateTime.utc(2026, 12, 22, 12, 1, 0, 0), // heartbeat send
        DateTime.utc(2026, 12, 22, 12, 1, 0, 400), // heartbeat recv (midpoint = 12:01:00.200)
      ];
      var clockIdx = 0;

      final mockHttp = MockClient((req) async {
        final payload = req.url.path.endsWith('/verify')
            ? {
                'ok': true,
                'valid': true,
                'hall_id': 'hall1',
                'hall_name': 'Зал 1',
                'server_time_utc': '2026-12-22T12:02:00.100Z',
              }
            : {
                'ok': true,
                'status': 'heartbeat_ok',
                'last_seen_at': '2026-12-22T12:00:30.200Z',
                'server_time_utc': '2026-12-22T12:00:30.200Z',
              };
        return http.Response.bytes(
          utf8.encode(jsonEncode(payload)),
          200,
          headers: const {'content-type': 'application/json; charset=utf-8'},
        );
      });

      final client = HallIngestApiClient(
        httpClient: mockHttp,
        clock: () => deviceTimes[clockIdx++],
      );

      final verifyRes = await client.verifyToken(
        serverBaseUrl: 'https://server.local',
        token: 'htok_valid',
      );
      expect(verifyRes.valid, isTrue);
      expect(verifyRes.roundTripMs, equals(200));
      expect(verifyRes.estimatedClockOffsetMs, equals(120000));

      const cfg = HallClientConfig(
        serverBaseUrl: 'https://server.local',
        hallId: 'hall1',
        hallName: 'Зал 1',
        sourceId: 'android_hall1_01',
        sourceName: 'Телефон Зал 1',
        serverClockOffsetMs: 120000,
        lastClockSyncAtIso: '2026-12-22T12:02:00.100Z',
      );
      final parsedCfg = HallClientConfig.tryParseJson(cfg.toJsonString());
      expect(parsedCfg, isNotNull);
      expect(parsedCfg!.serverClockOffsetMs, equals(120000));
      expect(parsedCfg.lastClockSyncAtIso, equals('2026-12-22T12:02:00.100Z'));

      // Устройство спешит на 30 секунд (-30_000 мс)
      final hbRes = await client.sendHeartbeat(
        config: cfg,
        token: 'htok_valid',
        stateLabel: 'recording',
      );
      expect(hbRes.isSuccess, isTrue);
      expect(hbRes.roundTripMs, equals(400));
      expect(hbRes.estimatedClockOffsetMs, equals(-30000));

      // Слишком большой RTT (> 15 с) должен игнорироваться
      final outlier = HallIngestApiClient.estimateClockOffsetMs(
        requestSentAtUtc: DateTime.utc(2026, 12, 22, 12, 0, 0),
        responseReceivedAtUtc: DateTime.utc(2026, 12, 22, 12, 0, 20),
        serverTimeUtc: DateTime.utc(2026, 12, 22, 12, 0, 10),
      );
      expect(outlier, isNull);
    });
  });
}
