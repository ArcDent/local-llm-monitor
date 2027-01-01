package llmon.app.ui.gpu

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlinx.coroutines.CompletableDeferred
import llmon.app.MainActivity
import llmon.app.core.*
import llmon.app.loadScene
import llmon.app.net.Reply
import llmon.app.resource
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import llmon.app.ui.frame.Page
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.LlmonTheme
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@OptIn(ExperimentalTestApi::class)
class GpuMotionTest {
    private val daily = loadScene(resource("scenes/daily")).first
    private val giB = 1L shl 30

    @Test fun vramTrackAnimatesWidthEnterAndExitSmoothly() {
        val giB = 1L shl 30
        val m = daily.machine!!
        val g0 = m.gpus.single()
        fun withParts(parts: List<GpuPart>, usedGiB: Long): AppState =
            daily.copy(machines = listOf(m.copy(gpus = listOf(g0.copy(parts = parts, usedBytes = usedGiB * giB)))))

        film(daily, Place(Tab.GPU)) {
            val view = test.activity!!.window.decorView
            fun barWidthDp(color: Color): Float {
                val box = node("gpu.0.track")!!.boundsInRoot
                val bmp = Bitmap.createBitmap(view.width.coerceAtLeast(1), view.height.coerceAtLeast(1), Bitmap.Config.ARGB_8888)
                test.runOnUiThread { view.draw(Canvas(bmp)) }
                val target = color.toArgb()
                val y = ((box.top + box.bottom) / 2f).toInt().coerceIn(0, bmp.height - 1)
                var count = 0
                for (x in box.left.toInt().coerceAtLeast(0) until box.right.toInt().coerceAtMost(bmp.width)) {
                    if (bmp.getPixel(x, y) == target) count++
                }
                return count / 3f
            }

            // 1. 已有段比例变化：260ms 顺滑过渡，不跳变。
            val resized = withParts(listOf(GpuPart("chatbot", 14 * giB), GpuPart("coder", 4 * giB)), usedGiB = 19)
            val resizeFrames = frames(act = { state = resized }, count = 24) { barWidthDp(Colors.light.lanes[0]) }
            assertTrue("chatbot 显存段应明显变宽：$resizeFrames", resizeFrames.last() > resizeFrames.first() + 40f)
            assertSmooth("显存条段宽变化", resizeFrames)

            // 2. 新出现的段从 0 长出来。
            val q4Color = Colors.light.lanes[m.instances.first { it.id == "q4-test" }.color - 1]
            val added = withParts(
                listOf(GpuPart("chatbot", 14 * giB), GpuPart("coder", 4 * giB), GpuPart("q4-test", 4 * giB)),
                usedGiB = 23,
            )
            val enterFrames = frames(act = { state = added }, count = 24) { barWidthDp(q4Color) }
            assertEquals("新增段起点应为 0：$enterFrames", 0f, enterFrames.first(), 0.5f)
            assertTrue("新增段应长到目标宽：$enterFrames", enterFrames.last() > 30f)
            assertSmooth("显存条新增段", enterFrames)

            // 3. 消失的段收到 0 再去掉。
            val exitFrames = frames(act = { state = resized }, count = 24) { barWidthDp(q4Color) }
            assertTrue("消失前应有宽度：$exitFrames", exitFrames.first() > 30f)
            assertEquals("消失后应收到 0：$exitFrames", 0f, exitFrames.last(), 0.5f)
            assertSmooth("显存条消失段", exitFrames)
        }
    }

    @Test fun gpuVramPartsAnimateRowsAndKeepNameStable() {
        val m = daily.machine!!
        val g0 = m.gpus.single()
        fun withGpu(parts: List<GpuPart>, usedBytes: Long = parts.sumOf { it.bytes } + giB, insts: List<Instance> = m.instances) =
            daily.copy(machines = listOf(m.copy(instances = insts, gpus = listOf(g0.copy(parts = parts, usedBytes = usedBytes)))))

        film(daily, Place(Tab.GPU)) {
            val baseOther = top("gpu.0.part.other")!!

            // 1. 新增实例行 260ms 展开
            val added = withGpu(g0.parts.orEmpty() + GpuPart("q4-test", 3 * giB))
            val addFrames = frames({ state = added }) { top("gpu.0.part.other") }
            assertSmooth("显存明细新增实例", addFrames)
            assertTrue("新增实例后其他程序应下移约 44dp：$addFrames", addFrames.last()!! - baseOther > 40f)

            // 2. 删除实例行 260ms 收起
            val removeFrames = frames({ state = daily }) { top("gpu.0.part.other") }
            assertSmooth("显存明细删除实例", removeFrames)
            assertEquals(baseOther, removeFrames.last()!!, 0.5f)

            // 3. 12 GiB 变 12.1 GiB 时数字列保持最小宽，名字列宽不变、不触发换行
            val twelve = withGpu(listOf(GpuPart("chatbot", 12 * giB), GpuPart("coder", 6 * giB)))
            val twelveOne = withGpu(listOf(GpuPart("chatbot", (12.1 * giB).toLong()), GpuPart("coder", 6 * giB)))
            test.runOnIdle { state = twelve }
            test.waitForIdle()
            val w12 = node("gpu.0.part.chatbot.name")!!.size.width / 3f
            val h12 = height("gpu.0.part.chatbot")!!
            test.runOnIdle { state = twelveOne }
            test.waitForIdle()
            val w121 = node("gpu.0.part.chatbot.name")!!.size.width / 3f
            val h121 = height("gpu.0.part.chatbot")!!
            assertEquals("12 GiB 变 12.1 GiB 时名字列宽度应保持不变", w12, w121, 0.5f)
            assertEquals("12 GiB 变 12.1 GiB 时行高不应变化", h12, h121, 0.5f)
        }
    }

