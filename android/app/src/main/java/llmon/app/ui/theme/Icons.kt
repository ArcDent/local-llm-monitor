package llmon.app.ui.theme

import androidx.compose.animation.core.withInfiniteAnimationFrameNanos
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.*
import androidx.compose.foundation.layout.Box
import androidx.compose.ui.graphics.graphicsLayer
import llmon.app.ui.frame.speedScale
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import llmon.app.core.RunState

private fun path(d: String) = PathParser().parsePathString(d).toPath()

enum class Glyph(d: String) {
    MENU_DOWN("M4 6L12 6L8 11Z"),
    TRYING("M10.5 6A4.5 4.5 0 1 1 6 1.5"),
    ARROW_UP("M8 12.8V3.5M4.2 7.2L8 3.4L11.8 7.2"),
    ARROW_DOWN("M8 3.2V12.5M4.2 8.8L8 12.6L11.8 8.8"),
    DOWN("M4 6l4 4 4-4"),
    RIGHT("M6 4l4 4-4 4"),
    LEFT("M10 3.5L5.5 8l4.5 4.5"),
    MORE("M3.4 8h.01M8 8h.01M12.6 8h.01"),
    CHECK("M3 8.6l3.2 3.2L13 4.6"),
    CROSS("M4 4l8 8M12 4l-8 8"),
    ALERT("M8 2.8v6.4M8 12.8v.1"),
    SETTINGS("M2 4.8h6.2M12 4.8h2M2 11.2h2M7.8 11.2H14M10.1 2.9a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8M5.9 9.3a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8"),
    RESTART("M12.5 8a4.5 4.5 0 1 1-1.4-3.3M12.6 2.6v2.6H10"),
    PLAY("M5.4 3.7l6.8 4.3-6.8 4.3z"),
    STOP("M4.5 4.5h7v7h-7z"),
    GPU("M1.6 2.8v10.4M1.6 4.6h11.6a1 1 0 0 1 1 1v4.6a1 1 0 0 1-1 1H1.6M4.6 11.2v1.8M8.2 11.2v1.8M9.8 6a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8"),
    FIND("M7 2.6a4.4 4.4 0 1 1 0 8.8 4.4 4.4 0 0 1 0-8.8M10.3 10.3l3.2 3.2"),
    BROKEN("M1.5 8h3.6M7 8h2M10.9 8h3.6"),
    OPS("M2.5 3.4a.9.9 0 0 1 .9-.9h3.2a.9.9 0 0 1 .9.9v3.2a.9.9 0 0 1-.9.9H3.4a.9.9 0 0 1-.9-.9zM8.5 3.4a.9.9 0 0 1 .9-.9h3.2a.9.9 0 0 1 .9.9v3.2a.9.9 0 0 1-.9.9H9.4a.9.9 0 0 1-.9-.9zM2.5 9.4a.9.9 0 0 1 .9-.9h3.2a.9.9 0 0 1 .9.9v3.2a.9.9 0 0 1-.9.9H3.4a.9.9 0 0 1-.9-.9zM11 8.6v4.8M8.6 11h4.8"),
    PLUS("M8 3v10M3 8h10"),
    EDIT("M10.9 3l2.1 2.1-7.4 7.4-2.7.6.6-2.7zM9.4 4.5l2.1 2.1"),
    COPY("M6 5.5V3.5a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1V9a1 1 0 0 1-1 1h-2M3.5 6H9a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1"),
    UP("M8 12.8V3.5M4.2 7.2L8 3.4l3.8 3.8"),
    DOWN_ARROW("M8 3.2v9.3M4.2 8.8L8 12.6l3.8-3.8"),
    SLIDERS("M2.5 5h11M2.5 11h11M6 3.2v3.6M10.5 9.2v3.6");

    internal val outline = path(d)
}

