package llmon.app.ui.settings

import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import llmon.app.*
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class SettingsTest {
    private val daily = loadScene(resource("scenes/daily")).first
    private val now = 1_800_000_000_000L
    private var state by mutableStateOf(daily)
    private val sent = mutableListOf<Action>()

    private fun show(place: Place, test: AndroidComposeUiTest<MainActivity>.() -> Unit) = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 0f },
    ) {
        val clock = Clock.fixed(Instant.ofEpochMilli(now), ZoneId.of("Asia/Shanghai"))
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalClock provides clock) {
                        App(state, remember { Nav(place) }) { sent += it }
                    }
                }
            }
        }
        test()
    }

    @Test fun reminderTemperatureFrom50To110() = show(Place(Tab.SET, sub = Sub.NoticePage)) {
        for ((text, saved) in listOf("49" to null, "111" to null, "" to null, "50" to 50, "110" to 110)) {
            sent.clear()
            onNodeWithTag("temp").performClick()
            onNode(hasSetTextAction()).performTextReplacement(text)
            onNodeWithText("保存").performClick()
            assertEquals(listOfNotNull(saved?.let(Action::HotAt)), sent)
            if (saved == null) {
                onNodeWithText("填 50 到 110 之间的数").assertExists()
                onNodeWithText("取消").performClick()
            }
        }
    }

    @Test fun machineNeverShownOnTheBoardStillReportsTrouble() = show(Place(Tab.SET)) {
        val other = daily.machine!!.copy(id = "nas", name = "nas", loading = true, route = -1)
        for ((trouble, text) in listOf(Trouble.KEY to "管理密钥失效", Trouble.UNREACHABLE to "连不上", Trouble.DOMAIN to "连不上")) {
            runOnIdle { state = daily.copy(machines = daily.machines + other.copy(trouble = trouble)) }
            onNodeWithText(text, useUnmergedTree = true).assertExists()
        }
    }

    @Test fun unseenMachinePageExplainsTheTrouble() = show(Place(Tab.SET, sub = Sub.MachinePage("nas"))) {
        val other = daily.machine!!.copy(id = "nas", name = "nas", loading = true, route = -1, trouble = Trouble.UNREACHABLE)
        runOnIdle { state = daily.copy(machines = daily.machines + other) }
        onNodeWithText("所有地址都连不上 nas", substring = true).assertExists()
    }

    @Test fun machineMenuDoesNotCallALostMachineNormal() = show(Place(machinesMenu = true)) {
        val other = daily.machine!!.copy(id = "nas", name = "nas", loading = true, route = -1, alerts = emptyList())
        runOnIdle { state = daily.copy(machines = daily.machines + other) }
        onNodeWithTag("menu.1.right", useUnmergedTree = true).assertTextEquals("正常")
        for ((trouble, text) in listOf(Trouble.KEY to "管理密钥失效", Trouble.UNREACHABLE to "连不上")) {
            runOnIdle { state = daily.copy(machines = daily.machines + other.copy(trouble = trouble)) }
            onNodeWithTag("menu.1.right", useUnmergedTree = true).assertTextEquals(text)
        }
        runOnIdle { state = daily.copy(machines = listOf(daily.machine!!.copy(staleSince = now - 60_000), other)) }
        onNodeWithTag("menu.0.text", useUnmergedTree = true).assertTextEquals("数据停在 ${Words.clock(now - 60_000, ZoneId.of("Asia/Shanghai"))}")
    }

    @Test fun undoWhileEditingDoesNotReplaceAnotherAddress() {
        val machine = daily.machine!!
        val urls = machine.addresses.map { it.url }
        show(Place(Tab.SET, sub = Sub.MachinePage(machine.id))) {
            runOnIdle { state = daily.copy(machines = listOf(machine.copy(addresses = machine.addresses.reversed()))) }
            onNodeWithTag("addr.0", useUnmergedTree = true).performClick()
            onNode(hasSetTextAction()).performTextReplacement("https://new.example.com")
            // 撤销了刚才的移动，顺序变回原来的。
            runOnIdle { state = daily }
            onNodeWithText("保存").performClick()
            val saved = sent.filterIsInstance<Action.SaveAddresses>().single()
            assertEquals(urls.dropLast(1) + "https://new.example.com", saved.urls)
        }
    }

    @Test fun undoWhileTheMenuIsOpenDoesNotDeleteAnotherAddress() {
        val machine = daily.machine!!
        val urls = machine.addresses.map { it.url }
        show(Place(Tab.SET, sub = Sub.MachinePage(machine.id))) {
            runOnIdle { state = daily.copy(machines = listOf(machine.copy(addresses = machine.addresses.reversed()))) }
            onNodeWithTag("addr.0.more", useUnmergedTree = true).performClick()
            runOnIdle { state = daily }
            onNodeWithText("删除").performClick()
            assertEquals(urls.dropLast(1), sent.filterIsInstance<Action.SaveAddresses>().single().urls)
        }
    }

    @Test fun unbindLeavesThePageEvenWithUnsavedText() {
        val machine = daily.machine!!
        show(Place(Tab.SET, sub = Sub.MachinePage(machine.id))) {
            onNodeWithTag("addr.0", useUnmergedTree = true).performClick()
            onNode(hasSetTextAction()).performTextReplacement("https://new.example.com")
            onNodeWithTag("unbind", useUnmergedTree = true).performScrollTo().performClick()
            onAllNodesWithText("解除绑定").onLast().performClick()
            assertTrue(Action.Unbind(machine.id) in sent)
            onNodeWithText("放弃没保存的改动？").assertDoesNotExist()
            onNodeWithTag("look", useUnmergedTree = true).assertExists()
        }
    }

    @Test fun noticesBlockedBySystem() = show(Place(Tab.SET, sub = Sub.NoticePage)) {
        runOnIdle { state = daily.copy(noticesAllowed = false) }
        onNodeWithText("系统没有允许这个软件发通知，下面的开关暂时不起作用。").assertExists()
        onNodeWithText("去设置").performClick()
        assertEquals(listOf<Action>(Action.OpenSystemSettings(SystemPage.NOTICES)), sent)
        runOnIdle { state = daily.copy(noticesAllowed = true) }
        onNodeWithText("去设置").assertDoesNotExist()
    }

    @Test fun mutedQueueStillShowsOnTheBoard() {
        val alerts = loadScene(resource("scenes/alerts")).first
        val queued = alerts.machine!!.alerts.count { it.kind == AlertKind.QUEUE }
        assertTrue(queued > 0)
        fun titles(prefs: Prefs) = Board.of(alerts.copy(prefs = prefs).machine!!, now, emptyList()).toString()
        assertEquals(titles(Prefs()), titles(Prefs(muted = setOf(AlertKind.QUEUE))))
        state = alerts.copy(prefs = Prefs(muted = setOf(AlertKind.QUEUE)))
        show(Place()) { onAllNodesWithText("排队", substring = true, useUnmergedTree = true).onFirst().assertExists() }
    }

    @Test fun lateCheckAfter45Minutes() = show(Place()) {
        fun checked(minutes: Long) = runOnIdle {
            val machine = daily.machine!!.copy(checkedAt = now - minutes * 60_000)
            state = daily.copy(machines = listOf(machine))
        }
        checked(44)
        onNodeWithText("立即检查").assertDoesNotExist()
        checked(46)
        onNodeWithText("上次检查是 46 分钟前，提醒可能不及时。", useUnmergedTree = true).assertExists()
        onNodeWithText("立即检查").performClick()
        assertEquals(listOf<Action>(Action.CheckNow), sent)
    }

    @Test fun dashMetricsRowJumpsToBoardAndOpensPicker() = show(Place(Tab.SET)) {
        onNodeWithTag("row.dash-metrics.name", useUnmergedTree = true).assertTextEquals("看板指标默认组合")
        onNode(
            hasAnyAncestor(hasTestTag("row.dash-metrics.right")) and
                hasText("已选 ${state.prefs.metrics.size} / ${MetricId.entries.size} 项"),
            useUnmergedTree = true,
        ).assertExists()
        onNodeWithTag("row.dash-metrics", useUnmergedTree = true).performClick()
        waitForIdle()
        onNodeWithTag("metrics.title", useUnmergedTree = true).assertExists()
        onNodeWithTag("metrics.pick").assertTextEquals("完成")
        onNodeWithTag("metrics.preset.0", useUnmergedTree = true).assertExists()
    }
}
