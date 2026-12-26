package llmon.app.ui.frame

import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.vector.PathParser
import kotlin.math.abs
import kotlinx.serialization.json.*
import llmon.app.resource
import llmon.app.ui.parts.flow
import llmon.app.ui.theme.sameShape
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.GraphicsMode

internal val motion by lazy { Json.parseToJsonElement(resource("motion")).jsonObject }
internal fun JsonObject.list(key: String) = getValue(key).jsonArray.map { it.jsonObject }
internal fun JsonObject.num(key: String) = getValue(key).jsonPrimitive.float
internal fun JsonObject.str(key: String) = getValue(key).jsonPrimitive.content
internal fun String.numbers() = Regex("-?\\d+(?:\\.\\d+)?").findAll(this).map { it.value.toFloat() }.toList()

internal class ErrorDp(val name: String) {
    var max = 0f
    fun check(expected: Float, actual: Float, where: String) {
        max = maxOf(max, abs(expected - actual))
        assertEquals("$name $where", expected, actual, 1f)
    }
    fun report() = println("$name 最大误差 ${max}dp")
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class MotionTest {
    @Test fun wipes() {
        val error = ErrorDp("换页轮廓")
        val (w, h) = motion.getValue("size").jsonArray.map { it.jsonPrimitive.float }
        for (item in motion.list("wipes")) {
            val kind = when (val key = item.str("kind")) {
                "set" -> WipeKind.SETTINGS
                "notes" -> WipeKind.NOTICES
                "box" -> WipeKind.MACHINE
                else -> WipeKind.valueOf(key.uppercase())
            }
            val at = item.getValue("at").jsonArray
            val anchors = if (kind == WipeKind.BIND) listOf(Rect(Offset(at[1].jsonPrimitive.float, at[0].jsonPrimitive.float), Size.Zero))
                else at.map { v -> if (v is JsonArray) Rect(0f, v[0].jsonPrimitive.float, 0f, v[1].jsonPrimitive.float)
                    else Rect(Offset(0f, v.jsonPrimitive.float), Size.Zero) }
            for (frame in item.list("steps")) {
                val q = frame.num("q")
                val where = "$kind ${item.num("dir")} $q"
                val actual = outline(kind, q, Size(w, h), anchors, item.num("dir") > 0)
                val expected = PathParser().parsePathString(frame.str("clip")).toPath()
                if (kind != WipeKind.DETAIL && kind != WipeKind.BIND) sameShape(where, Size(w, h), expected) {
                    WipeEraser().erase(it, kind, q, Size(w, h), 1f, anchors, item.num("dir") > 0)
                }
                // 放大再量，避免两种圆弧被 PathMeasure 近似成不同长度的折线。
                val scale = Matrix().apply { scale(16f, 16f) }
                expected.transform(scale); actual.transform(scale)
                val a = PathMeasure().apply { setPath(actual, false) }
                val b = PathMeasure().apply { setPath(expected, false) }
                assertEquals(where, b.length / 16, a.length / 16, 1f)
                if (b.length > 0) for (i in 0..1024) {
                    val delta = a.getPosition(a.length * i / 1024) - b.getPosition(b.length * i / 1024)
                    error.check(0f, delta.getDistance() / 16, "$where 点 $i")
                }
                if (kind == WipeKind.DETAIL) {
                    val ys = mutableListOf<Float>()
                    detailEdges(anchors.first().top, q, h) { ys += it }
                    val lines = frame.str("line").numbers().chunked(3)
                    assertEquals(lines.size, ys.size)
                    ys.forEachIndexed { i, y -> error.check(lines[i][1], y, where) }
                }
            }
        }
        error.report()
    }

    @Test fun dock() {
        val error = ErrorDp("悬浮栏")
        for ((i, film) in motion.list("dock").withIndex()) {
            val a = Size(288f, 64f); val b = Size(350f, 135f)
            for (frame in film.list("frames")) {
                val t = frame.num("t")
                val q = flow.transform(t / TURN)
                val rect = dockBox(Size(390f, 808f), a, b, 32f, 12f, if (i == 0) q else 1 - q)
                val dims = mapOf("x" to rect.left, "y" to rect.top, "w" to rect.width, "h" to rect.height, "r" to rect.topLeftCornerRadius.x)
                for ((key, v) in dims) error.check(frame.num(key), v, "${film.str("name")} $t $key")
                assertEquals(808f, rect.bottom, 0f)
            }
        }
        error.report()
    }
}
