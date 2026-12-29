package llmon.app.ui.theme

import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.test.*
import llmon.app.core.Look
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class LookTest {
    @Test fun interpolationUsesEncodedSrgbAndOneOpaqueLayer() {
        val gray = srgbLerp(Color.Black, Color.White, .5f)
        assertEquals(.5f, gray.red, .003f)
        assertEquals(gray.red, gray.green, 0f)
        for (c in listOf(Colors.light, Colors.dark)) {
            assertEquals(12, c.lanes.size)
            val wash = srgbMixOver(c.surface, c.wash, c.wash.alpha)
            assertEquals(1f, wash.alpha, 0f)
            assertEquals(c.surface.red * (1f - c.wash.alpha) + c.wash.red * c.wash.alpha, wash.red, .003f)
        }
    }

    @Test fun bothDirections() {
        for (dark in listOf(true, false)) {
            assertEquals(dark, lookIsDark(Look.SYSTEM, dark))
            assertFalse(lookIsDark(Look.LIGHT, dark))
            assertTrue(lookIsDark(Look.DARK, dark))
        }
    }

    @OptIn(ExperimentalTestApi::class)
    @Test fun delayedAndInterruptedSweep() = film(loadScene(resource("scenes/daily")).first, Place(Tab.SET)) {
        test.mainClock.autoAdvance = false
        fun colors(ms: Long): List<Color> {
            test.mainClock.advanceTimeBy(ms)
            val img = test.onRoot().captureToImage().toPixelMap()
            return listOf(img[1070, 450], img[16, 2280])
        }
        fun click() {
            test.onNodeWithTag("look", true).performClick()
            colors(48)
        }
        fun saved(look: Look) {
            test.runOnUiThread { state = state.copy(prefs = state.prefs.copy(look = look)) }
            colors(32)
        }
        saved(Look.SYSTEM)
        click(); saved(Look.DARK)
        val half = colors(144)
        click(); saved(Look.LIGHT)
        val again = colors(48)
        colors(640)
        saved(Look.SYSTEM)
        click(); colors(256); saved(Look.DARK)
        val start = colors(48)
        colors(640)
        // 模拟保存失败，没有换色。超时后下一次直接换色不应再被照片遮住。
        click(); colors(1000); saved(Look.LIGHT)
        val end = colors(48)
        assertEquals(4, sent.filterIsInstance<Action.ChangeLook>().size)
        assertEquals(listOf(Colors.dark.page, Colors.light.page), half)
        assertEquals(half, again)
        assertEquals(listOf(Colors.light.page, Colors.light.page), start)
        assertEquals(start, end)
    }

    @Test fun erasedLikeTheMockup() {
        // 按手机的密度画。1 倍时刚展开的环比一个像素还细，比不出来。
        val density = 3
        val size = Size(390f, 844f) * density.toFloat()
        val center = Offset(300f, 80f) * density.toFloat()
        for (dark in listOf(true, false)) for (q in listOf(.06f, .3f, .5f, .8f, .97f)) {
            val rings = sweepRings(center, size, dark, density.toFloat())
            val i = (q * 8).toInt()
            val path = Path().apply { fillType = PathFillType.EvenOdd; addRect(Rect(-1f, -1f, size.width + 1, size.height + 1)) }
            for (n in 0..4) {
                val p = List(32) { lerp(rings[i][n][it], rings[i + 1][n][it], q * 8 - i) }
                path.moveTo(p[0].x, p[0].y)
                for (j in p.indices) {
                    val next = p[(j + 1) % 32]
                    val a = p[j] + (next - p[(j + 31) % 32]) / 6f
                    val b = next + (p[j] - p[(j + 2) % 32]) / 6f
                    path.cubicTo(a.x, a.y, b.x, b.y, next.x, next.y)
                }
                path.close()
            }
            sameShape("明暗 $dark $q", size, path, density) { SweepEraser(center, size, dark, density.toFloat()).erase(it, q) }
        }
    }
}

/** 离边线 1 个点以外，擦剩下的和按路径填满的必须一样。one 是 1 个点有几个像素。 */
internal fun sameShape(name: String, size: Size, path: Path, one: Int = 1, erase: (android.graphics.Canvas) -> Unit) {
    val w = size.width.toInt()
    val h = size.height.toInt()
    fun pixels(draw: (android.graphics.Canvas) -> Unit) = IntArray(w * h).also {
        val image = android.graphics.Bitmap.createBitmap(w, h, android.graphics.Bitmap.Config.ARGB_8888)
        draw(android.graphics.Canvas(image))
        image.getPixels(it, 0, w, 0, 0, w, h)
    }
    val want = pixels { it.drawPath(path.asAndroidPath(), android.graphics.Paint()) }
    val got = pixels { it.drawColor(android.graphics.Color.BLACK); erase(it) }
    var checked = 0
    for (y in one until h - one step one) for (x in one until w - one step one) {
        val it = want[y * w + x]
        var edge = false
        for (dy in -one..one) for (dx in -one..one) if (want[(y + dy) * w + x + dx] != it) edge = true
        if (edge) continue
        checked++
        assertEquals("$name 在 $x,$y", (it ushr 24).toFloat(), (got[y * w + x] ushr 24).toFloat(), 8f)
    }
    assertTrue(name, checked > w * h / one / one * .7)
}
