import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';

import '../models/client_config.dart';
import 'backoff_policy.dart';
import 'offline_segment_queue.dart';
import 'vad_segmenter.dart';

/// Результат легковесной проверки токена (`POST /api/hall/ingest/verify`).
class TokenVerifyResult {
  final bool valid;
  final int httpStatus;
  final String? hallId;
  final String? hallName;
  final int? heartbeatTimeoutMinutes;
  final int? recommendedHeartbeatSec;
  final int? maxSegmentMb;
  final int? segmentSeconds;
  final bool? autoRegisterSources;
  final String? sourceStatus;
  final Duration? retryAfter;
  final String? errorMessage;
  final bool isNetworkError;
  final VadConfig? vadConfig;
  final DialogueWindowConfig? dialogueWindowConfig;
  final DateTime? serverTimeUtc;
  final int? estimatedClockOffsetMs;
  final int? roundTripMs;

  const TokenVerifyResult({
    required this.valid,
    required this.httpStatus,
    this.hallId,
    this.hallName,
    this.heartbeatTimeoutMinutes,
    this.recommendedHeartbeatSec,
    this.maxSegmentMb,
    this.segmentSeconds,
    this.autoRegisterSources,
    this.sourceStatus,
    this.retryAfter,
    this.errorMessage,
    this.isNetworkError = false,
    this.vadConfig,
    this.dialogueWindowConfig,
    this.serverTimeUtc,
    this.estimatedClockOffsetMs,
    this.roundTripMs,
  });

  bool get isTokenRevoked => httpStatus == 401;
  bool get isRateLimited => httpStatus == 429;
  bool get isForbidden => httpStatus == 403;
}

enum IngestOutcomeKind {
  delivered,
  deliveredDuplicate,
  quarantined,
  tokenRevoked,
  forbidden,
  rateLimited,
  permanentClientError,
  transientNetworkError,
}

class IngestCallResult {
  final IngestOutcomeKind kind;
  final int httpStatus;
  final Duration? retryAfter;
  final String? reason;
  final String? message;
  final String? lastSeenAt;
  final VadConfig? vadConfig;
  final DialogueWindowConfig? dialogueWindowConfig;
  final DateTime? serverTimeUtc;
  final int? estimatedClockOffsetMs;
  final int? roundTripMs;

  const IngestCallResult({
    required this.kind,
    required this.httpStatus,
    this.retryAfter,
    this.reason,
    this.message,
    this.lastSeenAt,
    this.vadConfig,
    this.dialogueWindowConfig,
    this.serverTimeUtc,
    this.estimatedClockOffsetMs,
    this.roundTripMs,
  });

  bool get isSuccess =>
      kind == IngestOutcomeKind.delivered ||
      kind == IngestOutcomeKind.deliveredDuplicate;
}

/// Единый HTTP-клиент мобильного источника зала.
///
/// ПРИНЦИП ИЗОЛЯЦИИ (ТЗ п. 3.3, п. 5):
/// Клиент обращается ИСКЛЮЧИТЕЛЬНО к двум маршрутам:
///   1. `POST {serverBaseUrl}/api/hall/ingest/verify` — легковесная проверка токена;
///   2. `POST {serverBaseUrl}/api/hall/ingest` — загрузка пары WAV+JSON и heartbeat_only.
///
/// Никаких прямых S3-обращений, ключей бакета и телефонных маршрутов.
class HallIngestApiClient {
  static const String ingestPath = '/api/hall/ingest';
  static const String verifyPath = '/api/hall/ingest/verify';
  static const Duration defaultTimeout = Duration(seconds: 45);
  static const int maxClockSyncRttMs = 15000;

  static DateTime _defaultUtcClock() => DateTime.now().toUtc();

  final http.Client _httpClient;
  final Duration timeout;
  final DateTime Function() _clock;

  HallIngestApiClient({
    http.Client? httpClient,
    this.timeout = defaultTimeout,
    DateTime Function()? clock,
  })  : _httpClient = httpClient ?? http.Client(),
        _clock = clock ?? _defaultUtcClock;

