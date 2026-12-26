package llmon.app.ui.theme

import llmon.app.ui.AppState
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.toSize
import kotlin.math.*
import kotlinx.coroutines.*
import llmon.app.core.Look
import llmon.app.ui.frame.*
import llmon.app.ui.parts.flow

fun lookIsDark(look: Look, system: Boolean) = when (look) {
    Look.SYSTEM -> system
    Look.DARK -> true
    Look.LIGHT -> false
}

fun interface Sweep {
    fun start(center: Offset, change: () -> Unit)
}

val LocalSweep = staticCompositionLocalOf { Sweep { _, change -> change() } }

/** 从中心往外 5 圈曲线，每圈 32 个点。9 个时刻，中间的按比例算。 */
internal fun sweepRings(center: Offset, size: Size, dark: Boolean, density: Float): List<List<List<Offset>>> {
    val (x, y) = center
    val (w, h) = size
    val radius = hypot(maxOf(x, w - x), maxOf(y, h - y))
    val step = (radius * .006f).coerceIn(4 * density, 9 * density)
    val angle = atan2(h / 2 - y, w / 2 - x)
    val rays = List(32) { i ->
        val a = 2 * PI * i / 32
        val phase = a - angle
        Triple(Offset(cos(a).toFloat(), sin(a).toFloat()), phase, 1 + .088 * sin(phase * 3) + .045 * sin(phase * 5 + .7))
    }
    return List(9) { i ->
        val t = i / 8.0
        val base = radius * 1.18 * t
        val wave = sin(PI * t)
        listOf(0.0, .86, 1.04, 1.74, 1.83).map { band ->
            rays.map { (ray, phase, spread) ->
                val bend = sin(phase * 4 + t * 4) * if (dark) 1 else -1
                center + ray * (base * spread + step * wave * (bend * 4 + band * (1.65 + bend * .6))).toFloat()
            }
        }
    }
}

/** 从旧画面上擦掉已经换成新样子的部分：最里面一整块，和外面两道环。 */
internal class SweepEraser(private val center: Offset, size: Size, dark: Boolean, density: Float) {
    private val steps = sweepRings(center, size, dark, density).map { rings -> rings.map(::curve) }
    private val strip = Strip()

    private fun curve(p: List<Offset>) = FloatArray((32 * PARTS + 1) * 2).also { out ->
        for (n in 0..32 * PARTS) {
            val j = n / PARTS % 32
            val u = n % PARTS / PARTS.toFloat()
            val v = 1 - u
            val next = p[(j + 1) % 32]
            val a = p[j] + (next - p[(j + 31) % 32]) / 6f
            val b = next + (p[j] - p[(j + 2) % 32]) / 6f
            val at = p[j] * (v * v * v) + a * (3 * v * v * u) + b * (3 * v * u * u) + next * (u * u * u)
            out[n * 2] = at.x; out[n * 2 + 1] = at.y
        }
    }

    fun erase(canvas: android.graphics.Canvas, q: Float) {
        val i = (q * 8).toInt().coerceAtMost(7)
        val part = q * 8 - i
        fun each(ring: Int, use: (Offset) -> Unit) {
            val a = steps[i][ring]
            val b = steps[i + 1][ring]
            for (n in a.indices step 2) use(Offset(mix(a[n], b[n], part), mix(a[n + 1], b[n + 1], part)))
        }
        /** 从边线往外或往里 1 像素。 */
        fun Offset.off(by: Float): Offset {
            val far = this - center
            val length = far.getDistance()
            return if (length == 0f) this else this + far * (by / length)
        }
        fun fade(ring: Int, by: Float) {
            each(ring) { val o = it.off(by); strip.add(o.x, o.y, it.x, it.y) }
            strip.erase(canvas, true)
        }
        each(0) { strip.add(center.x, center.y, it.x, it.y) }
        strip.erase(canvas, false)
        fade(0, 1f)
        for (inner in listOf(1, 3)) {
            val outer = ArrayList<Offset>(32 * PARTS + 1)
            each(inner + 1) { outer += it }
            var n = 0
            each(inner) { val o = outer[n++]; strip.add(it.x, it.y, o.x, o.y) }
            strip.erase(canvas, false)
            fade(inner, -1f)
            fade(inner + 1, 1f)
        }
    }

