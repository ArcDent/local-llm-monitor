package llmon.app.core

import org.junit.Assert.*
import org.junit.Test

class WireTest {
    private val info = Wire.info("""{"version":"v0.3.0","api_version":"v1","hostname":"home-linux","machine_id":"machine",
        "key":{"id":"testkey0","name":"手机","scope":"operate"},"new":true}""")
    private val items = Wire.instances("""{"instances":[
        {"id":"z","name":"service","display_name":"chatbot","state":"running","reason":"","crash_loop":false,
         "address":"10.0.0.1:18000","requires_key":true,"model_ids":["one","two"],"framework":"llama.cpp",
         "framework_version":"b13310","model":"chatbot.gguf","current_revision_id":"rev","revision":4,
         "revision_pending":true,"invocation_id":"batch","started_at":123,"restarts":2,"autostart":true,
         "port_in_use":true,"start_warning":"警告","next_start_blocked_reason":"重新保存","needs_review":true},
        {"id":"a","name":"coder","state":"stopped","stop_reason":"requested","started_at":null,"restarts":null,"failure":null},
        {"id":"n","name":"future","state":"unknown","extra":[{}]}]}""")
    private val alerts = Wire.alerts("""{"checked_at":300,"complete":false,"alerts":[
        {"id":"1","kind":"queue","instance_id":"z","instance_name":"chatbot","since":100,"text":"3 个请求正在排队"},
        {"kind":"future"},{"kind":"hot"}],"recent":[{"kind":"new"},
        {"id":"2","kind":"crash_loop","instance_id":"z","instance_name":"chatbot","since":10,"ended_at":90,"text":"失败"}]}""")
    @Test fun noSampleYet() {
        // 推理机器刚启动时服务端返回 null，不能当成版本太旧。
        val empty = Wire.latest("""{"ts":null,"instances":[{"id":"z","generation_tps":null}],"gpus":[]}""")
        assertNull(empty.ts)
        assertNull(empty.instances.single().generationTps)
    }

    private val latest = Wire.latest("""{"ts":301,"instances":[
        {"id":"a","generation_tps":0,"vram_bytes":0},
        {"id":"z","generation_tps":45.25,"prompt_tps":null,"requests_processing":2,"requests_queued":3,
         "ttft_ms":10.5,"itl_ms":5,"kv_cache_ratio":0.25,"vram_bytes":4294967296,"memory_bytes":4321098765,"cpu_cores":1.5}],
        "gpus":[{"id":"gpu-a","index":1,"name":"A","used_vram_bytes":4500000000,"total_vram_bytes":8589934592,
         "utilization":0.7,"power_watts":null,"temperature_c":87,"instances":[{"id":"z","vram_bytes":4294967296}]},
         {"id":"gpu-b","index":0,"name":"B","used_vram_bytes":null,"total_vram_bytes":null,"instances":null}],
        "memory":{"used_bytes":500},"cpu_utilization":0.3,"extra":true}""")
    private val range = Wire.range("""{"series":[
        {"kind":"instance","id":"z","metric":"generation_tps","points":[[10,3],[10010,null],[20010,1.5]]},
        {"kind":"gpu","id":"gpu-a","metric":"temperature_c","points":[[10,85],[10010,87]]},
        {"kind":"gpu","id":"gpu-a","metric":"utilization","points":[[10,0.6],[10010,null]]},
        {"kind":"host","id":"z","metric":"generation_tps","points":[[10,55]]}]}""")

    @Test fun parseDocumentedFields() {
        assertEquals(Wire.Info("machine", "home-linux", "v0.3.0", "v1", "testkey0", "手机", Scope.OPERATE), info)
        assertEquals(Wire.Item("z", "service", "chatbot", RunState.RUNNING, "", "", false, "10.0.0.1:18000", true,
            listOf("one", "two"), "llama.cpp", "b13310", "chatbot.gguf", "rev", 4, true, "batch", 123, 2, true,
            true, "警告", "重新保存", true, null), items.first())
        assertEquals("requested", items[1].stopReason)
        assertNull(items[1].startedAt)
        assertNull(items[1].restarts)
        assertEquals(RunState.UNAVAILABLE, items.last().state)
        assertFalse(alerts.complete)
        assertEquals(300L, alerts.checkedAt)
        assertEquals(AlertKind.QUEUE, alerts.alerts.single().kind)
        assertEquals(90L, alerts.recent.single().endedAt)
        assertEquals(Wire.Reading("z", 45.25, null, 2, 3, 10.5, 5.0, 0.25, 4294967296, 4321098765, 1.5), latest.instances[1])
        assertNull(latest.gpus[1].totalBytes)
        assertEquals(0.3, latest.cpuUtilization)
        assertEquals("""{"used_bytes":500}""", latest.memory.toString())
        assertEquals(Wire.Point(10010, null), range[0].points[1])
    }

