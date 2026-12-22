import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:hall_recorder_client/models/client_config.dart';
import 'package:hall_recorder_client/services/hall_foreground_service.dart';
import 'package:path/path.dart' as p;

/// Находит корень Flutter-пакета `mobile/hall_client` независимо от CWD запуска `flutter test`.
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
  final root = _resolvePackageRoot();
  final androidResDir = p.join(
    root.path,
    'android',
    'app',
    'src',
    'main',
    'res',
  );
  final manifestFile = File(
    p.join(root.path, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
  );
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
  final fgsDartFile = File(
    p.join(root.path, 'lib', 'services', 'hall_foreground_service.dart'),
  );
  final mainDartFile = File(p.join(root.path, 'lib', 'main.dart'));

  group('Android FGS notification icon & crash-loop prevention contract', () {
    test('declares valid app icon and FGS notification icon resources', () {
      final manifest = manifestFile.readAsStringSync();

      // Причина #1 (no icon): manifest должен задавать и android:icon, и meta-data иконки уведомления.
      expect(manifest, contains('android:icon="@mipmap/ic_launcher"'));
      expect(
        manifest,
        contains(
          'android:name="${HallRecorderController.notificationIconMetaDataName}"',
        ),
      );
      expect(manifest, contains('android:resource="@drawable/ic_stat_hall_mic"'));

      final statIcon = File(p.join(androidResDir, 'drawable', 'ic_stat_hall_mic.xml'));
      final launcherBg = File(p.join(androidResDir, 'drawable', 'ic_launcher_bg.xml'));
      final launcherFg = File(p.join(androidResDir, 'drawable', 'ic_launcher_fg.xml'));
      final adaptiveLauncher = File(
        p.join(androidResDir, 'mipmap-anydpi-v26', 'ic_launcher.xml'),
      );
      final keepXml = File(p.join(androidResDir, 'raw', 'keep.xml'));

      expect(statIcon.existsSync(), isTrue);
      expect(launcherBg.existsSync(), isTrue);
      expect(launcherFg.existsSync(), isTrue);
      expect(adaptiveLauncher.existsSync(), isTrue);
      expect(keepXml.existsSync(), isTrue);

      expect(statIcon.readAsStringSync(), contains('<vector'));
      expect(adaptiveLauncher.readAsStringSync(), contains('<adaptive-icon'));
      expect(keepXml.readAsStringSync(), contains('@drawable/ic_stat_hall_mic'));
      expect(keepXml.readAsStringSync(), contains('@mipmap/ic_launcher'));
    });

    test('removes plugin background restart/boot receivers that crash Android 14+ microphone FGS', () {
      final manifest = manifestFile.readAsStringSync();

      expect(
        manifest,
        contains('com.pravera.flutter_foreground_task.service.BootReceiver'),
      );
      expect(
        manifest,
        contains('com.pravera.flutter_foreground_task.service.RestartReceiver'),
      );
      expect(
        RegExp(r'tools:node="remove"').allMatches(manifest).length,
        greaterThanOrEqualTo(2),
      );
    });

    test('BootCompletedReceiver never starts FGS from BroadcastReceiver and never masks exceptions', () {
      final bootKotlin = bootReceiverFile.readAsStringSync();

      expect(bootKotlin, isNot(contains('startForegroundService')));
      expect(bootKotlin, isNot(contains('ForegroundService')));
      expect(bootKotlin, isNot(contains('catch (')));
      expect(bootKotlin, contains('R.drawable.ic_stat_hall_mic'));
      expect(bootKotlin, contains('Settings.canDrawOverlays'));
    });

    test('declares foregroundServiceType="microphone" and all permissions covering startForeground', () {
      final manifest = manifestFile.readAsStringSync();

      expect(
        manifest,
        contains('<uses-permission android:name="android.permission.RECORD_AUDIO" />'),
      );
      expect(
        manifest,
        contains('<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />'),
      );
      expect(
        manifest,
        contains('<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />'),
      );
      expect(
        manifest,
        contains('<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />'),
      );
      expect(
        manifest,
        contains('android:name="com.pravera.flutter_foreground_task.service.ForegroundService"'),
      );
      expect(
        manifest,
        contains('android:foregroundServiceType="microphone"'),
      );
    });

    test('Dart FGS config disables background auto-restart, enforces POST_NOTIFICATIONS, and passes explicit icon & microphone type', () {
      final fgsSource = fgsDartFile.readAsStringSync();
      final mainSource = mainDartFile.readAsStringSync();
      final setupSource = File(
        p.join(root.path, 'lib', 'ui', 'setup_screen.dart'),
      ).readAsStringSync();
      final statusSource = File(
        p.join(root.path, 'lib', 'ui', 'status_screen.dart'),
      ).readAsStringSync();

      expect(fgsSource, contains('autoRunOnBoot: false'));
      expect(fgsSource, contains('autoRunOnMyPackageReplaced: false'));
      expect(fgsSource, contains('allowAutoRestart: false'));
      expect(
        fgsSource,
        contains('serviceTypes: const [ForegroundServiceTypes.microphone]'),
      );
      expect(fgsSource, contains('notificationIcon: _notificationIcon'));
      expect(fgsSource, contains('onDestroy(DateTime timestamp, bool isTimeout)'));
      expect(fgsSource, contains('if (serviceResult is ServiceRequestFailure)'));

      // Android 13+: проверка и запрос POST_NOTIFICATIONS строго до старта FGS
      expect(
        fgsSource,
        contains('FlutterForegroundTask.checkNotificationPermission()'),
      );
      expect(
        fgsSource,
        contains('FlutterForegroundTask.requestNotificationPermission()'),
      );
      expect(
        fgsSource.indexOf('checkNotificationPermission()'),
        lessThan(fgsSource.indexOf('_startForegroundNotification(updatedCfg)')),
      );
      expect(setupSource, contains('final notif = await Permission.notification.request();'));
      expect(setupSource, contains('if (!notif.isGranted)'));
      expect(statusSource, contains('final notif = await Permission.notification.request();'));
      expect(statusSource, contains('if (!notif.isGranted)'));

      // Автозапуск записи перенесён из main() в активный foreground (AppLifecycleState.resumed)
      expect(mainSource, contains('WidgetsBindingObserver'));
      expect(mainSource, contains('AppLifecycleState.resumed'));
      expect(mainSource, contains('resumeIfPendingInForeground()'));
    });

    test('exposes missingPermissionReason in HallClientStatusSnapshot and blocks FGS on denial', () {
      final fgsSource = fgsDartFile.readAsStringSync();
      expect(fgsSource, contains('Future<void> reportPermissionBlocked('));
      expect(fgsSource, contains('_state = ClientRuntimeState.stopped;'));

      const blockedSnapshot = HallClientStatusSnapshot(
        state: ClientRuntimeState.stopped,
        config: null,
        sentSegmentsCount: 0,
        pendingQueueCount: 0,
        maxQueueSegments: 500,
        pendingQueueBytes: 0,
        overflowEvictionsCount: 0,
        currentSegmentStartedAtUtc: null,
        lastHeartbeatAtIso: null,
        nextRetryAtUtc: null,
        statusMessage: 'Запись не идёт: запрещены уведомления (POST_NOTIFICATIONS).',
        missingPermissionReason:
            'Нет разрешения на уведомления (POST_NOTIFICATIONS, Android 13+).',
        recentLogs: [],
      );

      expect(blockedSnapshot.state.name, equals('stopped'));
      expect(blockedSnapshot.missingPermissionReason, contains('POST_NOTIFICATIONS'));
      expect(blockedSnapshot.statusMessage, contains('Запись не идёт'));
    });
  });
}
