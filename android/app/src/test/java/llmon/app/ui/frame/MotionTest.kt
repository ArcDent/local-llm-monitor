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
        for (ms in 0..TURN) assertEquals("确认按钮锁定 $ms ms", ms < 104, flow.transform(ms.toFloat() / TURN) < dockUnlock)
        for ((i, film) in motion.list("dock").withIndex()) {
            val a = Size(312f, 64f); val b = Size(358f, 140f)
            for (frame in film.list("frames")) {
                val t = frame.num("t")
                val q = flow.transform(t / TURN)
                val rect = dockBox(Size(390f, 808f), a, b, 32f, 18f, if (i == 0) q else 1 - q)
                val dims = mapOf("x" to rect.left, "y" to rect.top, "w" to rect.width, "h" to rect.height, "r" to rect.topLeftCornerRadius.x)
                for ((key, v) in dims) error.check(frame.num(key), v, "${film.str("name")} $t $key")
                assertEquals(808f, rect.bottom, 0f)
            }
        }
        error.report()
    }

    @Test fun opsProfileUsesVisibleGroupsOncePerTurn() {
        val move = Turn(Page.Dash, Page.Ops, false, null)
        val blocks = mapOf<Any, Rect>(
            "quick" to Rect(0f, -40f, 390f, 120f),
            "core" to Rect(0f, 230f, 390f, 360f),
            "sys" to Rect(0f, 390f, 390f, 900f),
        )
        val at = move.profile(blocks, 844f, 1f)
        assertEquals(listOf(60f, 537f), at.map { it.center.y })
        assertSame(at, move.profile(emptyMap(), 844f, 1f))
        val clipped = Turn(Page.Dash, Page.Ops, false, null).profile(blocks, 230f, 1f)
        assertEquals(listOf(230f * .28f, 230f * .65f), clipped.map { it.center.y })
    }

    @Test fun opsWipeMatchesEraserAndDiffersFromOtherTopLevelWipes() {
        val size = Size(390f, 844f)
        val opsAnchors = listOf(Rect(0f, 150f, 390f, 210f), Rect(0f, 340f, 390f, 460f), Rect(0f, 570f, 390f, 650f))
        // 验证 OPS 揭开轮廓（带锚点和空锚点兜底，正向与反向）与 WipeEraser 严格一致。
        for (anchors in listOf(opsAnchors, emptyList())) {
            for (forward in listOf(true, false)) {
                for (q in listOf(0.2f, 0.5f, 0.8f)) {
                    val expected = outline(WipeKind.OPS, q, size, anchors, forward)
                    sameShape("OPS forward=$forward q=$q n=${anchors.size}", size, expected) {
                        WipeEraser().erase(it, WipeKind.OPS, q, size, 1f, anchors, forward)
                    }
                }
            }
        }
        // 验证四个顶层页揭开形状在 q=0.5 处两两互异。
        val shapes = listOf(
            WipeKind.DASH to listOf(Rect(0f, 200f, 390f, 360f)),
            WipeKind.OPS to opsAnchors,
            WipeKind.GPU to listOf(Rect(0f, 96f, 390f, 170f), Rect(0f, 196f, 390f, 268f), Rect(0f, 292f, 390f, 520f)),
            WipeKind.SETTINGS to listOf(Rect.Zero, Rect(0f, 150f, 390f, 150f), Rect(0f, 276f, 390f, 276f), Rect(0f, 372f, 390f, 372f)),
        ).map { (kind, anchors) ->
            val p = outline(kind, 0.5f, size, anchors, true)
            val m = PathMeasure().apply { setPath(p, false) }
            kind to List(32) { i -> m.getPosition(m.length * i / 32f) }
        }
        for (i in shapes.indices) for (j in i + 1 until shapes.size) {
            val (k1, pts1) = shapes[i]
            val (k2, pts2) = shapes[j]
            val maxDist = pts1.zip(pts2).maxOf { (a, b) -> (a - b).getDistance() }
            assertTrue("$k1 与 $k2 揭开前缘应明显不同（最大差 ${maxDist}dp）", maxDist > 8f)
        }
    }

    @Test fun fourTabDockMorph() {
        val a = Size(312f, 64f)
        val b = Size(358f, 140f)
        for (step in 0..10) {
            val q = flow.transform(step / 10f)
            val rect = dockBox(Size(390f, 808f), a, b, 32f, 18f, q)
            assertEquals(808f, rect.bottom, 0f)
            assertEquals(390f / 2f, (rect.left + rect.right) / 2f, 0.01f)
            assertTrue(rect.width in 312f..358f)
            assertTrue(rect.height in 64f..140f)
        }
    }
}
