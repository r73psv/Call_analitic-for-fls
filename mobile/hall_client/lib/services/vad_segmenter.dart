import 'dart:collection';
import 'dart:math' as math;
import 'dart:typed_data';

/// Конфигурация клиентского детектора речи (VAD) с двухступенчатым адаптивным порогом RMS
/// и локальной склейкой коротких всплесков до попадания в `OfflineSegmentQueue`.
/// Пороги синхронизируются с сервером через `/api/hall/ingest/verify` и heartbeat.
class VadConfig {
  static const bool defaultEnabled = true;
  static const double defaultMinRms = 0.008;
  static const double defaultAdaptiveMarginDb = 6.0;
  static const double defaultSilenceStopSec = 8.0;
  static const int defaultPreRollMs = 1500;
  static const int defaultMaxSegmentSec = 60;
  static const double defaultMinSegmentSec = 6.0;
  static const double defaultMergeGapSec = 15.0;
  static const int defaultSampleRate = 16000;
  static const int defaultChannels = 1;
  static const int defaultMinSpeechConfirmMs = 200;
  static const int defaultSensitiveSpeechConfirmMs = 500;
  static const int defaultTailKeepMs = 600;

  final bool enabled;
  final double minRms;
  final double adaptiveMarginDb;
  final double silenceStopSec;
  final int preRollMs;
  final int maxSegmentSec;
  final double minSegmentSec;
  final double mergeGapSec;
  final int sampleRate;
  final int channels;
  final int minSpeechConfirmMs;
  final int sensitiveSpeechConfirmMs;
  final int tailKeepMs;

  const VadConfig({
    this.enabled = defaultEnabled,
    this.minRms = defaultMinRms,
    this.adaptiveMarginDb = defaultAdaptiveMarginDb,
    this.silenceStopSec = defaultSilenceStopSec,
    this.preRollMs = defaultPreRollMs,
    this.maxSegmentSec = defaultMaxSegmentSec,
    this.minSegmentSec = defaultMinSegmentSec,
    this.mergeGapSec = defaultMergeGapSec,
    this.sampleRate = defaultSampleRate,
    this.channels = defaultChannels,
    this.minSpeechConfirmMs = defaultMinSpeechConfirmMs,
    this.sensitiveSpeechConfirmMs = defaultSensitiveSpeechConfirmMs,
    this.tailKeepMs = defaultTailKeepMs,
  });

