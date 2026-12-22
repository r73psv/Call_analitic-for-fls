import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Хранилище секретов на базе Android Keystore (`EncryptedSharedPreferences`).
/// - Токен зала хранится строго в Keystore, не логируется и не попадает в бэкапы.
/// - PIN-код защиты от случайной остановки хранится только в виде salted SHA-256 хэша.
class SecureCredentialsStore {
  static const String _keyHallToken = 'hall_ingest_token_v1';
  static const String _keyStopPinHash = 'stop_pin_hash_v1';
  static const String _keyStopPinSalt = 'stop_pin_salt_v1';

  final FlutterSecureStorage _storage;

  SecureCredentialsStore({FlutterSecureStorage? storage})
      : _storage = storage ??
            const FlutterSecureStorage(
              aOptions: AndroidOptions(
                encryptedSharedPreferences: true,
                resetOnError: true,
              ),
            );

  Future<void> saveHallToken(String token) async {
    final trimmed = token.trim();
    if (trimmed.isEmpty) {
      throw ArgumentError('Токен зала не может быть пустым');
    }
    await _storage.write(key: _keyHallToken, value: trimmed);
  }

  Future<String?> readHallToken() async {
    final val = await _storage.read(key: _keyHallToken);
    if (val == null || val.trim().isEmpty) return null;
    return val.trim();
  }

  Future<void> deleteHallToken() async {
    await _storage.delete(key: _keyHallToken);
  }

  /// Сохраняет PIN остановки записи (4–8 цифр) в виде salted SHA-256.
  Future<void> saveStopPin(String pin) async {
    final trimmed = pin.trim();
    if (!isValidStopPinFormat(trimmed)) {
      throw ArgumentError('PIN должен содержать от 4 до 8 цифр');
    }
    final salt = _generateRandomSaltHex(16);
    final hash = _computeSaltedPinHash(trimmed, salt);
    await _storage.write(key: _keyStopPinSalt, value: salt);
    await _storage.write(key: _keyStopPinHash, value: hash);
  }

  Future<bool> hasStopPin() async {
    final hash = await _storage.read(key: _keyStopPinHash);
    return hash != null && hash.isNotEmpty;
  }

  /// Constant-time проверка введённого PIN-кода перед остановкой записи / сменой настроек.
  Future<bool> verifyStopPin(String candidatePin) async {
    final salt = await _storage.read(key: _keyStopPinSalt);
    final storedHash = await _storage.read(key: _keyStopPinHash);
    if (salt == null || storedHash == null || storedHash.isEmpty) {
      return false;
    }
    final candidateHash = _computeSaltedPinHash(candidatePin.trim(), salt);
    return _constantTimeEquals(candidateHash, storedHash);
  }

  static bool isValidStopPinFormat(String pin) {
    return RegExp(r'^\d{4,8}$').hasMatch(pin.trim());
  }

  static String _generateRandomSaltHex(int byteLength) {
    final rng = Random.secure();
    final bytes = List<int>.generate(byteLength, (_) => rng.nextInt(256));
    return bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
  }

  static String _computeSaltedPinHash(String pin, String salt) {
    final payload = utf8.encode('hall_stop_pin_v1:$salt:$pin');
    return sha256.convert(payload).toString();
  }

  static bool _constantTimeEquals(String a, String b) {
    final aBytes = utf8.encode(a);
    final bBytes = utf8.encode(b);
    if (aBytes.length != bBytes.length) return false;
    var diff = 0;
    for (var i = 0; i < aBytes.length; i++) {
      diff |= aBytes[i] ^ bBytes[i];
    }
    return diff == 0;
  }
}
