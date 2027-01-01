package llmon.app.ui.board

import androidx.compose.animation.core.LinearEasing
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import java.math.BigDecimal
import java.math.MathContext
import kotlin.math.ceil
import llmon.app.core.Instance
import llmon.app.core.Words
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

internal fun railWidth(big: Boolean) = if (big) 104.dp else 92.dp
private fun railButtonHeight(fs: Float) = if (fs > 1.15f) 58.dp else 48.dp
internal fun flowHeight(fs: Float) = ceil(18 * fs).dp + 18.dp + railButtonHeight(fs) * 3

internal fun TextMeasurer.shortName(name: String, style: TextStyle, limit: Int, suffix: String = ""): String {
    fun fits(s: String) = measure(s, style, softWrap = false).size.width <= limit
    if (fits(name + suffix)) return name + suffix
    val count = name.codePointCount(0, name.length)
    var low = 0
    var high = count
    fun candidate(n: Int): String {
        val head = name.offsetByCodePoints(0, n / 2)
        val tail = name.offsetByCodePoints(name.length, n / 2 - n)
        return name.substring(0, head) + "…" + name.substring(tail) + suffix
    }
    while (low + 1 < high) {
        val mid = (low + high) / 2
        if (fits(candidate(mid))) low = mid else high = mid
    }
    return candidate(low)
}

private fun Instance.rate(full: Boolean): String = when {
    generation == null || !generation.isFinite() -> "不可用"
    generation == 0.0 && prompt == 0.0 && processing == 0 && queued == 0 -> "空闲"
    else -> Words.tokens(generation) + if (full) " tok/s" else "/s"
}

internal const val RailTint = .14f

internal fun Colors.railStops(lane: Color, amount: Float, press: Float): List<Color> {
    val start = srgbLerp(surfaceElevated, lane, RailTint)
    return listOf(start, srgbLerp(surfaceElevated, start, amount)).map { srgbLerp(it, ink, .07f * press) }
}

internal fun checkPath(d: Float, fraction: Float): Path {
    val path = Path().apply {
        moveTo(3 * d, 8.6f * d)
        lineTo(6.2f * d, 11.8f * d)
        lineTo(13 * d, 4.6f * d)
    }
    if (fraction == 1f) return path
    val measure = PathMeasure().apply { setPath(path, false) }
    return Path().also { measure.getSegment(0f, fraction * measure.length, it, true) }
}

@Composable
private fun RailMark(colors: List<Color>, lane: Color, progress: Progress, tag: String) {
    Spacer(Modifier.size(14.dp, 22.dp).k("$tag.mark").drawWithCache {
        val paths = colors.indices.map { i ->
            Path().apply {
                val y = (15 + i * 3) * density
                val end = (4 + i * 3) * density
                moveTo(density, y)
                cubicTo(5 * density, y, 6 * density, end, 11 * density, end)
            }
        }
        val arc = Stroke(1.2f * density, cap = StrokeCap.Round)
        val tick = Stroke(2.2f * density * .875f, cap = StrokeCap.Round, join = StrokeJoin.Round)
        onDrawBehind {
            val q = progress.now
            if (q < .4f) paths.forEachIndexed { i, path -> drawPath(path, colors[i], 1f - q / .4f, style = arc) }
            else {
                translate(top = 4.dp.toPx()) { drawPath(checkPath(density * .875f, (q - .4f) / .6f), lane, style = tick) }
            }
        }
    })
}

