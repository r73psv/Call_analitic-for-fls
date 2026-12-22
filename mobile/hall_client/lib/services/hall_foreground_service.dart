import 'dart:async';
import 'dart:io';

import 'package:audio_session/audio_session.dart';
import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:device_info_plus/device_info_plus.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:record/record.dart';
import 'package:wakelock_plus/wakelock_plus.dart';

import '../models/client_config.dart';
import '../models/segment_manifest.dart';
import 'audio_focus_policy.dart';
import 'backoff_policy.dart';
import 'config_storage.dart';
import 'event_logger.dart';
import 'hall_ingest_api_client.dart';
import 'offline_segment_queue.dart';
import 'secure_credentials_store.dart';

/// Точка входа фонового изолята `flutter_foreground_task`.
/// Удерживает Android Foreground Service с постоянным уведомлением
/// без кнопок остановки (остановка возможна только из приложения по PIN).
@pragma('vm:entry-point')
void hallForegroundTaskCallback() {
  FlutterForegroundTask.setTaskHandler(_HallKeepAliveTaskHandler());
}

class _HallKeepAliveTaskHandler extends TaskHandler {
  @override
  Future<void> onStart(DateTime timestamp, TaskStarter starter) async {
    FlutterForegroundTask.sendDataToMain({
      'event': 'service_started',
      'starter': starter.name,
      'ts': timestamp.toUtc().toIso8601String(),
    });
  }

  @override
  void onRepeatEvent(DateTime timestamp) {
    FlutterForegroundTask.sendDataToMain({
      'event': 'watchdog_tick',
      'ts': timestamp.toUtc().toIso8601String(),
    });
  }

  @override
  Future<void> onDestroy(DateTime timestamp, bool isTimeout) async {
    FlutterForegroundTask.sendDataToMain({
      'event': 'service_destroyed',
      'isTimeout': isTimeout,
      'ts': timestamp.toUtc().toIso8601String(),
    });
  }
}

/// Снимок оперативного состояния клиента для экрана статуса.
class HallClientStatusSnapshot {
  final ClientRuntimeState state;
  final HallClientConfig? config;
  final int sentSegmentsCount;
  final int pendingQueueCount;
  final int maxQueueSegments;
  final int pendingQueueBytes;
  final int overflowEvictionsCount;
  final DateTime? currentSegmentStartedAtUtc;
  final String? lastHeartbeatAtIso;
  final DateTime? nextRetryAtUtc;
  final String? statusMessage;
  final String? missingPermissionReason;
  final List<String> recentLogs;

  const HallClientStatusSnapshot({
    required this.state,
    required this.config,
    required this.sentSegmentsCount,
    required this.pendingQueueCount,
    required this.maxQueueSegments,
    required this.pendingQueueBytes,
    required this.overflowEvictionsCount,
    required this.currentSegmentStartedAtUtc,
    required this.lastHeartbeatAtIso,
    required this.nextRetryAtUtc,
    required this.statusMessage,
    required this.missingPermissionReason,
    required this.recentLogs,
  });
}

/// Главный контроллер 24/7 записи зала, офлайн-очереди, доставки и heartbeat.
///
/// Гарантии:
/// - 60-сек WAV 16 kHz mono PCM сегменты, честный локальный расчёт `sha256`,
///   `size_bytes`, `duration_sec`, `started_at`.
/// - Foreground Service на Android с постоянным уведомлением
///   «Идёт запись зала [название]» без кнопок остановки в шторке.
/// - Обработка 401 (немедленный стоп + экран отзыва токена),
///   429 (строгое ожидание по `Retry-After`), сетевых ошибок (backoff с джиттером).
/// - `heartbeat_only: true` во время пауз записи (включая звонок/потерю AudioFocus).
class HallRecorderController extends ChangeNotifier {
  static const String notificationIconMetaDataName =
      'ru.fashionlook.hallclient.notification_icon';
  static const NotificationIcon _notificationIcon = NotificationIcon(
    metaDataName: notificationIconMetaDataName,
  );

  final HallConfigStorage _configStorage;
  final SecureCredentialsStore _credentialsStore;
  final HallIngestApiClient _apiClient;
  final BackoffPolicy _backoffPolicy;
  final AudioFocusPolicy _audioFocusPolicy;

  late final HallEventLogger _logger;
  late final OfflineSegmentQueue _queue;
  final AudioRecorder _recorder = AudioRecorder();

  bool _initialized = false;
  bool _pendingAutoResume = false;
  bool _isStarting = false;
  bool _isStoppingService = false;
  ClientRuntimeState _state = ClientRuntimeState.unconfigured;
  HallClientConfig? _config;
  int _sentSegmentsCount = 0;
  String? _lastHeartbeatAtIso;
  String? _statusMessage;
  String? _missingPermissionReason;

  DateTime? _currentSegmentStartedAtUtc;
  String? _activeTempWavPath;
  Timer? _segmentCutTimer;
  Timer? _uploaderTimer;
  Timer? _heartbeatTimer;
  StreamSubscription<AudioInterruptionEvent>? _interruptionSub;
  StreamSubscription<List<ConnectivityResult>>? _connectivitySub;

