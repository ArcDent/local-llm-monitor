package llmon.app.core

import llmon.app.core.MetricId.*
import org.junit.Assert.*
import org.junit.Test

class MetricsTest {
    private val a = Instance("a", "A", RunState.RUNNING, color = 4, generationSpeed = 28.1, prompt = 40.0,
        queued = 3, processing = 2, kvRatio = .25, ttftMs = 90.0, itlMs = 13.0, cpuCores = .5,
        metricSeries = mapOf(GENERATION_SPEED to listOf(15.0, null, 22.0), CPU to listOf(.5, null)))
    private val b = a.copy(id = "b", name = "B", generationSpeed = 38.0, kvRatio = .61, ttftMs = 120.0, itlMs = 9.0,
        metricSeries = mapOf(GENERATION_SPEED to listOf(13.0, null, 30.0), CPU to listOf(1.0, null)))
    private val card = Gpu("0", 0, "A", 73.0, 140.0, .6, 1L shl 30, utilizations = listOf(.5, null),
        vramUsedSeries = listOf(1024.0), powerSeries = listOf(110.0), temperatures = listOf(71.0))
    private val machine = Machine("m", "推理机器", instances = listOf(a, b, a.copy(id = "c", state = RunState.STOPPED)),
        gpus = listOf(card, card.copy(id = "1", index = 1, temperature = 81.0, utilization = .8, utilizations = listOf(.7, .2)),
            card.copy(id = "2", index = 2, monitored = false, temperature = 99.0)),
        memoryUsedBytes = 3L shl 29, memoryUsedSeries = listOf(4096.0))

    @Test fun catalogAndPresets() {
        assertEquals(13, MetricId.entries.map { it.key }.distinct().size)
        assertEquals(listOf(GENERATION_SPEED, TTFT, KV_RATIO, VRAM, GPU, TEMP), Prefs().metrics)
        assertEquals(listOf(4, 6, 13, 0), METRIC_PRESETS.map { it.metrics.size })
        assertEquals(MetricId.entries, METRIC_PRESETS[2].metrics)
    }

    @Test fun thirteenReadingsInCatalogOrder() {
        assertEquals(listOf("28–38", "80", "4", "6", "61", "120", "13", "2.0", "1.5", "1.0", "70", "280", "81"),
            MetricId.entries.map { metricSummary(it, machine).valueText })
        assertEquals("最高", metricSummary(TTFT, machine).unitNote)
        assertEquals(listOf(15.0, null, 30.0), metricSummary(GENERATION_SPEED, machine).spark)
        assertEquals(listOf(1.5, null), metricSummary(CPU, machine).spark)
        assertEquals(listOf(2048.0), metricSummary(VRAM, machine).spark)
        assertEquals(listOf(4096.0), metricSummary(MEMORY, machine).spark)
        assertEquals(listOf(.6, .2), metricSummary(GPU, machine).spark)
        assertEquals(listOf(220.0), metricSummary(POWER, machine).spark)
        assertEquals(listOf(71.0), metricSummary(TEMP, machine).spark)
    }

    @Test fun focusChangesOnlyInstanceReadings() {
        for (metric in MetricId.entries) {
            val focused = metricSummary(metric, machine, "a")
            assertEquals(metric.instanceScoped, focused.filtered)
            if (focused.filtered) {
                assertEquals(4, focused.lines.single().colorIndex)
                assertEquals("a", focused.lines.single().id)
                assertEquals(focused.lines.single().points, focused.spark)
            } else {
                assertEquals(metricSummary(metric, machine).valueText, focused.valueText)
                assertTrue(focused.lines.all { it.colorIndex == null && it.id != "2" })
            }
        }
        assertEquals("28", metricSummary(GENERATION_SPEED, machine, "a").valueText)
        assertEquals("—", metricSummary(CPU, machine, "c").valueText)
    }

    @Test fun missingIsNotZeroOrThroughput() {
        val old = machine.copy(instances = listOf(a.copy(generationSpeed = null, generation = 45.0, queued = 0)),
            gpus = listOf(card.copy(monitored = false)))
        assertEquals("—", metricSummary(GENERATION_SPEED, old).valueText)
        assertEquals("0", metricSummary(REQUESTS_QUEUED, old).valueText)
        assertEquals("—", metricSummary(VRAM, old).valueText)
        for (metric in MetricId.entries) assertEquals("—", metricSummary(metric, Machine("m", "")).valueText)
    }

    @Test fun scopeLabelsDistinguishCardsFromInstances() {
        assertEquals(8, MetricId.entries.count { it.instanceScoped })
        assertEquals("整卡 · 最高", metricSummary(TEMP, machine, "a").unitNote)
        assertEquals("整机", metricSummary(MEMORY, machine).unitNote)
        assertEquals("整卡", metricSummary(VRAM, machine).unitNote)
        assertEquals("", metricSummary(TTFT, machine, "a").unitNote)
    }
}
