package ru.fashionlook.hallclient

import android.Manifest
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import java.io.File
import java.time.Instant

/**
 * Надёжное восстановление клиента-источника зала после перезагрузки устройства
 * с честным соблюдением ограничений Android 13 / 14 / 15+ (targetSdk=36):
 *
 * - Проверяет сохранённое состояние до перезагрузки: если оператор остановил запись по PIN
 *   (`recording_desired == false`), источник не настроен или автозапуск отключён —
 *   ресивер завершается без запуска и фиксирует причину в `hall_client.log`.
 * - До любых попыток старта проверяет разрешения `POST_NOTIFICATIONS` (Android 13+) и
 *   `RECORD_AUDIO`. При отсутствии `RECORD_AUDIO` публикует уведомление с причиной и
 *   кнопкой перехода в системные настройки приложения.
 * - Прямой запуск микрофонного FGS из BroadcastReceiver (uidState=RCVR) на Android 14+ / 15+
 *   заблокирован политикой while-in-use / BOOT_COMPLETED — поэтому здесь FGS напрямую
 *   не стартуется (защита от SecurityException и краш-лупа).
 * - Если у приложения есть законное исключение на фоновый запуск Activity (API < 29 или
 *   выдано разрешение `SYSTEM_ALERT_WINDOW` / `canDrawOverlays`) и не сработал предохранитель
 *   повторных сбоев FGS, поднимается `MainActivity` (uidState=TOP), которая в `onResume()`
 *   запускает микрофонный FGS и запись из разрешённого foreground-контекста.
 * - Иначе (Android 10–15 без `SYSTEM_ALERT_WINDOW`, либо при заблокированном экране / срабатывании
 *   защиты от краш-лупа) публикуется high-priority уведомление «запустить в одно касание».
 */
class BootCompletedReceiver : BroadcastReceiver() {

    companion object {
        private const val TAG = "HallBootReceiver"
        private const val FLUTTER_PREFS = "FlutterSharedPreferences"

        const val KEY_CONFIG_JSON = "flutter.hall_client_config_v1"
        const val KEY_AUTO_START_FLAG = "flutter.hall_client_auto_start_boot_v1"
        const val KEY_RECORDING_DESIRED = "flutter.hall_client_recording_desired_v1"
        const val KEY_SOURCE_CONFIGURED = "flutter.hall_client_source_configured_v1"
        const val KEY_HALL_DISPLAY_TITLE = "flutter.hall_client_hall_title_v1"
        const val KEY_BOOT_FGS_FAILURES = "flutter.hall_client_boot_fgs_failures_v1"
        const val KEY_LOG_FILE_PATH = "flutter.hall_client_log_path_v1"

        const val EXTRA_STARTED_FROM_BOOT = "started_from_boot"
        const val EXTRA_ONE_TAP_RESUME = "one_tap_resume"

        const val BOOT_CHANNEL_ID = "hall_boot_resume_v1"
        const val BOOT_NOTIFICATION_ID = 1102
        const val BOOT_PERMISSION_NOTIFICATION_ID = 1103
        const val BOOT_SETTINGS_REQUEST_CODE = 1104

        const val MAX_BOOT_FGS_FAILURES = 2
        private const val MAX_LOG_FILE_BYTES = 2L * 1024L * 1024L
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        val supported = action == Intent.ACTION_BOOT_COMPLETED ||
            action == "android.intent.action.QUICKBOOT_POWERON" ||
            action == Intent.ACTION_MY_PACKAGE_REPLACED
        if (!supported) return

        val prefs = context.getSharedPreferences(FLUTTER_PREFS, Context.MODE_PRIVATE)
        val autoStartEnabled = prefs.getBoolean(KEY_AUTO_START_FLAG, false)
        val recordingDesired = if (prefs.contains(KEY_RECORDING_DESIRED)) {
            prefs.getBoolean(KEY_RECORDING_DESIRED, false)
        } else {
            autoStartEnabled
        }
        val sourceConfigured = if (prefs.contains(KEY_SOURCE_CONFIGURED)) {
            prefs.getBoolean(KEY_SOURCE_CONFIGURED, false)
        } else {
            !prefs.getString(KEY_CONFIG_JSON, null).isNullOrBlank()
        }
        val hallTitle = prefs.getString(KEY_HALL_DISPLAY_TITLE, null)?.takeIf { it.isNotBlank() }
        val bootFgsFailures = (prefs.all[KEY_BOOT_FGS_FAILURES] as? Number)?.toInt() ?: 0

        if (!sourceConfigured) {
            appendClientLog(
                context = context,
                prefs = prefs,
                level = "INFO",
                eventCode = "boot_skipped_unconfigured",
                message = "Получен $action (API ${Build.VERSION.SDK_INT}): источник не настроен — автозапуск пропущен."
            )
            return
        }

        if (!recordingDesired) {
            appendClientLog(
                context = context,
                prefs = prefs,
                level = "INFO",
                eventCode = "boot_skipped_manual_stop",
                message = "Получен $action (API ${Build.VERSION.SDK_INT}): запись была остановлена оператором до перезагрузки — автозапуск пропущен."
            )
            return
        }

        if (!autoStartEnabled) {
            appendClientLog(
                context = context,
                prefs = prefs,
                level = "INFO",
                eventCode = "boot_skipped_autostart_disabled",
                message = "Получен $action (API ${Build.VERSION.SDK_INT}): автозапуск после перезагрузки отключён в настройках."
            )
            return
        }

        // 1. Android 13+ (API 33+): обязательная проверка POST_NOTIFICATIONS до любых стартов/уведомлений.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val notifGranted = context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
            if (!notifGranted) {
                appendClientLog(
                    context = context,
                    prefs = prefs,
                    level = "ERROR",
                    eventCode = "boot_notification_permission_missing",
                    message = "Отказ автозапуска после $action (API ${Build.VERSION.SDK_INT}): отсутствует разрешение POST_NOTIFICATIONS. Откройте приложение и выдайте доступ к уведомлениям в настройках Android."
                )
                return
            }
        }

