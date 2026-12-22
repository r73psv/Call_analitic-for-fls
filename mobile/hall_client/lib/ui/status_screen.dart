import 'package:material_ui/material_ui.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';
import 'package:permission_handler/permission_handler.dart';

import '../models/client_config.dart';
import '../services/hall_foreground_service.dart';
import 'pin_dialog.dart';
import 'setup_screen.dart';

/// Основной экран состояния 24/7 клиента (ТЗ п. 3.6, п. 3.7).
/// Чётко отображает три ключевых состояния: «Запись», «Ошибка токена», «Нет сети»,
/// счётчик доставленных сегментов и размер локальной офлайн-очереди (из 500).
class StatusScreen extends StatelessWidget {
  final HallRecorderController controller;

  const StatusScreen({super.key, required this.controller});

  Future<void> _openPermissionSettings() async {
    await openAppSettings();
  }

  Future<void> _resumeRecording() async {
    final mic = await Permission.microphone.request();
    if (!mic.isGranted) {
      await controller.reportPermissionBlocked(
        logCode: 'mic_permission_missing',
        reason: 'Нет разрешения на микрофон (RECORD_AUDIO).',
        statusMessage:
            'Запись не идёт: нет разрешения на микрофон (RECORD_AUDIO). '
            'Предоставьте доступ в настройках приложения и нажмите «Возобновить запись».',
      );
      return;
    }

    // Android 13+: обязательный запрос POST_NOTIFICATIONS до старта FGS
    final notif = await Permission.notification.request();
    if (!notif.isGranted) {
      await controller.reportPermissionBlocked(
        logCode: 'notification_permission_missing',
        reason:
            'Нет разрешения на уведомления (POST_NOTIFICATIONS, Android 13+).',
        statusMessage:
            'Запись не идёт: запрещены уведомления (POST_NOTIFICATIONS). '
            'Без них уведомление фонового сервиса скрывается системой. '
            'Разрешите уведомления в настройках приложения и нажмите «Возобновить запись».',
      );
      return;
    }

    await controller.startRecordingLoop(verifyFirst: true);
  }

  Future<void> _requestStopWithPin(BuildContext context) async {
    final pin = await PinVerifyDialog.show(
      context,
      title: 'Остановка записи',
      subtitle: 'Введите PIN-код администратора для остановки фоновой записи зала.',
      onVerify: controller.verifyStopPin,
    );
    if (pin != null) {
      await controller.stopRecordingWithPin(pin);
    }
  }

