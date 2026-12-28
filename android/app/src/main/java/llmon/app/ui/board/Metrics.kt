package llmon.app.ui.board

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import kotlinx.coroutines.launch
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import llmon.app.core.*
import llmon.app.ui.Action
import llmon.app.ui.draw.MetricPlot
import llmon.app.ui.draw.Spark
import llmon.app.ui.draw.metricLineColor
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MetricsSection(
    machine: Machine,
    prefs: Prefs,
    focusModelId: String?,
    late: Boolean,
    pickerOpen: Boolean,
    expandedMetric: MetricId?,
    onTogglePicker: () -> Unit,
    onClearFocus: () -> Unit,
    onExpand: (MetricId?) -> Unit,
    onOpenDetail: (String, Rect?) -> Unit,
    send: (Action) -> Unit,
) {
    val c = LocalColors.current
    val now = LocalClock.current.millis()
    val selectedSet = remember(prefs.metrics) { prefs.metrics.toSet() }
    val picked = remember(selectedSet) { MetricId.entries.filter { it in selectedSet } }
    val focused = remember(machine.running, focusModelId) {
        focusModelId?.let { id -> machine.running.find { it.id == id } }
    }
    val focusedColor = focused?.let { c.lanes[(it.color - 1).mod(c.lanes.size)] }

    Column(Modifier.fillMaxWidth().padding(top = 20.dp)) {
        Row(
            Modifier.fillMaxWidth(),
            Arrangement.SpaceBetween,
            Alignment.CenterVertically,
        ) {
            BasicText("实时指标", Modifier.k("metrics.title"), style = type(17, 600, c.ink, leading = 1.412f))
            Pill(
                text = if (pickerOpen) "完成" else "选择指标",
                main = pickerOpen,
                onClick = onTogglePicker,
                modifier = Modifier.k("metrics.pick"),
                textModifier = Modifier.k("metrics.pick.text"),
            )
        }

        FlowRow(
            Modifier.fillMaxWidth().padding(top = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            RangeBar(
                selected = prefs.metricRange,
                onSelect = { send(Action.SetMetricRange(it)) },
            )
            if (focused != null && focusedColor != null) {
                val source = remember { MutableInteractionSource() }
                val pressed by source.collectIsPressedAsState()
                Row(
                    Modifier.heightIn(min = 44.dp)
                        .background(if (pressed) c.wash else Color.Transparent, RoundedCornerShape(99.dp))
                        .semantics { contentDescription = "仅看 ${focused.name}，点按清除聚焦" }
                        .clickable(source, null, role = Role.Button, onClick = onClearFocus)
                        .k("metrics.focus")
                        .padding(horizontal = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(8.dp).background(focusedColor, CircleShape))
                    BasicText(
                        "仅看 ${focused.name}",
                        style = type(13, 600, c.ink, leading = 1.35f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Icon(Glyph.CROSS, 12.dp, c.soft)
                }
            }
        }

        Fold(open = pickerOpen, modifier = Modifier.fillMaxWidth()) {
            MetricPicker(
                selectedSet = selectedSet,
                onApply = { next ->
                    send(Action.SetMetrics(next))
                    if (expandedMetric != null && expandedMetric !in next) onExpand(null)
                },
            )
        }

        if (picked.isNotEmpty()) {
            val rows = remember(picked) { picked.chunked(2) }
            Column(Modifier.fillMaxWidth().padding(top = 12.dp)) {
                rows.forEachIndexed { rowIndex, pair ->
                    if (rowIndex > 0) {
                        Box(Modifier.fillMaxWidth().height(1.dp).background(c.line))
                    }
                    Column(Modifier.fillMaxWidth()) {
                        Row(
                            Modifier.fillMaxWidth().padding(vertical = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(18.dp),
                        ) {
                            pair.forEachIndexed { colIndex, metric ->
                                val cellIndex = rowIndex * 2 + colIndex
                                val summary = remember(metric, machine, focusModelId) {
                                    metricSummary(metric, machine, focusModelId)
                                }
                                val aggSpark = remember(metric, machine, summary.filtered) {
                                    if (summary.filtered) metricSummary(metric, machine, null).spark else summary.spark
                                }
                                MetricTile(
                                    metric = metric,
                                    summary = summary,
                                    baseSpark = aggSpark,
                                    focusSpark = if (summary.filtered) summary.spark else null,
                                    focusColor = focusedColor,
                                    late = late,
                                    expanded = expandedMetric == metric,
                                    tag = "metric.$cellIndex",
                                    onClick = { onExpand(if (expandedMetric == metric) null else metric) },
                                    modifier = Modifier.weight(1f),
                                )
                            }
                            if (pair.size == 1) Spacer(Modifier.weight(1f))
                        }
                        val rowExpanded = pair.firstOrNull { it == expandedMetric }
                        Held(rowExpanded, Modifier.fillMaxWidth()) { expMetric ->
                            Swap(expMetric, Modifier.fillMaxWidth()) { shownMetric ->
                                val expSummary = remember(shownMetric, machine, focusModelId) {
                                    metricSummary(shownMetric, machine, focusModelId)
                                }
                                ExpandedMetricCard(
                                    metric = shownMetric,
                                    summary = expSummary,
                                    machine = machine,
                                    range = prefs.metricRange,
                                    now = now,
                                    onClose = { onExpand(null) },
                                    onOpenDetail = onOpenDetail,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RangeBar(selected: MetricRange, onSelect: (MetricRange) -> Unit) {
    val c = LocalColors.current
    val still = rememberCoroutineScope().speedScale == 0f
    val ranges = MetricRange.entries
    val selectedIndex = ranges.indexOf(selected).coerceAtLeast(0)
    val lefts = remember { mutableStateListOf(0f, 0f, 0f) }
    val widths = remember { mutableStateListOf(0f, 0f, 0f) }
    val lineX = remember { Animatable(0f) }
    val lineW = remember { Animatable(0f) }
    val initialized = remember { booleanArrayOf(false) }
    val targetX = lefts.getOrElse(selectedIndex) { 0f }
    val targetW = widths.getOrElse(selectedIndex) { 0f }
    LaunchedEffect(selectedIndex, targetX, targetW, still) {
        if (targetW <= 0f) return@LaunchedEffect
        if (!initialized[0] || still) {
            initialized[0] = true
            lineX.snapTo(targetX)
            lineW.snapTo(targetW)
        } else {
            launch { lineX.animateTo(targetX, tween(TURN, easing = flow)) }
            launch { lineW.animateTo(targetW, tween(TURN, easing = flow)) }
        }
    }
    val density = LocalDensity.current.density

    Box(Modifier.edgeLine(c.line, top = false, bottom = true)) {
        Row {
            ranges.forEachIndexed { idx, range ->
                val active = range == selected
                val source = remember { MutableInteractionSource() }
                Box(
                    Modifier.heightIn(min = 44.dp).widthIn(min = 46.dp)
                        .onPlaced { coords ->
                            lefts[idx] = coords.positionInParent().x
                            widths[idx] = coords.size.width.toFloat()
                        }
                        .semantics {
                            this.selected = active
                            contentDescription = "时间范围 ${range.label}"
                        }
                        .clickable(source, null, role = Role.Button) { onSelect(range) }
                        .k("metrics.range.$idx")
                        .padding(horizontal = 8.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    BasicText(
                        range.apiValue,
                        style = type(13, if (active) 600 else 500, if (active) c.ink else c.soft, leading = 1.35f),
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
        }
        val currentW = if (initialized[0]) lineW.value else targetW
        val currentX = if (initialized[0]) lineX.value else targetX
        if (currentW > 0f) {
            Box(
                Modifier.align(Alignment.BottomStart)
                    .width((currentW / density).dp)
                    .height(2.dp)
                    .graphicsLayer { translationX = currentX }
                    .background(c.accent, RoundedCornerShape(1.dp))
                    .k("metrics.range.line"),
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MetricPicker(
    selectedSet: Set<MetricId>,
    onApply: (List<MetricId>) -> Unit,
) {
    val c = LocalColors.current
    Column(
        Modifier.fillMaxWidth()
            .padding(top = 6.dp)
            .edgeLine(c.line, top = true)
            .padding(top = 10.dp, bottom = 8.dp),
    ) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            METRIC_PRESETS.forEachIndexed { idx, preset ->
                val active = preset.metrics.size == selectedSet.size && preset.metrics.all { it in selectedSet }
                MetricChip(
                    label = preset.label,
                    selected = active,
                    showCheck = false,
                    onClick = { onApply(preset.metrics) },
                    modifier = Modifier.k("metrics.preset.$idx"),
                )
            }
        }
        MetricGroup.entries.forEachIndexed { gIdx, group ->
            val items = remember(group) { MetricId.entries.filter { it.group == group } }
            BasicText(
                group.label,
                Modifier.padding(top = 8.dp).k("metrics.group.$gIdx"),
                style = type(13, 500, c.soft, leading = 1.4f),
            )
            FlowRow(Modifier.padding(top = 2.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items.forEachIndexed { mIdx, id ->
                    val on = id in selectedSet
                    MetricChip(
                        label = id.label,
                        selected = on,
                        showCheck = true,
                        onClick = {
                            val next = MetricId.entries.filter { if (it == id) !on else it in selectedSet }
                            onApply(next)
                        },
                        modifier = Modifier.k("metrics.opt.$gIdx.$mIdx"),
                    )
                }
            }
        }
    }
}

@Composable
private fun MetricChip(
    label: String,
    selected: Boolean,
    showCheck: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = LocalColors.current
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val shape = RoundedCornerShape(99.dp)
    Box(
        modifier.heightIn(min = 44.dp)
            .semantics { this.selected = selected }
            .clickable(source, null, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            Modifier.heightIn(min = 32.dp)
                .alpha(if (selected && pressed) 0.88f else 1f)
                .background(if (selected) c.ink else if (pressed) c.wash else c.surface, shape)
                .border(1.dp, if (selected) c.ink else c.controlLine, shape)
                .padding(horizontal = 12.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (showCheck && selected) {
                Icon(Glyph.CHECK, 12.dp, c.onPrimary)
            }
            BasicText(
                label,
                style = type(13, if (selected) 600 else 500, if (selected) c.onPrimary else c.ink, leading = 1.35f),
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

@Composable
private fun MetricTile(
    metric: MetricId,
    summary: MetricSummary,
    baseSpark: List<Double?>,
    focusSpark: List<Double?>?,
    focusColor: Color?,
    late: Boolean,
    expanded: Boolean,
    tag: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = LocalColors.current
    val density = LocalDensity.current
    val fs = density.fontScale
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val valueColor = if (late) c.soft else c.ink
    val unitSize = with(density) { (12f * fs).dp.toSp() }

    Column(
        modifier.heightIn(min = 76.dp)
            .background(if (pressed) c.wash else Color.Transparent, RoundedCornerShape(6.dp))
            .semantics {
                contentDescription = "${metric.label} ${summary.valueText}${if (metric.unit.isNotEmpty()) " ${metric.unit}" else ""}"
                stateDescription = if (expanded) "已展开" else "已收起"
            }
            .clickable(source, null, role = Role.Button, onClick = onClick)
            .k(tag)
            .padding(vertical = 2.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BasicText(
                metric.label,
                Modifier.weight(1f, fill = false).k("$tag.label"),
                style = type(13, if (expanded) 600 else 500, if (expanded) c.accent else c.soft, leading = 1.35f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (summary.unitNote.isNotEmpty()) {
                BasicText(
                    summary.unitNote,
                    Modifier.padding(start = 6.dp).k("$tag.tag"),
                    style = type(11, 500, c.soft, leading = 1.2f),
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
        BasicText(
            buildAnnotatedString {
                append(summary.valueText)
                if (metric.unit.isNotEmpty() && summary.valueText != "—") {
                    withStyle(SpanStyle(fontSize = unitSize, fontWeight = FontWeight(450), color = c.soft)) {
                        append(" ${metric.unit}")
                    }
                }
            },
            Modifier.k("$tag.value"),
            style = type(18, 460, valueColor, leading = 1.25f),
            maxLines = 1,
            softWrap = false,
        )
        Spark(
            points = baseSpark,
            color = valueColor,
            focusPoints = focusSpark,
            focusColor = focusColor,
            active = expanded,
            modifier = Modifier.fillMaxWidth().alpha(if (late) 0.55f else 1f).k("$tag.spark"),
        )
    }
}

@Composable
private fun ExpandedMetricCard(
    metric: MetricId,
    summary: MetricSummary,
    machine: Machine,
    range: MetricRange,
    now: Long,
    onClose: () -> Unit,
    onOpenDetail: (String, Rect?) -> Unit,
) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(10.dp)
    val instanceIds = remember(machine.instances) { machine.instances.mapTo(HashSet()) { it.id } }

    Box(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 10.dp)) {
        Column(
            Modifier.fillMaxWidth()
                .background(c.surface, shape)
                .border(1.dp, c.line, shape)
                .k("mexp")
                .padding(14.dp),
        ) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Column(Modifier.weight(1f)) {
                    BasicText(metric.label, Modifier.k("mexp.title"), style = type(14, 600, c.ink))
                    BasicText(metric.note.wrappable(), Modifier.padding(top = 2.dp).k("mexp.note"), style = type(12, 450, c.soft, leading = 1.45f))
                }
                IconBtn(
                    glyph = Glyph.CROSS,
                    label = "收起指标详图",
                    onClick = onClose,
                    size = 16.dp,
                    modifier = Modifier.offset(x = 10.dp, y = (-8).dp).k("mexp.close"),
                )
            }

            MetricPlot(
                lines = summary.lines,
                metric = metric,
                range = range,
                now = now,
                modifier = Modifier.padding(top = 10.dp),
            )

            Column(Modifier.fillMaxWidth().padding(top = 10.dp).edgeLine(c.line, top = true)) {
                if (summary.lines.isEmpty()) {
                    BasicText("暂无数据", Modifier.padding(top = 10.dp), style = type(13, 450, c.soft))
                } else {
                    summary.lines.forEachIndexed { idx, line ->
                        val ink = metricLineColor(c, line, idx, summary.lines.size)
                        val isInst = metric.instanceScoped && line.id in instanceIds
                        val valueLabel = if (metric.unit.isNotEmpty() && line.valueText != "—") {
                            "${line.valueText} ${metric.unit}"
                        } else {
                            line.valueText
                        }
                        var bounds by remember { mutableStateOf<Rect?>(null) }
                        val source = remember { MutableInteractionSource() }
                        val pressed by source.collectIsPressedAsState()
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 44.dp)
                                .then(if (idx > 0) Modifier.edgeLine(c.line, top = true) else Modifier)
                                .then(if (isInst) {
                                    Modifier.trackBounds { bounds = it }
                                        .background(if (pressed) c.wash else Color.Transparent)
                                        .semantics { contentDescription = "${line.label} $valueLabel，查看详情" }
                                        .clickable(source, null, role = Role.Button) { onOpenDetail(line.id, bounds) }
                                } else Modifier)
                                .k("mexp.row.$idx")
                                .padding(vertical = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(Modifier.size(10.dp, 3.dp).background(ink, RoundedCornerShape(2.dp)))
                            BasicText(
                                line.label.wrappable(),
                                Modifier.weight(1f).k("mexp.row.$idx.name"),
                                style = type(13.5f, 450, c.ink, leading = 1.4f),
                            )
                            BasicText(
                                valueLabel,
                                Modifier.k("mexp.row.$idx.val"),
                                style = type(13.5f, 600, c.ink, leading = 1.4f),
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
}
