package ru.fashionlook.hallclient

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    companion object {
        const val BOOT_CHANNEL_NAME = "ru.fashionlook.hallclient/boot"
    }

    private var bootChannel: MethodChannel? = null
    private var pendingBootLaunch: Boolean = false

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        pendingBootLaunch = isBootResumeIntent(intent)

        val channel = MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            BOOT_CHANNEL_NAME
        )
        channel.setMethodCallHandler { call, result ->
            when (call.method) {
                "consumeBootLaunch" -> {
                    val launched = pendingBootLaunch
                    pendingBootLaunch = false
                    result.success(launched)
                }
                "canDrawOverlays" -> {
                    val allowed = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q ||
                        Settings.canDrawOverlays(this)
                    result.success(allowed)
                }
                else -> result.notImplemented()
            }
        }
        bootChannel = channel
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)

        if (isBootResumeIntent(intent)) {
            cancelBootNotifications()
            val oneTap = intent.getBooleanExtra(BootCompletedReceiver.EXTRA_ONE_TAP_RESUME, false)
            bootChannel?.invokeMethod(
                "onBootResumeRequested",
                mapOf(
                    "startedFromBoot" to true,
                    "oneTap" to oneTap
                )
            )
        }
    }

    override fun onResume() {
        super.onResume()
        cancelBootNotifications()
    }

    private fun isBootResumeIntent(target: Intent?): Boolean {
        if (target == null) return false
        return target.getBooleanExtra(BootCompletedReceiver.EXTRA_STARTED_FROM_BOOT, false) ||
            target.getBooleanExtra(BootCompletedReceiver.EXTRA_ONE_TAP_RESUME, false)
    }

    private fun cancelBootNotifications() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ?: return
        manager.cancel(BootCompletedReceiver.BOOT_NOTIFICATION_ID)
        manager.cancel(BootCompletedReceiver.BOOT_PERMISSION_NOTIFICATION_ID)
    }
}