    @Test fun joinByIdAndMetricPreserveOrderAndGaps() {
        val machine = machineView(info, items, alerts, latest, range)
        assertEquals(listOf("chatbot", "coder", "future"), machine.instances.map { it.name })
        val row = machine.instances.first()
        assertEquals("llama.cpp b13310", row.framework)
        assertTrue(row.queueAlert && row.needsReview)
        assertEquals("重新保存", row.blocked)
        assertEquals(45.25, row.generation)
        assertNull(row.prompt)
        assertEquals(listOf(3.0, null, 1.5), row.series)
        assertTrue(machine.instances[1].series.isEmpty())
        assertNull(machine.instances[1].generation)
        assertNull(machine.instances[1].since)
        val card = machine.gpus.first()
        assertEquals(listOf(GpuPart("z", 4294967296)), card.parts)
        assertNull(card.otherBytes)
        assertNull(card.power)
        assertNull(machine.gpus[1].parts)
        assertNull(machine.gpus[1].totalBytes)
        assertEquals(8589934592L, card.totalBytes)
        assertEquals(listOf(85.0, 87.0), card.temperatures)
        assertEquals(listOf(0.6, null), card.utilizations)
        assertEquals(listOf("chatbot 在排队", "显卡 1 温度 87°C"), machine.alerts.map { it.title })
        assertEquals(PastAlert("2", "chatbot", "崩溃过", 10, 90), machine.past.single())
        val stopped = items[0].copy(state = RunState.STOPPED)
        val next = machineView(info, listOf(stopped), alerts, latest.copy(ts = 900), range, Prefs(hotAt = 90), machine)
        assertEquals(900L, next.instances.single().since)
        assertEquals(1, next.alerts.size)
    }

    @Test fun frameworksAndFailure() {
        for (fw in listOf("llama.cpp", "strata", "sglang", "ktransformers", "vllm")) {
            val item = items[0].copy(framework = fw)
            val row = machineView(info, listOf(item), alerts, latest, range).instances.single()
            val activeOnly = fw in setOf("sglang", "ktransformers", "vllm")
            assertEquals(activeOnly, row.ttftWithQueue)
            assertEquals(if (activeOnly) "仅统计活跃请求占用，不含可淘汰提示缓存" else "包含留在槽里供复用的提示缓存", row.kvNote)
        }
        val item = Wire.instance("""{"id":"z","state":"failed","failure":{"summary":"显存不足","kind":"oom","log_tail":"a\nb\n"}}""")
        assertEquals("oom", item.failure?.kind)
        val row = machineView(info, listOf(item), alerts, latest, range).instances.single()
        assertEquals("显存不足", row.reason)
        assertEquals(listOf("a", "b"), row.log)
        assertNull(row.generation)
    }

    @Test fun webPaletteUsesSortedIdsAndReservesVisibleColorsFirst() {
        val ids = listOf("e", "a", "b", "a", "chatbot", "coder", "测试")
        val palette = instanceColors(ids)
        assertEquals(mapOf("a" to 7, "b" to 12, "coder" to 4, "e" to 8, "chatbot" to 6, "测试" to 10),
            palette.mapValues { it.value.index })
        assertEquals(palette, instanceColors(ids.reversed()))
        val kept = instanceColors(listOf("e", "a", "f"), instanceColors(listOf("e")), palette)
        assertEquals(7, kept.getValue("e").slot)
        assertEquals(8, kept.getValue("a").slot)
        assertEquals(9, kept.getValue("f").slot)
        assertEquals(8, instanceColors(listOf("e"), memory = palette).getValue("e").slot)
        val all = instanceColors(('a'..'n').map { it.toString() })
        assertEquals((1..14).toSet(), all.values.map { it.slot }.toSet())
        assertTrue(all.values.all { it.index in 1..12 })
    }

    @Test fun stoppedInstancesDoNotGenerateAlertsOnTheirOwn() {
        val none = Wire.alerts("""{"checked_at":300,"complete":true,"alerts":[],"recent":[]}""")
        for (reason in listOf("requested", "unknown")) {
            val item = items[1].copy(stopReason = reason)
            val machine = machineView(info, listOf(item), none, latest.copy(gpus = emptyList()), emptyList())
            assertTrue(machine.alerts.isEmpty())
            assertTrue(machine.gpus.isEmpty())
            assertTrue(machine.instances.single().series.isEmpty())
        }
        for ((kind, expected) in mapOf("failed" to AlertKind.FAILED, "exited" to AlertKind.EXITED, "slow" to AlertKind.SLOW)) {
            val report = Wire.alerts("""{"checked_at":300,"complete":true,"alerts":[{"id":"1","kind":"$kind",
                "instance_name":"coder","instance_id":"a","text":"提示","since":100}],"recent":[]}""")
            assertEquals(expected, report.alerts.single().kind)
        }
    }

