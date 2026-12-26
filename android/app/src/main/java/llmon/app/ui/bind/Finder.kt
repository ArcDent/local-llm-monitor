package llmon.app.ui.bind

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.flow

private val FinderBg = Color(0xFF20242E)
private val FinderShade = Color(0x99080612)
private val CornerOut = Color(0xCC0F0B20)
private val CornerIn = Color.White

private class RevealShape(private val fraction: Float) : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
        val dx = size.width * (1f - fraction) * 0.5f
        val dy = size.height * (1f - fraction) * 0.5f
        val r = with(density) { 8.dp.toPx() }
        return Outline.Rounded(RoundRect(Rect(dx, dy, size.width - dx, size.height - dy), CornerRadius(r)))
    }
}

private fun mix(a: Float, b: Float, t: Float) = a + (b - a) * t

private fun cornersPath(box: Rect, arm: Float, radius: Float): Path {
    val a = minOf(arm, box.width / 3f, box.height / 3f)
    val c = minOf(radius, a / 2f)
    val (l, t, r, b) = listOf(box.left, box.top, box.right, box.bottom)
    return Path().apply {
        moveTo(l, t + a); lineTo(l, t + c); arcTo(Rect(l, t, l + 2 * c, t + 2 * c), 180f, 90f, false); lineTo(l + a, t)
        moveTo(r - a, t); lineTo(r - c, t); arcTo(Rect(r - 2 * c, t, r, t + 2 * c), 270f, 90f, false); lineTo(r, t + a)
        moveTo(r, b - a); lineTo(r, b - c); arcTo(Rect(r - 2 * c, b - 2 * c, r, b), 0f, 90f, false); lineTo(r - a, b)
        moveTo(l + a, b); lineTo(l + c, b); arcTo(Rect(l, b - 2 * c, l + 2 * c, b), 90f, 90f, false); lineTo(l, b - a)
    }
}

@Composable
internal fun Finder(target: Rect?, modifier: Modifier = Modifier, entering: Boolean = false, preview: @Composable BoxScope.() -> Unit = {}) {
    val shape = RoundedCornerShape(10.dp)
    // 从别的画面直接打开扫码时，整页正在张开，取景孔不再单独张开一次。
    val nav = LocalNav.current
    val animate = nav.turn == null && rememberCoroutineScope().speedScale > 0f
    val reveal = remember { Animatable(if (animate) 0f else 1f) }
    val lock = remember { Animatable(0f) }
    var goal by remember { mutableStateOf<Rect?>(null) }

    LaunchedEffect(Unit) { reveal.animateTo(1f, tween(TURN, delayMillis = if (entering) 104 else 0, easing = flow)) }
    LaunchedEffect(target) {
        if (target == null) { goal = null; lock.snapTo(0f) } else {
            goal = target
            lock.snapTo(0f)
            lock.animateTo(1f, tween(180, easing = flow))
        }
    }

    Box(
        modifier.fillMaxWidth().height(350.dp).k("finder")
            .clip(if (reveal.value < 1f) RevealShape(reveal.value) else shape)
            .background(FinderBg, shape).semantics { contentDescription = "相机取景" },
    ) {
        Box(Modifier.fillMaxSize()) {
            preview()
            Canvas(Modifier.fillMaxSize()) {
                val side = minOf(280.dp.toPx(), size.width, size.height)
                val base = Rect((size.width - side) / 2f, (size.height - side) / 2f, (size.width + side) / 2f, (size.height + side) / 2f)

                drawRect(FinderShade, Offset.Zero, Size(size.width, base.top))
                drawRect(FinderShade, Offset(0f, base.bottom), Size(size.width, size.height - base.bottom))
                drawRect(FinderShade, Offset(0f, base.top), Size(base.left, base.height))
                drawRect(FinderShade, Offset(base.right, base.top), Size(size.width - base.right, base.height))

                val box = goal?.let { norm ->
                    val pad = 8.dp.toPx()
                    val minSide = 72.dp.toPx()
                    val rw = maxOf(minSide, norm.width * size.width)
                    val rh = maxOf(minSide, norm.height * size.height)
                    val cx = norm.center.x * size.width
                    val cy = norm.center.y * size.height
                    val dest = Rect(
                        (cx - rw / 2f).coerceIn(pad, (size.width - pad - minSide).coerceAtLeast(pad)),
                        (cy - rh / 2f).coerceIn(pad, (size.height - pad - minSide).coerceAtLeast(pad)),
                        (cx + rw / 2f).coerceIn((pad + minSide).coerceAtMost(size.width - pad), size.width - pad),
                        (cy + rh / 2f).coerceIn((pad + minSide).coerceAtMost(size.height - pad), size.height - pad),
                    )
                    val q = lock.value
                    Rect(mix(base.left, dest.left, q), mix(base.top, dest.top, q), mix(base.right, dest.right, q), mix(base.bottom, dest.bottom, q))
                } ?: base

                val path = cornersPath(box, 24.dp.toPx(), 8.dp.toPx())
                drawPath(path, CornerOut, style = Stroke(6.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
                drawPath(path, CornerIn, style = Stroke(3.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
            }
        }
    }
}