        // 2. Обязательная проверка RECORD_AUDIO до запуска записи / микрофонного FGS.
        val micGranted = context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (!micGranted) {
            val reason = "Нет разрешения на микрофон (RECORD_AUDIO). Откройте настройки и предоставьте доступ."
            appendClientLog(
                context = context,
                prefs = prefs,
                level = "ERROR",
                eventCode = "boot_mic_permission_missing",
                message = "Отказ автозапуска после $action (API ${Build.VERSION.SDK_INT}): $reason"
            )
            postMissingPermissionNotification(context, hallTitle, reason)
            return
        }

        val launchIntent = buildLaunchIntent(context, oneTap = false)
        val oneTapIntent = buildLaunchIntent(context, oneTap = true)

        // 3. Предохранитель от краш-лупа: после повторных ошибок старта FGS на загрузке не поднимаем Activity в фоне.
        if (bootFgsFailures >= MAX_BOOT_FGS_FAILURES) {
            appendClientLog(
                context = context,
                prefs = prefs,
                level = "WARN",
                eventCode = "boot_crash_guard_fallback",
                message = "После $action (API ${Build.VERSION.SDK_INT}) зафиксировано $bootFgsFailures сбоя(ев) старта FGS — автооткрытие отключено (защита от краш-лупа), показано уведомление запуска в одно касание."
            )
            postBootResumeNotification(
                context = context,
                launchIntent = oneTapIntent,
                hallTitle = hallTitle,
                contentText = "Предыдущий автостарт завершился сбоем. Нажмите для ручного запуска записи."
            )
            return
        }

        // 4. Честная проверка политики Android по фоновому запуску:
        //    - API < 29 или выданное разрешение SYSTEM_ALERT_WINDOW (canDrawOverlays):
        //      законно открываем MainActivity (uidState=TOP) -> старт microphone-FGS из foreground.
        //    - Android 10–15 без SYSTEM_ALERT_WINDOW:
        //      Android 14+ (while-in-use) и Android 15+ (запрет microphone-FGS из BOOT_COMPLETED)
        //      блокируют фоновый старт — используем high-priority уведомление «запустить в одно касание».
        val canLaunchActivityFromBackground =
            Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(context)
        val keyguardManager = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        val isDeviceLocked = keyguardManager?.isKeyguardLocked == true

        if (canLaunchActivityFromBackground) {
            appendClientLog(
                context = context,
                prefs = prefs,
                level = "INFO",
                eventCode = "boot_activity_launch",
                message = "После $action (API ${Build.VERSION.SDK_INT}): запуск MainActivity для автовозобновления записи в foreground (overlay=${Settings.canDrawOverlays(context)}, keyguardLocked=$isDeviceLocked)."
            )
            context.startActivity(launchIntent)
            if (isDeviceLocked) {
                appendClientLog(
                    context = context,
                    prefs = prefs,
                    level = "INFO",
                    eventCode = "boot_locked_screen_fallback_notice",
                    message = "Экран заблокирован после перезагрузки: продублировано уведомление для возобновления в одно касание."
                )
                postBootResumeNotification(
                    context = context,
                    launchIntent = oneTapIntent,
                    hallTitle = hallTitle,
                    contentText = "Разблокируйте телефон или нажмите, чтобы возобновить запись зала."
                )
            }
            return
        }

