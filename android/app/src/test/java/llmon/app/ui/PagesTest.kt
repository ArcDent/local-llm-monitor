package llmon.app.ui

import android.content.res.Configuration
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.util.TimeZone
import kotlin.math.nextUp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.float
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import llmon.app.Baseline
import llmon.app.FakeOpsGateway
import llmon.app.MainActivity
import llmon.app.SharedPrefsStore
import llmon.app.core.*
import llmon.app.loadScene
import llmon.app.loadSceneOps
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.Insets
import llmon.app.ui.theme.LlmonTheme
import llmon.app.ui.theme.LocalClock
import llmon.app.ui.theme.LocalInsets
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class PagesTest {
    private val scenes = listOf(
        "daily", "focus", "allmetrics", "picker", "crowd", "alerts", "empty",
        "ops", "launch", "entry", "models", "frameworks", "takeover", "autostart", "tasks",
        "detail", "detail_cfg", "detail_portbad", "failed", "gpu",
        "settings", "operate_key", "viewer", "stale", "bind_full", "box", "notes", "upnew", "upload",
        "manual", "verify", "readonly", "update",
    )

    private val forbiddenWords = listOf("本机", "路由", "迁移", "主机", "服务器", "节点", "预设", "默认配置")
    private val index = Json.parseToJsonElement(
        PagesTest::class.java.getResource("/baseline/index.json")!!.readText(),
    ).jsonObject
    private val zone = ZoneId.of("Asia/Shanghai")
    private val fixedClock = Clock.fixed(Instant.ofEpochMilli(index.getValue("now").jsonPrimitive.long), zone)
    private val topInset = index.getValue("top").jsonPrimitive.float.dp
    private val bottomInset = index.getValue("bottom").jsonPrimitive.float.dp
    private val still = object : MotionDurationScale { override val scaleFactor = 0f }

    private fun sceneOps(state: AppState, json: String): FakeOpsGateway {
        val gw = FakeOpsGateway(
            readMachine = { id -> state.machines.find { it.id == id } },
            mutateMachine = { _, _ -> },
        )
        gw.replace(loadSceneOps(json))
        return gw
    }

    private fun checkBaseline(
        scene: String,
        only: List<String>? = null,
        skip: List<String> = emptyList(),
        mono: String? = null,
    ) {
        val json = PagesTest::class.java.getResource("/baseline/scenes/$scene.json")!!.readText()
        val (state, place) = loadScene(json)
        val ops = sceneOps(state, json)
        val errors = mutableListOf<String>()
        for (width in listOf(360, 390, 430)) {
            for (scale in listOf(1f, 1.3f)) {
                runCatching {
                    Baseline.check(scene, width, scale, dark = false, only = only, skip = skip, mono = mono) {
                        CompositionLocalProvider(LocalOps provides ops) {
                            val nav = remember { Nav(place) }
                            App(state, nav) {}
                        }
                    }
                }.onFailure { errors += it.message.orEmpty() }
            }
        }
        val idx = scenes.indexOf(scene).coerceAtLeast(0)
        val darkWidth = listOf(360, 390, 430)[idx % 3]
        val darkScale = if (idx % 2 == 0) 1f else 1.3f
        // 深色由外观设置决定，这时右上角写的是「深色」，和导出的「浅色」不同。
        val dark = state.copy(prefs = state.prefs.copy(look = Look.DARK))
        val darkSkip = (skip + "look.text").distinct()
        runCatching {
            Baseline.check(scene, darkWidth, darkScale, dark = true, only = only, skip = darkSkip, mono = mono) {
                CompositionLocalProvider(LocalOps provides ops) {
                    val nav = remember { Nav(place) }
                    App(dark, nav) {}
                }
            }
        }.onFailure { errors += "dark:\n${it.message}" }
        if (errors.isNotEmpty()) throw AssertionError(errors.joinToString("\n"))
    }

    private fun checkStructureAndOverflow(
        scene: String,
        requiredTags: List<String>,
        clickableTags: List<String> = emptyList(),
    ) {
        val json = PagesTest::class.java.getResource("/baseline/scenes/$scene.json")!!.readText()
        val (state, place) = loadScene(json)
        val errors = mutableListOf<String>()
        val originalZone = TimeZone.getDefault()
        try {
            TimeZone.setDefault(TimeZone.getTimeZone(zone))
            val configs = buildList {
                for (width in listOf(360, 390, 430)) {
                    for (scale in listOf(1f, 1.3f)) {
                        add(Triple(width, scale, false))
                    }
                }
                val idx = scenes.indexOf(scene).coerceAtLeast(0)
                add(Triple(listOf(360, 390, 430)[idx % 3], if (idx % 2 == 0) 1f else 1.3f, true))
            }
            for ((width, scale, dark) in configs) {
                val label = "$scene ${width}x${scale.toString().removeSuffix(".0")}${if (dark) " dark" else ""}"
                val shown = if (dark) state.copy(prefs = state.prefs.copy(look = Look.DARK)) else state
                val ops = sceneOps(shown, json)
                runCatching {
                    runAndroidComposeUiTest<MainActivity>(effectContext = still) {
                        val density = Density(32f.nextUp(), scale)
                        val widthPx = with(density) { width.dp.toPx() }
                        runOnUiThread {
                            activity!!.setContent {
                                val config = Configuration(LocalConfiguration.current).also {
                                    it.screenWidthDp = width
                                    it.screenHeightDp = 844
                                    it.fontScale = scale
                                }
                                CompositionLocalProvider(
                                    LocalConfiguration provides config,
                                    LocalDensity provides density,
                                ) {
                                    LlmonTheme(dark) {
                                        CompositionLocalProvider(
                                            LocalClock provides fixedClock,
                                            LocalInsets provides Insets(topInset, bottomInset),
                                            LocalOps provides ops,
                                        ) {
                                            Box(
                                                Modifier.wrapContentSize(Alignment.TopStart, unbounded = true)
                                                    .requiredSize(width.dp, 844.dp),
                                            ) {
                                                val nav = remember { Nav(place) }
                                                App(shown, nav) {}
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        waitForIdle()
                        val root = onRoot(useUnmergedTree = true).fetchSemanticsNode()
                        val allNodes = mutableListOf<SemanticsNode>()
                        fun walk(node: SemanticsNode) {
                            allNodes += node
                            for (child in node.children) walk(child)
                        }
                        walk(root)

                        val byTag = allNodes.mapNotNull { n ->
                            n.config.getOrNull(SemanticsProperties.TestTag)?.let { it to n }
                        }.groupBy({ it.first }, { it.second })

                        for (req in requiredTags) {
                            if (byTag[req].isNullOrEmpty()) errors += "$label 缺少关键控件 $req"
                        }
                        for (tap in clickableTags) {
                            val node = byTag[tap]?.firstOrNull()
                            if (node == null) {
                                errors += "$label 缺少可点控件 $tap"
                            } else if (node.config.getOrNull(SemanticsActions.OnClick) == null) {
                                errors += "$label 控件 $tap 不可点击"
                            }
                        }

                        // 校验所有可见节点无横向溢出。
                        val tol = with(density) { 2.dp.toPx() }
                        for ((tag, list) in byTag) {
                            for (node in list) {
                                val box = node.boundsInRoot
                                if (box.width <= 0f || box.height <= 0f) continue
                                if (box.left < -tol || box.right > widthPx + tol) {
                                    errors += "$label $tag 横向溢出：[${box.left / density.density}..${box.right / density.density}] 超出 0..$width"
                                }
                            }
                        }

                        // 校验界面文本不包含任何禁词。
                        for (node in allNodes) {
                            val texts = buildList {
                                node.config.getOrNull(SemanticsProperties.Text)?.forEach { add(it.text) }
                                node.config.getOrNull(SemanticsProperties.ContentDescription)?.forEach { add(it) }
                            }
                            for (raw in texts) {
                                val clean = raw.replace("\u200B", "")
                                for (word in forbiddenWords) {
                                    if (clean.contains(word)) {
                                        errors += "$label 出现禁词「$word」：$clean"
                                    }
                                }
                            }
                        }
                    }
                }.onFailure { errors += "$label 异常：${it.message}" }
            }
        } finally {
            TimeZone.setDefault(originalZone)
        }
        if (errors.isNotEmpty()) throw AssertionError(errors.distinct().take(30).joinToString("\n"))
    }

    private fun verifyPartial(
        scene: String,
        only: List<String>?,
        requiredTags: List<String>,
        clickableTags: List<String> = emptyList(),
        skip: List<String> = emptyList(),
    ) {
        checkBaseline(scene, only = only, skip = skip)
        checkStructureAndOverflow(scene, requiredTags, clickableTags)
    }

    @Test fun boardScenes() {
        val failures = mutableListOf<String>()
        val rangeAndPick = listOf("metrics.pick", "metrics.range.0", "metrics.range.1", "metrics.range.2")
        val cases = listOf(
            Triple("daily", listOf("head.", "fig.") + rangeAndPick + listOf("dock", "tab."), listOf("stream", "model.0", "metrics.title", "metrics.pick", "metric.0", "glance", "insts.title", "inst.chatbot") to listOf("metrics.pick", "inst.chatbot.open")),
            Triple("focus", listOf("head.", "fig.") + rangeAndPick + listOf("dock", "tab."), listOf("stream", "model.0", "metrics.title", "metric.0", "inst.chatbot") to listOf("model.0", "metrics.pick")),
            Triple("allmetrics", listOf("head.", "fig.") + rangeAndPick + listOf("dock", "tab."), listOf("stream", "metrics.title", "metric.0", "metric.5", "inst.chatbot") to listOf("metrics.pick", "metric.0")),
            Triple("picker", listOf("head.", "fig.", "metrics.range.0", "metrics.range.1", "metrics.range.2", "dock", "tab."), listOf("stream", "metrics.title", "metrics.pick", "inst.chatbot") to listOf("metrics.pick")),
            Triple("crowd", listOf("head.", "todo.", "dock", "tab."), listOf("todo.0", "task.strip", "fig.gen", "stream", "metrics.title", "find.input", "inst.chatbot") to listOf("todo.0", "task.strip")),
            Triple("alerts", listOf("head.", "todo.", "dock", "tab."), listOf("todo.0", "task.strip", "fig.gen", "stream", "metrics.title", "inst.chatbot") to listOf("todo.0", "task.strip")),
            Triple("empty", listOf("head.", "fig.") + rangeAndPick + listOf("dock", "tab."), listOf("metrics.title", "glance.text", "empty.act.0", "empty.act.1") to listOf("metrics.pick", "empty.act.0", "empty.act.1")),
            Triple("viewer", listOf("head.", "fig.") + rangeAndPick + listOf("dock", "tab."), listOf("stream", "model.0", "metrics.title", "inst.chatbot") to listOf("metrics.pick", "inst.chatbot.open")),
            Triple("stale", listOf("head.", "note.", "fig.") + rangeAndPick + listOf("dock", "tab."), listOf("note.0", "note.1", "fig.gen", "stream", "metrics.title", "inst.chatbot") to listOf("note.0.act.0", "note.1.act.0")),
        )
        for ((scene, only, tags) in cases) {
            runCatching { verifyPartial(scene, only, tags.first, tags.second) }.onFailure { failures += "$scene:\n${it.message}" }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun opsScenes() {
        val failures = mutableListOf<String>()
        val cases = listOf(
            Triple("ops", listOf("head.", "dock", "tab."), listOf("ops.quick.0", "ops.quick.1", "task.strip", "row.entry", "row.models", "row.frameworks", "row.tasks", "row.takeover", "row.autostart") to listOf("ops.quick.0", "ops.quick.1", "row.entry", "row.models", "row.frameworks", "row.tasks", "row.takeover", "row.autostart")),
            Triple("operate_key", listOf("head.", "dock", "tab."), listOf("perm.gate", "perm.rekey", "row.entry", "row.models", "row.frameworks", "row.tasks", "row.takeover", "row.autostart") to listOf("perm.rekey", "row.entry", "row.frameworks", "row.tasks")),
            Triple("launch", listOf("back", "title"), listOf("launch.fw.0", "launch.model.0", "launch.name", "launch.model_ids", "launch.autostart", "launch.submit") to listOf("back", "launch.fw.0", "launch.submit")),
            Triple("entry", listOf("back", "title"), listOf("forward.state", "forward.listen", "forward.enable", "forward.save", "forward.model.0") to listOf("back", "forward.enable", "forward.save")),
            Triple("models", listOf("back", "title"), listOf("seg.0", "seg.1", "strata.mirror.official", "strata.prepare") to listOf("back", "seg.0", "seg.1", "strata.prepare")),
            Triple("frameworks", listOf("back", "title"), listOf("seg.0", "seg.1", "fw.dir.value", "fw.reg.0", "fw.refresh.0") to listOf("back", "seg.0", "seg.1", "fw.dir.edit")),
            Triple("takeover", listOf("back", "title"), listOf("takeover.scan", "takeover.svc.0") to listOf("back", "takeover.scan")),
            Triple("autostart", listOf("back", "title"), listOf("auto.chatbot", "auto.coder", "auto.chatbot.down", "auto.chatbot.toggle") to listOf("back", "auto.chatbot.toggle", "auto.chatbot.down")),
            Triple("tasks", listOf("back"), listOf("title", "tasks.refresh") to listOf("back", "tasks.refresh")),
        )
        for ((scene, only, tags) in cases) {
            runCatching { verifyPartial(scene, only, tags.first, tags.second) }.onFailure { failures += "$scene:\n${it.message}" }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun gpuAndDetailScenes() {
        val failures = mutableListOf<String>()
        val cases = listOf(
            Triple("gpu", listOf("head.", "gpu.0.name", "gpu.0.temp", "gpu.0.power", "gpu.0.util", "gpu.0.vram", "gpu.0.track", "gpu.0.part.", "gpu.0.plot.", "dock", "tab."), listOf("gpu.0.monitor", "gpu.0.note", "gpu.reprobe") to listOf("gpu.0.monitor", "gpu.0.note", "gpu.reprobe")),
            Triple("detail", listOf("back", "title", "state", "since", "dock"), listOf("seg.0", "seg.1", "ribbon", "ttft", "kv", "speed", "itl", "facts.title", "facts.key.0", "dock.act.0") to listOf("back", "seg.0", "seg.1", "dock.act.0")),
            Triple("detail_cfg", listOf("back", "title", "state", "since", "dock"), listOf("seg.0", "seg.1", "cfg.root", "cfg.host", "cfg.port", "cfg.model_path", "cfg.delete") to listOf("back", "seg.0", "seg.1", "cfg.delete")),
            Triple("detail_portbad", listOf("back", "title", "state", "since", "dock"), listOf("seg.0", "seg.1", "addr.value", "addr.change_port", "facts.title") to listOf("back", "seg.0", "seg.1", "addr.change_port")),
            Triple("failed", listOf("back", "title", "state", "since", "dock"), listOf("seg.0", "seg.1", "fail", "log", "log.more", "ttft", "kv", "facts.title") to listOf("back", "seg.0", "seg.1", "log.more")),
        )
        for ((scene, only, tags) in cases) {
            runCatching { verifyPartial(scene, only, tags.first, tags.second) }.onFailure { failures += "$scene:\n${it.message}" }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun settingsAndUpdateScenes() {
        val failures = mutableListOf<String>()
        // notes 与 settings 全量像素比对
        for ((scene, req, taps) in listOf(
            Triple("notes", listOf("back", "title", "switch.lost", "temp"), listOf("back", "switch.lost", "temp")),
            Triple("settings", listOf("cap.0", "cap.act", "row.home-linux", "row.nas-lab", "row.office-4090", "row.notes", "row.dash-metrics", "about", "up"), listOf("look", "cap.act", "row.home-linux", "row.notes", "row.dash-metrics", "up")),
        )) {
            runCatching {
                checkBaseline(scene)
                checkStructureAndOverflow(scene, req, taps)
            }.onFailure { failures += "$scene:\n${it.message}" }
        }
        // upnew 与 upload 全量像素比对，仅跳过未纳入本轮调整的更新条局部控件
        runCatching {
            verifyPartial(
                scene = "upnew",
                only = null,
                requiredTags = listOf("row.dash-metrics", "about", "up", "up.version", "up.act"),
                clickableTags = listOf("look", "row.dash-metrics", "up", "up.act"),
                skip = listOf("up.right"),
            )
        }.onFailure { failures += "upnew:\n${it.message}" }
        runCatching {
            verifyPartial(
                scene = "upload",
                only = null,
                requiredTags = listOf("row.dash-metrics", "about", "up", "up.version", "up.pour", "up.pct"),
                clickableTags = listOf("look", "row.notes", "row.dash-metrics"),
                skip = listOf("up.version", "up.pour", "up.pct", "up.drop"),
            )
        }.onFailure { failures += "upload:\n${it.message}" }
        runCatching {
            verifyPartial(
                scene = "box",
                only = listOf("back", "title", "sub", "cap.0"),
                requiredTags = listOf("addr.0", "addr.1", "addr.2", "addr.add", "rekey", "unbind"),
                clickableTags = listOf("back", "addr.0.open", "addr.add", "rekey", "unbind"),
            )
        }.onFailure { failures += "box:\n${it.message}" }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun bindScenes() {
        val failures = mutableListOf<String>()
        // manual 与 update 保留全量像素比对
        for ((scene, req, taps) in listOf(
            Triple("manual", listOf("back", "title", "field.0", "field.1", "act.0"), listOf("back", "act.0")),
            Triple("update", listOf("back", "title", "lead", "diff.0.name", "act.0", "act.1"), listOf("back", "act.0", "act.1")),
        )) {
            runCatching {
                checkBaseline(scene)
                checkStructureAndOverflow(scene, req, taps)
            }.onFailure { failures += "$scene:\n${it.message}" }
        }
        val partial = listOf(
            Triple("verify", listOf("back", "title", "kv.", "note.", "addr."), listOf("kv.0.value", "kv.1.value", "note.0", "addr.0", "act.0") to listOf("back", "act.0")),
            Triple("readonly", listOf("back", "title", "kv.", "note.", "addr."), listOf("kv.0.value", "kv.1.value", "note.0", "addr.0", "act.0", "act.1") to listOf("back", "act.0", "act.1")),
            Triple("bind_full", listOf("back", "title", "kv.0."), listOf("kv.0.value", "kv.1.value", "addr.0", "act.0") to listOf("back", "act.0")),
        )
        for ((scene, only, tags) in partial) {
            runCatching { verifyPartial(scene, only, tags.first, tags.second) }.onFailure { failures += "$scene:\n${it.message}" }
        }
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
