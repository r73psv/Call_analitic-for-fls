import 'dart:collection';
import 'dart:math' as math;
import 'dart:typed_data';

/// Конфигурация клиентского детектора речи (VAD) с адаптивным порогом RMS.
/// Пороги синхронизируются с сервером через `/api/hall/ingest/verify` и heartbeat.
class VadConfig {
  static const bool defaultEnabled = true;
  static const double defaultMinRms = 0.015;
  static const double defaultAdaptiveMarginDb = 9.0;
  static const double defaultSilenceStopSec = 4.0;
  static const int defaultPreRollMs = 1500;
  static const int defaultMaxSegmentSec = 60;
  static const int defaultSampleRate = 16000;
  static const int defaultChannels = 1;
  static const int defaultMinSpeechConfirmMs = 200;
  static const int defaultTailKeepMs = 500;

  final bool enabled;
  final double minRms;
  final double adaptiveMarginDb;
  final double silenceStopSec;
  final int preRollMs;
  final int maxSegmentSec;
  final int sampleRate;
  final int channels;
  final int minSpeechConfirmMs;
  final int tailKeepMs;

  const VadConfig({
    this.enabled = defaultEnabled,
    this.minRms = defaultMinRms,
    this.adaptiveMarginDb = defaultAdaptiveMarginDb,
    this.silenceStopSec = defaultSilenceStopSec,
    this.preRollMs = defaultPreRollMs,
    this.maxSegmentSec = defaultMaxSegmentSec,
    this.sampleRate = defaultSampleRate,
    this.channels = defaultChannels,
    this.minSpeechConfirmMs = defaultMinSpeechConfirmMs,
    this.tailKeepMs = defaultTailKeepMs,
  });

  VadConfig clamped() {
    return VadConfig(
      enabled: enabled,
      minRms: minRms.clamp(0.002, 0.25).toDouble(),
      adaptiveMarginDb: adaptiveMarginDb.clamp(3.0, 24.0).toDouble(),
      silenceStopSec: silenceStopSec.clamp(2.0, 15.0).toDouble(),
      preRollMs: preRollMs.clamp(500, 3000),
      maxSegmentSec: maxSegmentSec.clamp(15, 60),
      sampleRate: sampleRate > 0 ? sampleRate : defaultSampleRate,
      channels: channels > 0 ? channels : defaultChannels,
      minSpeechConfirmMs: minSpeechConfirmMs.clamp(100, 1000),
      tailKeepMs: tailKeepMs.clamp(100, 2000),
    );
  }

  VadConfig copyWith({
    bool? enabled,
    double? minRms,
    double? adaptiveMarginDb,
    double? silenceStopSec,
    int? preRollMs,
    int? maxSegmentSec,
    int? sampleRate,
    int? channels,
    int? minSpeechConfirmMs,
    int? tailKeepMs,
  }) {
    return VadConfig(
      enabled: enabled ?? this.enabled,
      minRms: minRms ?? this.minRms,
      adaptiveMarginDb: adaptiveMarginDb ?? this.adaptiveMarginDb,
      silenceStopSec: silenceStopSec ?? this.silenceStopSec,
      preRollMs: preRollMs ?? this.preRollMs,
      maxSegmentSec: maxSegmentSec ?? this.maxSegmentSec,
      sampleRate: sampleRate ?? this.sampleRate,
      channels: channels ?? this.channels,
      minSpeechConfirmMs: minSpeechConfirmMs ?? this.minSpeechConfirmMs,
      tailKeepMs: tailKeepMs ?? this.tailKeepMs,
    ).clamped();
  }

  Map<String, dynamic> toJson() => {
        'enabled': enabled,
        'minRms': minRms,
        'adaptiveMarginDb': adaptiveMarginDb,
        'silenceStopSec': silenceStopSec,
        'preRollMs': preRollMs,
        'maxSegmentSec': maxSegmentSec,
      };