  Completer<void>? _finalizeInFlight;
  bool _isStoppingOrCutting = false;
  bool _isUploading = false;
  bool _isRecordingActive = false;
  int _consecutiveNetworkFailures = 0;
  DateTime? _retryNotBeforeUtc;
  DateTime? _lastSuccessfulContactUtc;
  Map<String, String> _deviceMeta = const {};

  HallRecorderController({
    HallConfigStorage? configStorage,
    SecureCredentialsStore? credentialsStore,
    HallIngestApiClient? apiClient,
    BackoffPolicy? backoffPolicy,
    AudioFocusPolicy? audioFocusPolicy,
  })  : _configStorage = configStorage ?? HallConfigStorage(),
        _credentialsStore = credentialsStore ?? SecureCredentialsStore(),
        _apiClient = apiClient ?? HallIngestApiClient(),
        _backoffPolicy = backoffPolicy ?? BackoffPolicy(),
        _audioFocusPolicy = audioFocusPolicy ?? const AudioFocusPolicy();

  bool get pendingAutoResume => _pendingAutoResume;

  bool get isTransitioning => _isStarting || _isStoppingService;

  HallClientStatusSnapshot get snapshot => HallClientStatusSnapshot(
        state: _state,
        config: _config,
        sentSegmentsCount: _sentSegmentsCount,
        pendingQueueCount: _initialized ? _queue.pendingCount : 0,
        maxQueueSegments:
            _config?.maxQueueSegments ?? HallClientConfig.defaultMaxQueueSegments,
        pendingQueueBytes: _initialized ? _queue.totalPendingBytes : 0,
        overflowEvictionsCount:
            _initialized ? _queue.overflowEvictionsTotal : 0,
        currentSegmentStartedAtUtc: _currentSegmentStartedAtUtc,
        lastHeartbeatAtIso: _lastHeartbeatAtIso,
        nextRetryAtUtc: _retryNotBeforeUtc,
        statusMessage: _statusMessage,
        missingPermissionReason: _missingPermissionReason,
        recentLogs: _initialized ? _logger.recentEntries : const [],
      );

  /// Фиксирует отказ в запуске записи из-за отсутствующего runtime-разрешения
  /// (микрофон или POST_NOTIFICATIONS) без старта Foreground Service.
  Future<void> reportPermissionBlocked({
    required String logCode,
    required String reason,
    required String statusMessage,
  }) async {
    _pendingAutoResume = false;
    _missingPermissionReason = reason;
    _state = ClientRuntimeState.stopped;
    _statusMessage = statusMessage;
    if (_initialized) {
      await _logger.error(logCode, '$reason $statusMessage');
    }
    notifyListeners();
  }

  Future<void> initialize() async {
    if (_initialized) return;

    final appSupportDir = await getApplicationSupportDirectory();
    final logFile = File(p.join(appSupportDir.path, 'logs', 'hall_client.log'));
    final queueDir = Directory(p.join(appSupportDir.path, 'hall_queue'));

    _logger = HallEventLogger(logFile: logFile);
    _config = await _configStorage.loadConfig();
    _sentSegmentsCount = await _configStorage.loadSentCount();
    _lastHeartbeatAtIso = await _configStorage.loadLastHeartbeatAt();

    _queue = OfflineSegmentQueue(
      queueDir: queueDir,
      maxSegments: _config?.maxQueueSegments ??
          HallClientConfig.defaultMaxQueueSegments,
      logger: _logger,
    );
    await _queue.initialize();
    _deviceMeta = await _collectDeviceMeta();
    _initForegroundTaskConfig();
    _bindConnectivityListener();

    _initialized = true;

    final token = await _credentialsStore.readHallToken();
    if (_config != null && _config!.isConfigured && token != null) {
      if (_config!.recordingDesired) {
        // Android 14+ (targetSdk=36): FGS типа microphone запускаем строго из
        // активного foreground-состояния Activity (AppLifecycleState.resumed),
        // а не до runApp() / из фонового контекста.
        _pendingAutoResume = true;
        _state = ClientRuntimeState.stopped;
        _statusMessage = 'Восстановление записи...';
      } else {
        _pendingAutoResume = false;
        _state = ClientRuntimeState.stopped;
        _statusMessage = 'Запись остановлена вручную.';
      }
    } else {
      _pendingAutoResume = false;
      _state = ClientRuntimeState.unconfigured;
    }

    notifyListeners();
  }

  /// Вызывается из `HallRecorderApp`, когда Activity гарантированно в foreground (`TOP`).
  Future<void> resumeIfPendingInForeground() async {
    if (!_initialized || !_pendingAutoResume || _isStarting || _isStoppingService) {
      return;
    }
    _pendingAutoResume = false;
    final cfg = _config;
    if (cfg == null || !cfg.isConfigured || !cfg.recordingDesired) return;

    await _logger.info(
      'app_boot_autoresume',
      'Автовосстановление записи зала "${cfg.displayHallTitle}" в foreground '
          '(очередь=${_queue.pendingCount}).',
    );
    await startRecordingLoop(verifyFirst: false);
  }