@Composable
fun Icon(glyph: Glyph, size: Dp = if (glyph == Glyph.TRYING) 12.dp else 16.dp,
         color: Color = if (glyph == Glyph.TRYING) LocalColors.current.soft else LocalColors.current.ink) {
    Canvas(Modifier.size(size)) {
        val unit = if (glyph == Glyph.TRYING) 12 else 16
        scale(this.size.width / unit, pivot = Offset.Zero) {
            when (glyph) {
                Glyph.MENU_DOWN -> drawPath(glyph.outline, color)
                Glyph.MORE -> {
                    drawCircle(color, 1f, Offset(3.4f, 8f))
                    drawCircle(color, 1f, Offset(8f, 8f))
                    drawCircle(color, 1f, Offset(12.6f, 8f))
                }
                else -> drawPath(glyph.outline, color, style = Stroke(1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            }
        }
    }
}

@Composable
fun TryingRing(visible: Boolean, size: Dp = 12.dp, color: Color = LocalColors.current.soft) {
    val spinning = visible && rememberCoroutineScope().speedScale > 0f
    var degrees by remember(spinning) { mutableFloatStateOf(0f) }
    if (spinning) LaunchedEffect(Unit) {
        var last = withInfiniteAnimationFrameNanos { it }
        while (speedScale > 0f) {
            val now = withInfiniteAnimationFrameNanos { it }
            if (speedScale > 0f) degrees = (degrees + (now - last) / 1_040_000_000f * 360f / speedScale) % 360f
            last = now
        }
        degrees = 0f
    }
    Box(Modifier.graphicsLayer { rotationZ = degrees }) { Icon(Glyph.TRYING, size, color) }
}

private val wave = path("M3.02 10.54C4.71 9.51 6.64 8.91 8.78 8.91S13.93 10.97 16.5 10.97S19.51 10.63 20.9 10.11A9.1 9.1 0 1 1 3.02 10.54Z")
private val water = path("M3.1 13.89C4.71 12.86 6.64 12.26 8.78 12.26S13.93 14.32 16.5 14.32S19.51 13.89 21.01 13.29A9.1 9.1 0 0 1 3.1 13.89Z")
private val ring = path("M19.6 6.06A9.65 9.65 0 1 1 14.98 2.82")

@Composable
fun Brand(size: Dp = 20.dp, mono: Boolean = false, color: Color = LocalColors.current.ink) {
    Canvas(Modifier.size(size)) {
        scale(this.size.width / 24, pivot = Offset.Zero) {
            drawPath(wave, if (mono) color.copy(alpha = .42f) else Color(0xFFA79CFF))
            drawPath(water, if (mono) color else Color(0xFF5B67F0))
            drawPath(ring, color, style = Stroke(2.7f, cap = StrokeCap.Round))
        }
    }
}

private val half = path("M6 2.1a3.9 3.9 0 0 1 0 7.8z")
private val cross = path("M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8")
private val broken = path("M1 6h2.6M5 6h2M8.4 6H11")
private val dash = path("M2.4 6h7.2")

@Composable
fun StateMark(state: RunState) {
    val c = LocalColors.current
    Canvas(Modifier.size(12.dp)) {
        scale(size.width / 12, pivot = Offset.Zero) {
            val stroke = Stroke(1.9f, cap = StrokeCap.Round)
            when (state) {
                RunState.RUNNING -> drawCircle(c.good, 4.2f, Offset(6f, 6f))
                RunState.STARTING, RunState.STOPPED -> {
                    val starting = state == RunState.STARTING
                    drawCircle(if (starting) c.warn else c.soft, 3.9f, Offset(6f, 6f), style = Stroke(1.6f))
                    if (starting) drawPath(half, c.warn)
                }
                RunState.FAILED -> drawPath(cross, c.bad, style = stroke)
                RunState.DISCONNECTED -> drawPath(broken, c.warn, style = stroke)
                RunState.UNAVAILABLE -> drawPath(dash, c.soft, style = stroke)
            }
        }
    }
}
