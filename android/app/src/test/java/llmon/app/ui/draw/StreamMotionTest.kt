package llmon.app.ui.draw

import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import llmon.app.core.RunState
import llmon.app.core.Trouble
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.*
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.srgbLerp
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class StreamMotionTest {
    private val daily = loadScene(resource("scenes/daily")).first
    private val machine = daily.machine!!
    private val series = List(90) { if (it < 20) null else 10.0 }
    private fun scene(past: List<Double?>, samples: List<Double?>): AppState {
        val range = machine.cachedRange!!
        val step = range.durationMs / range.maxPoints
        val end = machine.sampleTsMs!! + past.size * step
        val ticks = List(samples.size) { end - (samples.lastIndex - it) * step }
        return daily.copy(machines = listOf(machine.copy(checkedAt = 0, historyTicks = ticks, sampleTsMs = end,
            instances = listOf(machine.instances.first().copy(color = 1, series = samples, past = past)))))
    }

    @Test fun fivePointsStartAtOldPosition() = film(scene(emptyList(), series)) {
        var streamWidthDp = 0f
        val x = frames({ state = scene(series.take(5), series.drop(5) + List(5) { 10.0 }) }, 22) {
            val img = test.onNodeWithTag("stream", true).captureToImage().toPixelMap()
            streamWidthDp = img.width / 3f
            (0 until img.width).first { px -> (0 until img.height step 3).any { img[px, it].blue - img[px, it].red > .3f } } / 3f
        }
        assertEquals(x.first(), x[2], .5f)
        assertEquals(5 * streamWidthDp / 89f, x.first() - x.last(), 1f)
        assertSmooth("左移", x)
    }

    @Test fun scaleFollowsSlide() = film(scene(emptyList(), series)) {
        var rightmostInkRatio = 0f
        val y = frames({ state = scene(series.take(5), series.drop(5) + List(5) { 100.0 }) }, 22) {
            val img = test.onNodeWithTag("stream", true).captureToImage().toPixelMap()
            val midX = img.width / 2
            val rightInk = (img.width - 1 downTo 0).firstOrNull { px ->
                (0 until img.height step 3).any { img[px, it].blue - img[px, it].red > .3f }
            } ?: 0
            rightmostInkRatio = rightInk.toFloat() / img.width
            (0 until img.height).first { img[midX, it].blue - img[midX, it].red > .3f } / 3f
        }
        // 流线直接画到右边缘，不再留出 46dp 刻度支架空间。
        assertTrue("流线应延伸至画布右边缘：ratio=$rightmostInkRatio", rightmostInkRatio > 0.95f)
        assertTrue(y.last() > y.first() + 50)
        assertSmooth("刻度变化", y)
    }

    @Test fun focusDimsOtherLaneSmoothly() {
        val a = machine.instances.first().copy(id = "a", name = "alpha", color = 1, state = llmon.app.core.RunState.RUNNING, generation = 45.0, series = List(90) { 45.0 })
        val b = machine.instances.first().copy(id = "b", name = "beta", color = 2, state = llmon.app.core.RunState.RUNNING, generation = 35.0, series = List(90) { 35.0 })
        val two = daily.copy(machines = listOf(machine.copy(checkedAt = 0, instances = listOf(a, b))))
        film(two) {
            fun brownInk(): Float {
                val img = test.onNodeWithTag("stream", true).captureToImage().toPixelMap()
                val bg = img[0, 0]
                var sum = 0f
                for (y in img.height / 2 until img.height step 2) for (x in img.width / 4 until img.width * 3 / 4 step 4) {
                    val p = img[x, y]
                    // c2（棕色）R 分量高于 B 分量，取相对背景的色差和。
                    if (p.red - p.blue > 0.03f) {
                        sum += kotlin.math.abs(p.red - bg.red) + kotlin.math.abs(p.green - bg.green) + kotlin.math.abs(p.blue - bg.blue)
                    }
                }
                return sum
            }
            val before = brownInk()
            assertTrue("聚焦前第二条流线应清晰可见：$before", before > 10f)
            val trace = frames({ test.onNodeWithTag("model.0", true).performClick() }, 22) { brownInk() }
            assertTrue("聚焦模型 0 后第二条流线应明显压淡：前=$before 后=${trace.last()}", trace.last() < before * 0.45f)
            assertTrue("非聚焦流线应逐帧平滑变淡而不是第一帧直接到位：$trace", trace[2] > trace.last() + (before - trace.last()) * 0.2f)
        }
    }

    @Test fun sampleCountNotRunningCountControlsSumAndEmptyRail() {
        val list = List(9) { k -> machine.instances.first().copy(id = "m$k", name = "model-$k", color = k + 1,
            state = if (k == 0) RunState.RUNNING else RunState.STOPPED, series = series) }
        fun app(n: Int, run: Boolean) = daily.copy(machines = listOf(machine.copy(checkedAt = 0,
            instances = list.mapIndexed { index, item -> item.copy(
                state = if (run) item.state else RunState.STOPPED,
                series = if (index < n) series else listOf(null, Double.NaN)) })))
        film(app(0, true)) {
            assertNotNull(node("stream.wait"))
            assertNotNull(node("model.0"))
            assertNull(node("stream"))
            val first = frames({ state = app(8, true) }, 22) { node("stream.wait") != null }
            assertTrue(first[4])
            assertFalse(first.last())
            assertNull(node("stream.sum"))
            val width = node("stream")!!.size.width
            frames({ state = app(9, true) }, 22) { node("stream.sum") }
            test.onNodeWithTag("stream.sum", true).assertTextEquals("9 个实例合计")
            assertNotNull(node("model.0"))
            val grow = frames({ state = app(9, false) }, 24) { node("stream")!!.size.width / 3f }
            assertSmooth("右栏横向收起", grow)
            assertEquals(100f, grow.last() - width / 3f, .5f)
            assertNull(node("model.title"))
        }
    }

    @Test fun modelGradientAndFocusUseOneOpaqueLayer() {
        val a = machine.instances.first().copy(id = "a", color = 1, state = RunState.RUNNING)
        val m = machine.copy(checkedAt = 0, instances = listOf(a, a.copy(id = "b", color = 2)))
        film(daily.copy(machines = listOf(m))) {
            val c = Colors.light
            fun sample(x: Int, expected: androidx.compose.ui.graphics.Color) {
                val img = test.onNodeWithTag("model.0", true).captureToImage().toPixelMap()
                val color = img[x * 3, 5 * 3]
                assertEquals(expected.red, color.red, .01f)
                assertEquals(expected.green, color.green, .01f)
                assertEquals(expected.blue, color.blue, .01f)
            }
            sample(10, srgbLerp(c.surfaceElevated, c.lanes[0], .14f * 82 / 92))
            sample(22, srgbLerp(c.surfaceElevated, c.lanes[0], .14f * 70 / 92))
            test.onNodeWithTag("model.0", true).performSemanticsAction(SemanticsActions.OnClick)
            test.waitForIdle()
            sample(22, srgbLerp(c.surfaceElevated, c.lanes[0], .14f))
            test.onNodeWithTag("model.1", true).performSemanticsAction(SemanticsActions.OnClick)
            test.waitForIdle()
            sample(10, srgbLerp(c.surfaceElevated, c.lanes[0], .14f * 82 / 92))
            test.runOnIdle { state = daily.copy(machines = listOf(m.copy(trouble = Trouble.AWAY))) }
            test.waitForIdle()
            sample(22, srgbLerp(c.surfaceElevated, c.lanes[0], .14f * 70 / 92))
            test.onNodeWithTag("model.1", true).assertIsSelected()
        }
    }
}
