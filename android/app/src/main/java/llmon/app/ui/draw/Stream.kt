package llmon.app.ui.draw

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
import llmon.app.ui.frame.speedScale
import llmon.app.ui.parts.FLOW

class Lane(
    val color: Color,
    val series: List<Double?>,
    val past: List<Double?> = emptyList(),
    val focused: Boolean? = null,
    val id: String = "",
)

internal fun List<Double?>.mean(radius: Int) = List(size) { i ->
    val start = maxOf(i - radius, 0)
    val end = minOf(i + radius, lastIndex)
    var sum = 0.0
    for (j in start..end) sum += this[j]?.takeIf { it.isFinite() } ?: 0.0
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
    val here = raw.map { lane -> lane.map { if (it?.isFinite() == true) 1.0 else 0.0 }.soft() }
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
            val thick = maxOf(if (here[k][i] > .15) 2.2 else 0.0, avg[k][i] * scale)
            if (raw[k][i]?.isFinite() == true && here[k][i] > 0) edges[k][i] = Edge(x, y, thick, minOf(1.0, here[k][i] * 3))
            y += thick + gap * here[k][i]
        }
    }
    return StreamPlot(lanes.indices.flatMap { threads(edges[it], lanes[it].color, it) }, high, available / 2)
}

// 合计之外的彩色束只占自身吞吐对应的高度，横纵轴均取自合计图。
internal fun overlayPaths(lane: Lane, width: Float, height: Float, span: Int, scale: Double): List<ThreadPath> {
    val raw = lane.past + lane.series
    val avg = raw.soft()
    val edges = Array(raw.size) { i ->
        val x = (i - raw.size + span) * width / (span - 1)
        val thick = maxOf(2.2, avg[i] * scale)
        if (raw[i]?.isFinite() == true) Edge(x, (height - thick) / 2, thick, 1.0) else null
    }
    return threads(edges, lane.color, 0)
}

@Composable
internal fun flowLevel(on: Boolean): Progress {
    val goal = if (on) 1f else 0f
    val still = rememberCoroutineScope().speedScale == 0f
    val progress = remember(still, if (still) goal else null) { Progress(goal) }
    LaunchedEffect(goal, still) { if (still) progress.set(goal) else progress.go(this, goal, 180, FLOW) }
    return progress
}

private class Overlay(var lane: Lane, val alpha: Progress)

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
    val slide = remember(shift) { Progress(if (!still && from > 0.0) 1f else 0f) }
    LaunchedEffect(slide, still) { if (still) slide.set(0f) else slide.go(this, 0f) }
    val strengths by rememberUpdatedState(lanes.mapIndexed { index, lane ->
        key(lane.id.ifEmpty { index.toString() }) {
            val alpha = flowLevel(lane.focused != false)
            val line = flowLevel(lane.focused == true)
            alpha to line
        }
    })
    val overlays = remember(still) { mutableStateMapOf<String, Overlay>().apply {
        if (focusLane != null) put(focusLane.id, Overlay(focusLane, Progress(1f)))
    } }
    val scope = rememberCoroutineScope()
    LaunchedEffect(focusLane?.id, still) {
        if (focusLane != null) overlays.getOrPut(focusLane.id) { Overlay(focusLane, Progress()) }
        for ((id, entry) in overlays.toMap()) {
            val active = id == focusLane?.id
            entry.alpha.go(scope, if (active) 1f else 0f, 180) { if (!active) overlays.remove(id) }
        }
    }
    if (focusLane != null) SideEffect { overlays[focusLane.id]?.lane = focusLane }
    val over = overlays.map { (id, entry) -> (focusLane?.takeIf { id == it.id } ?: entry.lane) to entry.alpha }
    val data = remember(lanes.map { Triple(it.color, it.series, it.past) }) { lanes }
    Box(modifier.fillMaxWidth().height(height).semantics { contentDescription = label }.drawWithCache {
        if (data.isEmpty()) return@drawWithCache onDrawBehind { }
        val w = size.width / density - 2f
        val h = size.height / density
        val points = data.maxOf { it.past.size }
        val span = maxOf(2, data.maxOf { it.series.size }.takeIf { it > 1 } ?: 90)
        val plot = streamPlot(data, w, h, high[0]) { target ->
            scale[0] = if (from == target || from == 0.0) target else target + (from - target) * (if (still) 0f else slide.now)
            scale[0]
        }
        high[0] = plot.high
        val extra = over.map { (lane, alpha) -> overlayPaths(lane, w, h, span, scale[0]) to alpha }
        val focusStroke = Stroke(1.3f, join = StrokeJoin.Round)
        onDrawBehind {
            scale(density, Offset.Zero) {
                clipRect(0f, 0f, w + 1.5f, h) {
                    translate(left = if (still) 0f else slide.now * points * w / (span - 1)) {
                        val strokes = strengths.map { (_, line) -> Stroke(1.1f + .2f * line.now, join = StrokeJoin.Round) }
                        for (p in plot.paths) {
                            val alpha = .24f + .76f * strengths[p.laneIndex].first.now
                            drawPath(p.path, p.ink, p.alpha * alpha, style = strokes[p.laneIndex])
                        }
                        for ((paths, alpha) in extra) for (p in paths) {
                            drawPath(p.path, p.ink, p.alpha * alpha.now, style = focusStroke)
                        }
                    }
                }
            }
        }
    })
}
