import 'package:shared_preferences/shared_preferences.dart';

import '../models/client_config.dart';

/// Хранилище несекретной конфигурации и операционных счётчиков в SharedPreferences.
/// Токен зала и PIN здесь НИКОГДА не сохраняются.
class HallConfigStorage {
  static const String keyConfig = 'hall_client_config_v1';
  static const String keySentCount = 'hall_client_sent_segments_v1';
  static const String keyLastHeartbeatAt = 'hall_client_last_heartbeat_v1';
  static const String keyAutoStartFlag = 'hall_client_auto_start_boot_v1';
  static const String keyRecordingDesired = 'hall_client_recording_desired_v1';
  static const String keySourceConfigured = 'hall_client_source_configured_v1';
  static const String keyHallDisplayTitle = 'hall_client_hall_title_v1';
  static const String keyBootFgsFailureCount = 'hall_client_boot_fgs_failures_v1';
  static const String keyLogFilePath = 'hall_client_log_path_v1';

  Future<HallClientConfig?> loadConfig() async {
    final prefs = await SharedPreferences.getInstance();
    return HallClientConfig.tryParseJson(prefs.getString(keyConfig));
  }

  Future<void> saveConfig(HallClientConfig config) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(keyConfig, config.toJsonString());
    // Флаги состояния для нативного BootCompletedReceiver.kt (с префиксом flutter. в SharedPreferences)
    await prefs.setBool(keyRecordingDesired, config.recordingDesired);
    await prefs.setBool(keySourceConfigured, config.isConfigured);
    await prefs.setString(keyHallDisplayTitle, config.displayHallTitle);
    await prefs.setBool(
      keyAutoStartFlag,
      config.autoStartOnBoot && config.recordingDesired && config.isConfigured,
    );
  }

  Future<int> loadSentCount() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getInt(keySentCount) ?? 0;
  }

  Future<int> incrementSentCount() async {
    final prefs = await SharedPreferences.getInstance();
    final next = (prefs.getInt(keySentCount) ?? 0) + 1;
    await prefs.setInt(keySentCount, next);
    return next;
  }

  Future<String?> loadLastHeartbeatAt() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(keyLastHeartbeatAt);
  }

  Future<void> saveLastHeartbeatAt(String isoUtc) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(keyLastHeartbeatAt, isoUtc);
  }

  Future<int> loadBootFgsFailureCount() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getInt(keyBootFgsFailureCount) ?? 0;
  }

  Future<int> incrementBootFgsFailureCount() async {
    final prefs = await SharedPreferences.getInstance();
    final next = (prefs.getInt(keyBootFgsFailureCount) ?? 0) + 1;
    await prefs.setInt(keyBootFgsFailureCount, next);
    return next;
  }

  Future<void> resetBootFgsFailureCount() async {
    final prefs = await SharedPreferences.getInstance();
    if ((prefs.getInt(keyBootFgsFailureCount) ?? 0) != 0) {
      await prefs.setInt(keyBootFgsFailureCount, 0);
    }
  }

  Future<void> saveLogFilePath(String path) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(keyLogFilePath, path);
  }
}
