package llmon.app.ui.draw

import android.graphics.PathIterator
import androidx.compose.ui.graphics.*
import kotlinx.serialization.json.*
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.frame.*
import llmon.app.ui.parts.flow
import llmon.app.ui.theme.Colors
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
        val error = ErrorDp("看板流线")
        val colors = Colors.light
        for (frame in motion.list("stream")) {
            val scene = frame.str("scene")
            val items = loadScene(resource("scenes/$scene")).first.machine!!.instances.filter { it.series.any { v -> v != null } }
            val lanes = if (items.size > 8) listOf(Lane(colors.ink, List(90) { i -> items.sumOf { it.series[i] ?: 0.0 } }))
                else items.map { Lane(colors.lanes[it.color - 1], it.series) }
            val plot = streamPlot(lanes, frame.num("w"), frame.num("h"), 0.0)
            val strokes = frame.list("strokes")
            assertEquals(scene, strokes.size, plot.paths.size)
            strokes.zip(plot.paths).forEach { (e, p) ->
                assertEquals(e.str("ink"), "#%06x".format(p.ink.toArgb() and 0xffffff))
                assertEquals(e.num("alpha"), p.alpha, .001f)
                error.compare(e.str("d"), p.path.points(), "$scene ${e.str("ink")} ${p.alpha}")
            }
            val unit = frame.getValue("unit").jsonArray
            assertEquals(unit[0].jsonPrimitive.content, axisLabel(plot.high / 2))
            error.check(unit[2].jsonPrimitive.float, frame.num("h") - 4 - plot.tall / 2, scene)
        }
        error.report()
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
        var lastPaint = time
        fun advance(ms: Double) {
            val end = time + ms
            while (time < end - 1e-6) {
                val dt = minOf(end - time, 1000.0 / 60)
                lastPaint = time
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
        // 样式稿先画下载流线，再在同一帧更新收拢进度。
        check(4, flow.transform(((lastPaint - start) / TURN).toFloat()))
        advance(470.0); check(5, 1f)
        error.report()
    }
}
