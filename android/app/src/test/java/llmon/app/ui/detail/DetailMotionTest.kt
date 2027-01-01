package llmon.app.ui.detail

import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.*
import kotlin.math.abs
import llmon.app.core.*
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.*
import llmon.app.ui.theme.Colors
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class DetailMotionTest {
    private val daily = loadScene(resource("scenes/daily")).first
    private val machine = daily.machine!!
    private val detail = Place(detail = "chatbot")
    private val lines = (1..200).map { "line %03d: log entry".format(it) }

    private fun withInst(edit: (Instance) -> Instance): AppState {
        val next = machine.copy(instances = machine.instances.map { if (it.id == "chatbot") edit(it) else it })
        return daily.copy(machines = listOf(next))
    }

    @Test fun failedBlockAppearsImmediatelyAndCollapsesOnRestart() {
        val failed = withInst {
            it.copy(state = RunState.FAILED, reason = "显存不足，还差 2.6 GiB。", log = lines)
        }
        val restarted = withInst {
            it.copy(state = RunState.STARTING, startedAt = 1_798_093_920_000L, reason = "", log = emptyList())
        }
        film(daily, detail) {
            val base = top("ribbon")!!
            val appear = frames({ state = failed }, 4) { top("ribbon")!! }
            assertTrue("失败区应 0ms 到位：$appear", appear.first { it != base } - base > 180f)

            val collapse = frames({ state = restarted }) { top("ribbon")!! }
            assertEquals(base, collapse.last(), 0.5f)
            assertSmooth("失败重启收起", collapse)
        }
    }

    @Test fun logBoxExpandsAndCollapsesSmoothlyPinnedToBottom() {
        val failed = withInst {
            it.copy(state = RunState.FAILED, reason = "显存不足", log = lines)
        }
        film(failed, detail) {
            fun pillText() = node("log.more.text")?.children?.firstOrNull()
                ?.config?.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text

            val fiveH = height("log")!!
            assertTrue("5 行日志初始高度应低于 200dp：$fiveH", fiveH < 200f)

            val openClick = node("log.more")!!.config[SemanticsActions.OnClick].action!!
            var expandFrame = 0
            var midBottomInk = 0
            val expand = frames({ openClick() }) {
                if (expandFrame++ == 5) {
                    val img = test.onNodeWithTag("log", true).captureToImage().toPixelMap()
                    val yStart = (img.height - 96).coerceAtLeast(0)
                    midBottomInk = (yStart until (img.height - 36).coerceAtLeast(yStart) step 2).sumOf { y ->
                        (20 until (img.width - 20).coerceAtLeast(20) step 2).count { img[it, y].red < .7f }
                    }
                }
                Triple(height("log")!!, top("log.more")!!, pillText())
            }
            assertTrue("日志展开途中底部也应贴着最后一行：$midBottomInk", midBottomInk > 20)
            assertEquals("展开按钮文字应当帧切换", "只看最后 5 行", expand[2].third)
            assertEquals(260f, expand.last().first, 1f)
            assertSmooth("日志展开高度", expand.map { it.first })
            assertSmooth("日志展开按钮位置", expand.map { it.second })

            // 展开完成后停在最后一行。
            val range = node("log")!!.config.getOrNull(SemanticsProperties.VerticalScrollAxisRange)
            assertNotNull("展开后日志应可滚动", range)
            assertEquals("展开后应贴着最后一行", range!!.maxValue(), range.value(), 1f)

            // 收起：按钮当帧换字，高度平滑回到 5 行。
            val settledBottom = test.onNodeWithTag("log", true).captureToImage().toPixelMap().let { img ->
                val yStart = (img.height - 96).coerceAtLeast(0)
                (yStart until img.height - 36 step 2).sumOf { y ->
                    (20 until img.width - 20 step 2).count { img[it, y].red < .7f }
                }
            }
            assertTrue("展开后日志底部应有最后一行文字像素：$settledBottom", settledBottom > 20)
            assertEquals("展开途中的末尾和落定后是同一段文字", settledBottom.toFloat(), midBottomInk.toFloat(), settledBottom * .1f)

            val closeClick = node("log.more")!!.config[SemanticsActions.OnClick].action!!
            val collapse = frames({ closeClick() }) {
                Triple(height("log")!!, top("log.more")!!, pillText())
            }
            assertEquals("收起按钮文字应当帧切换", "看最近 200 行", collapse[2].third)
            assertEquals(fiveH, collapse.last().first, 1f)
            assertSmooth("日志收起高度", collapse.map { it.first })
            assertSmooth("日志收起按钮位置", collapse.map { it.second })
        }
    }

    @Test fun runningLogClosesBeforeLeavingDetail() {
        film(withInst { it.copy(state = RunState.RUNNING, log = lines) }, detail) {
            val toggle = node("runlog.toggle")!!.config[SemanticsActions.OnClick].action!!
            val before = top("facts.key.0")!!
            val positions = frames({ toggle() }) { top("facts.key.0") }
            assertSmooth("展开运行日志", positions)
            assertTrue(positions.last()!! - before >= 260f)
            test.runOnUiThread { test.activity!!.onBackPressedDispatcher.onBackPressed() }
            test.waitForIdle()
            assertNull(node("log"))
            assertNotNull(node("runlog.toggle"))
        }
    }

    @Test fun offlineKeepsReadingsAndTintsTheActualText() = film(daily, detail) {
        val value = test.onNodeWithTag("ttft", true)
        fun darkestRed(): Float {
            val pixels = value.captureToImage().toPixelMap()
            return (0 until pixels.height).minOf { y -> (0 until pixels.width).minOf { x -> pixels[x, y].red } }
        }
        assertEquals(Colors.light.ink.red, darkestRed(), .01f)
        test.runOnUiThread { state = daily.copy(machines = listOf(machine.copy(trouble = Trouble.KEY))) }
        value.assertTextEquals("1.5 s")
        assertEquals(Colors.light.soft.red, darkestRed(), .01f)
        test.onNodeWithTag("addr.edit_port", true).assertIsNotEnabled()
        test.runOnUiThread { state = daily }
        assertEquals(Colors.light.ink.red, darkestRed(), .01f)
    }

    @Test fun ribbonAppearsAndClearsSmoothly() {
        val noHist = withInst { it.copy(series = List(90) { null }) }
        val stoppedWithHist = withInst { it.copy(state = RunState.STOPPED, generation = null) }
        val stoppedNoHist = withInst { it.copy(state = RunState.STOPPED, generation = null, series = List(90) { null }) }
        film(noHist, detail) {
            val baseTtft = top("ttft.label")!!
            val open = frames({ state = daily }) { top("ttft.label")!! }
            assertTrue("曲线应展开：$open", open.last() > baseTtft + 90f)
            assertSmooth("详情曲线首次出现", open)

            val ribbonBox = node("ribbon")!!.boundsInRoot
            var clearFrame = 0
            var midClearInk = 0
            val clearLive = frames({ state = noHist }) {
                if (clearFrame++ == 4) {
                    val img = test.onRoot().captureToImage().toPixelMap()
                    val x0 = ribbonBox.left.toInt().coerceIn(0, img.width - 1)
                    val x1 = ribbonBox.right.toInt().coerceIn(x0, img.width)
                    val y0 = ribbonBox.top.toInt().coerceIn(0, img.height - 1)
                    val y1 = (ribbonBox.top + ribbonBox.height * 0.5f).toInt().coerceIn(y0, img.height)
                    val bg = img[0, 0]
                    for (y in y0 until y1 step 2) for (x in x0 until x1 step 2) {
                        val px = img[x, y]
                        if (abs(px.red - bg.red) + abs(px.green - bg.green) + abs(px.blue - bg.blue) > 0.06f) {
                            midClearInk++
                        }
                    }
                }
                top("ttft.label")!!
            }
            assertTrue("详情曲线收起途中应继续画最后一份数据，不能先变空：$midClearInk", midClearInk > 10)
            assertEquals(baseTtft, clearLive.last(), 0.5f)
            assertSmooth("详情曲线清空收起", clearLive)

            // 停止状态 15 分钟后曲线清空，下面基本信息整体平滑上移。
            frames({ state = stoppedWithHist }) { top("facts.key.0")!! }
            val clearStopped = frames({ state = stoppedNoHist }) { top("facts.key.0")!! }
            assertTrue("停止后清空应明显上移：$clearStopped", clearStopped.first() - clearStopped.last() > 150f)
            assertSmooth("停止实例曲线清空收起", clearStopped)
            assertTrue(abs(clearStopped.last() - clearStopped.first()) > 150f)
        }
    }
}
