import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:hall_recorder_client/services/audio_focus_policy.dart';
import 'package:hall_recorder_client/services/backoff_policy.dart';
import 'package:hall_recorder_client/services/event_logger.dart';

void main() {
  group('BackoffPolicy', () {
    test('parses integer delta-seconds Retry-After strictly', () {
      expect(
        BackoffPolicy.parseRetryAfterHeader('45'),
        equals(const Duration(seconds: 45)),
      );
      expect(
        BackoffPolicy.parseRetryAfterHeader(' 120 '),
        equals(const Duration(seconds: 120)),
      );
      expect(
        BackoffPolicy.parseRetryAfterHeader('0'),
        equals(const Duration(seconds: 1)),
      );
    });

    test('parses HTTP-date Retry-After without firing before deadline', () {
      final now = DateTime.utc(2026, 12, 21, 12, 0, 0);
      final parsed = BackoffPolicy.parseRetryAfterHeader(
        'Mon, 21 Dec 2026 12:01:30 GMT',
        now: now,
      );
      expect(parsed.inSeconds, equals(90));
    });

    test('computes bounded exponential network backoff with jitter', () {
      final policy = BackoffPolicy(
        baseDelaySeconds: 5,
        maxDelaySeconds: 300,
        jitterRatio: 0.2,
        random: Random(42),
      );

      final d1 = policy.computeNetworkDelay(1);
      final d2 = policy.computeNetworkDelay(2);
      final d3 = policy.computeNetworkDelay(3);
      final d10 = policy.computeNetworkDelay(10);

      expect(d1.inMilliseconds, inInclusiveRange(4000, 6000));
      expect(d2.inMilliseconds, inInclusiveRange(8000, 12000));
      expect(d3.inMilliseconds, inInclusiveRange(16000, 24000));
      expect(d10.inSeconds, lessThanOrEqualTo(300));
    });
  });

  group('AudioFocusPolicy & EventLogger redaction', () {
    test('continues on navigator duck and cleanly pauses/resumes on exclusive loss', () {
      const policy = AudioFocusPolicy();
      expect(
        policy.decide(CompetingAudioEventKind.duckStart),
        equals(AudioFocusAction.continueRecording),
      );
      expect(
        policy.decide(CompetingAudioEventKind.exclusiveLossStart),
        equals(AudioFocusAction.pauseCleanCutAndResumeAfter),
      );
      expect(
        policy.decide(CompetingAudioEventKind.exclusiveLossEnd),
        equals(AudioFocusAction.resumeRecording),
      );
    });

    test('redacts Bearer and htok_ secrets in log messages', () {
      final safe = HallEventLogger.sanitize(
        'Header Authorization: Bearer htok_secret_value_1234567890 failed',
      );
      expect(safe, isNot(contains('htok_secret_value')));
      expect(safe, contains('[REDACTED]'));
    });
  });
}
