import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:hall_recorder_client/models/client_config.dart';
import 'package:hall_recorder_client/services/config_storage.dart';
import 'package:hall_recorder_client/services/event_logger.dart';
import 'package:hall_recorder_client/services/hall_foreground_service.dart';
import 'package:path/path.dart' as p;
import 'package:shared_preferences/shared_preferences.dart';

Directory _resolvePackageRoot() {
  var dir = Directory.current.absolute;
  for (var i = 0; i < 6; i++) {
    if (File(p.join(dir.path, 'pubspec.yaml')).existsSync() &&
        Directory(p.join(dir.path, 'android')).existsSync()) {
      return dir;
    }
    final nested = Directory(p.join(dir.path, 'mobile', 'hall_client'));
    if (File(p.join(nested.path, 'pubspec.yaml')).existsSync()) {
      return nested;
    }
    final parent = dir.parent;
    if (parent.path == dir.path) break;
    dir = parent;
  }
  throw StateError(
    'Unable to locate mobile/hall_client package root from ${Directory.current.path}',
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  final root = _resolvePackageRoot();
  final bootReceiverFile = File(
    p.join(
      root.path,
      'android',
      'app',
      'src',
      'main',
      'kotlin',
      'ru',
      'fashionlook',
      'hallclient',
      'BootCompletedReceiver.kt',
    ),
  );
  final mainActivityFile = File(
    p.join(
      root.path,
      'android',
      'app',
      'src',
      'main',
      'kotlin',
      'ru',
      'fashionlook',
      'hallclient',
      'MainActivity.kt',
    ),
  );
  final fgsDartFile = File(
    p.join(root.path, 'lib', 'services', 'hall_foreground_service.dart'),
  );
  final readmeFile = File(p.join(root.path, 'README.md'));

  group('Boot auto-resume persistence & state contract', () {
    test('persists boot flags for active recording and clears them on manual stop', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = HallConfigStorage();

      const activeConfig = HallClientConfig(
        serverBaseUrl: 'https://hall.example.com',
        hallId: 'hall_main',
        hallName: 'Зал Центральный',
        sourceId: 'desk_1',
        sourceName: 'Стойка 1',
        autoStartOnBoot: true,
        recordingDesired: true,
      );

      await storage.saveConfig(activeConfig);
      final prefs = await SharedPreferences.getInstance();

      expect(prefs.getBool(HallConfigStorage.keyRecordingDesired), isTrue);
      expect(prefs.getBool(HallConfigStorage.keySourceConfigured), isTrue);
      expect(prefs.getBool(HallConfigStorage.keyAutoStartFlag), isTrue);
      expect(
        prefs.getString(HallConfigStorage.keyHallDisplayTitle),
        equals('Зал Центральный'),
      );

      // Штатная остановка по PIN снимает recordingDesired -> после ребута запись не стартует
      await storage.saveConfig(activeConfig.copyWith(recordingDesired: false));
      expect(prefs.getBool(HallConfigStorage.keyRecordingDesired), isFalse);
      expect(prefs.getBool(HallConfigStorage.keyAutoStartFlag), isFalse);
      expect(prefs.getBool(HallConfigStorage.keySourceConfigured), isTrue);
    });

    test('tracks and resets post-boot FGS failure counter for crash-loop guard', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = HallConfigStorage();

      expect(await storage.loadBootFgsFailureCount(), equals(0));
      expect(await storage.incrementBootFgsFailureCount(), equals(1));
      expect(await storage.incrementBootFgsFailureCount(), equals(2));
      expect(await storage.loadBootFgsFailureCount(), equals(2));

      await storage.resetBootFgsFailureCount();
      expect(await storage.loadBootFgsFailureCount(), equals(0));

      await storage.saveLogFilePath('/data/user/0/ru.fashionlook.hallclient/files/logs/hall_client.log');
      final prefs = await SharedPreferences.getInstance();
      expect(
        prefs.getString(HallConfigStorage.keyLogFilePath),
        endsWith('hall_client.log'),
      );
    });

    test('HallEventLogger hydrates native boot logs from disk and masks secrets', () async {
      final tempDir = await Directory.systemTemp.createTemp('hall_boot_log_test_');
      addTearDown(() async {
        if (await tempDir.exists()) {
          await tempDir.delete(recursive: true);
        }
      });

      final logFile = File(p.join(tempDir.path, 'logs', 'hall_client.log'));
      await logFile.parent.create(recursive: true);
      await logFile.writeAsString(
        '[2026-12-23T08:00:01.000Z] [INFO] [boot_fallback_one_tap_notification] Android 15 policy fallback\n'
        '[2026-12-23T08:00:02.000Z] [WARN] [boot_diag] accidental htok_secretvalue123456\n',
      );

      final logger = HallEventLogger(logFile: logFile);
      await logger.loadRecentFromFile();

      expect(logger.recentEntries.length, equals(2));
      expect(
        logger.recentEntries.first,
        contains('[boot_fallback_one_tap_notification]'),
      );
      expect(logger.recentEntries.last, contains('htok_[REDACTED]'));
      expect(logger.recentEntries.last, isNot(contains('secretvalue123456')));
    });
  });

  group('Android BootCompletedReceiver & MainActivity resume contract', () {
    test('BootCompletedReceiver checks saved state, permissions, crash guard, and logs to hall_client.log', () {
      final bootKotlin = bootReceiverFile.readAsStringSync();

      // Проверка сохранённых флагов состояния и ручной остановки
      expect(bootKotlin, contains('flutter.hall_client_recording_desired_v1'));
      expect(bootKotlin, contains('flutter.hall_client_source_configured_v1'));
      expect(bootKotlin, contains('flutter.hall_client_auto_start_boot_v1'));
      expect(bootKotlin, contains('flutter.hall_client_boot_fgs_failures_v1'));
      expect(bootKotlin, contains('boot_skipped_manual_stop'));
      expect(bootKotlin, contains('boot_skipped_unconfigured'));

      // Обязательная проверка POST_NOTIFICATIONS (Android 13+) и RECORD_AUDIO до попытки старта
      expect(bootKotlin, contains('Build.VERSION_CODES.TIRAMISU'));
      expect(bootKotlin, contains('Manifest.permission.POST_NOTIFICATIONS'));
      expect(bootKotlin, contains('Manifest.permission.RECORD_AUDIO'));
      expect(bootKotlin, contains('boot_notification_permission_missing'));
      expect(bootKotlin, contains('boot_mic_permission_missing'));
      expect(
        bootKotlin.indexOf('Manifest.permission.RECORD_AUDIO'),
        lessThan(bootKotlin.indexOf('context.startActivity(launchIntent)')),
      );

      // Уведомление об отсутствии разрешения с кнопкой перехода в системные настройки
      expect(bootKotlin, contains('Settings.ACTION_APPLICATION_DETAILS_SETTINGS'));
      expect(bootKotlin, contains('Открыть настройки'));

      // Защита от краш-лупа, честный fallback для Android 14/15 и единый лог-контур
      expect(bootKotlin, contains('MAX_BOOT_FGS_FAILURES'));
      expect(bootKotlin, contains('boot_crash_guard_fallback'));
      expect(bootKotlin, contains('boot_activity_launch'));
      expect(bootKotlin, contains('boot_fallback_one_tap_notification'));
      expect(bootKotlin, contains('hall_client.log'));
      expect(bootKotlin, isNot(contains('startForegroundService')));
      expect(bootKotlin, isNot(contains('ForegroundService')));
      expect(bootKotlin, isNot(contains('catch (')));
    });

    test('MainActivity and HallRecorderController wire warm one-tap boot resume and failure tracking', () {
      final activityKotlin = mainActivityFile.readAsStringSync();
      final fgsSource = fgsDartFile.readAsStringSync();

      expect(
        activityKotlin,
        contains('"${HallRecorderController.bootChannelName}"'),
      );
      expect(activityKotlin, contains('override fun onNewIntent('));
      expect(activityKotlin, contains('onBootResumeRequested'));
      expect(activityKotlin, contains('consumeBootLaunch'));
      expect(activityKotlin, contains('BOOT_NOTIFICATION_ID'));
      expect(activityKotlin, contains('BOOT_PERMISSION_NOTIFICATION_ID'));

      expect(fgsSource, contains('await _logger.loadRecentFromFile();'));
      expect(fgsSource, contains('await _configStorage.saveLogFilePath(logFile.path);'));
      expect(fgsSource, contains('handleBootNotificationResume'));
      expect(fgsSource, contains('incrementBootFgsFailureCount()'));
      expect(fgsSource, contains('resetBootFgsFailureCount()'));
      expect(fgsSource, contains('boot_fgs_failure_recorded'));
    });

    test('README honestly documents Android 13, 14, and 15 boot auto-resume matrix', () {
      final readme = readmeFile.readAsStringSync();

      expect(readme, contains('Android 13'));
      expect(readme, contains('Android 14'));
      expect(readme, contains('Android 15'));
      expect(readme, contains('SYSTEM_ALERT_WINDOW'));
      expect(readme, contains('POST_NOTIFICATIONS'));
      expect(readme, contains('RECORD_AUDIO'));
      expect(readme, contains('boot_skipped_manual_stop'));
    });
  });
}