  void _initForegroundTaskConfig() {
    FlutterForegroundTask.init(
      androidNotificationOptions: AndroidNotificationOptions(
        channelId: 'hall_recording_foreground_v1',
        channelName: 'Запись зала',
        channelDescription:
            'Постоянное уведомление фоновой записи аудиосегментов зала.',
        channelImportance: NotificationChannelImportance.LOW,
        priority: NotificationPriority.LOW,
        enableVibration: false,
        playSound: false,
        onlyAlertOnce: true,
        showWhen: true,
      ),
      iosNotificationOptions: const IOSNotificationOptions(
        showNotification: false,
        playSound: false,
      ),
      foregroundTaskOptions: ForegroundTaskOptions(
        eventAction: ForegroundTaskEventAction.repeat(30000),
        // Отключаем встроенные фоновые рестарты плагина (BootReceiver / RestartReceiver):
        // на Android 14+ (targetSdk=36) запуск microphone-FGS из BroadcastReceiver (uidState=RCVR)
        // запрещён ОС и приводит к SecurityException и краш-лупу.
        autoRunOnBoot: false,
        autoRunOnMyPackageReplaced: false,
        allowAutoRestart: false,
        allowWakeLock: true,
        allowWifiLock: true,
      ),
    );
    FlutterForegroundTask.addTaskDataCallback(_onForegroundTaskMessage);
  }

  void _onForegroundTaskMessage(Object data) {
    if (data is Map && data['event'] == 'watchdog_tick') {
      // Сторожевой тик: если запись должна идти, но по какой-то причине прервалась не из-за паузы/401 — перезапускаем
      if (_config?.recordingDesired == true &&
          !_isRecordingActive &&
          _state != ClientRuntimeState.pausedAudioFocus &&
          _state != ClientRuntimeState.tokenRevoked &&
          _state != ClientRuntimeState.stopped) {
        unawaited(_logger.warn(
          'watchdog_restart',
          'Обнаружен сбой цикла записи, выполняется автоматический перезапуск.',
        ));
        unawaited(_startNextSegment());
      }
      unawaited(_drainQueueOnce());
    }
  }

  void _bindConnectivityListener() {
    _connectivitySub?.cancel();
    _connectivitySub = Connectivity().onConnectivityChanged.listen((results) {
      final hasNet = results.any((r) => r != ConnectivityResult.none);
      if (hasNet && _config?.recordingDesired == true) {
        // При восстановлении сети сразу сбрасываем сетевой backoff (но НЕ 429 Retry-After!)
        if (_state == ClientRuntimeState.offlineQueueing) {
          _consecutiveNetworkFailures = 0;
          _retryNotBeforeUtc = null;
          unawaited(_logger.info(
            'network_restored',
            'Сеть восстановлена. Запуск немедленной досылки очереди (${_queue.pendingCount} сегм.).',
          ));
          unawaited(_drainQueueOnce());
        }
      }
    });
  }

  Future<Map<String, String>> _collectDeviceMeta() async {
    final meta = <String, String>{
      'platform': 'android',
      'audio_focus_policy': AudioFocusPolicy.policyId,
    };
    try {
      final pkg = await PackageInfo.fromPlatform();
      meta['client_version'] = '${pkg.version}+${pkg.buildNumber}';
    } catch (_) {
      meta['client_version'] = '1.0.0+1';
    }
    try {
      final info = await DeviceInfoPlugin().androidInfo;
      meta['device_model'] = '${info.manufacturer} ${info.model}'.trim();
      meta['android_sdk'] = info.version.sdkInt.toString();
    } catch (_) {}
    return meta;
  }

