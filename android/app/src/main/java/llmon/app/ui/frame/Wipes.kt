package llmon.app.ui.frame

import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.Path
import kotlin.math.abs
import kotlin.math.sqrt

enum class WipeKind { DASH, OPS, GPU, SETTINGS, DETAIL, MACHINE, NOTICES, BIND }

/** 大小和锚点都按 dp 算，避免屏幕密度改变弧线的幅度。 */
fun outline(kind: WipeKind, q: Float, size: Size, anchors: List<Rect>, forward: Boolean): Path {
    val w = size.width
    val h = size.height
    val a = anchors.firstOrNull()?.center ?: Offset(w / 2, if (kind == WipeKind.DASH) h / 3 else h / 2)
    val path = Path()
    if (kind == WipeKind.DETAIL) {
        val top = a.y * (1 - q)
        val bottom = mix(a.y, h, q)
        path.moveTo(0f, top); path.lineTo(w, top); path.lineTo(w, bottom); path.lineTo(0f, bottom)
        path.close()
        return path
    }
    if (kind == WipeKind.BIND) {
        val l = a.x * (1 - q); val t = a.y * (1 - q)
        val r = mix(a.x, w, q); val b = mix(a.y, h, q)
        val c = minOf(8 * (1 - q), (r - l) / 2, (b - t) / 2)
        path.moveTo(l + c, t); path.lineTo(r - c, t)
        fun arc(x: Float, y: Float, start: Float) {
            if (c > 0) path.arcTo(Rect(Offset(x, y), c), start, 90f, false)
        }
        arc(r - c, t + c, -90f); path.lineTo(r, b - c)
        arc(r - c, b - c, 0f); path.lineTo(l + c, b)
        arc(l + c, b - c, 90f); path.lineTo(l, t + c)
        arc(l + c, t + c, 180f); path.close()
        return path
    }
    edge(kind, q, size, anchors, forward) { x, y -> if (path.isEmpty) path.moveTo(x, y) else path.lineTo(x, y) }
    val back = if (growsRight(kind, forward)) 0f else w
    path.lineTo(back, h); path.lineTo(back, 0f); path.close()
    return path
}

private fun growsRight(kind: WipeKind, forward: Boolean) = forward && kind != WipeKind.MACHINE && kind != WipeKind.NOTICES

/** 除了详情和绑定，新画面都只有一条会动的边，从上到下给出它经过的点。 */
private fun edge(kind: WipeKind, q: Float, size: Size, anchors: List<Rect>, forward: Boolean, point: (Float, Float) -> Unit) {
    val w = size.width
    val h = size.height
    val a = anchors.firstOrNull()?.center ?: Offset(w / 2, if (kind == WipeKind.DASH) h / 3 else h / 2)
    val right = growsRight(kind, forward)
    fun x(y: Float): Float {
        val lead = when (kind) {
            WipeKind.DASH -> {
                val u = (y - a.y) / 160
                val v = maxOf(0f, 1 - u * u)
                56 * v * v
            }
            WipeKind.OPS -> {
                var d = 0f
                if (anchors.isEmpty()) {
                    for (cy in floatArrayOf(h * .28f, h * .62f)) {
                        val u = (y - cy) / 92f
                        if (abs(u) < 1f) {
                            val v = 1f - u * u
                            d = maxOf(d, 42f * v * v)
                        }
                    }
                } else {
                    for (i in anchors.indices) {
                        val u = (y - anchors[i].center.y) / 92f
                        if (abs(u) < 1f) {
                            val v = 1f - u * u
                            d = maxOf(d, 42f * v * v)
                        }
                    }
                }
                d
            }
            WipeKind.GPU -> {
                var d = 0f
                for (i in anchors.indices) {
                    val block = anchors[i]
                    val u = (y - block.center.y) / maxOf(1f, block.height / 2)
                    if (abs(u) < 1) d = maxOf(d, 36 * sqrt(1 - u * u))
                }
                d
            }
            WipeKind.SETTINGS -> -14f * anchors.indexOfLast { y >= it.top }.coerceAtLeast(0)
            WipeKind.MACHINE -> 52 * maxOf(0f, 1 - abs(y - a.y) / 96)
            WipeKind.NOTICES -> 64 * (a.y - y) / h
            else -> 0f
        }
        val v = (w * q + 4 * q * (1 - q) * lead).coerceIn(0f, w)
        return if (right) v else w - v
    }
    point(x(0f), 0f)
    var y = 0f
    if (kind == WipeKind.SETTINGS) {
        for (i in 0..anchors.size) {
            val next = anchors.getOrNull(i)?.top ?: h
            if (next <= y || next > h) continue
            point(x(y + .5f), next); point(x(minOf(h, next + .5f)), next)
            y = next
        }
    } else while (y < h) {
        val next = minOf(y + 5, h)
        if (kind == WipeKind.MACHINE && a.y > y && a.y < next) point(x(a.y), a.y)
        point(x(next), next)
        y = next
    }
}

/**
 * 一条三角带，让显卡直接擦掉它盖住的部分。裁切曲线路径时，系统每一帧都要用处理器算一张整屏的遮罩再上传，
 * 手机上最多要 12 毫秒。
 */
internal class Strip {
    private val paint = android.graphics.Paint().apply { blendMode = android.graphics.BlendMode.DST_OUT }
    private var points = FloatArray(1024)
    private var colors = IntArray(0)
    private var used = 0

    fun add(x: Float, y: Float, x2: Float, y2: Float) {
        if (used + 4 > points.size) points = points.copyOf(points.size * 2)
        points[used] = x; points[used + 1] = y; points[used + 2] = x2; points[used + 3] = y2
        used += 4
    }

    /** fade 是从每一对点的第一个往第二个渐渐擦干净，用在边线上，看不出锯齿。 */
    fun erase(canvas: android.graphics.Canvas, fade: Boolean) {
        if (fade && colors.size < points.size) colors = IntArray(points.size) { if (it % 2 == 0) 0 else android.graphics.Color.BLACK }
        canvas.drawVertices(android.graphics.Canvas.VertexMode.TRIANGLE_STRIP, used, points, 0, null, 0,
            if (fade) colors else null, 0, null, 0, 0, paint)
        used = 0
    }
}

/** 擦掉边线外面的部分。 */
internal class WipeEraser {
    private val fade = Strip()
    private val rest = Strip()

    fun erase(canvas: android.graphics.Canvas, kind: WipeKind, q: Float, size: Size, density: Float, anchors: List<Rect>, forward: Boolean) {
        val right = growsRight(kind, forward)
        val far = if (right) size.width * density + 1 else -1f
        edge(kind, q, size, anchors, forward) { x, y ->
            val next = x * density + if (right) 1 else -1
            fade.add(x * density, y * density, next, y * density)
            rest.add(next, y * density, far, y * density)
        }
        fade.erase(canvas, true)
        rest.erase(canvas, false)
    }
}

internal fun detailEdges(a: Float, q: Float, h: Float, line: (Float) -> Unit) {
    if (a >= 96) line(a * (1 - q))
    if (h - a >= 96) line(mix(a, h, q))
}
