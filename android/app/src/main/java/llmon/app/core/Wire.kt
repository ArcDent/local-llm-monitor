package llmon.app.core

import kotlinx.serialization.json.*

private fun JsonObject.text(key: String) = get(key)?.jsonPrimitive?.contentOrNull.orEmpty()
private fun JsonObject.flag(key: String) = get(key)?.jsonPrimitive?.booleanOrNull == true
private fun JsonObject.number(key: String) = get(key)?.jsonPrimitive?.doubleOrNull
private fun JsonObject.long(key: String) = get(key)?.jsonPrimitive?.longOrNull
private fun JsonObject.int(key: String) = get(key)?.jsonPrimitive?.intOrNull
private fun JsonObject.list(key: String) = (get(key) as? JsonArray).orEmpty()
private fun json(text: String) = Json.parseToJsonElement(text).jsonObject

object Wire {
    data class Info(
        val machineId: String, val hostname: String, val version: String, val apiVersion: String,
        val keyId: String, val keyName: String, val scope: Scope,
    ) {
        val trouble: Trouble get() = if (apiVersion == "v1") Trouble.NONE else troubleOf(Failure.UnsupportedApi)
    }

    fun info(text: String): Info = with(json(text)) {
        val key = getValue("key").jsonObject
        Info(text("machine_id"), text("hostname"), text("version"), text("api_version"),
            key.text("id"), key.text("name"), Scope.valueOf(key.text("scope").uppercase()))
    }

    data class Item(
        val id: String, val name: String, val displayName: String, val state: RunState, val reason: String,
        val stopReason: String, val crashLoop: Boolean, val address: String, val requiresKey: Boolean,
        val modelIds: List<String>, val framework: String, val frameworkVersion: String, val model: String,
        val currentRevisionId: String, val revision: Int?, val revisionPending: Boolean, val invocationId: String,
        val startedAt: Long?, val restarts: Int?, val autostart: Boolean, val portInUse: Boolean,
        val startWarning: String, val nextStartBlockedReason: String, val needsReview: Boolean, val failure: Problem?,
        val nextStartAction: String = "",
    )
    data class Problem(val summary: String, val kind: String, val logTail: List<String>)

    fun instances(text: String): List<Item> = json(text).list("instances").map { item(it.jsonObject) }
    fun instance(text: String): Item = item(json(text))

    private fun item(row: JsonObject): Item = with(row) {
        val stateName = text("state")
        val state = RunState.entries.find { it.name.lowercase() == stateName } ?: RunState.UNAVAILABLE
        val failure = (get("failure") as? JsonObject)?.let { f ->
            Problem(f.text("summary"), f.text("kind"), f.text("log_tail").trimEnd().ifEmpty { null }?.lines().orEmpty())
        }
        Item(
            id = text("id"), name = text("name"), displayName = text("display_name"), state = state,
            reason = text("reason"), stopReason = text("stop_reason"), crashLoop = flag("crash_loop"),
            address = text("address"), requiresKey = flag("requires_key"),
            modelIds = list("model_ids").map { it.jsonPrimitive.content }, framework = text("framework"),
            frameworkVersion = text("framework_version"), model = text("model"),
            currentRevisionId = text("current_revision_id"), revision = int("revision"),
            revisionPending = flag("revision_pending"), invocationId = text("invocation_id"),
            startedAt = long("started_at"), restarts = int("restarts"), autostart = flag("autostart"),
            portInUse = flag("port_in_use"), startWarning = text("start_warning"),
            nextStartBlockedReason = text("next_start_blocked_reason"), needsReview = flag("needs_review"), failure = failure,
            nextStartAction = text("next_start_action"),
        )
    }

    data class Alerts(val checkedAt: Long, val complete: Boolean, val alerts: List<Issue>, val recent: List<Issue>)
    data class Issue(val id: String, val kind: AlertKind, val instanceId: String, val instanceName: String,
                     val since: Long, val text: String, val endedAt: Long? = null)