  /// Легковесная проверка токена и сохранение конфигурации перед стартом.
  Future<TokenVerifyResult> verifyAndSaveConfiguration({
    required String serverBaseUrl,
    required String token,
    required String sourceId,
    required String sourceName,
    String? optionalHallId,
    String? stopPin,
    bool keepScreenOn = true,
    bool autoStartOnBoot = true,
  }) async {
    _state = ClientRuntimeState.verifying;
    _statusMessage = 'Проверка токена на сервере...';
    notifyListeners();

    final normalizedSourceId = normalizeSourceSlug(sourceId);
    final result = await _apiClient.verifyToken(
      serverBaseUrl: serverBaseUrl,
      token: token,
      hallId: optionalHallId,
      sourceId: normalizedSourceId,
    );

    if (!result.valid || result.hallId == null || result.hallId!.isEmpty) {
      _state = result.isTokenRevoked
          ? ClientRuntimeState.tokenRevoked
          : ClientRuntimeState.unconfigured;
      _statusMessage = result.errorMessage ?? 'Не удалось подтвердить токен.';
      await _logger.warn(
        'token_verify_failed',
        'Проверка токена завершилась кодом ${result.httpStatus}: ${_statusMessage ?? ''}',
      );
      notifyListeners();
      return result;
    }

    await _credentialsStore.saveHallToken(token);
    if (stopPin != null && stopPin.trim().isNotEmpty) {
      await _credentialsStore.saveStopPin(stopPin.trim());
    }

    final newConfig = HallClientConfig(
      serverBaseUrl: serverBaseUrl.trim().replaceAll(RegExp(r'/+$'), ''),
      hallId: result.hallId!,
      hallName: result.hallName ?? result.hallId!,
      sourceId: normalizedSourceId,
      sourceName:
          sourceName.trim().isNotEmpty ? sourceName.trim() : normalizedSourceId,
      segmentSeconds:
          result.segmentSeconds ?? HallClientConfig.defaultSegmentSeconds,
      heartbeatIntervalSec: result.recommendedHeartbeatSec ??
          HallClientConfig.defaultHeartbeatIntervalSec,
      heartbeatTimeoutMinutes: result.heartbeatTimeoutMinutes ??
          HallClientConfig.defaultHeartbeatTimeoutMinutes,
      maxSegmentMb: result.maxSegmentMb ?? HallClientConfig.defaultMaxSegmentMb,
      maxQueueSegments: HallClientConfig.defaultMaxQueueSegments,
      keepScreenOn: keepScreenOn,
      autoStartOnBoot: autoStartOnBoot,
      recordingDesired: true,
    );

    _config = newConfig;
    await _configStorage.saveConfig(newConfig);
    await _logger.info(
      'config_verified',
      'Токен подтверждён: зал "${newConfig.displayHallTitle}" (${newConfig.hallId}), '
          'источник "${newConfig.sourceId}", статус=${result.sourceStatus}.',
    );
    notifyListeners();
    return result;
  }

  /// Запуск круглосуточной записи, foreground-сервиса, аудиофокуса, досылки и heartbeat.
  Future<void> startRecordingLoop({bool verifyFirst = true}) async {
    if (_isStarting || _isStoppingService) return;
    _isStarting = true;
    _pendingAutoResume = false;
    notifyListeners();

    try {
      final cfg = _config;
      final token = await _credentialsStore.readHallToken();
      if (cfg == null || !cfg.isConfigured || token == null) {
        _state = ClientRuntimeState.unconfigured;
        _statusMessage = 'Укажите адрес сервера, токен зала и имя источника.';
        notifyListeners();
        return;
      }

      if (verifyFirst) {
        final check = await _apiClient.verifyToken(
          serverBaseUrl: cfg.serverBaseUrl,
          token: token,
          hallId: cfg.hallId,
          sourceId: cfg.sourceId,
        );
        if (check.isTokenRevoked) {
          await _handleTokenRevoked(
            check.errorMessage ?? 'Токен отозван, обновите в админке.',
          );
          return;
        }
        if (!check.valid && !check.isNetworkError) {
          _statusMessage = check.errorMessage;
        }
      }

      // На Android 14+ (targetSdk=36) запуск FGS с типом `microphone` без
      // выданного runtime-разрешения RECORD_AUDIO запрещён ОС (SecurityException).
      final hasMicPermission = await _recorder.hasPermission();
      if (!hasMicPermission) {
        await _logger.error(
          'mic_permission_missing',
          'Отказ запуска microphone-FGS: отсутствует разрешение RECORD_AUDIO.',
        );
        _missingPermissionReason = 'Нет разрешения на микрофон (RECORD_AUDIO).';
        _state = ClientRuntimeState.stopped;
        _statusMessage =
            'Запись не идёт: нет разрешения на микрофон (RECORD_AUDIO). '
            'Предоставьте доступ в настройках Android и нажмите «Возобновить запись».';
        notifyListeners();
        return;
      }

      // На Android 13+ (API 33+) без runtime-разрешения POST_NOTIFICATIONS
      // постоянное уведомление FGS молча не отображается ОС.
      // Если пользователь отказал — FGS не стартуем и показываем понятную причину в UI.
      var notificationPermission =
          await FlutterForegroundTask.checkNotificationPermission();
      if (notificationPermission != NotificationPermission.granted) {
        notificationPermission =
            await FlutterForegroundTask.requestNotificationPermission();
      }
      if (notificationPermission != NotificationPermission.granted) {
        await _logger.error(
          'notification_permission_missing',
          'Отказ запуска FGS: отсутствует разрешение POST_NOTIFICATIONS '
              '(${notificationPermission.name}).',
        );
        _missingPermissionReason =
            'Нет разрешения на уведомления (POST_NOTIFICATIONS, Android 13+).';
        _state = ClientRuntimeState.stopped;
        _statusMessage =
            'Запись не идёт: запрещены уведомления (POST_NOTIFICATIONS). '
            'Без них уведомление фонового сервиса скрывается системой. '
            'Разрешите уведомления в настройках приложения и нажмите «Возобновить запись».';
        notifyListeners();
        return;
      }

      _missingPermissionReason = null;

      final updatedCfg = cfg.copyWith(recordingDesired: true);
      _config = updatedCfg;
      await _configStorage.saveConfig(updatedCfg);

      if (updatedCfg.keepScreenOn) {
        await WakelockPlus.enable();
      } else {
        await WakelockPlus.disable();
      }

      final serviceResult = await _startForegroundNotification(updatedCfg);
      if (serviceResult is ServiceRequestFailure) {
        await WakelockPlus.disable();
        await _logger.error(
          'fgs_start_failed',
          'Не удалось запустить Foreground Service: ${serviceResult.error}',
        );
        _state = ClientRuntimeState.stopped;
        _statusMessage =
            'Не удалось запустить фоновый сервис: ${serviceResult.error}';
        notifyListeners();
        return;
      }

      await _configureAudioSession();

      _consecutiveNetworkFailures = 0;
      _retryNotBeforeUtc = null;
      _state = ClientRuntimeState.recording;
      _statusMessage = 'Идёт запись зала ${updatedCfg.displayHallTitle}';
      notifyListeners();

      // Стартовый heartbeat, чтобы источник сразу стал online в админке ещё до завершения первых 60 сек
      unawaited(_sendHeartbeatNow(stateLabel: 'recording_started'));
      await _startNextSegment();
      _startBackgroundTimers();
    } finally {
      _isStarting = false;
      notifyListeners();
    }
  }

