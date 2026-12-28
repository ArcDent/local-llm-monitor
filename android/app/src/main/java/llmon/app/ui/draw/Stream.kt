package llmon.app.ui.draw

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.*
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import kotlin.math.*
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.speedScale
import llmon.app.ui.parts.flow

class Lane(
    val color: Color,
    val series: List<Double?>,
    val past: List<Double?> = emptyList(),
    val focused: Boolean? = null,
)

internal fun List<Double?>.mean(radius: Int) = List(size) { i ->
    val start = maxOf(i - radius, 0)
    val end = minOf(i + radius, lastIndex)
    var sum = 0.0
    for (j in start..end) sum += this[j] ?: 0.0
    sum / (end - start + 1)
}

internal data class ThreadPath(val path: Path, val ink: Color, val alpha: Float, val laneIndex: Int = 0)
internal data class StreamPlot(val paths: List<ThreadPath>, val high: Double, val tall: Float)
// 和网页一样平均两遍，读不到的按 0 算，一束的两头因此慢慢收成尖。
private fun List<Double?>.soft() = mean(3).mean(3)

private data class Edge(val x: Float, val y: Double, val thick: Double, val fade: Double) {
    fun at(t: Double) = (y + thick * t).toFloat()
}

private fun threads(edges: Array<Edge?>, ink: Color, laneIndex: Int): List<ThreadPath> {
    val bins = arrayOfNulls<Path>(7)
    // 新线插在旧线中间，吞吐变化时原来的线不必改位置。
    for (level in 0..6) {
        val parts = 1 shl maxOf(0, level - 1)
        for (k in (if (level == 0) 0 else 1)..parts step 2) {
            val at = k.toDouble() / parts
            var pen = 0
            for (i in 1 until edges.size) {
                val a = edges[i - 1]; val b = edges[i]
                if (a == null || b == null) { pen = 0; continue }
                val shade = when (level) {
                    0 -> 1.0
                    1 -> minOf(1.0, b.thick / 3)
                    else -> ((b.thick / parts - 2.3) / 2).coerceIn(0.0, 1.0) * .86
                }
                val bin = (shade * b.fade * 6).roundToInt()
                if (bin > 0) {
                    val path = bins[bin] ?: Path().also { bins[bin] = it }
                    if (pen != bin) path.moveTo(a.x, a.at(at))
                    path.lineTo(b.x, b.at(at))
                }
                pen = bin
            }
        }
    }
    return bins.mapIndexedNotNull { i, path -> path?.let { ThreadPath(it, ink, i / 6f, laneIndex) } }
}

internal fun streamPlot(
    lanes: List<Lane>, width: Float, height: Float, previous: Double,
    lineScale: (Double) -> Double = { it },
): StreamPlot {
    val n = lanes.maxOf { it.past.size + it.series.size }
    val span = maxOf(2, lanes.maxOf { it.series.size }.takeIf { it > 1 } ?: 90)
    val raw = lanes.map { List(n - it.past.size - it.series.size) { null } + it.past + it.series }
    val avg = raw.map { it.soft() }
    val here = raw.map { lane -> lane.map { if (it == null) 0.0 else 1.0 }.soft() }
    val peak = maxOf(10.0, (0 until n).maxOfOrNull { i -> avg.sumOf { it[i] } } ?: 0.0)
    val step = 10.0.pow(floor(log10(peak)))
    val high = if (peak > previous || peak < previous * .45) ceil(peak / step * 2) / 2 * step else previous
    val gap = if (lanes.size > 6) 3 else 7
    val available = maxOf(8f, height - 14 - gap * (lanes.size - 1))
    val scale = lineScale(available / high)
    val edges = lanes.map { arrayOfNulls<Edge>(n) }
    for (i in 0 until n) {
        val x = (i - n + span) * width / (span - 1)
        // 间隔也跟着慢慢张开，实例开始或停下时，旁边的线缓缓让位，不会挤成一堵墙。
        var y = height / 2 - (lanes.indices.sumOf { avg[it][i] * scale + gap * here[it][i] } - gap) / 2
        for (k in lanes.indices) {
            val thick = avg[k][i] * scale
            if (here[k][i] > 0) edges[k][i] = Edge(x, y, thick, minOf(1.0, here[k][i] * 3))
            y += thick + gap * here[k][i]
        }
    }
    return StreamPlot(lanes.indices.flatMap { threads(edges[it], lanes[it].color, it) }, high, available / 2)
}

@Composable
fun Stream(
    lanes: List<Lane>,
    height: Dp,
    shift: Int,
    modifier: Modifier = Modifier,
    focusLane: Lane? = null,
    label: String = "最近 15 分钟的生成吞吐",
) {
    val high = remember { doubleArrayOf(0.0) }
    val scale = remember { doubleArrayOf(0.0) }
    val from = remember(shift) { scale[0] }
    val still = rememberCoroutineScope().speedScale == 0f
    val animate = !still && from > 0.0
    val slide = remember(shift) { Progress(if (animate) 1f else 0f) }
    LaunchedEffect(slide) { slide.go(this, 0f) }
    val laneAlphaStates = lanes.mapIndexed { idx, lane ->
        key(idx) {
            animateFloatAsState(
                targetValue = if (lane.focused == false) 0.22f else 1f,
                animationSpec = if (still) snap() else tween(TURN, easing = flow),
            )
        }
    }
    val latestLanes by rememberUpdatedState(lanes)
    val data = remember(lanes.map { Triple(it.color, it.series, it.past) }) { lanes }
    val focusData = remember(focusLane?.color, focusLane?.series, focusLane?.past) { focusLane }
    Box(modifier.fillMaxWidth().height(height).semantics { contentDescription = label }
        .drawWithCache {
            if (data.isEmpty()) return@drawWithCache onDrawBehind { }
            val w = size.width / density; val h = size.height / density
            val points = data.maxOf { it.past.size }
            val span = maxOf(2, data.maxOf { it.series.size }.takeIf { it > 1 } ?: 90)
            val plot = streamPlot(data, w, h, high[0]) { target ->
                // 只在换刻度时逐帧重画线束。
                scale[0] = if (from == target || from == 0.0) target else target + (from - target) * slide.now
                scale[0]
            }
            high[0] = plot.high
            val focusPlot = focusData?.let { streamPlot(listOf(it), w, h, 0.0) }
            val baseStroke = Stroke(1.1f, join = StrokeJoin.Round)
            val focusStroke = Stroke(1.3f, join = StrokeJoin.Round)
            onDrawBehind {
                scale(density, Offset.Zero) {
                    clipRect(0f, 0f, w, h) {
                        translate(left = slide.now * points * w / (span - 1)) {
                            val current = latestLanes
                            for (p in plot.paths) {
                                val mul = laneAlphaStates.getOrNull(p.laneIndex)?.value ?: 1f
                                val stroke = if (current.getOrNull(p.laneIndex)?.focused == true) focusStroke else baseStroke
                                drawPath(p.path, p.ink, (p.alpha * mul).coerceIn(0f, 1f), style = stroke)
                            }
                            if (focusPlot != null) {
                                for (p in focusPlot.paths) {
                                    drawPath(p.path, p.ink, p.alpha, style = focusStroke)
                                }
                            }
                        }
                    }
                }
            }
        })
}