    fun alerts(text: String): Alerts = with(json(text)) {
        fun issues(key: String) = list(key).mapNotNull {
            val a = it.jsonObject
            val kind = when (a.text("kind")) {
                "failed" -> AlertKind.FAILED
                "crash_loop" -> AlertKind.CRASH_LOOP
                "exited" -> AlertKind.EXITED
                "queue" -> AlertKind.QUEUE
                "slow" -> AlertKind.SLOW
                else -> return@mapNotNull null
            }
            Issue(a.text("id"), kind, a.text("instance_id"), a.text("instance_name"),
                a.getValue("since").jsonPrimitive.long, a.text("text"), a.long("ended_at"))
        }
        Alerts(getValue("checked_at").jsonPrimitive.long, flag("complete"), issues("alerts"), issues("recent"))
    }

    data class Reading(val id: String, val generationTps: Double?, val promptTps: Double?, val processing: Int?,
                       val queued: Int?, val ttftMs: Double?, val itlMs: Double?, val kvCacheRatio: Double?,
                       val vramBytes: Long?, val memoryBytes: Long?, val cpuCores: Double?, val generationSpeed: Double? = null)
    data class Card(val id: String, val index: Int, val name: String, val usedBytes: Long?, val totalBytes: Long?,
                    val utilization: Double?, val powerWatts: Double?, val temperature: Double?, val parts: List<GpuPart>?,
                    val monitored: Boolean? = null)
    /** 最近 6 秒没有采样时 ts 是 null，各项读数也都是 null。 */
    data class Latest(val ts: Long?, val instances: List<Reading>, val gpus: List<Card>,
                      val memory: JsonElement?, val cpuUtilization: Double?)

    fun latest(text: String): Latest = with(json(text)) {
        val readings = list("instances").map { reading(it.jsonObject) }
        val cards = list("gpus").map { card(it.jsonObject) }
        Latest(long("ts"), readings, cards,
            get("memory")?.takeUnless { it == JsonNull }, number("cpu_utilization"))
    }

    private fun reading(row: JsonObject): Reading = with(row) {
        Reading(text("id"), number("generation_tps"), number("prompt_tps"), int("requests_processing"),
            int("requests_queued"), number("ttft_ms"), number("itl_ms"), number("kv_cache_ratio"),
            long("vram_bytes"), long("memory_bytes"), number("cpu_cores"), number("generation_speed"))
    }

    private fun card(row: JsonObject): Card = with(row) {
        val parts = (get("instances") as? JsonArray)?.let { entries ->
            entries.map { p -> GpuPart(p.jsonObject.text("id"), p.jsonObject.long("vram_bytes") ?: return@let null) }
        }
        Card(text("id"), getValue("index").jsonPrimitive.int, text("name"), long("used_vram_bytes"),
            long("total_vram_bytes"), number("utilization"), number("power_watts"), number("temperature_c"), parts,
            get("monitored")?.jsonPrimitive?.booleanOrNull)
    }

    data class Point(val ts: Long, val value: Double?)
    data class Series(val kind: String, val id: String, val metric: String, val points: List<Point>)

    fun range(text: String): List<Series> = json(text).list("series").map {
        val s = it.jsonObject
        val points = s.list("points").map { point ->
            Point(point.jsonArray[0].jsonPrimitive.long, point.jsonArray[1].jsonPrimitive.doubleOrNull)
        }
        Series(s.text("kind"), s.text("id"), s.text("metric"), points)
    }
}

// 网页从第 13 个实例起另算颜色，手机只有 12 种，从头再用。
data class InstanceColor(val slot: Int) {
    val index: Int get() = (slot - 1) % 12 + 1
}