  Future<ServiceRequestResult> _startForegroundNotification(
    HallClientConfig cfg,
  ) async {
    final title = 'Идёт запись зала ${cfg.displayHallTitle}';
    final text = 'Источник: ${cfg.sourceId} • Сегменты по ${cfg.segmentSeconds} с';

    if (await FlutterForegroundTask.isRunningService) {
      return FlutterForegroundTask.updateService(
        notificationTitle: title,
        notificationText: text,
        notificationIcon: _notificationIcon,
      );
    }

    // Важно:
    // 1) notificationButtons не передаём — в шторке НЕТ кнопки остановки!
    // 2) notificationIcon ссылается на meta-data -> @drawable/ic_stat_hall_mic,
    //    иначе Android отвергает уведомление с CannotPostForegroundServiceNotificationException (no icon).
    // 3) serviceTypes явно указывает ForegroundServiceTypes.microphone для Android 14+.
    return FlutterForegroundTask.startService(
      serviceId: 1101,
      serviceTypes: const [ForegroundServiceTypes.microphone],
      notificationTitle: title,
      notificationText: text,
      notificationIcon: _notificationIcon,
      callback: hallForegroundTaskCallback,
    );
  }

  Future<void> _configureAudioSession() async {
    try {
      final session = await AudioSession.instance;
      await session.configure(
        const AudioSessionConfiguration(
          avAudioSessionCategory: AVAudioSessionCategory.record,
          androidAudioAttributes: AndroidAudioAttributes(
            contentType: AndroidAudioContentType.speech,
            usage: AndroidAudioUsage.voiceCommunication,
          ),
          androidAudioFocusGainType: AndroidAudioFocusGainType.gain,
          androidWillPauseWhenDucked: false,
        ),
      );

      await _interruptionSub?.cancel();
      _interruptionSub = session.interruptionEventStream.listen((event) {
        final CompetingAudioEventKind kind;
        if (event.type == AudioInterruptionType.duck) {
          kind = event.begin
              ? CompetingAudioEventKind.duckStart
              : CompetingAudioEventKind.duckEnd;
        } else {
          kind = event.begin
              ? CompetingAudioEventKind.exclusiveLossStart
              : CompetingAudioEventKind.exclusiveLossEnd;
        }
        unawaited(_handleAudioFocusEvent(kind));
      });
    } catch (e) {
      await _logger.warn(
        'audio_session_init_warn',
        'Не удалось инициализировать AudioSession listener: $e',
      );
    }
  }

  Future<void> _handleAudioFocusEvent(CompetingAudioEventKind kind) async {
    final action = _audioFocusPolicy.decide(kind);
    if (action == AudioFocusAction.continueRecording) {
      await _logger.info(
        'audio_focus_continue',
        'Конкурирующее аудио ($kind): продолжаем запись без разрыва сегмента.',
      );
      return;
    }

    if (action == AudioFocusAction.pauseCleanCutAndResumeAfter) {
      if (_state == ClientRuntimeState.pausedAudioFocus ||
          _state == ClientRuntimeState.tokenRevoked ||
          _state == ClientRuntimeState.stopped) {
        return;
      }
      await _logger.warn(
        'audio_focus_pause',
        'Эксклюзивная потеря аудиофокуса (звонок/аудио): корректно закрываем сегмент и держим heartbeat.',
      );
      _segmentCutTimer?.cancel();
      await _finalizeActiveSegment(startNextAfter: false);
      _state = ClientRuntimeState.pausedAudioFocus;
      _statusMessage = 'Пауза из-за звонка/аудио — heartbeat активен';
      notifyListeners();
      unawaited(_sendHeartbeatNow(stateLabel: 'paused_audio_focus'));
      return;
    }

    if (action == AudioFocusAction.resumeRecording) {
      if (_state != ClientRuntimeState.pausedAudioFocus ||
          _config?.recordingDesired != true) {
        return;
      }
      await _logger.info(
        'audio_focus_resume',
        'Аудиофокус возвращён: автоматическое возобновление записи.',
      );
      _state = _consecutiveNetworkFailures > 0
          ? ClientRuntimeState.offlineQueueing
          : ClientRuntimeState.recording;
      _statusMessage = 'Идёт запись зала ${_config!.displayHallTitle}';
      notifyListeners();
      await _startNextSegment();
    }
  }

