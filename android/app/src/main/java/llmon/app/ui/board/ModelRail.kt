package llmon.app.ui.board

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import java.math.BigDecimal
import java.math.MathContext
import kotlin.math.ceil
import llmon.app.core.Instance
import llmon.app.core.Words
import llmon.app.ui.draw.flowLevel
import llmon.app.ui.draw.focusFrame
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

internal fun railWidth(width: Dp, big: Boolean) = when {
    width < 375.dp -> if (big) 78.dp else 72.dp
    width < 410.dp -> if (big) 80.dp else 76.dp
    else -> if (big) 82.dp else 80.dp
}

internal fun railButtonHeight(fs: Float) = maxOf(48f, 2 * ceil(16 * fs) + 14).dp

internal fun flowHeight(count: Int, fs: Float): Dp {
    val line = ceil(16 * fs).dp
    val big = fs > 1.15f
    if (count < 4) return maxOf(if (big) 176.dp else 160.dp, line + (railButtonHeight(fs) + 6.dp) * count)
    val rows = if (count == 4) 2 else 3
    return maxOf(108.dp, line * 2 + 24.dp + (if (big) 24.dp else 20.dp) * rows + 4.dp * (rows - 1))
}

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

internal data class RailPaint(val b0: Color, val b20: Color, val neutral: Color, val selected: Float) {
    fun towards(other: RailPaint, t: Float) = RailPaint(srgbLerp(b0, other.b0, t), srgbLerp(b20, other.b20, t),
        srgbLerp(neutral, other.neutral, t), selected + (other.selected - selected) * t)

    fun stops(wash: Color, p: Float): List<Color> {
        val pressed = srgbMixOver(neutral, wash, wash.alpha)
        return listOf(srgbLerp(b0, pressed, p), srgbLerp(b20, pressed, p))
    }
}

internal val Colors.tint get() = if (this == Colors.dark) .10f else .08f

internal fun Colors.railPaint(lane: Color, chosen: Boolean, dim: Boolean, late: Boolean): RailPaint {
    val n = when { late -> well; dim -> page; else -> surface }
    val b20 = if (chosen) srgbLerp(n, lane, tint) else n
    val b0 = if (!late && !dim && !chosen) srgbLerp(n, lane, .10f) else b20
    return RailPaint(b0, b20, n, if (chosen) 1f else 0f)
}

@Composable
private fun <T> animatePaint(target: T, blend: (T, T, Float) -> T): T {
    val still = rememberCoroutineScope().speedScale == 0f
    val last = remember(LocalColors.current, still) { mutableListOf(target) }
    val from = remember(target, still) { last[0] }
    val q = remember(target, still) { Progress(if (still || from == target) 1f else 0f) }
    LaunchedEffect(q) { q.go(this, 1f, 180) }
    val paint = blend(from, target, q.now)
    SideEffect { last[0] = paint }
    return paint
}

internal fun cornerPath(right: Float, d: Float, fraction: Float): Path {
    val path = Path().apply {
        moveTo(right - 13 * d, 2 * d)
        lineTo(right - 8 * d, 2 * d)
        arcTo(Rect(right - 14 * d, 2 * d, right - 2 * d, 14 * d), -90f, 90f, false)
        lineTo(right - 2 * d, 12 * d)
    }
    if (fraction == 1f) return path
    val measure = PathMeasure().apply { setPath(path, false) }
    return Path().also { measure.getSegment(0f, fraction * measure.length, it, true) }
}

