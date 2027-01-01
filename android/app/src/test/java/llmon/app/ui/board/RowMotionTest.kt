package llmon.app.ui.board

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.isDebugInspectorInfoEnabled
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import llmon.app.Paint
import llmon.app.core.*
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.*
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.srgbLerp
import llmon.app.ui.theme.wrappable
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class RowMotionTest {
    private val daily = loadScene(resource("scenes/daily")).first

    private fun bottomRunningState(): AppState {
        val m = daily.machine!!
        // 让最后一行也处于运行中，确认底部留白够滚到悬浮栏上方。
        val insts = m.instances.map {
            if (it.id == "q4-test") it.copy(state = RunState.RUNNING, generation = 12.0, prompt = 0.0, processing = 0, queued = 0, vramBytes = 4L shl 30)
            else it
        }
        return daily.copy(machines = listOf(m.copy(instances = insts)))
    }

    @Test fun checkingPreservesWrappedReadingsAndQuickActionPositions() {
        val machine = daily.machine!!
        val rows = machine.instances.map { if (it.id == "chatbot") it.copy(generation = null, queued = null, vramBytes = null) else it }
        val normal = daily.copy(machines = listOf(machine.copy(instances = rows.drop(1).map { it.copy(state = RunState.RUNNING) } + rows.first())))
        film(normal, width = 360) {
            test.onNodeWithTag("inst.q4-test", true).performScrollTo()
            assertTrue(top("inst.chatbot.vram")!! > top("inst.chatbot.gen")!!)
            fun geometry() = Triple(height("inst.chatbot"), top("inst.chatbot.restart"), top("inst.chatbot.stop"))
            val before = geometry()
            val checking = normal.copy(checking = setOf("chatbot"))
            val asking = normal.copy(ask = Ask("chatbot", Op.RESTART, null, null))
            for (next in listOf(checking, asking, normal)) {
                val positions = frames({ state = next }) { geometry() }
                assertTrue("核对前后位置改变：$positions", positions.all { it == before })
                if (next == checking) test.onNodeWithTag("inst.chatbot.read", true).assertTextEquals("正在核对状态")
                if (next == asking) test.onNodeWithText("确认重启").assertIsDisplayed()
            }
        }
    }

    @Test fun dockConfirmsWithoutMovingTheRowOrItsButtons() {
        val machine = daily.machine!!
        for (op in listOf(Op.RESTART, Op.STOP, Op.ABORT)) {
            val start = if (op != Op.ABORT) daily else daily.copy(machines = listOf(machine.copy(
                instances = machine.instances.map { if (it.id == "coder") it.copy(state = RunState.STARTING) else it })))
            film(start, width = 360) {
                test.onNodeWithTag("inst.q4-test", true).performScrollTo()
                val button = if (op == Op.RESTART) "inst.coder.restart" else "inst.coder.stop"
                fun geometry() = Triple(top("inst.coder")!!, height("inst.coder")!!, top(button)!!)
                val initial = geometry()
                val bottom = top("dock")!! + height("dock")!!
                val ask = Ask("coder", op, 2, 0)
                val action = node(button)!!.config[SemanticsActions.OnClick].action!!
                val frames = frames({ action(); state = start.copy(ask = ask) }) {
                    assertEquals(bottom, top("dock")!! + height("dock")!!, .01f)
                    geometry()
                }
                assertEquals(listOf(Action.Request("coder", op)), sent)
                assertTrue("$op 行或按钮移动了 $frames", frames.all { it == initial })
                test.onNodeWithTag("sure.title", true).assertTextEquals("${op.label} coder")
                test.onNodeWithTag("sure.text", true).assertTextEquals(if (op == Op.ABORT) "这次启动会立即中止" else ask.impact())
                test.onNodeWithText("确认${op.label}").assertIsDisplayed()
                assertEquals(328f, node("dock")!!.size.width / 3f, 0f)
                assertTrue(frames({ state = start }) { geometry() }.all { it == initial })
            }
        }
    }

    @Test fun lastRowStillScrollsAboveTheExpandedDock() {
        val start = bottomRunningState()
        film(start) {
            val initial = top("inst.q4-test")!!
            val positions = frames({ state = start.copy(ask = Ask("q4-test", Op.RESTART, 0, 0)) }) { top("inst.q4-test") }
            assertTrue(positions.all { it == initial })
            test.onNode(hasScrollAction() and hasAnyDescendant(hasTestTag("inst.q4-test")), true)
                .performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, 5000f) }
            test.waitForIdle()
            val bottom = top("inst.q4-test")!! + height("inst.q4-test")!!
            assertTrue("最后一行底边 $bottom，悬浮栏顶边 ${top("dock")}，原位置 $initial", bottom <= top("dock")!! - 8f)
        }
    }

    @Test fun userScrollDuringConfirmationIsNotReversed() = film(daily) {
        test.onNodeWithTag("metrics.pick", true).performScrollTo()
        test.mainClock.autoAdvance = false
        test.runOnUiThread { state = daily.copy(ask = Ask("chatbot", Op.RESTART, 2, 0)) }
        repeat(5) { test.mainClock.advanceTimeByFrame(); test.waitForIdle() }
        val y = top("inst.chatbot")!!
        test.onNodeWithTag("inst.chatbot.open", true).performTouchInput {
            down(center); moveBy(Offset(0f, 180f)); up()
        }
        test.mainClock.advanceTimeByFrame()
        val moved = top("inst.chatbot")!!
        assertTrue(moved > y)
        test.mainClock.autoAdvance = true
        test.waitForIdle()
        assertTrue(top("inst.chatbot")!! >= moved - 1f)
        test.onNodeWithText("确认重启").assertIsDisplayed()
    }

    @Test fun highlightedRowKeepsQuickActionsAndUsesTheActionColor() {
        val inspect = isDebugInspectorInfoEnabled
        isDebugInspectorInfoEnabled = true
        try {
            film(daily) {
                val c = Colors.light
                for (op in listOf(Op.RESTART, Op.STOP)) {
                    frames({ state = daily.copy(ask = Ask("chatbot", op, 2, 0)) }) {
                        assertEquals(1f, Paint(node("inst.chatbot.restart")!!).fade, 0f)
                    }
                    val row = Paint(node("inst.chatbot")!!)
                    assertNull(row.radius)
                    assertEquals(srgbLerp(c.surfaceElevated, c.accent, .07f), row.fill)
                    assertNull(Paint(node("inst.coder")!!).fill)
                    assertEquals(18f, Paint(node("dock")!!).radius)
                    val cancel = node("sure.cancel")!!
                    val yes = node("sure.go")!!
                    assertEquals(1.35f, yes.size.width.toFloat() / cancel.size.width, .01f)
                    assertNull(Paint(cancel).fill)
                    assertEquals(99f, Paint(cancel).radius)
                    val warn = op == Op.RESTART
                    val paint = Paint(yes)
                    assertEquals(99f, paint.radius)
                    assertEquals(if (warn) srgbLerp(c.surfaceElevated, c.warn, .2f) else c.bad, paint.fill)
                    val face = Paint(node(if (warn) "inst.chatbot.restart" else "inst.chatbot.stop")!!).face()
                    assertEquals(paint.fill, face.fill)
                    assertEquals(if (warn) c.warn else null, face.line)
                    test.onNodeWithTag("inst.chatbot.stop", true).performSemanticsAction(SemanticsActions.OnClick)
                    assertEquals(Action.Request("chatbot", Op.STOP), sent.last())
                }
            }
        } finally { isDebugInspectorInfoEnabled = inspect }
    }

    @Test fun checkingStaysInTheRowAndReleasesTheOldConfirmation() {
        val checking = daily.copy(checking = setOf("chatbot"))
        film(checking) {
            test.onNodeWithTag("inst.chatbot.read", true).assertTextEquals("正在核对状态")
            test.onNodeWithTag("inst.chatbot.restart", true).assertIsNotEnabled()
            frames({ state = daily.copy(ask = Ask("chatbot", Op.RESTART, 2, 0)) }) { height("inst.chatbot") }
            test.onNodeWithTag("inst.chatbot.queue", true).assertExists()
            test.onNodeWithTag("sure.title", true).assertTextEquals("重启 chatbot")
            val renamed = daily.machine!!.let { m -> m.copy(instances = m.instances.map { it.copy(name = "other-name") }) }
            frames({ state = checking.copy(machines = listOf(renamed)) }) {
                test.onNodeWithText("重启 other-name", useUnmergedTree = true).assertDoesNotExist()
                node("sure.go")?.config?.get(SemanticsActions.OnClick)?.action?.let { action ->
                    if (node("inst.chatbot.read") != null) test.runOnUiThread { action() }
                }
            }
            assertTrue(sent.isEmpty())
            test.onNodeWithText("正在核对状态", useUnmergedTree = true).assertExists()
            test.onNodeWithText("确认重启", useUnmergedTree = true).assertDoesNotExist()
        }
    }

    @Test fun secondHandoffKeepsTheOldCardLockedUntilTheLatestReply() = film(bottomRunningState()) {
        val normal = state
        val a = Ask("chatbot", Op.RESTART, 1, 0)
        val b = Ask("coder", Op.STOP, 2, 0)
        val c = Ask("q4-test", Op.STOP, 3, 0)
        test.runOnIdle { state = normal.copy(ask = a) }
        for (ask in listOf(b, c)) {
            test.onNodeWithTag("inst.${ask.instanceId}.stop", true).performSemanticsAction(SemanticsActions.OnClick)
            test.runOnIdle { state = normal.copy(checking = setOf(ask.instanceId)) }
            test.onNodeWithTag("sure.title", true).assertTextEquals("重启 chatbot")
        }
        test.runOnIdle { state = state.copy(ask = b) }
        test.onNodeWithTag("sure.title", true).assertTextEquals("重启 chatbot")
        test.onNodeWithText("确认重启").assertDoesNotExist()
        test.runOnIdle { state = normal.copy(ask = c) }
        test.onNodeWithTag("sure.title", true).assertTextEquals("停止 ${normal.machine!!.instances.first { it.id == c.instanceId }.name}".wrappable())
        test.onNodeWithText("确认停止").performClick()
        assertEquals(listOf(Action.Request(b.instanceId, Op.STOP), Action.Request(c.instanceId, Op.STOP), Action.Confirm(c)), sent)
    }

    @Test fun handoffLocksBothTargetsThenResizesForTheNewImpact() = film(daily) {
        val first = Ask("chatbot", Op.RESTART, 2, 0)
        val next = Ask("coder", Op.STOP, null, null)
        test.runOnIdle { state = daily.copy(ask = first) }
        val height = height("dock")!!
        test.onNodeWithTag("inst.coder.stop", true).performSemanticsAction(SemanticsActions.OnClick)
        assertEquals(listOf(Action.Request("coder", Op.STOP)), sent)
        test.runOnIdle { state = daily.copy(checking = setOf("coder")) }
        test.onNodeWithTag("tab.dash", true).assertDoesNotExist()
        test.onNodeWithText("确认重启").assertDoesNotExist()
        assertEquals(height, height("dock")!!, 0f)
        test.mainClock.autoAdvance = false
        test.runOnUiThread { state = daily.copy(ask = next) }
        repeat(6) {
            test.mainClock.advanceTimeByFrame()
            test.waitForIdle()
        }
        test.onAllNodesWithTag("sure.go", true).assertCountEquals(2)
        test.onAllNodesWithTag("sure.go", true).fetchSemanticsNodes().forEach { button ->
            test.runOnUiThread { button.config[SemanticsActions.OnClick].action!!.invoke() }
        }
        test.onNodeWithText("确认停止").assertDoesNotExist()
        assertEquals(1, sent.size)
        repeat(5) { test.mainClock.advanceTimeByFrame(); test.waitForIdle() }
        test.onNodeWithText("确认停止").performClick()
        assertEquals(Action.Confirm(next), sent.last())
        test.mainClock.autoAdvance = true
        test.waitForIdle()
        assertTrue(height("dock")!! > height + 10f)
        test.onNodeWithTag("sure.title", true).assertTextEquals("停止 coder")
        test.onNodeWithText("确认重启", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test fun quickActionIsSeparateAndStaysFixedUntilRelease() = film(daily) {
        test.onNodeWithTag("inst.q4-test", true).performScrollTo()
        val restart = test.onNodeWithTag("inst.chatbot.restart", true)
        val info = node("inst.chatbot.open")!!
        val before = restart.fetchSemanticsNode().positionInRoot
        assertEquals(0f, before.x - info.positionInRoot.x - info.size.width, 1f)
        assertEquals(44 * 3, restart.fetchSemanticsNode().size.width)
        assertEquals(44 * 3f, node("inst.chatbot.stop")!!.positionInRoot.x - before.x, 1f)
        val m = daily.machine!!
        val changed = m.copy(alerts = listOf(Alert("a", AlertKind.FAILED, "chatbot", title = "异常", text = "检查")),
            instances = m.instances.map { it.copy(generation = 98.0, revisionPending = true) })
        restart.performTouchInput { down(center) }
        val positions = frames({ state = daily.copy(machines = listOf(changed)) }, 22) {
            node("inst.chatbot.restart")!!.positionInRoot
        }
        assertTrue("按住期间快捷操作不应移动 $positions", positions.all { it == before })
        restart.performTouchInput { up() }
        assertEquals(listOf(Action.Request("chatbot", Op.RESTART)), sent)
    }

    @Test fun permissionStateRevisionOrRemovalCancelsEvenIfTheOldRowReturns() = film(daily) {
        val m = daily.machine!!
        val row = test.onNodeWithTag("inst.chatbot.restart", true)
        for (next in listOf(m.copy(scope = Scope.READ),
            m.copy(instances = m.instances.map { it.copy(state = RunState.STOPPED) }),
            m.copy(instances = m.instances.map { it.copy(revisionId = "new") }),
            m.copy(instances = m.instances.filterNot { it.id == "chatbot" }))) {
            test.onNodeWithTag("inst.q4-test", true).performScrollTo()
            val before = row.fetchSemanticsNode().positionInRoot
            row.performTouchInput { down(center) }
            test.runOnIdle { state = daily.copy(machines = listOf(next)) }
            test.waitForIdle()
            assertEquals(before, row.fetchSemanticsNode().positionInRoot)
            test.runOnIdle { state = daily }
            test.waitForIdle()
            row.performTouchInput { up() }
            test.waitForIdle()
            assertTrue("失效的按压不应发送请求：$sent", sent.isEmpty())
        }
    }

    @Test fun failureReasonIsImmediateWhileHeightChanges() {
        val machine = daily.machine!!
        val stopped = machine.instances.first().copy(state = RunState.STOPPED, since = null)
        val failed = stopped.copy(state = RunState.FAILED, shortReason = "显存不足")
        fun one(item: Instance) = daily.copy(machines = listOf(machine.copy(instances = listOf(item))))
        film(one(stopped)) {
            val trace = frames({ state = one(failed) }, 22) { height("inst.chatbot")!! to (node("inst.chatbot.read") != null) }
            assertEquals(60f, trace.first().first, .5f)
            assertTrue(trace.first { it.second }.first < 61f)
            assertEquals(72f, trace.last().first, .5f)
            assertSmooth("失败行增高", trace.map { it.first })
            test.onNodeWithTag("inst.chatbot.read", true).assertTextEquals("显存不足")
            test.onNodeWithTag("inst.chatbot.stop", true).assertDoesNotExist()
        }
    }

    @Test fun duplicateConfirmCannotDispatchTwice() = film(daily) {
        val ask = Ask("chatbot", Op.RESTART, 2, 0)
        test.runOnIdle { state = daily.copy(ask = ask) }
        test.waitForIdle()
        val action = node("sure.go")!!.config[SemanticsActions.OnClick].action!!
        test.runOnUiThread { action(); action() }
        test.waitForIdle()
        assertEquals(listOf(Action.Confirm(ask)), sent)
        test.onNodeWithTag("sure.go", true).assertIsNotEnabled()
    }
}
