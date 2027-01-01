package llmon.app

import android.content.res.Configuration
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.LinearGradient
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.LayoutInfo
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.InspectableValue
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.isDebugInspectorInfoEnabled
import androidx.compose.ui.semantics.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.util.TimeZone
import kotlin.math.abs
import kotlin.math.nextUp
import kotlin.math.roundToInt
import kotlinx.serialization.json.*
import llmon.app.ui.parts.ControlFace
import llmon.app.ui.theme.*

internal fun resource(path: String) = Baseline::class.java.getResource("/baseline/$path.json")!!.readText()
internal val index = Json.parseToJsonElement(resource("index")).jsonObject
private fun JsonObject.str(key: String) = get(key)?.jsonPrimitive?.content
private fun JsonObject.num(key: String) = getValue(key).jsonPrimitive.float
internal fun css(value: String): Color {
    val v = value.substringAfter('(').substringBefore(')').split(", ")
    return Color(v[0].toInt(), v[1].toInt(), v[2].toInt(), ((v.getOrNull(3)?.toFloat() ?: 1f) * 255).roundToInt())
}

internal fun matchesColor(token: String?, actual: Color?, colors: Colors): Boolean {
    if (token == null || actual == null) return token == null && actual == null
    if (!token.startsWith("rgb")) return colors.named(token) == actual
    val expected = css(if (colors === Colors.dark) token.substringAfter('|') else token.substringBefore('|')).toArgb()
    val measured = actual.toArgb()
    return (0..24 step 8).all { shift -> abs((expected shr shift and 255) - (measured shr shift and 255)) <= 1 }
}

object Baseline {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val clock = Clock.fixed(Instant.ofEpochMilli(index.getValue("now").jsonPrimitive.long), zone)
    private val still = object : MotionDurationScale { override val scaleFactor = 0f }

    @OptIn(ExperimentalTestApi::class)
    fun check(scene: String, width: Int, fontScale: Float, dark: Boolean = false,
              only: List<String>? = null, skip: List<String> = emptyList(),
              // 系统等宽字体在电脑和手机上字宽不同：这一个只比文字、样式和起点，它下面的内容减去多出或少掉的行高再比。
              mono: String? = null, prepare: (SemanticsNodeInteractionsProvider.() -> Unit)? = null,
              content: @Composable () -> Unit): Float {
        val data = Json.parseToJsonElement(resource("scenes/$scene")).jsonObject
        val layout = "${width}x${fontScale.toString().removeSuffix(".0")}"
        val expected = data.getValue(layout).jsonObject
        val style = data.getValue("style").jsonObject
        val otherScale = data.getValue("${width}x" + if (fontScale == 1f) "1.3" else "1").jsonObject
        val diff = Diff("$scene $layout", if (dark) Colors.dark else Colors.light, fontScale, otherScale)
        fun include(name: String) = (only == null || only.any { name.startsWith(it) }) && skip.none { name.startsWith(it) }
        val originalZone = TimeZone.getDefault()
        val inspect = isDebugInspectorInfoEnabled
        try {
            TimeZone.setDefault(TimeZone.getTimeZone(zone))
            isDebugInspectorInfoEnabled = true
            runAndroidComposeUiTest<MainActivity>(effectContext = still) {
                runOnUiThread {
                    activity!!.setContent {
                        val config = Configuration(LocalConfiguration.current).also {
                            it.screenWidthDp = width
                            it.screenHeightDp = 844
                            it.fontScale = fontScale
                        }
                        // 每行高度会向上取整到像素，密度高一点，长列表才不会把取整的误差越积越多。
                        // 稍大于 32 是因为反算 sp 的浮点尾差会让字宽少截掉 1px。
                        CompositionLocalProvider(LocalConfiguration provides config,
                            LocalDensity provides Density(32f.nextUp(), fontScale)) {
                            LlmonTheme(dark) {
                                CompositionLocalProvider(LocalClock provides clock,
                                    LocalInsets provides Insets(index.num("top").dp, index.num("bottom").dp)) {
                                    Box(Modifier.wrapContentSize(Alignment.TopStart, unbounded = true)
                                        .requiredSize(width.dp, 844.dp)) { content() }
                                }
                            }
                        }
                    }
                }
                prepare?.invoke(this)
                val tag = SemanticsProperties.TestTag
                val nodes = onAllNodes(SemanticsMatcher.keyIsDefined(tag), useUnmergedTree = true).fetchSemanticsNodes()
                runOnIdle {
                    val actual = nodes.groupBy { it.config[tag] }
                    mono?.let { diff.shiftBelow(expected.getValue(it).jsonObject, actual.getValue(it).single()) }
                    for (name in (expected.keys + actual.keys).filter(::include)) {
                        val matches = actual[name].orEmpty()
                        val box = expected[name]?.jsonObject
                        diff.name = name
                        diff.equal("数量", if (box == null) 0 else 1, matches.size)
                        if (box != null && matches.isNotEmpty()) diff.compare(box,
                            box["style"]?.jsonObject ?: style.getValue(name).jsonObject, matches.first(), name == mono)
                    }
                }
            }
        } finally {
            TimeZone.setDefault(originalZone)
            isDebugInspectorInfoEnabled = inspect
        }
        if (diff.errors.isNotEmpty()) throw AssertionError(diff.errors.joinToString("\n"))
        return diff.maxWidthError
    }
}