  static VadConfig? tryFromMap(Object? raw) {
    if (raw is! Map) return null;
    final map = Map<String, dynamic>.from(raw);
    return VadConfig(
      enabled: map['enabled'] as bool? ?? defaultEnabled,
      minRms: ((map['min_rms'] ?? map['minRms']) as num?)?.toDouble() ??
          defaultMinRms,
      adaptiveMarginDb:
          ((map['adaptive_margin_db'] ?? map['adaptiveMarginDb']) as num?)
                  ?.toDouble() ??
              defaultAdaptiveMarginDb,
      silenceStopSec:
          ((map['silence_stop_sec'] ?? map['silenceStopSec']) as num?)
                  ?.toDouble() ??
              defaultSilenceStopSec,
      preRollMs:
          ((map['pre_roll_ms'] ?? map['preRollMs']) as num?)?.toInt() ??
              defaultPreRollMs,
      maxSegmentSec:
          ((map['max_segment_sec'] ?? map['maxSegmentSec']) as num?)?.toInt() ??
              defaultMaxSegmentSec,
    ).clamped();
  }

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    return other is VadConfig &&
        other.enabled == enabled &&
        (other.minRms - minRms).abs() < 1e-6 &&
        (other.adaptiveMarginDb - adaptiveMarginDb).abs() < 1e-4 &&
        (other.silenceStopSec - silenceStopSec).abs() < 1e-4 &&
        other.preRollMs == preRollMs &&
        other.maxSegmentSec == maxSegmentSec &&
        other.sampleRate == sampleRate &&
        other.channels == channels;
  }

  @override
  int get hashCode => Object.hash(
        enabled,
        minRms.toStringAsFixed(4),
        adaptiveMarginDb.toStringAsFixed(1),
        silenceStopSec.toStringAsFixed(1),
        preRollMs,
        maxSegmentSec,
        sampleRate,
        channels,
      );
}

/// Скользящий агрегат «речь/тишина за последний час» для экрана статуса оператора.
class VadHourlyStats {
  final double speechSeconds;
  final double silenceSeconds;
  final int emittedSegmentsLastHour;
  final bool isSpeechNow;
  final double currentRms;
  final double noiseFloorRms;
  final double effectiveThresholdRms;

  const VadHourlyStats({
    this.speechSeconds = 0,
    this.silenceSeconds = 0,
    this.emittedSegmentsLastHour = 0,
    this.isSpeechNow = false,
    this.currentRms = 0,
    this.noiseFloorRms = 0,
    this.effectiveThresholdRms = VadConfig.defaultMinRms,
  });

  double get totalSeconds => speechSeconds + silenceSeconds;

  bool get hasSamples => totalSeconds > 0.05;

  int get speechPercent {
    if (!hasSamples) return 0;
    return ((speechSeconds / totalSeconds) * 100).round().clamp(0, 100);
  }

  int get silencePercent {
    if (!hasSamples) return 0;
    return (100 - speechPercent).clamp(0, 100);
  }

  double get currentRmsDb => rmsToDbfs(currentRms);
  double get noiseFloorDb => rmsToDbfs(noiseFloorRms);
  double get effectiveThresholdDb => rmsToDbfs(effectiveThresholdRms);
}

class _MinuteVadBucket {
  double speechSeconds = 0;
  double silenceSeconds = 0;
  int emittedSegments = 0;
}

/// Трекер активности речи и тишины за скользящее окно 60 минут.
class VadHourlyTracker {
  static const int windowMinutes = 60;

  final Map<int, _MinuteVadBucket> _buckets = <int, _MinuteVadBucket>{};
  bool _isSpeechNow = false;
  double _currentRms = 0;
  double _noiseFloorRms = 0;
  double _effectiveThresholdRms = VadConfig.defaultMinRms;

