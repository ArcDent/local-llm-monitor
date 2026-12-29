package llmon.app.ui.draw

import androidx.compose.animation.core.LinearEasing
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import kotlin.math.ceil
import kotlin.math.roundToLong
import llmon.app.core.*
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.FLOW
import llmon.app.ui.theme.*

internal fun sparkRange(vararg lists: List<Double?>): Pair<Double, Double>? {
    var lo = Double.POSITIVE_INFINITY
    var hi = Double.NEGATIVE_INFINITY
    for (list in lists) {
        for (v in list) {
            if (v != null && v.isFinite()) {
                if (v < lo) lo = v
                if (v > hi) hi = v
            }
        }
    }
    return if (lo <= hi) lo to hi else null
}

internal fun sparkPath(
    points: List<Double?>,
    lo: Double,
    hi: Double,
    width: Float,
    height: Float,
    padTop: Float = 3f,
    padBottom: Float = 4f,
): Path = Path().apply {
    if (points.isEmpty() || width <= 0f || height <= 0f) return@apply
    val span = hi - lo
    val usableH = maxOf(1f, height - padTop - padBottom)
    fun yOf(v: Double): Float = if (span <= 1e-9) {
        padTop + usableH / 2f
    } else {
        val ratio = ((v - lo) / span).coerceIn(0.0, 1.0)
        padTop + ((1.0 - ratio) * usableH).toFloat()
    }
    val denom = maxOf(1, points.lastIndex)
    var pen = false
    for (i in points.indices) {
        val v = points[i]
        if (v == null || !v.isFinite()) {
            pen = false
            continue
        }
        val x = if (points.size == 1) width / 2f else i * width / denom
        val y = yOf(v)
        val hasNext = i + 1 < points.size && points[i + 1]?.isFinite() == true
        if (pen) {
            lineTo(x, y)
        } else {
            moveTo(x, y)
            if (!hasNext) lineTo(if (x == width) x - .5f else x + .5f, y)
        }
        pen = true
    }
}

internal fun metricPlotBounds(metric: MetricId, lo: Double, hi: Double): Pair<Double, Double> {
    if (hi - lo <= 1e-9) {
        return when {
            metric == MetricId.GPU || metric == MetricId.KV_RATIO -> 0.0 to 1.0
            lo > 0.0 -> 0.0 to (lo * 2.0)
            else -> 0.0 to 1.0
        }
    }
    val pad = (hi - lo) * 0.08
    val pLo = maxOf(0.0, lo - pad)
    val pHi = if (metric == MetricId.GPU || metric == MetricId.KV_RATIO) minOf(1.0, hi + pad) else hi + pad
    return pLo to pHi
}

internal fun formatMetricTick(metric: MetricId, value: Double): String = when (metric) {
    MetricId.GPU, MetricId.KV_RATIO -> "${(value * 100.0).roundToLong()}%"
    MetricId.VRAM, MetricId.MEMORY -> {
        val gib = Words.tenth(value / 1073741824.0).removeSuffix(".0")
        "$gib GiB"
    }
    MetricId.TTFT, MetricId.ITL -> {
        val (num, unit) = Words.millis(value)
        "$num$unit"
    }
    MetricId.CPU -> if (value < 0.05) "0核" else "${Words.tenth(value).removeSuffix(".0")}核"
    MetricId.GENERATION_SPEED, MetricId.PROMPT_THROUGHPUT -> Words.tokens(value)
    MetricId.POWER -> "${value.roundToLong()}W"
    MetricId.TEMP -> "${value.roundToLong()}°C"
    MetricId.REQUESTS_PROCESSING, MetricId.REQUESTS_QUEUED -> value.roundToLong().toString()
}

internal fun metricLineColor(c: Colors, line: MetricLine, index: Int, total: Int): Color = when {
    line.colorIndex != null -> c.lanes[(line.colorIndex - 1).mod(c.lanes.size)]
    total > 1 -> c.lanes[index.mod(c.lanes.size)]
    else -> c.ink
}

internal data class FocusFrame<out T>(val item: T?, val amount: Float)

