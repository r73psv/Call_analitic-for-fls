import 'package:material_ui/material_ui.dart';
import 'package:permission_handler/permission_handler.dart';

import '../models/client_config.dart';
import '../services/hall_foreground_service.dart';
import '../services/secure_credentials_store.dart';

/// Экран первичной настройки и обновления токена (ТЗ п. 3.6).
/// Поля: адрес сервера, токен зала (сохраняется в Android Keystore),
/// имя/ID источника (`source_id`) и PIN защиты от случайной остановки.
class SetupScreen extends StatefulWidget {
  final HallRecorderController controller;
  final bool isTokenRenewal;

  const SetupScreen({
    super.key,
    required this.controller,
    this.isTokenRenewal = false,
  });

  @override
  State<SetupScreen> createState() => _SetupScreenState();
}

class _SetupScreenState extends State<SetupScreen> {
  final _formKey = GlobalKey<FormState>();
  late final TextEditingController _serverUrlCtrl;
  final _tokenCtrl = TextEditingController();
  late final TextEditingController _sourceIdCtrl;
  late final TextEditingController _sourceNameCtrl;
  final _pinCtrl = TextEditingController();
  final _pinConfirmCtrl = TextEditingController();

  bool _keepScreenOn = true;
  bool _autoStartOnBoot = true;
  bool _obscureToken = true;
  bool _submitting = false;
  bool _hasExistingPin = false;
  bool _permissionPermanentlyDenied = false;
  String? _errorText;
  String? _infoText;

  @override
  void initState() {
    super.initState();
    final existing = widget.controller.snapshot.config;
    _serverUrlCtrl = TextEditingController(
      text: existing?.serverBaseUrl ??
          HallClientConfig.buildTimeDefaultServerUrl,
    );
    _sourceIdCtrl = TextEditingController(
      text: existing?.sourceId ?? 'android_hall_01',
    );
    _sourceNameCtrl = TextEditingController(
      text: existing?.sourceName ?? 'Телефон зала',
    );
    _keepScreenOn = existing?.keepScreenOn ?? true;
    _autoStartOnBoot = existing?.autoStartOnBoot ?? true;
    _loadPinFlag();
  }

  Future<void> _loadPinFlag() async {
    final hasPin = await widget.controller.hasStopPin();
    if (mounted) {
      setState(() => _hasExistingPin = hasPin);
    }
  }

  @override
  void dispose() {
    _serverUrlCtrl.dispose();
    _tokenCtrl.dispose();
    _sourceIdCtrl.dispose();
    _sourceNameCtrl.dispose();
    _pinCtrl.dispose();
    _pinConfirmCtrl.dispose();
    super.dispose();
  }

  Future<bool> _ensurePermissions() async {
    final mic = await Permission.microphone.request();
    if (!mounted) return false;
    if (!mic.isGranted) {
      setState(() {
        _permissionPermanentlyDenied = mic.isPermanentlyDenied;
        _errorText =
            'Запись не запущена: требуется разрешение на микрофон (RECORD_AUDIO).';
      });
      return false;
    }

    // Android 13+ (API 33+): без POST_NOTIFICATIONS уведомление FGS молча скрывается системой.
    // Если пользователь отказал — не стартуем FGS и показываем понятную причину.
    final notif = await Permission.notification.request();
    if (!mounted) return false;
    if (!notif.isGranted) {
      setState(() {
        _permissionPermanentlyDenied = notif.isPermanentlyDenied;
        _errorText =
            'Запись не запущена: требуется разрешение на уведомления (POST_NOTIFICATIONS, Android 13+). '
            'Без него постоянное уведомление сервиса не отображается.';
      });
      return false;
    }

    if (_permissionPermanentlyDenied) {
      setState(() => _permissionPermanentlyDenied = false);
    }
    return true;
  }

  Future<void> _openPermissionSettings() async {
    await openAppSettings();
  }