  void recordFrame({
    required DateTime atUtc,
    required double durationSec,
    required bool isSpeech,
    required double rms,
    required double noiseFloorRms,
    required double effectiveThresholdRms,
  }) {
    final minuteKey = atUtc.toUtc().millisecondsSinceEpoch ~/ 60000;
    _pruneOlderThan(minuteKey - (windowMinutes - 1));
    final bucket = _buckets.putIfAbsent(minuteKey, _MinuteVadBucket.new);
    if (isSpeech) {
      bucket.speechSeconds += durationSec;
    } else {
      bucket.silenceSeconds += durationSec;
    }
    _isSpeechNow = isSpeech;
    _currentRms = rms;
    _noiseFloorRms = noiseFloorRms;
    _effectiveThresholdRms = effectiveThresholdRms;
  }

  void recordSegmentEmitted(DateTime atUtc) {
    final minuteKey = atUtc.toUtc().millisecondsSinceEpoch ~/ 60000;
    _pruneOlderThan(minuteKey - (windowMinutes - 1));
    final bucket = _buckets.putIfAbsent(minuteKey, _MinuteVadBucket.new);
    bucket.emittedSegments += 1;
  }

  void setIdleIndicator() {
    _isSpeechNow = false;
    _currentRms = 0;
  }

  VadHourlyStats snapshot([DateTime? nowUtc]) {
    final ref = (nowUtc ?? DateTime.now()).toUtc();
    final minuteKey = ref.millisecondsSinceEpoch ~/ 60000;
    _pruneOlderThan(minuteKey - (windowMinutes - 1));

    double speech = 0;
    double silence = 0;
    int emitted = 0;
    for (final bucket in _buckets.values) {
      speech += bucket.speechSeconds;
      silence += bucket.silenceSeconds;
      emitted += bucket.emittedSegments;
    }

    return VadHourlyStats(
      speechSeconds: speech,
      silenceSeconds: silence,
      emittedSegmentsLastHour: emitted,
      isSpeechNow: _isSpeechNow,
      currentRms: _currentRms,
      noiseFloorRms: _noiseFloorRms,
      effectiveThresholdRms: _effectiveThresholdRms,
    );
  }

  void _pruneOlderThan(int minKey) {
    _buckets.removeWhere((k, _) => k < minKey);
  }
}

/// Завершённый речевой сегмент, готовый к постановке в `OfflineSegmentQueue`.
class CompletedVadSegment {
  final Uint8List wavBytes;
  final DateTime startedAtUtc;
  final double durationSec;
  final double speechDurationSec;
  final double peakRms;
  final double noiseFloorRms;
  final bool closedByMaxDuration;

  const CompletedVadSegment({
    required this.wavBytes,
    required this.startedAtUtc,
    required this.durationSec,
    required this.speechDurationSec,
    required this.peakRms,
    required this.noiseFloorRms,
    required this.closedByMaxDuration,
  });
}

/// Преобразует нормализованный RMS (0..1) в dBFS (с полом -120 dBFS).
double rmsToDbfs(double rms) {
  final clamped = rms <= 1e-6 ? 1e-6 : rms;
  return 20.0 * math.log(clamped) / math.ln10;
}

/// Вычисляет нормализованный уровень RMS (0.0..1.0) по 16-bit signed LE PCM кадру.
double computePcm16FrameRms(Uint8List pcmBytes) {
  final sampleCount = pcmBytes.length ~/ 2;
  if (sampleCount <= 0) return 0.0;
  final view = ByteData.sublistView(pcmBytes);
  double sumSquares = 0.0;
  for (int i = 0; i < sampleCount; i++) {
    final sample = view.getInt16(i * 2, Endian.little);
    final normalized = sample / 32768.0;
    sumSquares += normalized * normalized;
  }
  return math.sqrt(sumSquares / sampleCount);
}

