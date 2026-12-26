package llmon.app.ui.board

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.isDebugInspectorInfoEnabled
import androidx.compose.ui.test.*
import llmon.app.Paint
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

    @Test fun confirmAtBottomScrollsIntoViewSmoothlyAndCancelKeepsScroll() {
        film(daily) {
            val dockTop = top("dock")!!
            val beforeTop = top("inst.coder")!!
            val pairs = frames(
                act = { state = daily.copy(ask = Ask("coder", Op.RESTART, 0, 0)) },
                count = 26,
            ) { top("inst.coder") to height("inst.coder") }
            val tops = pairs.map { it.first }
            val heights = pairs.map { it.second }

            assertSmooth("确认展开上滚", tops)
            assertSmooth("确认展开高度", heights)
            val afterTop = tops.last()!!
            assertTrue("第二个实例展开确认应把页面往上滚：前=$beforeTop 后=$afterTop", afterTop < beforeTop - 20f)

            val rowBottom = afterTop + height("inst.coder")!!
            val btnBottom = test.onNodeWithText("确认重启", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.bottom / 3f
            assertTrue("确认按钮底边 $btnBottom 应在悬浮栏 $dockTop 上方至少 8dp", btnBottom <= dockTop - 8f + 0.5f)
            assertTrue("展开后行底边 $rowBottom 应在悬浮栏 $dockTop 上方至少 8dp", rowBottom <= dockTop - 8f + 0.5f)

            // 取消确认时不用滚回去。
            val afterCancel = frames(act = { state = daily }, count = 20) { top("inst.coder") }
            assertEquals("取消确认不应滚回去", afterTop, afterCancel.last()!!, 1f)
        }
    }

    @Test fun lastRowConfirmAlsoHasEnoughBottomPadding() {
        val start = bottomRunningState()
        film(start) {
            val dockTop = top("dock")!!
            val tops = frames(
                act = { state = start.copy(ask = Ask("q4-test", Op.RESTART, 0, 0)) },
                count = 26,
            ) { top("inst.q4-test") }
            assertSmooth("最后一行展开上滚", tops)
            val rowBottom = tops.last()!! + height("inst.q4-test")!!
            assertTrue("最后一行展开后底边 $rowBottom 应在悬浮栏 $dockTop 上方至少 8dp", rowBottom <= dockTop - 8f + 0.5f)
        }
    }

    @Test fun userScrollInterruptsConfirmAutoScroll() {
        val start = bottomRunningState()
        film(start) {
            val initialTop = top("inst.q4-test")!!
            test.mainClock.autoAdvance = false
            test.runOnUiThread { state = start.copy(ask = Ask("q4-test", Op.RESTART, 0, 0)) }
            repeat(7) {
                test.mainClock.advanceTimeByFrame()
                top("inst.q4-test")
            }
            val midTop = top("inst.q4-test")!!
            assertTrue("前几帧应已开始自动上滚：初=$initialTop 中=$midTop", midTop < initialTop - 10f)

            // 用户反向往下拖，自动滚动必须立刻让给用户，不能再把页面拉回去。
            test.onNodeWithTag("stream", useUnmergedTree = true).performTouchInput {
                down(center)
                moveBy(Offset(0f, 180f))
                up()
            }
            test.mainClock.advanceTimeByFrame()
            val afterDragTop = top("inst.q4-test")!!
            assertTrue("用户拖动后页面应跟手回落：中=$midTop 拖后=$afterDragTop", afterDragTop > midTop + 1f)

            repeat(20) {
                test.mainClock.advanceTimeByFrame()
                top("inst.q4-test")
            }
            test.mainClock.autoAdvance = true
            val finalTop = top("inst.q4-test")!!
            // 拖过页面顶端的那一点是下拉刷新，松手会弹回原位。
            assertTrue("用户接管后自动滚动不应再把页面拉回去：拖后=$afterDragTop 终=$finalTop", finalTop >= minOf(afterDragTop, initialTop) - 1f)
        }
    }

    @Test fun restartIconFadesFromFullAlphaWithoutDimmingAndIgnoresClicks() {
        val wasInspect = isDebugInspectorInfoEnabled
        isDebugInspectorInfoEnabled = true
        try {
            film(daily) {
                test.mainClock.autoAdvance = false
                assertEquals(1f, Paint(node("inst.chatbot.restart")!!).fade, 0.01f)
                test.runOnUiThread { state = daily.copy(ask = Ask("chatbot", Op.RESTART, 2, 0)) }
                var sawFading = false
                repeat(6) {
                    test.mainClock.advanceTimeByFrame()
                    val ic = node("inst.chatbot.restart")
                    if (ic != null) {
                        sawFading = true
                        assertEquals("淡出期间图标本体不应先掉到 0.4 透明度", 1f, Paint(ic).fade, 0.01f)
                    }
                }
                assertTrue("确认打开初期应能观察到图标淡出", sawFading)

                // 确认打开期间点淡出中的图标不应触发操作。
                test.runOnUiThread { state = daily }
                repeat(10) { test.mainClock.advanceTimeByFrame(); node("inst.chatbot.restart") }
                test.runOnUiThread { state = daily.copy(ask = Ask("chatbot", Op.RESTART, 2, 0)) }
                repeat(2) { test.mainClock.advanceTimeByFrame(); node("inst.chatbot.restart") }
                test.onNodeWithTag("inst.chatbot.restart", useUnmergedTree = true).performClick()
                assertTrue("确认打开期间点淡出中的图标不应触发操作：$sent", sent.isEmpty())
                test.mainClock.autoAdvance = true
            }
        } finally {
            isDebugInspectorInfoEnabled = wasInspect
        }
    }

    @Test fun rowSwapKeepsPreviousContentWhileFadingOut() {
        val checking = daily.copy(checking = setOf("chatbot"))
        film(checking) {
            test.onNodeWithText("正在核对状态", useUnmergedTree = true).assertExists()

            // 核对结束展开确认：淡出的旧内容仍应是「正在核对状态」，不能先变回读数。
            test.mainClock.autoAdvance = false
            test.runOnUiThread { state = daily.copy(ask = Ask("chatbot", Op.RESTART, 2, 0)) }
            repeat(4) {
                test.mainClock.advanceTimeByFrame()
                test.onNodeWithText("正在核对状态", useUnmergedTree = true).assertExists()
                test.onAllNodesWithTag("inst.chatbot.gen", useUnmergedTree = true).assertCountEquals(0)
            }

            repeat(20) { test.mainClock.advanceTimeByFrame() }
            test.onNodeWithText("重启 chatbot", substring = true, useUnmergedTree = true).assertExists()

            // 提交确认换成「正在核对状态」：淡出的确认文字也不应受最新实例数据改动影响。
            val renamed = daily.machine!!.let { m ->
                m.copy(instances = m.instances.map { if (it.id == "chatbot") it.copy(name = "other-name") else it })
            }
            test.runOnUiThread { state = daily.copy(machines = listOf(renamed), checking = setOf("chatbot"), ask = null) }
            repeat(4) {
                test.mainClock.advanceTimeByFrame()
                test.onNodeWithText("重启 chatbot", substring = true, useUnmergedTree = true).assertExists()
                test.onAllNodesWithText("重启 other-name", substring = true, useUnmergedTree = true).assertCountEquals(0)
            }

            repeat(20) { test.mainClock.advanceTimeByFrame() }
            test.mainClock.autoAdvance = true
            test.onNodeWithText("正在核对状态", useUnmergedTree = true).assertExists()
        }
    }

    @Test fun cancelConfirmKeepsWidthDelaysIconsAndKeepsRowHeightStable() {
        val wasInspect = isDebugInspectorInfoEnabled
        isDebugInspectorInfoEnabled = true
        try {
            val m = daily.machine!!
            val longInst = m.instances[0].copy(id = "long", name = "model-long-name-for-wrap-check")
            val withLong = daily.copy(machines = listOf(m.copy(instances = m.instances + longInst)))
            film(withLong) {
                // 打开确认再取消：淡出中的确认按钮右边界不左跳，整行高度平滑，图标等 104ms 再淡入。
                val base = withLong
                frames({ state = base.copy(ask = Ask("chatbot", Op.RESTART, 2, 0)) }, 24) { height("inst.chatbot") }
                val btnRight = test.onNodeWithText("确认重启", useUnmergedTree = true)
                    .fetchSemanticsNode().boundsInRoot.right / 3f

                val cancel = frames({ state = base }, 24) {
                    val h = height("inst.chatbot")!!
                    val right = test.onAllNodesWithText("确认重启", useUnmergedTree = true)
                        .fetchSemanticsNodes().firstOrNull { it.boundsInRoot.width > 0f }?.boundsInRoot?.right?.div(3f)
                    val fade = node("inst.chatbot.restart")?.layoutInfo?.parentInfo?.let { info ->
                        info.getModifierInfo().fold(1f) { acc, m ->
                            val iv = m.modifier as? androidx.compose.ui.platform.InspectableValue
                            if (iv?.nameFallback in listOf("alpha", "graphicsLayer")) {
                                acc * (iv?.inspectableElements?.firstOrNull { it.name == "alpha" }?.value as? Float
                                    ?: iv?.valueOverride as? Float ?: 1f)
                            } else acc
                        }
                    } ?: 0f
                    Triple(h, right, fade)
                }
                assertSmooth("取消确认高度", cancel.map { it.first })
                val rights = cancel.mapNotNull { it.second }
                assertTrue("淡出期间确认按钮不应左移：原=$btnRight 过程=$rights", rights.all { kotlin.math.abs(it - btnRight) < 1f })
                // 前 104ms（第 1~6 帧，0~80ms）图标还没开始淡入，之后平滑到 1。
                assertTrue("取消前 104ms 图标应保持透明：${cancel.take(7).map { it.third }}",
                    cancel.subList(1, 7).all { it.third <= 0.01f })
                assertEquals("取消完成后图标应恢复完全可见", 1f, cancel.last().third, 0.02f)

                // 空闲和生成切换、非只读长名字实例停止时，行高保持不变。
                val idleH = height("inst.coder")!!
                val busyCoder = withLong.machine!!.let { cur ->
                    cur.copy(instances = cur.instances.map {
                        if (it.id == "coder") it.copy(generation = 46.0, processing = 2) else it
                    })
                }
                test.runOnUiThread { state = withLong.copy(machines = listOf(busyCoder)) }
                test.waitForIdle()
                assertEquals("空闲切生成行高不应跳动", idleH, height("inst.coder")!!, 0.5f)

                val longH = height("inst.long")!!
                val stoppedLong = busyCoder.copy(instances = busyCoder.instances.map {
                    if (it.id == "long") it.copy(state = RunState.STOPPED, generation = null) else it
                })
                test.runOnUiThread { state = withLong.copy(machines = listOf(stoppedLong)) }
                test.waitForIdle()
                assertEquals("非只读长名字停止时行高不应跳动", longH, height("inst.long")!!, 0.5f)
            }
        } finally {
            isDebugInspectorInfoEnabled = wasInspect
        }
    }
}
