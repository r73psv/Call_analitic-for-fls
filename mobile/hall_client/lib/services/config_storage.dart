import 'package:shared_preferences/shared_preferences.dart';

import '../models/client_config.dart';

/// Хранилище несекретной конфигурации и операционных счётчиков в SharedPreferences.
/// Токен зала и PIN здесь НИКОГДА не сохраняются.
class HallConfigStorage {
  static const String _keyConfig = 'hall_client_config_v1';
  static const String _keySentCount = 'hall_client_sent_segments_v1';
  static const String _keyLastHeartbeatAt = 'hall_client_last_heartbeat_v1';
  static const String _keyAutoStartFlag = 'hall_client_auto_start_boot_v1';

  Future<HallClientConfig?> loadConfig() async {
    final prefs = await SharedPreferences.getInstance();
    return HallClientConfig.tryParseJson(prefs.getString(_keyConfig));
  }

  Future<void> saveConfig(HallClientConfig config) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyConfig, config.toJsonString());
    // Флаг для нативного BootCompletedReceiver.kt
    await prefs.setBool(
      _keyAutoStartFlag,
      config.autoStartOnBoot && config.recordingDesired && config.isConfigured,
    );
  }

  Future<int> loadSentCount() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getInt(_keySentCount) ?? 0;
  }

  Future<int> incrementSentCount() async {
    final prefs = await SharedPreferences.getInstance();
    final next = (prefs.getInt(_keySentCount) ?? 0) + 1;
    await prefs.setInt(_keySentCount, next);
    return next;
  }

  Future<String?> loadLastHeartbeatAt() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_keyLastHeartbeatAt);
  }

  Future<void> saveLastHeartbeatAt(String isoUtc) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyLastHeartbeatAt, isoUtc);
  }
}