// 共用一只 180ms 时钟，交接点不受普通过渡 120ms 下限影响。
@Composable
internal fun <T> focusFrame(item: T?, id: (T) -> String): FocusFrame<T> {
    val still = rememberCoroutineScope().speedScale == 0f
    val goal = if (item == null) 0f else 1f
    val last = remember { arrayOf(FocusFrame(item, goal)) }
    val start = remember(item?.let(id), still) { last[0] }
    val t = remember(start, item?.let(id), still) { Progress(if (still || start == FocusFrame(item, goal)) 1f else 0f) }
    LaunchedEffect(t) { t.go(this, 1f, 180, LinearEasing) }
    val frame = focusAt(start, item, t.now, id)
    SideEffect { last[0] = frame }
    return frame
}

internal fun <T> focusAt(start: FocusFrame<T>, item: T?, p: Float, id: (T) -> String): FocusFrame<T> {
    val goal = if (item == null) 0f else 1f
    val switch = item != null && start.item != null && id(start.item) != id(item)
    return when {
        p == 1f -> FocusFrame(item, goal)
        switch && p < .4f -> FocusFrame(start.item, start.amount * (1 - FLOW.transform(p / .4f)))
        switch -> FocusFrame(item, FLOW.transform((p - .4f) / .6f))
        else -> FocusFrame(item ?: start.item, start.amount + (goal - start.amount) * FLOW.transform(p))
    }
}

private data class FocusCurve(val id: String, val points: List<Double?>, val color: Color)

@Composable
fun Spark(
    points: List<Double?>,
    color: Color,
    focusPoints: List<Double?>? = null,
    focusColor: Color? = null,
    modifier: Modifier = Modifier,
    focusId: String? = null,
    background: Color = LocalColors.current.surface,
) {
    val c = LocalColors.current
    val curve = if (focusPoints != null && focusColor != null)
        FocusCurve(focusId ?: focusColor.toString(), focusPoints, focusColor) else null
    val q = flowLevel(curve != null)
    val frame = focusFrame(curve) { it.id }
    val focus = frame.item
    val high = maxOf(1.0, sparkRange(points, focus?.points.orEmpty())?.second ?: 0.0) * 1.08
    val ink by rememberUpdatedState(srgbLerp(color, c.soft, q))
    val base by rememberUpdatedState(background)
    val amount by rememberUpdatedState(q)
    Box(modifier.fillMaxWidth().height(30.dp).drawWithCache {
        val w = size.width / density
        val h = size.height / density
        val path = sparkPath(points, 0.0, high, w, h, padBottom = 3f)
        val solid = Stroke(1.5f, cap = StrokeCap.Butt, join = StrokeJoin.Round)
        val dash = Stroke(1.5f, join = StrokeJoin.Round, pathEffect = PathEffect.dashPathEffect(floatArrayOf(4f, 3f)))
        val gap = Stroke(1.5f, join = StrokeJoin.Round, pathEffect = PathEffect.dashPathEffect(floatArrayOf(3f, 4f), 3f))
        onDrawBehind {
            scale(density, Offset.Zero) {
                drawLine(c.line, Offset(0f, h - .5f), Offset(w, h - .5f), 1f)
                if (amount == 0f) drawPath(path, ink, style = solid)
                else {
                    drawPath(path, ink, style = dash)
                    if (amount < 1f) drawPath(path, ink, alpha = 1 - amount, style = gap)
                }
            }
        }
    }) {
        if (focus != null) Box(Modifier.matchParentSize().graphicsLayer {
            compositingStrategy = CompositingStrategy.Offscreen
            alpha = frame.amount
        }.drawWithCache {
            val path = sparkPath(focus.points, 0.0, high, size.width / density, size.height / density, padBottom = 3f)
            val separate = Stroke(4f, join = StrokeJoin.Round)
            val stroke = Stroke(2f, join = StrokeJoin.Round)
            onDrawBehind {
                scale(density, Offset.Zero) {
                    drawPath(path, base, style = separate)
                    drawPath(path, focus.color, style = stroke)
                }
            }
        })
    }
}

internal fun crossesDay(end: Long, range: MetricRange, zone: ZoneId): Boolean =
    Instant.ofEpochMilli(end).atZone(zone).toLocalDate() != Instant.ofEpochMilli(end - range.durationMs).atZone(zone).toLocalDate()

internal fun snapshotTime(time: Long, zone: ZoneId, date: Boolean, separator: String = " "): String {
    val t = Instant.ofEpochMilli(time).atZone(zone)
    val prefix = if (date) "${t.monthValue}月${t.dayOfMonth}日$separator" else ""
    return prefix + Words.clock(time, zone)
}

