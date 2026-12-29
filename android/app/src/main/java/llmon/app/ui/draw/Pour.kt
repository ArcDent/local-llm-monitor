package llmon.app.ui.draw

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.*
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.speedScale
import llmon.app.ui.theme.*

internal data class PourState(val at: Double, val whenMs: Double, val amp: Double = .6, val t: Double = 0.0,
                              val goal: Double = at, val rate: Double = 0.0, val fast: Double = 0.0) {
    fun update(p: Double, now: Double): PourState {
        if (p <= goal || now <= whenMs) return copy(goal = p)
        val speed = rate + ((p - goal) / (now - whenMs) - rate) * .35
        return copy(goal = p, rate = speed, fast = maxOf(fast * .99, speed), whenMs = now)
    }

    fun step(dt: Double, now: Double, scale: Float = 1f): PourState {
        val lively = when {
            now - whenMs >= 700 * scale -> .18
            fast > 0 -> (.28 + .72 * rate / fast).coerceIn(.28, 1.0)
            else -> .6
        }
        val d = minOf(.05, dt) / scale
        return copy(t = t + d, at = at + (goal - at) * (1 - exp(-d / .14)), amp = amp + (lively - amp) * (1 - exp(-d / .22)))
    }
}

internal data class PourPlot(val head: Float, val tail: Float, val end: Float, val open: Double, val t: Double) {
    inline fun points(i: Int, emit: (Float, Float) -> Unit) {
        val count = maxOf(2, ceil(head / 5).toInt())
        for (k in 0..count) {
            val x = head.toDouble() * k / count
            val env = open * smooth(x / 30) * smooth((head - x) / 46)
            val y = 16 + env * ((i / 6.0 - .5) * 23 * (.64 + .36 * sin(x * .045 - t * 2.6)) +
                sin(x * .07 - t * 3.4) * 1.8)
            emit(x.toFloat(), y.toFloat())
        }
    }
}

internal fun pourPlot(w: Float, s: PourState, fold: Float, still: Boolean): PourPlot {
    val run = (s.t * 1.1 % 1.35 * w).toFloat()
    return PourPlot((4 + (w - 8) * s.at).toFloat(), (run - 44).coerceIn(0f, w), if (still) w else minOf(w, run),
        s.amp * (1 - fold), s.t)
}

@Composable
fun Pour(progress: Float, calm: Boolean, label: String, modifier: Modifier = Modifier, tall: Dp = 32.dp) {
    val c = LocalColors.current
    var visible by remember { mutableStateOf(false) }
    val still = rememberCoroutineScope().speedScale == 0f
    val goal = if (calm) 1f else 0f
    val fold = remember { Progress(goal) }
    var state by remember { mutableStateOf(PourState(progress.toDouble(), android.os.SystemClock.uptimeMillis().toDouble())) }
    LaunchedEffect(progress, still, visible) {
        val now = android.os.SystemClock.uptimeMillis().toDouble()
        state = when {
            still -> PourState(progress.toDouble(), now, .8)
            !visible -> PourState(progress.toDouble(), now)
            else -> state.update(progress.toDouble(), now)
        }
    }
    LaunchedEffect(calm, still, visible) {
        if (visible && !still) fold.go(this, goal) else fold.set(goal)
    }
    LaunchedEffect(visible, still) {
        if (visible && !still) {
            var last = withFrameNanos { it }
            while (speedScale > 0f) {
                val time = withFrameNanos { it }
                if (speedScale > 0f) state = state.step((time - last) / 1e9, android.os.SystemClock.uptimeMillis().toDouble(), speedScale)
                last = time
            }
        }
    }
    Box(modifier.widthIn(min = 96.dp).fillMaxWidth().height(tall).onVisibilityChanged(minFractionVisible = 0f) { visible = it }
        .semantics {
            contentDescription = label
            progressBarRangeInfo = if (calm) ProgressBarRangeInfo.Indeterminate else ProgressBarRangeInfo(progress, 0f..1f)
        }.drawWithCache {
            val path = Path()
            val stroke = Stroke(1.2f, join = StrokeJoin.Round)
            val w = size.width / density
            onDrawBehind {
                if (!visible) return@onDrawBehind
                val q = if (still) goal else fold.now
                val p = pourPlot(w, if (still) PourState(progress.toDouble(), 0.0, .8) else state, q, still)
                scale(density, size.height / 32, Offset.Zero) {
                    if (p.head < w - 5) drawLine(c.frame, Offset(p.head + 5, 16f), Offset(w, 16f), 1.2f)
                    if (q == 1f) drawLine(c.accent, Offset(0f, 16f), Offset(p.head, 16f), 1.2f)
                    else for (i in 0..6) {
                        path.rewind()
                        p.points(i) { x, y -> if (x == 0f) path.moveTo(x, y) else path.lineTo(x, y) }
                        drawPath(path, c.accent, if (i == 0 || i == 6) 1f else .5f, style = stroke)
                    }
                    if (!still && q > 0f) drawLine(c.accent, Offset(p.tail, 16f), Offset(p.end, 16f), 3f, StrokeCap.Round, alpha = q)
                    drawCircle(c.accent, 3.2f, Offset(p.head, 16f), alpha = 1 - q)
                }
            }
        })
}
