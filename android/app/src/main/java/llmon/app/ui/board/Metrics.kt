package llmon.app.ui.board

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import kotlin.math.ceil
import kotlin.math.roundToInt
import llmon.app.core.*
import llmon.app.ui.Action
import llmon.app.ui.draw.MetricPlot
import llmon.app.ui.draw.Spark
import llmon.app.ui.draw.crossesDay
import llmon.app.ui.draw.flowLevel
import llmon.app.ui.draw.focusFrame
import llmon.app.ui.draw.metricLineColor
import llmon.app.ui.draw.snapshotTime
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.metricPickerTarget
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

@Composable
internal fun MetricsSection(
    machine: Machine, prefs: Prefs, focusModelId: String?, late: Boolean, pickerOpen: Boolean,
    expandedMetric: MetricId?, onTogglePicker: () -> Unit, onClearFocus: () -> Unit,
    onExpand: (MetricId?) -> Unit, onOpenDetail: (String, Rect?) -> Unit, send: (Action) -> Unit,
) {
    val c = LocalColors.current
    val picked = prefs.metrics
    val focused = machine.running.find { it.id == focusModelId }
    val range = machine.cachedRange ?: prefs.metricRange
    val selected = when {
        late || machine.historyError.isNotEmpty() -> machine.cachedRange
        else -> machine.pendingRange ?: range
    }
    Column(Modifier.fillMaxWidth().padding(top = 22.dp)) {
        Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
            BasicText("实时指标", Modifier.k("metrics.title"), style = type(15, 600, c.ink, 1.412f))
            Pill(if (pickerOpen) "完成" else "选择指标", main = pickerOpen, onClick = onTogglePicker,
                modifier = Modifier.k("metrics.pick"), textModifier = Modifier.k("metrics.pick.text"))
        }
        BoxWithConstraints(Modifier.fillMaxWidth().padding(top = 2.dp)) {
            val cell = if (LocalDensity.current.fontScale > 1.15f) 52.dp else 48.dp
            RangeBar(selected, late, cell) { send(Action.SetMetricRange(it)) }
            FocusSlot(focused, cell * 3, maxWidth, late, onClearFocus)
        }
        val tip = when {
            late && selected == null -> "离线，没有可用的历史曲线"
            late -> "离线，仅可查看已缓存的 ${selected!!.label}"
            machine.pendingRange != null -> "正在读取 ${machine.pendingRange.apiValue}"
            else -> machine.historyError
        }
        if (tip.isNotEmpty()) BasicText(tip, Modifier.padding(top = 4.dp).k("metrics.tip"),
            style = type(13, 450, if (!late && machine.historyError.isNotEmpty()) c.badFg else c.soft, 1.54f))
        Fold(pickerOpen, Modifier.fillMaxWidth()) {
            MetricPicker(picked.toSet()) { next ->
                send(Action.SetMetrics(next))
                if (expandedMetric != null && expandedMetric !in next) onExpand(null)
            }
        }
        val pairs = picked.chunked(2)
        val heights = remember { mutableMapOf<MetricId, Int>() }
        val previous = remember { arrayOf(expandedMetric) }
        val closingAbove = remember(expandedMetric) {
            val old = previous[0]
            if (old != null && expandedMetric != null && picked.indexOf(old) / 2 < picked.indexOf(expandedMetric) / 2)
                heights[old] ?: 0 else 0
        }
        SideEffect { previous[0] = expandedMetric }
        Rows(pairs, key = { it.first() }) { row, pair ->
            val models = remember(machine, pair, focusModelId) { pair.map { metricSummary(it, machine, focusModelId) } }
            val active = models.firstOrNull { it.id == expandedMetric }
            Column(Modifier.fillMaxWidth().padding(top = if (row == 0) 12.dp else 8.dp)) {
                BoxWithConstraints(Modifier.fillMaxWidth()) {
                    val grid = metricGrid(models, maxWidth, machine, picked, focusModelId)
                    Column {
                        Swap(Unit, Modifier.fillMaxWidth()) {
                            Layout(content = {
                                models.forEachIndexed { index, summary -> key(summary.id) {
                                    val aggregate = remember(machine, summary.id, summary.filtered) {
                                        if (summary.filtered) metricSummary(summary.id, machine).spark else summary.spark
                                    }
                                    MetricTile(summary, aggregate, focused, range, late, summary == active, grid, index,
                                        "metric.${row * 2 + index}") { onExpand(if (summary == active) null else summary.id) }
                                } }
                            }, modifier = Modifier.fillMaxWidth()) { children, limits ->
                                val gap = 8.dp.roundToPx()
                                val width = if (grid.single) limits.maxWidth else (limits.maxWidth - gap) / 2
                                val tiles = children.map { it.measure(Constraints.fixedWidth(width)) }
                                val h = if (grid.single) tiles.sumOf { it.height } + gap * (tiles.size - 1) else tiles.maxOf { it.height }
                                layout(limits.maxWidth, h) {
                                    tiles.forEachIndexed { i, tile ->
                                        if (grid.single) tile.place(0, i * (tiles.first().height + gap))
                                        else tile.place(i * (limits.maxWidth - width), 0)
                                    }
                                }
                            }
                        }
                        val detail = active?.let { DetailData(it, machine, range, pair.indexOf(it.id), grid.single) }
                        val first = remember(active != null) { active?.id }
                        // 同排交接仅由 Swap 测高，外层不再跟随每一帧的中间高度。
                        val switching = remember(active != null) { booleanArrayOf(false) }
                        val sameRow = switching[0] || first != active?.id
                        SideEffect { switching[0] = sameRow }
                        Held(detail, Modifier.fillMaxWidth(), immediate = sameRow) { current ->
                            Swap(current, Modifier.fillMaxWidth(), key = { it.summary.id to it.range }) { shown ->
                                val metric = shown.summary.id
                                Column(Modifier.fillMaxWidth().onGloballyPositioned { heights[metric] = it.size.height }
                                    .revealOnBoard(metric.takeIf { it == expandedMetric }, closingAbove)) {
                                    Connector(shown.column, shown.single)
                                    ExpandedMetricCard(metric, shown.summary, shown.machine, shown.range,
                                        onClose = { onExpand(null) }, onOpenDetail = onOpenDetail)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private data class DetailData(val summary: MetricSummary, val machine: Machine, val range: MetricRange,
                              val column: Int, val single: Boolean)

internal fun connectorCenter(widthPx: Float, density: Float, column: Int, single: Boolean): Float = when {
    single -> widthPx / 2
    column == 0 -> widthPx / 4 - 2 * density
    else -> widthPx * .75f + 2 * density
}

@Composable
private fun Connector(column: Int, single: Boolean) {
    val c = LocalColors.current
    Layout(content = { Spacer(Modifier.size(2.dp, 8.dp).background(c.accent).k("mexp.connector.$column")) },
        modifier = Modifier.fillMaxWidth()) { children, limits ->
        val line = children.single().measure(limits.copy(minWidth = 0))
        val center = connectorCenter(limits.maxWidth.toFloat(), density, column, single)
        layout(limits.maxWidth, line.height) { line.place((center - line.width / 2f).roundToInt(), 0) }
    }
}

@Composable
private fun RangeBar(selected: MetricRange?, offline: Boolean, cell: Dp, onSelect: (MetricRange) -> Unit) {
    val c = LocalColors.current
    val ranges = MetricRange.entries
    val target = selected?.ordinal?.toFloat() ?: -1f
    val snap = offline || rememberCoroutineScope().speedScale == 0f || selected == null
    val pos = remember(cell, snap) { Animatable(target) }
    LaunchedEffect(target, snap) {
        if (snap || pos.value < 0) pos.snapTo(target) else pos.animateTo(target, tween(TURN, easing = FLOW))
    }
    val moving = !snap && pos.value != target
    val shape = RoundedCornerShape(8.dp)
    val style = type(13, 600, leading = 18f / 13)
    var root by remember { mutableFloatStateOf(0f) }
    val measure = rememberTextMeasurer()
    Box(Modifier.onGloballyPositioned { root = it.positionInRoot().x }.background(c.well, shape)
        .border(1.dp, if (offline) c.frame else c.controlLine, shape)) {
        Row {
            ranges.forEachIndexed { index, range ->
                val active = selected == range
                val enabled = !offline || active
                val press = rememberPressProgress(enabled, survivesClick = true, targetKey = range)
                val solid = active && !moving
                val ink = when { solid -> c.onPrimary; !enabled -> c.muted; else -> c.soft }
                Box(Modifier.size(cell, 44.dp).semantics {
                    this.selected = active
                    contentDescription = "时间范围 ${range.label}"
                }.pressFeedback(press) { if (enabled && !active) onSelect(range) }.k("metrics.range.$index")
                    .padding(3.dp).drawBehind {
                        val p = press.value
                        if (solid) {
                            drawRoundRect(c.ink, cornerRadius = CornerRadius(6.dp.toPx()))
                            val d = 3.dp.toPx()
                            if (p > 0) drawRoundRect(c.onPrimary, Offset(d, d), Size(size.width - 2 * d, size.height - 2*d),
                                CornerRadius(d), alpha = p, style = Stroke(2.dp.toPx()))
                        } else if (p > 0) drawRoundRect(c.wash, cornerRadius = CornerRadius(6.dp.toPx()), alpha = p)
                    }, Alignment.Center) {
                    BasicText(range.apiValue, style = style.copy(color = ink), softWrap = false)
                }
            }
        }
        if (moving) Box(Modifier.matchParentSize().clearAndSetSemantics { }.drawBehind {
            val inset = 3.dp.toPx()
            val w = cell.roundToPx().toFloat()
            val x = (root + pos.value * w + inset).roundToInt() - root
            val mask = Path().apply {
                addRoundRect(RoundRect(Rect(x, inset, x + w - 2 * inset, size.height - inset), CornerRadius(6.dp.toPx())))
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

private data class FocusSlot(val item: Instance?, val below: Boolean, val shift: Int)

@Composable
private fun FocusSlot(focus: Instance?, group: Dp, width: Dp, late: Boolean, onClear: () -> Unit) {
    val measure = rememberTextMeasurer()
    val style = type(13, 600, leading = 18f / 13)
    val density = LocalDensity.current
    val fixed = 60.dp + with(density) { measure.measure("只看", style).size.width.toDp() }
    val nameWidth = with(density) { (width - fixed).roundToPx() }
    val below = focus != null && measure.measure(focus.name, style, softWrap = false).size.width >
        nameWidth - with(density) { (group + 8.dp).roundToPx() }
    // 只在两个已有清除条换行时换副本。首次长名称出现要沿用空着的 Fold。
    val last = remember { arrayOf(FocusSlot(focus, below, 0)) }
    val old = remember(focus?.id, below) { last[0] }
    val switch = old.item != null && focus != null && old.below != below
    val slot = FocusSlot(focus, below, old.shift + if (switch) 1 else 0)
    SideEffect { last[0] = slot }
    Swap(slot, Modifier.fillMaxWidth(), key = { it.shift }, immediate = !switch) { shown ->
        Box(Modifier.fillMaxWidth()) {
            Column {
                Spacer(Modifier.height(44.dp))
                Held(shown.item?.takeIf { shown.below }) { item ->
                    Box(Modifier.padding(top = 4.dp)) {
                        FocusPill(item, measure.shortName(item.name, style, nameWidth), late, item.id == focus?.id, onClear)
                    }
                }
            }
            val frame = focusFrame(shown.item?.takeUnless { shown.below }) { "beside" }
            frame.item?.let { item ->
                Box(Modifier.padding(start = group + 8.dp)) {
                    FocusPill(item, item.name, late, item.id == focus?.id, onClear, frame.amount)
                }
            }
        }
    }
}

@Composable
private fun FocusPill(inst: Instance, name: String, late: Boolean, enabled: Boolean, clear: () -> Unit, amount: Float = 1f) {
    val c = LocalColors.current
    val lane = c.lanes[inst.color - 1]
    val base = if (late) c.well else c.surface
    val press = rememberPressProgress(enabled, survivesClick = false, targetKey = inst.id)
    val fill = srgbLerp(srgbLerp(base, lane, c.tint), srgbMixOver(base, c.wash, c.wash.alpha), press.value)
    Row(Modifier.heightIn(min = 44.dp).semantics { contentDescription = "只看 ${inst.name}，清除筛选" }
        .pressFeedback(press, onClick = clear)
        .graphicsLayer { alpha = amount; scaleX = .94f + .06f * amount; scaleY = scaleX }
        .background(fill, CircleShape).border(1.dp, lane, CircleShape)
        .k("metrics.focus").padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(8.dp).background(lane, CircleShape))
        Spacer(Modifier.width(6.dp))
        BasicText("只看", style = type(13, 600, lane, 18f / 13))
        Spacer(Modifier.width(4.dp))
        BasicText(name, Modifier.weight(1f, false), style = type(13, 600, leading = 18f / 13), softWrap = false)
        Spacer(Modifier.width(6.dp))
        Icon(Glyph.CROSS, 16.dp, c.ink)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MetricPicker(selectedSet: Set<MetricId>, onApply: (List<MetricId>) -> Unit) {
    val c = LocalColors.current
    val current = METRIC_PRESETS.find { it.metrics.toSet() == selectedSet }
    Column(Modifier.fillMaxWidth().padding(top = 6.dp).edgeLine(c.line).padding(top = 11.dp, bottom = 8.dp)) {
        BasicText(if (current != null) "当前组合 · ${current.label}" else "已选 ${selectedSet.size} 项", style = type(13, 450, c.soft, 1.54f))
        FlowRow(Modifier.metricPickerTarget().padding(bottom = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            METRIC_PRESETS.forEachIndexed { i, preset ->
                Pill(preset.label, onClick = { onApply(preset.metrics) }, modifier = Modifier.k("metrics.preset.$i"), survivesClick = true)
            }
        }
        MetricGroup.entries.forEachIndexed { g, group ->
            BasicText(group.label, Modifier.padding(top = 8.dp).k("metrics.group.$g"), style = type(13, 500, c.soft))
            FlowRow(Modifier.padding(top = 2.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                MetricId.entries.filter { it.group == group }.forEachIndexed { i, metric ->
                    val on = metric in selectedSet
                    MetricChip(metric.label, on, Modifier.k("metrics.opt.$g.$i")) {
                        onApply(MetricId.entries.filter { if (it == metric) !on else it in selectedSet })
                    }
                }
            }
        }
    }
}

@Composable
internal fun MetricChip(label: String, selected: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val c = LocalColors.current
    val press = rememberPressProgress(survivesClick = true, targetKey = label)
    val shape = RoundedCornerShape(8.dp)
    val normal = if (selected) srgbMixOver(c.surface, c.selectedBg, c.selectedBg.alpha) else c.surface
    Box(modifier.sizeIn(44.dp, 44.dp).semantics { toggleableState = ToggleableState(selected) }
        .pressFeedback(press, Role.Checkbox, onClick), Alignment.Center) {
        Row(Modifier.heightIn(min = 36.dp)
            .background(srgbLerp(normal, srgbMixOver(c.surface, c.wash, c.wash.alpha), press.value), shape)
            .border(1.dp, if (selected) c.accent else srgbLerp(c.controlLine, c.controlHover, press.value), shape)
            .padding(horizontal = 10.dp, vertical = 4.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
            CheckboxMark(selected)
            BasicText(label, style = type(13, 600, leading = 18f / 13))
        }
    }
}

// 仅新采样计数。布局重测、按压和过渡帧不能消耗第二次读数。
internal class ReadingGrade {
    private var level = -1
    private var count = 0
    private var last: Any? = null
    fun update(sample: Any, needed: Int, safe: Int, valid: Boolean): Int {
        when {
            needed >= level -> { level = needed; count = 0 }
            !valid || safe >= level -> count = 0
            last != sample && ++count >= 2 -> { level = safe; count = 0 }
        }
        last = sample
        return level
    }
}

private data class Grid(val single: Boolean, val title: Dp, val value: Dp, val scope: Dp, val grades: List<Int>)

@Composable
private fun metricGrid(pair: List<MetricSummary>, width: Dp, machine: Machine, picked: List<MetricId>, focus: String?): Grid {
    val density = LocalDensity.current
    val fs = density.fontScale
    val measure = rememberTextMeasurer()
    val titleStyle = type(13, 600, leading = 18f / 13)
    val numberStyle = type(18, 480, leading = 24f / 18)
    val unitStyle = type(12, 450, leading = 16f / 12)
    val ids = pair.map { it.id }
    val grades = remember(width, fs, focus, picked, ids) { pair.map { ReadingGrade() } }
    val sample = (machine.liveSeq to machine.requestId) to (machine.historyEnd ?: pair.map { it.valueText })
    return with(density) {
        val available = ((width - 8.dp) / 2 - 20.dp).roundToPx()
        val four = 4.dp.roundToPx()
        val levels = pair.mapIndexed { i, summary ->
            val text = summary.valueText
            val unit = summary.id.unit
            val n = measure.measure(text, numberStyle, softWrap = false).size.width
            val full = n + if (unit.isEmpty() || text == "—") 0 else four + measure.measure(unit, unitStyle).size.width
            val ends = text.split('–')
            val endpoint = if (ends.size == 1) n else maxOf(measure.measure(ends.first(), numberStyle).size.width,
                measure.measure("–" + ends.last(), numberStyle).size.width)
            fun grade(space: Int) = when { endpoint > space -> 3; n > space -> 2; full > space -> 1; else -> 0 }
            grades[i].update(sample, grade(available), grade(available - four), text != "—")
        }
        val single = 3 in levels
        val inner = if (single) (width - 20.dp).roundToPx() else available
        val titles = pair.maxOf { measure.measure(it.id.label, titleStyle, constraints = Constraints(maxWidth = inner - 22.dp.roundToPx())).lineCount }
        val notes = pair.maxOf { measure.measure(it.unitNote, unitStyle, constraints = Constraints(maxWidth = inner)).lineCount }
        val small = ceil(16 * fs).dp
        val number = ceil(24 * fs).dp
        val height = when {
            single -> number
            2 in levels -> number * 2 + small
            1 in levels -> number + small
            else -> number
        }
        Grid(single, ceil(18 * fs).dp * titles, height, small * maxOf(1, notes), levels)
    }
}

private data class SparkData(val range: MetricRange, val all: List<Double?>, val focus: List<Double?>?, val id: String?, val color: Color?)

@Composable
private fun MetricTile(summary: MetricSummary, aggregate: List<Double?>, focus: Instance?, range: MetricRange,
                       late: Boolean, expanded: Boolean, grid: Grid, index: Int, tag: String, onClick: () -> Unit) {
    val metric = summary.id
    val c = LocalColors.current
    val q = flowLevel(expanded, TURN)
    val press = rememberPressProgress(survivesClick = true, targetKey = metric)
    val base = if (late) c.well else c.surface
    val selected = srgbMixOver(base, c.selectedBg, c.selectedBg.alpha * q)
    val fill = srgbLerp(selected, srgbMixOver(base, c.wash, c.wash.alpha), press.value)
    val edge = srgbLerp(srgbLerp(c.frame, c.controlHover, press.value), c.accent, q)
    val shape = RoundedCornerShape(8.dp)
    val unit = metric.unit.takeIf { summary.valueText != "—" }.orEmpty()
    val grade = if (grid.single) 0 else grid.grades[index]
    val number = if (grade == 2) summary.valueText.replace("–", "\n–") else summary.valueText
    val small = type(12, 450, c.soft, 16f / 12)
    Column(Modifier.fillMaxWidth().semantics {
        contentDescription = "${metric.label} ${summary.valueText} $unit ${summary.unitNote}".trim()
        stateDescription = if (expanded) "已展开" else "已收起"
    }.pressFeedback(press, onClick = onClick).background(fill, shape).border((1 + q).dp, edge, shape).k(tag).padding(10.dp)) {
        Row(Modifier.fillMaxWidth().height(grid.title), Arrangement.spacedBy(6.dp)) {
            BasicText(metric.label, Modifier.weight(1f).k("$tag.label"), style = type(13, 600, srgbLerp(c.soft, c.accent, q), 18f / 13))
            Box(Modifier.padding(top = 1.dp).rotate(180f * q).k("$tag.arrow")) { Icon(Glyph.DOWN, 16.dp, c.soft) }
        }
        Spacer(Modifier.height(4.dp))
        Column(Modifier.fillMaxWidth().height(grid.value)) {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                BasicText(number, Modifier.alignByBaseline().k("$tag.value"),
                    style = type(18, 480, if (late) c.soft else c.ink, 24f / 18), softWrap = false)
                if (unit.isNotEmpty() && grade == 0) BasicText(unit, Modifier.alignByBaseline(), style = small, softWrap = false)
            }
            if (unit.isNotEmpty() && grade > 0) BasicText(unit, style = small)
        }
        Spacer(Modifier.height(2.dp))
        BasicText(summary.unitNote, Modifier.height(grid.scope).k("$tag.tag"), style = small)
        Spacer(Modifier.height(6.dp))
        val target = focus?.takeIf { metric.instanceScoped }
        val data = SparkData(range, aggregate, summary.spark.takeIf { summary.filtered }, target?.id, target?.let { c.lanes[it.color - 1] })
        Swap(data, Modifier.fillMaxWidth().height(30.dp).k("$tag.spark"), key = { it.range }) {
            Spark(it.all, c.ink, it.focus, it.color, focusId = it.id, background = fill)
        }
    }
}

// 显卡曲线和指标详图只有两个端点，流线图才显示中间刻度。
@Composable
internal fun PlotAxis(machine: Machine, range: MetricRange, tag: String) {
    val end = machine.historyEnd ?: return
    val zone = LocalClock.current.zone
    val offline = machine.isOffline()
    val dated = offline && crossesDay(end, range, zone)
    val style = type(12, 500, LocalColors.current.soft, 16f / 12)
    val line = ceil(16 * LocalDensity.current.fontScale).dp
    Row(Modifier.fillMaxWidth().padding(top = 10.dp).height(if (dated) line * 2 else line),
        Arrangement.SpaceBetween, Alignment.CenterVertically) {
        BasicText(snapshotTime(end - range.durationMs, zone, dated, "\n"), Modifier.k("$tag.axis.0"), style = style)
        BasicText(if (offline) snapshotTime(end, zone, dated, "\n") else "现在", Modifier.k("$tag.axis.2"),
            style = style.copy(textAlign = TextAlign.End))
    }
}

@Composable
private fun ExpandedMetricCard(
    metric: MetricId,
    summary: MetricSummary,
    machine: Machine,
    range: MetricRange,
    onClose: () -> Unit,
    onOpenDetail: (String, Rect?) -> Unit,
) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(10.dp)
    val instances = remember(machine.instances) { machine.instances.associateBy { it.id } }

    Column(
        Modifier.fillMaxWidth()
            .background(c.surface, shape)
            .border(1.dp, c.frame, shape)
            .k("mexp")
            .padding(top = 6.dp, bottom = 14.dp),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(start = 14.dp, end = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Column(Modifier.weight(1f).padding(top = 8.dp)) {
                BasicText(metric.label, Modifier.k("mexp.title"), style = type(14, 600, c.ink))
                BasicText(metric.note.wrappable(), Modifier.padding(top = 2.dp).k("mexp.note"), style = type(12, 450, c.soft, leading = 1.45f))
            }
            IconBtn(
                glyph = Glyph.CROSS,
                label = "收起指标详图",
                onClick = onClose,
                size = 16.dp,
                modifier = Modifier.k("mexp.close"),
            )
        }

        Column(Modifier.padding(start = 14.dp, end = 14.dp, top = 10.dp)) {
            MetricPlot(lines = summary.lines, metric = metric, range = range, now = null)
            PlotAxis(machine, range, "mexp")
        }

        Column(Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, top = 10.dp).edgeLine(c.line).padding(top = 1.dp)) {
            if (summary.lines.isEmpty()) {
                BasicText("暂无数据", Modifier.padding(top = 10.dp), style = type(13, 450, c.soft))
            } else {
                summary.lines.forEachIndexed { idx, line ->
                    val ink = metricLineColor(c, line, idx, summary.lines.size)
                    val instance = instances[line.id].takeIf { metric.instanceScoped }
                    val isInst = instance != null
                    val note = if (metric == MetricId.KV_RATIO) instance?.kvNote.orEmpty() else ""
                    val valueLabel = if (metric.unit.isNotEmpty() && line.valueText != "—") {
                        "${line.valueText} ${metric.unit}"
                    } else {
                        line.valueText
                    }
                    var bounds by remember { mutableStateOf<Rect?>(null) }
                    val press = rememberPressProgress(isInst, survivesClick = false, targetKey = line.id)
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 44.dp)
                            .then(if (isInst) {
                                Modifier.trackBounds { bounds = it }
                                    .background(c.wash.copy(alpha = c.wash.alpha * press.value))
                                    .semantics { contentDescription = "${line.label} $valueLabel，查看详情" }
                                    .pressFeedback(press) { onOpenDetail(line.id, bounds) }
                            } else Modifier)
                            .k("mexp.row.$idx")
                            .then(if (idx == summary.lines.lastIndex) Modifier else
                                Modifier.edgeLine(c.line, top = false, bottom = true).padding(bottom = 1.dp))
                            .padding(vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(Modifier.size(10.dp, 3.dp).background(ink, RoundedCornerShape(2.dp)))
                        BasicText(
                            buildAnnotatedString {
                                append(line.label.wrappable())
                                if (note.isNotEmpty()) withStyle(SpanStyle(color = c.soft, fontSize = (5f / 6).em)) { append(" · $note") }
                            },
                            Modifier.weight(1f).k("mexp.row.$idx.name"),
                            style = type(13.5f, 450, c.ink),
                        )
                        BasicText(
                            valueLabel,
                            Modifier.k("mexp.row.$idx.val"),
                            style = type(13.5f, 600, c.ink),
                            maxLines = 1,
                            softWrap = false,
                        )
                        if (isInst) Icon(Glyph.RIGHT, 14.dp, c.soft)
                    }
                }
            }
        }
    }
}
