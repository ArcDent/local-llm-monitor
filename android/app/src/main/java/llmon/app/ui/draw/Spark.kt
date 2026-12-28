package llmon.app.ui.draw

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.unit.dp
import kotlin.math.roundToLong
import llmon.app.core.*
import llmon.app.ui.k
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
            if (!hasNext) lineTo((x + 0.5f).coerceAtMost(width), y)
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

@Composable
fun Spark(
    points: List<Double?>,
    color: Color,
    focusPoints: List<Double?>? = null,
    focusColor: Color? = null,
    modifier: Modifier = Modifier,
    active: Boolean = false,
) {
    val c = LocalColors.current
    Box(
        modifier.fillMaxWidth().height(28.dp).drawWithCache {
            val w = size.width / density
            val h = size.height / density
            val focus = focusPoints?.takeIf { focusColor != null && it.any { v -> v != null && v.isFinite() } }
            val range = if (focus != null) sparkRange(points, focus) else sparkRange(points)
            val mainPath = range?.let { (lo, hi) -> sparkPath(points, lo, hi, w, h) }
            val focusPath = if (focus != null && range != null) sparkPath(focus, range.first, range.second, w, h) else null
            val dash = PathEffect.dashPathEffect(floatArrayOf(3f, 4f))
            val mainStroke = Stroke(1.35f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val focusStroke = Stroke(2f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            onDrawBehind {
                scale(density, Offset.Zero) {
                    val baseY = h - 1f
                    drawLine(
                        color = if (active) c.accent else c.line,
                        start = Offset(0f, baseY),
                        end = Offset(w, baseY),
                        strokeWidth = if (active) 2f else 1f,
                    )
                    if (mainPath == null && focusPath == null) {
                        val mid = h / 2f
                        drawLine(c.line, Offset(0f, mid), Offset(w, mid), strokeWidth = 1f, alpha = 0.7f, pathEffect = dash)
                    } else {
                        if (mainPath != null) {
                            drawPath(mainPath, color, alpha = if (focusPath != null) 0.32f else 1f, style = mainStroke)
                        }
                        if (focusPath != null && focusColor != null) {
                            drawPath(focusPath, focusColor, alpha = 1f, style = focusStroke)
                        }
                    }
                }
            }
        },
    )
}

@Composable
fun MetricPlot(
    lines: List<MetricLine>,
    metric: MetricId,
    range: MetricRange,
    now: Long,
    modifier: Modifier = Modifier,
) {
    val c = LocalColors.current
    val zone = LocalClock.current.zone
    val rawRange = sparkRange(*lines.map { it.points }.toTypedArray())
    val bounds = rawRange?.let { (lo, hi) -> metricPlotBounds(metric, lo, hi) }
    val tickStyle = type(11, 600, c.soft, leading = 1.1f)
    val axisStyle = type(12, 500, c.soft, leading = 1f)

    Column(modifier.fillMaxWidth()) {
        Box(Modifier.fillMaxWidth().height(100.dp).k("mexp.plot")) {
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
                            Modifier.background(c.surface.copy(alpha = 0.85f), RoundedCornerShape(3.dp))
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
        Row(
            Modifier.fillMaxWidth().padding(top = 4.dp).height(16.dp),
            Arrangement.SpaceBetween,
            Alignment.CenterVertically,
        ) {
            BasicText(Words.clock(now - range.durationMs, zone), Modifier.k("mexp.axis.0"), style = axisStyle, maxLines = 1, softWrap = false)
            BasicText(Words.clock(now - range.durationMs / 2, zone), Modifier.k("mexp.axis.1"), style = axisStyle, maxLines = 1, softWrap = false)
            BasicText("现在", Modifier.k("mexp.axis.2"), style = axisStyle, maxLines = 1, softWrap = false)
        }
    }
}