@Composable
internal fun ModelRail(
    running: List<Instance>, focusModelId: String?, late: Boolean,
    onToggleFocus: (String) -> Unit, onOpenMenu: (Rect) -> Unit,
) {
    val c = LocalColors.current
    val density = LocalDensity.current
    val fs = density.fontScale
    val width = railWidth(fs > 1.15f)
    val style = lineType(12, 16, 600)
    val measurer = rememberTextMeasurer()
    val available = with(density) { (width - 32.dp).roundToPx() }
    val names = remember(running.map { it.id to it.name }, style, available) {
        val short = running.map { measurer.shortName(it.name, style, available) }
        running.mapIndexed { i, inst ->
            if (short.indexOf(short[i]) == short.lastIndexOf(short[i])) short[i]
            else measurer.shortName(inst.name, style, available, "·${i + 1}")
        }
    }
    val rest = running.drop(2).takeIf { it.size > 1 }.orEmpty()
    Column(Modifier.width(width).height(flowHeight(fs))) {
        BasicText("模型筛选", Modifier.padding(start = 2.dp, bottom = 6.dp).k("model.title"), style = lineType(12, 18, 500, c.soft))
        // 第三格不因菜单出现而重建，正在看的实例仍用同一个勾。
        Rows(running.take(3), key = { it.id }) { i, item ->
            val menu = i == 2 && rest.isNotEmpty()
            val inst = if (menu) rest.find { it.id == focusModelId } else item
            val chosen = inst != null && inst.id == focusModelId
            val lane = if (inst != null) c.lanes[inst.color - 1] else c.accent
            val dim = late || focusModelId != null && !chosen
            val tag = if (menu) "model.rest" else "model.$i"
            val color = when { dim -> c.soft; inst == null -> c.accent; else -> c.ink }
            val press = rememberPressProgress(survivesClick = !menu, targetKey = if (menu) rest.map { it.id } else item.id)
            var bounds by remember { mutableStateOf(Rect.Zero) }
            val still = rememberCoroutineScope().speedScale == 0f
            val goal = if (chosen) 1f else 0f
            val q = remember(still, if (still) chosen else null) { Progress(goal) }
            LaunchedEffect(chosen, q) { q.go(this, goal, 180, LinearEasing) }
            val moving by remember(press, q, goal) { derivedStateOf { q.now != goal || press.value > 0f } }
            val shape = RoundedCornerShape(12.dp)
            val base = srgbLerp(c.page, c.accent, .13f)
            val last = remember { arrayOf(lane) }
            if (inst != null) SideEffect { last[0] = lane }
            val face = when {
                moving -> Modifier.drawBehind {
                    val amount = FLOW.transform(q.now)
                    val r = 12.dp.toPx()
                    val stops = c.railStops(last[0], amount, press.value)
                    val fill = if (inst == null) stops.map { srgbLerp(srgbLerp(base, c.ink, .07f * press.value), it, amount) } else stops
                    drawRoundRect(Brush.horizontalGradient(fill), cornerRadius = CornerRadius(r))
                    if (amount > 0f) {
                        val d = amount * this.density
                        drawRoundRect(last[0], Offset(d, d), Size(size.width - 2*d, size.height - 2*d),
                            CornerRadius(r - d), style = Stroke(2*d))
                    }
                }
                inst == null -> Modifier.background(base, shape)
                else -> Modifier.background(Brush.horizontalGradient(c.railStops(lane, goal, 0f)), shape)
                    .then(if (chosen) Modifier.border(2.dp, lane, shape) else Modifier)
            }
            Box(Modifier.padding(top = if (i == 0) 0.dp else 6.dp).fillMaxWidth().height(railButtonHeight(fs))
                .trackBounds { bounds = it }.semantics {
                    selected = chosen
                    contentDescription = when {
                        inst == null -> "其余 ${rest.size} 个运行中的实例"
                        menu -> "正在只看 ${inst.name}，点按换一个"
                        else -> "只看 ${inst.name}，现在 ${inst.rate(true)}"
                    }
                }.pressFeedback(press) { if (menu) onOpenMenu(bounds) else onToggleFocus(item.id) }
                .k(tag).then(face).padding(start = 8.dp), Alignment.CenterStart) {
                RailMark(if (inst == null) List(3) { c.lanes[rest[it % rest.size].color - 1] } else List(3) { lane },
                    if (inst == null) last[0] else lane, q, tag)
                Column(Modifier.padding(start = 18.dp)) {
                    if (inst == null) {
                        val count = "其余 ${rest.size} 个"
                        val tight = measurer.measure(count, style).size.width + with(density) { 9.dp.roundToPx() } > available
                        Box(Modifier.fillMaxWidth().k("$tag.count"), Alignment.CenterStart) {
                            BasicText(count, style = style.copy(color = color), softWrap = false)
                            Box(if (tight) Modifier.align(Alignment.BottomCenter).offset(y = 12.dp)
                                else Modifier.align(Alignment.CenterEnd).padding(end = 1.dp)) {
                                Icon(Glyph.MENU_DOWN, 12.dp, color)
                            }
                        }
                    } else {
                        BasicText(names.getOrNull(running.indexOf(inst)) ?: inst.name, Modifier.k("$tag.name"),
                            style = style.copy(color = color), softWrap = false)
                        val sub = lineType(12, 16, color = c.soft)
                        val rate = inst.rate(false)
                        val value = inst.generation
                        val text = if (value != null && value.isFinite() && measurer.measure(rate, sub).size.width > available - with(density) { 2.dp.roundToPx() }) {
                            val millions = value >= 1e6
                            val n = BigDecimal.valueOf(value / if (millions) 1e6 else 1e3).round(MathContext(3))
                            n.stripTrailingZeros().toPlainString() + if (millions) "M/s" else "K/s"
                        } else rate
                        Row(Modifier.fillMaxWidth().padding(end = 4.dp), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                            BasicText(text, Modifier.k("$tag.gen"), style = sub, softWrap = false)
                            if (menu) Icon(Glyph.MENU_DOWN, 12.dp, color)
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun RunningModelsMenu(
    open: Boolean, running: List<Instance>, focusModelId: String?, anchorBottomPx: Float,
    onDismiss: () -> Unit, onSelectFocus: (String?) -> Unit, onOpenDetail: (String) -> Unit,
) {
    val c = LocalColors.current
    val insets = LocalInsets.current
    val end = LocalConfiguration.current.screenHeightDp.dp - insets.bottom - 12.dp
    val maxHeight = minOf(366.dp, end - insets.top - 12.dp)
    val top = with(LocalDensity.current) { anchorBottomPx.toDp() + 6.dp }.coerceIn(insets.top + 12.dp, end - maxHeight)
    AnimatedPopMenu(open, onDismiss, Modifier.padding(top = top).heightIn(max = maxHeight).k("menu"), machines = true) {
        if (focusModelId != null) MenuItem({ onSelectFocus(null) }, Modifier.k("menu.all")) {
            BasicText("看全部模型", style = lineType(15, 22, 500))
        }
        running.drop(2).forEachIndexed { index, inst -> key(inst.id) {
            val lane = c.lanes[inst.color - 1]
            val active = focusModelId == inst.id
            val vram = inst.vramBytes?.let(Words::gib) ?: "不可用"
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                MenuItem({ onSelectFocus(if (active) null else inst.id) }, Modifier.weight(1f).k("menu.$index"), active) {
                    Box(Modifier.size(4.dp, 24.dp).background(lane, RoundedCornerShape(2.dp)))
                    Column(Modifier.weight(1f)) {
                        BasicText(inst.name.wrappable(), Modifier.k("menu.$index.name"), style = lineType(15, 22, 500))
                        BasicText("${inst.rate(true)} · 显存占用 $vram", Modifier.k("menu.$index.text"), style = lineType(13, 20, color = c.soft))
                    }
                    if (active) Icon(Glyph.CHECK, 16.dp, c.accent)
                }
                Pill("详情", onClick = { onOpenDetail(inst.id) }, modifier = Modifier.k("menu.$index.open")
                    .semantics { contentDescription = "打开 ${inst.name} 详情" })
            }
        } }
    }
}