@Composable
internal fun HistoryAxis(range: MetricRange, end: Long?, offline: Boolean, tag: String) {
    if (end == null) return
    val zone = LocalClock.current.zone
    val cross = crossesDay(end, range, zone)
    val dated = cross && offline
    val style = type(12, 500, LocalColors.current.soft, leading = 16f / 12)
    val fs = LocalDensity.current.fontScale
    val line = ceil(16 * fs).dp
    BoxWithConstraints(Modifier.fillMaxWidth().padding(start = if (tag == "stream") 20.dp else 0.dp, top = 4.dp, end = 2.dp)) {
        Row(Modifier.fillMaxWidth().height(if (dated) line * 2 else line), Arrangement.SpaceBetween, Alignment.CenterVertically) {
            BasicText(snapshotTime(end - range.durationMs, zone, dated, "\n"), Modifier.k("$tag.axis.0"), style = style)
            if (!cross && this@BoxWithConstraints.maxWidth >= (124 * fs + 16).dp) {
                BasicText(Words.clock(end - range.durationMs / 2, zone), Modifier.k("$tag.axis.1"), style = style)
            }
            BasicText(if (offline) snapshotTime(end, zone, dated, "\n") else "现在", Modifier.k("$tag.axis.2"),
                style = style.copy(textAlign = TextAlign.End))
        }
    }
}

@Composable
fun MetricPlot(
    lines: List<MetricLine>,
    metric: MetricId,
    range: MetricRange,
    now: Long?,
    modifier: Modifier = Modifier,
    offline: Boolean = false,
) {
    val c = LocalColors.current
    val rawRange = sparkRange(*lines.map { it.points }.toTypedArray())
    val bounds = rawRange?.let { (lo, hi) -> metricPlotBounds(metric, lo, hi) }
    val tickStyle = type(11, 600, c.soft, leading = 14f / 11)

    Column(modifier.fillMaxWidth()) {
        Box(Modifier.fillMaxWidth().height(84.dp).k("mexp.plot")) {
            Box(
                Modifier.matchParentSize().drawWithCache {
                    val w = size.width / density
                    val h = size.height / density
                    val dash = PathEffect.dashPathEffect(floatArrayOf(3f, 4f))
                    val stroke = Stroke(2f, cap = StrokeCap.Round, join = StrokeJoin.Round)
                    val curves = if (bounds == null) emptyList() else lines.mapIndexedNotNull { idx, line ->
                        if (line.points.none { it != null && it.isFinite() }) null
                        else sparkPath(line.points, bounds.first, bounds.second, w, h, padTop = 4f, padBottom = 4f) to
                            metricLineColor(c, line, idx, lines.size)
                    }
                    onDrawBehind {
                        scale(density, Offset.Zero) {
                            for (gy in floatArrayOf(4f, h / 2f, h - 4f)) {
                                drawLine(c.line, Offset(0f, gy), Offset(w, gy), strokeWidth = 1f)
                            }
                            if (curves.isEmpty()) {
                                drawLine(c.line, Offset(0f, h / 2f), Offset(w, h / 2f), strokeWidth = 1f, alpha = 0.7f, pathEffect = dash)
                            } else {
                                for ((path, ink) in curves) {
                                    drawPath(path, ink, style = stroke)
                                }
                            }
                        }
                    }
                },
            )
            if (bounds != null) {
                val (lo, hi) = bounds
                val mid = (lo + hi) / 2.0
                val ticks = listOf(formatMetricTick(metric, hi), formatMetricTick(metric, mid), formatMetricTick(metric, lo))
                Column(
                    Modifier.align(Alignment.CenterEnd).fillMaxHeight().padding(end = 2.dp),
                    Arrangement.SpaceBetween,
                    Alignment.End,
                ) {
                    ticks.forEachIndexed { idx, label ->
                        BasicText(
                            label,
                            Modifier.background(c.surface, RoundedCornerShape(3.dp))
                                .padding(horizontal = 3.dp, vertical = 1.dp)
                                .k("mexp.tick.$idx"),
                            style = tickStyle,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            }
        }
        HistoryAxis(range, now, offline, "mexp")
    }
}
