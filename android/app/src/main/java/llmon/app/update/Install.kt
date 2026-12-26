package llmon.app.update

import android.Manifest
import android.app.Activity
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller.*
import android.content.pm.PackageManager
import android.os.Bundle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import llmon.app.MainActivity
import llmon.app.R
import llmon.app.ui.UpdateStep
import llmon.app.ui.UpdateStep.*
import java.io.File
import java.io.IOException

class InstallResult : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        Updater.current?.result(intent)
    }
}

internal class Install(private val app: Application) : Application.ActivityLifecycleCallbacks {
    private val installer = app.packageManager.packageInstaller
    private var sessionId: Int? = null
    val allowed get() = app.packageManager.canRequestPackageInstalls()

    // 收到广播时进程优先级也会上升，不能据此判断画面是否在前台。
    private var visible = 0
    val foreground get() = visible > 0
    init { app.registerActivityLifecycleCallbacks(this) }
    override fun onActivityStarted(activity: Activity) { visible++ }
    override fun onActivityStopped(activity: Activity) {
        visible--
        val updater = Updater.current ?: return
        if (!foreground && updater.state.value.step != NOT_ALLOWED) updater.leave()
    }
    override fun onActivityCreated(activity: Activity, state: Bundle?) {}
    override fun onActivityDestroyed(activity: Activity) {}
    override fun onActivityResumed(activity: Activity) {}
    override fun onActivityPaused(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}

    suspend fun submit(file: File, canCommit: () -> Boolean): UpdateStep {
        val params = SessionParams(SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(app.packageName)
            setSize(file.length())
            setRequireUserAction(SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        try {
            val id = installer.createSession(params)
            var committed = false
            try {
                installer.openSession(id).use { session ->
                    session.openWrite("base.apk", 0, file.length()).use { out ->
                        file.inputStream().use { it.copyTo(out) }
                        session.fsync(out)
                    }
                    return withContext(Dispatchers.Main.immediate) {
                        // 写入安装会话期间，用户仍然可以离开设置或开始启停。
                        if (!canCommit()) return@withContext READY
                        val result = Intent(app, InstallResult::class.java).setAction("${app.packageName}.install.$id")
                        val callback = PendingIntent.getBroadcast(app, id, result, PendingIntent.FLAG_MUTABLE)
                        session.commit(callback.intentSender)
                        committed = true
                        sessionId = id
                        INSTALLING
                    }
                }
            } finally {
                if (!committed) installer.abandonSession(id)
            }
        } catch (e: IOException) {
            return if (e.noSpace()) NO_SPACE else READY
        } catch (_: SecurityException) {
            return if (allowed) READY else NOT_ALLOWED
        }
    }

    fun result(intent: Intent): UpdateStep? {
        val id = sessionId ?: return null
        if (intent.action != "${app.packageName}.install.$id") return null
        val status = intent.getIntExtra(EXTRA_STATUS, STATUS_FAILURE)
        if (status == STATUS_PENDING_USER_ACTION) {
            val confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            if (foreground && confirm != null) {
                try {
                    app.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    return null
                } catch (_: ActivityNotFoundException) {
                    // 系统确认窗口不可用，保留安装包让用户重新点安装。
                }
            }
            installer.abandonSession(id)
            if (!foreground) notifyReady()
        }
        sessionId = null
        return when (status) {
            STATUS_SUCCESS -> null
            STATUS_FAILURE_STORAGE -> NO_SPACE
            STATUS_FAILURE_BLOCKED -> if (allowed) READY else NOT_ALLOWED
            else -> READY
        }
    }

    fun notifyReady() {
        if (app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val manager = app.getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return
        val channel = NotificationChannel("update", app.getString(R.string.update_channel), NotificationManager.IMPORTANCE_LOW)
        channel.setSound(null, null)
        manager.createNotificationChannel(channel)
        val open = Intent(app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val notification = Notification.Builder(app, channel.id)
            .setSmallIcon(R.drawable.ic_notice).setContentTitle(app.getString(R.string.update_ready))
            .setAutoCancel(true).setContentIntent(PendingIntent.getActivity(app, 0, open, PendingIntent.FLAG_IMMUTABLE))
        manager.notify("update", 1, notification.build())
    }
}
