package llmon.app.ui

import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import llmon.app.MainActivity
import llmon.app.ui.parts.*
import llmon.app.ui.theme.LlmonTheme
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** 展开收起、留住最后内容、列表进出换序、内容交接。每行 60dp。 */
@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class PartsMotionTest {
    private class Stage(val test: AndroidComposeUiTest<MainActivity>) {
        fun top(tag: String) = test.onAllNodesWithTag(tag, true).fetchSemanticsNodes().firstOrNull()?.let { it.positionInRoot.y / 3f }
        fun frames(act: () -> Unit, count: Int = 22, tag: String = "end"): List<Float?> {
            test.mainClock.autoAdvance = false
            val out = mutableListOf(top(tag))
            test.runOnUiThread(act)
            repeat(count) { test.mainClock.advanceTimeByFrame(); out += top(tag) }
            test.mainClock.autoAdvance = true
            return out
        }
    }

    private fun stage(ui: @Composable ColumnScope.() -> Unit, block: Stage.() -> Unit) =
        runAndroidComposeUiTest<MainActivity>(effectContext = object : MotionDurationScale { override val scaleFactor = 1f }) {
            runOnUiThread {
                activity!!.setContent {
                    CompositionLocalProvider(LocalDensity provides Density(3f)) {
                        LlmonTheme(false) { Column(Modifier.width(300.dp)) { ui(); Box(Modifier.size(10.dp).k("end")) } }
                    }
                }
            }
            waitForIdle()
            Stage(this).block()
        }

    /** 半途反向，方向会变，只查一帧有没有超过三成。 */
    private fun noJump(what: String, y: List<Float?>) =
        assertTrue("$what $y", y.zipWithNext().all { (a, b) -> kotlin.math.abs(a!! - b!!) <= 18f })

    @Composable private fun Bar(tag: String, tall: Int = 60) = Box(Modifier.fillMaxWidth().height(tall.dp).k(tag))

    @Test fun heldKeepsLastContentAndTurnsBack() {
        var value by mutableStateOf<Int?>(null)
        stage({ Held(value) { Bar("bar", it) } }) {
            val open = frames({ value = 60 })
            assertEquals(60f, open.last()!!, .5f)
            assertSmooth("展开", open)
            val half = frames({ value = null }, 6)
            assertTrue("$half", half.last()!! in 5f..55f)
            val back = frames({ value = 60 })
            noJump("半途反向", half + back.drop(1))
            assertEquals(60f, back.last()!!, .5f)
        }
    }

    @Test fun nowArrivesOnFirstFrameAndLeavesSlowly() {
        var value by mutableStateOf<Int?>(null)
        stage({ Held(value, arrive = Arrive.NOW) { Bar("bar", it) } }) {
            assertEquals(60f, frames({ value = 60 }, 4).first { it != 0f }!!, .5f)
            val close = frames({ value = null })
            assertSmooth("收起", close)
            assertEquals(0f, close.last()!!, .5f)
        }
    }

    @Test fun rowsEnterLeaveAndUndo() {
        var list by mutableStateOf(listOf("a", "b", "c"))
        stage({ Rows(list, { it }) { _, it -> Bar(it) } }) {
            assertEquals(180f, top("end")!!, .5f)
            val gone = frames({ list = listOf("a", "c") }, 6)
            assertTrue("$gone", gone.last()!! in 125f..175f)
            val undo = frames({ list = listOf("a", "b", "c") })
            noJump("删到一半撤销", gone + undo.drop(1))
            assertEquals(listOf(0f, 60f, 120f), listOf("a", "b", "c").map { top(it) })
            val last = frames({ list = listOf("a", "b") })
            assertSmooth("删最后一行", last)
            assertNull(top("c"))
            assertEquals(120f, last.last()!!, .5f)
        }
    }

    @Test fun rowsSlideToNewOrder() {
        var list by mutableStateOf(listOf("a", "b", "c"))
        stage({ Rows(list, { it }) { _, it -> Bar(it) } }) {
            val c = frames({ list = listOf("c", "a", "b") }, 6, "c")
            assertTrue("$c", c.last()!! in 5f..115f)
            val back = frames({ list = listOf("a", "b", "c") }, tag = "c")
            noJump("换序半途换回", c + back.drop(1))
            assertEquals(listOf(0f, 60f, 120f), listOf("a", "b", "c").map { top(it) })
        }
    }

    @Test fun swapUpdatesSameKeyAtOnce() {
        var state by mutableStateOf("a" to 60)
        stage({ Swap(state, key = { it.first }) { Bar("bar", it.second) } }) {
            val heights = frames({ state = "a" to 90 })
            assertSmooth("同项连续测高", heights)
            assertEquals(90f, heights.last()!!, .5f)
            assertSmooth("交接", frames({ state = "b" to 40 }))
            assertEquals(40f, top("end")!!, .5f)
        }
    }

    @Test fun immediateOverridesAnUnchangedOpenAndKey() {
        var open by mutableStateOf(false)
        var error by mutableStateOf(false)
        stage({
            Fold(open, immediate = error) {
                Swap(if (error) 112 else 70, key = { Unit }, immediate = error) { Bar("body", it) }
            }
        }) {
            val opening = frames({ open = true }, 5)
            assertTrue(opening.last()!! in 1f..69f)
            val heights = frames({ error = true }, 3)
            assertEquals(112f, heights.drop(1).first()!!, .5f)
        }
    }
}