  VadConfig clamped() {
    final clampedSilence = silenceStopSec.clamp(2.0, 30.0).toDouble();
    final clampedMaxSeg = maxSegmentSec.clamp(15, 60);
    final clampedMinSeg =
        minSegmentSec.clamp(0.0, math.min(20.0, clampedMaxSeg - 2.0)).toDouble();
    return VadConfig(
      enabled: enabled,
      minRms: minRms.clamp(0.002, 0.25).toDouble(),
      adaptiveMarginDb: adaptiveMarginDb.clamp(3.0, 24.0).toDouble(),
      silenceStopSec: clampedSilence,
      preRollMs: preRollMs.clamp(500, 3000),
      maxSegmentSec: clampedMaxSeg,
      minSegmentSec: clampedMinSeg,
      mergeGapSec: mergeGapSec.clamp(0.0, 45.0).toDouble(),
      sampleRate: sampleRate > 0 ? sampleRate : defaultSampleRate,
      channels: channels > 0 ? channels : defaultChannels,
      minSpeechConfirmMs: minSpeechConfirmMs.clamp(100, 1000),
      sensitiveSpeechConfirmMs: sensitiveSpeechConfirmMs.clamp(200, 1500),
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
    double? minSegmentSec,
    double? mergeGapSec,
    int? sampleRate,
    int? channels,
    int? minSpeechConfirmMs,
    int? sensitiveSpeechConfirmMs,
    int? tailKeepMs,
  }) {
    return VadConfig(
      enabled: enabled ?? this.enabled,
      minRms: minRms ?? this.minRms,
      adaptiveMarginDb: adaptiveMarginDb ?? this.adaptiveMarginDb,
      silenceStopSec: silenceStopSec ?? this.silenceStopSec,
      preRollMs: preRollMs ?? this.preRollMs,
      maxSegmentSec: maxSegmentSec ?? this.maxSegmentSec,
      minSegmentSec: minSegmentSec ?? this.minSegmentSec,
      mergeGapSec: mergeGapSec ?? this.mergeGapSec,
      sampleRate: sampleRate ?? this.sampleRate,
      channels: channels ?? this.channels,
      minSpeechConfirmMs: minSpeechConfirmMs ?? this.minSpeechConfirmMs,
      sensitiveSpeechConfirmMs:
          sensitiveSpeechConfirmMs ?? this.sensitiveSpeechConfirmMs,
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
        'minSegmentSec': minSegmentSec,
        'mergeGapSec': mergeGapSec,
      };

  static VadConfig? tryFromMap(Object? raw) {
    if (raw is! Map) return null;
    final map = Map<String, dynamic>.from(raw);
    final silenceStop =
        ((map['silence_stop_sec'] ?? map['silenceStopSec']) as num?)
                ?.toDouble() ??
            defaultSilenceStopSec;
    final explicitMergeGap =
        ((map['merge_gap_sec'] ?? map['mergeGapSec']) as num?)?.toDouble();
    final derivedMergeGap =
        explicitMergeGap ?? (silenceStop * 2.0).clamp(12.0, 30.0).toDouble();

    return VadConfig(
      enabled: map['enabled'] as bool? ?? defaultEnabled,
      minRms: ((map['min_rms'] ?? map['minRms']) as num?)?.toDouble() ??
          defaultMinRms,
      adaptiveMarginDb:
          ((map['adaptive_margin_db'] ?? map['adaptiveMarginDb']) as num?)
                  ?.toDouble() ??
              defaultAdaptiveMarginDb,
      silenceStopSec: silenceStop,
      preRollMs:
          ((map['pre_roll_ms'] ?? map['preRollMs']) as num?)?.toInt() ??
              defaultPreRollMs,
      maxSegmentSec:
          ((map['max_segment_sec'] ?? map['maxSegmentSec']) as num?)?.toInt() ??
              defaultMaxSegmentSec,
      minSegmentSec:
          ((map['min_segment_sec'] ?? map['minSegmentSec']) as num?)
                  ?.toDouble() ??
              defaultMinSegmentSec,
      mergeGapSec: derivedMergeGap,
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
        (other.minSegmentSec - minSegmentSec).abs() < 1e-4 &&
        (other.mergeGapSec - mergeGapSec).abs() < 1e-4 &&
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
        minSegmentSec.toStringAsFixed(1),
        mergeGapSec.toStringAsFixed(1),
        sampleRate,
        channels,
      );
}

/// Скользящий агрегат «речь/тишина за последний час» для экрана статуса оператора.
class VadHourlyStats {
  final double speechSeconds;
  final double silenceSeconds;
  final int emittedSegmentsLastHour;
  final int discardedShortBurstsLastHour;
  final bool isSpeechNow;
  final double currentRms;
  final double noiseFloorRms;
  final double effectiveThresholdRms;

  const VadHourlyStats({
    this.speechSeconds = 0,
    this.silenceSeconds = 0,
    this.emittedSegmentsLastHour = 0,
    this.discardedShortBurstsLastHour = 0,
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
  int discardedShortBursts = 0;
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

  void recordShortBurstDiscarded(DateTime atUtc) {
    final minuteKey = atUtc.toUtc().millisecondsSinceEpoch ~/ 60000;
    _pruneOlderThan(minuteKey - (windowMinutes - 1));
    final bucket = _buckets.putIfAbsent(minuteKey, _MinuteVadBucket.new);
    bucket.discardedShortBursts += 1;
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
    int discarded = 0;
    for (final bucket in _buckets.values) {
      speech += bucket.speechSeconds;
      silence += bucket.silenceSeconds;
      emitted += bucket.emittedSegments;
      discarded += bucket.discardedShortBursts;
    }

    return VadHourlyStats(
      speechSeconds: speech,
      silenceSeconds: silence,
      emittedSegmentsLastHour: emitted,
      discardedShortBurstsLastHour: discarded,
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

/// Буфер удержанного короткого речевого фрагмента (< minSegmentSec),
/// ожидающего соседней речевой активности в пределах `mergeGapSec` для склейки.
class _HeldShortSegment {
  final List<Uint8List> frames;
  final DateTime startedAtUtc;
  final DateTime endedAtUtc;
  final int speechMs;
  final double peakRms;
  final double noiseFloorRms;

  const _HeldShortSegment({
    required this.frames,
    required this.startedAtUtc,
    required this.endedAtUtc,
    required this.speechMs,
    required this.peakRms,
    required this.noiseFloorRms,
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

/// Двухступенчатый адаптивный RMS-детектор речи (VAD) и локальный коалесцер
/// коротких фрагментов до попадания в `OfflineSegmentQueue`.
///
/// Гарантии:
/// 1. В чистой тишине сегменты НЕ формируются и НЕ попадают в очередь.
/// 2. Две ступени порога (основной + чувствительный для тихой речи вполголоса)
///    и квантильная оценка фона (20-й перцентиль) — адаптивный фон НЕ «прилипает»
///    к тихой речи, при этом устойчивый гул помещения надёжно отслеживается.
/// 3. Кольцевой буфер пре-ролла (~1.5 с) сохраняет начало фразы до первой детекции.
/// 4. Сегмент закрывается по настраиваемой паузе тишины (по умолчанию 8 с),
///    а при непрерывной речи режется на верхнем пределе 60 с без потери сэмплов.
/// 5. Короткие фрагменты короче `minSegmentSec` (по умолчанию 6 с) не отправляются
///    изолированно в очередь: удерживаются на `mergeGapSec` (по умолчанию 15 с),
///    при появлении соседней активности склеиваются в один сегмент, иначе отбрасываются.
class AdaptiveVadSegmenter {
  static const int frameDurationMs = 100;
  static const int _noiseWindowMaxFrames = 50; // 5 с фоновой статистики
  static const int _maxCoalesceBridgeFrames = 10; // макс. 1.0 с паузы при склейке

  VadConfig _config;
  final VadHourlyTracker hourlyTracker;

  late int _frameBytes;
  Uint8List _leftoverBytes = Uint8List(0);

  final ListQueue<Uint8List> _preRollQueue = ListQueue<Uint8List>();
  final ListQueue<double> _noiseSampleWindow = ListQueue<double>();
  final List<Uint8List> _onsetCandidateFrames = <Uint8List>[];
  final List<Uint8List> _activeFrames = <Uint8List>[];
  _HeldShortSegment? _heldShortSegment;

  bool _speechActive = false;
  bool _noiseFloorInitialized = false;
  double _noiseFloorRms = 0.0025;
  int _primaryOnsetStreak = 0;
  int _sensitiveOnsetStreak = 0;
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
  bool get hasHeldShortSegment => _heldShortSegment != null;
  double get noiseFloorRms => _noiseFloorRms;

  /// Ступень 1: основной порог быстрого старта речи (200 мс).
  double get effectiveThresholdRms {
    final marginLinear =
        math.pow(10.0, _config.adaptiveMarginDb / 20.0).toDouble();
    final adaptive = _noiseFloorRms * marginLinear;
    return math.max(_config.minRms, adaptive);
  }

  /// Ступень 2: чувствительный порог для спокойной речи вполголоса (подтверждение 500 мс).
  double get sensitiveThresholdRms {
    final sensitiveDb = math.max(3.5, _config.adaptiveMarginDb * 0.70);
    final marginLinear = math.pow(10.0, sensitiveDb / 20.0).toDouble();
    final adaptive = _noiseFloorRms * marginLinear;
    final candidate = math.max(_config.minRms * 0.60, adaptive);
    return math.min(effectiveThresholdRms, candidate);
  }

  /// Порог удержания уже начатой речи (гистерезис, чтобы не рвать тихие окончания и реплики).
  double get holdThresholdRms {
    final holdDb = math.max(2.5, _config.adaptiveMarginDb * 0.50);
    final marginLinear = math.pow(10.0, holdDb / 20.0).toDouble();
    final adaptive = _noiseFloorRms * marginLinear;
    final candidate = math.max(_config.minRms * 0.50, adaptive);
    return math.min(effectiveThresholdRms * 0.65, candidate);
  }

  void _recomputeDerivedSizes() {
    final samplesPerFrame = (_config.sampleRate * frameDurationMs) ~/ 1000;
    _frameBytes = samplesPerFrame * _config.channels * 2;
  }

  int get _maxPreRollFrames =>
      math.max(1, (_config.preRollMs / frameDurationMs).round());

  int get _primaryOnsetFramesRequired =>
      math.max(1, (_config.minSpeechConfirmMs / frameDurationMs).round());

  int get _sensitiveOnsetFramesRequired => math.max(
        _primaryOnsetFramesRequired + 1,
        (_config.sensitiveSpeechConfirmMs / frameDurationMs).round(),
      );

  int get _silenceStopMs => (_config.silenceStopSec * 1000).round();

  int get _mergeGapMs => (_config.mergeGapSec * 1000).round();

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

  void _updateNoiseFloorWithQuietFrame(double rms) {
    // Защита: не инициализируем фон громкой речью с первого же кадра
    if (!_noiseFloorInitialized) {
      if (rms < 0.08) {
        _noiseFloorRms = rms.clamp(0.0005, 0.08).toDouble();
        _noiseFloorInitialized = true;
        _noiseSampleWindow.addLast(rms);
      }
      return;
    }

    _noiseSampleWindow.addLast(rms);
    while (_noiseSampleWindow.length > _noiseWindowMaxFrames) {
      _noiseSampleWindow.removeFirst();
    }

    // 20-й перцентиль по окну тихих кадров: устойчивый гул помещения отслеживается точно,
    // а тихие речевые всплески между паузами НЕ «прилипают» к фону.
    final sorted = _noiseSampleWindow.toList()..sort();
    final q20Index = ((sorted.length - 1) * 0.20).floor();
    final q20 = sorted[q20Index].clamp(0.0005, 0.12).toDouble();

    if (q20 < _noiseFloorRms) {
      // Быстро опускаемся при затихании помещения
      _noiseFloorRms =
          ((_noiseFloorRms * 0.85) + (q20 * 0.15)).clamp(0.0005, 0.12).toDouble();
    } else if (_noiseSampleWindow.length >= 20) {
      // Поднимаем фон медленно и только если 20-й перцентиль стабильно вырос за >= 2 с
      _noiseFloorRms =
          ((_noiseFloorRms * 0.975) + (q20 * 0.025)).clamp(0.0005, 0.12).toDouble();
    }
  }

  void _expireHeldShortSegmentIfNeeded(DateTime nowUtc) {
    final held = _heldShortSegment;
    if (held == null) return;
    final elapsedMs = nowUtc.difference(held.endedAtUtc).inMilliseconds;
    if (elapsedMs >= _mergeGapMs) {
      _heldShortSegment = null;
      hourlyTracker.recordShortBurstDiscarded(nowUtc);
    }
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

    // Первичная калибровка фона помещения до оценки чувствительной ступени:
    // устойчивый гул ниже minRms сразу задаёт опорный уровень фона и не вызывает ложный старт.
    if (!_noiseFloorInitialized && rms < _config.minRms) {
      _updateNoiseFloorWithQuietFrame(rms);
    }

    final onsetThreshold = effectiveThresholdRms;
    final quietOnsetThreshold = sensitiveThresholdRms;
    final sustainThreshold = holdThresholdRms;

    final isPrimaryHit = rms >= onsetThreshold;
    final isSensitiveHit = rms >= quietOnsetThreshold;
    final isFrameSpeech = _speechActive ? (rms >= sustainThreshold) : isSensitiveHit;

    // Обновляем адаптивный уровень фона ТОЛЬКО вне активной речи и строго ниже чувствительной ступени
    if (!_speechActive && !isSensitiveHit) {
      _updateNoiseFloorWithQuietFrame(rms);
    }

    hourlyTracker.recordFrame(
      atUtc: frameEndUtc,
      durationSec: frameDurationSec,
      isSpeech: isFrameSpeech,
      rms: rms,
      noiseFloorRms: _noiseFloorRms,
      effectiveThresholdRms: quietOnsetThreshold,
    );

    if (!_speechActive) {
      if (isSensitiveHit) {
        _onsetCandidateFrames.add(frame);
        _sensitiveOnsetStreak += 1;
        if (isPrimaryHit) {
          _primaryOnsetStreak += 1;
        } else {
          _primaryOnsetStreak = 0;
        }
        if (rms > _activePeakRms) _activePeakRms = rms;

        final confirmedPrimary =
            _primaryOnsetStreak >= _primaryOnsetFramesRequired;
        final confirmedSensitive =
            _sensitiveOnsetStreak >= _sensitiveOnsetFramesRequired;

        if (confirmedPrimary || confirmedSensitive) {
          return _activateSpeechFromOnset(frameEndUtc);
        }
      } else {
        // Ложный одиночный всплеск (щелчок/стук) — переносим в пре-ролл, сегмент НЕ открываем
        if (_onsetCandidateFrames.isNotEmpty) {
          for (final candidate in _onsetCandidateFrames) {
            _pushPreRoll(candidate);
          }
          _onsetCandidateFrames.clear();
          _primaryOnsetStreak = 0;
          _sensitiveOnsetStreak = 0;
          _activePeakRms = 0.0;
        }
        _pushPreRoll(frame);
        _expireHeldShortSegmentIfNeeded(frameEndUtc);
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

    // 2) Закрытие сегмента по паузе тишины после речи
    if (_trailingSilenceMs >= _silenceStopMs) {
      // Сохраняем последние кадры тишины в пре-ролл на случай скорого возобновления речи
      final recentSilenceCount =
          math.min(_maxPreRollFrames, _activeFrames.length);
      final recentTail = _activeFrames.sublist(
        _activeFrames.length - recentSilenceCount,
      );

      final segment = _finalizeClosedSpeechOrHoldShort(frameEndUtc);

      for (final f in recentTail) {
        _pushPreRoll(f);
      }
      return segment;
    }

    return null;
  }

  /// Открывает активный сегмент из подтверждённого onset + пре-ролла,
  /// при наличии соседнего удержанного короткого фрагмента — склеивает их в один сегмент.
  CompletedVadSegment? _activateSpeechFromOnset(DateTime frameEndUtc) {
    _speechActive = true;
    _activeFrames.clear();
    _trailingSilenceMs = 0;

    final onsetSpeechMs = _onsetCandidateFrames.length * frameDurationMs;
    final onsetStartUtc = frameEndUtc.subtract(
      Duration(milliseconds: onsetSpeechMs),
    );

    final held = _heldShortSegment;
    bool mergedWithHeld = false;
    if (held != null) {
      final gapMs = onsetStartUtc.difference(held.endedAtUtc).inMilliseconds;
      if (gapMs <= _mergeGapMs) {
        // Склеиваем удержанный короткий фрагмент + естественный короткий мостик (<= 1 с) + новую речь
        final bridgeCount = gapMs > 0
            ? math.min(
                _maxCoalesceBridgeFrames,
                math.min(_preRollQueue.length, math.max(1, (gapMs / frameDurationMs).round())),
              )
            : 0;
        final preRollList = _preRollQueue.toList();
        final bridgeFrames = bridgeCount > 0
            ? preRollList.sublist(preRollList.length - bridgeCount)
            : const <Uint8List>[];

        _activeFrames.addAll(held.frames);
        _activeFrames.addAll(bridgeFrames);
        _activeFrames.addAll(_onsetCandidateFrames);
        _activeSpeechMs = held.speechMs + onsetSpeechMs;
        _activePeakRms = math.max(held.peakRms, _activePeakRms);
        _activeSegmentStartedAtUtc = held.startedAtUtc;
        _heldShortSegment = null;
        mergedWithHeld = true;
      } else {
        _heldShortSegment = null;
        hourlyTracker.recordShortBurstDiscarded(frameEndUtc);
      }
    }

    if (!mergedWithHeld) {
      _activeFrames.addAll(_preRollQueue);
      _activeFrames.addAll(_onsetCandidateFrames);
      _activeSpeechMs = onsetSpeechMs;
      final totalPrependedMs = _activeFrames.length * frameDurationMs;
      _activeSegmentStartedAtUtc = frameEndUtc.subtract(
        Duration(milliseconds: totalPrependedMs),
      );
    }

    _preRollQueue.clear();
    _onsetCandidateFrames.clear();
    _primaryOnsetStreak = 0;
    _sensitiveOnsetStreak = 0;

    if (_activeFrames.length >= _maxSegmentFrames) {
      final segment = _emitActiveSegment(
        frameEndUtc: frameEndUtc,
        trimTrailingSilence: false,
        closedByMaxDuration: true,
      );
      _speechActive = true;
      _activeSegmentStartedAtUtc = frameEndUtc;
      return segment;
    }

    return null;
  }

  /// Закрывает речевой сегмент: если он короче `minSegmentSec`, удерживает его в памяти
  /// до появления соседней активности (в пределах `mergeGapSec`), не отправляя в очередь.
  CompletedVadSegment? _finalizeClosedSpeechOrHoldShort(DateTime frameEndUtc) {
    final framesToKeep = _computeFramesToKeep(trimTrailingSilence: true);
    final durationSec = (framesToKeep * frameDurationMs) / 1000.0;

    if (_config.enabled &&
        _config.minSegmentSec > 0 &&
        durationSec < _config.minSegmentSec) {
      final keptFrames = _activeFrames.sublist(0, framesToKeep);
      final startedAtUtc = _activeSegmentStartedAtUtc ??
          frameEndUtc.subtract(
            Duration(milliseconds: framesToKeep * frameDurationMs),
          );
      final endedAtUtc = startedAtUtc.add(
        Duration(milliseconds: framesToKeep * frameDurationMs),
      );
      _heldShortSegment = _HeldShortSegment(
        frames: keptFrames,
        startedAtUtc: startedAtUtc.toUtc(),
        endedAtUtc: endedAtUtc.toUtc(),
        speechMs: _activeSpeechMs,
        peakRms: _activePeakRms,
        noiseFloorRms: _noiseFloorRms,
      );
      _resetActiveState();
      return null;
    }

    return _emitActiveSegment(
      frameEndUtc: frameEndUtc,
      trimTrailingSilence: true,
      closedByMaxDuration: false,
    );
  }

  /// Завершает текущий активный сегмент при ручной остановке или потере AudioFocus.
  /// В чистой тишине или при изолированном коротком всплеске (< minSegmentSec)
  /// возвращает `null` и НЕ создаёт пустой/мусорный файл.
  CompletedVadSegment? flush({DateTime? nowUtc}) {
    final ref = (nowUtc ?? DateTime.now()).toUtc();
    hourlyTracker.setIdleIndicator();
    _leftoverBytes = Uint8List(0);
    _onsetCandidateFrames.clear();
    _primaryOnsetStreak = 0;
    _sensitiveOnsetStreak = 0;
    _preRollQueue.clear();

    if (!_speechActive || _activeFrames.isEmpty) {
      if (_heldShortSegment != null) {
        _heldShortSegment = null;
        hourlyTracker.recordShortBurstDiscarded(ref);
      }
      _resetActiveState();
      return null;
    }

    if (_config.enabled && _activeSpeechMs < _config.minSpeechConfirmMs) {
      _heldShortSegment = null;
      _resetActiveState();
      return null;
    }

    final framesToKeep = _computeFramesToKeep(trimTrailingSilence: _config.enabled);
    final durationSec = (framesToKeep * frameDurationMs) / 1000.0;
    if (_config.enabled &&
        _config.minSegmentSec > 0 &&
        durationSec < _config.minSegmentSec) {
      _heldShortSegment = null;
      hourlyTracker.recordShortBurstDiscarded(ref);
      _resetActiveState();
      return null;
    }

    _heldShortSegment = null;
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
    _primaryOnsetStreak = 0;
    _sensitiveOnsetStreak = 0;
    _heldShortSegment = null;
    _resetActiveState();
    hourlyTracker.setIdleIndicator();
  }

  void _pushPreRoll(Uint8List frame) {
    _preRollQueue.addLast(frame);
    while (_preRollQueue.length > _maxPreRollFrames) {
      _preRollQueue.removeFirst();
    }
  }

  int _computeFramesToKeep({required bool trimTrailingSilence}) {
    var framesToKeep = _activeFrames.length;
    if (trimTrailingSilence && _trailingSilenceMs > _config.tailKeepMs) {
      final trailingFrames = _trailingSilenceMs ~/ frameDurationMs;
      final framesToTrim = math.max(0, trailingFrames - _tailKeepFrames);
      framesToKeep = math.max(1, _activeFrames.length - framesToTrim);
    }
    return framesToKeep;
  }

  CompletedVadSegment _emitActiveSegment({
    required DateTime frameEndUtc,
    required bool trimTrailingSilence,
    required bool closedByMaxDuration,
  }) {
    final framesToKeep =
        _computeFramesToKeep(trimTrailingSilence: trimTrailingSilence);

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
