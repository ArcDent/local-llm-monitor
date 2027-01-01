package llmon.app.ui.board

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import llmon.app.core.*
import llmon.app.ui.Action
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

// 只比较已发布的快照。请求中和失败回退都不应把旧图移出。
@Composable
internal fun rangeDirection(range: MetricRange): Int {
    val previous = remember { arrayOf(range) }
    val direction = range.ordinal.compareTo(previous[0].ordinal)
    SideEffect { previous[0] = range }
    return direction
}

private data class FocusSlot(val instance: Instance?, val below: Boolean, val shift: Int)

@Composable
internal fun RangeSection(machine: Machine, preference: MetricRange, send: (Action) -> Unit,
                          focus: Instance? = null, clear: (() -> Unit)? = null) {
    val c = LocalColors.current
    val late = machine.isOffline()
    val selected = if (late || machine.historyError.isNotEmpty()) machine.cachedRange
        else machine.pendingRange ?: machine.cachedRange ?: preference
    Column(Modifier.fillMaxWidth().padding(top = 12.dp)) {
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            RangeBar(selected, late) { send(Action.SetMetricRange(it)) }
            if (clear != null) {
                val measure = rememberTextMeasurer()
                val style = lineType(13, 18, 600)
                val width = with(LocalDensity.current) { (maxWidth - (60 + 26 * fontScale).dp).roundToPx() }
                val below = focus != null && measure.measure(focus.name, style, softWrap = false).size.width >
                    width - with(LocalDensity.current) { 170.dp.roundToPx() }
                val last = remember { arrayOf(FocusSlot(focus, below, 0)) }
                val prior = remember(focus?.id, below) { last[0] }
                val switch = focus != null && prior.instance != null && prior.below != below
                val slot = FocusSlot(focus, if (focus == null) prior.below else below, prior.shift + if (switch) 1 else 0)
                SideEffect { last[0] = slot }
                Swap(slot, Modifier.fillMaxWidth(), key = { it.shift }, immediate = !switch) { (item, wrap) ->
                    val shown = remember { arrayOf(item) }
                    if (item != null) SideEffect { shown[0] = item }
                    Column(Modifier.fillMaxWidth().heightIn(min = 44.dp)) {
                        if (wrap) Spacer(Modifier.height(44.dp))
                        Fold(focus != null, Modifier.padding(start = if (wrap) 0.dp else 164.dp), ms = 180) {
                            (item ?: shown[0])?.let { FocusPill(it, measure.shortName(it.name, style, width), clear) }
                        }
                    }
                }
            }
        }
        val tip = when {
            late -> if (selected == null) "离线，没有可用的历史曲线" else "离线，只能看已经读到的 ${selected.label}"
            machine.pendingRange != null -> "正在读取 ${machine.pendingRange.label}"
            else -> machine.historyError
        }
        val loading = !late && machine.pendingRange != null
        @Composable fun Tip(text: String, error: Boolean = false) {
            BasicText(text, Modifier.padding(start = 4.dp, top = 4.dp).k("metrics.tip"),
                style = lineType(13, 20, color = if (error) c.badFg else c.soft))
        }
        if (loading) Late { Tip(tip) }
        else if (tip.isNotEmpty()) Tip(tip, !late)
    }
}

@Composable
private fun RangeBar(selected: MetricRange?, offline: Boolean, onSelect: (MetricRange) -> Unit) {
    val c = LocalColors.current
    val ranges = MetricRange.entries
    val target = selected?.ordinal?.toFloat() ?: -1f
    val snap = offline || rememberCoroutineScope().speedScale == 0f || selected == null
    val pos = remember(snap) { Animatable(target) }
    LaunchedEffect(target, snap) {
        if (snap || pos.value < 0) pos.snapTo(target) else pos.animateTo(target, tween(TURN, easing = FLOW))
    }
    val moving by remember(target, snap) { derivedStateOf { !snap && pos.value != target } }
    val shape = RoundedCornerShape(22.dp)
    val style = lineType(13, 18, 600)
    val root = remember { floatArrayOf(0f) }
    val measure = rememberTextMeasurer()
    Box(Modifier.onGloballyPositioned { root[0] = it.positionInRoot().x }.background(c.well, shape).k("metrics.range")) {
        Row {
            ranges.forEachIndexed { index, range ->
                val active = selected == range
                val enabled = !offline || active
                val press = rememberPressProgress(enabled, targetKey = range)
                val solid = active && !moving
                val ink = when { solid -> c.onPrimary; !enabled -> c.muted; else -> c.soft }
                Box(Modifier.size(52.dp, 44.dp).semantics {
                    this.selected = active
                    contentDescription = "时间范围 ${range.label}"
                }.pressFeedback(press) { if (enabled && !active) onSelect(range) }.k("metrics.range.$index")
                    .pressFill(press, c.ink.copy(alpha = 0f), c.ink, radius = 22.dp).padding(3.dp), Alignment.Center) {
                    Box(Modifier.fillMaxSize().then(if (solid) Modifier.pressFill(press, c.ink, c.page, .18f, 19.dp) else Modifier), Alignment.Center) {
                        BasicText(range.apiValue, style = style.copy(color = ink), softWrap = false)
                    }
                }
            }
        }
        if (moving) Box(Modifier.matchParentSize().clearAndSetSemantics { }.drawBehind {
            val inset = 3.dp.toPx()
            val w = 52.dp.roundToPx().toFloat()
            val x = (root[0] + pos.value * w + inset).roundToInt() - root[0]
            val mask = Path().apply {
                addRoundRect(RoundRect(Rect(x, inset, x + w - 2 * inset, size.height - inset), CornerRadius(19.dp.toPx())))
            }
            clipPath(mask) {
                drawRect(c.ink)
                ranges.forEachIndexed { i, range ->
                    val text = measure.measure(range.apiValue, style)
                    drawText(text, c.onPrimary, Offset(i * w + (w - text.size.width) / 2, (size.height - text.size.height) / 2))
                }
            }
        })
    }
}

@Composable
private fun FocusPill(inst: Instance, name: String, clear: () -> Unit) {
    val c = LocalColors.current
    val lane = c.lanes[inst.color - 1]
    val press = rememberPressProgress(survivesClick = false, targetKey = inst.id)
    Box(Modifier.heightIn(min = 44.dp).semantics { contentDescription = "只看 ${inst.name}，清除筛选" }
        .pressFeedback(press, onClick = clear).k("metrics.focus"), Alignment.Center) {
        Row(Modifier.heightIn(min = 36.dp).then(ControlFace(CircleShape, {
            srgbLerp(c.page, lane, RailTint + .12f * press.value)
        })).padding(horizontal = 14.dp), Arrangement.spacedBy(5.dp), Alignment.CenterVertically) {
            BasicText("只看 $name", style = lineType(13, 18, 600), softWrap = false)
            Icon(Glyph.CROSS, 12.dp, c.ink)
        }
    }
}
