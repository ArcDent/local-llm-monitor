package llmon.app.ui.frame

import androidx.activity.BackEventCompat
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.unit.Density
import llmon.app.ui.parts.Field
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlinx.coroutines.*
import llmon.app.*
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.parts.flow
import llmon.app.ui.ops.FakeOpsGateway
import llmon.app.ui.theme.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class FrameTest {
    private val motion = object : MotionDurationScale { override val scaleFactor = 1f }
    private val row = Rect(0f, 180f, 320f, 280f)
    private val state = loadScene(resource("scenes/daily")).first

    @Test fun layout() = runAndroidComposeUiTest<MainActivity>(effectContext = object : MotionDurationScale {
        override val scaleFactor = 0f
    }) {
        val blockedMachine = state.machine!!.copy(
            instances = state.machine!!.instances.mapIndexed { i, inst ->
                if (i == 0) inst.copy(state = RunState.STOPPED, blocked = "需要重新保存配置") else inst
            },
            tasks = listOf(BgTask("t1", "download", "下载框架", "running", "下载中", 50, 100)),
        )
        val failedTaskMachine = blockedMachine.copy(
            tasks = listOf(
                BgTask("t1", "download", "下载框架", "running", "下载中", 50, 100),
                BgTask("t2", "prepare", "准备模型", "failed", "校验失败"),
            ),
        )
        var screenWidth by mutableIntStateOf(360)
        var fontScale by mutableFloatStateOf(1f)
        var dark by mutableStateOf(false)
        var data by mutableStateOf(state.copy(machines = listOf(blockedMachine)))
        var nav by mutableStateOf(Nav())
        runOnUiThread {
            activity!!.setContent {
                CompositionLocalProvider(LocalDensity provides Density(3f, fontScale), LocalInsets provides Insets(40.dp, 24.dp)) {
                    LlmonTheme(dark) {
                        Box(Modifier.wrapContentSize(unbounded = true).requiredSize(screenWidth.dp, 844.dp)) {
                            Frame(data, nav, {}) { }
                        }
                    }
                }
            }
        }
        val wasInspect = androidx.compose.ui.platform.isDebugInspectorInfoEnabled
        androidx.compose.ui.platform.isDebugInspectorInfoEnabled = true
        try {
            // 4 格悬浮栏在 360/390/430 宽 × 1x/1.3x 字号及明暗模式下宽 312dp 居中不溢出，每格 74dp，滑块 32dp。
            for (width in listOf(360, 390, 430)) for (scale in listOf(1f, 1.3f)) {
                runOnIdle { screenWidth = width; fontScale = scale; dark = width == 430 && scale == 1.3f; nav = Nav() }
                waitForIdle()
                val dockNode = onNodeWithTag("dock", useUnmergedTree = true).fetchSemanticsNode()
                assertEquals("width=$width scale=$scale dock 宽", 312f, dockNode.size.width / 3f, 1f)
                assertEquals("width=$width scale=$scale dock 居中", (width - 312f) / 2f, dockNode.boundsInRoot.left / 3f, 1f)
                val tabs = listOf("tab.dash" to "看板", "tab.ops" to "管理", "tab.gpu" to "显卡", "tab.set" to "设置")
                val centers = tabs.map { (tag, label) ->
                    onNodeWithText(label, useUnmergedTree = true).assertExists()
                    val n = onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode()
                    assertEquals("$tag 宽", 74f, n.size.width / 3f, 1f)
                    assertTrue("$tag 高 >= 48dp", n.size.height / 3f >= 48f - 0.5f)
                    (n.boundsInRoot.left + n.boundsInRoot.right) / 6f
                }
                assertTrue("4 个标签应从左到右排列：$centers", centers.zipWithNext().all { (a, b) -> b - a in 73f..75f })
                val line = onNodeWithTag("dock.line", useUnmergedTree = true).fetchSemanticsNode()
                assertEquals(32f, line.size.width / 3f, 1f)
                assertEquals(centers[0], (line.boundsInRoot.left + line.boundsInRoot.right) / 6f, 1f)
            }

            // 管理标签圆点：进行中为 accent，失败优先为 bad。
            runOnIdle { screenWidth = 390; fontScale = 1f; dark = false; data = state.copy(machines = listOf(blockedMachine)); nav = Nav() }
            waitForIdle()
            val activeSpot = onNodeWithTag("tab.ops.spot", useUnmergedTree = true).fetchSemanticsNode()
            assertEquals(Colors.light.accent, Paint(activeSpot).fill)

            runOnIdle { data = state.copy(machines = listOf(failedTaskMachine)) }
            waitForIdle()
            val failedSpot = onNodeWithTag("tab.ops.spot", useUnmergedTree = true).fetchSemanticsNode()
            assertEquals(Colors.light.bad, Paint(failedSpot).fill)

            // 切到管理、显卡、设置后滑块对准各自中心。
            val dockCenter = 390f / 2f
            for (tab in Tab.entries) {
                runOnIdle { nav.show(tab) }
                waitForIdle()
                val line = onNodeWithTag("dock.line", useUnmergedTree = true).fetchSemanticsNode()
                val lineCenter = (line.boundsInRoot.left + line.boundsInRoot.right) / 6f
                assertEquals("$tab 滑块中心", dockCenter + tab.dockX, lineCenter, 1f)
            }

            // Mode.BLOCKED 新文案为「请先处理配置」。
            runOnIdle { nav = Nav(Place(detail = "chatbot")) }
            waitForIdle()
            onNodeWithText("请先处理配置").assertExists()
            onNodeWithText("要先在网页处理").assertDoesNotExist()

            // Page.Detail 且 nav.dirty == true 时悬浮栏自动隐藏，清除 dirty 后恢复。
            runOnIdle { nav.dirty = true }
            waitForIdle()
            onAllNodesWithTag("dock", useUnmergedTree = true).assertCountEquals(0)
            runOnIdle { nav.dirty = false }
            waitForIdle()
            onAllNodesWithTag("dock", useUnmergedTree = true).assertCountEquals(1)

            // Page.Detail 且 nav.sheetOpen == true 时悬浮栏自动隐藏，切换机器时清回 false。
            runOnIdle { nav.sheetOpen = true }
            waitForIdle()
            onAllNodesWithTag("dock", useUnmergedTree = true).assertCountEquals(0)
            runOnIdle { nav.sheetOpen = false }
            waitForIdle()
            onAllNodesWithTag("dock", useUnmergedTree = true).assertCountEquals(1)
            runOnIdle {
                nav.sheetOpen = true
                data = state.copy(machines = listOf(blockedMachine.copy(id = "other-machine")))
            }
            waitForIdle()
            assertFalse("切换机器后应重置 nav.sheetOpen", nav.sheetOpen)

            // Page.OpsSub 进入时悬浮栏隐藏。
            runOnIdle { nav = Nav(Place(Tab.OPS, sub = Sub.Launch)) }
            waitForIdle()
            onAllNodesWithTag("dock", useUnmergedTree = true).assertCountEquals(0)
        } finally {
            androidx.compose.ui.platform.isDebugInspectorInfoEnabled = wasInspect
        }
    }

    @Test fun confirmationOnlyCancelsOnCompletedBackOrLeavingItsContext() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val nav = Nav()
        val ask = Ask("chatbot", Op.STOP, 1, 0)
        var data by mutableStateOf(state.copy(ask = ask))
        var cancels = 0
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    App(data, nav) {
                        if (it == Action.CancelAsk) {
                            cancels++
                            data = data.copy(ask = null)
                        }
                    }
                }
            }
        }
        val dispatcher = activity!!.onBackPressedDispatcher
        fun drag() {
            runOnIdle {
                dispatcher.dispatchOnBackStarted(BackEventCompat(0f, 100f, 0f, BackEventCompat.EDGE_LEFT))
                dispatcher.dispatchOnBackProgressed(BackEventCompat(100f, 100f, .55f, BackEventCompat.EDGE_LEFT))
            }
            waitForIdle()
        }
        drag()
        runOnIdle { dispatcher.dispatchOnBackCancelled() }
        onNodeWithText("确认停止").assertIsDisplayed()
        assertEquals(0, cancels)
        drag()
        runOnIdle { dispatcher.onBackPressed() }
        onNodeWithTag("tab.dash", true).assertIsSelected()
        assertEquals(1, cancels)
        fun checkCancel(change: () -> Unit) {
            runOnIdle { data = state.copy(ask = ask) }
            onNodeWithText("确认停止").assertIsDisplayed()
            val before = cancels
            runOnIdle(change)
            onNodeWithText("确认停止", useUnmergedTree = true).assertDoesNotExist()
            assertEquals(before + 1, cancels)
            assertNull(data.ask)
        }
        val m = state.machine!!
        checkCancel { data = data.copy(machines = listOf(m.copy(staleSince = m.checkedAt))) }
        checkCancel { data = data.copy(machines = listOf(m.copy(scope = Scope.READ))) }
        checkCancel { data = data.copy(machines = listOf(m.copy(id = "other"))) }
        runOnIdle { data = state }
        checkCancel { nav.show(Tab.GPU) }
        runOnIdle { nav.show(Tab.DASH) }
        checkCancel { nav.openDetail("coder") }
        assertEquals("coder", nav.place.detail)
        runOnIdle { nav.back() }
        checkCancel { nav.openDetail("chatbot") }
        runOnIdle { data = state.copy(ask = ask) }
        onNodeWithTag("seg.1", true).performClick()
        onNodeWithText("确认停止", useUnmergedTree = true).assertDoesNotExist()
        assertNull(data.ask)
    }

    @Test fun backDuringHandoffTargetsTheCardBeforeMetrics() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val nav = Nav()
        lateinit var dock: DockController
        val from = Ask("chatbot", Op.RESTART, 2, 0)
        var data by mutableStateOf(state)
        val sent = mutableListOf<Action>()
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    Frame(data, nav, { sent += it; if (it == Action.CancelAsk) data = state }) {
                        dock = LocalDockController.current
                    }
                }
            }
        }
        val dispatcher = activity!!.onBackPressedDispatcher
        fun drag() {
            runOnIdle {
                dispatcher.dispatchOnBackStarted(BackEventCompat(0f, 100f, 0f, BackEventCompat.EDGE_LEFT))
                dispatcher.dispatchOnBackProgressed(BackEventCompat(100f, 100f, .6f, BackEventCompat.EDGE_LEFT))
            }
            waitForIdle()
        }
        for (panel in listOf(false, true)) {
            runOnIdle {
                nav.setPanel(BackPanel.metricsDetail, panel) { fail("不能关闭指标面板") }
                dock.handoff = from to "coder"
                data = state.copy(checking = setOf("coder"))
            }
            onNodeWithTag("sure.title", true).assertTextEquals("重启 chatbot")
            val panels = nav.panelStack
            assertNotNull(nav.backTarget())
            drag()
            runOnIdle { dispatcher.dispatchOnBackCancelled() }
            onNodeWithTag("sure.title", true).assertIsDisplayed()
            assertEquals(from to "coder", dock.handoff)
            assertTrue(sent.isEmpty())
            drag()
            runOnIdle { dispatcher.onBackPressed() }
            onNodeWithTag("tab.dash", true).assertIsSelected()
            assertNull(dock.handoff)
            assertEquals(listOf(Action.CancelAsk), sent)
            assertEquals(panels, nav.panelStack)
            assertEquals(Place(), nav.place)
            sent.clear()
        }
    }

    @Test fun searchFiltersAndEditorsClearPendingActions() = clearOnContextChange(false)
    @Test fun searchFiltersAndEditorsCancelChecksBeforeAReply() = clearOnContextChange(true)

    private fun clearOnContextChange(checking: Boolean) = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 0f },
    ) {
        val nav = Nav()
        val ops = FakeOpsGateway()
        var data by mutableStateOf(loadScene(resource("scenes/crowd")).first)
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalOps provides ops) {
                        App(data, nav) { if (it == Action.CancelAsk) data = data.copy(ask = null, checking = emptySet()) }
                    }
                }
            }
        }
        fun clears(id: String = "chatbot", action: () -> Unit) {
            runOnIdle {
                data = if (checking) data.copy(checking = setOf(id)) else data.copy(ask = Ask(id, Op.RESTART, 2, 0))
            }
            waitForIdle()
            if (checking) assertEquals(setOf(id), data.checking) else onNodeWithText("确认重启").assertExists()
            action()
            onNodeWithText("确认重启", useUnmergedTree = true).assertDoesNotExist()
            assertNull(data.ask)
            assertTrue(data.checking.isEmpty())
        }
        val input = onNodeWithTag("find.input", true)
        clears { input.performSemanticsAction(SemanticsActions.RequestFocus) }
        clears { input.performTextReplacement("coder") }
        clears("coder") { onNodeWithTag("find.only", true).performSemanticsAction(SemanticsActions.OnClick) }
        runOnIdle { data = state; nav.openDetail("chatbot") }
        clears { onNodeWithTag("rename", true).performClick() }
        runOnIdle { nav.back() }
        clears { onNodeWithTag("seg.1", true).performClick() }
        onNodeWithTag("dock.save.0", true).assertDoesNotExist()
        clears { onNodeWithTag("cfg.port.input", true).performTextReplacement("18092") }
        onNodeWithTag("dock.save.0", true).assertExists()
        onNodeWithTag("dock.save.1", true).assertExists()
    }

    @Test fun tinyConfirmationScrollsOnlyTheCopyAndKeepsBothButtonsClickable() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val m = state.machine!!
        val item = m.instances.first().copy(name = "测".repeat(40))
        val ask = Ask(item.id, Op.STOP, null, null)
        val data = state.copy(machines = listOf(m.copy(instances = listOf(item))), ask = ask)
        val sent = mutableListOf<Action>()
        val nav = Nav()
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalDensity provides Density(3f, 1.3f), LocalInsets provides Insets(0.dp, 0.dp)) {
                        Box(Modifier.requiredSize(320.dp, 200.dp).k("window")) { Frame(data, nav, { sent += it }) {} }
                    }
                }
            }
        }
        val window = onNodeWithTag("window", true).fetchSemanticsNode().boundsInRoot
        val buttons = listOf("sure.cancel", "sure.go").map { onNodeWithTag(it, true).assertIsDisplayed().assertHasClickAction() }
        val bounds = buttons.map { it.fetchSemanticsNode().boundsInRoot }
        assertTrue(bounds.all { it.top >= window.top && it.bottom <= window.bottom && it.height >= 48 * 3 })
        val copy = onNodeWithTag("sure.text", true)
        val y = copy.fetchSemanticsNode().positionInRoot.y
        copy.performScrollTo()
        assertTrue(copy.fetchSemanticsNode().positionInRoot.y < y)
        assertEquals(bounds, buttons.map { it.fetchSemanticsNode().boundsInRoot })
        buttons.forEach { it.performClick() }
        assertEquals(listOf(Action.CancelAsk, Action.Confirm(ask)), sent)
    }

    @Test fun measuredConfirmation() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val nav = Nav(Place(detail = "chatbot"))
        var data by mutableStateOf(state)
        val ask = Ask("chatbot", Op.RESTART, 1, 0)
        runOnUiThread {
            activity!!.setContent {
                CompositionLocalProvider(LocalDensity provides Density(3f)) {
                    LlmonTheme(false) {
                        Box(Modifier.wrapContentSize(unbounded = true).requiredSize(390.dp, 844.dp)) {
                            Frame(data, nav, { if (it == Action.CancelAsk) data = state }) { }
                        }
                    }
                }
            }
        }
        fun dock() = onNodeWithTag("dock", useUnmergedTree = true).fetchSemanticsNode()
        val bottom = dock().boundsInRoot.bottom
        runOnIdle { data = state.copy(ask = ask) }
        onNodeWithTag("sure.title", true).assertTextEquals("重启 chatbot")
        onNodeWithTag("sure.text", true).assertTextEquals(ask.impact())
        val box = dock()
        assertEquals(358f, box.size.width / 3f, 1f)
        assertEquals(140f, box.size.height / 3f, 1f)
        assertEquals(bottom, box.boundsInRoot.bottom, 0f)
        onNodeWithText("取消").performClick()
        assertEquals(64f, dock().size.height / 3f, 1f)
    }

    @Test fun noActionsWhileCheckingOrUnderReview() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val machine = state.machine!!
        val review = machine.copy(instances = machine.instances.map { it.copy(needsReview = true, reason = "请在网页处理后重试。") })
        var data by mutableStateOf(state.copy(checking = setOf("chatbot")))
        runOnUiThread { activity!!.setContent { LlmonTheme(false) { Frame(data, Nav(Place(detail = "chatbot")), {}) { } } } }
        onNodeWithText("正在核对状态").assertExists()
        onNodeWithText("重启").assertDoesNotExist()
        runOnIdle { data = state.copy(machines = listOf(review)) }
        waitForIdle()
        onNodeWithText("请在网页处理后重试。").assertExists()
        onNodeWithText("重新读取").assertExists()
        onNodeWithText("停止").assertDoesNotExist()
    }

    @Test fun preserveOnSweepAndResetOnMachineChange() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val nav = Nav()
        var data by mutableStateOf(state)
        lateinit var sweep: Sweep
        var dark = false
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    Frame(data, nav, {}) { at ->
                        sweep = LocalSweep.current
                        dark = LocalColors.current === Colors.dark
                        PageColumn(at) {
                            var name by remember { mutableStateOf("") }
                            Field("名称", name, { name = it }, modifier = Modifier.k("name"))
                            Spacer(Modifier.height(3000.dp))
                        }
                    }
                }
            }
        }
        onNodeWithTag("name").performTextInput("填到一半")
        runOnIdle {
            nav.scrolls.getValue(Page.Dash).dispatchRawDelta(80f)
            sweep.start(Offset(70f, 50f)) { data = data.copy(prefs = Prefs(look = Look.DARK)) }
        }
        waitForIdle()
        onNodeWithTag("name").assertTextContains("填到一半")
        assertTrue(dark)
        assertEquals(80, nav.scrolls.getValue(Page.Dash).value)
        runOnIdle { nav.show(Tab.GPU) }
        waitForIdle()
        runOnIdle { nav.scrolls.getValue(Page.Gpus).dispatchRawDelta(150f); nav.show(Tab.DASH) }
        waitForIdle()
        assertEquals(80, nav.scrolls.getValue(Page.Dash).value)
        onNodeWithTag("tab.dash").performClick()
        waitForIdle()
        assertEquals(0, nav.scrolls.getValue(Page.Dash).value)
        runOnIdle { nav.show(Tab.GPU) }
        waitForIdle()
        assertEquals(150, nav.scrolls.getValue(Page.Gpus).value)
        runOnIdle { data = data.copy(machines = listOf(Machine("next", "next"))) }
        waitForIdle()
        assertEquals(0, nav.scrolls.getValue(Page.Gpus).value)
        assertFalse(nav.scrolls.containsKey(Page.Dash))
    }

    @Test fun bindingKeepsItsPageUntilTheNewOneIsUncovered() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val nav = Nav()
        var data by mutableStateOf(AppState(binding = Binding(BindStep.VERIFY)))
        val shown = mutableListOf<Pair<Page, String?>>()
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    Frame(data, nav, {}) { at ->
                        val first = remember { data.machine?.id }
                        SideEffect { shown += at to first }
                        Box(Modifier.fillMaxSize().k("page.$at"))
                    }
                }
            }
        }
        fun change(next: AppState) { runOnIdle { shown.clear(); data = next; Snapshot.sendApplyNotifications() } }
        val one = state.machines.first()
        waitForIdle()
        // 第一次绑好：换到通知那一步时，绑定画面还是同一份，不重新建。
        change(AppState(machines = listOf(one), binding = Binding(BindStep.NOTICE)))
        waitForIdle()
        assertTrue(shown.all { it == Page.Bind to null })
        change(AppState(machines = listOf(one)))
        waitForIdle()
        onNodeWithTag("page.${Page.Bind}").assertDoesNotExist()
        onNodeWithTag("page.${Page.Dash}").assertExists()

        // 更新同一台：绑定画面留到换页走完，才只剩原来那一页。
        change(AppState(machines = listOf(one), binding = Binding(BindStep.UPDATE)))
        waitForIdle()
        mainClock.autoAdvance = false
        change(AppState(machines = listOf(one)))
        mainClock.advanceTimeBy(150)
        // 换页时画面不收点按，也不念给读屏，只能从画了哪些页来看。
        runOnIdle { assertEquals(setOf(Page.Bind, Page.Dash), shown.map { it.first }.toSet()); shown.clear() }
        assertNotNull(nav.turn)
        mainClock.advanceTimeBy(400)
        assertNull(nav.turn)
        onNodeWithTag("page.${Page.Bind}").assertDoesNotExist()
    }

    @Test fun reverseHalfway() {
        val clock = BroadcastFrameClock()
        val scope = CoroutineScope(Dispatchers.Unconfined + clock + motion)
        val nav = Nav()
        nav.attach(scope, state) {}
        nav.show(Tab.GPU)
        val move = nav.turn!!
        clock.sendFrame(0L)
        var ms = 0L
        while (move.q.now < .5f) clock.sendFrame(++ms * 1_000_000)
        val start = move.q.now
        assertEquals(.5f, start, .01f)
        nav.show(Tab.DASH)
        assertSame(move, nav.turn)
        assertEquals(start, move.q.now, 0f)
        clock.sendFrame(ms * 1_000_000)
        clock.sendFrame((ms + 8) * 1_000_000)
        assertTrue(move.q.now < start)
        assertTrue(abs(move.q.now - start) <= start * flow.transform(8 / (start * PAGE)) + .00001f)
        clock.sendFrame((ms + 200) * 1_000_000)
        assertNull(nav.turn)
        assertEquals(Place(), nav.place)
        scope.cancel()
    }

    @Test fun gestureCancelAndRepeatedTrips() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val nav = Nav()
        val active = mutableSetOf<Page>()
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    Frame(state, nav, {}) { at ->
                        DisposableEffect(at) { assertTrue(active.add(at)); onDispose { active.remove(at) } }
                        PageColumn(at) {
                            Spacer(Modifier.fillMaxWidth().height(3000.dp).anchor().background(LocalColors.current.well))
                        }
                    }
                }
            }
        }
        waitForIdle()
        mainClock.autoAdvance = false
        fun tick(ms: Long) { mainClock.advanceTimeBy(ms); waitForIdle() }
        fun change(block: () -> Unit) = runOnIdle { block(); Snapshot.sendApplyNotifications() }
        change { nav.scrolls.getValue(Page.Dash).dispatchRawDelta(120f); nav.openDetail("chatbot", row) }
        tick(450)
        val detail = Page.Detail("chatbot")
        val dispatcher = activity!!.onBackPressedDispatcher
        change {
            nav.scrolls.getValue(detail).dispatchRawDelta(60f)
            dispatcher.dispatchOnBackStarted(BackEventCompat(0f, 100f, 0f, BackEventCompat.EDGE_LEFT))
            dispatcher.dispatchOnBackProgressed(BackEventCompat(100f, 100f, .5f, BackEventCompat.EDGE_LEFT))
        }
        tick(48)
        assertEquals(.5f, nav.turn!!.q.now, 0f)
        assertEquals(setOf(Page.Dash, detail), active)
        change { dispatcher.dispatchOnBackCancelled() }
        tick(300)
        assertNull(nav.turn)
        assertEquals(setOf(detail), active)
        assertEquals(60, nav.scrolls.getValue(detail).value)
        assertEquals(120, nav.scrolls.getValue(Page.Dash).value)
        onNodeWithText("重启").assertIsDisplayed()
        onNodeWithText("看板").assertDoesNotExist()
        repeat(200) { i ->
            change { nav.drag(.5f) }; tick(32)
            if (i % 2 == 0) {
                change { nav.cancelDrag() }; tick(240)
                assertEquals(setOf(detail), active)
            }
            change { nav.back() }; tick(448)
            assertEquals(setOf(Page.Dash), active)
            assertNull(nav.turn)
            if (i < 199) { change { nav.openDetail("chatbot", row) }; tick(448) }
        }
        assertEquals(120, nav.scrolls.getValue(Page.Dash).value)
        onNodeWithText("重启").assertDoesNotExist()
        onNodeWithText("看板").assertIsDisplayed()
    }

    @Test fun reducedMotionAndBackPriority() = runAndroidComposeUiTest<MainActivity>(effectContext = object : MotionDurationScale {
        override val scaleFactor = 0f
    }) {
        val nav = Nav()
        val sent = mutableListOf<Action>()
        var data by mutableStateOf(state)
        runOnUiThread { activity!!.setContent { LlmonTheme(false) { Frame(data, nav, { sent += it }) { } } } }
        waitForIdle(); mainClock.autoAdvance = false
        fun step(block: () -> Unit) {
            runOnIdle { block(); Snapshot.sendApplyNotifications() }
            mainClock.advanceTimeByFrame(); waitForIdle()
            assertNull(nav.turn)
        }
        step { nav.openDetail("chatbot", row) }
        onNodeWithText("停止").assertIsDisplayed()
        onNodeWithText("看板").assertDoesNotExist()
        step { nav.machinesMenu(true); data = state.copy(ask = Ask("chatbot", Op.STOP, 1, 0)) }
        step { nav.back(); data = state }
        assertFalse(nav.place.machinesMenu)
        assertTrue(sent.isEmpty())
        step { data = state.copy(ask = Ask("chatbot", Op.STOP, 1, 0)) }
        step { nav.back(); data = state }
        assertEquals(listOf(Action.CancelAsk), sent)
        step { nav.dirty = true; nav.back() }
        onNodeWithText("放弃没保存的改动？").assertIsDisplayed()
        step { nav.back() }
        assertEquals("chatbot", nav.place.detail)
        step { nav.dirty = false; nav.back() }
        onNodeWithText("看板").assertIsDisplayed()
    }

    /** 四个标签页停下来后就都搭好，来回换不再重新搭，藏着的也点不到。 */
    @Test fun tabsStayBuiltAfterSettling() = runAndroidComposeUiTest<MainActivity> {
        val daily = loadScene(resource("scenes/daily")).first
        val built = mutableMapOf<Page, Int>()
        val nav = Nav()
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    Frame(daily, nav, {}) { page ->
                        DisposableEffect(Unit) { built.merge(page, 1, Int::plus); onDispose { built[page] = -99 } }
                        BasicText("页 $page")
                    }
                }
            }
        }
        mainClock.advanceTimeBy(2000)
        waitForIdle()
        val expected = mapOf<Page, Int>(Page.Dash to 1, Page.Ops to 1, Page.Gpus to 1, Page.Settings to 1)
        assertEquals(expected, built.toMap())
        onNodeWithText("页 ${Page.Settings}").assertDoesNotExist()
        for (tab in listOf(Tab.OPS, Tab.GPU, Tab.SET, Tab.OPS, Tab.DASH, Tab.SET)) {
            runOnIdle { nav.show(tab) }
            mainClock.advanceTimeBy(500)
        }
        waitForIdle()
        onNodeWithText("页 ${Page.Settings}").assertExists()
        onNodeWithText("页 ${Page.Dash}").assertDoesNotExist()
        assertEquals(expected, built.toMap())
    }

    @Test fun returnToRealSourceAndClosePanelsInReverseOrder() {
        val nav = Nav(Place(Tab.OPS))
        nav.openSub(Sub.Forward)
        nav.openDetail("chatbot")
        val intent = nav.locatePort("demo", "chatbot")!!
        assertTrue(nav.consumePortLocate(intent))
        assertFalse(nav.consumePortLocate(intent))
        nav.locatePort("demo", "chatbot")
        nav.back()
        assertNull(nav.portLocateIntent)
        assertEquals(Sub.Forward, nav.place.sub)
        nav.back()
        nav.openStrata()
        assertEquals(Sub.Models("strata"), nav.place.sub)
        nav.back()
        nav.show(Tab.DASH)
        val closed = mutableListOf<String>()
        nav.setPanel(BackPanel.metricsDetail, true) { closed += "detail" }
        nav.openMetrics()
        assertTrue(nav.metricsOpen)
        nav.back()
        assertFalse(nav.metricsOpen)
        assertTrue(closed.isEmpty())
        nav.back()
        assertEquals(listOf("detail"), closed)
        nav.dirty = true
        nav.show(Tab.SET)
        assertEquals(Tab.DASH, nav.place.tab)
        nav.resolveDiscard(true)
        assertEquals(Tab.SET, nav.place.tab)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun dockDegradesImmediatelyAndRestoresAfterEightyStableMilliseconds() = kotlinx.coroutines.test.runTest {
        val dock = DockController()
        for (threshold in listOf(112, 124)) {
            fun resize(extra: Int) = dock.predict(this, threshold + extra, 114, 60, 0, threshold)
            resize(114)
            assertEquals(DockLevel.Full, dock.level)
            resize(113)
            assertEquals(DockLevel.Compact, dock.level)
            resize(59)
            assertEquals(DockLevel.Inline, dock.level)
            resize(60)
            testScheduler.advanceTimeBy(79)
            testScheduler.runCurrent()
            assertEquals(DockLevel.Inline, dock.level)
            resize(114)
            testScheduler.advanceTimeBy(79)
            testScheduler.runCurrent()
            assertEquals(DockLevel.Inline, dock.level)
            testScheduler.advanceTimeBy(1)
            testScheduler.runCurrent()
            assertEquals(DockLevel.Full, dock.level)
        }
    }

    @Test fun submitAndSaveKeepTheirWidthWhileBusy() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val nav = Nav(Place(Tab.OPS, sub = Sub.Frameworks("install")))
        var busy by mutableStateOf(false)
        var save by mutableStateOf(false)
        runOnUiThread { activity!!.setContent {
            LlmonTheme(false) {
                Frame(state, nav, {}) { page ->
                    if (page is Page.OpsSub) PageColumn(page) {
                        if (save) SaveBar("保存并重启", {}, {}, onSaveOnly = {}, busy = busy)
                        else SubmitBar("llama.cpp", "68 MiB", "下载并安装", {}, busy = busy)
                    }
                }
            }
        } }
        fun checkWidth(tag: String, label: String) {
            val button = onNodeWithTag(tag, true)
            val width = button.assertIsEnabled().fetchSemanticsNode().size.width
            runOnIdle { busy = true }
            button.assertIsNotEnabled().assert(hasAnyDescendant(hasText(label)))
            assertEquals(width, button.fetchSemanticsNode().size.width)
        }
        checkWidth("dock.submit", "正在提交")
        runOnIdle { busy = false; save = true }
        checkWidth("dock.save.1", "正在保存")
    }

    @Test fun launchSlotHasOneSubmissionTargetAcrossViewportChanges() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val nav = Nav(Place(Tab.OPS, sub = Sub.Launch))
        var tall by mutableIntStateOf(520)
        val lock = SubmitLock()
        var submitted = 0
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalDensity provides Density(3f), LocalInsets provides Insets(0.dp, 0.dp)) {
                        Box(Modifier.requiredSize(360.dp, tall.dp)) {
                            Frame(state, nav, {}) { page ->
                                PageColumn(page) {
                                    if (page == Page.OpsSub(Sub.Launch)) DockFormSlot(DockForm.Submit) { compact ->
                                        llmon.app.ui.parts.Btn(if (compact) "提交" else "开启生产", onClick = {
                                            if (lock.tryAcquire()) submitted++
                                        }, modifier = Modifier.k("submit"))
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        waitForIdle()
        onAllNodesWithTag("submit", true).assertCountEquals(1)
        onNodeWithText("开启生产").performClick()
        runOnIdle { tall = 150 }
        waitForIdle()
        onAllNodesWithTag("dock", true).assertCountEquals(0)
        onAllNodesWithTag("submit", true).assertCountEquals(1)
        onNodeWithText("提交").performClick()
        runOnIdle { tall = 520 }
        mainClock.advanceTimeBy(410)
        onAllNodesWithTag("dock", true).assertCountEquals(1)
        onAllNodesWithTag("submit", true).assertCountEquals(1)
        runOnIdle { assertEquals(1, submitted) }
    }

    @Test fun submitLockReleasesOnCancellationAndFailure() = kotlinx.coroutines.test.runTest {
        val lock = SubmitLock()
        val owner = Job()
        val scope = CoroutineScope(coroutineContext + owner)
        lock.launch(scope) { awaitCancellation() }
        assertTrue(lock.busy)
        lock.launch(scope) { fail("请求尚未结束时不应重复提交") }
        owner.cancelAndJoin()
        assertFalse(lock.busy)
        val failure = CompletableDeferred<Throwable>()
        val failed = CoroutineScope(coroutineContext + SupervisorJob() + CoroutineExceptionHandler { _, e -> failure.complete(e) })
        lock.launch(failed) { error("保存失败") }
        assertEquals("保存失败", failure.await().message)
        assertFalse(lock.busy)
        failed.cancel()
        var submitted = false
        lock.launch(this) { submitted = true }
        assertTrue(submitted)
        assertFalse(lock.busy)
    }

    @Test fun metricsUseTheCurrentPageAndBackClosesOnlyTheSheet() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 0f },
    ) {
        val nav = Nav(Place(Tab.SET))
        var data by mutableStateOf(state)
        runOnUiThread { activity!!.setContent {
            LlmonTheme(false) {
                App(data, nav) { if (it is Action.SetMetrics) data = data.copy(prefs = data.prefs.copy(metrics = it.metrics)) }
            }
        } }
        runOnIdle { nav.openMetrics() }
        onNodeWithTag("metrics.preset.3", true).performClick()
        onNodeWithTag("metrics.current", true).assertTextEquals("已选 0 / 13")
        onNodeWithTag("metrics.opt.0.0", true).performClick()
        onNodeWithTag("metrics.current", true).assertTextEquals("已选 1 / 13")
        runOnIdle { activity!!.onBackPressedDispatcher.onBackPressed() }
        onNodeWithTag("sheet", true).assertDoesNotExist()
        assertEquals(Place(Tab.SET), nav.place)
        assertFalse(nav.metricsOpen)
        assertEquals(listOf(MetricId.GENERATION_SPEED), data.prefs.metrics)
    }

    @Test fun portConflictUsesDetailConfirmationOnlyWithFullScope() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 0f },
    ) {
        val machine = state.machine!!
        val item = machine.instances.first().copy(state = RunState.FAILED, portInUse = true)
        var scope by mutableStateOf(Scope.FULL)
        val nav = Nav(Place(detail = item.id))
        var asked = 0
        val sent = mutableListOf<Action>()
        runOnUiThread { activity!!.setContent {
            LlmonTheme(false) {
                Frame(state.copy(machines = listOf(machine.copy(scope = scope, instances = listOf(item)))), nav, { sent += it }) {
                    if (it is Page.Detail) DockPortAction(it.instanceId) { asked++ }
                }
            }
        } }
        onNodeWithText("换空闲端口并启动").performClick()
        runOnIdle { assertEquals(1, asked); assertTrue(sent.isEmpty()); scope = Scope.OPERATE }
        onNodeWithText("换空闲端口并启动").assertDoesNotExist()
        onNodeWithText("启动").performClick()
        runOnIdle { assertEquals(listOf(Action.Request(item.id, Op.START)), sent) }
    }
}