@Composable
internal fun ModelRail(
    running: List<Instance>, focusModelId: String?, height: Dp, late: Boolean,
    onToggleFocus: (String) -> Unit, onOpenPackMenu: (Rect) -> Unit, modifier: Modifier = Modifier,
) {
    val c = LocalColors.current
    val fs = LocalDensity.current.fontScale
    val line = ceil(16 * fs).dp
    val frame = focusFrame(focusModelId) { it }
    val wasCompact = remember { booleanArrayOf(running.size >= 4) }
    val changedShape = remember(running.size) { wasCompact[0] != (running.size >= 4) }
    SideEffect { wasCompact[0] = running.size >= 4 }
    Column(modifier.height(height), horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.height(line).k("model.title"), Alignment.Center) {
            BasicText("模型筛选", style = type(12, 500, c.soft, 16f / 12), softWrap = false)
        }
        Spacer(Modifier.height(6.dp))
        Box(Modifier.fillMaxSize(), Alignment.Center) {
            Swap(running, Modifier.wrapContentHeight(unbounded = true), key = { it.size >= 4 }, immediate = !changedShape) { list ->
                if (list.size >= 4) {
                    ModelPack(list, focusModelId, late, onOpenPackMenu)
                } else BoxWithConstraints(Modifier.fillMaxWidth()) {
                    val measurer = rememberTextMeasurer()
                    val available = with(LocalDensity.current) { (maxWidth - 15.dp).roundToPx() }
                    val style = type(12, 600, leading = 16f / 12)
                    val names = remember(list.map { it.id to it.name }, style, available) {
                        val short = list.associate { it.id to measurer.shortName(it.name, style, available) }
                        val ids = short.keys.sorted()
                        list.associate { inst ->
                            val text = short.getValue(inst.id)
                            val name = if (short.values.count { it == text } == 1) text else
                                measurer.shortName(inst.name, style, available, "·${ids.indexOf(inst.id) + 1}")
                            inst.id to name
                        }
                    }
                    Rows(list, key = { it.id }) { index, inst ->
                        val chosen = inst.id == focusModelId
                        val dim = focusModelId != null && !chosen
                        val lane = c.lanes[inst.color - 1]
                        val paint = animatePaint(c.railPaint(lane, chosen, dim, late), RailPaint::towards)
                        val angle = if (inst.id == frame.item) frame.amount else 0f
                        val press = rememberPressProgress(survivesClick = true, targetKey = inst.id)
                        val title = style.copy(color = if (dim || late) c.soft else c.ink)
                        val sub = type(11.5f, 450, c.soft, 16f / 11.5f)
                        val rate = inst.rate(false)
                        val value = inst.generation
                        val text = if (value != null && value.isFinite() && measurer.measure(rate, sub).size.width > available) {
                            val millions = value >= 1e6
                            val n = BigDecimal.valueOf(value / if (millions) 1e6 else 1e3).round(MathContext(3))
                            n.stripTrailingZeros().toPlainString() + if (millions) "M/s" else "K/s"
                        } else rate
                        Box(Modifier.padding(top = if (index == 0) 0.dp else 6.dp)) {
                            Column(Modifier.fillMaxWidth().height(railButtonHeight(fs))
                                .semantics { selected = chosen; contentDescription = "${inst.name}，${inst.rate(true)}，点按聚焦" }
                                .pressFeedback(press) { onToggleFocus(inst.id) }.k("model.$index")
                                .drawBehind {
                                    val p = press.value
                                    val edge = srgbLerp(srgbLerp(c.controlLine, c.controlHover, p), lane, paint.selected)
                                    val stroke = (1 + paint.selected).dp.toPx()
                                    val r = 8.dp.toPx()
                                    val fill = Brush.horizontalGradient(paint.stops(c.wash, p), 0f, 20.dp.toPx())
                                    drawRoundRect(fill, cornerRadius = CornerRadius(r))
                                    drawRoundRect(edge, Offset(stroke / 2, stroke / 2), Size(size.width - stroke, size.height - stroke),
                                        CornerRadius(r - stroke / 2), style = Stroke(stroke))
                                    drawRoundRect(lane, Offset(4.dp.toPx(), r), Size(3.dp.toPx(), size.height - 2 * r), CornerRadius(1.5.dp.toPx()))
                                    if (angle > 0) drawPath(cornerPath(size.width, density, angle), lane,
                                        style = Stroke(4.dp.toPx(), cap = StrokeCap.Round))
                                }.padding(start = 10.dp, end = 5.dp), Arrangement.spacedBy(2.dp, Alignment.CenterVertically)) {
                                BasicText(names[inst.id] ?: inst.name, Modifier.height(line).k("model.$index.name"), style = title, softWrap = false)
                                BasicText(text, Modifier.height(line).k("model.$index.gen"), style = sub, softWrap = false)
                            }
                        }
                    }
                }
            }
        }
    }
}

internal fun packPreview(running: List<Instance>, focus: Instance?): List<Instance> {
    if (running.size <= 6) return running
    val first = running.take(5)
    return if (focus == null || first.any { it.id == focus.id }) first else first.take(4) + focus
}