/// Упаковывает сырой 16-bit little-endian PCM буфер в валидный 44-байтный RIFF/WAVE.
Uint8List encodePcm16ToWav(
  Uint8List pcmBytes, {
  int sampleRate = VadConfig.defaultSampleRate,
  int channels = VadConfig.defaultChannels,
}) {
  const bitsPerSample = 16;
  final blockAlign = channels * (bitsPerSample ~/ 8);
  final alignedLen = pcmBytes.length - (pcmBytes.length % blockAlign);
  final byteRate = sampleRate * blockAlign;

  final out = Uint8List(44 + alignedLen);
  final view = ByteData.sublistView(out);

  // "RIFF"
  out[0] = 0x52;
  out[1] = 0x49;
  out[2] = 0x46;
  out[3] = 0x46;
  view.setUint32(4, 36 + alignedLen, Endian.little);

  // "WAVE"
  out[8] = 0x57;
  out[9] = 0x41;
  out[10] = 0x56;
  out[11] = 0x45;

  // "fmt "
  out[12] = 0x66;
  out[13] = 0x6D;
  out[14] = 0x74;
  out[15] = 0x20;
  view.setUint32(16, 16, Endian.little); // PCM chunk size
  view.setUint16(20, 1, Endian.little); // PCM format = 1
  view.setUint16(22, channels, Endian.little);
  view.setUint32(24, sampleRate, Endian.little);
  view.setUint32(28, byteRate, Endian.little);
  view.setUint16(32, blockAlign, Endian.little);
  view.setUint16(34, bitsPerSample, Endian.little);

  // "data"
  out[36] = 0x64;
  out[37] = 0x61;
  out[38] = 0x74;
  out[39] = 0x61;
  view.setUint32(40, alignedLen, Endian.little);

  if (alignedLen > 0) {
    out.setRange(44, 44 + alignedLen, pcmBytes, 0);
  }
  return out;
}

/// Адаптивный RMS-детектор речи (VAD) и сегментатор PCM16 потока до попадания в офлайн-очередь.
///
/// Гарантии:
/// 1. В чистой тишине сегменты НЕ формируются и НЕ попадают в очередь.
/// 2. Кольцевой буфер пре-ролла (~1–2 с) сохраняет начало фразы до первой детекции речи.
/// 3. Сегмент закрывается по паузе тишины после речи (~3–5 с, настраивается).
/// 4. При длинной непрерывной речи — принудительная нарезка по `maxSegmentSec` (60 с)
///    без потери сэмплов между соседними сегментами.
/// 5. Адаптивный уровень фонового шума отслеживает устойчивый фон помещения без ложных срабатываний.
class AdaptiveVadSegmenter {
  static const int frameDurationMs = 100;

  VadConfig _config;
  final VadHourlyTracker hourlyTracker;

  late int _frameBytes;
  Uint8List _leftoverBytes = Uint8List(0);

  final ListQueue<Uint8List> _preRollQueue = ListQueue<Uint8List>();
  final List<Uint8List> _onsetCandidateFrames = <Uint8List>[];
  final List<Uint8List> _activeFrames = <Uint8List>[];

  bool _speechActive = false;
  bool _noiseFloorInitialized = false;
  double _noiseFloorRms = 0.004;
  int _trailingSilenceMs = 0;
  int _activeSpeechMs = 0;
  double _activePeakRms = 0.0;
  DateTime? _activeSegmentStartedAtUtc;

  AdaptiveVadSegmenter({
    VadConfig config = const VadConfig(),
    VadHourlyTracker? hourlyTracker,
  })  : _config = config.clamped(),
        hourlyTracker = hourlyTracker ?? VadHourlyTracker() {
    _recomputeDerivedSizes();
  }

  VadConfig get config => _config;
  bool get isSpeechActive => _speechActive;
  double get noiseFloorRms => _noiseFloorRms;

  double get effectiveThresholdRms {
    final marginLinear = math.pow(10.0, _config.adaptiveMarginDb / 20.0).toDouble();
    final adaptive = _noiseFloorRms * marginLinear;
    return math.max(_config.minRms, adaptive);
  }

  void _recomputeDerivedSizes() {
    final samplesPerFrame = (_config.sampleRate * frameDurationMs) ~/ 1000;
    _frameBytes = samplesPerFrame * _config.channels * 2;
  }

  int get _maxPreRollFrames =>
      math.max(1, (_config.preRollMs / frameDurationMs).round());

