import 'dart:async';
import 'dart:io';

import 'package:audio_session/audio_session.dart';
import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:device_info_plus/device_info_plus.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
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
import 'vad_segmenter.dart';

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
  final VadHourlyStats vadHourlyStats;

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
    this.vadHourlyStats = const VadHourlyStats(),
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
  static const String bootChannelName = 'ru.fashionlook.hallclient/boot';
  static const MethodChannel _bootChannel = MethodChannel(bootChannelName);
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
  final AdaptiveVadSegmenter _vadSegmenter = AdaptiveVadSegmenter();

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
  StreamSubscription<Uint8List>? _pcmStreamSub;
  Timer? _streamRestartTimer;
  Timer? _vadUiTimer;
  Timer? _uploaderTimer;
  Timer? _heartbeatTimer;
  StreamSubscription<AudioInterruptionEvent>? _interruptionSub;
  StreamSubscription<List<ConnectivityResult>>? _connectivitySub;

  Completer<void>? _finalizeInFlight;
  Future<void> _enqueueChain = Future<void>.value();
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
        vadHourlyStats: _vadSegmenter.hourlyTracker.snapshot(),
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
    await _logger.loadRecentFromFile();
    await _configStorage.saveLogFilePath(logFile.path);
    _config = await _configStorage.loadConfig();
    if (_config != null) {
      _vadSegmenter.updateConfig(_config!.vadConfig);
      // Синхронизируем явные флаги состояния для нативного BootCompletedReceiver.kt
      await _configStorage.saveConfig(_config!);
    }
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
    _bindBootChannel();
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

  void _bindBootChannel() {
    _bootChannel.setMethodCallHandler((MethodCall call) async {
      if (call.method == 'onBootResumeRequested') {
        final args = call.arguments;
        final oneTap = args is Map && args['oneTap'] == true;
        unawaited(handleBootNotificationResume(oneTap: oneTap));
      }
    });
  }

  Future<bool> _consumeLaunchedFromBoot() async {
    try {
      final launched = await _bootChannel.invokeMethod<bool>('consumeBootLaunch');
      return launched ?? false;
    } catch (_) {
      return false;
    }
  }

  /// Вызывается из `HallRecorderApp`, когда Activity гарантированно в foreground (`TOP`).
  Future<void> resumeIfPendingInForeground() async {
    if (!_initialized || !_pendingAutoResume || _isStarting || _isStoppingService) {
      return;
    }
    _pendingAutoResume = false;
    final cfg = _config;
    if (cfg == null || !cfg.isConfigured || !cfg.recordingDesired) return;

    final fromBoot = await _consumeLaunchedFromBoot();
    await _logger.info(
      'app_boot_autoresume',
      'Автовосстановление записи зала "${cfg.displayHallTitle}" в foreground '
          '(fromBoot=$fromBoot, очередь=${_queue.pendingCount}).',
    );
    await startRecordingLoop(verifyFirst: false, fromBootAutoResume: fromBoot);
  }

  /// Обрабатывает нажатие на high-priority уведомление «запустить в одно касание»,
  /// когда `MainActivity` уже находится в памяти (`singleTop` -> `onNewIntent`).
  Future<void> handleBootNotificationResume({bool oneTap = true}) async {
    if (!_initialized || _isStarting || _isStoppingService) return;
    final cfg = _config;
    if (cfg == null || !cfg.isConfigured || !cfg.recordingDesired) {
      await _logger.info(
        'boot_resume_ignored_stopped',
        'Запрос возобновления после перезагрузки проигнорирован: запись остановлена вручную или источник не настроен.',
      );
      return;
    }
    if (_state == ClientRuntimeState.recording ||
        _state == ClientRuntimeState.offlineQueueing ||
        _state == ClientRuntimeState.rateLimited) {
      return;
    }

    await _logger.info(
      'boot_one_tap_resume',
      'Возобновление записи зала "${cfg.displayHallTitle}" по уведомлению после перезагрузки '
          '(oneTap=$oneTap, очередь=${_queue.pendingCount}).',
    );
    await startRecordingLoop(verifyFirst: false, fromBootAutoResume: !oneTap);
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

    final resolvedVad = result.vadConfig ??
        _config?.vadConfig ??
        const VadConfig();
    final resolvedDialogueWindow = result.dialogueWindowConfig ??
        _config?.dialogueWindowConfig ??
        const DialogueWindowConfig();
    final syncedAtIso =
        (result.vadConfig != null || result.dialogueWindowConfig != null)
            ? DateTime.now().toUtc().toIso8601String()
            : _config?.serverSettingsSyncedAtIso;
    final initialClockOffsetMs =
        result.estimatedClockOffsetMs ?? _config?.serverClockOffsetMs ?? 0;
    final initialClockSyncAtIso = result.estimatedClockOffsetMs != null
        ? DateTime.now().toUtc().toIso8601String()
        : _config?.lastClockSyncAtIso;

    final newConfig = HallClientConfig(
      serverBaseUrl: serverBaseUrl.trim().replaceAll(RegExp(r'/+$'), ''),
      hallId: result.hallId!,
      hallName: result.hallName ?? result.hallId!,
      sourceId: normalizedSourceId,
      sourceName:
          sourceName.trim().isNotEmpty ? sourceName.trim() : normalizedSourceId,
      segmentSeconds: result.segmentSeconds ??
          resolvedVad.maxSegmentSec,
      heartbeatIntervalSec: result.recommendedHeartbeatSec ??
          HallClientConfig.defaultHeartbeatIntervalSec,
      heartbeatTimeoutMinutes: result.heartbeatTimeoutMinutes ??
          HallClientConfig.defaultHeartbeatTimeoutMinutes,
      maxSegmentMb: result.maxSegmentMb ?? HallClientConfig.defaultMaxSegmentMb,
      maxQueueSegments: HallClientConfig.defaultMaxQueueSegments,
      keepScreenOn: keepScreenOn,
      autoStartOnBoot: autoStartOnBoot,
      recordingDesired: true,
      vadConfig: resolvedVad,
      dialogueWindowConfig: resolvedDialogueWindow,
      serverSettingsSyncedAtIso: syncedAtIso,
      serverClockOffsetMs: initialClockOffsetMs,
      lastClockSyncAtIso: initialClockSyncAtIso,
    );

    _config = newConfig;
    _vadSegmenter.updateConfig(resolvedVad);
    await _configStorage.saveConfig(newConfig);
    await _logger.info(
      'config_verified',
      'Токен подтверждён: зал "${newConfig.displayHallTitle}" (${newConfig.hallId}), '
          'источник "${newConfig.sourceId}", статус=${result.sourceStatus}, '
          'VAD=${resolvedVad.enabled ? 'вкл' : 'выкл'} '
          '(пауза=${resolvedVad.silenceStopSec}с, пре-ролл=${resolvedVad.preRollMs}мс), '
          'offset=$initialClockOffsetMsмс.',
    );
    notifyListeners();
    return result;
  }

  /// Запуск круглосуточной записи, foreground-сервиса, аудиофокуса, досылки и heartbeat.
  Future<void> startRecordingLoop({
    bool verifyFirst = true,
    bool fromBootAutoResume = false,
  }) async {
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
        if (check.valid &&
            (check.vadConfig != null || check.dialogueWindowConfig != null)) {
          await _applyServerHallSettingsIfChanged(
            nextVad: check.vadConfig,
            nextDialogueWindow: check.dialogueWindowConfig,
          );
        }
        if (check.valid && check.estimatedClockOffsetMs != null) {
          await _applyServerClockOffsetIfAvailable(check.estimatedClockOffsetMs);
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
        if (fromBootAutoResume) {
          final failures = await _configStorage.incrementBootFgsFailureCount();
          await _logger.warn(
            'boot_fgs_failure_recorded',
            'Сбой старта microphone-FGS после перезагрузки (попытка #$failures): '
                '${serviceResult.error}',
          );
        }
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

      await _configStorage.resetBootFgsFailureCount();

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
    final text = cfg.vadConfig.enabled
        ? 'Источник: ${cfg.sourceId} • VAD (до ${cfg.vadConfig.maxSegmentSec} с)'
        : 'Источник: ${cfg.sourceId} • Сегменты по ${cfg.segmentSeconds} с';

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
      _streamRestartTimer?.cancel();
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

    _vadUiTimer?.cancel();
    _vadUiTimer = Timer.periodic(
      const Duration(seconds: 2),
      (_) {
        if (_isRecordingActive) {
          notifyListeners();
        }
      },
    );

    final hbSec = _config?.heartbeatIntervalSec ??
        HallClientConfig.defaultHeartbeatIntervalSec;
    _heartbeatTimer?.cancel();
    _heartbeatTimer = Timer.periodic(
      Duration(seconds: hbSec.clamp(30, 300)),
      (_) => unawaited(_maybeSendPeriodicHeartbeat()),
    );
  }

  Future<void> _applyServerHallSettingsIfChanged({
    VadConfig? nextVad,
    DialogueWindowConfig? nextDialogueWindow,
  }) async {
    final cfg = _config;
    if (cfg == null) return;
    if (nextVad == null && nextDialogueWindow == null) return;

    final effectiveVad = nextVad ?? cfg.vadConfig;
    final effectiveWindow = nextDialogueWindow ?? cfg.dialogueWindowConfig;
    final vadChanged = nextVad != null && nextVad != cfg.vadConfig;
    final windowChanged =
        nextDialogueWindow != null && nextDialogueWindow != cfg.dialogueWindowConfig;
    final firstServerSync = cfg.serverSettingsSyncedAtIso == null;

    if (!vadChanged && !windowChanged && !firstServerSync) return;

    if (vadChanged) {
      _vadSegmenter.updateConfig(effectiveVad);
    }

    final syncedAtIso = DateTime.now().toUtc().toIso8601String();
    final updated = cfg.copyWith(
      vadConfig: effectiveVad,
      dialogueWindowConfig: effectiveWindow,
      serverSettingsSyncedAtIso: syncedAtIso,
      segmentSeconds: effectiveVad.maxSegmentSec,
    );
    _config = updated;
    await _configStorage.saveConfig(updated);

    if (vadChanged || windowChanged) {
      await _logger.info(
        'vad_config_synced',
        'Обновлены настройки с сервера: VAD=${effectiveVad.enabled ? 'вкл' : 'выкл'} '
            '(minRms=${effectiveVad.minRms}, margin=${effectiveVad.adaptiveMarginDb} dB, '
            'pause=${effectiveVad.silenceStopSec} с, preRoll=${effectiveVad.preRollMs} мс, '
            'minSeg=${effectiveVad.minSegmentSec} с, maxSeg=${effectiveVad.maxSegmentSec} с), '
            'окно=${effectiveWindow.enabled ? 'вкл' : 'выкл'} '
            '(gap=${effectiveWindow.gapSplitSec} с, minWin=${effectiveWindow.minWindowSec} с, '
            'maxWin=${effectiveWindow.maxWindowMin} мин).',
      );
    }
    notifyListeners();
  }

  Future<void> _applyServerClockOffsetIfAvailable(int? measuredOffsetMs) async {
    final cfg = _config;
    if (measuredOffsetMs == null || cfg == null) return;

    final prevOffset = cfg.serverClockOffsetMs;
    final isFirstSync = cfg.lastClockSyncAtIso == null;
    final deltaMs = (measuredOffsetMs - prevOffset).abs();

    // При первой синхронизации или резком сдвиге часов (>= 2 с) принимаем новое значение сразу,
    // иначе мягко сглаживаем сетевой джиттер через EMA (0.3 / 0.7).
    final nextOffset = (isFirstSync || deltaMs >= 2000)
        ? measuredOffsetMs
        : ((prevOffset * 0.7) + (measuredOffsetMs * 0.3)).round();

    final nowIso = DateTime.now().toUtc().toIso8601String();
    final updated = cfg.copyWith(
      serverClockOffsetMs: nextOffset,
      lastClockSyncAtIso: nowIso,
    );
    _config = updated;

    if (isFirstSync || (nextOffset - prevOffset).abs() >= 250) {
      await _configStorage.saveConfig(updated);
    }
    if ((isFirstSync && nextOffset.abs() >= 1000) || deltaMs >= 2000) {
      await _logger.info(
        'clock_offset_synced',
        'Синхронизировано смещение часов с сервером: $nextOffsetмс '
            '(было $prevOffsetмс, измерено $measuredOffsetMsмс).',
      );
    }
  }

  Future<void> _enqueueVadSegmentSerialized(CompletedVadSegment segment) {
    _enqueueChain = _enqueueChain.then((_) async {
      final cfg = _config;
      if (cfg == null) return;
      if (segment.wavBytes.length <= 44) return;

      final offsetMs = cfg.serverClockOffsetMs;
      final adjustedStartedAtUtc =
          segment.startedAtUtc.add(Duration(milliseconds: offsetMs));

      final meta = <String, String>{
        ..._deviceMeta,
        'vad_enabled': _vadSegmenter.config.enabled ? 'true' : 'false',
        'vad_speech_sec': segment.speechDurationSec.toStringAsFixed(2),
        'vad_peak_rms': segment.peakRms.toStringAsFixed(4),
        'vad_noise_floor_rms': segment.noiseFloorRms.toStringAsFixed(4),
        'clock_offset_ms': offsetMs.toString(),
        'clock_synced': cfg.lastClockSyncAtIso != null ? 'true' : 'false',
        if (segment.closedByMaxDuration) 'vad_close_reason': 'max_duration',
        if (!segment.closedByMaxDuration) 'vad_close_reason': 'silence_pause',
      };

      final manifest = SegmentContractHelper.buildManifestForWav(
        hallId: cfg.hallId,
        sourceId: cfg.sourceId,
        startedAt: adjustedStartedAtUtc,
        wavBytes: segment.wavBytes,
        measuredDurationSec: segment.durationSec,
        sourceKind: HallClientConfig.canonicalSourceKind,
        clientMeta: meta,
      );

      await _queue.enqueueWavBytes(
        wavBytes: segment.wavBytes,
        manifest: manifest,
      );
      notifyListeners();
      unawaited(_drainQueueOnce());
    }).catchError((Object e) async {
      await _logger.error(
        'vad_enqueue_error',
        'Ошибка постановки речевого сегмента в офлайн-очередь: $e',
      );
    });
    return _enqueueChain;
  }

  /// Запускает непрерывный PCM16 16kHz mono поток и подаёт кадры в `AdaptiveVadSegmenter`.
  /// Чистая тишина не создаёт файлы и не попадает в `OfflineSegmentQueue`.
  Future<void> _startNextSegment() async {
    final cfg = _config;
    if (cfg == null || !cfg.recordingDesired) return;
    if (_state == ClientRuntimeState.tokenRevoked ||
        _state == ClientRuntimeState.stopped ||
        _state == ClientRuntimeState.pausedAudioFocus) {
      return;
    }
    if (_isRecordingActive) return;

    try {
      final hasPerm = await _recorder.hasPermission();
      if (!hasPerm) {
        await _logger.error(
          'mic_permission_missing',
          'Нет разрешения на запись с микрофона.',
        );
        return;
      }

      _vadSegmenter.updateConfig(cfg.vadConfig);
      _vadSegmenter.resetSessionBuffers();
      _streamRestartTimer?.cancel();

      final stream = await _recorder.startStream(
        const RecordConfig(
          encoder: AudioEncoder.pcm16bits,
          sampleRate: HallClientConfig.targetSampleRate,
          numChannels: HallClientConfig.targetChannels,
          autoGain: false,
          echoCancel: false,
          noiseSuppress: false,
        ),
      );

      _currentSegmentStartedAtUtc = DateTime.now().toUtc();
      _isRecordingActive = true;
      notifyListeners();

      await _pcmStreamSub?.cancel();
      _pcmStreamSub = stream.listen(
        (Uint8List chunk) {
          final nowUtc = DateTime.now().toUtc();
          final completed = _vadSegmenter.addPcmChunk(
            chunk,
            chunkEndedAtUtc: nowUtc,
          );
          for (final seg in completed) {
            unawaited(_enqueueVadSegmentSerialized(seg));
          }
        },
        onError: (Object error) {
          unawaited(_handlePcmStreamInterrupted('Ошибка PCM-потока: $error'));
        },
        onDone: () {
          if (_isRecordingActive && !_isStoppingOrCutting) {
            unawaited(
              _handlePcmStreamInterrupted('PCM-поток микрофона завершился неожиданно.'),
            );
          }
        },
        cancelOnError: false,
      );
    } catch (e) {
      _isRecordingActive = false;
      await _logger.error(
        'segment_start_error',
        'Ошибка запуска PCM-потока VAD: $e. Повтор через 5 сек.',
      );
      _streamRestartTimer?.cancel();
      _streamRestartTimer = Timer(
        const Duration(seconds: 5),
        () => unawaited(_startNextSegment()),
      );
    }
  }

  Future<void> _handlePcmStreamInterrupted(String reason) async {
    if (_isStoppingOrCutting) return;
    await _logger.warn('pcm_stream_interrupted', reason);
    await _finalizeActiveSegment(startNextAfter: false);

    if (_config?.recordingDesired == true &&
        _state != ClientRuntimeState.tokenRevoked &&
        _state != ClientRuntimeState.pausedAudioFocus &&
        _state != ClientRuntimeState.stopped) {
      _streamRestartTimer?.cancel();
      _streamRestartTimer = Timer(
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
    _streamRestartTimer?.cancel();

    _currentSegmentStartedAtUtc = null;
    _isRecordingActive = false;

    try {
      await _pcmStreamSub?.cancel();
      _pcmStreamSub = null;

      if (await _recorder.isRecording()) {
        await _recorder.stop();
      }

      // Сбрасываем активную речь (если она шла). При тишине flush() возвращает null — пустой файл НЕ создаётся.
      final finalSegment = _vadSegmenter.flush(nowUtc: DateTime.now().toUtc());
      if (finalSegment != null) {
        await _enqueueVadSegmentSerialized(finalSegment);
      } else {
        await _enqueueChain;
      }
      notifyListeners();
    } catch (e) {
      await _logger.error(
        'segment_finalize_error',
        'Ошибка финализации VAD-сегмента: $e',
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
          if (res.estimatedClockOffsetMs != null) {
            await _applyServerClockOffsetIfAvailable(res.estimatedClockOffsetMs);
          }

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

    final hourly = _vadSegmenter.hourlyTracker.snapshot();
    final meta = <String, String>{
      ..._deviceMeta,
      'schema_version': '1.0',
      'clock_offset_ms': cfg.serverClockOffsetMs.toString(),
      'clock_synced': cfg.lastClockSyncAtIso != null ? 'true' : 'false',
      'vad_enabled': cfg.vadConfig.enabled ? 'true' : 'false',
      'vad_speech_pct_1h': hourly.speechPercent.toString(),
    };

    final res = await _apiClient.sendHeartbeat(
      config: cfg,
      token: token,
      stateLabel: stateLabel,
      pendingQueueCount: _queue.pendingCount,
      extraMeta: meta,
    );

    if (res.isSuccess) {
      _lastSuccessfulContactUtc = DateTime.now().toUtc();
      _lastHeartbeatAtIso =
          res.lastSeenAt ?? _lastSuccessfulContactUtc!.toIso8601String();
      await _configStorage.saveLastHeartbeatAt(_lastHeartbeatAtIso!);
      if (res.vadConfig != null || res.dialogueWindowConfig != null) {
        await _applyServerHallSettingsIfChanged(
          nextVad: res.vadConfig,
          nextDialogueWindow: res.dialogueWindowConfig,
        );
      }
      if (res.estimatedClockOffsetMs != null) {
        await _applyServerClockOffsetIfAvailable(res.estimatedClockOffsetMs);
      }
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
      _streamRestartTimer?.cancel();
      _vadUiTimer?.cancel();
      _uploaderTimer?.cancel();
      _heartbeatTimer?.cancel();
      await _interruptionSub?.cancel();
      _interruptionSub = null;

      if (clearRecordingDesired && _config != null) {
        _config = _config!.copyWith(recordingDesired: false);
        await _configStorage.saveConfig(_config!);
        await _configStorage.resetBootFgsFailureCount();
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
    _streamRestartTimer?.cancel();
    _vadUiTimer?.cancel();
    _uploaderTimer?.cancel();
    _heartbeatTimer?.cancel();
    _pcmStreamSub?.cancel();
    _interruptionSub?.cancel();
    _connectivitySub?.cancel();
    _bootChannel.setMethodCallHandler(null);
    FlutterForegroundTask.removeTaskDataCallback(_onForegroundTaskMessage);
    _apiClient.close();
    unawaited(_recorder.dispose());
    super.dispose();
  }
}