@Composable
private fun ModelPack(running: List<Instance>, focusId: String?, late: Boolean, onOpen: (Rect) -> Unit) {
    val c = LocalColors.current
    val fs = LocalDensity.current.fontScale
    val shape = RoundedCornerShape(10.dp)
    val press = rememberPressProgress(survivesClick = false, targetKey = running.map { it.id })
    val focus = running.find { it.id == focusId }
    val frame = focusFrame(focus) { it.id }
    val shown = packPreview(running, frame.item)
    val edge = animatePaint(focus?.let { c.lanes[it.color - 1] } ?: c.controlLine, ::srgbLerp)
    val fifth = packPreview(running, focus).getOrNull(4)
    val q = flowLevel(focus != null)
    val base = srgbLerp(c.surface, c.well, flowLevel(late))
    var bounds by remember { mutableStateOf(Rect.Zero) }
    Column(Modifier.fillMaxWidth().trackBounds { bounds = it }
        .semantics { contentDescription = "正在运行的 ${running.size} 个模型，点按筛选" }
        .pressFeedback(press) { onOpen(bounds) }.k("model.pack")
        .background(srgbMixOver(base, c.wash, c.wash.alpha * press.value), shape)
        .border((1 + q).dp, srgbLerp(edge, c.controlHover, press.value * (1 - q)), shape)
        .padding(6.dp), Arrangement.spacedBy(6.dp)) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            repeat(if (running.size == 4) 2 else 3) { row ->
                Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(4.dp)) {
                    repeat(2) { col ->
                        val i = row * 2 + col
                        val inst = shown.getOrNull(i)
                        val tile = Modifier.weight(1f).height(if (fs > 1.15f) 24.dp else 20.dp)
                        if (inst == null && running.size <= 6) Spacer(tile) else {
                            val color = if (i == 4 && fifth != null) animatePaint(c.lanes[fifth.color - 1], ::srgbLerp)
                                else inst?.let { c.lanes[it.color - 1] } ?: c.badgeNeutralBg
                            Box(tile.background(color, RoundedCornerShape(4.dp)).k("model.pack.tile.$i"), Alignment.Center) {
                                if (inst == null) BasicText("+${running.size - 5}", style = type(11, 600, leading = 14f / 11), softWrap = false)
                                else if (inst.id == frame.item?.id) Box(Modifier.alpha(frame.amount).k("model.pack.check.$i")) {
                                    Icon(Glyph.CHECK, 16.dp, c.onAccent)
                                }
                            }
                        }
                    }
                }
            }
        }
        Row(Modifier.fillMaxWidth().height(ceil(16 * fs).dp), Arrangement.spacedBy(2.dp, Alignment.CenterHorizontally), Alignment.CenterVertically) {
            BasicText("${running.size} 个", Modifier.k("model.pack.count"), style = type(12, 600, leading = 16f / 12), softWrap = false)
            Icon(Glyph.MENU_DOWN, 16.dp, c.ink)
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
    val big = LocalDensity.current.fontScale > 1.15f
    val end = LocalConfiguration.current.screenHeightDp.dp - insets.bottom - 12.dp
    val maxHeight = minOf(366.dp, end - insets.top - 12.dp)
    val top = with(LocalDensity.current) { anchorBottomPx.toDp() + 6.dp }.coerceIn(insets.top + 12.dp, end - maxHeight)
    AnimatedPopMenu(open, onDismiss, Modifier.padding(top = top).heightIn(max = maxHeight).k("menu"), machines = true) {
        BasicText("运行中模型", Modifier.heightIn(min = 40.dp).padding(8.dp), style = type(15, 600))
        if (focusModelId != null) MenuItem({ onSelectFocus(null) }, Modifier.heightIn(min = 48.dp).k("menu.all")) {
            BasicText("显示全部模型", style = type(15, 600))
        }
        running.forEachIndexed { index, inst -> key(inst.id) {
            val lane = c.lanes[inst.color - 1]
            val active = focusModelId == inst.id
            val vram = inst.vramBytes?.let(Words::gib) ?: "不可用"
            val press = rememberPressProgress(survivesClick = false, targetKey = inst.id)
            val detail = rememberPressProgress(survivesClick = false, targetKey = inst.id)
            val base = c.surfaceElevated
            val tint = if (active) srgbLerp(base, lane, c.tint) else base
            val shape = RoundedCornerShape(6.dp)
            Row(Modifier.fillMaxWidth().edgeLine(c.line), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                Row(Modifier.weight(1f).heightIn(min = 68.dp).semantics { selected = active }
                    .pressFeedback(press) { onSelectFocus(if (active) null else inst.id) }.k("menu.$index")
                    .background(srgbLerp(tint, srgbMixOver(base, c.wash, c.wash.alpha), press.value), shape).padding(6.dp),
                    Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                    Box(Modifier.size(14.dp).background(lane, RoundedCornerShape(4.dp)))
                    Column(Modifier.weight(1f)) {
                        BasicText(inst.name.wrappable(), Modifier.k("menu.$index.name"), style = type(15, 600, leading = 22f / 15))
                        BasicText("${inst.rate(true)} · 显存占用 $vram", Modifier.k("menu.$index.text"), style = type(13, 450, c.soft, 20f / 13))
                    }
                    if (active) Icon(Glyph.CHECK, 16.dp, lane) else Spacer(Modifier.size(16.dp))
                }
                Spacer(Modifier.size(1.dp, 28.dp).background(c.frame))
                Row(Modifier.size(if (big) 72.dp else 64.dp, 44.dp)
                    .semantics { contentDescription = "打开 ${inst.name} 详情" }
                    .pressFeedback(detail) { onOpenDetail(inst.id) }.k("menu.$index.open")
                    .background(srgbMixOver(c.surface, c.wash, c.wash.alpha * detail.value), shape)
                    .border(1.dp, srgbLerp(c.controlLine, c.controlHover, detail.value), shape),
                    Arrangement.Center, Alignment.CenterVertically) {
                    BasicText("详情", style = type(13, 600))
                    Icon(Glyph.RIGHT, 16.dp, c.ink)
                }
            }
        } }
    }
}
