package llmon.app.ui.board

import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import llmon.app.MainActivity
import llmon.app.SharedPrefsStore
import llmon.app.core.*
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.LlmonTheme
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class BoardPagesTest {
    // only 按前缀匹配。直接排除 fig.gen 会连总生成吞吐的标题一起略过，所以从名字表里只减去读数。
    private fun expected(scene: String): List<String>? {
        val unavailable = when (scene) {
            "waiting", "no_cache" -> setOf("fig.gen") // 生成吞吐没有采样，正式软件不能显示 0。
            "gpu", "gpu8" -> setOf("host.value.0", "host.value.2") // HostInfo 不含物理核数和探测时间。
            "picker" -> emptySet() // 共用面板遮住的悬浮栏仍挂在页面里，样式稿只导出面板和正文。
            else -> return null
        }
        return (Json.parseToJsonElement(resource("scenes/$scene")).jsonObject.getValue("style").jsonObject.keys - unavailable).toList()
    }

    @Test fun boardScenes() {
        val cases = mapOf(
            "daily" to listOf("model.0", "metrics.pick", "inst.chatbot.open", "inst.chatbot.restart", "inst.chatbot.stop", "glance"),
            "history" to listOf("metrics.pick"), "waiting" to listOf("model.0"),
            "one" to listOf("model.0"), "two" to listOf("model.0", "model.1"),
            "four" to listOf("model.0", "model.1", "model.rest"), "six" to listOf("model.rest"),
            "seven" to listOf("model.rest", "metrics.focus"), "eight" to listOf("inst.chatbot.open"),
            "nine" to listOf("insts.metrics", "metrics.insts", "find.only"),
            "recovered" to listOf("past.dismiss"), "recent" to listOf("past"), "connecting" to emptyList(),
            "overnight" to listOf("note.0.act.0", "metrics.pick"), "no_cache" to listOf("note.0.act.0", "metrics.pick"),
            "unknown" to listOf("task.line"), "focus" to listOf("model.0", "metrics.pick", "metrics.focus"),
            "allmetrics" to listOf("metrics.pick", "metric.0", "metric.4", "metric.12", "mexp.row.0"),
            "picker" to listOf("metrics.pick", "metrics.preset.0", "metrics.preset.1", "metrics.preset.2", "metrics.preset.3"),
            "crowd" to listOf("todo.0", "todo.more", "task.line", "find.only", "model.rest"),
            "alerts" to listOf("todo.0", "todo.more", "task.line"), "empty" to listOf("metrics.pick", "empty.act.0", "empty.act.1"),
            "viewer" to listOf("metrics.pick", "inst.chatbot.open"), "stale" to listOf("note.0.act.0", "note.1.act.0"),
        )
        val failures = mutableListOf<String>()
        for ((scene, clicks) in cases) {
            val required = when (scene) {
                "connecting" -> listOf("empty.0")
                "empty" -> listOf("empty.text", "glance.text")
                "waiting", "no_cache" -> listOf("stream.wait", "model.title")
                "picker" -> listOf("sheet", "metrics.opt.3.5")
                else -> listOf("stream", "insts.title", "metrics.title")
            }
            runCatching { verifyPartial(scene, expected(scene), required, clicks) }.onFailure { failures += "$scene:\n${it.message}" }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun gpuScenes() {
        val failures = mutableListOf<String>()
        for (scene in listOf("gpu", "gpu8")) {
            val clicks = if (scene == "gpu") listOf("gpu.0.monitor", "gpu.0.note", "gpu.0.part.chatbot", "gpu.reprobe")
                else listOf("gpu.0", "gpu.7", "gpu.reprobe")
            runCatching { verifyPartial(scene, expected(scene), listOf("host.key.0", "host.value.1"), clicks) }.onFailure { failures += it.message.orEmpty() }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun missingThroughputKeepsTheOtherTotalsWithoutInventingZero() {
        for (name in listOf("waiting", "no_cache")) {
            val source = loadScene(resource("scenes/$name")).first
            film(source) {
                test.onNode(hasText("不可用") and hasAnyAncestor(hasTestTag("fig.gen")), true).assertExists()
                test.onNodeWithTag("fig.proc", true).assertTextEquals("2")
                test.onNodeWithTag("fig.queue", true).assertTextEquals("0")
            }
        }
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
        onNodeWithTag("model.0.gen", useUnmergedTree = true).assertTextEquals("0/s")
        onNodeWithTag("inst.coder.gen", true).assertDoesNotExist()
        onNodeWithTag("inst.coder.queue", true).assertTextEquals("排队 不可用")
        onAllNodesWithText("空闲", useUnmergedTree = true).assertCountEquals(0)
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
        onNodeWithText("放弃改动", useUnmergedTree = true).performClick()
        onNode(hasSetTextAction(), true).assertDoesNotExist()
        runOnIdle { assertEquals(Sub.MachinePage("m1"), navRef!!.place.sub) }
        onNodeWithTag("back", true).performClick()
        runOnIdle { assertNull(navRef!!.place.sub) }

        // 验证 SharedPrefsStore 真正落盘并可恢复。
        val store = SharedPrefsStore(activity!!)
        val saved = Prefs(muted = setOf(AlertKind.HOT), hotAt = 76, look = Look.DARK)
        store.save(saved)
        assertEquals(saved, store.load())
    }
}
