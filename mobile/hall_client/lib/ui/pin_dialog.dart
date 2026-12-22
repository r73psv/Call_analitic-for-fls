import 'package:material_ui/material_ui.dart';

/// Модальный диалог подтверждения PIN-кода для защиты от случайной остановки записи
/// или несанкционированного изменения настроек на телефоне в зале (ТЗ п. 3.7).
class PinVerifyDialog extends StatefulWidget {
  final String title;
  final String subtitle;
  final Future<bool> Function(String pin) onVerify;

  const PinVerifyDialog({
    super.key,
    required this.title,
    required this.subtitle,
    required this.onVerify,
  });

  static Future<String?> show(
    BuildContext context, {
    required String title,
    required String subtitle,
    required Future<bool> Function(String pin) onVerify,
  }) {
    return showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (_) => PinVerifyDialog(
        title: title,
        subtitle: subtitle,
        onVerify: onVerify,
      ),
    );
  }

  @override
  State<PinVerifyDialog> createState() => _PinVerifyDialogState();
}

class _PinVerifyDialogState extends State<PinVerifyDialog> {
  final _pinController = TextEditingController();
  bool _checking = false;
  String? _error;

  @override
  void dispose() {
    _pinController.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final pin = _pinController.text.trim();
    if (pin.length < 4) {
      setState(() => _error = 'Введите PIN (от 4 до 8 цифр).');
      return;
    }
    setState(() {
      _checking = true;
      _error = null;
    });
    final ok = await widget.onVerify(pin);
    if (!mounted) return;
    if (ok) {
      Navigator.of(context).pop(pin);
    } else {
      setState(() {
        _checking = false;
        _error = 'Неверный PIN-код.';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(widget.title),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(widget.subtitle),
          const SizedBox(height: 16),
          TextField(
            controller: _pinController,
            obscureText: true,
            keyboardType: TextInputType.number,
            maxLength: 8,
            autofocus: true,
            decoration: InputDecoration(
              labelText: 'PIN-код',
              border: const OutlineInputBorder(),
              errorText: _error,
            ),
            onSubmitted: (_) => _submit(),
          ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: _checking ? null : () => Navigator.of(context).pop(null),
          child: const Text('Отмена'),
        ),
        FilledButton(
          onPressed: _checking ? null : _submit,
          child: _checking
              ? const SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : const Text('Подтвердить'),
        ),
      ],
    );
  }
}
