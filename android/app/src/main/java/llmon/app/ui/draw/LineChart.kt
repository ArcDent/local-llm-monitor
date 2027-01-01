package llmon.app.ui.draw

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.unit.dp
import llmon.app.ui.theme.LocalColors

internal fun lineY(v: Double, low: Double, high: Double) = ((1 - (v - low) / (high - low)) * 74 + 3).toFloat()

internal fun curve(values: List<Double?>, low: Double, high: Double, width: Float) = Path().apply {
    var pen = false
    values.forEachIndexed { i, v ->
        if (v != null && v.isFinite()) {
            val x = i * width / maxOf(1, values.lastIndex)
            val y = lineY(v.coerceIn(low, high), low, high)
            if (pen) lineTo(x, y) else moveTo(x, y)
        }
        pen = v?.isFinite() == true
    }
}

@Composable
fun LineChart(values: List<Double?>, low: Double, high: Double, limit: Double? = null, modifier: Modifier = Modifier, offline: Boolean = false) {
    val c = LocalColors.current
    Box(modifier.fillMaxWidth().height(80.dp).drawWithCache {
        val w = size.width / density
        val path = curve(values, low, high, w)
        val dash = PathEffect.dashPathEffect(floatArrayOf(2f, 5f))
        onDrawBehind {
            scale(density, Offset.Zero) {
                for (y in 3..77 step 37) drawLine(c.line, Offset(0f, y.toFloat()), Offset(w, y.toFloat()), 1f)
                if (limit != null && limit < high) {
                    val y = lineY(limit, low, high)
                    drawLine(c.warn, Offset(0f, y), Offset(w, y), 1.5f, pathEffect = dash)
                }
                drawPath(path, if (offline) c.soft else c.ink, style = Stroke(2f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            }
        }
    })
}