  void _startBackgroundTimers() {
    _uploaderTimer?.cancel();
    _uploaderTimer = Timer.periodic(
      const Duration(seconds: 5),
      (_) => unawaited(_drainQueueOnce()),
    );

    final hbSec = _config?.heartbeatIntervalSec ??
        HallClientConfig.defaultHeartbeatIntervalSec;
    _heartbeatTimer?.cancel();
    _heartbeatTimer = Timer.periodic(
      Duration(seconds: hbSec.clamp(30, 300)),
      (_) => unawaited(_maybeSendPeriodicHeartbeat()),
    );
  }

  Future<void> _startNextSegment() async {
    final cfg = _config;
    if (cfg == null || !cfg.recordingDesired) return;
    if (_state == ClientRuntimeState.tokenRevoked ||
        _state == ClientRuntimeState.stopped ||
        _state == ClientRuntimeState.pausedAudioFocus) {
      return;
    }

    try {
      final hasPerm = await _recorder.hasPermission();
      if (!hasPerm) {
        await _logger.error(
          'mic_permission_missing',
          'Нет разрешения на запись с микрофона.',
        );
        return;
      }

      final startedAt = DateTime.now().toUtc();
      final stem = SegmentContractHelper.buildSegmentStem(startedAt);
      final tmpPath = p.join(_queue.queueDir.path, '$stem.recording.tmp');

      await _recorder.start(
        const RecordConfig(
          encoder: AudioEncoder.wav,
          sampleRate: HallClientConfig.targetSampleRate,
          numChannels: HallClientConfig.targetChannels,
          autoGain: false,
          echoCancel: false,
          noiseSuppress: false,
        ),
        path: tmpPath,
      );

      _currentSegmentStartedAtUtc = startedAt;
      _activeTempWavPath = tmpPath;
      _isRecordingActive = true;
      notifyListeners();

      _segmentCutTimer?.cancel();
      _segmentCutTimer = Timer(
        Duration(seconds: cfg.segmentSeconds),
        () => unawaited(_finalizeActiveSegment(startNextAfter: true)),
      );
    } catch (e) {
      _isRecordingActive = false;
      await _logger.error(
        'segment_start_error',
        'Ошибка запуска записи сегмента: $e. Повтор через 5 сек.',
      );
      _segmentCutTimer?.cancel();
      _segmentCutTimer = Timer(
        const Duration(seconds: 5),
        () => unawaited(_startNextSegment()),
      );
    }
  }

  Future<void> _finalizeActiveSegment({required bool startNextAfter}) async {
    if (_isStoppingOrCutting) {
      await _finalizeInFlight?.future;
      return;
    }
    _isStoppingOrCutting = true;
    final completer = Completer<void>();
    _finalizeInFlight = completer;
    _segmentCutTimer?.cancel();

    final cfg = _config;
    final startedAt = _currentSegmentStartedAtUtc;
    final tmpPath = _activeTempWavPath;

    _currentSegmentStartedAtUtc = null;
    _activeTempWavPath = null;
    _isRecordingActive = false;

    try {
      String? recordedPath;
      if (await _recorder.isRecording()) {
        recordedPath = await _recorder.stop();
      }
      final filePath = recordedPath ?? tmpPath;

      if (cfg != null && startedAt != null && filePath != null) {
        final wavFile = File(filePath);
        if (await wavFile.exists()) {
          final bytes = await wavFile.readAsBytes();
          try {
            await wavFile.delete();
          } catch (_) {}

          if (bytes.length > 44) {
            final measuredSec = DateTime.now()
                    .toUtc()
                    .difference(startedAt)
                    .inMilliseconds /
                1000.0;
            final manifest = SegmentContractHelper.buildManifestForWav(
              hallId: cfg.hallId,
              sourceId: cfg.sourceId,
              startedAt: startedAt,
              wavBytes: bytes,
              measuredDurationSec: measuredSec,
              sourceKind: HallClientConfig.canonicalSourceKind,
              clientMeta: _deviceMeta,
            );
            await _queue.enqueueWavBytes(wavBytes: bytes, manifest: manifest);
            notifyListeners();
            unawaited(_drainQueueOnce());
          }
        }
      }
    } catch (e) {
      await _logger.error(
        'segment_finalize_error',
        'Ошибка финализации WAV-сегмента: $e',
      );
    } finally {
      _isStoppingOrCutting = false;
      _finalizeInFlight = null;
      if (!completer.isCompleted) {
        completer.complete();
      }
    }

    if (startNextAfter &&
        _config?.recordingDesired == true &&
        _state != ClientRuntimeState.tokenRevoked &&
        _state != ClientRuntimeState.pausedAudioFocus &&
        _state != ClientRuntimeState.stopped) {
      await _startNextSegment();
    }
  }

