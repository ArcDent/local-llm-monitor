package llmon.app

import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.isDebugInspectorInfoEnabled
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.unit.dp
import llmon.app.core.RunState
import llmon.app.ui.Action
import llmon.app.ui.Snack
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class PartsTest {
    private val motion = object : MotionDurationScale { override val scaleFactor = 1f }
    private val prior = isDebugInspectorInfoEnabled
    @After fun restoreInspector() { isDebugInspectorInfoEnabled = prior }

    @Test fun controls() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        var taps = 0
        var on by mutableStateOf(false)
        var error by mutableStateOf("")
        val record = { taps++; Unit }
        runOnUiThread {
            isDebugInspectorInfoEnabled = true
            activity!!.setContent {
                LlmonTheme(false) {
                    Column {
                        Btn("停止", BtnKind.DANGER, record, small = true, modifier = Modifier.k("stop"))
                        Btn("连接", BtnKind.MAIN, record, modifier = Modifier.k("connect"))
                        Btn("启动", BtnKind.MAIN, record, false, modifier = Modifier.k("start"))
                        IconBtn(Glyph.RESTART, "重启 chatbot", record, modifier = Modifier.k("restart"))
                        IconBtn(Glyph.STOP, "停止 chatbot", record, false, modifier = Modifier.k("disabled"))
                        Pill("保存", true, record, Modifier.k("save"), Modifier.k("save.text"))
                        Field("管理密钥", "", {}, error, password = true, modifier = Modifier.k("key"))
                        Toggle(on, Modifier.k("switch"))
                        Row { RunState.entries.forEach { StateMark(it) }; Brand(); Brand(mono = true) }
                        AnimatedPopMenu(open = true, onDismiss = { taps++ }) {
                            MenuItem(record, Modifier.k("item"), selected = true) { BasicText("重试", style = type()) }
                        }
                    }
                }
            }
        }
        fun tag(id: String) = onNodeWithTag(id, useUnmergedTree = true)
        fun paint(id: String) = Paint(tag(id).fetchSemanticsNode())
        val c = Colors.light
        assertEquals(c.badFg, paint("stop").line)
        assertEquals(c.ink, paint("connect").fill)
        assertEquals(c.frame, paint("start").line)
        assertNull(paint("start").fill)
        assertEquals(.4f, paint("disabled").fade)
        tag("restart").assertContentDescriptionEquals("重启 chatbot")
        tag("save").assertHeightIsEqualTo(48.dp)
        tag("save.text").assertHeightIsEqualTo(34.dp)
        for (id in listOf("start", "disabled")) tag(id).assertIsNotEnabled().performTouchInput { click() }
        assertEquals(0, taps)
        assertEquals(c.selectedBg, paint("item").fill)
        for (id in listOf("stop", "connect", "restart", "save", "item")) {
            tag(id).assertHeightIsAtLeast(44.dp).assertWidthIsAtLeast(44.dp).performTouchInput { down(center) }
            mainClock.advanceTimeBy(160)
            when (id) {
                "connect" -> assertEquals(.88f, paint(id).fade)
                "save" -> assertEquals(.88f, paint("save.text").fade)
                else -> assertEquals(c.wash, paint(id).fill)
            }
            tag(id).performTouchInput { up() }
        }
        runOnIdle { assertEquals(5, taps) }
        assertEquals(c.well, paint("switch").fill)
        runOnIdle { on = true; error = "请填写管理密钥" }
        assertEquals(c.accent, paint("switch").fill)
        tag("key").assert(SemanticsMatcher.expectValue(SemanticsProperties.Error, error))
        onNodeWithText(error).assertIsDisplayed()
    }

    @Test fun snackTimeoutAndUndo() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val sent = mutableListOf<Action>()
        var snack by mutableStateOf(Snack(1, "正在重新连接"))
        runOnUiThread { activity!!.setContent { LlmonTheme(false) { SnackBar(snack, { sent += it }) } } }
        onNodeWithText("正在重新连接").assertIsDisplayed()
        mainClock.autoAdvance = false
        mainClock.advanceTimeBy(3400)
        assertTrue(sent.isEmpty())
        mainClock.advanceTimeBy(150)
        assertEquals(listOf(Action.DismissSnack), sent)
        runOnIdle { snack = Snack(2, "已更新绑定", undo = true); Snapshot.sendApplyNotifications() }
        mainClock.advanceTimeByFrame()
        mainClock.advanceTimeBy(6400)
        onNodeWithText("撤销", useUnmergedTree = true).performClick()
        runOnIdle { assertEquals(listOf(Action.DismissSnack, Action.Undo), sent) }
        mainClock.advanceTimeBy(150)
        assertEquals(Action.DismissSnack, sent.last())
    }

    @Test fun foldReversesFromCurrentHeight() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        var open by mutableStateOf(false)
        runOnUiThread {
            activity!!.setContent {
                Box { Fold(open, Modifier.k("fold")) { Spacer(Modifier.size(100.dp)) } }
            }
        }
        waitForIdle()
        mainClock.autoAdvance = false
        fun height() = onNodeWithTag("fold").fetchSemanticsNode().size.height
        onNodeWithTag("fold").assertDoesNotExist()
        runOnIdle { open = true; Snapshot.sendApplyNotifications() }
        mainClock.advanceTimeBy(96)
        val opening = height()
        assertTrue("展开高度 $opening", opening > 0 && opening < with(density) { 100.dp.roundToPx() })
        runOnIdle { open = false; Snapshot.sendApplyNotifications() }
        mainClock.advanceTimeBy(140)
        assertTrue("反向高度 ${height()}，原高度 $opening", height() > 0 && height() < opening)
        mainClock.advanceTimeBy(260)
        onNodeWithTag("fold").assertDoesNotExist()
    }
}
