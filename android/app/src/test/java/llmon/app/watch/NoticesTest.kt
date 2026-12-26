package llmon.app.watch

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import llmon.app.MainActivity
import llmon.app.core.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
class NoticesTest {
    private val app = RuntimeEnvironment.getApplication().also { shadowOf(it).grantPermissions(Manifest.permission.POST_NOTIFICATIONS) }
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val notices = Notices(app)
    private val healthy = Checked("Aa", "home-linux", Wire.Alerts(1, true, emptyList(), emptyList()))
    private val issues = listOf(
        Triple(AlertKind.FAILED, "chatbot 启动失败", "显存不足，还差 2.6 GB"),
        Triple(AlertKind.CRASH_LOOP, "chatbot 反复崩溃", "自动重启 5 次后仍然失败"),
        Triple(AlertKind.EXITED, "chatbot 意外退出", "生产实例已停止，请查看日志"),
        Triple(AlertKind.QUEUE, "chatbot 在排队", "3 个请求正在排队，已持续 40 秒"),
        Triple(AlertKind.SLOW, "chatbot 首 token 延迟变慢", "现在是 3.2 秒，是平时的 3 倍"),
    )
    private val hot = healthy.copy(gpus = Wire.latest("""{"ts":1,"gpus":[{"id":"card","index":0,"temperature_c":87}]}""").gpus)
    private var memory = Memory()
    private var time = 0L

    private fun failed(count: Int = 1) = healthy.copy(alerts = healthy.alerts!!.copy(alerts =
        issues.take(count).map { (kind, _, text) -> Wire.Issue(kind.name, kind, "a", "chatbot", 1, text) }))

    private fun check(vararg results: Checked) {
        val plan = Watch.plan(memory, results.toList(), Prefs(), ++time)
        memory = plan.memory
        notices.apply(plan)
    }

    private fun item(id: String = "Aa") = manager.activeNotifications.single { it.tag == id }.notification

    private fun verify(target: Target, title: String, text: String) {
        val n = item(target.machineId)
        assertEquals(title, n.extras.getString(Notification.EXTRA_TITLE))
        assertEquals(text, n.extras.getString(Notification.EXTRA_TEXT))
        assertEquals(text, n.extras.getString(Notification.EXTRA_BIG_TEXT))
        assertEquals(0, n.flags and Notification.FLAG_ONLY_ALERT_ONCE)
        assertTrue(n.actions.isNullOrEmpty())
        assertFalse(n.allowSystemGeneratedContextualActions)
        val intent = shadowOf(n.contentIntent).savedIntent
        assertEquals(MainActivity::class.java.name, intent.component!!.className)
        assertEquals(target, intent.target())
        val flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        assertEquals(flags, intent.flags and flags)
    }

    @Test fun sevenMessagesAndTwoIndependentDestinations() {
        // 两个编号的字符串散列值相同，不能拿散列值区分两次点击。
        for ((kind, title, text) in issues) {
            val issue = Wire.Issue(kind.name, kind, "a", "chatbot", 1, text)
            check(healthy.copy(alerts = healthy.alerts!!.copy(alerts = listOf(issue))), hot.copy(machineId = "BB"))
            verify(Target("Aa", "a"), title, "home-linux · $text")
            verify(Target("BB", gpu = true), "home-linux 显卡温度过高", "显卡 0 已达 87°C，提醒温度为 85°C")
        }
        val channel = manager.notificationChannels.single()
        assertEquals("异常提醒", channel.name)
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, channel.importance)
        val lost = healthy.copy(trouble = Trouble.UNREACHABLE)
        check(healthy)
        assertEquals(1, manager.activeNotifications.size)
        repeat(2) { check(lost) }
        verify(Target("Aa"), "连不上 home-linux", "手机连续两次都没能通过已保存的地址连接")
    }

    @Test fun newIssuesRingInOneInboxThenUpdateSilently() {
        check(failed())
        check(failed(3))
        val merged = manager.activeNotifications.single().notification
        assertEquals("home-linux 有 3 项异常", merged.extras.getString(Notification.EXTRA_TITLE))
        assertEquals(issues.take(3).map { "${it.second} · ${it.third}" },
            merged.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)!!.toList())
        assertTrue(merged.actions.isNullOrEmpty())
        assertEquals(0, merged.flags and Notification.FLAG_ONLY_ALERT_ONCE)
        assertEquals(Target("Aa"), shadowOf(merged.contentIntent).savedIntent.target())
        check(failed())
        assertTrue(item().flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        assertEquals(Target("Aa", "a"), shadowOf(item().contentIntent).savedIntent.target())
    }

    @Test fun twelveChecksRingOnceAndRecoveryRespectsDismissal() {
        repeat(12) { check(failed()) }
        check(healthy.copy(alerts = healthy.alerts!!.copy(complete = false)))
        assertEquals(1L, item().`when`)
        assertEquals("chatbot 启动失败", item().extras.getString(Notification.EXTRA_TITLE))
        val dismissed = manager.activeNotifications.single()
        manager.cancel(dismissed.tag, dismissed.id)
        check(healthy)
        assertTrue(manager.activeNotifications.isEmpty())
    }
}