    @Test fun eightCardsExpandByIdAndKeepTheSelectedHistoryRange() {
        val state8 = loadScene(resource("scenes/gpu8")).first
        val machine = state8.machine!!.copy(checkedAt = 0, cachedRange = MetricRange.H1)
        film(state8.copy(machines = listOf(machine)), Place(Tab.GPU)) {
            test.onNodeWithTag("metrics.range.1").assertIsSelected()
            test.onNodeWithTag("gpu.2.plot.0", true).assertDoesNotExist()
            test.onNodeWithTag("gpu.2", true).performClick()
            test.waitForIdle()
            test.onNodeWithTag("gpu.2.plot.1", true).assertContentDescriptionEquals("最近 1 小时的显卡温度")
            test.onNodeWithTag("metrics.range.2").performClick()
            assertEquals(listOf(Action.SetMetricRange(MetricRange.H24)), sent)
            val changed = machine.copy(cachedRange = MetricRange.H24, gpus = machine.gpus.map {
                if (it.index == 0) it.copy(temperature = 92.0) else it
            })
            val plotX = node("gpu.2.plot.1")!!.positionInRoot.x
            val trace = frames({ state = state8.copy(machines = listOf(changed)) }, 24) {
                val chart = node("gpu.2.plot.1")!!.positionInRoot.x
                assertEquals(chart, node("gpu.2.plot.1.axis.0")!!.positionInRoot.x, 1f)
                (chart - plotX) / 3f
            }
            assertTrue("图和轴应向右退再从左侧进入：$trace", trace.max() > 10f && trace.min() < -10f)
            test.onNodeWithTag("gpu.2.plot.1", true).assertContentDescriptionEquals("最近 24 小时的显卡温度")
            test.onNodeWithTag("gpu.2", true).performClick()
            test.waitForIdle()
            test.onNodeWithTag("gpu.2.plot.1", true).assertDoesNotExist()
        }
    }

    @Test fun repeatedMonitorFailuresRevealTheReasonButReadFailureDoesNot() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 1f },
    ) {
        val read = CompletableDeferred<Reply<List<GpuPref>>>()
        val ops = object : OpsGateway by NoopOpsGateway {
            override suspend fun gpuSettings(machineId: String) = read.await()
            override suspend fun updateGpuSetting(machineId: String, id: String, monitored: Boolean?, note: String?,
                                                  processFilter: String?) = Reply.Err(Failure.Timeout, "开关监控失败")
        }
        val nav = Nav(Place(Tab.GPU))
        val data = daily.copy(machines = listOf(daily.machine!!.copy(scope = Scope.FULL)))
        runOnUiThread { activity!!.setContent {
            Box(Modifier.height(440.dp)) {
                LlmonTheme(false) { CompositionLocalProvider(LocalOps provides ops) { App(data, nav) {} } }
            }
        } }
        val toggle = onNodeWithTag("gpu.0.monitor", true)
        toggle.performScrollTo()
        runOnIdle { read.complete(Reply.Err(Failure.Timeout, "读取监控失败")) }
        onNodeWithText("读取监控失败").assertIsNotDisplayed()
        repeat(2) {
            toggle.performScrollTo()
            mainClock.autoAdvance = false
            toggle.performSemanticsAction(SemanticsActions.OnClick)
            mainClock.advanceTimeBy(1000)
            onNodeWithText("开关监控失败").assertIsDisplayed()
            assertFalse(nav.scrolls.getValue(Page.Gpus).isScrollInProgress)
            mainClock.autoAdvance = true
        }
    }

    @Test fun hotTemperatureDimsOfflineWithoutLosingTheWarning() {
        val m = daily.machine!!
        val hot = m.copy(gpus = listOf(m.gpus.single().copy(temperature = 90.0)))
        val data = daily.copy(machines = listOf(hot), prefs = daily.prefs.copy(hotAt = 82))
        film(data, Place(Tab.GPU)) {
            fun color(): Color {
                val layout = mutableListOf<TextLayoutResult>()
                test.onNodeWithTag("gpu.0.temp", true).performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layout) }
                return layout.single().layoutInput.style.color
            }
            assertEquals(Colors.light.warnFg, color())
            test.runOnIdle { state = data.copy(machines = listOf(hot.copy(staleSince = 1L))) }
            test.onNodeWithTag("gpu.0.over", true).assertTextEquals("超过 82°C")
            assertEquals(Colors.light.soft, color())
        }
    }

    @Test fun gpuOverheatKeepsLayoutBelowStill() {
        val m = daily.machine!!
        val g0 = m.gpus.single()
        val hotState = daily.copy(machines = listOf(m.copy(gpus = listOf(g0.copy(temperature = 90.0)))))

        film(daily, Place(Tab.GPU)) {
            val basePower = top("gpu.0.power")!!
            val hotFrames = frames({ state = hotState }, 8) { top("gpu.0.power") }
            val jump = hotFrames.filterNotNull().maxOf { abs(it - basePower) }
            assertEquals("过热提示出现时下面功耗行不应移动：$hotFrames", 0f, jump, 0.5f)
            assertNotNull("过热提示应已显示", node("gpu.0.over"))

            val coolFrames = frames({ state = daily }, 8) { top("gpu.0.power") }
            val coolJump = coolFrames.filterNotNull().maxOf { abs(it - basePower) }
            assertEquals("过热提示消失时下面功耗行不应移动：$coolFrames", 0f, coolJump, 0.5f)
        }
    }
}
