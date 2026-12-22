import 'package:material_ui/material_ui.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';
import 'package:permission_handler/permission_handler.dart';

import '../models/client_config.dart';
import '../services/hall_foreground_service.dart';
import '../services/vad_segmenter.dart';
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

                // Индикатор детектора речи (VAD): агрегат «речь / тишина за последний час»
                _VadHourlyCard(
                  stats: snap.vadHourlyStats,
                  vadConfig: cfg?.vadConfig ?? const VadConfig(),
                  isRecording: snap.state == ClientRuntimeState.recording ||
                      snap.state == ClientRuntimeState.offlineQueueing ||
                      snap.state == ClientRuntimeState.rateLimited,
                ),
                const SizedBox(height: 12),

                // Текущие настройки VAD и диалоговых окон (только чтение, получено с сервера)
                _ServerSettingsReadOnlyCard(
                  vadConfig: cfg?.vadConfig ?? const VadConfig(),
                  dialogueWindowConfig:
                      cfg?.dialogueWindowConfig ?? const DialogueWindowConfig(),
                  syncedAtIso: cfg?.serverSettingsSyncedAtIso,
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
                          cfg?.vadConfig.enabled ?? true
                              ? 'WAV 16 kHz mono • VAD (до ${cfg?.vadConfig.maxSegmentSec ?? 60} с)'
                              : 'WAV 16 kHz mono • ${cfg?.segmentSeconds ?? 60} с',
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

class _VadHourlyCard extends StatelessWidget {
  final VadHourlyStats stats;
  final VadConfig vadConfig;
  final bool isRecording;

  const _VadHourlyCard({
    required this.stats,
    required this.vadConfig,
    required this.isRecording,
  });

  String _formatDurationMinSec(double seconds) {
    final totalSec = seconds.round();
    final mins = totalSec ~/ 60;
    final secs = totalSec % 60;
    if (mins == 0) return '$secs с';
    return '$mins мин ${secs.toString().padLeft(2, '0')} с';
  }

  @override
  Widget build(BuildContext context) {
    final speechRatio = stats.hasSamples
        ? (stats.speechSeconds / stats.totalSeconds).clamp(0.0, 1.0)
        : 0.0;
    final liveLabel = !isRecording
        ? 'Не активен'
        : (stats.isSpeechNow ? 'Идёт речь' : 'Тишина');
    final liveColor = !isRecording
        ? Colors.grey.shade700
        : (stats.isSpeechNow ? Colors.green.shade800 : Colors.blueGrey.shade700);
    final liveBg = !isRecording
        ? Colors.grey.shade200
        : (stats.isSpeechNow ? Colors.green.shade100 : Colors.blueGrey.shade50);

    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(
                  Icons.graphic_eq,
                  size: 20,
                  color: Theme.of(context).colorScheme.primary,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    'Речь / тишина за последний час',
                    style: Theme.of(context).textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                  decoration: BoxDecoration(
                    color: liveBg,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Text(
                    liveLabel,
                    style: Theme.of(context).textTheme.labelSmall?.copyWith(
                          color: liveColor,
                          fontWeight: FontWeight.w700,
                        ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: LinearProgressIndicator(
                value: speechRatio,
                minHeight: 8,
                backgroundColor: Colors.grey.shade300,
                valueColor: AlwaysStoppedAnimation<Color>(
                  Colors.green.shade600,
                ),
              ),
            ),
            const SizedBox(height: 10),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text(
                  stats.hasSamples
                      ? 'Речь: ${stats.speechPercent}% (${_formatDurationMinSec(stats.speechSeconds)})'
                      : 'Речь: ожидание данных',
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                        fontWeight: FontWeight.w600,
                        color: Colors.green.shade900,
                      ),
                ),
                Text(
                  stats.hasSamples
                      ? 'Тишина: ${stats.silencePercent}% (${_formatDurationMinSec(stats.silenceSeconds)})'
                      : 'Тишина: —',
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                        color: Colors.grey.shade700,
                      ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              'Сегментов речи за час: ${stats.emittedSegmentsLastHour}'
              '${stats.discardedShortBurstsLastHour > 0 ? ' (отсеяно коротких: ${stats.discardedShortBurstsLastHour})' : ''} • '
              'Уровень: ${stats.currentRmsDb.toStringAsFixed(0)} dBFS '
              '(порог ${stats.effectiveThresholdDb.toStringAsFixed(0)} dBFS)',
              style: Theme.of(context).textTheme.labelSmall?.copyWith(
                    color: Colors.grey.shade700,
                  ),
            ),
            const SizedBox(height: 2),
            Text(
              vadConfig.enabled
                  ? 'VAD: пауза ${vadConfig.silenceStopSec.toStringAsFixed(1)} с • '
                      'мин. ${vadConfig.minSegmentSec.toStringAsFixed(0)} с • '
                      'пре-ролл ${(vadConfig.preRollMs / 1000).toStringAsFixed(1)} с • '
                      'макс. ${vadConfig.maxSegmentSec} с'
                  : 'VAD отключён администратором (запись по таймеру ${vadConfig.maxSegmentSec} с)',
              style: Theme.of(context).textTheme.labelSmall?.copyWith(
                    color: Colors.grey.shade600,
                  ),
            ),
          ],
        ),
      ),
    );
  }
}

