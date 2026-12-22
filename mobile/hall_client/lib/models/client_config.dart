import 'dart:convert';

import '../services/vad_segmenter.dart';

/// Состояния работы мобильного клиента-источника зала.
enum ClientRuntimeState {
  /// Первый запуск или настройки сброшены.
  unconfigured,

  /// Идёт легковесная проверка токена перед стартом.
  verifying,

  /// Штатная круглосуточная запись и отправка сегментов.
  recording,

  /// Временная пауза из-за конкурирующего аудио (звонок/навигатор);
  /// текущий сегмент корректно закрыт, отправляется heartbeat_only.
  pausedAudioFocus,

  /// Нет сети или сервер недоступен: запись продолжается, сегменты копятся в очереди.
  offlineQueueing,

  /// Сервер вернул 401 — запись остановлена, требуется обновление токена в админке.
  tokenRevoked,

  /// Сервер вернул 429 — ожидание строго по Retry-After; запись продолжается в очередь.
  rateLimited,

  /// Запись остановлена вручную после подтверждения PIN-кодом.
  stopped,
}

/// Несекретная конфигурация клиента (хранится в SharedPreferences).
/// Токен зала и хэш PIN НИКОГДА не попадают в этот объект — они хранятся
/// исключительно в Android Keystore через `SecureCredentialsStore`.
class HallClientConfig {
  static const int defaultSegmentSeconds = 60;
  static const int defaultHeartbeatIntervalSec = 120;
  static const int defaultHeartbeatTimeoutMinutes = 10;
  static const int defaultMaxSegmentMb = 50;
  static const int defaultMaxQueueSegments = 500;
  static const int targetSampleRate = 16000;
  static const int targetChannels = 1;
  static const String canonicalSourceKind = 'android';

  /// Опциональный URL сервера по умолчанию, задаваемый на этапе сборки через
  /// `--dart-define=DEFAULT_SERVER_URL=https://...` (в репозитории пусто).
  static const String buildTimeDefaultServerUrl =
      String.fromEnvironment('DEFAULT_SERVER_URL', defaultValue: '');

  final String serverBaseUrl;
  final String hallId;
  final String hallName;
  final String sourceId;
  final String sourceName;
  final int segmentSeconds;
  final int heartbeatIntervalSec;
  final int heartbeatTimeoutMinutes;
  final int maxSegmentMb;
  final int maxQueueSegments;
  final bool keepScreenOn;
  final bool autoStartOnBoot;
  final bool recordingDesired;
  final VadConfig vadConfig;
  final int serverClockOffsetMs;
  final String? lastClockSyncAtIso;

  const HallClientConfig({
    required this.serverBaseUrl,
    required this.hallId,
    required this.hallName,
    required this.sourceId,
    required this.sourceName,
    this.segmentSeconds = defaultSegmentSeconds,
    this.heartbeatIntervalSec = defaultHeartbeatIntervalSec,
    this.heartbeatTimeoutMinutes = defaultHeartbeatTimeoutMinutes,
    this.maxSegmentMb = defaultMaxSegmentMb,
    this.maxQueueSegments = defaultMaxQueueSegments,
    this.keepScreenOn = true,
    this.autoStartOnBoot = true,
    this.recordingDesired = false,
    this.vadConfig = const VadConfig(),
    this.serverClockOffsetMs = 0,
    this.lastClockSyncAtIso,
  });

  bool get isConfigured =>
      serverBaseUrl.trim().isNotEmpty &&
      hallId.trim().isNotEmpty &&
      sourceId.trim().isNotEmpty;

  String get normalizedBaseUrl =>
      serverBaseUrl.trim().replaceAll(RegExp(r'/+$'), '');

  String get displayHallTitle =>
      hallName.trim().isNotEmpty ? hallName.trim() : hallId.trim();

  HallClientConfig copyWith({
    String? serverBaseUrl,
    String? hallId,
    String? hallName,
    String? sourceId,
    String? sourceName,
    int? segmentSeconds,
    int? heartbeatIntervalSec,
    int? heartbeatTimeoutMinutes,
    int? maxSegmentMb,
    int? maxQueueSegments,
    bool? keepScreenOn,
    bool? autoStartOnBoot,
    bool? recordingDesired,
    VadConfig? vadConfig,
    int? serverClockOffsetMs,
    String? lastClockSyncAtIso,
  }) {
    return HallClientConfig(
      serverBaseUrl: serverBaseUrl ?? this.serverBaseUrl,
      hallId: hallId ?? this.hallId,
      hallName: hallName ?? this.hallName,
      sourceId: sourceId ?? this.sourceId,
      sourceName: sourceName ?? this.sourceName,
      segmentSeconds: segmentSeconds ?? this.segmentSeconds,
      heartbeatIntervalSec: heartbeatIntervalSec ?? this.heartbeatIntervalSec,
      heartbeatTimeoutMinutes:
          heartbeatTimeoutMinutes ?? this.heartbeatTimeoutMinutes,
      maxSegmentMb: maxSegmentMb ?? this.maxSegmentMb,
      maxQueueSegments: maxQueueSegments ?? this.maxQueueSegments,
      keepScreenOn: keepScreenOn ?? this.keepScreenOn,
      autoStartOnBoot: autoStartOnBoot ?? this.autoStartOnBoot,
      recordingDesired: recordingDesired ?? this.recordingDesired,
      vadConfig: vadConfig ?? this.vadConfig,
      serverClockOffsetMs: serverClockOffsetMs ?? this.serverClockOffsetMs,
      lastClockSyncAtIso: lastClockSyncAtIso ?? this.lastClockSyncAtIso,
    );
  }

