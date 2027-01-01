package llmon.app.ui.settings

import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.isDebugInspectorInfoEnabled
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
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

    @Test fun lookIsOnePlainIconAndCyclesThroughThreeModes() {
        val before = isDebugInspectorInfoEnabled
        isDebugInspectorInfoEnabled = true
        state = daily.copy(prefs = daily.prefs.copy(look = Look.SYSTEM))
        try {
            show(Place(Tab.SET)) {
                val look = onNodeWithTag("look", true)
                val face = Paint(look.fetchSemanticsNode()).face()
                assertEquals(99f, face.radius)
                assertEquals(36 * 3, face.bounds.size.width)
                assertEquals(36 * 3, face.bounds.size.height)
                assertNull(face.fill)
                assertNull(face.line)
                val labels = listOf("跟随系统", "深色", "浅色", "跟随系统")
                for ((i, next) in listOf(Look.DARK, Look.LIGHT, Look.SYSTEM).withIndex()) {
                    look.assertWidthIsEqualTo(44.dp).assertHeightIsEqualTo(44.dp)
                        .assertContentDescriptionEquals("外观：${labels[i]}，点一下换成${labels[i + 1]}")
                    onNodeWithTag("look.icon", true).assertWidthIsEqualTo(20.dp).assertHeightIsEqualTo(20.dp)
                    onNodeWithTag("look.text", true).assertDoesNotExist()
                    look.performClick()
                    runOnIdle {
                        assertEquals(Action.ChangeLook(next), sent.last())
                        state = state.copy(prefs = state.prefs.copy(look = next))
                    }
                }
            }
        } finally { isDebugInspectorInfoEnabled = before }
    }

    @Test fun settingsShowsTheActiveConnectionUnlessThereIsTrouble() = show(Place(Tab.SET)) {
        val m = daily.machine!!
        for (via in Via.entries) {
            runOnIdle { state = daily.copy(machines = listOf(m.copy(addresses = listOf(m.addresses.first().copy(via = via)), route = 0))) }
            onNodeWithText(via.label, useUnmergedTree = true).assertExists()
        }
        runOnIdle { state = daily.copy(machines = listOf(m.copy(loading = true, route = -1))) }
        onNodeWithText("正在连接", useUnmergedTree = true).assertExists()
        runOnIdle { state = daily.copy(machines = listOf(m.copy(route = m.addresses.size))) }
        onNodeWithText("${m.addresses.size} 个地址", useUnmergedTree = true).assertExists()
    }

    @Test fun lostAndWrongMachineLinksReturnToEachSourceTab() {
        val m = daily.machine!!
        for (tab in listOf(Tab.DASH, Tab.OPS, Tab.GPU)) show(Place(tab)) {
            for ((trouble, loading) in listOf(Trouble.UNREACHABLE to false, Trouble.OTHER_MACHINE to false, Trouble.UNREACHABLE to true)) {
                val lost = trouble == Trouble.UNREACHABLE
                runOnIdle { state = daily.copy(machines = listOf(m.copy(trouble = trouble, loading = loading))) }
                onNodeWithTag("head.route", true).assertDoesNotExist()
                onNodeWithText(if (lost) "查看地址" else "检查地址", useUnmergedTree = true).performClick()
                onNodeWithTag("title", true).assertTextEquals(m.name.wrappable())
                onNodeWithTag("cap.0", true).assertTextEquals("地址")
                val reason = if (lost) "所有地址都连不上。" else "这个地址连到的不是绑定的"
                val result = mutableListOf<TextLayoutResult>()
                onNode(hasText(reason, substring = true) and hasAnyAncestor(hasTestTag("note.0")), true)
                    .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(result) }
                assertEquals(Colors.light.badFg, result.single().layoutInput.style.color)
                onNodeWithText("正在使用", useUnmergedTree = true).assertDoesNotExist()
                onNodeWithTag("back", true).assertContentDescriptionEquals("返回").performClick()
                onNodeWithTag("tab.${tab.name.lowercase()}", true).assertIsSelected()
            }
        }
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
        for ((trouble, text) in listOf(Trouble.KEY to "管理密钥失效", Trouble.UNREACHABLE to "连不上", Trouble.DOMAIN to "域名没登记", Trouble.AWAY to "当前网络到不了")) {
            runOnIdle { state = daily.copy(machines = daily.machines + other.copy(trouble = trouble)) }
            onNodeWithText(text, useUnmergedTree = true).assertExists()
        }
    }

    @Test fun unseenMachinePageExplainsTheTrouble() = show(Place(Tab.SET, sub = Sub.MachinePage("nas"))) {
        val other = daily.machine!!.copy(id = "nas", name = "nas", loading = true, route = -1, trouble = Trouble.UNREACHABLE)
        runOnIdle { state = daily.copy(machines = daily.machines + other) }
        onNodeWithText("所有地址都连不上。上次连接成功是", substring = true).assertExists()
        onNodeWithTag("back", true).assertContentDescriptionEquals("返回设置")
    }

    @Test fun machineMenuDoesNotCallALostMachineNormal() = show(Place(machinesMenu = true)) {
        val other = daily.machine!!.copy(id = "nas", name = "nas", loading = true, route = -1, alerts = emptyList())
        runOnIdle { state = daily.copy(machines = daily.machines + other) }
        onNodeWithTag("menu.1.right", useUnmergedTree = true).assertTextEquals("正常")
        for ((trouble, text) in listOf(Trouble.KEY to "管理密钥失效", Trouble.UNREACHABLE to "连不上")) {
            runOnIdle { state = daily.copy(machines = daily.machines + other.copy(trouble = trouble)) }
            onNodeWithTag("menu.1.right", useUnmergedTree = true).assertTextEquals(text)
        }
        val stale = daily.machine!!.copy(staleSince = now - 60_000, sampleTsMs = null, historyTicks = emptyList())
        runOnIdle { state = daily.copy(machines = listOf(stale, other)) }
        onNodeWithTag("menu.0.text", true).assertTextEquals("离线 · 没有缓存")
        val sampled = stale.copy(sampleTsMs = now - 120_000, exactSampleTs = true, cachedRange = MetricRange.M15)
        runOnIdle { state = daily.copy(machines = listOf(sampled, other)) }
        onNodeWithTag("menu.0.text", true).assertTextEquals("离线 · 数据截至 ${Words.clock(now - 120_000, ZoneId.of("Asia/Shanghai"))}")
    }

    @Test fun undoWhileEditingDoesNotReplaceAnotherAddress() {
        val machine = daily.machine!!
        val urls = machine.addresses.map { it.url }
        show(Place(Tab.SET, sub = Sub.MachinePage(machine.id))) {
            runOnIdle { state = daily.copy(machines = listOf(machine.copy(addresses = machine.addresses.reversed()))) }
            onNodeWithTag("addr.0.open", useUnmergedTree = true).performClick()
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
            onNodeWithTag("addr.0.open", useUnmergedTree = true).performClick()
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
        onNodeWithText("去系统设置").performClick()
        assertEquals(listOf<Action>(Action.OpenSystemSettings(SystemPage.NOTICES)), sent)
        runOnIdle { state = daily.copy(noticesAllowed = true) }
        onNodeWithText("去系统设置").assertDoesNotExist()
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

    @Test fun allUpdateStepsKeepOneCheckButtonAndShowTheRightResult() = show(Place(Tab.SET)) {
        val errors = listOf("没有网络，请联网后重试", "暂时连不上更新源", "下载中断", "剩余空间不足",
            "安装包校验失败，请检查网络后再重新下载", "安装包签名不符，已停止安装")
        val width = onNodeWithTag("up", true).fetchSemanticsNode().size.width
        for (step in UpdateStep.entries) {
            runOnIdle { state = daily.copy(update = Update(step, "v2026.1228.1234567890", 100L, 42L)) }
            val check = onNodeWithTag("up", true)
            assertEquals(width, check.fetchSemanticsNode().size.width)
            val progress = step in listOf(UpdateStep.LOADING, UpdateStep.VERIFYING, UpdateStep.INSTALLING)
            if (progress || step == UpdateStep.CHECKING) check.assertIsNotEnabled() else check.assertIsEnabled()
            if (progress) {
                onNodeWithTag("up.pour", true).assertWidthIsAtLeast(96.dp)
                onNodeWithTag("up.cancel.slot", true).assertWidthIsEqualTo(44.dp)
            } else onNodeWithTag("up.pour", true).assertDoesNotExist()
            if (step == UpdateStep.LOADING) onNodeWithTag("up.drop", true).assertIsEnabled()
            else onNodeWithTag("up.drop", true).assertDoesNotExist()
            when (step) {
                UpdateStep.IDLE -> onNodeWithTag("up.act", true).assertDoesNotExist()
                UpdateStep.CHECKING -> onNodeWithText("正在检查").assertExists()
                UpdateStep.LATEST -> onNodeWithText("已是最新版本").assertExists()
                UpdateStep.LOADING -> onNodeWithText("42%").assertExists()
                UpdateStep.VERIFYING -> onNodeWithText("核对中").assertExists()
                UpdateStep.INSTALLING -> onNodeWithText("安装中").assertExists()
                UpdateStep.AVAILABLE -> onNodeWithText("下载").assertExists()
                UpdateStep.NOT_ALLOWED -> onNodeWithText("去授权").assertExists()
                UpdateStep.PAUSED -> onNodeWithText("继续").assertExists()
                UpdateStep.READY -> onNodeWithText("安装").assertExists()
                else -> {
                    onNodeWithText(errors[step.ordinal - UpdateStep.OFFLINE.ordinal]).assertExists()
                    onNodeWithText("重试").assertIsEnabled()
                }
            }
        }
    }

    @Test fun dashMetricsSheetAppliesChangesAndReturnsToSettings() = show(Place(Tab.SET)) {
        onNodeWithTag("row.dash-metrics.name", true).assertTextEquals("看板指标")
        onNodeWithTag("row.dash-metrics.right", true).assertTextEquals("${state.prefs.metrics.size} 项")
        onNodeWithTag("row.dash-metrics", true).performClick()
        onNodeWithTag("metrics.current", true).assertTextEquals("已选 ${state.prefs.metrics.size} / ${MetricId.entries.size}")
        onNodeWithTag("metrics.preset.0", true).performClick()
        runOnIdle { assertEquals(Action.SetMetrics(METRIC_PRESETS.first().metrics), sent.last()) }
        runOnUiThread { activity!!.onBackPressedDispatcher.onBackPressed() }
        onNodeWithTag("sheet", true).assertDoesNotExist()
        onNodeWithTag("tab.set", true).assertIsSelected()
    }
}