fun instanceColors(ids: Collection<String>, previous: Map<String, InstanceColor> = emptyMap(),
                   memory: Map<String, InstanceColor> = emptyMap()): Map<String, InstanceColor> {
    val ordered = ids.toSortedSet()
    val colors = mutableMapOf<String, InstanceColor>()
    val used = mutableSetOf<Int>()
    for (palette in listOf(previous, memory)) for (id in ordered) {
        val color = palette[id] ?: continue
        if (id !in colors && used.add(color.slot)) colors[id] = color
    }
    var overflow = 13
    for (id in ordered) {
        if (id in colors) continue
        val hash = id.fold(2166136261u) { h, char -> (h xor char.code.toUInt()) * 16777619u }
        val start = ((hash xor (hash shr 12)) % 12u).toInt()
        val slot = (0..11).map { (start + it) % 12 + 1 }.firstOrNull { it !in used } ?: run {
            while (overflow in used) overflow++
            overflow++
        }
        colors[id] = InstanceColor(slot)
        used.add(slot)
    }
    return colors
}

internal fun Wire.Issue.alert(): Alert {
    val label = when (kind) {
        AlertKind.FAILED -> "启动失败"
        AlertKind.CRASH_LOOP -> "反复崩溃"
        AlertKind.EXITED -> "意外退出"
        AlertKind.QUEUE -> "在排队"
        AlertKind.SLOW -> "首 token 延迟变慢"
        else -> error("非管理 API 异常")
    }
    return Alert(id, kind, instanceId, title = "$instanceName $label", text = text, since = since)
}

private val frameworkNames = mapOf("vllm" to "vLLM", "sglang" to "SGLang", "ktransformers" to "KTransformers", "strata" to "Strata")