        val policyReason = when {
            Build.VERSION.SDK_INT >= 35 ->
                "Android 15+ запрещает старт microphone-FGS из BOOT_COMPLETED"
            Build.VERSION.SDK_INT >= 34 ->
                "Android 14 ограничивает while-in-use microphone-FGS из фона"
            else ->
                "Android ${Build.VERSION.SDK_INT} ограничивает фоновый запуск Activity без SYSTEM_ALERT_WINDOW"
        }
        appendClientLog(
            context = context,
            prefs = prefs,
            level = "INFO",
            eventCode = "boot_fallback_one_tap_notification",
            message = "После $action (API ${Build.VERSION.SDK_INT}): $policyReason — показано high-priority уведомление для запуска в одно касание."
        )
        postBootResumeNotification(
            context = context,
            launchIntent = oneTapIntent,
            hallTitle = hallTitle,
            contentText = "Нажмите, чтобы возобновить фоновую запись зала в одно касание."
        )
    }

    private fun buildLaunchIntent(context: Context, oneTap: Boolean): Intent {
        return Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra(EXTRA_STARTED_FROM_BOOT, true)
            putExtra(EXTRA_ONE_TAP_RESUME, oneTap)
        }
    }

    private fun ensureBootChannel(manager: NotificationManager) {
        val channel = NotificationChannel(
            BOOT_CHANNEL_ID,
            "Восстановление записи после перезагрузки",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Уведомления для запуска записи зала и проверки разрешений после перезагрузки телефона."
        }
        manager.createNotificationChannel(channel)
    }

    private fun postBootResumeNotification(
        context: Context,
        launchIntent: Intent,
        hallTitle: String?,
        contentText: String
    ) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ?: return
        ensureBootChannel(manager)

        val pendingIntent = PendingIntent.getActivity(
            context,
            BOOT_NOTIFICATION_ID,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val title = if (hallTitle != null) {
            "Запустить запись зала «$hallTitle»"
        } else {
            "Запись зала требует запуска после перезагрузки"
        }

        val notification = Notification.Builder(context, BOOT_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_hall_mic)
            .setContentTitle(title)
            .setContentText(contentText)
            .setStyle(Notification.BigTextStyle().bigText(contentText))
            .setCategory(Notification.CATEGORY_REMINDER)
            .setAutoCancel(true)
            .setOngoing(true)
            .setContentIntent(pendingIntent)
            .build()

        manager.notify(BOOT_NOTIFICATION_ID, notification)
    }

    private fun postMissingPermissionNotification(
        context: Context,
        hallTitle: String?,
        reason: String
    ) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ?: return
        ensureBootChannel(manager)

        val openAppIntent = PendingIntent.getActivity(
            context,
            BOOT_PERMISSION_NOTIFICATION_ID,
            buildLaunchIntent(context, oneTap = false),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val settingsIntent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", context.packageName, null)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val settingsPendingIntent = PendingIntent.getActivity(
            context,
            BOOT_SETTINGS_REQUEST_CODE,
            settingsIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val settingsAction = Notification.Action.Builder(
            Icon.createWithResource(context, R.drawable.ic_stat_hall_mic),
            "Открыть настройки",
            settingsPendingIntent
        ).build()

        val title = if (hallTitle != null) {
            "Запись «$hallTitle» не возобновлена: нет разрешения"
        } else {
            "Запись зала не возобновлена: нет разрешения"
        }

        val notification = Notification.Builder(context, BOOT_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_hall_mic)
            .setContentTitle(title)
            .setContentText(reason)
            .setStyle(Notification.BigTextStyle().bigText(reason))
            .setCategory(Notification.CATEGORY_ERROR)
            .setAutoCancel(true)
            .setContentIntent(openAppIntent)
            .addAction(settingsAction)
            .build()

        manager.notify(BOOT_PERMISSION_NOTIFICATION_ID, notification)
    }

    private fun appendClientLog(
        context: Context,
        prefs: SharedPreferences,
        level: String,
        eventCode: String,
        message: String
    ) {
        when (level) {
            "ERROR" -> Log.e(TAG, "[$eventCode] $message")
            "WARN" -> Log.w(TAG, "[$eventCode] $message")
            else -> Log.i(TAG, "[$eventCode] $message")
        }

        val savedPath = prefs.getString(KEY_LOG_FILE_PATH, null)?.takeIf { it.isNotBlank() }
        val logFile = if (savedPath != null) {
            File(savedPath)
        } else {
            File(File(context.filesDir, "logs"), "hall_client.log")
        }

        val parentDir = logFile.parentFile
        if (parentDir != null && !parentDir.exists()) {
            parentDir.mkdirs()
        }
        if (parentDir == null || !parentDir.exists() || !parentDir.canWrite()) {
            return
        }

        if (logFile.exists() && logFile.length() >= MAX_LOG_FILE_BYTES) {
            val rotated = File("${logFile.path}.prev")
            if (rotated.exists()) {
                rotated.delete()
            }
            logFile.renameTo(rotated)
        }

        val line = "[${Instant.now()}] [$level] [$eventCode] $message\n"
        logFile.appendText(line, Charsets.UTF_8)
    }
}