  int get _onsetFramesRequired =>
      math.max(1, (_config.minSpeechConfirmMs / frameDurationMs).round());

  int get _silenceStopMs => (_config.silenceStopSec * 1000).round();

  int get _maxSegmentFrames =>
      math.max(10, (_config.maxSegmentSec * 1000) ~/ frameDurationMs);

  int get _tailKeepFrames =>
      math.max(1, (_config.tailKeepMs / frameDurationMs).round());

  /// Обновляет пороги VAD на лету (например, после очередного ответа heartbeat от сервера).
  void updateConfig(VadConfig nextConfig) {
    final clamped = nextConfig.clamped();
    final formatChanged = clamped.sampleRate != _config.sampleRate ||
        clamped.channels != _config.channels;
    _config = clamped;
    if (formatChanged) {
      _recomputeDerivedSizes();
      _leftoverBytes = Uint8List(0);
    }
    while (_preRollQueue.length > _maxPreRollFrames) {
      _preRollQueue.removeFirst();
    }
  }

  /// Обрабатывает очередной PCM16 кусок из микрофонного потока.
  /// Возвращает 0, 1 или несколько завершённых речевых WAV-сегментов.
  List<CompletedVadSegment> addPcmChunk(
    Uint8List chunk, {
    DateTime? chunkEndedAtUtc,
  }) {
    if (chunk.isEmpty) return const [];

    final combined = _leftoverBytes.isEmpty
        ? chunk
        : (BytesBuilder(copy: false)
              ..add(_leftoverBytes)
              ..add(chunk))
            .takeBytes();

    final fullFrameCount = combined.length ~/ _frameBytes;
    final consumedBytes = fullFrameCount * _frameBytes;
    _leftoverBytes = consumedBytes < combined.length
        ? Uint8List.fromList(combined.sublist(consumedBytes))
        : Uint8List(0);

    if (fullFrameCount == 0) return const [];

    final endRef = (chunkEndedAtUtc ?? DateTime.now()).toUtc();
    final emitted = <CompletedVadSegment>[];

    for (int i = 0; i < fullFrameCount; i++) {
      final startOffset = i * _frameBytes;
      final frame = Uint8List.fromList(
        combined.sublist(startOffset, startOffset + _frameBytes),
      );
      final framesFromEnd = (fullFrameCount - 1) - i;
      final frameEndUtc = endRef.subtract(
        Duration(milliseconds: framesFromEnd * frameDurationMs),
      );

      final maybeSegment = _processFrame(frame, frameEndUtc);
      if (maybeSegment != null) {
        emitted.add(maybeSegment);
      }
    }

    return emitted;
  }