  Future<void> _onVerifyAndStart() async {
    if (!_formKey.currentState!.validate()) return;
    if (!await _ensurePermissions()) return;

    setState(() {
      _submitting = true;
      _errorText = null;
      _infoText = 'Проверка токена через /api/hall/ingest/verify...';
    });

    final pinToSave = _pinCtrl.text.trim();
    final res = await widget.controller.verifyAndSaveConfiguration(
      serverBaseUrl: _serverUrlCtrl.text.trim(),
      token: _tokenCtrl.text.trim(),
      sourceId: _sourceIdCtrl.text.trim(),
      sourceName: _sourceNameCtrl.text.trim(),
      stopPin: pinToSave.isNotEmpty ? pinToSave : null,
      keepScreenOn: _keepScreenOn,
      autoStartOnBoot: _autoStartOnBoot,
    );

    if (!mounted) return;

    if (!res.valid) {
      setState(() {
        _submitting = false;
        _infoText = null;
        _errorText = res.errorMessage ?? 'Проверка токена не пройдена.';
      });
      return;
    }

    await widget.controller.startRecordingLoop(verifyFirst: false);
    if (!mounted) return;

    if (Navigator.of(context).canPop()) {
      Navigator.of(context).pop();
    } else {
      setState(() {
        _submitting = false;
        _infoText = null;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final pinRequired = !_hasExistingPin;

    return Scaffold(
      appBar: AppBar(
        title: Text(
          widget.isTokenRenewal
              ? 'Обновление токена зала'
              : 'Настройка источника зала',
        ),
      ),
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Form(
            key: _formKey,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (widget.isTokenRenewal)
                  Container(
                    padding: const EdgeInsets.all(14),
                    margin: const EdgeInsets.only(bottom: 16),
                    decoration: BoxDecoration(
                      color: Colors.red.shade50,
                      border: Border.all(color: Colors.red.shade300),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: const Text(
                      'Прежний токен отозван (HTTP 401). Выпустите новый токен в админке '
                      'и вставьте его ниже — накопленная очередь будет автоматически догружена.',
                    ),
                  ),
                TextFormField(
                  controller: _serverUrlCtrl,
                  keyboardType: TextInputType.url,
                  decoration: const InputDecoration(
                    labelText: 'Адрес сервера (базовый URL)',
                    hintText: 'https://callqa.example.com',
                    border: OutlineInputBorder(),
                  ),
                  validator: (val) {
                    if (val == null || !isValidServerBaseUrl(val)) {
                      return 'Укажите корректный URL (https://...)';
                    }
                    return null;
                  },
                ),
                const SizedBox(height: 16),
                TextFormField(
                  controller: _tokenCtrl,
                  obscureText: _obscureToken,
                  autocorrect: false,
                  enableSuggestions: false,
                  decoration: InputDecoration(
                    labelText: 'Токен зала (одноразовый из админки)',
                    hintText: 'htok_...',
                    helperText:
                        'Сохраняется в Android Keystore, не попадает в логи и бэкапы.',
                    border: const OutlineInputBorder(),
                    suffixIcon: IconButton(
                      icon: Icon(
                        _obscureToken ? Icons.visibility : Icons.visibility_off,
                      ),
                      onPressed: () =>
                          setState(() => _obscureToken = !_obscureToken),
                    ),
                  ),
                  validator: (val) {
                    if (val == null || val.trim().length < 8) {
                      return 'Вставьте действующий токен подключения зала';
                    }
                    return null;
                  },
                ),
                const SizedBox(height: 16),
                TextFormField(
                  controller: _sourceIdCtrl,
                  autocorrect: false,
                  decoration: const InputDecoration(
                    labelText: 'Идентификатор источника (source_id)',
                    hintText: 'android_hall1_01',
                    helperText: 'Латиница в нижнем регистре, цифры, "_" и "-"',
                    border: OutlineInputBorder(),
                  ),
                  validator: (val) {
                    final slug = normalizeSourceSlug(val ?? '');
                    if (!isValidContractSlug(slug)) {
                      return 'Укажите корректный source_id (a-z, 0-9, _, -)';
                    }
                    return null;
                  },
                ),
                const SizedBox(height: 16),
                TextFormField(
                  controller: _sourceNameCtrl,
                  decoration: const InputDecoration(
                    labelText: 'Отображаемое имя источника',
                    hintText: 'Телефон Зал 1',
                    border: OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 20),
                Text(
                  pinRequired
                      ? 'PIN для остановки записи (обязательно)'
                      : 'Сменить PIN для остановки записи (опционально)',
                  style: theme.textTheme.titleSmall,
                ),
                const SizedBox(height: 8),
                TextFormField(
                  controller: _pinCtrl,
                  obscureText: true,
                  keyboardType: TextInputType.number,
                  maxLength: 8,
                  decoration: const InputDecoration(
                    labelText: 'PIN-код (4–8 цифр)',
                    helperText:
                        'Запрещает случайную остановку записи на телефоне в зале.',
                    border: OutlineInputBorder(),
                  ),
                  validator: (val) {
                    final trimmed = (val ?? '').trim();
                    if (pinRequired && trimmed.isEmpty) {
                      return 'Задайте PIN-код из 4–8 цифр';
                    }
                    if (trimmed.isNotEmpty &&
                        !SecureCredentialsStore.isValidStopPinFormat(trimmed)) {
                      return 'PIN должен состоять из 4–8 цифр';
                    }
                    return null;
                  },
                ),
                const SizedBox(height: 8),
                TextFormField(
                  controller: _pinConfirmCtrl,
                  obscureText: true,
                  keyboardType: TextInputType.number,
                  maxLength: 8,
                  decoration: const InputDecoration(
                    labelText: 'Повторите PIN-код',
                    border: OutlineInputBorder(),
                  ),
                  validator: (val) {
                    if (_pinCtrl.text.trim().isNotEmpty &&
                        (val ?? '').trim() != _pinCtrl.text.trim()) {
                      return 'PIN-коды не совпадают';
                    }
                    return null;
                  },
                ),
                const SizedBox(height: 8),
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Не гасить экран на зарядке'),
                  subtitle: const Text('Рекомендуется для стационарного телефона в зале'),
                  value: _keepScreenOn,
                  onChanged: (v) => setState(() => _keepScreenOn = v),
                ),
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Автозапуск после перезагрузки'),
                  subtitle: const Text('Восстанавливать запись через BOOT_COMPLETED'),
                  value: _autoStartOnBoot,
                  onChanged: (v) => setState(() => _autoStartOnBoot = v),
                ),
                const SizedBox(height: 12),
                if (_errorText != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Text(
                          _errorText!,
                          style: TextStyle(
                            color: theme.colorScheme.error,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        if (_permissionPermanentlyDenied) ...[
                          const SizedBox(height: 8),
                          OutlinedButton.icon(
                            onPressed: _openPermissionSettings,
                            icon: const Icon(Icons.settings),
                            label: const Text('Открыть настройки разрешений'),
                          ),
                        ],
                      ],
                    ),
                  ),
                if (_infoText != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 12),
                    child: Text(_infoText!),
                  ),
                FilledButton.icon(
                  onPressed: _submitting ? null : _onVerifyAndStart,
                  icon: _submitting
                      ? const SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Icon(Icons.verified_user),
                  label: const Text('Проверить токен и запустить запись'),
                  style: FilledButton.styleFrom(
                    padding: const EdgeInsets.symmetric(vertical: 16),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
