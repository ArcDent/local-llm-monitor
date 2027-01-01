package llmon.app

import kotlin.math.roundToLong
import kotlinx.serialization.json.*
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.named
import org.junit.Assert.*
import org.junit.Test

internal val UpdateStep.sceneId: String get() = when (this) {
    UpdateStep.AVAILABLE -> "upnew"
    UpdateStep.LOADING -> "upload"
    else -> "up_${name.lowercase()}"
}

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
        assertEquals(72, all.size)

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
        val (gpuState, gpuPlace) = all.getValue("gpu8")
        val cards = gpuState.machine!!.gpus
        assertEquals(Tab.GPU, gpuPlace.tab)
        assertEquals((0..7).toList(), cards.map { it.index })
        assertEquals(cards.map { it.id }, gpuState.ops.gpuSettings.map { it.id })
        assertEquals(listOf("chatbot", "ling-flash"), cards.first().parts!!.map { it.instanceId })
        assertEquals((8.8 * (1L shl 30)).roundToLong(), cards.first().usedBytes)
        assertNull(cards[4].temperature)
        assertEquals(Trouble.UNREACHABLE, all.getValue("stale").first.machine!!.trouble)
        assertEquals(Sub.NoticePage, all.getValue("notes").second.sub)
        assertEquals(Scope.READ, all.getValue("readonly").first.binding!!.scope)
        assertEquals(Scope.FULL, all.getValue("bind_full").first.binding!!.scope)
        assertFalse(all.getValue("upnew").first.update.seen)
        assertEquals(4L shl 20, all.getValue("upload").first.update.gotBytes)

        assertEquals(4, all.getValue("four").first.machine!!.running.size)
        val seven = readScene(resource("scenes/seven"))
        assertEquals(7, seven.state.machine!!.running.size)
        assertEquals("model-7", seven.focus)
        assertEquals("chatbot", readScene(resource("scenes/focus")).focus)
        assertTrue(readScene(resource("scenes/picker")).picker)
        assertEquals(MetricId.KV_RATIO, readScene(resource("scenes/allmetrics")).expanded)
        assertEquals("chatbot 排队已恢复", all.getValue("recovered").first.machine!!.past.single().what)
        assertEquals(listOf("0", "1", "2"), all.getValue("recent").first.machine!!.past.map { it.id })
        assertTrue(all.getValue("connecting").first.machine!!.loading)
        assertEquals(18, all.getValue("many_weights").first.ops.models!!.models.size)
        assertEquals(Sub.Frameworks("install"), all.getValue("install").second.sub)
        assertEquals(Sub.Models("weights"), all.getValue("weights").second.sub)
        assertEquals(0L, all.getValue("unknown").first.machine!!.tasks.first().totalBytes)

        val now = index.getValue("now").jsonPrimitive.long
        assertEquals(now - 8_000, daily.sampleTsMs)
        assertEquals(now - 108_000, all.getValue("stale").first.machine!!.sampleTsMs)
        val overnight = all.getValue("overnight").first.machine!!
        assertEquals(Trouble.AWAY, overnight.trouble)
        assertEquals(MetricRange.M15, overnight.cachedRange)
        assertTrue(overnight.exactSampleTs)
        assertEquals(java.time.Instant.parse("2026-12-27T16:06:00Z").toEpochMilli(), overnight.sampleTsMs)
        assertEquals(90, overnight.historyTicks.size)
        assertEquals(overnight.sampleTsMs, overnight.historyTicks.last())
        assertTrue(overnight.historyTicks.zipWithNext().all { (a, b) -> b - a == 10_000L })
        val noCache = all.getValue("no_cache").first.machine!!
        assertEquals(Trouble.UNREACHABLE, noCache.trouble)
        assertNull(noCache.cachedRange)
        assertNull(noCache.sampleTsMs)
        assertFalse(noCache.exactSampleTs)
        assertTrue(noCache.historyTicks.isEmpty())
        val (trying, addressPage) = all.getValue("trying")
        assertEquals(Sub.MachinePage("home-linux"), addressPage.sub)
        assertEquals(AddressState.TRYING, trying.machine!!.addresses[1].state)

        for (step in UpdateStep.entries) {
            val id = step.sceneId
            val (state, place) = all.getValue(id)
            assertEquals(id, Tab.SET, place.tab)
            assertEquals(id, step, state.update.step)
            assertEquals(id, "v0.4.0", state.update.version)
            assertEquals(id, 9L shl 20, state.update.totalBytes)
            assertEquals(id, 4L shl 20, state.update.gotBytes)
        }
        for (step in BindStep.entries) {
            val id = when (step) {
                BindStep.MANUAL, BindStep.VERIFY, BindStep.UPDATE -> step.name.lowercase()
                else -> "bind_${step.name.lowercase()}"
            }
            assertEquals(id, step, all.getValue(id).first.binding!!.step)
        }
        assertEquals(Scope.OPERATE, all.getValue("verify").first.binding!!.scope)
        assertEquals("home-linux", all.getValue("bind_notice").first.binding!!.name)

        // 显式空数组 ui.metrics 须保留 emptyList()，缺省才回退 DEFAULT_METRICS。
        val emptyMetricsJson = resource("scenes/daily").replace("\"ui\": {}", "\"ui\": {\"metrics\": [], \"range\": \"1h\"}")
        val (emptyMetricsState, _) = loadScene(emptyMetricsJson)
        assertEquals(emptyList<MetricId>(), emptyMetricsState.prefs.metrics)
        assertEquals(MetricRange.H1, emptyMetricsState.prefs.metricRange)
    }
}
