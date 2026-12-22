import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:path/path.dart' as p;

import '../models/segment_manifest.dart';
import 'event_logger.dart';

/// Запись сегмента в локальной дисковой офлайн-очереди.
class QueuedSegmentItem {
  final String stem; // seg_{HHMMSS}_{мс}
  final String wavPath;
  final String manifestPath;
  final HallSegmentManifest manifest;
  final DateTime startedAtUtc;
  final int attempts;
  final DateTime? lastAttemptAtUtc;

  const QueuedSegmentItem({
    required this.stem,
    required this.wavPath,
    required this.manifestPath,
    required this.manifest,
    required this.startedAtUtc,
    this.attempts = 0,
    this.lastAttemptAtUtc,
  });

  String get wavFilename => p.basename(wavPath);
  String get manifestFilename => p.basename(manifestPath);

  QueuedSegmentItem withAttempt(DateTime nowUtc) => QueuedSegmentItem(
        stem: stem,
        wavPath: wavPath,
        manifestPath: manifestPath,
        manifest: manifest,
        startedAtUtc: startedAtUtc,
        attempts: attempts + 1,
        lastAttemptAtUtc: nowUtc,
      );
}

/// Результат постановки сегмента в очередь.
class EnqueueResult {
  final QueuedSegmentItem item;
  final List<String> evictedStems;
  final bool skippedAsAlreadyDelivered;

  const EnqueueResult({
    required this.item,
    this.evictedStems = const [],
    this.skippedAsAlreadyDelivered = false,
  });
}

/// Локальная дисковая офлайн-очередь сегментов зальной записи.
///
/// Требования ТЗ (п. 3.4):
/// - Хранит пары `seg_{HHMMSS}_{мс}.wav` + `seg_{HHMMSS}_{мс}.json` на диске.
/// - Ограничение очереди: `maxSegments = 500` (~8+ часов при 60-сек WAV 16kHz mono).
/// - При переполнении — вытесняет и удаляет старейшие сегменты (по возрастанию `started_at`)
///   с обязательной записью события `queue_overflow_evicted` в локальный лог.
/// - Досылка строго в порядке возрастания `started_at`.
/// - Локальный маркер уже доставленных сегментов (`delivered_markers.json`) защищает
///   от дублирования при падении/перезагрузке между ответом `2xx` и удалением файла.
class OfflineSegmentQueue {
  static const int defaultMaxSegments = 500;
  static const int maxDeliveredMarkers = 1000;
  static const String _deliveredMarkersFileName = 'delivered_markers.json';

  final Directory queueDir;
  final int maxSegments;
  final HallEventLogger logger;

  final List<QueuedSegmentItem> _items = [];
  final List<String> _deliveredSha256Order = [];
  final Set<String> _deliveredSha256Set = {};
  int _overflowEvictionsTotal = 0;

  OfflineSegmentQueue({
    required this.queueDir,
    this.maxSegments = defaultMaxSegments,
    required this.logger,
  });

  int get pendingCount => _items.length;
  int get overflowEvictionsTotal => _overflowEvictionsTotal;
  List<QueuedSegmentItem> get pendingSnapshot =>
      List<QueuedSegmentItem>.unmodifiable(_items);

  int get totalPendingBytes =>
      _items.fold<int>(0, (sum, e) => sum + e.manifest.sizeBytes);

