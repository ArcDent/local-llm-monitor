@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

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
import llmon.app.core.*
import llmon.app.loadSceneOps
import llmon.app.readScene
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.Insets
import llmon.app.ui.theme.LlmonTheme
import llmon.app.ui.theme.LocalClock
import llmon.app.ui.theme.LocalInsets
import org.junit.Assert.*

private val forbiddenWords = listOf("本机", "路由", "迁移", "主机", "服务器", "节点", "预设", "默认配置", "手机端", "移动端", "部署", "网关", "代理")
private val index = Json.parseToJsonElement(
    Baseline::class.java.getResource("/baseline/index.json")!!.readText(),
).jsonObject
private val scenes = index.getValue("scenes").jsonArray.map { it.jsonPrimitive.content }
private val zone = ZoneId.of("Asia/Shanghai")
private val fixedClock = Clock.fixed(Instant.ofEpochMilli(index.getValue("now").jsonPrimitive.long), zone)
private val topInset = index.getValue("top").jsonPrimitive.float.dp
private val bottomInset = index.getValue("bottom").jsonPrimitive.float.dp
private val still = object : MotionDurationScale { override val scaleFactor = 0f }

internal fun sceneOps(state: AppState, json: String): FakeOpsGateway {
    val gw = FakeOpsGateway(
        readMachine = { id -> state.machines.find { it.id == id } },
        mutateMachine = { _, _ -> },
    )
    gw.replace(loadSceneOps(json))
    return gw
}

internal fun SemanticsNodeInteractionsProvider.openPanels(scene: Scene) {
    fun tap(tag: String) = onNodeWithTag(tag, true).performSemanticsAction(SemanticsActions.OnClick)
    scene.focus?.let { id ->
        val running = scene.state.machine!!.running
        val i = running.indexOfFirst { it.id == id }
        if (running.size < 4 || i < 2) tap("model.$i") else {
            tap("model.rest")
            tap("menu.${i - 2}")
        }
    }
    if (scene.picker) tap("metrics.pick")
    scene.expanded?.let { tap("metric.${scene.state.prefs.metrics.indexOf(it)}") }
}

internal fun checkBaseline(
    scene: String,
    only: List<String>? = null,
    mono: String? = null,
) {
    val json = Baseline::class.java.getResource("/baseline/scenes/$scene.json")!!.readText()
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

internal fun checkStructureAndOverflow(
    scene: String,
    requiredTags: List<String>,
    clickableTags: List<String> = emptyList(),
) {
    val json = Baseline::class.java.getResource("/baseline/scenes/$scene.json")!!.readText()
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
                    walk(root, allNodes)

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
                    if (input.picker) onNodeWithText("已选 6 / 13", useUnmergedTree = true).assertExists()
                    if (scene == "unknown") onNodeWithTag("task.line.bar", true).assertDoesNotExist()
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

internal fun verifyPartial(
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

internal fun walk(node: SemanticsNode, allNodes: MutableList<SemanticsNode>) {
    allNodes += node
    for (child in node.children) walk(child, allNodes)
}