  Map<String, dynamic> toJson() => {
        'serverBaseUrl': normalizedBaseUrl,
        'hallId': hallId.trim(),
        'hallName': hallName.trim(),
        'sourceId': sourceId.trim(),
        'sourceName': sourceName.trim(),
        'segmentSeconds': segmentSeconds,
        'heartbeatIntervalSec': heartbeatIntervalSec,
        'heartbeatTimeoutMinutes': heartbeatTimeoutMinutes,
        'maxSegmentMb': maxSegmentMb,
        'maxQueueSegments': maxQueueSegments,
        'keepScreenOn': keepScreenOn,
        'autoStartOnBoot': autoStartOnBoot,
        'recordingDesired': recordingDesired,
        'vadConfig': vadConfig.toJson(),
        'serverClockOffsetMs': serverClockOffsetMs,
        if (lastClockSyncAtIso != null) 'lastClockSyncAtIso': lastClockSyncAtIso,
      };

  String toJsonString() => jsonEncode(toJson());

  factory HallClientConfig.fromJson(Map<String, dynamic> json) {
    return HallClientConfig(
      serverBaseUrl: (json['serverBaseUrl'] as String? ?? '').trim(),
      hallId: (json['hallId'] as String? ?? '').trim(),
      hallName: (json['hallName'] as String? ?? '').trim(),
      sourceId: (json['sourceId'] as String? ?? '').trim(),
      sourceName: (json['sourceName'] as String? ?? '').trim(),
      segmentSeconds: (json['segmentSeconds'] as num?)?.toInt() ??
          defaultSegmentSeconds,
      heartbeatIntervalSec: (json['heartbeatIntervalSec'] as num?)?.toInt() ??
          defaultHeartbeatIntervalSec,
      heartbeatTimeoutMinutes:
          (json['heartbeatTimeoutMinutes'] as num?)?.toInt() ??
              defaultHeartbeatTimeoutMinutes,
      maxSegmentMb:
          (json['maxSegmentMb'] as num?)?.toInt() ?? defaultMaxSegmentMb,
      maxQueueSegments: (json['maxQueueSegments'] as num?)?.toInt() ??
          defaultMaxQueueSegments,
      keepScreenOn: json['keepScreenOn'] as bool? ?? true,
      autoStartOnBoot: json['autoStartOnBoot'] as bool? ?? true,
      recordingDesired: json['recordingDesired'] as bool? ?? false,
      vadConfig: VadConfig.tryFromMap(json['vadConfig']) ?? const VadConfig(),
      serverClockOffsetMs: (json['serverClockOffsetMs'] as num?)?.toInt() ?? 0,
      lastClockSyncAtIso: json['lastClockSyncAtIso'] as String?,
    );
  }

  static HallClientConfig? tryParseJson(String? raw) {
    if (raw == null || raw.trim().isEmpty) return null;
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map<String, dynamic>) {
        return HallClientConfig.fromJson(decoded);
      }
      return null;
    } catch (_) {
      return null;
    }
  }
}

/// Валидация slug (`hall_id`, `source_id`) строго по серверному контракту `hallInboxContract.ts`.
final RegExp _contractSlugRegExp = RegExp(r'^[a-z0-9][a-z0-9_-]{0,63}$');
const Set<String> _reservedManagedSubfolders = {
  'processing',
  'failed',
  'archive',
  '_probe',
  '_unsorted',
};

bool isValidContractSlug(String value) {
  final trimmed = value.trim();
  if (!_contractSlugRegExp.hasMatch(trimmed)) return false;
  return !_reservedManagedSubfolders.contains(trimmed);
}

/// Нормализация пользовательского имени источника в валидный slug `source_id`.
String normalizeSourceSlug(String input) {
  final lower = input.trim().toLowerCase();
  final cleaned = lower
      .replaceAll(RegExp(r'[^a-z0-9_-]+'), '_')
      .replaceAll(RegExp(r'^[_-]+|[_-]+$'), '');
  if (cleaned.isEmpty) return '';
  return cleaned.length > 64 ? cleaned.substring(0, 64) : cleaned;
}

/// Проверка базового URL сервера (разрешены только http/https с непустым хостом).
bool isValidServerBaseUrl(String raw) {
  final uri = Uri.tryParse(raw.trim());
  if (uri == null) return false;
  if (uri.scheme != 'https' && uri.scheme != 'http') return false;
  return uri.host.isNotEmpty;
}