class _ServerSettingsReadOnlyCard extends StatelessWidget {
  final VadConfig vadConfig;
  final DialogueWindowConfig dialogueWindowConfig;
  final String? syncedAtIso;

  const _ServerSettingsReadOnlyCard({
    required this.vadConfig,
    required this.dialogueWindowConfig,
    required this.syncedAtIso,
  });

  @override
  Widget build(BuildContext context) {
    final isSynced = syncedAtIso != null && syncedAtIso!.trim().isNotEmpty;
    final badgeText = isSynced ? 'получено с сервера' : 'по умолчанию';
    final badgeColor =
        isSynced ? Colors.teal.shade800 : Colors.blueGrey.shade700;
    final badgeBg = isSynced ? Colors.teal.shade50 : Colors.blueGrey.shade50;
    final minRmsDb = rmsToDbfs(vadConfig.minRms).toStringAsFixed(1);

    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(
                  Icons.tune,
                  size: 20,
                  color: Theme.of(context).colorScheme.primary,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    'Настройки VAD и диалоговых окон',
                    style: Theme.of(context).textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                  ),
                ),
                Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                  decoration: BoxDecoration(
                    color: badgeBg,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Text(
                    badgeText,
                    style: Theme.of(context).textTheme.labelSmall?.copyWith(
                          color: badgeColor,
                          fontWeight: FontWeight.w600,
                        ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              'Только чтение • редактирование выполняется в админ-панели',
              style: Theme.of(context).textTheme.labelSmall?.copyWith(
                    color: Colors.grey.shade600,
                  ),
            ),
            const Divider(height: 18),
            Text(
              'Детектор речи (VAD)',
              style: Theme.of(context).textTheme.labelMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                    color: Colors.grey.shade800,
                  ),
            ),
            const SizedBox(height: 4),
            _InfoRow(
              'Режим VAD',
              vadConfig.enabled ? 'Включён' : 'Выключен (таймер)',
            ),
            _InfoRow(
              'Порог тишины',
              '${vadConfig.minRms.toStringAsFixed(3)} RMS ($minRmsDb dBFS) • '
                  '+${vadConfig.adaptiveMarginDb.toStringAsFixed(1)} дБ к фону',
            ),
            _InfoRow(
              'Пауза закрытия',
              '${vadConfig.silenceStopSec.toStringAsFixed(1)} с',
            ),
            _InfoRow(
              'Пре-ролл',
              '${vadConfig.preRollMs} мс (${(vadConfig.preRollMs / 1000).toStringAsFixed(1)} с)',
            ),
            _InfoRow(
              'Мин. сегмент',
              '${vadConfig.minSegmentSec.toStringAsFixed(1)} с '
                  '(склейка пауз до ${vadConfig.mergeGapSec.toStringAsFixed(0)} с)',
            ),
            _InfoRow(
              'Макс. сегмент',
              '${vadConfig.maxSegmentSec} с',
            ),
            const Divider(height: 18),
            Text(
              'Диалоговые окна (сервер)',
              style: Theme.of(context).textTheme.labelMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                    color: Colors.grey.shade800,
                  ),
            ),
            const SizedBox(height: 4),
            _InfoRow(
              'Склейка окон',
              dialogueWindowConfig.enabled
                  ? 'Включена'
                  : 'Выключена (посегментно)',
            ),
            _InfoRow(
              'Разрыв окна',
              '${dialogueWindowConfig.gapSplitSec} с тишины',
            ),
            _InfoRow(
              'Мин. окно ASR',
              '${dialogueWindowConfig.minWindowSec} с',
            ),
            _InfoRow(
              'Макс. окно',
              '${dialogueWindowConfig.maxWindowMin} мин • '
                  'до ${dialogueWindowConfig.maxWindowChars} симв.',
            ),
            if (isSynced) ...[
              const SizedBox(height: 4),
              Text(
                'Синхронизировано: $syncedAtIso',
                style: Theme.of(context).textTheme.labelSmall?.copyWith(
                      color: Colors.grey.shade600,
                    ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