  CompletedVadSegment? _processFrame(Uint8List frame, DateTime frameEndUtc) {
    final rms = computePcm16FrameRms(frame);
    final frameDurationSec = frameDurationMs / 1000.0;

    // Резервный режим, если администратор явно отключил VAD: пишем таймером по maxSegmentSec
    if (!_config.enabled) {
      final threshold = effectiveThresholdRms;
      final isSpeech = rms >= threshold;
      if (!_speechActive) {
        _speechActive = true;
        _activeSegmentStartedAtUtc =
            frameEndUtc.subtract(const Duration(milliseconds: frameDurationMs));
        _activeFrames.clear();
        _activeSpeechMs = 0;
        _activePeakRms = 0;
      }
      _activeFrames.add(frame);
      if (isSpeech) {
        _activeSpeechMs += frameDurationMs;
      }
      if (rms > _activePeakRms) _activePeakRms = rms;
      hourlyTracker.recordFrame(
        atUtc: frameEndUtc,
        durationSec: frameDurationSec,
        isSpeech: isSpeech,
        rms: rms,
        noiseFloorRms: _noiseFloorRms,
        effectiveThresholdRms: threshold,
      );
      if (_activeFrames.length >= _maxSegmentFrames) {
        return _emitActiveSegment(
          frameEndUtc: frameEndUtc,
          trimTrailingSilence: false,
          closedByMaxDuration: true,
        );
      }
      return null;
    }

    // Порог с гистерезисом (нижний порог удержания речи 0.75 * threshold, чтобы не рвать тихие окончания слов)
    final onsetThreshold = effectiveThresholdRms;
    final holdThreshold = onsetThreshold * 0.75;
    final isFrameSpeech =
        _speechActive ? (rms >= holdThreshold) : (rms >= onsetThreshold);

    // Адаптивное обновление уровня фонового шума только на кадрах тишины
    if (!isFrameSpeech) {
      if (!_noiseFloorInitialized) {
        _noiseFloorRms = rms.clamp(0.0005, 0.12).toDouble();
        _noiseFloorInitialized = true;
      } else {
        // Быстрее опускаемся вниз при затихании, медленно адаптируемся вверх к устойчивому гулу
        final alpha = rms < _noiseFloorRms ? 0.12 : 0.03;
        _noiseFloorRms =
            ((_noiseFloorRms * (1.0 - alpha)) + (rms * alpha)).clamp(0.0005, 0.15).toDouble();
      }
    }

    hourlyTracker.recordFrame(
      atUtc: frameEndUtc,
      durationSec: frameDurationSec,
      isSpeech: isFrameSpeech,
      rms: rms,
      noiseFloorRms: _noiseFloorRms,
      effectiveThresholdRms: onsetThreshold,
    );

    if (!_speechActive) {
      if (isFrameSpeech) {
        _onsetCandidateFrames.add(frame);
        if (rms > _activePeakRms) _activePeakRms = rms;

        if (_onsetCandidateFrames.length >= _onsetFramesRequired) {
          // Речь подтверждена: переносим пре-ролл (1–2 с до речи) + кадры onset в активный сегмент
          _speechActive = true;
          _activeFrames.clear();
          _activeFrames.addAll(_preRollQueue);
          _activeFrames.addAll(_onsetCandidateFrames);
          _activeSpeechMs = _onsetCandidateFrames.length * frameDurationMs;
          _trailingSilenceMs = 0;

          final totalPrependedMs = _activeFrames.length * frameDurationMs;
          _activeSegmentStartedAtUtc = frameEndUtc.subtract(
            Duration(milliseconds: totalPrependedMs),
          );

          _preRollQueue.clear();
          _onsetCandidateFrames.clear();
        }
      } else {
        // Ложный одиночный всплеск (щелчок/стук) — переносим в пре-ролл, сегмент НЕ открываем
        if (_onsetCandidateFrames.isNotEmpty) {
          for (final candidate in _onsetCandidateFrames) {
            _pushPreRoll(candidate);
          }
          _onsetCandidateFrames.clear();
          _activePeakRms = 0.0;
        }
        _pushPreRoll(frame);
      }
      return null;
    }

    // Активная фаза речи
    _activeFrames.add(frame);
    if (rms > _activePeakRms) _activePeakRms = rms;

    if (isFrameSpeech) {
      _activeSpeechMs += frameDurationMs;
      _trailingSilenceMs = 0;
    } else {
      _trailingSilenceMs += frameDurationMs;
    }

    // 1) Принудительная нарезка по верхнему пределу (60 с при длинной непрерывной речи)
    if (_activeFrames.length >= _maxSegmentFrames) {
      final keepContinuing = _trailingSilenceMs < _silenceStopMs;
      final segment = _emitActiveSegment(
        frameEndUtc: frameEndUtc,
        trimTrailingSilence: !keepContinuing,
        closedByMaxDuration: true,
      );
      if (keepContinuing) {
        // Речь продолжается — открываем следующий сегмент с нулевой потерей сэмплов
        _speechActive = true;
        _activeSegmentStartedAtUtc = frameEndUtc;
      }
      return segment;
    }

    // 2) Закрытие сегмента по паузе тишины после речи (~3–5 с)
    if (_trailingSilenceMs >= _silenceStopMs) {
      // Сохраняем последние кадры тишины в пре-ролл на случай скорого возобновления речи
      final recentSilenceCount = math.min(_maxPreRollFrames, _activeFrames.length);
      final recentTail = _activeFrames.sublist(
        _activeFrames.length - recentSilenceCount,
      );
      final segment = _emitActiveSegment(
        frameEndUtc: frameEndUtc,
        trimTrailingSilence: true,
        closedByMaxDuration: false,
      );
      for (final f in recentTail) {
        _pushPreRoll(f);
      }
      return segment;
    }

    return null;
  }