  /// Оценивает смещение часов `serverTime - deviceTime` (мс) по алгоритму Кристиана
  /// (середина RTT). Игнорирует аномально долгие ответы (> 15 с) и невалидный RTT.
  static int? estimateClockOffsetMs({
    required DateTime requestSentAtUtc,
    required DateTime responseReceivedAtUtc,
    required DateTime serverTimeUtc,
  }) {
    final sentMs = requestSentAtUtc.toUtc().millisecondsSinceEpoch;
    final recvMs = responseReceivedAtUtc.toUtc().millisecondsSinceEpoch;
    final rttMs = recvMs - sentMs;
    if (rttMs < 0 || rttMs > maxClockSyncRttMs) return null;
    final midpointMs = sentMs + (rttMs ~/ 2);
    return serverTimeUtc.toUtc().millisecondsSinceEpoch - midpointMs;
  }

  Uri buildVerifyUri(String serverBaseUrl) {
    final cleanBase = _validateAndTrimBaseUrl(serverBaseUrl);
    return Uri.parse('$cleanBase$verifyPath');
  }

  Uri buildIngestUri(String serverBaseUrl) {
    final cleanBase = _validateAndTrimBaseUrl(serverBaseUrl);
    return Uri.parse('$cleanBase$ingestPath');
  }

  String _validateAndTrimBaseUrl(String raw) {
    if (!isValidServerBaseUrl(raw)) {
      throw ArgumentError('Некорректный адрес сервера: ожидается http:// или https://');
    }
    return raw.trim().replaceAll(RegExp(r'/+$'), '');
  }

  /// Легковесная проверка токена перед стартом записи (не создаёт источник и не инжестит сегмент).
  Future<TokenVerifyResult> verifyToken({
    required String serverBaseUrl,
    required String token,
    String? hallId,
    String? sourceId,
    DateTime? now,
  }) async {
    final uri = buildVerifyUri(serverBaseUrl);
    try {
      final body = <String, dynamic>{
        if (hallId != null && hallId.trim().isNotEmpty) 'hall_id': hallId.trim(),
        if (sourceId != null && sourceId.trim().isNotEmpty)
          'source_id': sourceId.trim(),
      };
      final requestSentAtUtc = _clock().toUtc();
      final response = await _httpClient
          .post(
            uri,
            headers: {
              'Authorization': 'Bearer ${token.trim()}',
              'Content-Type': 'application/json',
              'Accept': 'application/json',
            },
            body: jsonEncode(body),
          )
          .timeout(timeout);
      final responseReceivedAtUtc = _clock().toUtc();

      final parsed = _tryDecodeJsonMap(response.body);
      if (response.statusCode == 200 && parsed?['valid'] == true) {
        final serverTimeUtc = _tryParseServerTimeUtc(parsed?['server_time_utc']);
        final rttMs =
            responseReceivedAtUtc.difference(requestSentAtUtc).inMilliseconds;
        final clockOffsetMs = serverTimeUtc != null
            ? estimateClockOffsetMs(
                requestSentAtUtc: requestSentAtUtc,
                responseReceivedAtUtc: responseReceivedAtUtc,
                serverTimeUtc: serverTimeUtc,
              )
            : null;
        return TokenVerifyResult(
          valid: true,
          httpStatus: 200,
          hallId: parsed?['hall_id'] as String?,
          hallName: parsed?['hall_name'] as String?,
          heartbeatTimeoutMinutes:
              (parsed?['heartbeat_timeout_minutes'] as num?)?.toInt(),
          recommendedHeartbeatSec:
              (parsed?['recommended_heartbeat_sec'] as num?)?.toInt(),
          maxSegmentMb: (parsed?['max_segment_mb'] as num?)?.toInt(),
          segmentSeconds: (parsed?['segment_seconds'] as num?)?.toInt(),
          autoRegisterSources: parsed?['auto_register_sources'] as bool?,
          sourceStatus: parsed?['source_status'] as String?,
          vadConfig: VadConfig.tryFromMap(parsed?['vad_settings']),
          dialogueWindowConfig: DialogueWindowConfig.tryFromMap(
            parsed?['dialogue_window_settings'],
          ),
          serverTimeUtc: serverTimeUtc,
          estimatedClockOffsetMs: clockOffsetMs,
          roundTripMs: rttMs >= 0 ? rttMs : null,
        );
      }

      if (response.statusCode == 429) {
        final retryAfter = BackoffPolicy.parseRetryAfterHeader(
          response.headers['retry-after'],
          now: now,
        );
        return TokenVerifyResult(
          valid: false,
          httpStatus: 429,
          retryAfter: retryAfter,
          errorMessage: parsed?['error'] as String? ??
              'Слишком много попыток. Повторите через ${retryAfter.inSeconds} сек.',
        );
      }

      return TokenVerifyResult(
        valid: false,
        httpStatus: response.statusCode,
        errorMessage: parsed?['error'] as String? ??
            'Ошибка проверки токена (HTTP ${response.statusCode}).',
      );
    } on TimeoutException {
      return const TokenVerifyResult(
        valid: false,
        httpStatus: 0,
        isNetworkError: true,
        errorMessage: 'Превышено время ожидания ответа сервера.',
      );
    } on SocketException catch (e) {
      return TokenVerifyResult(
        valid: false,
        httpStatus: 0,
        isNetworkError: true,
        errorMessage: 'Сервер недоступен: ${e.message}',
      );
    } on http.ClientException catch (e) {
      return TokenVerifyResult(
        valid: false,
        httpStatus: 0,
        isNetworkError: true,
        errorMessage: 'Сетевая ошибка: ${e.message}',
      );
    }
  }

