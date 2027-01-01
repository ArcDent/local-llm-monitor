package llmon.app.ui.ops

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.text.TextLayoutResult
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import llmon.app.Baseline
import llmon.app.core.Look
import llmon.app.index
import llmon.app.readScene
import llmon.app.resource
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class OpsScenesTest {
    @Test fun opsScenes() {
        val failures = mutableListOf<String>()
        fun verify(scene: String, clickable: List<String>, vararg required: String) {
            runCatching {
                when (scene) {
                    "launch", "many_weights", "models" -> checkForm(scene)
                    // 正式软件还提供重新扫描，单独核对它可点。
                    "takeover" -> checkBaseline(scene, only = listOf("back", "title", "cap.", "group.", "takeover.svc.", "takeover.preview."))
                    else -> checkBaseline(scene)
                }
            }.onFailure { failures += "$scene：${it.message}" }
            runCatching { checkStructureAndOverflow(scene, required.toList(), clickable) }
                .onFailure { failures += "$scene：${it.message}" }
        }
        val links = listOf("row.entry", "row.models", "row.frameworks", "row.takeover", "row.autostart")
        val tabs = listOf("back", "seg.0", "seg.1")
        verify("ops", links + listOf("ops.quick.0", "ops.quick.1", "task.line"), "task.line.bar")
        verify("operate_key", links + listOf("note.0.act.0", "row.tasks"), "note.0")
        for (scene in listOf("launch", "many_weights")) verify(scene, listOf("back", "launch.fw.0", "launch.model.0",
            "tier.speed", "tier.long_context", "tier.concurrent", "launch.name", "launch.adv", "dock.submit"), "tier.speed.basis")
        verify("entry", listOf("back", "entry.act.0", "switch.0", "go.0", "forward.security", "forward.adopt"), "field.0")
        verify("weights", tabs + listOf("models.refresh", "models.dir.add", "models.dir.del.0"), "find.input", "models.weight.0")
        verify("models", tabs + listOf("strata.family.hy4", "strata.spec.30B-A3B-Q4", "strata.mirror.official", "strata.dir.0",
            "dock.submit"), "strata.hint", "strata.spec.235B-A22B-Q4.name", "strata.spec.235B-A22B-Q4.desc.1", "dock.addr")
        verify("frameworks", tabs + listOf("fw.dir.edit", "fw.refresh.0", "fw.del.2"), "fw.reg.0")
        verify("install", tabs + listOf("fw.pick.vllm", "fw.rel.1", "fw.scan", "cap.act.1", "dock.submit"))
        verify("takeover", listOf("back", "takeover.scan", "takeover.preview.0"), "takeover.svc.1.desc")
        verify("autostart", listOf("back", "auto.chatbot.toggle", "auto.chatbot.down", "auto.coder.up"), "auto.q4-test")
        verify("tasks", listOf("back", "tasks.refresh", "task.dl-1.cancel", "task.prep-2.retry"), "task.dl-1.pour")
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    private fun checkForm(scene: String) {
        val json = resource("scenes/$scene")
        val (state, place) = readScene(json)
        val widths = listOf(360, 390, 430)
        val i = index.getValue("scenes").jsonArray.indexOfFirst { it.jsonPrimitive.content == scene }
        // 235B 仍可在线准备，文字不置灰。选中的 Q4 不支持视觉能力，没有开关组。
        val textOnly = listOf("name", "desc.0", "desc.1").map { "strata.spec.235B-A22B-Q4.$it" }
        val models = if (scene == "models") Json.parseToJsonElement(json).jsonObject else null
        fun compare(width: Int, scale: Float, dark: Boolean) {
            val shown = if (!dark) state else state.copy(prefs = state.prefs.copy(look = Look.DARK))
            val ops = sceneOps(shown, json)
            // 定稿窄屏大字号下有省略号，导出的宽度却是未截断的整行宽度。
            val clipped = width == 360 && scale == 1.3f
            val labels = if (clipped) textOnly + "dock.addr" else textOnly
            val skip = if (models == null) emptyList() else labels + listOf("group.2", "strata.vision")
            Baseline.check(scene, width, scale, dark, skip = skip, prepare = {
                if (models != null) {
                    val layout = models.getValue("${width}x${scale.toString().removeSuffix(".0")}").jsonObject
                    for (tag in labels) {
                        val text = layout.getValue(tag).jsonObject.getValue("lines").jsonArray.single().jsonPrimitive.content
                        onNodeWithTag(tag, true).assertTextEquals(text)
                    }
                    if (clipped) {
                        val result = mutableListOf<TextLayoutResult>()
                        onNodeWithTag("dock.addr", true).performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(result) }
                        val line = result.single()
                        assertTrue(line.isLineEllipsized(0))
                        assertEquals("30B-A3B-Q4 · 显存 10.", line.layoutInput.text.text.take(line.getLineEnd(0, visibleEnd = true)))
                    }
                } else {
                    // 稿中选了第二个权重并填了短服务名，正式软件初次进入选第一个主权重。
                    onNodeWithTag("launch.model.0", true).performClick()
                    onNodeWithTag("launch.model.option.1", true).performClick()
                    onNodeWithTag("launch.name", true).performClick()
                    onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.service")), true).performTextReplacement("qwen3-30b")
                    onNodeWithTag("launch.name", true).performClick()
                }
            }) {
                CompositionLocalProvider(LocalOps provides ops) { App(shown, remember { Nav(place) }) {} }
            }
        }
        for (width in widths) for (scale in listOf(1f, 1.3f)) compare(width, scale, false)
        compare(widths[i % 3], if (i % 2 == 0) 1f else 1.3f, true)
    }
}
