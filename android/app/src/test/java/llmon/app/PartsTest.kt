package llmon.app

import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.WindowInfo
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
                        SwitchTrack(on, modifier = Modifier.k("switch"))
                        Note(Tone.BAD, "读取失败", Modifier.k("note"))
                        BackBar("返回", "详情", right = {}) {}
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
        assertNull(paint("stop").line)
        assertEquals(c.badgeBadBg, paint("stop").fill)
        assertEquals(c.ink, paint("connect").fill)
        assertNull(paint("start").line)
        assertEquals(c.well, paint("start").fill)
        assertEquals(1f, paint("disabled").fade)
        tag("title").assertTextEquals("详情")
        tag("restart").assertContentDescriptionEquals("重启 chatbot")
        assertNull(paint("restart").face().fill)
        tag("save").assertHeightIsEqualTo(44.dp)
        tag("save.text").assertHeightIsEqualTo(36.dp)
        for (id in listOf("start", "disabled")) tag(id).assertIsNotEnabled().performTouchInput { click() }
        assertEquals(0, taps)
        assertNull(paint("item").fill)
        assertEquals(13f, paint("item").radius)
        for (id in listOf("stop", "connect", "restart", "save", "item")) {
            tag(id).assertHeightIsAtLeast(44.dp).assertWidthIsAtLeast(44.dp).performTouchInput { down(center) }
            mainClock.advanceTimeBy(160)
            when (id) {
                "connect" -> assertEquals(srgbLerp(c.ink, c.page, .18f), paint(id).fill)
                "save" -> assertEquals(srgbLerp(c.ink, c.page, .18f), paint("save.text").fill)
                "item" -> assertEquals(c.ink.copy(alpha = .06f), paint(id).fill)
                "restart" -> {
                    assertEquals(1f, paint(id).fade)
                    assertEquals(c.ink.copy(alpha = .06f), paint(id).face().fill)
                }
                else -> assertEquals(srgbLerp(c.badgeBadBg, c.bad, .12f), paint(id).fill)
            }
            tag(id).performTouchInput { up() }
        }
        runOnIdle { assertEquals(5, taps) }
        assertEquals(c.bad, paint("note").fill)
        assertEquals(c.bannerBadBg, paint("note").fillEnd)
        assertEquals(1f, paint("key").lineWidth)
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
        assertEquals(listOf(Action.DismissSnack(1)), sent)
        runOnIdle { snack = Snack(2, "已更新绑定", undo = true); Snapshot.sendApplyNotifications() }
        mainClock.advanceTimeByFrame()
        mainClock.advanceTimeBy(6400)
        onNodeWithText("撤销", useUnmergedTree = true).performClick()
        runOnIdle { assertEquals(listOf(Action.DismissSnack(1), Action.Undo(2)), sent) }
        mainClock.advanceTimeBy(150)
        assertEquals(Action.DismissSnack(2), sent.last())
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

    @Test fun imeDoneIsNotSave() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        var saves = 0
        val requester = FocusRequester()
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    InlineEdit("78", "提醒温度", "", {}, {}, { saves++ }, numeric = true,
                        inputModifier = Modifier.k("input"), focusRequester = requester)
                }
            }
        }
        runOnIdle { requester.requestFocus() }
        onNodeWithTag("input").assertIsFocused().performImeAction()
        onNodeWithTag("input").assertIsNotFocused()
        assertEquals(0, saves)
        onNodeWithText("保存").performClick()
        assertEquals(1, saves)
    }

    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    @Test fun scrollTapSupplementsOnlySurvivingActions() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val samples = mutableListOf<Float>()
        var survives by mutableStateOf(true)
        var clicks = 0
        runOnUiThread {
            activity!!.setContent {
                val press = rememberPressProgress(survivesClick = survives)
                Column(Modifier.height(200.dp).verticalScroll(rememberScrollState())) {
                    Box(Modifier.k("press").size(100.dp).pressFeedback(press) { clicks++ }
                        .drawWithContent { samples += press.value; drawContent() })
                    Spacer(Modifier.height(500.dp))
                }
            }
        }
        waitForIdle()
        mainClock.autoAdvance = false
        fun tap() {
            samples.clear()
            onNodeWithTag("press").performTouchInput { down(center); advanceEventTime(30); up() }
            repeat(18) { mainClock.advanceTimeByFrame(); waitForIdle(); onRoot().captureToImage() }
        }
        tap()
        assertEquals(1, clicks)
        assertTrue("实际绘制进度 $samples", samples.any { it >= .8f })
        assertEquals(0f, samples.last(), 0f)
        runOnUiThread { survives = false }
        mainClock.advanceTimeByFrame()
        tap()
        assertEquals(2, clicks)
        assertTrue("不应补播 $samples", samples.none { it >= .8f })
    }

    @Test fun exitingSheetConsumesBackAndAnAlreadyStartedGesture() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        var open by mutableStateOf(true)
        var hits = 0
        var backs = 0
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    androidx.activity.compose.BackHandler { backs++ }
                    Box(Modifier.fillMaxSize().k("screen")) {
                        Box(Modifier.fillMaxSize().clickable { hits++ })
                        SureSheet(open, "移除", "确定移除？", confirmLabel = "移除",
                            onDismiss = { open = false }, onConfirm = { hits++ })
                    }
                }
            }
        }
        waitForIdle()
        mainClock.autoAdvance = false
        onNodeWithText("取消").performClick()
        mainClock.advanceTimeBy(64)
        onNodeWithText("移除").assertDoesNotExist()
        runOnUiThread { activity!!.onBackPressedDispatcher.onBackPressed() }
        assertEquals(0, backs)
        val screen = onNodeWithTag("screen")
        screen.performTouchInput { down(center) }
        mainClock.advanceTimeBy(160)
        screen.performTouchInput { up() }
        runOnUiThread { Snapshot.sendApplyNotifications() }
        assertEquals(0, hits)
        mainClock.advanceTimeBy(64)
        screen.performTouchInput { click() }
        mainClock.advanceTimeByFrame()
        runOnIdle { assertEquals(1, hits) }
    }

    @Test fun swapBlocksInvisibleIncomingButtonUntilHandoff() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        var next by mutableStateOf(false)
        val hits = mutableListOf<Boolean>()
        runOnUiThread {
            activity!!.setContent {
                Swap(next, Modifier.k("area")) { value ->
                    Box(Modifier.size(80.dp).k("button.$value").clickable { hits += value })
                }
            }
        }
        waitForIdle()
        mainClock.autoAdvance = false
        runOnUiThread { next = true; Snapshot.sendApplyNotifications() }
        repeat(4) { mainClock.advanceTimeByFrame(); waitForIdle() }
        onNodeWithTag("button.true", true).assertExists()
        onNodeWithTag("button.true").assertDoesNotExist()
        onNodeWithTag("area", true).performTouchInput { click() }
        assertTrue(hits.isEmpty())
        repeat(6) { mainClock.advanceTimeByFrame(); waitForIdle() }
        onNodeWithTag("button.true").assertHasClickAction()
        onNodeWithTag("area", true).performTouchInput { click() }
        runOnIdle { assertEquals(listOf(true), hits) }
    }

    @Test fun coveredOrUnfocusedPopupReleasesTouchWithoutUp() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        val stack = PopupStack()
        var first by mutableStateOf(true)
        var second by mutableStateOf(false)
        var focused by mutableStateOf(true)
        runOnUiThread {
            activity!!.setContent {
                val window = LocalWindowInfo.current
                val info = remember(window) { object : WindowInfo by window {
                    override val isWindowFocused get() = focused
                } }
                CompositionLocalProvider(LocalPopups provides stack, LocalWindowInfo provides info) {
                    LlmonTheme(false) {
                        Box(Modifier.fillMaxSize().k("screen")) {
                            PopupHost(first, {}, immediate = true) { }
                            PopupHost(second, {}, immediate = true) { }
                        }
                    }
                }
            }
        }
        val screen = onNodeWithTag("screen")
        screen.performTouchInput { down(center) }
        runOnIdle { second = true }
        runOnIdle { assertEquals(2, stack.entries.size); first = false }
        runOnIdle { assertEquals(1, stack.entries.size) }
        screen.performTouchInput { cancel(); down(center) }
        runOnIdle { second = false }
        runOnIdle { assertTrue(stack.covered); focused = false }
        runOnIdle { assertFalse(stack.covered) }
        screen.performTouchInput { cancel() }
    }

    @Test fun pressingDuringExitHoldsProgressUntilNextInteraction() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        lateinit var press: PressProgress
        runOnUiThread { activity!!.setContent { press = rememberPressProgress() } }
        waitForIdle()
        mainClock.autoAdvance = false
        val first = PressInteraction.Press(Offset.Zero)
        runOnUiThread { press.interaction(first, true) }
        mainClock.advanceTimeBy(96)
        runOnUiThread {
            press.didDraw(press.value)
            press.interaction(PressInteraction.Release(first), true)
        }
        mainClock.advanceTimeBy(64)
        val held = press.value
        assertTrue(held > 0f && held < 1f)
        runOnUiThread { press.begin() }
        mainClock.advanceTimeBy(128)
        assertEquals(held, press.value, 0f)
        val second = PressInteraction.Press(Offset.Zero)
        runOnUiThread { press.interaction(second, true) }
        mainClock.advanceTimeBy(96)
        runOnUiThread {
            press.interaction(PressInteraction.Release(second), true)
            press.didDraw(press.value)
            press.begin()
        }
        mainClock.advanceTimeBy(180)
        assertEquals(1f, press.value, 0f)
    }

    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    @Test fun groupLinesFollowVisibleRowsWithoutAddingHeight() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        var open by mutableStateOf(false)
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    Group(Modifier.width(200.dp), tag = "group") {
                        Spacer(Modifier.height(40.dp))
                        Fold(open) { Spacer(Modifier.height(40.dp)) }
                        Spacer(Modifier.height(0.dp))
                        Spacer(Modifier.height(40.dp))
                    }
                }
            }
        }
        waitForIdle()
        mainClock.autoAdvance = false
        val group = onNodeWithTag("group")
        fun lines(moving: Boolean) {
            val pixels = group.captureToImage().toPixelMap()
            val row = with(density) { 40.dp.roundToPx() }
            val line = Colors.light.line.toArgb()
            val last = pixels.height - row
            if (moving) assertTrue("分隔线位于 $last，行高 $row", last in (row + 1) until 2 * row) else assertEquals(row, last)
            val x = pixels.width / 2
            assertEquals(line, pixels[x, row].toArgb())
            assertEquals(line, pixels[x, last].toArgb())
            assertNotEquals(line, pixels[with(density) { 15.dp.roundToPx() }, last].toArgb())
            assertEquals(line, pixels[with(density) { 16.dp.roundToPx() }, last].toArgb())
            assertNotEquals(line, pixels[x, 0].toArgb())
            assertNotEquals(line, pixels[x, pixels.height - 1].toArgb())
        }
        lines(false)
        runOnUiThread { open = true; Snapshot.sendApplyNotifications() }
        mainClock.advanceTimeBy(128)
        lines(true)
        runOnUiThread { open = false; Snapshot.sendApplyNotifications() }
        mainClock.advanceTimeBy(96)
        lines(true)
        mainClock.advanceTimeBy(240)
        lines(false)
    }

    @Test fun bottomSheetRisesAndBlocksTapsUntilExitEnds() = runAndroidComposeUiTest<MainActivity>(effectContext = motion) {
        var open by mutableStateOf(false)
        var hits = 0
        runOnUiThread { activity!!.setContent {
            LlmonTheme(false) {
                Box(Modifier.fillMaxSize().k("screen")) {
                    Box(Modifier.fillMaxSize().clickable { hits++ })
                    BottomSheet(open, "选择指标", { open = false }) { Spacer(Modifier.height(1400.dp)) }
                }
            }
        } }
        waitForIdle()
        mainClock.autoAdvance = false
        val screen = onNodeWithTag("screen")
        val sheet = onNodeWithTag("sheet", true)
        runOnUiThread { open = true; Snapshot.sendApplyNotifications() }
        mainClock.advanceTimeBy(48)
        val first = sheet.fetchSemanticsNode().positionInRoot.y
        mainClock.advanceTimeBy(64)
        val mid = sheet.fetchSemanticsNode().positionInRoot.y
        mainClock.advanceTimeBy(112)
        val end = sheet.fetchSemanticsNode()
        assertTrue("面板逐帧上升", first > mid && mid > end.positionInRoot.y)
        assertEquals(screen.fetchSemanticsNode().size.height * .88f, end.size.height.toFloat(), 1f)
        onNodeWithTag("sheet.close", true).performClick()
        mainClock.advanceTimeBy(64)
        sheet.assertDoesNotExist()
        screen.performTouchInput { click() }
        assertEquals(0, hits)
        mainClock.advanceTimeBy(128)
        screen.performTouchInput { click() }
        runOnIdle { assertEquals(1, hits) }
    }
}
