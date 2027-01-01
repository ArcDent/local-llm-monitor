package llmon.app.ui.settings

import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.*
import llmon.app.Baseline
import llmon.app.MainActivity
import llmon.app.Paint
import llmon.app.core.*
import llmon.app.index
import llmon.app.readScene
import llmon.app.resource
import llmon.app.sceneId
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.LlmonTheme
import llmon.app.ui.theme.named
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class AccountPagesTest {
    @Test fun detailScenes() {
        val failures = mutableListOf<String>()
        for (scene in listOf("detail", "detail_cfg", "detail_portbad", "failed")) {
            val common = listOf("back", "rename", "seg.0", "seg.1", "dock.act.0")
            val taps = common + (if (scene == "detail_portbad") listOf("dock.act.1") else emptyList()) + when (scene) {
                "detail_cfg" -> listOf("cfg.fw", "cfg.model_path", "cfg.autostart", "cfg.arg.add", "cfg.estimate", "cfg.preview", "cfg.delete")
                else -> listOf("addr.edit_port", "addr.more", "model_ids.edit", if (scene == "detail") "runlog.toggle" else "log.more")
            }
            runCatching {
                if (scene == "detail") checkBaseline(scene) else checkAccountLayout(scene)
                checkStructureAndOverflow(scene, taps + listOf("title", "state", "seg.line"), taps)
            }.onFailure { failures += "$scene:\n${it.message}" }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    @Test fun settingsAndUpdateScenes() {
        val failures = mutableListOf<String>()
        val about = listOf("about", "about.name", "about.version", "up", "up.icon", "up.text")
        val rows = listOf("look", "cap.act.0", "row.home-linux", "row.notes", "row.dash-metrics")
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
        for ((scene, taps) in listOf(
            "bind_home" to listOf("act.0", "act.1"),
            "manual" to listOf("back", "act.0"),
            "update" to listOf("back", "act.0", "act.1"),
            "bind_permission" to listOf("back", "act.0", "camera.settings", "act.1"),
            "bind_scan" to listOf("back", "act.0"),
            "bind_notice" to listOf("back", "act.0", "act.1"),
            "verify" to listOf("back", "act.0"),
            "readonly" to listOf("back", "act.0", "act.1"),
            "bind_full" to listOf("back", "act.0"),
        )) {
            runCatching {
                if (scene == "manual" || scene == "readonly") checkAccountLayout(scene) else checkBaseline(scene)
                checkStructureAndOverflow(scene, taps + "title", taps)
            }.onFailure { failures += "$scene:\n${it.message}" }
        }
        if (failures.isNotEmpty()) fail(failures.joinToString("\n\n"))
    }

    private fun checkAccountLayout(scene: String) {
        val json = resource("scenes/$scene")
        val (state, place) = readScene(json)
        val widths = listOf(360, 390, 430)
        val i = index.getValue("scenes").jsonArray.indexOfFirst { it.jsonPrimitive.content == scene }
        val data = Json.parseToJsonElement(json).jsonObject
        val ops = sceneOps(state, json)
        val extra = when (scene) {
            "manual" -> "field.1"
            "detail_cfg" -> "cfg.arg.3.input"
            "detail_portbad", "failed" -> "log"
            else -> null
        }
        val skip = when (scene) {
            "readonly" -> listOf("act.1") // 正式软件还允许换一把管理密钥。
            "detail_cfg" -> listOf("cfg.arg.3.input") // 空输入框的占位文字在下面单独核对。
            else -> emptyList()
        }
        fun compare(width: Int, scale: Float, dark: Boolean) {
            val shown = if (!dark) state else state.copy(prefs = state.prefs.copy(look = Look.DARK))
            val layout = data.getValue("${width}x${scale.toString().removeSuffix(".0")}").jsonObject
            val colors = if (dark) Colors.dark else Colors.light
            // 只把需要量实际文字的控件交给下面的检查，保留 .label 和 .more 等子项。
            val only = extra?.let { (layout.keys - it).toList() }
            Baseline.check(scene, width, scale, dark, only = only, skip = skip, prepare = {
                if (extra != null) {
                    val expected = layout.getValue(extra).jsonObject
                    val style = expected["style"]?.jsonObject ?: data.getValue("style").jsonObject.getValue(extra).jsonObject
                    val node = onNodeWithTag(extra, true).fetchSemanticsNode()
                    val paint = Paint(node)
                    val density = node.layoutInfo.density.density
                    fun near(field: String, px: Float) = assertEquals("$scene $extra $field",
                        expected.getValue(field).jsonPrimitive.float, px / density, 2f)
                    assertEquals(colors.named(style.getValue("fill").jsonPrimitive.content), paint.fill)
                    if (extra == "log") {
                        // 通用等宽检查按旧稿的 12.5 字号算首行。这里按实际行框核对每一行和整段位置。
                        val text = node.children.single()
                        val result = text.assertStyle(style, colors)
                        val raw = result.layoutInput.text.text
                        val lines = List(result.lineCount) { line ->
                            raw.substring(result.getLineStart(line), result.getLineEnd(line)).replace("\u200B", "").trim()
                        }
                        assertEquals(expected.getValue("lines").jsonArray.map { it.jsonPrimitive.content.trim() }, lines)
                        val origin = text.layoutInfo.coordinates.positionInRoot()
                        near("x", origin.x)
                        val middle = origin.y + (result.getLineTop(0) + result.getLineBottom(lines.lastIndex)) / 2
                        val target = expected.getValue("y").jsonPrimitive.float + expected.getValue("h").jsonPrimitive.float / 2
                        assertEquals(target, middle / density, 2f)
                        // 网页 pre-wrap 计入换行前的空格，Android 的 getLineRight 不计。
                        val advance = result.getBoundingBox(0).width
                        near("w", lines.indices.maxOf { line ->
                            val end = result.getLineEnd(line)
                            result.getLineRight(line) + if (raw[end - 1] == ' ') advance else 0f
                        })
                    } else {
                        // 空输入框的字色属于占位文字，不是没有绘制内容的 EditableText。
                        val placeholder = expected.getValue("text").jsonPrimitive.content
                        onNode(hasText(placeholder) and hasAnyAncestor(hasTestTag(extra)), true)
                            .fetchSemanticsNode().assertStyle(style, colors)
                        assertEquals("", node.config[SemanticsProperties.EditableText].text)
                        near("x", paint.bounds.positionInRoot().x)
                        near("y", paint.bounds.positionInRoot().y)
                        near("w", paint.bounds.size.width.toFloat())
                        near("h", paint.bounds.size.height.toFloat())
                        assertEquals(colors.named(style.getValue("line").jsonPrimitive.content), paint.line)
                        assertEquals(style.getValue("lineWidth").jsonPrimitive.float, paint.lineWidth)
                        assertEquals(style.getValue("radius").jsonPrimitive.float, paint.radius)
                    }
                }
            }) {
                CompositionLocalProvider(LocalOps provides ops) { App(shown, remember { Nav(place) }) {} }
            }
        }
        for (width in widths) for (scale in listOf(1f, 1.3f)) compare(width, scale, false)
        compare(widths[i % 3], if (i % 2 == 0) 1f else 1.3f, true)
    }

    private fun SemanticsNode.assertStyle(style: JsonObject, colors: Colors): TextLayoutResult {
        val out = mutableListOf<TextLayoutResult>()
        config[SemanticsActions.GetTextLayoutResult].action!!.invoke(out)
        val text = out.single().layoutInput.style
        val size = style.getValue("size").jsonPrimitive.float
        assertEquals(with(layoutInfo.density) { (size * fontScale).dp.toSp() }, text.fontSize)
        assertEquals(style.getValue("weight").jsonPrimitive.int, text.fontWeight?.weight)
        assertEquals(colors.named(style.getValue("ink").jsonPrimitive.content), text.color)
        return out.single()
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
}