  /// Завершает текущий активный сегмент при ручной остановке или потере AudioFocus.
  /// В чистой тишине возвращает `null` и НЕ создаёт пустой файл.
  CompletedVadSegment? flush({DateTime? nowUtc}) {
    final ref = (nowUtc ?? DateTime.now()).toUtc();
    hourlyTracker.setIdleIndicator();
    _leftoverBytes = Uint8List(0);
    _onsetCandidateFrames.clear();
    _preRollQueue.clear();

    if (!_speechActive || _activeFrames.isEmpty) {
      _resetActiveState();
      return null;
    }

    // При включённом VAD не отдаём сегмент, если в нём не набралось минимальной речи
    if (_config.enabled && _activeSpeechMs < _config.minSpeechConfirmMs) {
      _resetActiveState();
      return null;
    }

    return _emitActiveSegment(
      frameEndUtc: ref,
      trimTrailingSilence: _config.enabled,
      closedByMaxDuration: false,
    );
  }

  void resetSessionBuffers() {
    _leftoverBytes = Uint8List(0);
    _preRollQueue.clear();
    _onsetCandidateFrames.clear();
    _resetActiveState();
    hourlyTracker.setIdleIndicator();
  }

  void _pushPreRoll(Uint8List frame) {
    _preRollQueue.addLast(frame);
    while (_preRollQueue.length > _maxPreRollFrames) {
      _preRollQueue.removeFirst();
    }
  }

  CompletedVadSegment _emitActiveSegment({
    required DateTime frameEndUtc,
    required bool trimTrailingSilence,
    required bool closedByMaxDuration,
  }) {
    var framesToKeep = _activeFrames.length;
    if (trimTrailingSilence && _trailingSilenceMs > _config.tailKeepMs) {
      final trailingFrames = _trailingSilenceMs ~/ frameDurationMs;
      final framesToTrim = math.max(0, trailingFrames - _tailKeepFrames);
      framesToKeep = math.max(1, _activeFrames.length - framesToTrim);
    }

    final builder = BytesBuilder(copy: false);
    for (int i = 0; i < framesToKeep; i++) {
      builder.add(_activeFrames[i]);
    }
    final pcmBytes = builder.takeBytes();
    final wavBytes = encodePcm16ToWav(
      pcmBytes,
      sampleRate: _config.sampleRate,
      channels: _config.channels,
    );

    final durationSec = (framesToKeep * frameDurationMs) / 1000.0;
    final speechDurationSec = _activeSpeechMs / 1000.0;
    final startedAtUtc = _activeSegmentStartedAtUtc ??
        frameEndUtc.subtract(
          Duration(milliseconds: framesToKeep * frameDurationMs),
        );
    final peakRms = _activePeakRms;
    final floorRms = _noiseFloorRms;

    hourlyTracker.recordSegmentEmitted(frameEndUtc);
    _resetActiveState();

    return CompletedVadSegment(
      wavBytes: wavBytes,
      startedAtUtc: startedAtUtc.toUtc(),
      durationSec: durationSec,
      speechDurationSec: speechDurationSec,
      peakRms: peakRms,
      noiseFloorRms: floorRms,
      closedByMaxDuration: closedByMaxDuration,
    );
  }

  void _resetActiveState() {
    _speechActive = false;
    _activeFrames.clear();
    _trailingSilenceMs = 0;
    _activeSpeechMs = 0;
    _activePeakRms = 0.0;
    _activeSegmentStartedAtUtc = null;
  }
}