  /// Инициализирует очередь с диска после старта или перезагрузки устройства:
  /// - загружает маркеры уже доставленных сегментов;
  /// - удаляет брошенные временные `*.tmp` файлы;
  /// - восстанавливает все валидные пары `.wav` + `.json` и сортирует по возрастанию `started_at`.
  Future<void> initialize() async {
    if (!await queueDir.exists()) {
      await queueDir.create(recursive: true);
    }
    await _loadDeliveredMarkers();

    _items.clear();
    final entities = await queueDir.list(followLinks: false).toList();
    final jsonFiles = <File>[];

    for (final entity in entities) {
      if (entity is! File) continue;
      final name = p.basename(entity.path);
      if (name.endsWith('.tmp')) {
        try {
          await entity.delete();
        } catch (_) {}
        continue;
      }
      if (name.endsWith('.json') && name != _deliveredMarkersFileName) {
        jsonFiles.add(entity);
      }
    }

    for (final mfFile in jsonFiles) {
      final stem = p.basenameWithoutExtension(mfFile.path);
      final wavFile = File(p.join(queueDir.path, '$stem.wav'));
      if (!await wavFile.exists()) {
        // Сиротский манифест без аудио — очищаем локально
        await _safeDelete(mfFile);
        continue;
      }
      try {
        final raw = await mfFile.readAsString();
        final decoded = jsonDecode(raw);
        if (decoded is! Map<String, dynamic>) {
          await _safeDelete(mfFile);
          await _safeDelete(wavFile);
          continue;
        }
        final manifest = HallSegmentManifest.fromJson(decoded);
        if (_deliveredSha256Set.contains(manifest.sha256Hex)) {
          // Сегмент уже был подтверждён сервером до краша — удаляем без повторной отправки
          await _safeDelete(wavFile);
          await _safeDelete(mfFile);
          continue;
        }
        final startedAt =
            DateTime.tryParse(manifest.startedAtIsoUtc)?.toUtc() ??
                DateTime.fromMillisecondsSinceEpoch(0, isUtc: true);
        _items.add(
          QueuedSegmentItem(
            stem: stem,
            wavPath: wavFile.path,
            manifestPath: mfFile.path,
            manifest: manifest,
            startedAtUtc: startedAt,
          ),
        );
      } catch (_) {
        await _safeDelete(mfFile);
        await _safeDelete(wavFile);
      }
    }

    _sortAscending();
    await _enforceCapacityLimit();
  }

  /// Сохраняет новую пару `seg_{HHMMSS}_{мс}.wav` + `.json` на диск и ставит в очередь.
  /// При превышении лимита `maxSegments` вытесняет старейшие сегменты с записью в лог.
  Future<EnqueueResult> enqueueWavBytes({
    required Uint8List wavBytes,
    required HallSegmentManifest manifest,
    DateTime? now,
  }) async {
    if (!await queueDir.exists()) {
      await queueDir.create(recursive: true);
    }

    final startedAt =
        DateTime.tryParse(manifest.startedAtIsoUtc)?.toUtc() ??
            (now ?? DateTime.now()).toUtc();
    final stem = SegmentContractHelper.buildSegmentStem(startedAt);
    final wavPath = p.join(queueDir.path, '$stem.wav');
    final manifestPath = p.join(queueDir.path, '$stem.json');

    // Идемпотентная защита от дубликатов (уже отправлен или уже в очереди)
    if (_deliveredSha256Set.contains(manifest.sha256Hex)) {
      final placeholder = QueuedSegmentItem(
        stem: stem,
        wavPath: wavPath,
        manifestPath: manifestPath,
        manifest: manifest,
        startedAtUtc: startedAt,
      );
      return EnqueueResult(
        item: placeholder,
        skippedAsAlreadyDelivered: true,
      );
    }

    final existingIdx = _items.indexWhere(
      (e) => e.manifest.sha256Hex == manifest.sha256Hex || e.stem == stem,
    );
    if (existingIdx >= 0) {
      return EnqueueResult(item: _items[existingIdx]);
    }

    // Атомарная запись через .tmp → rename, чтобы при внезапном отключении питания не было битых файлов
    final wavTmp = File('$wavPath.tmp');
    final mfTmp = File('$manifestPath.tmp');
    await wavTmp.writeAsBytes(wavBytes, flush: true);
    await mfTmp.writeAsString(manifest.toJsonString(), flush: true);
    await wavTmp.rename(wavPath);
    await mfTmp.rename(manifestPath);

    final item = QueuedSegmentItem(
      stem: stem,
      wavPath: wavPath,
      manifestPath: manifestPath,
      manifest: manifest,
      startedAtUtc: startedAt,
    );
    _items.add(item);
    _sortAscending();

    final evicted = await _enforceCapacityLimit(now: now);
    return EnqueueResult(item: item, evictedStems: evicted);
  }

  /// Возвращает самый старый неотправленный сегмент (FIFO по возрастанию `started_at`).
  QueuedSegmentItem? peekOldestPending() {
    if (_items.isEmpty) return null;
    _sortAscending();
    return _items.first;
  }

