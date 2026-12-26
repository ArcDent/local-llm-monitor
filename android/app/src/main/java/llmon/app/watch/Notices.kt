package llmon.app.watch

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import llmon.app.MainActivity
import llmon.app.R
import llmon.app.core.AlertKind
import llmon.app.core.Delivery
import llmon.app.core.Notice
import llmon.app.core.Plan

private const val channel = "alerts"
private const val noticeId = 2

class Notices(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    internal fun withdrawUnbound(ids: Set<String>) {
        for (item in manager.activeNotifications) {
            if (item.id == noticeId && item.tag !in ids) manager.cancel(item.tag, noticeId)
        }
    }

    fun apply(plan: Plan) {
        val (withdrawn, pending) = plan.notices.partition { it.delivery == Delivery.WITHDRAW }
        for (notice in withdrawn) manager.cancel(notice.machineId, noticeId)
        if (pending.isEmpty() || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED ||
            !manager.areNotificationsEnabled()) return

        manager.createNotificationChannel(NotificationChannel(channel, context.getString(R.string.alert_channel),
            NotificationManager.IMPORTANCE_DEFAULT))
        for (notice in pending) {
            val id = notice.machineId
            val update = notice.delivery == Delivery.UPDATE
            if (update && manager.activeNotifications.none { it.id == noticeId && it.tag == id }) continue
            val builder = Notification.Builder(context, channel)
                .setSmallIcon(R.drawable.ic_notice).setWhen(notice.at)
                .setContentTitle(notice.title).setContentText(notice.text)
                .setAllowSystemGeneratedContextualActions(false)
                .setOnlyAlertOnce(update).setAutoCancel(true).setContentIntent(open(notice))
            if (notice.entries.size > 1) {
                val lines = Notification.InboxStyle()
                for (entry in notice.entries) lines.addLine("${entry.title} · ${entry.text}")
                builder.setStyle(lines)
            } else {
                builder.setStyle(Notification.BigTextStyle().bigText(notice.text))
            }
            manager.notify(id, noticeId, builder.build())
        }
    }

    private fun open(notice: Notice): PendingIntent {
        val one = notice.entries.singleOrNull()
        val target = Target(notice.machineId, one?.instanceId, one?.kind == AlertKind.HOT)
        val intent = Intent(context, MainActivity::class.java).putTarget(target)
            // 系统匹配 PendingIntent 时不看附带的数据，两台机器要用不同的动作。
            .setAction("${context.packageName}.alert.${target.machineId}")
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
}
