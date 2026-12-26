package llmon.app.ui.draw

import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.*
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.*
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
    private fun scene(past: List<Double?>, samples: List<Double?>) = daily.copy(machines = listOf(machine.copy(
        checkedAt = 0, instances = listOf(machine.instances.first().copy(color = 1, series = samples, past = past)))))

    @Test fun fivePointsStartAtOldPosition() = film(scene(emptyList(), series)) {
        val x = frames({ state = scene(series.take(5), series.drop(5) + List(5) { 10.0 }) }, 22) {
            val img = test.onNodeWithTag("stream", true).captureToImage().toPixelMap()
            (0 until img.width).first { x -> (0 until img.height step 3).any { img[x, it].blue - img[x, it].red > .3f } } / 3f
        }
        assertEquals(x.first(), x[2], .5f)
        assertEquals(5 * (344 - 46) / 89f, x.first() - x.last(), 1f)
        assertSmooth("左移", x)
    }

    @Test fun scaleFollowsSlide() = film(scene(emptyList(), series)) {
        val labels = mutableListOf<Int>()
        val y = frames({ state = scene(series.take(5), series.drop(5) + List(5) { 100.0 }) }, 22) {
            val img = test.onNodeWithTag("stream", true).captureToImage().toPixelMap()
            labels += (img.width - 88 until img.width).sumOf { x -> (0 until img.height).count { img[x, it].red < .7f } }
            (0 until img.height).first { img[520, it].blue - img[520, it].red > .3f } / 3f
        }
        assertNotEquals(labels.first(), labels.last())
        assertEquals(1, labels.drop(2).distinct().size)
        assertTrue(y.last() > y.first() + 50)
        assertSmooth("刻度变化", y)
    }
}
