import 'dart:io';
import 'dart:math';

/// Политика задержек повторной отправки:
/// - для HTTP 429: строго по заголовку `Retry-After` (без преждевременных повторов);
/// - для сетевых ошибок / 5xx: экспоненциальный backoff с джиттером.
class BackoffPolicy {
  final int baseDelaySeconds;
  final int maxDelaySeconds;
  final double jitterRatio;
  final Random _random;

  BackoffPolicy({
    this.baseDelaySeconds = 5,
    this.maxDelaySeconds = 300,
    this.jitterRatio = 0.2,
    Random? random,
  }) : _random = random ?? Random.secure();

  /// Вычисляет задержку для попытки `attempt` (1-based) при сетевой/5xx ошибке.
  Duration computeNetworkDelay(int attempt) {
    final safeAttempt = attempt < 1 ? 1 : attempt;
    final exponent = safeAttempt - 1;
    final rawSec = baseDelaySeconds * pow(2, exponent).toDouble();
    final cappedSec = rawSec.clamp(
      baseDelaySeconds.toDouble(),
      maxDelaySeconds.toDouble(),
    );
    if (jitterRatio <= 0) {
      return Duration(milliseconds: (cappedSec * 1000).round());
    }
    // Джиттер в диапазоне [-jitterRatio, +jitterRatio]
    final factor = 1.0 + (_random.nextDouble() * 2.0 - 1.0) * jitterRatio;
    final withJitterMs = (cappedSec * factor * 1000).round();
    final minMs = (baseDelaySeconds * 1000 * (1.0 - jitterRatio)).round();
    final maxMs = (maxDelaySeconds * 1000).round();
    return Duration(
      milliseconds: withJitterMs.clamp(max(500, minMs), maxMs),
    );
  }

  /// Разбирает HTTP-заголовок `Retry-After` (целое число секунд ИЛИ HTTP-date RFC 7231).
  /// Гарантирует возврат положительной длительности ожидания (не меньше 1 сек).
  static Duration parseRetryAfterHeader(
    String? headerValue, {
    DateTime? now,
    Duration fallback = const Duration(seconds: 30),
  }) {
    final trimmed = (headerValue ?? '').trim();
    if (trimmed.isEmpty) return fallback;

    // 1. Формат delta-seconds (например "45")
    final asInt = int.tryParse(trimmed);
    if (asInt != null) {
      return Duration(seconds: asInt < 1 ? 1 : asInt);
    }

    // 2. Формат HTTP-date (RFC 7231 / IMF-fixdate)
    try {
      final targetUtc = HttpDate.parse(trimmed).toUtc();
      final currentUtc = (now ?? DateTime.now()).toUtc();
      final diff = targetUtc.difference(currentUtc);
      if (diff.inMilliseconds <= 0) {
        return const Duration(seconds: 1);
      }
      // Округляем вверх до целой секунды, чтобы никогда не отправить запрос раньше срока
      final ceilSec = (diff.inMilliseconds / 1000).ceil();
      return Duration(seconds: ceilSec < 1 ? 1 : ceilSec);
    } catch (_) {
      return fallback;
    }
  }
}
