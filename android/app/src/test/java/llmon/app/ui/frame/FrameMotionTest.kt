package llmon.app.ui.frame

import android.graphics.Insets
import android.view.WindowInsets
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import kotlin.math.abs
import llmon.app.core.*
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class FrameMotionTest {
    private val daily = loadScene(resource("scenes/daily")).first
    private val machine = daily.machine!!
    private val detail = Place(detail = "chatbot")
    private val settings = Place(Tab.SET, sub = Sub.MachinePage(machine.id))
    private val first = Snack(1, "已更新", undo = true)

    private fun Film.undoTop() = test.onAllNodesWithText("撤销", useUnmergedTree = true)
        .fetchSemanticsNodes().firstOrNull()?.positionInRoot?.y?.div(3f)

    @Test fun checkingInterruptedByConfirmation() = film(daily.copy(snack = first), detail) {
        // 提示条始终贴着实际外壳，dock 节点本身量到的是两个内容框中较大的那个。
        val start = undoTop()!!
        fun size() = 64f + start - undoTop()!!
        val ask = state.copy(ask = Ask("chatbot", Op.RESTART, 1, 0))
        frames({ state = state.copy(checking = setOf("chatbot")) }, 3) { size() }
        test.mainClock.autoAdvance = false
        test.mainClock.advanceTimeBy(100, ignoreFrameDuration = true)
        val opening = frames({ state = ask }) { size() }
        assertEquals(136f, opening.last(), 1f)
        frames({ state = state.copy(ask = null) }) { size() }
        frames({ state = ask }, 9) { size() }
        val cancel = frames({ state = state.copy(ask = null) }) { size() }
        assertSmooth("核对转确认", opening)
        assertTrue(cancel.first() in 90f..120f)
        assertSmooth("取消", cancel)
        assertEquals(64f, cancel.last(), 1f)
    }

    @Test fun snackRisesReplacesAndLeaves() = film(daily) {
        val enter = frames({ state = state.copy(snack = first) }) { undoTop() }.filterNotNull()
        val change = frames({ state = state.copy(snack = Snack(2, "已删除", undo = true)) }) { undoTop() }
        val exit = frames({ state = daily }) {
            val y = undoTop()
            if (state.snack == null && y != null) {
                test.onNodeWithText("已删除", useUnmergedTree = true).assertExists()
                test.onNodeWithText("撤销").assertHasNoClickAction()
            }
            y
        }
        assertEquals(14f, enter.first() - enter.last(), 1f)
        assertSmooth("提示条进场", enter)
        assertTrue(change.all { it == enter.last() })
        assertEquals(14f, exit.filterNotNull().last() - enter.last(), 1f)
        assertSmooth("提示条退场", exit)
        assertNull(exit.last())
    }

    @Test fun rekeyNeverShowsTabs() = film(daily, settings) {
        val enter = frames({ state = daily.copy(binding = Binding(BindStep.HOME, rekey = machine.id)) }) { top("dock") }
        val exit = frames({ state = daily }) { top("dock") }
        assertTrue((enter + exit).all { it == null })
    }

    @Test fun keyboardMovesDock() = film(daily) {
        fun keyboard(height: Int) = frames({
            test.activity!!.window.decorView.dispatchApplyWindowInsets(WindowInsets.Builder()
                .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, height)).build())
        }) { top("dock") }.filterNotNull()
        val down = keyboard(600)
        val up = keyboard(0)
        assertEquals(100f, down.last() - down.first(), 1f)
        assertEquals(100f, up.first() - up.last(), 1f)
        assertEquals(down.first(), up.last(), 1f)
        assertSmooth("键盘弹出", down)
        assertSmooth("键盘收起", up)
    }

    @Test fun logsScrollBeforeRefresh() {
        val failed = machine.instances.first().copy(state = RunState.FAILED, log = List(200) { "log $it" })
        film(daily.copy(machines = listOf(machine.copy(instances = listOf(failed)))), detail) {
            test.onNodeWithTag("log.more", true).performClick()
            val range = node("log")!!.config[SemanticsProperties.VerticalScrollAxisRange]
            val log = test.onNodeWithTag("log", true)
            test.mainClock.autoAdvance = false
            log.performTouchInput { down(Offset(100f, 90f)) }
            val track = frames({}, 14) {
                log.performTouchInput { moveBy(Offset(0f, 28f)) }
                range.value() / 3
            }
            test.waitForIdle()
            assertSmooth("日志回滚", track)
            log.performTouchInput { up() }
            test.waitForIdle()
            assertTrue(track.first() - track.last() > 100)
            assertTrue(sent.none { it is Action.Reread })
            log.performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, -range.maxValue()) }
            test.waitForIdle()
            assertEquals(0f, range.value(), 1f)
            log.performTouchInput { swipeDown(startY = 90f, endY = 510f) }
            test.waitForIdle()
            assertEquals(listOf(Action.Reread("chatbot")), sent)
        }
    }

    @Test fun refreshStartsAtZero() = film(daily, detail) {
        val title = test.onNodeWithTag("title", true)
        test.mainClock.autoAdvance = false
        title.performTouchInput { down(center) }
        val track = frames({}, 16) {
            val y = top("title")!!
            title.performTouchInput { moveBy(Offset(0f, 6f)) }
            y
        }
        title.performTouchInput { moveBy(Offset(0f, 300f)); up() }
        test.waitForIdle()
        assertTrue(track.zipWithNext().all { (a, b) -> abs(a - b) < 2f })
        assertTrue(track.last() - track.first() > 5f)
        assertEquals(listOf(Action.Reread("chatbot")), sent)
    }

    @Test fun thirdTabContinuesOnTop() = film(daily) {
        val gpu = node("tab.gpu")!!.config[SemanticsActions.OnClick].action!!
        val set = node("tab.set")!!.config[SemanticsActions.OnClick].action!!
        fun x() = node("dock.line")!!.positionInRoot.x / 3
        frames({ gpu() }, 8) { x() }
        val next = frames({ set() }) { x() to node("inst.chatbot")?.boundsInRoot?.height }
        assertEquals(next.first().first, next[1].first, 1f)
        assertSmooth("选中线", next.map { it.first })
        assertTrue(next.take(23).all { (it.second ?: 0f) > 0 })
        assertTrue((next.last().second ?: 0f) == 0f)
    }

    private fun unbind(index: Int, last: Boolean = false) {
        val rest = if (last) emptyList() else listOf(Machine("other", "other"))
        val after = daily.copy(machines = rest, binding = if (last) Binding(BindStep.HOME) else null)
        film(daily.copy(machines = listOf(machine) + rest, current = index), settings) {
            test.onNodeWithTag("unbind", true).performClick()
            val confirm = test.onAllNodesWithText("解除绑定").onLast().fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            val visible = frames({ confirm(); state = after }) { top("rekey") }
            assertTrue(Action.Unbind(machine.id) in sent)
            assertTrue(visible.take(23).all { it != null })
            assertNull(visible.last())
        }
    }

    @Test fun unbindCurrent() = unbind(0)
    @Test fun unbindOther() = unbind(1)
    @Test fun unbindLast() = unbind(0, last = true)
}