    private companion object { const val PARTS = 8 }
}

private val sweepEase = CubicBezierEasing(.32f, .13f, .23f, 1f)
private class Photo(val image: ImageBitmap, val center: Offset?, val home: Turn?, val colors: Colors) {
    val progress = home?.q ?: Progress()
}

@Composable
internal fun PictureFrame(state: AppState, content: @Composable (AppState, Turn?) -> Unit) {
    val layer = rememberGraphicsLayer()
    val scope = rememberCoroutineScope()
    val c = LocalColors.current
    val colors by rememberUpdatedState(c)
    var photo by remember { mutableStateOf<Photo?>(null) }
    var capture by remember { mutableStateOf<Job?>(null) }
    // 存的是旧画面的像素，切换后输入框和滚动容器仍然只有一份。
    fun snapshot(center: Offset?, home: Turn?, change: () -> Unit) {
        capture?.cancel()
        if (scope.speedScale == 0f || layer.size.width == 0) {
            photo = null
            change()
        } else {
            if (center == null) photo = null else photo?.progress?.let { it.set(it.now) }
            capture = scope.launch(start = CoroutineStart.UNDISPATCHED) {
                photo = Photo(layer.toImageBitmap(), center, home, colors)
                change()
            }
        }
    }
    val sweep = remember(layer) { Sweep { center, change -> snapshot(center, null, change) } }
    val machine = state.machine?.id
    var previous by remember { mutableStateOf(machine) }
    // 换了机器先照旧画，拍下旧画面再换。绑定没走完时换机器不算，离开绑定那一刻再揭开新的看板。
    val drawn = remember { arrayOf(state) }
    val bound = drawn[0].binding != null
    val changed = previous != machine && !(bound && state.binding != null)
    val switching = changed && scope.speedScale > 0f
    val shown = if (switching) drawn[0] else state
    SideEffect { drawn[0] = shown }
    LaunchedEffect(machine, state.binding == null) {
        if (changed) snapshot(null, if (bound) Turn(Page.Bind, Page.Dash, false, null) else null) { previous = machine }
    }
    val old = photo
    val machineChange = old != null && old.center == null && old.home == null
    val waiting = old?.center != null && c === old.colors
    LaunchedEffect(old, waiting) {
        if (waiting) {
            // 保存成功后换色会取消等待。存盘失败也不能让照片一直挡着页面。
            delay(555)
            if (photo === old) photo = null
        } else if (old != null) {
            val ease = when { machineChange -> LinearEasing; old.home != null -> flow; else -> sweepEase }
            old.progress.go(this, 1f, if (old.center == null) PAGE else 555, ease) { if (photo === old) photo = null }
        }
    }
    val density = LocalDensity.current.density
    val eraser = remember(old, c) { old?.center?.let { SweepEraser(it, layer.size.toSize(), c === Colors.dark, density) } }
    val whole = remember { Paint() }
    CompositionLocalProvider(LocalSweep provides sweep) {
        val guard = if (machineChange || switching) Modifier.locked() else Modifier
        Box(Modifier.fillMaxSize().then(guard).background(c.page).drawWithContent {
            val q = old?.progress?.now ?: 1f
            layer.record {
                this@drawWithContent.drawContent()
                // 连点时，下一次要拍到尚未揭开的部分。
                if (old != null && eraser != null && q < 1f) drawIntoCanvas {
                    it.saveLayer(size.toRect(), whole)
                    drawImage(old.image)
                    eraser.erase(it.nativeCanvas, q)
                    it.restore()
                }
            }
            layer.alpha = if (machineChange) into(q) else 1f
            if (old?.home != null) drawImage(old.image)
            drawLayer(layer)
            if (machineChange && q < 1f) drawImage(old.image, alpha = out(q))
        }.graphicsLayer()) { content(shown, old?.home) }
    }
}