fun machineView(info: Wire.Info, instances: List<Wire.Item>, alerts: Wire.Alerts, latest: Wire.Latest,
                range: List<Wire.Series>, prefs: Prefs = Prefs(), previous: Machine? = null,
                colorMemory: Map<String, InstanceColor> = emptyMap(), forward: ForwardInfo? = null,
                tasks: List<BgTask> = emptyList(), gpuSettings: List<GpuPref> = emptyList()): Machine {
    val old = previous?.takeIf { it.id == info.machineId }?.instances.orEmpty().associateBy { it.id }
    val ids = instances.map { it.id } + range.filter { it.kind == "instance" }.map { it.id }
    val visible = old.mapValues { (id, item) ->
        colorMemory[id]?.takeIf { it.index == item.color } ?: InstanceColor(item.color)
    }
    val colors = instanceColors(ids, visible, colorMemory)
    val readings = latest.instances.associateBy { it.id }
    val series = range.associateBy { Triple(it.kind, it.id, it.metric) }
    fun curve(kind: String, id: String, metric: String) = series[Triple(kind, id, metric)]?.points.orEmpty().map { it.value }
    val host = range.filter { it.kind == "host" }.associateBy { it.metric }
    val memory = latest.memory as? JsonObject
    val gpuPrefs = gpuSettings.associateBy { it.id }
    // 延迟只返回有请求的时间格，不能把不同实例的第一个请求当作发生在同一时刻。
    val ticks = range.asSequence().flatMap { it.points.asSequence() }.map { it.ts }.toSortedSet()
    fun metrics(id: String) = buildMap {
        for (metric in MetricId.entries) {
            val key = if (metric == MetricId.MEMORY) "memory_bytes" else metric.wireMetric
            val points = series[Triple("instance", id, key)]?.points ?: continue
            put(metric, if (metric.group == MetricGroup.LATENCY) {
                val samples = points.associate { it.ts to it.value }
                ticks.map { samples[it] }
            } else points.map { it.value })
        }
    }
    val active = alerts.alerts.map { it.alert() }
    fun Wire.Item.view(): Instance {
        val cached = framework == "llama.cpp" || framework == "strata"
        val fw = frameworkNames[framework] ?: framework
        val r = readings[id]?.takeIf { state == RunState.RUNNING }
        val prior = old[id]
        // 管理 API 没有停止时间，只能从亲眼读到的状态变化开始计时。
        val since = when {
            state == RunState.RUNNING || state == RunState.STARTING -> startedAt
            prior == null -> null
            prior.state == state -> prior.since
            else -> latest.ts
        }
        return Instance(
            id = id, name = displayName.ifBlank { name }, state = state, framework = "$fw $frameworkVersion".trim(),
            model = model, address = address, modelIds = modelIds, revision = revision,
            revisionId = currentRevisionId, invocationId = invocationId, generation = r?.generationTps,
            prompt = r?.promptTps, processing = r?.processing, queued = r?.queued,
            queueAlert = active.any { it.instanceId == id && it.kind == AlertKind.QUEUE },
            vramBytes = r?.vramBytes, ttftMs = r?.ttftMs,
            ttftWithQueue = !cached, kvRatio = r?.kvCacheRatio,
            kvNote = if (cached) "包含留在槽里供复用的提示缓存" else "仅统计活跃请求占用，不含可淘汰提示缓存",
            since = since, startedAt = startedAt, restarts = restarts, reason = failure?.summary ?: reason,
            shortReason = failure?.summary ?: reason, log = failure?.logTail.orEmpty(), blocked = nextStartBlockedReason, warning = startWarning,
            needsReview = needsReview, color = colors.getValue(id).index, series = curve("instance", id, "generation_tps"),
            serviceName = name, generationSpeed = r?.generationSpeed, itlMs = r?.itlMs,
            memoryBytes = r?.memoryBytes, cpuCores = r?.cpuCores, revisionPending = revisionPending,
            autostart = autostart, portInUse = portInUse, requiresKey = requiresKey, nextStartAction = nextStartAction,
            metricSeries = metrics(id),
        )
    }
    val cards = latest.gpus.map { g ->
        Gpu(g.id, g.index, g.name, g.temperature, g.powerWatts, g.utilization, g.usedBytes, g.totalBytes, g.parts,
            temperatures = curve("gpu", g.id, "temperature_c"), utilizations = curve("gpu", g.id, "utilization"),
            monitored = g.monitored ?: gpuPrefs[g.id]?.monitored ?: true, note = gpuPrefs[g.id]?.note.orEmpty(),
            powerSeries = curve("gpu", g.id, "power_watts"),
            vramUsedSeries = curve("gpu", g.id, "used_vram_bytes"))
    }
    val past = alerts.recent.mapNotNull { a ->
        val what = when (a.kind) {
            AlertKind.CRASH_LOOP, AlertKind.EXITED -> "崩溃过"
            AlertKind.QUEUE -> "排过队"
            AlertKind.SLOW -> "首 token 延迟变慢过"
            else -> "启动失败"
        }
        PastAlert(a.id, a.instanceName, what, a.since, a.endedAt ?: return@mapNotNull null)
    }
    val hot = latest.gpus.filter { (it.temperature ?: return@filter false) >= prefs.hotAt }.map {
        Alert(it.hotId, AlertKind.HOT, gpuIndex = it.index, title = "显卡 ${it.index} 温度 ${it.degrees}°C",
            text = "提醒温度 ${prefs.hotAt}°C", since = latest.ts ?: 0)
    }
    return Machine(info.machineId, info.hostname, info.scope, info.version, trouble = info.trouble,
        instances = instances.map { it.view() }, gpus = cards, alerts = active + hot, past = past,
        memoryTotalBytes = memory?.long("total_bytes"), memoryUsedBytes = memory?.long("used_bytes"),
        memoryUsedSeries = host["used_bytes"]?.points.orEmpty().map { it.value }, cpuUtilization = latest.cpuUtilization,
        cpuSeries = host["cpu_utilization"]?.points.orEmpty().map { it.value }, forward = forward, tasks = tasks,
        cachedRange = prefs.metricRange.takeIf { range.any { s -> s.points.any { it.value != null } } },
        sampleTsMs = latest.ts ?: ticks.lastOrNull(), exactSampleTs = latest.ts != null, historyTicks = ticks.toList())
}