  /// Последовательная досылка очереди строго по возрастанию `started_at`.
  Future<void> _drainQueueOnce() async {
    if (_isUploading) return;
    final cfg = _config;
    if (cfg == null || !cfg.isConfigured) return;
    if (_state == ClientRuntimeState.tokenRevoked ||
        _state == ClientRuntimeState.unconfigured) {
      return;
    }

    final nowUtc = DateTime.now().toUtc();
    if (_retryNotBeforeUtc != null && nowUtc.isBefore(_retryNotBeforeUtc!)) {
      return;
    }

    final token = await _credentialsStore.readHallToken();
    if (token == null) return;

    _isUploading = true;
    try {
      while (true) {
        if (_state == ClientRuntimeState.tokenRevoked) break;
        final item = _queue.peekOldestPending();
        if (item == null) break;

        _queue.markAttempted(item.stem, now: DateTime.now().toUtc());
        final res = await _apiClient.uploadQueuedSegment(
          config: cfg,
          token: token,
          item: item,
          deviceMeta: _deviceMeta,
        );

        if (res.isSuccess) {
          await _queue.markDelivered(item);
          _sentSegmentsCount = await _configStorage.incrementSentCount();
          _consecutiveNetworkFailures = 0;
          _retryNotBeforeUtc = null;
          _lastSuccessfulContactUtc = DateTime.now().toUtc();
          _lastHeartbeatAtIso =
              res.lastSeenAt ?? _lastSuccessfulContactUtc!.toIso8601String();
          await _configStorage.saveLastHeartbeatAt(_lastHeartbeatAtIso!);

          if (_state == ClientRuntimeState.offlineQueueing ||
              _state == ClientRuntimeState.rateLimited) {
            _state = ClientRuntimeState.recording;
            _statusMessage = 'Идёт запись зала ${cfg.displayHallTitle}';
          }
          notifyListeners();
          continue;
        }

        if (res.kind == IngestOutcomeKind.tokenRevoked) {
          await _handleTokenRevoked(
            res.message ?? 'Токен отозван, обновите в админке.',
          );
          break;
        }

        if (res.kind == IngestOutcomeKind.rateLimited) {
          final delay = res.retryAfter ?? const Duration(seconds: 30);
          _retryNotBeforeUtc = DateTime.now().toUtc().add(delay);
          if (_state != ClientRuntimeState.pausedAudioFocus) {
            _state = ClientRuntimeState.rateLimited;
          }
          _statusMessage =
              'Rate-limit (429): пауза доставки ${delay.inSeconds} сек по Retry-After.';
          await _logger.warn(
            'http_429_retry_after',
            'Получен HTTP 429: следующая попытка строго не раньше '
                '${_retryNotBeforeUtc!.toIso8601String()} (+${delay.inSeconds} с).',
          );
          notifyListeners();
          break;
        }

        if (res.kind == IngestOutcomeKind.quarantined ||
            res.kind == IngestOutcomeKind.permanentClientError) {
          await _queue.dropTerminalSegment(
            item,
            reason: 'HTTP ${res.httpStatus} (${res.reason ?? res.kind.name}): ${res.message ?? ''}',
          );
          notifyListeners();
          continue;
        }

        if (res.kind == IngestOutcomeKind.forbidden) {
          _consecutiveNetworkFailures += 1;
          final delay =
              _backoffPolicy.computeNetworkDelay(_consecutiveNetworkFailures);
          _retryNotBeforeUtc = DateTime.now().toUtc().add(delay);
          _statusMessage = res.message ?? 'Зал или источник отключён (403).';
          await _logger.warn(
            'http_403_forbidden',
            'HTTP 403: ${_statusMessage ?? ''}. Повтор через ${delay.inSeconds} с.',
          );
          notifyListeners();
          break;
        }

        // Сетевая ошибка или 5xx: экспоненциальный backoff с джиттером, запись продолжается!
        _consecutiveNetworkFailures += 1;
        final delay =
            _backoffPolicy.computeNetworkDelay(_consecutiveNetworkFailures);
        _retryNotBeforeUtc = DateTime.now().toUtc().add(delay);
        if (_state != ClientRuntimeState.pausedAudioFocus) {
          _state = ClientRuntimeState.offlineQueueing;
        }
        _statusMessage =
            'Нет сети: запись продолжается, в очереди ${_queue.pendingCount} сегм.';
        await _logger.warn(
          'network_backoff',
          'Сбой доставки (${res.message ?? 'network'}): попытка #$_consecutiveNetworkFailures, '
              'пауза ${delay.inSeconds} с, очередь=${_queue.pendingCount}.',
        );
        notifyListeners();
        break;
      }
    } finally {
      _isUploading = false;
    }
  }