  /// Инкрементирует счётчик попыток отправки сегмента при временной ошибке.
  void markAttempted(String stem, {DateTime? now}) {
    final idx = _items.indexWhere((e) => e.stem == stem);
    if (idx < 0) return;
    _items[idx] = _items[idx].withAttempt((now ?? DateTime.now()).toUtc());
  }

  /// Помечает сегмент доставленным (только после HTTP 2xx от сервера):
  /// - записывает маркер в `delivered_markers.json` для защиты от дублей;
  /// - удаляет локальные `.wav` и `.json`.
  Future<void> markDelivered(QueuedSegmentItem item) async {
    _recordDeliveredMarker(item.manifest.sha256Hex);
    await _persistDeliveredMarkers();
    _items.removeWhere((e) => e.stem == item.stem);
    await _safeDelete(File(item.wavPath));
    await _safeDelete(File(item.manifestPath));
  }

  /// Удаляет сегмент из очереди после терминального ответа сервера (например, карантин 202 или 413/415),
  /// чтобы очередь не заблокировалась бесконечно на одном файле.
  Future<void> dropTerminalSegment(
    QueuedSegmentItem item, {
    required String reason,
  }) async {
    _items.removeWhere((e) => e.stem == item.stem);
    await _safeDelete(File(item.wavPath));
    await _safeDelete(File(item.manifestPath));
    await logger.warn(
      'queue_segment_dropped',
      'Сегмент ${item.stem} удалён из локальной очереди: $reason',
    );
  }

  bool wasAlreadyDelivered(String sha256Hex) =>
      _deliveredSha256Set.contains(sha256Hex.toLowerCase());

  Future<List<String>> _enforceCapacityLimit({DateTime? now}) async {
    final evicted = <String>[];
    _sortAscending();
    while (_items.length > maxSegments) {
      final oldest = _items.removeAt(0);
      await _safeDelete(File(oldest.wavPath));
      await _safeDelete(File(oldest.manifestPath));
      evicted.add(oldest.stem);
      _overflowEvictionsTotal += 1;
      await logger.warn(
        'queue_overflow_evicted',
        'Переполнение офлайн-очереди (лимит $maxSegments): удалён старейший сегмент '
            '${oldest.wavFilename} (started_at=${oldest.manifest.startedAtIsoUtc}, '
            'size=${oldest.manifest.sizeBytes} Б)',
        now: now,
      );
    }
    return evicted;
  }

  void _sortAscending() {
    _items.sort((a, b) {
      final cmp = a.startedAtUtc.compareTo(b.startedAtUtc);
      if (cmp != 0) return cmp;
      return a.stem.compareTo(b.stem);
    });
  }

  void _recordDeliveredMarker(String sha256Hex) {
    final norm = sha256Hex.toLowerCase();
    if (norm.isEmpty || _deliveredSha256Set.contains(norm)) return;
    _deliveredSha256Set.add(norm);
    _deliveredSha256Order.add(norm);
    while (_deliveredSha256Order.length > maxDeliveredMarkers) {
      final removed = _deliveredSha256Order.removeAt(0);
      _deliveredSha256Set.remove(removed);
    }
  }

  Future<void> _loadDeliveredMarkers() async {
    _deliveredSha256Order.clear();
    _deliveredSha256Set.clear();
    final file = File(p.join(queueDir.path, _deliveredMarkersFileName));
    if (!await file.exists()) return;
    try {
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is List) {
        for (final entry in decoded) {
          if (entry is String && entry.length == 64) {
            _recordDeliveredMarker(entry);
          }
        }
      }
    } catch (_) {
      // Повреждённый файл маркеров пересоздастся при следующей доставке
    }
  }

  Future<void> _persistDeliveredMarkers() async {
    final file = File(p.join(queueDir.path, _deliveredMarkersFileName));
    final tmp = File('${file.path}.tmp');
    try {
      await tmp.writeAsString(jsonEncode(_deliveredSha256Order), flush: true);
      await tmp.rename(file.path);
    } catch (_) {}
  }

  Future<void> _safeDelete(File file) async {
    try {
      if (await file.exists()) {
        await file.delete();
      }
    } catch (_) {}
  }
}
