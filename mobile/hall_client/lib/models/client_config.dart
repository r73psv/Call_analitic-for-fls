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

/// Серверные параметры склейки диалоговых окон (только чтение на клиенте,
/// синхронизируются с сервером через `/api/hall/ingest/verify` и `heartbeat_only`).
class DialogueWindowConfig {
  static const bool defaultEnabled = true;
  static const int defaultMaxWindowMin = 10;
  static const int defaultMaxWindowChars = 12000;
  static const int defaultGapSplitSec = 120;
  static const int defaultMinWindowSec = 10;

  final bool enabled;
  final int maxWindowMin;
  final int maxWindowChars;
  final int gapSplitSec;
  final int minWindowSec;

  const DialogueWindowConfig({
    this.enabled = defaultEnabled,
    this.maxWindowMin = defaultMaxWindowMin,
    this.maxWindowChars = defaultMaxWindowChars,
    this.gapSplitSec = defaultGapSplitSec,
    this.minWindowSec = defaultMinWindowSec,
  });

  DialogueWindowConfig clamped() {
    return DialogueWindowConfig(
      enabled: enabled,
      maxWindowMin: maxWindowMin.clamp(2, 30),
      maxWindowChars: maxWindowChars.clamp(2000, 100000),
      gapSplitSec: gapSplitSec.clamp(60, 1800),
      minWindowSec: minWindowSec.clamp(0, 60),
    );
  }

  Map<String, dynamic> toJson() => {
        'enabled': enabled,
        'maxWindowMin': maxWindowMin,
        'maxWindowChars': maxWindowChars,
        'gapSplitSec': gapSplitSec,
        'minWindowSec': minWindowSec,
      };

  static DialogueWindowConfig? tryFromMap(Object? raw) {
    if (raw is! Map) return null;
    final map = Map<String, dynamic>.from(raw);
    return DialogueWindowConfig(
      enabled: map['enabled'] as bool? ?? defaultEnabled,
      maxWindowMin:
          ((map['max_window_min'] ?? map['maxWindowMin']) as num?)?.toInt() ??
              defaultMaxWindowMin,
      maxWindowChars:
          ((map['max_window_chars'] ?? map['maxWindowChars']) as num?)
                  ?.toInt() ??
              defaultMaxWindowChars,
      gapSplitSec:
          ((map['gap_split_sec'] ?? map['gapSplitSec']) as num?)?.toInt() ??
              defaultGapSplitSec,
      minWindowSec:
          ((map['min_window_sec'] ?? map['minWindowSec']) as num?)?.toInt() ??
              defaultMinWindowSec,
    ).clamped();
  }

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    return other is DialogueWindowConfig &&
        other.enabled == enabled &&
        other.maxWindowMin == maxWindowMin &&
        other.maxWindowChars == maxWindowChars &&
        other.gapSplitSec == gapSplitSec &&
        other.minWindowSec == minWindowSec;
  }

  @override
  int get hashCode => Object.hash(
        enabled,
        maxWindowMin,
        maxWindowChars,
        gapSplitSec,
        minWindowSec,
      );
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
  final DialogueWindowConfig dialogueWindowConfig;
  final String? serverSettingsSyncedAtIso;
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
    this.dialogueWindowConfig = const DialogueWindowConfig(),
    this.serverSettingsSyncedAtIso,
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
    DialogueWindowConfig? dialogueWindowConfig,
    String? serverSettingsSyncedAtIso,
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
      dialogueWindowConfig: dialogueWindowConfig ?? this.dialogueWindowConfig,
      serverSettingsSyncedAtIso:
          serverSettingsSyncedAtIso ?? this.serverSettingsSyncedAtIso,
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
        'dialogueWindowConfig': dialogueWindowConfig.toJson(),
        if (serverSettingsSyncedAtIso != null)
          'serverSettingsSyncedAtIso': serverSettingsSyncedAtIso,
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
      dialogueWindowConfig:
          DialogueWindowConfig.tryFromMap(json['dialogueWindowConfig']) ??
              const DialogueWindowConfig(),
      serverSettingsSyncedAtIso: json['serverSettingsSyncedAtIso'] as String?,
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