    @Test fun connectionTableAndBindingContext() {
        assertEquals(Trouble.NONE, info.trouble)
        assertEquals(Trouble.OLD, info.copy(apiVersion = "v2").trouble)
        val cases = mapOf(
            Trouble.AWAY to listOf(Failure.Offline, Failure.NoAddress),
            Trouble.UNREACHABLE to listOf(Failure.Closed, Failure.Timeout, Failure.UntrustedCertificate, Failure.NoEncryption(true)),
            Trouble.OTHER_MACHINE to listOf(Failure.WrongMachine, Failure.Unverified(true)),
            Trouble.OLD to listOf(Failure.NoEncryption(false), Failure.UnsupportedApi, Failure.Http(404, "not_found")),
            Trouble.KEY to listOf(Failure.Http(401, "invalid_key")),
            Trouble.DOMAIN to listOf(Failure.Http(403, "domain_not_allowed"), Failure.Http(421, "wrong_host")),
            Trouble.NONE to listOf(Failure.Http(429, "too_many_failures"), Failure.Http(503, "unavailable"), Failure.Unverified(false)),
        )
        for ((want, failures) in cases) for (failure in failures) assertEquals(failure.toString(), want, troubleOf(failure))
        assertEquals("无法确认这台推理机器，请检查地址和管理密钥", Failure.Unverified(false).bindingMessage)
    }

    @Test fun gpuSettingsFillOnlyMissingMonitoringFlags() {
        val prefs = listOf(GpuPref("gpu-a", false, "A"), GpuPref("gpu-b", true, "B"))
        assertNull(latest.gpus.first().monitored)
        val old = machineView(info, items, alerts, latest, range, gpuSettings = prefs)
        assertEquals(listOf(false, true), old.gpus.map { it.monitored })
        val data = Wire.latest("""{"gpus":[{"id":"gpu-a","index":1,"monitored":true},
            {"id":"gpu-b","index":0,"monitored":false}]}""")
        val current = machineView(info, items, alerts, data, range, gpuSettings = prefs)
        assertEquals(listOf(true, false), current.gpus.map { it.monitored })
        assertEquals(listOf("A", "B"), current.gpus.map { it.note })
    }

    @Test fun extendedReadingsAndOldResponses() {
        val old = machineView(info, items, alerts, latest, range)
        val row = old.instances.first()
        assertNull(row.generationSpeed)
        assertEquals("", row.nextStartAction)
        assertTrue(old.gpus.all { it.monitored })
        assertEquals("service", row.serviceName)
        assertTrue(row.revisionPending && row.autostart && row.portInUse && row.requiresKey)
        assertEquals(5.0, row.itlMs)
        assertEquals(4321098765L, row.memoryBytes)
        assertEquals(1.5, row.cpuCores)
        val data = Wire.latest("""{"ts":4,"instances":[{"id":"z","generation_speed":33}],
            "gpus":[{"id":"g","index":0,"monitored":false}],"cpu_utilization":0.2,
            "memory":{"total_bytes":9000000000,"used_bytes":3000000000}}""")
        val x = Wire.instance("""{"id":"z","state":"running","next_start_action":"resave"}""")
        val curves = Wire.range("""{"series":[
            {"kind":"instance","id":"z","metric":"generation_speed","points":[[1,21],[2,null]]},
            {"kind":"instance","id":"z","metric":"ttft_ms","points":[[2,12]]},
            {"kind":"host","id":"system","metric":"used_bytes","points":[[1,400]]},
            {"kind":"host","id":"system","metric":"cpu_utilization","points":[[1,0.25]]},
            {"kind":"gpu","id":"g","metric":"used_vram_bytes","points":[[1,500]]},
            {"kind":"gpu","id":"g","metric":"power_watts","points":[[1,44]]}]}""")
        val m = machineView(info, listOf(x), alerts, data, curves, gpuSettings = listOf(GpuPref("g", false, "显卡 A")))
        assertEquals(33.0, m.instances.single().generationSpeed)
        assertEquals("resave", m.instances.single().nextStartAction)
        assertEquals(listOf(21.0, null), m.instances.single().metricSeries[MetricId.GENERATION_SPEED])
        assertEquals(listOf(null, 12.0), m.instances.single().metricSeries[MetricId.TTFT])
        assertEquals(9000000000L, m.memoryTotalBytes)
        assertEquals(3000000000L, m.memoryUsedBytes)
        assertEquals(0.2, m.cpuUtilization)
        assertEquals(listOf(.25), m.cpuSeries)
        assertEquals(listOf(400.0), m.memoryUsedSeries)
        assertFalse(m.gpus.single().monitored)
        assertEquals("显卡 A", m.gpus.single().note)
        assertEquals(listOf(44.0), m.gpus.single().powerSeries)
        assertEquals(listOf(500.0), m.gpus.single().vramUsedSeries)
    }

    @Test fun historyTimeComesFromSamplesOrTicksOnly() {
        val live = machineView(info, items, alerts, latest, range)
        assertEquals(301L, live.sampleTsMs)
        assertTrue(live.exactSampleTs)
        assertEquals(MetricRange.M15, live.cachedRange)
        val bins = machineView(info, items, alerts, latest.copy(ts = null), range)
        assertEquals(20010L, bins.sampleTsMs)
        assertFalse(bins.exactSampleTs)
        val empty = machineView(info, items, alerts, latest.copy(ts = null), emptyList())
        assertNull(empty.cachedRange)
        assertNull(empty.sampleTsMs)
    }
}
