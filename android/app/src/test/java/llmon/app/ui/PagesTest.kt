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
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import llmon.app.Baseline
import llmon.app.FakeOpsGateway
import llmon.app.MainActivity
import llmon.app.Scene
import llmon.app.SharedPrefsStore
import llmon.app.core.*
import llmon.app.loadSceneOps
import llmon.app.readScene
import llmon.app.sceneId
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
    private val forbiddenWords = listOf("本机", "路由", "迁移", "主机", "服务器", "节点", "预设", "默认配置", "手机端", "移动端", "部署", "网关", "代理")
    private val index = Json.parseToJsonElement(
        PagesTest::class.java.getResource("/baseline/index.json")!!.readText(),
    ).jsonObject
    private val scenes = index.getValue("scenes").jsonArray.map { it.jsonPrimitive.content }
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

    private fun SemanticsNodeInteractionsProvider.openPanels(scene: Scene) {
        fun tap(tag: String) = onNodeWithTag(tag, true).performSemanticsAction(SemanticsActions.OnClick)
        scene.focus?.let { id ->
            val running = scene.state.machine!!.running
            val i = running.indexOfFirst { it.id == id }
            if (running.size < 4) tap("model.$i") else {
                tap("model.pack")
                tap("menu.$i")
            }
        }
        if (scene.picker) tap("metrics.pick")
        scene.expanded?.let { tap("metric.${scene.state.prefs.metrics.indexOf(it)}") }
    }

    private fun checkBaseline(
        scene: String,
        only: List<String>? = null,
        mono: String? = null,
    ) {
        val json = PagesTest::class.java.getResource("/baseline/scenes/$scene.json")!!.readText()
        val input = readScene(json)
        val (state, place) = input
        val ops = sceneOps(state, json)
        val errors = mutableListOf<String>()
        for (width in listOf(360, 390, 430)) {
            for (scale in listOf(1f, 1.3f)) {
                runCatching {
                    Baseline.check(scene, width, scale, dark = false, only = only, mono = mono,
                        prepare = { openPanels(input) }) {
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
        val dark = state.copy(prefs = state.prefs.copy(look = Look.DARK))
        runCatching {
            Baseline.check(scene, darkWidth, darkScale, dark = true, only = only, mono = mono,
                prepare = { openPanels(input) }) {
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
        val input = readScene(json)
        val (state, place) = input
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
                        openPanels(input)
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

                        for (tag in listOf("gpu.0.part.other", "gpu.0.part.free", "model.title", "stream.wait", "metrics.tip",
                            "about", "about.name", "about.version", "up.right", "up.version", "up.say", "up.pour", "up.pct", "up.cancel.slot")) {
                            if (byTag[tag].orEmpty().any { SemanticsActions.OnClick in it.config }) {
                                errors += "$label 纯展示项 $tag 不应有点击动作"
                            }
                        }
                        if ("up" in byTag) {
                            val busy = state.update.step in setOf(UpdateStep.CHECKING, UpdateStep.LOADING, UpdateStep.VERIFYING, UpdateStep.INSTALLING)
                            val check = onNodeWithTag("up", true)
                            if (busy) check.assertIsNotEnabled() else check.assertIsEnabled()
                            for (tag in listOf("up.act", "up.drop")) if (tag in byTag) onNodeWithTag(tag, true).assertIsEnabled()
                            onNodeWithTag("look.text", true).assertDoesNotExist()
                            onNodeWithTag("look", true).assertContentDescriptionContains(if (dark) "外观：深色" else "外观：浅色", substring = true)
                        }
                        if ("head.machine" in byTag) onNodeWithTag("head.route", true).assertDoesNotExist()
                        if (scene == "entry" || scene == "autostart") {
                            onNodeWithTag("dock", true).assertDoesNotExist()
                            onNodeWithTag(if (scene == "entry") "forward.save" else "auto.save", true).assertDoesNotExist()
                        }
                        if (input.picker) onNodeWithText("当前组合 · 常用 6", useUnmergedTree = true).assertExists()
                        if ("past" in byTag) onNodeWithText("划掉仅隐藏手机上的记录", useUnmergedTree = true).assertExists()
                        if (scene == "unknown") {
                            onNodeWithTag("task.strip.pour", true).assertDoesNotExist()
                            onNodeWithTag("task.strip.pct", true).assertDoesNotExist()
                        }
                        val machine = state.machine
                        if ("metrics.tip" in byTag && machine?.staleSince != null) {
                            MetricRange.entries.forEachIndexed { i, range ->
                                val button = onNodeWithTag("metrics.range.$i", true)
                                if (range == machine.cachedRange) button.assertIsSelected()
                                else button.assertIsNotSelected().assertIsNotEnabled()
                            }
                        }
                        val large = scale > 1.15f
                        for ((tag, dp) in listOf("look" to 44, "look.icon" to 20, "up" to if (large) 116 else 100,
                            "up.pct" to if (large) 71 else 54, "up.cancel.slot" to 44)) {
                            val item = byTag[tag]?.singleOrNull() ?: continue
                            if (kotlin.math.abs(item.size.width / density.density - dp) > 1) {
                                errors += "$label $tag 应为 ${dp}dp 宽"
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
    ) {
        val pixels = runCatching { checkBaseline(scene, only = only) }
        val controls = runCatching { checkStructureAndOverflow(scene, requiredTags, clickableTags) }
        val failures = listOfNotNull(pixels.exceptionOrNull(), controls.exceptionOrNull())
        if (failures.isNotEmpty()) fail(failures.joinToString("\n") { it.message.orEmpty() })
    }

    @Test fun boardScenes() {
        val failures = mutableListOf<String>()
        val header = listOf("head.", "dock", "tab.")
        val board = header + listOf("fig.", "stream", "model.title", "metrics.pick", "metrics.range.")
        val offline = board + listOf("note.", "metrics.tip")
        val tasks = listOf("task.strip", "task.strip.title", "task.strip.step")
        val cases = listOf(
            Triple("daily", board + listOf("model.0.name", "model.0.gen", "metric.1.tag", "metric.3.tag", "inst.chatbot.restart", "inst.chatbot.stop"),
                listOf("stream", "model.title", "model.0", "metrics.title", "metrics.pick", "metric.0", "glance", "insts.title", "inst.chatbot") to
                    listOf("metrics.pick", "inst.chatbot.open", "inst.chatbot.restart", "inst.chatbot.stop")),
            Triple("focus", board + "model.1.name", listOf("stream", "model.0", "metrics.title", "metric.0", "inst.chatbot", "metrics.focus") to
                listOf("model.0", "metrics.pick", "metrics.focus")),
            Triple("four", board + "model.pack", listOf("model.title", "model.pack.tile.3", "model.pack.count") to listOf("model.pack")),
            Triple("seven", board + "model.pack", listOf("model.pack.check.4", "model.pack.tile.5", "metrics.focus") to listOf("model.pack", "metrics.focus")),
            Triple("waiting", board, listOf("stream.wait", "model.title", "model.0") to listOf("model.0")),
            Triple("allmetrics", board + listOf("metric.8.tag", "mexp.close"), listOf("stream", "metrics.title", "metric.0", "metric.5", "metric.12", "mexp.plot", "inst.chatbot") to
                listOf("metrics.pick", "metric.0", "mexp.close")),
            Triple("picker", board + "metrics.preset.", listOf("stream", "metrics.title", "metrics.pick", "metrics.opt.3.5", "inst.chatbot") to
                listOf("metrics.pick", "metrics.preset.0", "metrics.preset.1", "metrics.preset.2", "metrics.preset.3")),
            Triple("crowd", header + listOf("todo.", "task.strip.title", "model.pack"), tasks +
                listOf("todo.0", "fig.gen", "stream", "metrics.title", "find.input", "inst.chatbot") to listOf("todo.0", "task.strip", "find.only", "model.pack")),
            Triple("alerts", header + listOf("todo.", "task.strip.title"), tasks +
                listOf("todo.0", "fig.gen", "stream", "metrics.title", "inst.chatbot") to listOf("todo.0", "task.strip")),
            Triple("unknown", header + "task.strip.title", tasks to listOf("task.strip")),
            Triple("recovered", header + listOf("past.text", "past.dismiss"), listOf("past", "past.text", "past.dismiss") to listOf("past.dismiss")),
            Triple("recent", header + "past.text", listOf("past", "past.text") to listOf("past")),
            Triple("empty", board, listOf("metrics.title", "glance.text", "empty.act.0", "empty.act.1") to listOf("metrics.pick", "empty.act.0", "empty.act.1")),
            Triple("viewer", board, listOf("stream", "model.0", "metrics.title", "inst.chatbot") to listOf("metrics.pick", "inst.chatbot.open")),
            Triple("stale", offline, listOf("note.0", "note.1", "fig.gen", "stream", "metrics.title", "metrics.tip", "inst.chatbot") to listOf("note.0.act.0", "note.1.act.0")),
            Triple("overnight", offline, listOf("stream.axis.0", "stream.axis.2", "metrics.tip") to listOf("note.0.act.0", "metrics.pick")),
            Triple("no_cache", offline, listOf("stream.wait", "metrics.tip") to listOf("note.0.act.0", "metrics.pick")),
        )
        for ((scene, only, tags) in cases) {
            runCatching { verifyPartial(scene, only, tags.first, tags.second) }.onFailure { failures += "$scene:\n${it.message}" }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun opsScenes() {
        val failures = mutableListOf<String>()
        val cases = listOf(
            Triple("ops", listOf("head.", "dock", "tab.", "task.strip.title"), listOf("ops.quick.0", "ops.quick.1", "task.strip", "task.strip.title", "task.strip.step", "row.entry", "row.models", "row.frameworks", "row.tasks", "row.takeover", "row.autostart") to listOf("ops.quick.0", "ops.quick.1", "row.entry", "row.models", "row.frameworks", "row.tasks", "row.takeover", "row.autostart")),
            Triple("operate_key", listOf("head.", "dock", "tab."), listOf("perm.gate", "perm.rekey", "row.entry", "row.models", "row.frameworks", "row.tasks", "row.takeover", "row.autostart") to listOf("perm.rekey", "row.entry", "row.frameworks", "row.tasks")),
            Triple("launch", listOf("back", "title"), listOf("launch.fw.0", "launch.model.0", "launch.name", "launch.model_ids", "launch.autostart", "launch.submit") to listOf("back", "launch.fw.0", "launch.submit")),
            Triple("many_weights", listOf("back", "title"), listOf("launch.model.12", "launch.submit") to listOf("back", "launch.model.0")),
            Triple("weights", listOf("back", "title"), listOf("seg.0", "models.weight.0") to listOf("back", "models.refresh")),
            Triple("install", listOf("back", "title"), listOf("seg.1", "fw.scan") to listOf("back", "fw.scan")),
            Triple("entry", listOf("back", "title", "sub", "entry.", "cap.", "go.", "switch.", "field.", "facts.", "chip.0", "forward.adopt.btn"),
                listOf("entry.state", "entry.addr", "switch.0", "entry.act.0", "go.0", "forward.adopt.ids", "forward.adopt.btn") to listOf("back", "switch.0", "entry.act.0", "go.0")),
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
            Triple("gpu", listOf("head.", "gpu.0.name", "gpu.0.temp", "gpu.0.power", "gpu.0.util", "gpu.0.vram", "gpu.0.track", "gpu.0.part.", "gpu.0.plot.", "dock", "tab."), listOf("gpu.0.monitor", "gpu.0.note", "gpu.0.part.chatbot", "gpu.reprobe") to listOf("gpu.0.monitor", "gpu.0.note", "gpu.0.part.chatbot", "gpu.reprobe")),
            Triple("detail", listOf("back", "title", "state", "since", "dock"), listOf("seg.0", "seg.1", "ribbon", "ttft", "kv", "speed", "itl", "facts.title", "facts.key.0", "dock.act.0") to listOf("back", "seg.0", "seg.1", "dock.act.0")),
            Triple("detail_cfg", listOf("back", "title", "state", "since", "dock"), listOf("seg.0", "seg.1", "cfg.root", "cfg.host", "cfg.port", "cfg.model_path", "cfg.estimate", "cfg.delete") to listOf("back", "seg.0", "seg.1", "cfg.estimate", "cfg.delete")),
            Triple("detail_portbad", listOf("back", "title", "state", "since", "dock"), listOf("seg.0", "seg.1", "addr.value", "addr.edit_port", "addr.change_port", "facts.title") to listOf("back", "seg.0", "seg.1", "addr.change_port")),
            Triple("failed", listOf("back", "title", "state", "since", "dock"), listOf("seg.0", "seg.1", "fail", "log", "log.more", "ttft", "kv", "facts.title") to listOf("back", "seg.0", "seg.1", "log.more")),
        )
        for ((scene, only, tags) in cases) {
            runCatching { verifyPartial(scene, only, tags.first, tags.second) }.onFailure { failures += "$scene:\n${it.message}" }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun settingsAndUpdateScenes() {
        val failures = mutableListOf<String>()
        val about = listOf("about", "about.name", "about.version", "up", "up.icon", "up.text")
        val rows = listOf("look", "cap.act", "row.home-linux", "row.notes", "row.dash-metrics")
        val progress = listOf("up.version", "up.pour", "up.pct", "up.cancel.slot")
        val action = listOf("up.act", "up.act.text")
        val cases = buildList {
            add(Triple("notes", listOf("back", "title", "switch.lost", "temp"), listOf("back", "switch.lost", "temp")))
            add(Triple("settings", about + rows + listOf("cap.0", "row.nas-lab", "row.office-4090"), rows + "up"))
            for (id in listOf("box", "trying")) {
                add(Triple(id, listOf("addr.0", "addr.1", "addr.1.state", "addr.2", "addr.add", "rekey", "unbind"),
                    listOf("back", "addr.0.open", "addr.1.more", "addr.add", "rekey", "unbind")))
            }
            for (step in UpdateStep.entries) {
                val result = when (step) {
                    UpdateStep.IDLE, UpdateStep.CHECKING -> emptyList()
                    UpdateStep.LATEST -> listOf("up.right")
                    UpdateStep.LOADING -> progress + "up.drop"
                    UpdateStep.VERIFYING, UpdateStep.INSTALLING -> progress
                    UpdateStep.AVAILABLE, UpdateStep.NOT_ALLOWED, UpdateStep.READY, UpdateStep.PAUSED -> action + "up.version"
                    else -> action + "up.say"
                }
                val taps = rows + listOfNotNull("up".takeUnless { step == UpdateStep.CHECKING || "up.pour" in result },
                    "up.act".takeIf { it in result }, "up.drop".takeIf { it in result })
                add(Triple(step.sceneId, about + rows + "cap.0" + result, taps))
            }
        }
        for ((scene, req, taps) in cases) {
            runCatching { verifyPartial(scene, null, req, taps) }.onFailure { failures += "$scene:\n${it.message}" }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun bindScenes() {
        val failures = mutableListOf<String>()
        for ((scene, req, taps) in listOf(
            Triple("bind_home", listOf("title", "lead", "act.0", "act.1"), listOf("act.0", "act.1")),
            Triple("manual", listOf("back", "title", "field.0", "field.1", "act.0"), listOf("back", "act.0")),
            Triple("update", listOf("back", "title", "lead", "diff.0.name", "act.0", "act.1"), listOf("back", "act.0", "act.1")),
        )) {
            runCatching {
                verifyPartial(scene, null, req, taps)
            }.onFailure { failures += "$scene:\n${it.message}" }
        }
        val partial = listOf(
            Triple("bind_permission", listOf("back", "title"), listOf("lead", "camera.settings") to listOf("back", "act.0", "camera.settings", "act.1")),
            Triple("bind_scan", listOf("back", "title", "finder"), listOf("finder", "act.0") to listOf("back", "act.0")),
            Triple("bind_notice", listOf("act.0", "act.1"), listOf("title", "lead", "act.0", "act.1") to listOf("act.0", "act.1")),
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
        onNodeWithTag("inst.coder.queue", true).assertTextEquals("排队 不可用")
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
        val display = onNodeWithTag("inst.a.name", true).fetchSemanticsNode().config[SemanticsProperties.Text].single().text
        assertTrue(display.startsWith(longName.take(4)) && display.endsWith(longName.takeLast(4)) && "…" in display)
        onNodeWithTag("inst.a.open", true).assertContentDescriptionContains(longName, substring = true)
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