  Future<void> _openSettingsWithPin(BuildContext context) async {
    final snap = controller.snapshot;
    if (snap.state == ClientRuntimeState.tokenRevoked ||
        snap.state == ClientRuntimeState.stopped) {
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => SetupScreen(
            controller: controller,
            isTokenRenewal: snap.state == ClientRuntimeState.tokenRevoked,
          ),
        ),
      );
      return;
    }

    final pin = await PinVerifyDialog.show(
      context,
      title: 'Изменение настроек',
      subtitle: 'Введите PIN-код для доступа к настройкам источника.',
      onVerify: controller.verifyStopPin,
    );
    if (pin != null && context.mounted) {
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => SetupScreen(controller: controller),
        ),
      );
    }
  }

  Future<void> _requestIgnoreBatteryOptimization() async {
    final isIgnoring =
        await FlutterForegroundTask.isIgnoringBatteryOptimizations;
    if (!isIgnoring) {
      await FlutterForegroundTask.requestIgnoreBatteryOptimization();
    }
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) {
        final snap = controller.snapshot;
        final cfg = snap.config;
        final banner = _resolveBanner(snap);

        return Scaffold(
          appBar: AppBar(
            title: Text(cfg?.displayHallTitle ?? 'Источник зала'),
            actions: [
              IconButton(
                tooltip: 'Настройки (по PIN)',
                icon: const Icon(Icons.settings),
                onPressed: () => _openSettingsWithPin(context),
              ),
            ],
          ),
          body: SafeArea(
            child: ListView(
              padding: const EdgeInsets.all(16),
              children: [
                // Главный индикатор состояния
                Container(
                  padding: const EdgeInsets.all(20),
                  decoration: BoxDecoration(
                    color: banner.backgroundColor,
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(color: banner.borderColor, width: 1.5),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Icon(banner.icon, color: banner.accentColor, size: 32),
                          const SizedBox(width: 12),
                          Expanded(
                            child: Text(
                              banner.title,
                              style: Theme.of(context)
                                  .textTheme
                                  .headlineSmall
                                  ?.copyWith(
                                    color: banner.accentColor,
                                    fontWeight: FontWeight.bold,
                                  ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      Text(
                        snap.statusMessage ?? banner.subtitle,
                        style: Theme.of(context).textTheme.bodyMedium,
                      ),
                      if (snap.state == ClientRuntimeState.tokenRevoked) ...[
                        const SizedBox(height: 16),
                        FilledButton.icon(
                          onPressed: () => _openSettingsWithPin(context),
                          icon: const Icon(Icons.key),
                          label: const Text('Ввести новый токен из админки'),
                          style: FilledButton.styleFrom(
                            backgroundColor: Colors.red.shade700,
                          ),
                        ),
                      ],
                      if (snap.state == ClientRuntimeState.stopped &&
                          snap.missingPermissionReason != null) ...[
                        const SizedBox(height: 16),
                        FilledButton.icon(
                          onPressed: _openPermissionSettings,
                          icon: const Icon(Icons.settings),
                          label: const Text('Открыть настройки разрешений'),
                          style: FilledButton.styleFrom(
                            backgroundColor: Colors.deepOrange.shade700,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(height: 16),

                // Счётчики сегментов и офлайн-очереди
                Row(
                  children: [
                    Expanded(
                      child: _MetricCard(
                        label: 'Отправлено сегментов',
                        value: '${snap.sentSegmentsCount}',
                        icon: Icons.cloud_done,
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: _MetricCard(
                        label: 'Офлайн-очередь',
                        value:
                            '${snap.pendingQueueCount} / ${snap.maxQueueSegments}',
                        sublabel:
                            '${(snap.pendingQueueBytes / (1024 * 1024)).toStringAsFixed(1)} МБ',
                        icon: Icons.storage,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),

                // Паспорт подключения (без токена и без S3!)
                Card(
                  child: Padding(
                    padding: const EdgeInsets.all(14),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        _InfoRow('Зал', '${cfg?.displayHallTitle ?? '—'} (${cfg?.hallId ?? '—'})'),
                        _InfoRow('Источник', cfg?.sourceId ?? '—'),
                        _InfoRow('Сервер', cfg?.normalizedBaseUrl ?? '—'),
                        _InfoRow(
                          'Формат',
                          'WAV 16 kHz mono • ${cfg?.segmentSeconds ?? 60} с',
                        ),
                        _InfoRow(
                          'Последний контакт',
                          snap.lastHeartbeatAtIso ?? 'ожидание...',
                        ),
                        if (snap.overflowEvictionsCount > 0)
                          _InfoRow(
                            'Перезаписей очереди',
                            '${snap.overflowEvictionsCount}',
                          ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 16),

                // Действия управления (остановка строго по PIN)
                if (snap.state == ClientRuntimeState.stopped)
                  FilledButton.icon(
                    onPressed:
                        controller.isTransitioning ? null : _resumeRecording,
                    icon: const Icon(Icons.fiber_manual_record),
                    label: Text(
                      controller.isTransitioning
                          ? 'Запуск записи...'
                          : 'Возобновить запись',
                    ),
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 15),
                    ),
                  )
                else if (snap.state != ClientRuntimeState.tokenRevoked)
                  OutlinedButton.icon(
                    onPressed: controller.isTransitioning
                        ? null
                        : () => _requestStopWithPin(context),
                    icon: const Icon(Icons.lock),
                    label: const Text('Остановить запись (требуется PIN)'),
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 15),
                    ),
                  ),
                const SizedBox(height: 10),
                TextButton.icon(
                  onPressed: _requestIgnoreBatteryOptimization,
                  icon: const Icon(Icons.battery_saver),
                  label: const Text('Отключить оптимизацию батареи Android'),
                ),

                const SizedBox(height: 16),
                ExpansionTile(
                  title: Text('Журнал событий (${snap.recentLogs.length})'),
                  children: [
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.all(10),
                      color: Colors.grey.shade100,
                      child: SelectableText(
                        snap.recentLogs.isEmpty
                            ? 'Событий пока нет.'
                            : snap.recentLogs.reversed.take(40).join('\n'),
                        style: const TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 11,
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  _StatusBannerStyle _resolveBanner(HallClientStatusSnapshot snap) {
    switch (snap.state) {
      case ClientRuntimeState.recording:
        return _StatusBannerStyle(
          title: 'Запись',
          subtitle: 'Активна, сегменты отправляются на сервер.',
          icon: Icons.mic,
          accentColor: Colors.green.shade800,
          backgroundColor: Colors.green.shade50,
          borderColor: Colors.green.shade400,
        );
      case ClientRuntimeState.pausedAudioFocus:
        return _StatusBannerStyle(
          title: 'Пауза (звонок / аудио)',
          subtitle: 'Сегмент закрыт, отправляется heartbeat_only.',
          icon: Icons.phone_in_talk,
          accentColor: Colors.blue.shade800,
          backgroundColor: Colors.blue.shade50,
          borderColor: Colors.blue.shade300,
        );
      case ClientRuntimeState.offlineQueueing:
        return _StatusBannerStyle(
          title: 'Нет сети',
          subtitle: 'Запись продолжается, сегменты сохраняются в очередь.',
          icon: Icons.wifi_off,
          accentColor: Colors.orange.shade900,
          backgroundColor: Colors.orange.shade50,
          borderColor: Colors.orange.shade400,
        );
      case ClientRuntimeState.rateLimited:
        return _StatusBannerStyle(
          title: 'Нет сети (ожидание Retry-After)',
          subtitle: 'Запись продолжается, доставка на паузе по HTTP 429.',
          icon: Icons.hourglass_top,
          accentColor: Colors.amber.shade900,
          backgroundColor: Colors.amber.shade50,
          borderColor: Colors.amber.shade400,
        );
      case ClientRuntimeState.tokenRevoked:
        return _StatusBannerStyle(
          title: 'Ошибка токена',
          subtitle: 'Токен отозван, обновите в админке.',
          icon: Icons.gpp_bad,
          accentColor: Colors.red.shade800,
          backgroundColor: Colors.red.shade50,
          borderColor: Colors.red.shade400,
        );
      case ClientRuntimeState.stopped:
        if (snap.missingPermissionReason != null) {
          return _StatusBannerStyle(
            title: 'Запись не идёт — нет разрешения',
            subtitle: snap.missingPermissionReason!,
            icon: Icons.notifications_off,
            accentColor: Colors.deepOrange.shade900,
            backgroundColor: Colors.deepOrange.shade50,
            borderColor: Colors.deepOrange.shade400,
          );
        }
        return _StatusBannerStyle(
          title: 'Остановлено',
          subtitle: 'Запись не ведётся.',
          icon: Icons.pause_circle_outline,
          accentColor: Colors.grey.shade800,
          backgroundColor: Colors.grey.shade100,
          borderColor: Colors.grey.shade400,
        );
      case ClientRuntimeState.verifying:
      case ClientRuntimeState.unconfigured:
        return _StatusBannerStyle(
          title: 'Остановлено',
          subtitle: 'Запись не ведётся.',
          icon: Icons.pause_circle_outline,
          accentColor: Colors.grey.shade800,
          backgroundColor: Colors.grey.shade100,
          borderColor: Colors.grey.shade400,
        );
    }
  }
}

class _StatusBannerStyle {
  final String title;
  final String subtitle;
  final IconData icon;
  final Color accentColor;
  final Color backgroundColor;
  final Color borderColor;

  const _StatusBannerStyle({
    required this.title,
    required this.subtitle,
    required this.icon,
    required this.accentColor,
    required this.backgroundColor,
    required this.borderColor,
  });
}

class _MetricCard extends StatelessWidget {
  final String label;
  final String value;
  final String? sublabel;
  final IconData icon;

  const _MetricCard({
    required this.label,
    required this.value,
    this.sublabel,
    required this.icon,
  });

  @override
  Widget build(BuildContext context) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(icon, size: 22, color: Theme.of(context).colorScheme.primary),
            const SizedBox(height: 8),
            Text(
              value,
              style: Theme.of(context)
                  .textTheme
                  .titleLarge
                  ?.copyWith(fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 2),
            Text(label, style: Theme.of(context).textTheme.bodySmall),
            if (sublabel != null)
              Text(
                sublabel!,
                style: Theme.of(context)
                    .textTheme
                    .labelSmall
                    ?.copyWith(color: Colors.grey.shade600),
              ),
          ],
        ),
      ),
    );
  }
}

class _InfoRow extends StatelessWidget {
  final String label;
  final String value;

  const _InfoRow(this.label, this.value);

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 135,
            child: Text(
              label,
              style: TextStyle(
                color: Colors.grey.shade700,
                fontWeight: FontWeight.w500,
              ),
            ),
          ),
          Expanded(child: Text(value)),
        ],
      ),
    );
  }
}
