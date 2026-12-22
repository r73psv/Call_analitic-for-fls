package ru.fashionlook.hallclient

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Автозапуск клиента-источника зала после перезагрузки устройства (ТЗ п. 3.1, приёмка п. 7).
 * Проверяет несекретный флаг `flutter.hall_client_auto_start_boot_v1` в SharedPreferences
 * и автоматически поднимает приложение, которое сразу восстанавливает Foreground Service и запись.
 */
class BootCompletedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        val supported = action == Intent.ACTION_BOOT_COMPLETED ||
            action == "android.intent.action.QUICKBOOT_POWERON" ||
            action == Intent.ACTION_MY_PACKAGE_REPLACED
        if (!supported) return

        val prefs = context.getSharedPreferences(
            "FlutterSharedPreferences",
            Context.MODE_PRIVATE
        )
        val shouldAutoStart = prefs.getBoolean("flutter.hall_client_auto_start_boot_v1", false)
        if (!shouldAutoStart) return

        val launchIntent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra("started_from_boot", true)
        }
        try {
            context.startActivity(launchIntent)
        } catch (_: Throwable) {
            // На Android 14+ фоновый запуск Activity может ограничиваться;
            // параллельно flutter_foreground_task(autoRunOnBoot: true) поднимает ForegroundService напрямую.
        }
    }
}
