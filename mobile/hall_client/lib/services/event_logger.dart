import 'dart:collection';
import 'dart:io';

/// Локальный журнал событий клиента с автоматической маскировкой секретов
/// (токены `Bearer ...` и `htok_...` никогда не попадают в лог).
class HallEventLogger {
  static const int maxMemoryEntries = 200;
  static const int maxLogFileBytes = 2 * 1024 * 1024; // 2 МБ

  static final RegExp _bearerSecretRe =
      RegExp(r'Bearer\s+[A-Za-z0-9._~+/=-]+', caseSensitive: false);
  static final RegExp _hallTokenRe = RegExp(r'htok_[A-Za-z0-9_-]{8,}');

  final File? _logFile;
  final ListQueue<String> _ring = ListQueue<String>();

  HallEventLogger({File? logFile}) : _logFile = logFile;

  List<String> get recentEntries => List<String>.unmodifiable(_ring);

  /// Подгружает хвост локального файла журнала при старте приложения,
  /// чтобы записи нативного `BootCompletedReceiver` (до запуска Flutter)
  /// были видны в UI-разделе «Журнал событий».
  Future<void> loadRecentFromFile() async {
    final file = _logFile;
    if (file == null) return;
    try {
      if (!await file.exists()) return;
      final lines = await file.readAsLines();
      final nonEmpty = lines.where((line) => line.trim().isNotEmpty).toList();
      final start = nonEmpty.length > maxMemoryEntries
          ? nonEmpty.length - maxMemoryEntries
          : 0;
      _ring.clear();
      for (var i = start; i < nonEmpty.length; i++) {
        _ring.addLast(sanitize(nonEmpty[i]));
      }
    } catch (_) {
      // Ошибка чтения лога при старте не должна блокировать запуск клиента
    }
  }

  /// Маскирует любые токены в произвольной строке до записи в память/файл.
  static String sanitize(String raw) {
    return raw
        .replaceAll(_bearerSecretRe, 'Bearer [REDACTED]')
        .replaceAll(_hallTokenRe, 'htok_[REDACTED]');
  }

  Future<void> log(
    String level,
    String eventCode,
    String message, {
    DateTime? now,
  }) async {
    final ts = (now ?? DateTime.now()).toUtc().toIso8601String();
    final cleanMsg = sanitize(message);
    final line = '[$ts] [$level] [$eventCode] $cleanMsg';

    _ring.addLast(line);
    while (_ring.length > maxMemoryEntries) {
      _ring.removeFirst();
    }

    final file = _logFile;
    if (file == null) return;

    try {
      if (!await file.parent.exists()) {
        await file.parent.create(recursive: true);
      }
      if (await file.exists()) {
        final len = await file.length();
        if (len >= maxLogFileBytes) {
          final rotated = File('${file.path}.prev');
          if (await rotated.exists()) {
            await rotated.delete();
          }
          await file.rename(rotated.path);
        }
      }
      await file.writeAsString('$line\n', mode: FileMode.append, flush: true);
    } catch (_) {
      // Ошибка записи локального лога не должна останавливать запись аудио
    }
  }

  Future<void> info(String eventCode, String message, {DateTime? now}) =>
      log('INFO', eventCode, message, now: now);

  Future<void> warn(String eventCode, String message, {DateTime? now}) =>
      log('WARN', eventCode, message, now: now);

  Future<void> error(String eventCode, String message, {DateTime? now}) =>
      log('ERROR', eventCode, message, now: now);
}
