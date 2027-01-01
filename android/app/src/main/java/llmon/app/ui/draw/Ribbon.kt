package llmon.app.ui.draw

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.unit.dp
import kotlin.math.sin
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.speedScale
import llmon.app.ui.theme.LocalColors

private const val RibbonHeight = 96f

internal fun smooth(v: Double) = v.coerceIn(0.0, 1.0).let { it * it * (3 - 2 * it) }

internal fun ribbonPaths(series: List<Double?>, open: Double, width: Float): List<Path> {
    val avg = series.mean(1)
    val peak = maxOf(1.0, avg.maxOrNull() ?: 0.0)
    return List(9) { i ->
        val path = Path()
        var prev: Offset? = null
        for (k in series.indices) {
            if (series[k]?.isFinite() != true) {
                prev = null
                continue
            }
            val u = k.toDouble() / maxOf(1, series.lastIndex)
            val keep = 1 - smooth((u - .84) / .16) * (1 - open)
            val x = (u * width).toFloat()
            val y = (RibbonHeight / 2 + (sin(u * 7.3 + 1) * 3.2 + (i / 8.0 - .5) * (1.5 + avg[k] / peak * (RibbonHeight - 13))) * keep).toFloat()
            if (prev == null) path.moveTo(x, y) else {
                val m = (prev.x + x) / 2
                path.cubicTo(m, prev.y, m, y, x, y)
            }
            prev = Offset(x, y)
        }
        path
    }
}

// 缺样只挖掉相邻的线段，不移动其余采样点和收拢线尾的控制点。
internal fun ribbonGaps(series: List<Double?>, width: Float) = Path().apply {
    val step = width / maxOf(1, series.lastIndex)
    for (k in series.indices) if (series[k]?.isFinite() != true) {
        addRect(androidx.compose.ui.geometry.Rect((k - 1) * step, 0f, (k + 1) * step, RibbonHeight))
    }
}

@Composable
fun Ribbon(series: List<Double?>, color: Color, live: Boolean, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val goal = if (live) 1f else 0f
    val open = remember { Progress(goal) }
    val still = rememberCoroutineScope().speedScale == 0f
    LaunchedEffect(live, still) { if (still) open.set(goal) else open.go(this, goal) }
    Box(modifier.fillMaxWidth().height(RibbonHeight.dp).drawWithCache {
        val w = size.width / density
        val on = ribbonPaths(series, 1.0, w); val off = ribbonPaths(series, 0.0, w)
        val gaps = ribbonGaps(series, w)
        val scratch = Path()
        val stroke = Stroke(1.4f)
        onDrawBehind {
            val q = if (still) goal else open.now
            scale(density, Offset.Zero) {
                clipPath(gaps, ClipOp.Difference) {
                    for (i in on.indices) {
                        val path = when (q) {
                            1f -> on[i]
                            0f -> off[i]
                            else -> {
                                on[i].asAndroidPath().interpolate(off[i].asAndroidPath(), q, scratch.asAndroidPath())
                                scratch
                            }
                        }
                        drawPath(path, color, if (i == 0 || i == 8) 1f else .48f, style = stroke)
                    }
                }
                if (series.lastOrNull()?.isFinite() != true) return@scale
                val dot = Offset(w, RibbonHeight / 2 + sin(8.3f) * 3.2f * q)
                drawCircle(if (q < .5f) c.page else color, 4f, dot)
                if (q < .5f) drawCircle(c.soft, 3.25f, dot, style = Stroke(1.5f))
            }
        }
    })
}
