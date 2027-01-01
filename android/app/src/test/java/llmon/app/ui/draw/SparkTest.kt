package llmon.app.ui.draw

import android.graphics.PathIterator
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.graphics.asAndroidPath
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.unit.dp
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import llmon.app.MainActivity
import llmon.app.core.MetricId
import llmon.app.core.MetricLine
import llmon.app.core.MetricRange
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.LlmonTheme
import llmon.app.ui.theme.LocalClock
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
@OptIn(ExperimentalTestApi::class)
class SparkTest {
    private fun androidx.compose.ui.graphics.Path.xyPoints(): List<Pair<Float, Float>> = buildList {
        val it = asAndroidPath().pathIterator
        val xy = FloatArray(8)
        while (it.hasNext()) when (it.next(xy, 0)) {
            PathIterator.VERB_MOVE -> add(xy[0] to xy[1])
            PathIterator.VERB_LINE -> add(xy[2] to xy[3])
            else -> Unit
        }
    }

    @Test fun sparkRangeAndPathsHandleEmptyConstantSingleAndSeries() {
        assertNull(sparkRange(emptyList(), listOf(null, Double.NaN, Double.POSITIVE_INFINITY)))
        assertEquals(2.0 to 10.0, sparkRange(listOf(null, 2.0, 10.0), listOf(5.0)))

        // 空数据不产出折线顶点。
        assertTrue(sparkPath(emptyList(), 0.0, 1.0, 100f, 28f).xyPoints().isEmpty())

        // 全等值画在中线。
        val flat = sparkPath(listOf(42.0, 42.0, 42.0), 42.0, 42.0, 100f, 28f).xyPoints()
        assertEquals(3, flat.size)
        val expectedMid = 3f + (28f - 3f - 4f) / 2f
        assertTrue(flat.all { kotlin.math.abs(it.second - expectedMid) < 0.01f })

        // 单值画在中线并生成可见短段。
        val single = sparkPath(listOf(15.0), 15.0, 15.0, 100f, 28f).xyPoints()
        assertEquals(2, single.size)
        assertEquals(50f, single.first().first, 0.01f)
        assertEquals(expectedMid, single.first().second, 0.01f)

        // 递增数据从底到顶单调上升，null 断点不连线。
        val rising = sparkPath(listOf(0.0, 50.0, null, 100.0), 0.0, 100.0, 90f, 28f).xyPoints()
        assertTrue(rising.first().second > rising[1].second)
        assertTrue(rising[1].second > rising.last().second)
    }

    @Test fun metricTickFormattingAndBounds() {
        assertEquals("87%", formatMetricTick(MetricId.GPU, 0.87))
        assertEquals("8.0", formatMetricTick(MetricId.VRAM, 8.0 * 1073741824.0))
        assertEquals("1.5s", formatMetricTick(MetricId.TTFT, 1500.0))
        assertEquals("24", formatMetricTick(MetricId.ITL, 24.0))
        assertEquals("218", formatMetricTick(MetricId.POWER, 218.0))
        assertEquals("62", formatMetricTick(MetricId.TEMP, 62.0))
        assertEquals(0.0 to .55, metricPlotBounds(MetricId.KV_RATIO, 0.5, 0.5))
        val (lo, hi) = metricPlotBounds(MetricId.POWER, 100.0, 200.0)
        assertTrue(lo < 100.0 && hi > 200.0)
    }

    @Test fun sparkAndMetricPlotComposeInLightAndDark() = runAndroidComposeUiTest<MainActivity> {
        val zone = ZoneId.of("Asia/Shanghai")
        val now = 1_798_093_800_000L
        val clock = Clock.fixed(Instant.ofEpochMilli(now), zone)
        val lines = listOf(
            MetricLine("chatbot", "chatbot", 1, "46", listOf(30.0, 42.0, 46.0)),
            MetricLine("coder", "coder", 2, "12", listOf(10.0, 15.0, 12.0)),
        )
        runOnUiThread {
            activity!!.setContent {
                CompositionLocalProvider(LocalClock provides clock) {
                    LlmonTheme(dark = true) {
                        Column(Modifier.requiredWidth(320.dp)) {
                            Spark(points = emptyList(), color = Colors.dark.ink)
                            Spark(
                                points = listOf(10.0, 20.0, 30.0),
                                color = Colors.dark.ink,
                                focusPoints = listOf(8.0, 18.0, 25.0),
                                focusColor = Colors.dark.lanes[0],
                                focusId = "chatbot",
                            )
                            MetricPlot(lines = lines, metric = MetricId.GENERATION_SPEED, range = MetricRange.H1, now = now)
                        }
                    }
                }
            }
        }
        waitForIdle()
        onNodeWithTag("mexp.plot", useUnmergedTree = true).assertHeightIsEqualTo(104.dp)
        onNodeWithTag("mexp.tick.0", useUnmergedTree = true).assertExists()
        onNodeWithTag("mexp.axis.0", useUnmergedTree = true).assertExists()
        onNodeWithTag("mexp.axis.1", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("mexp.axis.2", useUnmergedTree = true).assertTextEquals("现在")
    }

    @Test fun focusSwitchHandsOverAt72msAndEndsAt180ms() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 1f },
    ) {
        var target by mutableStateOf("a")
        var shown = FocusFrame<String>(null, 0f)
        runOnUiThread {
            activity!!.setContent {
                val frame = focusFrame(target) { it }
                val value = frame()
                SideEffect { shown = value }
                Column(Modifier.requiredWidth(160.dp)) {
                    Spark(listOf(1.0, 2.0, null, 3.0), Colors.light.ink,
                        listOf(1.0, null, 2.0, 1.0), Colors.light.lanes[0], Modifier.testTag("spark"), target)
                    Pour(.5f, true, "核对", Modifier.height(16.dp).testTag("low"))
                    Pour(.5f, false, "下载", Modifier.testTag("full"))
                }
            }
        }
        mainClock.autoAdvance = false
        repeat(3) { mainClock.advanceTimeByFrame() }
        onNodeWithTag("spark").assertHeightIsEqualTo(30.dp)
        onNodeWithTag("low").assertHeightIsEqualTo(16.dp)
        onNodeWithTag("full").assertHeightIsEqualTo(32.dp)
        assertEquals(FocusFrame("a", 1f), shown)
        runOnUiThread {
            target = "b"
            androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
        }
        fun step(ms: Int) = focusAt(FocusFrame("a", 1f), "b", ms / 180f) { it }
        assertEquals("a", step(71).item)
        assertTrue(step(71).amount > 0f)
        assertEquals(0f, step(72).amount, .0001f)
        assertEquals("b", step(73).item)
        assertTrue(step(73).amount > 0f)
        assertEquals(1f, step(180).amount, .0001f)
        val trace = List(16) { mainClock.advanceTimeByFrame(); shown }
        assertTrue(trace.any { it.item == "a" && it.amount in .001f.. .999f })
        assertTrue(trace.any { it.item == "b" && it.amount in .001f.. .999f })
        assertEquals(FocusFrame("b", 1f), shown)
    }
}
