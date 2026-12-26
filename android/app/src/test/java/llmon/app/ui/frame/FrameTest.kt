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

    @Test fun layout() {
        var maxError = 0f
        for (id in listOf("daily", "detail", "failed", "blocked", "gpu", "settings", "box", "bind")) {
            val (loaded, start) = loadScene(resource("scenes/$id"))
            val data = loaded.copy(prefs = Prefs(look = Look.SYSTEM))
            for (width in listOf(360, 390, 430)) for (scale in listOf(1f, 1.3f)) {
                val diff = Baseline.check(id, width, scale, dark = width == 430 && scale == 1.3f, only = listOf("dock", "tab.")) {
                    Frame(data, remember { Nav(start) }, {}) { }
                }
                maxError = maxOf(maxError, diff)
            }
        }
        println("悬浮栏文字宽度最大误差 ${maxError}dp")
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
        onNodeWithText(ask.text(state.machine!!.instances.first().name)).assertExists()
        val box = dock()
        assertEquals(350f, box.size.width / 3f, 1f)
        assertEquals(135f, box.size.height / 3f, 1f)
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
        assertEquals(listOf(Action.CancelAsk), sent)
        assertTrue(nav.place.machinesMenu)
        step { nav.back() }
        assertFalse(nav.place.machinesMenu)
        step { nav.dirty = true; nav.back() }
        onNodeWithText("放弃没保存的改动？").assertIsDisplayed()
        step { nav.back() }
        assertEquals("chatbot", nav.place.detail)
        step { nav.dirty = false; nav.back() }
        onNodeWithText("看板").assertIsDisplayed()
    }

    /** 三个标签页停下来后就都搭好，来回换不再重新搭，藏着的也点不到。 */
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
        mainClock.advanceTimeBy(1500)
        waitForIdle()
        assertEquals(mapOf<Page, Int>(Page.Dash to 1, Page.Gpus to 1, Page.Settings to 1), built.toMap())
        onNodeWithText("页 ${Page.Settings}").assertDoesNotExist()
        for (tab in listOf(Tab.GPU, Tab.SET, Tab.GPU, Tab.DASH, Tab.SET)) {
            runOnIdle { nav.show(tab) }
            mainClock.advanceTimeBy(500)
        }
        waitForIdle()
        onNodeWithText("页 ${Page.Settings}").assertExists()
        onNodeWithText("页 ${Page.Dash}").assertDoesNotExist()
        assertEquals(mapOf<Page, Int>(Page.Dash to 1, Page.Gpus to 1, Page.Settings to 1), built.toMap())
    }
}