// 测试读实际绘制用的修饰符，不要求画面再填一套样式数据。
internal class Paint(private val layout: LayoutInfo) {
    constructor(node: SemanticsNode) : this(node.layoutInfo)

    var fill: Color? = null
    var fillEnd: Color? = null
    var line: Color? = null
    var lineWidth: Float? = null
    var radius: Float? = null
    var circle = false
    var fade = 1f
    var bounds = layout.coordinates

    // 图标的可见框没有独立语义，LayoutInfo 公开接口只提供父布局。
    fun face(): Paint {
        val children = layout.javaClass.getMethod("getChildrenInfo").invoke(layout) as List<*>
        return Paint(children.single() as LayoutInfo)
    }

    init {
        var tagged = false
        for (m in layout.getModifierInfo()) {
            val face = m.modifier as? ControlFace
            if (face != null) {
                if (!tagged) bounds = m.coordinates
                fill = face.fill().takeIf { it.alpha > 0f }
                line = face.line?.invoke()
                if (line != null) lineWidth = face.width().value
                circle = face.shape == CircleShape
                radius = if (circle) 50f else (face.shape.topStart.toPx(Size.Zero, layout.density) / layout.density.density).takeIf { it > 0f }
                continue
            }
            val info = m.modifier as? InspectableValue ?: continue
            val key = info.nameFallback
            if (key == "testTag") { bounds = m.coordinates; tagged = true }
            if (key !in listOf("background", "border", "graphicsLayer", "alpha", "clip")) continue
            val props = info.inspectableElements.associate { it.name to it.value }
            val color = props["color"] as? Color ?: info.valueOverride as? Color
            when (key) {
                "background" -> {
                    if (!tagged) bounds = m.coordinates
                    // 悬浮栏标签的按压层在松手时完全透明，没有可见圆角。
                    if (color?.alpha == 0f) continue
                    val gradient = (props["brush"] ?: info.valueOverride) as? LinearGradient
                    if (gradient == null) fill = color else {
                        // Compose 的渐变色标只提供模块内 getter，取实际画笔的首尾色。
                        val stops = gradient.javaClass.methods.first { it.name.startsWith("getColors") }.invoke(gradient) as List<*>
                        fill = stops.first() as Color
                        fillEnd = stops.last() as Color
                    }
                }
                "border" -> {
                    line = color
                    lineWidth = (props["width"] as? Dp)?.value
                }
                "graphicsLayer", "alpha" -> fade *= props["alpha"] as? Float ?: info.valueOverride as? Float ?: 1f
            }
            val shape = props["shape"] as? RoundedCornerShape ?: continue
            val density = layout.density
            circle = shape == CircleShape
            radius = if (circle) 50f else shape.topStart.toPx(Size.Zero, density) / density.density
        }
    }
}

private fun SemanticsNode.texts(): List<Pair<SemanticsNode, TextLayoutResult>> {
    val result = mutableListOf<TextLayoutResult>()
    config.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(result)
    if (result.isNotEmpty()) return result.map { this to it }
    return children.filterNot { SemanticsProperties.TestTag in it.config }.flatMap { it.texts() }
}

