package llmon.app.ui

import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import llmon.app.Baseline
import llmon.app.MainActivity
import llmon.app.SharedPrefsStore
import llmon.app.core.*
import llmon.app.loadScene
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.LlmonTheme
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class PagesTest {
    private val scenes = listOf(
        "daily", "crowd", "alerts", "recent", "flow", "stale", "away", "machines", "loading", "empty",
        "key", "domain", "wrong", "old", "viewer", "unknown",
        "gpu", "gpus", "latedetail", "keygpu",
        "detail", "failed", "blocked", "blockedrun",
        "settings", "settings3", "box", "notes",
        "upnew", "updot", "upcell", "upallow", "upload", "uppaused", "upready", "upsource", "upcut", "upspace", "upsum", "upsign",
        "bind", "manual", "nolink", "verify", "unreach", "readonly", "fullkey", "newer", "update",
    )

    private fun checkScene(scene: String) {
        val json = PagesTest::class.java.getResource("/baseline/scenes/$scene.json")!!.readText()
        val (state, place) = loadScene(json)
        val mono = "log".takeIf { scene == "failed" }
        val errors = mutableListOf<String>()
        for (width in listOf(360, 390, 430)) {
            for (scale in listOf(1f, 1.3f)) {
                runCatching {
                    // 这一句在行尾只差 0.3dp，电脑和手机各换到不同的一行，另外五种版面照常核对。
                    val edge = if (scene == "update" && width == 390 && scale == 1.3f) listOf("lead") else emptyList()
                    Baseline.check(scene, width, scale, dark = false, skip = edge, mono = mono) {
                        val nav = remember { Nav(place) }
                        App(state, nav) {}
                    }
                }.onFailure { errors += it.message.orEmpty() }
            }
        }
        val darkWidth = listOf(360, 390, 430)[scenes.indexOf(scene) % 3]
        val darkScale = if (scenes.indexOf(scene) % 2 == 0) 1f else 1.3f
        // 深色由外观设置决定，这时右上角写的是「深色」，和导出的「浅色」不同。
        val dark = state.copy(prefs = state.prefs.copy(look = Look.DARK))
        runCatching {
            Baseline.check(scene, darkWidth, darkScale, dark = true, skip = listOf("look.text"), mono = mono) {
                val nav = remember { Nav(place) }
                App(dark, nav) {}
            }
        }.onFailure { errors += "dark:\n${it.message}" }
        if (errors.isNotEmpty()) throw AssertionError(errors.joinToString("\n"))
    }

    @Test fun boardScenes() {
        val list = listOf("daily", "crowd", "alerts", "recent", "flow", "stale", "away", "machines", "loading", "empty", "key", "domain", "wrong", "old", "viewer", "unknown")
        val failures = mutableListOf<String>()
        for (s in list) runCatching { checkScene(s) }.onFailure { failures += "$s:\n${it.message}" }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun gpuAndDetailScenes() {
        val list = listOf("gpu", "gpus", "latedetail", "keygpu", "detail", "failed", "blocked", "blockedrun")
        val failures = mutableListOf<String>()
        for (s in list) runCatching { checkScene(s) }.onFailure { failures += "$s:\n${it.message}" }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun settingsAndUpdateScenes() {
        val list = listOf("settings", "settings3", "box", "notes", "upnew", "updot", "upcell", "upallow", "upload", "uppaused", "upready", "upsource", "upcut", "upspace", "upsum", "upsign")
        val failures = mutableListOf<String>()
        for (s in list) runCatching { checkScene(s) }.onFailure { failures += "$s:\n${it.message}" }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun bindScenes() {
        val list = listOf("bind", "manual", "nolink", "verify", "unreach", "readonly", "fullkey", "newer", "update")
        val failures = mutableListOf<String>()
        for (s in list) runCatching { checkScene(s) }.onFailure { failures += "$s:\n${it.message}" }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun zeroGenWithUnknownQueueNotIdle() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 0f },
    ) {
        val inst = Instance(
            id = "coder",
            name = "coder",
            state = RunState.RUNNING,
            generation = 0.0,
            prompt = 0.0,
            processing = 0,
            queued = null,
            vramBytes = 10L shl 30,
        )
        val state = AppState(
            machines = listOf(Machine(id = "m", name = "home-linux", addresses = listOf(AddressView("http://192.168.1.20:8766", Via.LAN, AddressState.OK)), instances = listOf(inst))),
        )
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    val nav = remember { Nav() }
                    App(state, nav) {}
                }
            }
        }
        onNodeWithTag("inst.coder.gen", useUnmergedTree = true).assertTextEquals("0 tok/s")
        onNode(hasAnyAncestor(hasTestTag("inst.coder.queue")) and hasText("排队 不可用"), useUnmergedTree = true).assertExists()
        onAllNodesWithText("空闲", useUnmergedTree = true).assertCountEquals(0)
    }

    @Test fun checkingDoingLongNameAndSettingsEdit() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 0f },
    ) {
        val longName = "模型实例名称四十个字测试用零一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午"
        assertTrue(longName.length >= 40)
        val m = Machine(
            id = "m1",
            name = "home-linux",
            addresses = listOf(AddressView("http://192.168.1.20:8766", Via.LAN, AddressState.OK)),
            instances = listOf(
                Instance(id = "a", name = longName, state = RunState.RUNNING, generation = 12.0, prompt = 0.0, processing = 1, queued = 0, vramBytes = 4L shl 30),
                Instance(id = "b", name = "runner", state = RunState.STOPPED),
            ),
        )
        val sent = mutableListOf<Action>()
        var navRef: Nav? = null
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    val nav = remember { Nav() }
                    navRef = nav
                    App(
                        AppState(
                            machines = listOf(m),
                            checking = setOf("a"),
                            doing = mapOf("b" to Op.START),
                        ),
                        nav,
                    ) { sent += it }
                }
            }
        }
        onNodeWithTag("inst.a.name", useUnmergedTree = true).assertTextEquals(longName)
        onNodeWithTag("inst.a.read", useUnmergedTree = true).assertTextEquals("正在核对状态")
        onNodeWithTag("inst.b.read", useUnmergedTree = true).assertTextEquals("正在启动")
        onNodeWithTag("inst.a.restart", useUnmergedTree = true).assert(
            SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("重启 $longName")),
        )

        // 进入推理机器页，编辑地址验证 dirty 与空/重复校验
        runOnIdle { navRef!!.openSub(Sub.MachinePage("m1")) }
        onNodeWithTag("addr.0.open", useUnmergedTree = true).performClick()
        runOnIdle { assertFalse(navRef!!.dirty) }
        onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("")
        runOnIdle { assertTrue(navRef!!.dirty) }
        onNodeWithText("保存", useUnmergedTree = true).performClick()
        onNodeWithText("请填写地址", useUnmergedTree = true).assertIsDisplayed()
        onNodeWithText("取消", useUnmergedTree = true).performClick()
        runOnIdle { assertFalse(navRef!!.dirty) }

        onNodeWithTag("addr.add", useUnmergedTree = true).performClick()
        onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("http://192.168.1.20:8766")
        onNodeWithText("保存", useUnmergedTree = true).performClick()
        onNodeWithText("已经有这个地址了", useUnmergedTree = true).assertIsDisplayed()

        onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("https://llm.example.com")
        onNodeWithText("保存", useUnmergedTree = true).performClick()
        runOnIdle {
            assertEquals(1, sent.size)
            val save = sent.single() as Action.SaveAddresses
            assertEquals(listOf("http://192.168.1.20:8766", "https://llm.example.com"), save.urls)
        }
    }

    @Test fun quickActionsFollowControlRulesAndDirtyUsesFrameDiscard() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 0f },
    ) {
        val m = Machine(
            id = "m1",
            name = "home-linux",
            addresses = listOf(AddressView("http://192.168.1.20:8766", Via.LAN, AddressState.OK)),
            instances = listOf(
                Instance(id = "rev", name = "under-review", state = RunState.RUNNING, needsReview = true),
                Instance(id = "blk", name = "blocked-run", state = RunState.RUNNING, blocked = "模型文件缺失"),
            ),
        )
        var navRef: Nav? = null
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    val nav = remember { Nav() }
                    navRef = nav
                    App(AppState(machines = listOf(m)), nav) {}
                }
            }
        }
        // 等待人工核对的实例不能有快捷按钮；被拦下的运行中实例重启灰显、停止可点。
        onNodeWithTag("inst.rev.restart", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("inst.rev.stop", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("inst.blk.restart", useUnmergedTree = true).assertIsNotEnabled()
        onNodeWithTag("inst.blk.stop", useUnmergedTree = true).assertIsEnabled()

        // 未保存改动时点返回按钮，走 Frame 统一的「放弃没保存的改动？」弹窗。
        runOnIdle { navRef!!.openSub(Sub.MachinePage("m1")) }
        onNodeWithTag("addr.0.open", useUnmergedTree = true).performClick()
        onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("https://edited.example.com")
        onNodeWithTag("back", useUnmergedTree = true).performClick()
        onNodeWithText("放弃没保存的改动？", useUnmergedTree = true).assertIsDisplayed()
        onNodeWithText("放弃", useUnmergedTree = true).performClick()
        runOnIdle { assertNull(navRef!!.place.sub) }

        // 验证 SharedPrefsStore 真正落盘并可恢复。
        val store = SharedPrefsStore(activity!!)
        val saved = Prefs(muted = setOf(AlertKind.HOT), hotAt = 76, look = Look.DARK)
        store.save(saved)
        assertEquals(saved, store.load())
    }
}
