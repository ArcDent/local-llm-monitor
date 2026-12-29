package llmon.app.ui.draw

import android.graphics.PathIterator
import androidx.compose.ui.graphics.*
import kotlinx.serialization.json.*
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.board.cornerPath
import llmon.app.ui.board.railPaint
import llmon.app.ui.frame.*
import llmon.app.ui.parts.flow
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.srgbLerp
import llmon.app.ui.theme.srgbMixOver
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class StrandsTest {
    private fun Path.points() = buildList {
        val it = asAndroidPath().pathIterator
        val xy = FloatArray(8)
        while (it.hasNext()) when (it.next(xy, 0)) {
            PathIterator.VERB_MOVE -> { add(xy[0]); add(xy[1]) }
            PathIterator.VERB_LINE -> { add(xy[2]); add(xy[3]) }
            PathIterator.VERB_CUBIC -> for (i in 2..7) add(xy[i])
            else -> error("线段类型")
        }
    }
    private fun ErrorDp.compare(d: String, actual: List<Float>, label: String) {
        val expected = d.numbers()
        assertEquals(label, expected.size, actual.size)
        expected.forEachIndexed { i, v -> check(v, actual[i], "$label 坐标 $i") }
    }

    @Test fun stream() {
        val colors = Colors.light
        for (scene in listOf("daily", "crowd", "alerts")) {
            val items = loadScene(resource("scenes/$scene")).first.machine!!.instances.filter { it.series.any { v -> v != null } }
            val lanes = if (items.size > 8) listOf(Lane(colors.ink, List(90) { i -> items.sumOf { it.series[i] ?: 0.0 } }))
                else items.mapIndexed { idx, inst -> Lane(colors.lanes[inst.color - 1], inst.series, focused = if (idx == 0) true else false) }
            val w = 260f
            val h = 160f
            val plot = streamPlot(lanes, w, h, 0.0)
            assertTrue("$scene 应生成流线路径", plot.paths.isNotEmpty())
            val xs = plot.paths.flatMap { it.path.points().filterIndexed { idx, _ -> idx % 2 == 0 } }
            val ys = plot.paths.flatMap { it.path.points().filterIndexed { idx, _ -> idx % 2 == 1 } }
            assertTrue("$scene 左端不应越界：${xs.min()}", xs.min() >= -1f)
            // 去除 46dp 刻度支架后，流线应铺满至画布右缘 w。
            assertEquals("$scene 右端应贴近画布全宽 $w", w, xs.max(), 2f)
            assertTrue("$scene 纵向应在画布范围内：${ys.min()}..${ys.max()}", ys.min() >= 0f && ys.max() <= h)
            assertTrue("$scene 路径应保留车道索引", plot.paths.all { it.laneIndex in lanes.indices })
        }
        // 15 分钟 / 1 小时 / 24 小时不同点数都铺满全宽。
        for (count in listOf(90, 120, 144)) {
            val plot = streamPlot(listOf(Lane(colors.lanes[0], List(count) { 25.0 })), 240f, 120f, 0.0)
            val xs = plot.paths.flatMap { it.path.points().filterIndexed { idx, _ -> idx % 2 == 0 } }
            assertEquals("count=$count 起点", 0f, xs.min(), 1f)
            assertEquals("count=$count 终点", 240f, xs.max(), 1f)
        }
    }

    @Test fun ribbon() {
        val error = ErrorDp("详情九根线")
        for (frame in motion.list("ribbon")) {
            val scene = frame.str("scene")
            val (state, place) = loadScene(resource("scenes/$scene"))
            val series = state.machine!!.instances.first { it.id == place.detail }.series
            val paths = ribbonPaths(series, if (scene == "detail") 1.0 else 0.0, 720f)
            val lines = frame.getValue("lines").jsonArray
            assertEquals(lines.size, paths.size)
            paths.forEachIndexed { i, path -> error.compare(lines[i].jsonPrimitive.content, path.points(), "$scene 第 $i 根") }
            if (scene == "failed") assertEquals(74 * 720f / 89, ribbonGaps(series, 720f).getBounds().left, .01f)
        }
        val samples = listOf(0.0, 1.0, null, .5, .75)
        assertEquals(listOf(0f, 77f, 10f, 3f, 30f, 40f, 40f, 21.5f), curve(samples, 0.0, 1.0, 40f).points())
        error.report()
    }

    @Test fun download() {
        val error = ErrorDp("下载流线")
        val frames = motion.list("pour")
        var time = 0.0
        var s = PourState(.1, time)
        fun advance(ms: Double) {
            val end = time + ms
            while (time < end - 1e-6) {
                val dt = minOf(end - time, 1000.0 / 60)
                time += dt
                s = s.step(dt / 1000, time)
            }
        }
        fun check(i: Int, q: Float = 0f) {
            val f = frames[i]; val label = f.str("note")
            val plot = pourPlot(f.num("w"), s, q, false)
            error.check(f.num("dot"), plot.head, label)
            assertEquals(f.num("glintAlpha"), q, .001f)
            assertEquals(f.num("dotAlpha"), 1 - q, .001f)
            error.compare(f.str("glint"), listOf(plot.tail, 16f, plot.end), label)
            error.compare(f.str("rest"), if (plot.head < 217) listOf(plot.head + 5, 16f, 222f) else listOf(0f, 0f), label)
            f.getValue("lines").jsonArray.forEachIndexed { line, d ->
                val actual = buildList { plot.points(line) { x, y -> add(x); add(y) } }
                error.compare(d.jsonPrimitive.content, actual, "$label 第 $line 根")
            }
        }
        advance(1000.0 / 60); check(0)
        for (i in 1..10) {
            s = s.update(.1 + .05 * i, time); advance(100.0)
            if (i % 5 == 0) check(i / 5)
        }
        advance(1000.0); check(3)
        val start = time
        s = s.update(1.0, time); advance(130.0)
        // 收拢进度更新也会重画，导出的是推进到 130ms 后的路径。
        check(4, flow.transform(((time - start) / TURN).toFloat()))
        advance(470.0); check(5, 1f)
        error.report()
    }

    @Test fun railStopsMatchSingleSrgbMixAndCornerRevealsAlongItsArc() {
        for (c in listOf(Colors.light, Colors.dark)) for (lane in c.lanes) {
            val neutral = c.railPaint(lane, false, false, false)
            val selected = c.railPaint(lane, true, false, false)
            val fill = srgbLerp(c.surface, lane, if (c == Colors.light) .08f else .1f)
            assertEquals(listOf(srgbLerp(c.surface, lane, .1f), c.surface), neutral.stops(c.wash, 0f))
            assertEquals(listOf(fill, fill), selected.stops(c.wash, 0f))
            assertEquals(listOf(c.page, c.page), c.railPaint(lane, false, true, false).stops(c.wash, 0f))
            assertEquals(c.well, c.railPaint(lane, false, true, true).b0)
            val pressed = srgbMixOver(c.surface, c.wash, c.wash.alpha)
            assertEquals(listOf(pressed, pressed), selected.stops(c.wash, 1f))
            val halfway = neutral.towards(selected, .5f)
            assertEquals(srgbLerp(srgbLerp(c.surface, fill, .5f), pressed, .35f), halfway.stops(c.wash, .35f)[1])
        }
        for (d in listOf(1f, 1.5f, 2f, 2.625f, 3f)) {
            val measure = PathMeasure()
            measure.setPath(cornerPath(76 * d, d, 1f), false)
            val length = measure.length
            val bounds = cornerPath(76 * d, d, 1f).getBounds()
            assertEquals(63 * d, bounds.left, .01f)
            assertEquals(74 * d, bounds.right, .01f)
            assertEquals(2 * d, bounds.top, .01f)
            assertEquals(12 * d, bounds.bottom, .01f)
            measure.setPath(cornerPath(76 * d, d, .5f), false)
            assertEquals(length / 2, measure.length, .4f)
        }
    }

    @Test fun streamKeepsGapsAndUsesAggregateCoordinatesForFocus() {
        val lane = Lane(Colors.light.ink, listOf(10.0, 10.0, null, Double.NaN, 10.0, 10.0))
        val plot = streamPlot(listOf(lane), 100f, 120f, 0.0)
        for (part in plot.paths) {
            val xs = part.path.points().filterIndexed { i, _ -> i % 2 == 0 }
            assertFalse(xs.any { it == 40f || it == 60f })
        }
        val target = Lane(Colors.light.lanes.first(), List(3) { 10.0 })
        val over = overlayPaths(target, 100f, 120f, 6, 1.0)
        val xy = over.flatMap { it.path.points().chunked(2) }
        assertEquals(60f, xy.minOf { it.first() }, .01f)
        assertEquals(100f, xy.maxOf { it.first() }, .01f)
        assertEquals(55f, xy.minOf { it[1] }, .01f)
        assertEquals(65f, xy.maxOf { it[1] }, .01f)
        assertEquals(listOf(0f, 77f, 10f, 3f, 30f, 77f, 40f, 3f),
            curve(listOf(0.0, 1.0, Double.NaN, 0.0, 1.0), 0.0, 1.0, 40f).points())
    }

    @Test fun stalledPourDropsAmplitudeWithoutMovingTheHead() {
        val start = PourState(.6, 0.0, t = .6)
        val at699 = start.step(.016, 699.0)
        val at700 = at699.step(.016, 700.0)
        assertEquals(start.amp, at699.amp, .0001)
        assertTrue(at700.amp < at699.amp)
        val wave = pourPlot(96f, at700, 0f, false)
        val flat = pourPlot(96f, at700, 1f, false)
        assertEquals(wave.head, flat.head, .001f)
        assertEquals(56.8f, flat.head, .001f)
        assertEquals(44f, flat.end - flat.tail, .01f)
        repeat(7) { strand -> flat.points(strand) { _, y -> assertEquals(16f, y, .001f) } }
    }
}