private fun List<String>.unwrap(mono: Boolean) = if (mono) listOf(joinToString("").replace(" ", "")) else this

private class Diff(val scene: String, val colors: Colors, val scale: Float, val otherScale: JsonObject) {
    val errors = mutableListOf<String>()
    var name = ""
    var maxWidthError = 0f
    private var monoTop = Float.POSITIVE_INFINITY
    private var monoShift = 0f

    fun shiftBelow(box: JsonObject, node: SemanticsNode) {
        val text = node.texts().single().second
        monoTop = box.num("y")
        monoShift = (text.lineCount - box.getValue("lines").jsonArray.size) * text.size.height / text.lineCount / node.layoutInfo.density.density
    }

    fun equal(key: String, expected: Any?, actual: Any?) {
        if (expected != actual) errors += "$scene $name $key 应为 $expected，实际 $actual"
    }

    private fun near(key: String, expected: Float, actual: Float, limit: Float = 2f) {
        val delta = abs(expected - actual)
        if (key == "文字宽度") maxWidthError = maxOf(maxWidthError, delta)
        if (delta > limit) errors += "$scene $name $key 应为 $expected，实际 %.3f，差 %.3f".format(java.util.Locale.ROOT, actual, delta)
    }

    private fun color(key: String, token: String?, actual: Color?) {
        if (!matchesColor(token, actual, colors)) {
            val actualName = index.getValue("theme").jsonObject.keys.firstOrNull { colors.named(it) == actual }
            equal(key, token, actualName ?: actual)
        }
    }

