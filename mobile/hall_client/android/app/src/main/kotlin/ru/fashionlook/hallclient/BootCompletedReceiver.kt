package ru.fashionlook.hallclient

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings

/**
 * Безопасное восстановление клиента-источника зала после перезагрузки устройства
 * с соблюдением ограничений Android 14+ (targetSdk=36):
 *
 * - Прямой запуск Foreground Service типа `microphone` из BroadcastReceiver (uidState=RCVR)
 *   запрещён ОС (SecurityException) — поэтому здесь FGS никогда не стартуется.
 * - Если у приложения есть законное исключение на фоновый запуск Activity (API < 29 или
 *   выдано разрешение SYSTEM_ALERT_WINDOW / canDrawOverlays), поднимается MainActivity (uidState=TOP),
 *   которая в onResume() запускает запись и microphone-FGS из разрешённого foreground-состояния.
 * - Иначе публикуется уведомление с иконкой `ic_stat_hall_mic` для мгновенного возобновления
 *   в одно касание (без фоновых крашей и краш-лупа).
 */
class BootCompletedReceiver : BroadcastReceiver() {

    companion object {
        const val BOOT_CHANNEL_ID = "hall_boot_resume_v1"
        const val BOOT_NOTIFICATION_ID = 1102
    }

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

        val canLaunchActivityFromBackground =
            Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(context)

        if (canLaunchActivityFromBackground) {
            context.startActivity(launchIntent)
            return
        }

        postBootResumeNotification(context, launchIntent)
    }

    private fun postBootResumeNotification(context: Context, launchIntent: Intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
            if (!granted) return
        }

        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ?: return

        val channel = NotificationChannel(
            BOOT_CHANNEL_ID,
            "Восстановление записи после перезагрузки",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Уведомление для запуска записи зала после перезагрузки телефона."
        }
        manager.createNotificationChannel(channel)

        val pendingIntent = PendingIntent.getActivity(
            context,
            BOOT_NOTIFICATION_ID,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = Notification.Builder(context, BOOT_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_hall_mic)
            .setContentTitle("Запись зала требует запуска после перезагрузки")
            .setContentText("Нажмите, чтобы возобновить фоновую запись зала.")
            .setCategory(Notification.CATEGORY_REMINDER)
            .setAutoCancel(true)
            .setOngoing(true)
            .setContentIntent(pendingIntent)
            .build()

        manager.notify(BOOT_NOTIFICATION_ID, notification)
    }
}