  /// Отправляет `heartbeat_only: true` во время пауз записи или если давно не было контакта.
  Future<void> _maybeSendPeriodicHeartbeat() async {
    final cfg = _config;
    if (cfg == null || !cfg.recordingDesired) return;
    if (_state == ClientRuntimeState.tokenRevoked ||
        _state == ClientRuntimeState.stopped) {
      return;
    }
    final nowUtc = DateTime.now().toUtc();
    if (_retryNotBeforeUtc != null && nowUtc.isBefore(_retryNotBeforeUtc!)) {
      return;
    }

    final shouldForceDuringPause = _state == ClientRuntimeState.pausedAudioFocus;
    final lastContact = _lastSuccessfulContactUtc;
    final idleTooLong = lastContact == null ||
        nowUtc.difference(lastContact).inSeconds >= cfg.heartbeatIntervalSec;

    if (shouldForceDuringPause || idleTooLong) {
      await _sendHeartbeatNow(
        stateLabel: shouldForceDuringPause ? 'paused_audio_focus' : 'recording',
      );
    }
  }

  Future<void> _sendHeartbeatNow({required String stateLabel}) async {
    final cfg = _config;
    final token = await _credentialsStore.readHallToken();
    if (cfg == null || token == null) return;

    final res = await _apiClient.sendHeartbeat(
      config: cfg,
      token: token,
      stateLabel: stateLabel,
      pendingQueueCount: _queue.pendingCount,
      extraMeta: _deviceMeta,
    );

    if (res.isSuccess) {
      _lastSuccessfulContactUtc = DateTime.now().toUtc();
      _lastHeartbeatAtIso =
          res.lastSeenAt ?? _lastSuccessfulContactUtc!.toIso8601String();
      await _configStorage.saveLastHeartbeatAt(_lastHeartbeatAtIso!);
      notifyListeners();
    } else if (res.kind == IngestOutcomeKind.tokenRevoked) {
      await _handleTokenRevoked(
        res.message ?? 'Токен отозван, обновите в админке.',
      );
    } else if (res.kind == IngestOutcomeKind.rateLimited) {
      final delay = res.retryAfter ?? const Duration(seconds: 30);
      _retryNotBeforeUtc = DateTime.now().toUtc().add(delay);
      notifyListeners();
    }
  }

  Future<void> _handleTokenRevoked(String reason) async {
    await _logger.error(
      'http_401_token_revoked',
      'Получен HTTP 401 — запись немедленно остановлена: $reason',
    );
    await _haltRecordingInternal(
      targetState: ClientRuntimeState.tokenRevoked,
      statusMessage: 'Токен отозван, обновите в админке',
      clearRecordingDesired: false,
    );
  }

  /// Проверяет PIN-код перед ручной остановкой записи или переходом к настройкам.
  Future<bool> verifyStopPin(String pin) => _credentialsStore.verifyStopPin(pin);

  Future<bool> hasStopPin() => _credentialsStore.hasStopPin();

  /// Остановка записи строго после подтверждения PIN-кода.
  Future<bool> stopRecordingWithPin(String pin) async {
    final valid = await _credentialsStore.verifyStopPin(pin);
    if (!valid) return false;

    await _logger.info(
      'manual_stop_pin_verified',
      'Запись остановлена оператором после подтверждения PIN-кода.',
    );
    await _haltRecordingInternal(
      targetState: ClientRuntimeState.stopped,
      statusMessage: 'Запись остановлена вручную.',
      clearRecordingDesired: true,
    );
    return true;
  }

  Future<void> _haltRecordingInternal({
    required ClientRuntimeState targetState,
    required String statusMessage,
    required bool clearRecordingDesired,
  }) async {
    if (_isStoppingService) return;
    _isStoppingService = true;
    _pendingAutoResume = false;
    _missingPermissionReason = null;
    _state = targetState;
    _statusMessage = statusMessage;

    try {
      _segmentCutTimer?.cancel();
      _uploaderTimer?.cancel();
      _heartbeatTimer?.cancel();
      await _interruptionSub?.cancel();
      _interruptionSub = null;

      if (clearRecordingDesired && _config != null) {
        _config = _config!.copyWith(recordingDesired: false);
        await _configStorage.saveConfig(_config!);
      }

      notifyListeners();

      await _finalizeActiveSegment(startNextAfter: false);

      _consecutiveNetworkFailures = 0;
      _retryNotBeforeUtc = null;

      await WakelockPlus.disable();
      if (await FlutterForegroundTask.isRunningService) {
        final stopResult = await FlutterForegroundTask.stopService();
        if (stopResult is ServiceRequestFailure) {
          await _logger.warn(
            'fgs_stop_failed',
            'Ошибка остановки Foreground Service: ${stopResult.error}',
          );
        }
      }
    } finally {
      _isStoppingService = false;
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _segmentCutTimer?.cancel();
    _uploaderTimer?.cancel();
    _heartbeatTimer?.cancel();
    _interruptionSub?.cancel();
    _connectivitySub?.cancel();
    FlutterForegroundTask.removeTaskDataCallback(_onForegroundTaskMessage);
    _apiClient.close();
    unawaited(_recorder.dispose());
    super.dispose();
  }
}