    fun compare(box: JsonObject, style: JsonObject, node: SemanticsNode, mono: Boolean) {
        val paint = Paint(node)
        val density = node.layoutInfo.density
        val d = density.density
        var dx = 0f
        var dy = 0f
        // 坐标用未裁剪的布局位置。悬浮栏和菜单不随页面滚动。
        if (box.str("over") != "true") for (p in generateSequence(node.parent) { it.parent }) {
            dx += p.config.getOrNull(SemanticsProperties.HorizontalScrollAxisRange)?.value?.invoke() ?: 0f
            dy += p.config.getOrNull(SemanticsProperties.VerticalScrollAxisRange)?.value?.invoke() ?: 0f
        }
        if (monoShift != 0f && box.str("over") != "true" && box.num("y") > monoTop) dy -= monoShift * d
        if (box.str("kind") != "text") {
            val pos = paint.bounds.positionInRoot()
            near("x", box.num("x"), (pos.x + dx) / d)
            near("y", box.num("y"), (pos.y + dy) / d)
            near("w", box.num("w"), paint.bounds.size.width / d)
            near("h", box.num("h"), paint.bounds.size.height / d)
            fun frame(label: String, css: JsonObject, actual: Paint) {
                color("${label}line", css.str("line"), actual.line)
                if ("fillEnd" in css) color("${label}fillEnd", css.str("fillEnd"), actual.fillEnd)
                if ("lineWidth" in css) equal("${label}lineWidth", css.num("lineWidth"), actual.lineWidth)
                val radius = css.str("radius")?.toFloat()
                val expected = when {
                    radius == 99f && actual.circle -> 50f
                    // 样式稿用未取整的行高算半径，悬浮栏本身按整像素量高。
                    name == "dock" && radius != null && (radius * 2).roundToInt().toFloat() == box.num("h") -> box.num("h") / 2
                    else -> radius
                }
                equal("${label}radius", expected, actual.radius)
            }
            frame("", style, paint)
            box["face"]?.jsonObject?.let { face ->
                val inner = paint.face()
                val offset = inner.bounds.positionInRoot() - pos
                val (x, y, w, h) = face.getValue("rect").jsonArray.map { it.jsonPrimitive.float }
                near("可见框 x", x, offset.x / d)
                near("可见框 y", y, offset.y / d)
                near("可见框 w", w, inner.bounds.size.width / d)
                near("可见框 h", h, inner.bounds.size.height / d)
                color("可见框 fill", face.str("fill"), inner.fill)
                frame("可见框 ", face, inner)
            }
        }
        // IconPill 在文字和图标的共同父行画底色，文字本身仍须透明。
        if (name == "up.text") {
            color("fill", style.str("fill"), Paint(node.layoutInfo.parentInfo!!).fill)
            color("文字底色", null, paint.fill)
        } else color("fill", style.str("fill"), paint.fill)
        near("fade", style.str("fade")?.toFloat() ?: 1f, paint.fade, .02f)
        if (box.str("kind") == "box") return
        val parts = node.texts()
        val font = parts.firstOrNull()?.second?.layoutInput?.style
        if ("size" in style) {
            val expected = style.num("size")
            equal("字号", with(density) { (expected * scale).dp.toSp() }, font?.fontSize)
            equal("字重", style.num("weight").toInt(), font?.fontWeight?.weight)
            color("ink", style.str("ink"), font?.color)
        }
        if ("text" in box) {
            val value = node.config.getOrNull(SemanticsProperties.EditableText)?.text.orEmpty()
            equal("text", box.str("text"), value.ifEmpty {
                node.children.flatMap { it.texts() }.firstOrNull()?.second?.layoutInput?.text?.text.orEmpty()
            })
        }
        if ("lines" !in box) {
            if (box.str("kind") == "text") equal("lines", "", parts.joinToString("") { it.second.layoutInput.text.text })
            return
        }
        val lines = mutableListOf<String>()
        var lastBaseline = Float.NEGATIVE_INFINITY
        var left = Float.POSITIVE_INFINITY
        var right = Float.NEGATIVE_INFINITY
        var top = Float.POSITIVE_INFINITY
        var bottom = Float.NEGATIVE_INFINITY
        for ((child, t) in parts) {
            val origin = child.layoutInfo.coordinates.positionInRoot()
            val align = t.layoutInput.style.textAlign
            val extra = t.multiParagraph.width - t.size.width
            val inset = when (align) { TextAlign.Center -> extra / 2; TextAlign.End, TextAlign.Right -> extra; else -> 0f }
            for (i in 0 until t.lineCount) {
                // 同一基线上的数字和单位可以是两个独立排版的文本。
                val baseline = origin.y + t.getLineBaseline(i)
                val segment = t.layoutInput.text.text.substring(t.getLineStart(i), t.getLineEnd(i, visibleEnd = true))
                if (baseline == lastBaseline) lines[lines.lastIndex] += segment else lines += segment
                lastBaseline = baseline
                left = minOf(left, origin.x + t.getLineLeft(i) - inset)
                right = maxOf(right, origin.x + t.getLineRight(i) - inset)
                top = minOf(top, origin.y + t.getLineTop(i))
                bottom = maxOf(bottom, origin.y + t.getLineBottom(i))
            }
        }
        // 导出时去掉了每行首尾的空白。
        equal("lines", box.getValue("lines").jsonArray.map { it.jsonPrimitive.content.trim() }.unwrap(mono), lines.map { it.replace("\u200B", "").trim() }.unwrap(mono))
        if (lines.isEmpty()) return
        val (x, y, w, h) = box["tx"]?.jsonArray?.map { it.jsonPrimitive.float } ?: listOf("x", "y", "w", "h").map(box::num)
        // 整块靠右放的短文本不一定设置了 textAlign。字号换了但右边缘没动，也按右边算。
        val other = otherScale[name]?.jsonObject
        val anchored = box.str("kind") == "text" && other != null && "w" in other && other.num("x") != x &&
            (10 * (x + w)).roundToInt() == (10 * (other.num("x") + other.num("w"))).roundToInt()
        if (anchored || font?.textAlign in listOf(TextAlign.End, TextAlign.Right)) near("文字右边", x + w, (right + dx) / d)
        else near("文字左边", x, (left + dx) / d)
        if (mono) {
            val line = 12.5f * 1.6f * scale
            return near("首行纵向中心", y + (h - (box.getValue("lines").jsonArray.size - 1) * line) / 2, (top + dy) / d + line / 2)
        }
        near("文字宽度", w, (right - left) / d)
        near("文字纵向中心", y + h / 2, ((top + bottom) / 2 + dy) / d)
    }
}