  /// Отправляет пару `seg_{HHMMSS}_{мс}.wav` + `.json` через `POST /api/hall/ingest` (multipart/form-data).
  Future<IngestCallResult> uploadQueuedSegment({
    required HallClientConfig config,
    required String token,
    required QueuedSegmentItem item,
    Map<String, String>? deviceMeta,
    DateTime? now,
  }) async {
    final uri = buildIngestUri(config.serverBaseUrl);
    final wavFile = File(item.wavPath);
    if (!await wavFile.exists()) {
      return const IngestCallResult(
        kind: IngestOutcomeKind.permanentClientError,
        httpStatus: 0,
        reason: 'local_file_missing',
        message: 'Локальный WAV-файл отсутствует на диске.',
      );
    }

    try {
      final wavBytes = await wavFile.readAsBytes();
      final manifestJson = item.manifest.toJsonString(pretty: false);

      final req = http.MultipartRequest('POST', uri);
      req.headers['Authorization'] = 'Bearer ${token.trim()}';
      req.headers['Accept'] = 'application/json';

      req.fields['hall_id'] = item.manifest.hallId;
      req.fields['source_id'] = item.manifest.sourceId;
      req.fields['source_name'] = config.sourceName.trim().isNotEmpty
          ? config.sourceName.trim()
          : item.manifest.sourceId;
      req.fields['source_kind'] = item.manifest.sourceKind;
      req.fields['started_at'] = item.manifest.startedAtIsoUtc;
      req.fields['duration_sec'] = item.manifest.durationSec.toStringAsFixed(3);
      req.fields['sha256'] = item.manifest.sha256Hex;
      req.fields['size_bytes'] = item.manifest.sizeBytes.toString();
      if (deviceMeta != null && deviceMeta.isNotEmpty) {
        req.fields['device_meta'] = jsonEncode(deviceMeta);
      }

      req.files.add(
        http.MultipartFile.fromBytes(
          'audio',
          wavBytes,
          filename: item.wavFilename,
          contentType: MediaType('audio', 'wav'),
        ),
      );
      req.files.add(
        http.MultipartFile.fromBytes(
          'manifest',
          utf8.encode(manifestJson),
          filename: item.manifestFilename,
          contentType: MediaType('application', 'json'),
        ),
      );

      final requestSentAtUtc = _clock().toUtc();
      final streamed = await _httpClient.send(req).timeout(timeout);
      final response = await http.Response.fromStream(streamed);
      final responseReceivedAtUtc = _clock().toUtc();
      return _classifyIngestResponse(
        response,
        now: now,
        requestSentAtUtc: requestSentAtUtc,
        responseReceivedAtUtc: responseReceivedAtUtc,
      );
    } on TimeoutException {
      return const IngestCallResult(
        kind: IngestOutcomeKind.transientNetworkError,
        httpStatus: 0,
        message: 'Таймаут отправки сегмента.',
      );
    } on SocketException catch (e) {
      return IngestCallResult(
        kind: IngestOutcomeKind.transientNetworkError,
        httpStatus: 0,
        message: 'Нет соединения с сервером: ${e.message}',
      );
    } on http.ClientException catch (e) {
      return IngestCallResult(
        kind: IngestOutcomeKind.transientNetworkError,
        httpStatus: 0,
        message: 'Сетевая ошибка: ${e.message}',
      );
    }
  }

