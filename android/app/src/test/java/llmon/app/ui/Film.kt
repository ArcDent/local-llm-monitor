package llmon.app.ui

import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import llmon.app.MainActivity
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.*
import org.junit.Assert.assertTrue

/** 逐帧看一次操作：控件每一帧在哪、多高，单位 dp。查有没有一帧就跳到位的地方。 */
@OptIn(ExperimentalTestApi::class)
internal class Film(val test: AndroidComposeUiTest<MainActivity>, start: AppState) {
    var state by mutableStateOf(start)
    val sent = mutableListOf<Action>()

    fun node(tag: String): SemanticsNode? =
        test.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().firstOrNull()
    fun top(tag: String) = node(tag)?.let { it.positionInRoot.y / 3f }
    fun height(tag: String) = node(tag)?.let { it.size.height / 3f }

    /** 从操作前算起，每 16 毫秒量一次。 */
    fun <T> frames(act: () -> Unit, count: Int = 30, read: () -> T): List<T> {
        test.mainClock.autoAdvance = false
        val out = mutableListOf(read())
        test.runOnUiThread(act)
        repeat(count) { test.mainClock.advanceTimeByFrame(); out += read() }
        test.mainClock.autoAdvance = true
        return out
    }
}

@OptIn(ExperimentalTestApi::class)
internal fun film(start: AppState, place: Place = Place(), width: Int = 364, height: Int = 800, block: Film.() -> Unit) =
    runAndroidComposeUiTest<MainActivity>(effectContext = object : MotionDurationScale { override val scaleFactor = 1f }) {
        val film = Film(this, start)
        runOnUiThread {
            activity!!.setContent {
                CompositionLocalProvider(LocalDensity provides Density(3f), LocalInsets provides Insets(40.dp, 14.dp)) {
                    LlmonTheme(false) {
                        Box(Modifier.wrapContentSize(Alignment.TopStart, unbounded = true).requiredSize(width.dp, height.dp)) {
                            App(film.state, remember { Nav(place) }) { film.sent += it }
                        }
                    }
                }
            }
        }
        waitForIdle()
        film.block()
    }

/** 没有哪一帧走掉全程的三成以上，也不来回。全程不到 2dp 的不看。 */
internal fun assertSmooth(what: String, frames: List<Float?>) {
    val seen = frames.filterNotNull()
    val all = seen.last() - seen.first()
    if (abs(all) < 2f) { assertTrue("$what 来回跳 $seen", seen.all { abs(it - seen.first()) < 2f }); return }
    seen.zipWithNext { a, b ->
        assertTrue("$what 一帧跳了 ${b - a}dp：$seen", abs(b - a) <= abs(all) * .3f + 1)
        assertTrue("$what 往回走：$seen", (b - a) * all >= -.5f * abs(all))
    }
}
