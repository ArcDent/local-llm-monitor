package llmon.app

import kotlinx.serialization.json.*
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.named
import org.junit.Assert.*
import org.junit.Test

class ScenesTest {
    @Test fun palette() {
        val theme = index.getValue("theme").jsonObject
        for ((token, pair) in theme) for ((i, palette) in listOf(Colors.light, Colors.dark).withIndex()) {
            assertEquals("$token $i", css(pair.jsonArray[i].jsonPrimitive.content), palette.named(token))
        }
    }

    @Test fun scenes() {
        val all = index.getValue("scenes").jsonArray.associate {
            val id = it.jsonPrimitive.content
            id to loadScene(resource("scenes/$id"))
        }
        assertEquals(33, all.size)

        // 日常场景（dailyThree）：4 个实例 + 显卡 0（8.5 + 10.0 + 1.8 + 1.0 = 21.3 GiB）+ 完整 v2 管理演示数据。
        val (dailyState, dailyPlace) = all.getValue("daily")
        val daily = dailyState.machine!!
        assertEquals(Tab.DASH, dailyPlace.tab)
        assertEquals(4, daily.instances.size)
        assertEquals("chatbot", daily.instances.first().serviceName)
        assertEquals(kotlin.math.round(8.5 * (1L shl 30)).toLong(), daily.instances.first().vramBytes)
        assertEquals(38.4, daily.instances.first().generationSpeed!!, 0.01)
        assertEquals(26.0, daily.instances.first().itlMs!!, 0.01)
        assertEquals(kotlin.math.round(4.2 * (1L shl 30)).toLong(), daily.instances.first().memoryBytes)
        assertEquals(1.4, daily.instances.first().cpuCores!!, 0.01)
        assertTrue(daily.instances.first().autostart)
        assertTrue(daily.instances.first().metricSeries.containsKey(MetricId.KV_RATIO))
        assertTrue(daily.instances.first().metricSeries.getValue(MetricId.KV_RATIO).filterNotNull().all { it in 0.0..1.0 })
        assertEquals(kotlin.math.round(21.3 * (1L shl 30)).toLong(), daily.gpus.single().usedBytes)
        assertTrue(daily.gpus.single().monitored)
        assertEquals("主推理卡", daily.gpus.single().note)
        assertEquals(64L shl 30, daily.memoryTotalBytes)
        assertEquals(kotlin.math.round(24.3 * (1L shl 30)).toLong(), daily.memoryUsedBytes)
        assertEquals(90, daily.memoryUsedSeries.size)
        assertNotNull(daily.forward)
        assertEquals(true, daily.forward!!.enabled)
        assertEquals(4, dailyState.ops.frameworks.size)
        assertEquals(6, dailyState.ops.models!!.models.size)
        assertNotNull(dailyState.ops.strata)
        assertEquals(2, dailyState.ops.services.size)
        assertEquals(1, dailyState.ops.gpuSettings.size)

        // 新增 v2 场景校验：全指标、管理各子页、详情配置、端口冲突、只读/断线/绑定/更新。
        assertEquals(MetricId.entries, all.getValue("allmetrics").first.prefs.metrics)
        assertEquals(Tab.OPS, all.getValue("ops").second.tab)
        assertEquals(Sub.Launch, all.getValue("launch").second.sub)
        assertEquals(Sub.Forward, all.getValue("entry").second.sub)
        assertEquals(Sub.Models("strata"), all.getValue("models").second.sub)
        assertEquals(Sub.Frameworks("reg"), all.getValue("frameworks").second.sub)
        assertEquals(Sub.Takeover, all.getValue("takeover").second.sub)
        assertEquals(Sub.Autostart, all.getValue("autostart").second.sub)
        assertEquals(Sub.Tasks, all.getValue("tasks").second.sub)
        assertEquals(3, all.getValue("tasks").first.machine!!.tasks.size)
        assertEquals("cfg", all.getValue("detail_cfg").second.detailTab)
        assertTrue(all.getValue("detail_portbad").first.machine!!.instances.first().portInUse)
        assertNull(all.getValue("crowd").first.machine!!.gpus.first().parts)
        assertEquals(Trouble.UNREACHABLE, all.getValue("stale").first.machine!!.trouble)
        assertEquals(Sub.NoticePage, all.getValue("notes").second.sub)
        assertEquals(Scope.READ, all.getValue("readonly").first.binding!!.scope)
        assertEquals(Scope.FULL, all.getValue("bind_full").first.binding!!.scope)
        assertFalse(all.getValue("upnew").first.update.seen)
        assertEquals(4L shl 20, all.getValue("upload").first.update.gotBytes)

        // 显式空数组 ui.metrics 须保留 emptyList()，缺省才回退 DEFAULT_METRICS。
        val emptyMetricsJson = resource("scenes/daily").replace("\"ui\": {}", "\"ui\": {\"metrics\": [], \"range\": \"1h\"}")
        val (emptyMetricsState, _) = loadScene(emptyMetricsJson)
        assertEquals(emptyList<MetricId>(), emptyMetricsState.prefs.metrics)
        assertEquals(MetricRange.H1, emptyMetricsState.prefs.metricRange)
    }
}