  /// Отправляет легковесный `heartbeat_only: true` в паузах записи,
  /// чтобы в админке источник оставался `online`.
  Future<IngestCallResult> sendHeartbeat({
    required HallClientConfig config,
    required String token,
    required String stateLabel,
    int? pendingQueueCount,
    Map<String, String>? extraMeta,
    DateTime? now,
  }) async {
    final uri = buildIngestUri(config.serverBaseUrl);
    try {
      final meta = <String, String>{
        'state': stateLabel,
        if (pendingQueueCount != null)
          'queue_pending': pendingQueueCount.toString(),
        ...?extraMeta,
      };
      final payload = {
        'hall_id': config.hallId.trim(),
        'source_id': config.sourceId.trim(),
        'source_name': config.sourceName.trim().isNotEmpty
            ? config.sourceName.trim()
            : config.sourceId.trim(),
        'source_kind': HallClientConfig.canonicalSourceKind,
        'heartbeat_only': true,
        'device_meta': meta,
      };

      final requestSentAtUtc = _clock().toUtc();
      final response = await _httpClient
          .post(
            uri,
            headers: {
              'Authorization': 'Bearer ${token.trim()}',
              'Content-Type': 'application/json',
              'Accept': 'application/json',
            },
            body: jsonEncode(payload),
          )
          .timeout(timeout);
      final responseReceivedAtUtc = _clock().toUtc();

      return _classifyIngestResponse(
        response,
        now: now,
        requestSentAtUtc: requestSentAtUtc,
        responseReceivedAtUtc: responseReceivedAtUtc,
      );
    } on TimeoutException {
      return const IngestCallResult(
        kind: IngestOutcomeKind.transientNetworkError,
        httpStatus: 0,
        message: 'Таймаут отправки heartbeat.',
      );
    } on SocketException catch (e) {
      return IngestCallResult(
        kind: IngestOutcomeKind.transientNetworkError,
        httpStatus: 0,
        message: 'Нет сети для heartbeat: ${e.message}',
      );
    } on http.ClientException catch (e) {
      return IngestCallResult(
        kind: IngestOutcomeKind.transientNetworkError,
        httpStatus: 0,
        message: 'Сетевая ошибка heartbeat: ${e.message}',
      );
    }
  }

