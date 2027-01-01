package llmon.app.ui.board

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextIndent
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.ceil
import kotlin.math.roundToLong
import llmon.app.core.*
import llmon.app.ui.draw.MetricPlot
import llmon.app.ui.draw.Spark
import llmon.app.ui.draw.metricLineColor
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

@Composable
internal fun MetricsSection(
    machine: Machine, prefs: Prefs, focusModelId: String?, late: Boolean,
    expandedMetric: MetricId?, onPick: () -> Unit, onExpand: (MetricId?) -> Unit,
    onOpenDetail: (String, Rect?) -> Unit, tag: String, modifier: Modifier, jump: (() -> Unit)?,
) {
    val c = LocalColors.current
    val picked = prefs.metrics
    val focused = machine.running.find { it.id == focusModelId }
    val range = machine.cachedRange ?: prefs.metricRange
    val direction = rangeDirection(range)
    Column(modifier.fillMaxWidth().padding(top = 12.dp)) {
        TitleHead("实时指标", tag = "metrics", action = {
            if (jump != null) Pill("回到实例", onClick = jump, modifier = Modifier.k("metrics.insts"), textModifier = Modifier.k("metrics.insts.text"))
            Pill("选择指标", onClick = onPick, modifier = Modifier.k("metrics.pick"), textModifier = Modifier.k("metrics.pick.text"))
        })
        val pairs = picked.chunked(2)
        val heights = remember { mutableMapOf<MetricId, Int>() }
        val previous = remember { arrayOf(expandedMetric) }
        val closingAbove = remember(expandedMetric) {
            val old = previous[0]
            if (old != null && expandedMetric != null && picked.indexOf(old) / 2 < picked.indexOf(expandedMetric) / 2)
                heights[old] ?: 0 else 0
        }
        SideEffect { previous[0] = expandedMetric }
        if (pairs.isEmpty()) {
            BasicText("指标都隐藏了", Modifier.align(Alignment.CenterHorizontally).padding(vertical = 35.dp), style = type(14, 450, c.soft))
        } else Group(tag = tag) {
            Rows(pairs, key = { it.first() }) { row, pair ->
                val models = remember(machine, pair, focusModelId) { pair.map { boardSummary(it, machine, focusModelId) } }
                val active = models.firstOrNull { it.id == expandedMetric }
                BoxWithConstraints(Modifier.fillMaxWidth()) {
                    val grid = metricGrid(models, maxWidth, machine, picked, focusModelId)
                    Column {
                        Tall(grid, modifier = Modifier.fillMaxWidth()) {
                            Layout(content = {
                                models.forEachIndexed { index, summary -> key(summary.id) {
                                    val aggregate = remember(machine, summary.id, summary.filtered) {
                                        if (summary.filtered) metricSummary(summary.id, machine).spark else summary.spark
                                    }
                                    MetricTile(summary, aggregate, focused, range, direction, late, summary == active, grid, index,
                                        "metric.${row * 2 + index}") { onExpand(if (summary == active) null else summary.id) }
                                } }
                            }, modifier = Modifier.fillMaxWidth().drawBehind {
                                if (row > 0) drawRect(c.line, Offset(14.dp.toPx(), 0f), Size(size.width - 28.dp.toPx(), 1.dp.toPx()))
                                if (!grid.single) drawRect(c.line, Offset(center.x - .5.dp.toPx(), 12.dp.toPx()), Size(1.dp.toPx(), size.height - 24.dp.toPx()))
                            }) { children, limits ->
                                val width = if (grid.single) limits.maxWidth else limits.maxWidth / 2
                                val tiles = children.map { it.measure(Constraints.fixedWidth(width)) }
                                val h = if (grid.single) tiles.sumOf { it.height } else tiles.maxOf { it.height }
                                layout(limits.maxWidth, h) {
                                    tiles.forEachIndexed { i, tile ->
                                        if (grid.single) tile.place(0, i * tiles.first().height)
                                        else tile.place(i * (limits.maxWidth - width), 0)
                                    }
                                }
                            }
                        }
                        val detail = active?.let { DetailData(it, machine, range) }
                        val first = remember(active != null) { active?.id }
                        // 同排交接仅由 Swap 测高，外层不再跟随每一帧的中间高度。
                        val switching = remember(active != null) { booleanArrayOf(false) }
                        val sameRow = switching[0] || first != active?.id
                        SideEffect { switching[0] = sameRow }
                        Held(detail, Modifier.fillMaxWidth(), immediate = sameRow) { current ->
                            Swap(current, Modifier.fillMaxWidth(), key = { it.summary.id to it.range }, direction = direction,
                                immediate = late) { shown ->
                                val metric = shown.summary.id
                                Column(Modifier.fillMaxWidth().onGloballyPositioned { heights[metric] = it.size.height }
                                    .revealOnBoard(metric.takeIf { it == expandedMetric }, closingAbove)) {
                                    ExpandedMetricCard(metric, shown.summary, shown.machine, shown.range, onOpenDetail)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private data class DetailData(val summary: MetricSummary, val machine: Machine, val range: MetricRange)

private fun boardSummary(id: MetricId, machine: Machine, focus: String?): MetricSummary {
    val summary = metricSummary(id, machine, focus)
    if (id != MetricId.GENERATION_SPEED || 'K' !in summary.valueText) return summary
    // 生成速度区间保留两端的原整数，不把相近的两个读数都舍入到同一个 K 值。
    val speeds = machine.running.filter { focus == null || it.id == focus }.mapNotNull { it.generationSpeed?.roundToLong() }
    val value = listOf(speeds.min(), speeds.max()).distinct().joinToString("–")
    return summary.copy(valueText = value)
}

private fun MetricSummary.reading(): Pair<String, String> {
    if (valueText == "—") return valueText to ""
    if (id.unit == "ms") return Words.millis(valueText.toDouble())
    return valueText to id.unit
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
    val titleStyle = lineType(13, 18)
    val numberStyle = lineType(20, 24, 480)
    val unitStyle = lineType(12, 16)
    val ids = pair.map { it.id }
    val grades = remember(width, fs, focus, picked, ids) { pair.map { ReadingGrade() } }
    val sample = (machine.liveSeq to machine.requestId) to (machine.historyEnd ?: pair.map { it.valueText })
    return with(density) {
        val available = (width / 2 - 32.dp).roundToPx()
        val four = 4.dp.roundToPx()
        val levels = pair.mapIndexed { i, summary ->
            val (text, unit) = summary.reading()
            val n = measure.measure(text, numberStyle, softWrap = false).size.width
            val full = n + if (unit.isEmpty() || text == "—") 0 else four + measure.measure(unit, unitStyle).size.width
            val ends = text.split('–')
            val endpoint = if (ends.size == 1) n else maxOf(measure.measure(ends.first(), numberStyle).size.width,
                measure.measure("–" + ends.last(), numberStyle).size.width)
            fun grade(space: Int) = when { endpoint > space -> 3; n > space -> 2; full > space -> 1; else -> 0 }
            grades[i].update(sample, grade(available), grade(available - four), text != "—")
        }
        val single = 3 in levels
        val inner = if (single) (width - 28.dp).roundToPx() else available
        val titles = pair.maxOf { measure.measure(it.id.label, titleStyle, constraints = Constraints(maxWidth = inner - 20.dp.roundToPx())).lineCount }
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
                       direction: Int, late: Boolean, expanded: Boolean, grid: Grid, index: Int, tag: String, onClick: () -> Unit) {
    val metric = summary.id
    val c = LocalColors.current
    val still = rememberCoroutineScope().speedScale == 0f
    val goal = if (expanded) 1f else 0f
    val animation = animateFloatAsState(goal, tween(TURN, easing = FLOW))
    fun amount() = if (still) goal else animation.value
    val press = rememberPressProgress(targetKey = metric)
    val (value, unit) = summary.reading()
    val grade = if (grid.single) 0 else grid.grades[index]
    val number = if (grade == 2) value.replace("–", "\n–") else value
    val small = lineType(12, 16, color = c.soft)
    Column(Modifier.fillMaxWidth().semantics {
        contentDescription = "${metric.label} $value $unit ${summary.unitNote}".trim()
        stateDescription = if (expanded) "已展开" else "已收起"
    }.pressFeedback(press, onClick = onClick).k(tag)
        .pressFill(press, c.ink.copy(alpha = 0f), c.ink).drawBehind {
            val q = amount()
            val h = 3.dp.toPx()
            drawRect(c.accent, Offset(center.x * (1 - q), size.height - h), Size(size.width * q, h), alpha = minOf(1f, q * 8))
        }.padding(14.dp, 12.dp, 14.dp, 11.dp)) {
        Row(Modifier.fillMaxWidth().height(grid.title), Arrangement.spacedBy(6.dp)) {
            BasicText(metric.label, Modifier.weight(1f).k("$tag.label"), style = lineType(13, 18, color = c.soft))
            Box(Modifier.size(14.dp, 16.dp).k("$tag.arrow"), Alignment.Center) {
                Box(Modifier.graphicsLayer { rotationZ = 180f * amount() }) { Icon(Glyph.DOWN, 14.dp, c.soft) }
            }
        }
        Column(Modifier.fillMaxWidth().height(grid.value).k("$tag.value")) {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                BasicText(number, Modifier.alignByBaseline(), style = lineType(20, 24, 480, if (late) c.soft else c.ink), softWrap = false)
                if (unit.isNotEmpty() && grade == 0) BasicText(unit, Modifier.alignByBaseline(), style = small, softWrap = false)
            }
            if (unit.isNotEmpty() && grade > 0) BasicText(unit, style = small)
        }
        BasicText(summary.unitNote, Modifier.height(grid.scope).k("$tag.tag"), style = small)
        Spacer(Modifier.height(4.dp))
        val target = focus?.takeIf { metric.instanceScoped }
        val data = SparkData(range, aggregate, summary.spark.takeIf { summary.filtered }, target?.id, target?.let { c.lanes[it.color - 1] })
        Swap(data, Modifier.fillMaxWidth().height(30.dp), key = { it.range }, direction = direction, immediate = late) {
            Spark(it.all, if (late) c.soft else c.ink, it.focus, if (late && it.color != null) c.soft else it.color,
                modifier = Modifier.k("$tag.spark"), focusId = it.id, background = c.surfaceElevated)
        }
    }
}

@Composable
private fun ExpandedMetricCard(metric: MetricId, summary: MetricSummary, machine: Machine, range: MetricRange,
                               onOpenDetail: (String, Rect?) -> Unit) {
    val c = LocalColors.current
    val instances = remember(machine.instances) { machine.instances.associateBy { it.id } }
    Column(Modifier.fillMaxWidth().k("mexp").padding(16.dp, 14.dp, 16.dp, 8.dp)) {
        BasicText(metric.note.wrappable(), Modifier.k("mexp.note"), style = lineType(13, 20, color = c.soft))
        Spacer(Modifier.height(8.dp))
        MetricPlot(summary.lines, metric, range, machine.historyEnd, offline = machine.isOffline())
        Spacer(Modifier.height(6.dp))
        if (summary.lines.isEmpty()) BasicText("暂无数据", style = lineType(13, 20, color = c.soft))
        summary.lines.forEachIndexed { idx, line ->
            val ink = metricLineColor(c, line, idx, summary.lines.size)
            val instance = instances[line.id].takeIf { metric.instanceScoped }
            val note = if (metric == MetricId.KV_RATIO) instance?.kvNote.orEmpty() else ""
            val value = if (metric.unit.isNotEmpty() && line.valueText != "—") "${line.valueText} ${metric.unit}" else line.valueText
            var bounds by remember { mutableStateOf<Rect?>(null) }
            val press = rememberPressProgress(instance != null, survivesClick = false, targetKey = line.id)
            val tag = "mexp.row.$idx"
            Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).k(tag)
                .then(if (instance == null) Modifier else Modifier.trackBounds { bounds = it }
                    .semantics { contentDescription = "${line.label} $value，查看详情" }
                    .pressFeedback(press) { onOpenDetail(line.id, bounds) }.pressFill(press, c.ink.copy(alpha = 0f), c.ink)),
                Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
                Box(Modifier.size(10.dp, 3.dp).background(ink, RoundedCornerShape(2.dp)))
                BoxWithConstraints(Modifier.weight(1f)) {
                    val nameStyle = type(14)
                    val measure = rememberTextMeasurer()
                    val name = line.label.wrappable()
                    val width = measure.measure(name, nameStyle, softWrap = false).size.width
                    val noteStyle = type(12, 450, c.soft, 22f / 12)
                    val room = constraints.maxWidth - width
                    when {
                        note.isEmpty() -> BasicText(name, Modifier.k("$tag.name"), style = nameStyle)
                        room < measure.measure(" · 字", noteStyle).size.width -> Column {
                            BasicText(name, Modifier.k("$tag.name"), style = nameStyle)
                            BasicText("· $note", Modifier.k("$tag.tag"), style = noteStyle)
                        }
                        measure.measure(" · $note", noteStyle, softWrap = false).size.width <= room -> Row {
                            BasicText(name, Modifier.alignByBaseline().k("$tag.name"), style = nameStyle)
                            BasicText(" · $note", Modifier.alignByBaseline().k("$tag.tag"), style = type(12, 450, c.soft))
                        }
                        else -> {
                            // 说明首行接在实例名后，续行从左缘开始。
                            val indent = with(LocalDensity.current) { width.toSp() }
                            BasicText(name, Modifier.k("$tag.name"), style = nameStyle)
                            BasicText(" · $note", Modifier.k("$tag.tag"), style = noteStyle.copy(textIndent = TextIndent(firstLine = indent)))
                        }
                    }
                }
                BasicText(value, Modifier.k("$tag.val"), style = type(14, 600), softWrap = false)
                if (instance != null) Icon(Glyph.RIGHT, 16.dp, c.soft)
            }
        }
    }
}