  IngestCallResult _classifyIngestResponse(
    http.Response response, {
    DateTime? now,
    DateTime? requestSentAtUtc,
    DateTime? responseReceivedAtUtc,
  }) {
    final code = response.statusCode;
    final parsed = _tryDecodeJsonMap(response.body);
    final lastSeenAt = parsed?['last_seen_at'] as String?;
    final serverVadConfig = VadConfig.tryFromMap(parsed?['vad_settings']);
    final serverDialogueWindowConfig = DialogueWindowConfig.tryFromMap(
      parsed?['dialogue_window_settings'],
    );
    final serverTimeUtc = _tryParseServerTimeUtc(parsed?['server_time_utc']);
    final rttMs = (requestSentAtUtc != null && responseReceivedAtUtc != null)
        ? responseReceivedAtUtc.difference(requestSentAtUtc).inMilliseconds
        : null;
    final clockOffsetMs = (serverTimeUtc != null &&
            requestSentAtUtc != null &&
            responseReceivedAtUtc != null)
        ? estimateClockOffsetMs(
            requestSentAtUtc: requestSentAtUtc,
            responseReceivedAtUtc: responseReceivedAtUtc,
            serverTimeUtc: serverTimeUtc,
          )
        : null;

    if (code == 401) {
      return IngestCallResult(
        kind: IngestOutcomeKind.tokenRevoked,
        httpStatus: 401,
        message: parsed?['error'] as String? ?? 'Токен отозван или недействителен.',
      );
    }

    if (code == 403) {
      return IngestCallResult(
        kind: IngestOutcomeKind.forbidden,
        httpStatus: 403,
        reason: parsed?['reason'] as String?,
        message: parsed?['error'] as String? ?? 'Зал или источник отключён.',
      );
    }

    if (code == 429) {
      final retryAfter = BackoffPolicy.parseRetryAfterHeader(
        response.headers['retry-after'],
        now: now,
      );
      return IngestCallResult(
        kind: IngestOutcomeKind.rateLimited,
        httpStatus: 429,
        retryAfter: retryAfter,
        message: parsed?['error'] as String? ??
            'Rate-limit: пауза ${retryAfter.inSeconds} сек.',
      );
    }

    if (code >= 200 && code < 300) {
      if (parsed?['quarantined'] == true) {
        return IngestCallResult(
          kind: IngestOutcomeKind.quarantined,
          httpStatus: code,
          reason: parsed?['reason'] as String? ?? 'quarantined_unsorted',
          message: parsed?['error'] as String? ?? 'Сегмент помещён в карантин.',
          lastSeenAt: lastSeenAt,
          vadConfig: serverVadConfig,
          dialogueWindowConfig: serverDialogueWindowConfig,
          serverTimeUtc: serverTimeUtc,
          estimatedClockOffsetMs: clockOffsetMs,
          roundTripMs: rttMs != null && rttMs >= 0 ? rttMs : null,
        );
      }
      if (parsed?['duplicate'] == true) {
        return IngestCallResult(
          kind: IngestOutcomeKind.deliveredDuplicate,
          httpStatus: code,
          lastSeenAt: lastSeenAt,
          vadConfig: serverVadConfig,
          dialogueWindowConfig: serverDialogueWindowConfig,
          serverTimeUtc: serverTimeUtc,
          estimatedClockOffsetMs: clockOffsetMs,
          roundTripMs: rttMs != null && rttMs >= 0 ? rttMs : null,
        );
      }
      return IngestCallResult(
        kind: IngestOutcomeKind.delivered,
        httpStatus: code,
        lastSeenAt: lastSeenAt,
        vadConfig: serverVadConfig,
        dialogueWindowConfig: serverDialogueWindowConfig,
        serverTimeUtc: serverTimeUtc,
        estimatedClockOffsetMs: clockOffsetMs,
        roundTripMs: rttMs != null && rttMs >= 0 ? rttMs : null,
      );
    }

    if (code == 400 || code == 413 || code == 415) {
      return IngestCallResult(
        kind: IngestOutcomeKind.permanentClientError,
        httpStatus: code,
        message: parsed?['error'] as String? ?? 'Ошибка формата сегмента (HTTP $code).',
      );
    }

    return IngestCallResult(
      kind: IngestOutcomeKind.transientNetworkError,
      httpStatus: code,
      message: parsed?['error'] as String? ?? 'Временная ошибка сервера (HTTP $code).',
    );
  }

  DateTime? _tryParseServerTimeUtc(Object? raw) {
    if (raw is! String || raw.trim().isEmpty) return null;
    return DateTime.tryParse(raw.trim())?.toUtc();
  }

  Map<String, dynamic>? _tryDecodeJsonMap(String body) {
    if (body.trim().isEmpty) return null;
    try {
      final decoded = jsonDecode(body);
      if (decoded is Map<String, dynamic>) return decoded;
      return null;
    } catch (_) {
      return null;
    }
  }

  void close() {
    _httpClient.close();
  }
}
