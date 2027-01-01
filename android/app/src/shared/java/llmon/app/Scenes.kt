package llmon.app

import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import kotlin.math.roundToLong
import kotlinx.serialization.json.*
import llmon.app.core.*
import llmon.app.ui.*

private const val GiB = 1L shl 30
private const val MiB = 1L shl 20

private fun JsonObject.str(key: String) = getValue(key).jsonPrimitive.content
private fun JsonObject.optional(key: String) = get(key)?.jsonPrimitive?.contentOrNull
private fun JsonObject.num(key: String) = getValue(key).jsonPrimitive.doubleOrNull
private fun JsonObject.optionalNum(key: String) = get(key)?.jsonPrimitive?.doubleOrNull
private fun JsonObject.flag(key: String) = get(key)?.jsonPrimitive?.booleanOrNull == true
private fun JsonObject.flagOr(key: String, default: Boolean) = get(key)?.jsonPrimitive?.booleanOrNull ?: default
private fun JsonObject.items(key: String) = getValue(key).jsonArray.map { it.jsonObject }
private fun JsonObject.optionalItems(key: String) = (get(key) as? JsonArray)?.map { it.jsonObject }.orEmpty()
private fun JsonObject.points(key: String) = getValue(key).jsonArray.map { it.jsonPrimitive.doubleOrNull }
private fun JsonObject.optionalPoints(key: String) = (get(key) as? JsonArray)?.map { it.jsonPrimitive.doubleOrNull }.orEmpty()
private fun JsonObject.strings(key: String) = getValue(key).jsonArray.map { it.jsonPrimitive.content }
private fun JsonObject.optionalStrings(key: String) = (get(key) as? JsonArray)?.map { it.jsonPrimitive.content }.orEmpty()

// 聚焦、指标选择器和详图是看板内部状态，不属于导航位置或用户偏好。
internal data class Scene(
    val state: AppState, val place: Place,
    val focus: String?, val picker: Boolean, val expanded: MetricId?,
)

fun loadScene(json: String): Pair<AppState, Place> = readScene(json).let { it.state to it.place }

internal fun readScene(json: String): Scene {
    val root = Json.parseToJsonElement(json).jsonObject
    val ui = root.getValue("ui").jsonObject
    val tab = when (ui.optional("tab")?.lowercase()) {
        "ops" -> Tab.OPS
        "gpu" -> Tab.GPU
        "set" -> Tab.SET
        else -> Tab.DASH
    }
    val sub = ui["sub"]?.jsonObject?.let { s ->
        when (s.str("kind")) {
            "box" -> Sub.MachinePage(s.str("id"))
            "notes" -> Sub.NoticePage
            "launch" -> Sub.Launch
            "entry" -> Sub.Forward
            "models" -> Sub.Models(s.optional("seg") ?: "weights")
            "frameworks" -> Sub.Frameworks(s.optional("seg") ?: "reg")
            "takeover" -> Sub.Takeover
            "autostart" -> Sub.Autostart
            "tasks" -> Sub.Tasks
            else -> null
        }
    }
    val metrics = if ("metrics" in ui && ui["metrics"] is JsonArray) {
        ui.getValue("metrics").jsonArray.mapNotNull { el ->
            val key = el.jsonPrimitive.contentOrNull ?: return@mapNotNull null
            MetricId.entries.find { it.key == key }
        }
    } else {
        DEFAULT_METRICS
    }
    val metricRange = ui.optional("range")?.let { raw ->
        MetricRange.entries.find { it.apiValue == raw }
    } ?: MetricRange.M15
    val parsed = root.items("machines").map { it.machineWithOps() }
    val machines = parsed.map { it.first }
    val firstOps = parsed.firstOrNull()?.second ?: OpsSnapshot()
    val state = AppState(
        // 样式稿导出时固定用浅色。
        prefs = Prefs(look = Look.LIGHT, metrics = metrics, metricRange = metricRange),
        machines = machines,
        appVersion = "v0.3.0",
        network = if (ui.optional("net") == "cell") Network.CELLULAR else Network.WIFI,
        binding = ui["bind"]?.jsonObject?.binding(machines.firstOrNull()),
        update = ui["up"]?.jsonObject?.update() ?: Update(),
        ops = firstOps,
    )
    val place = Place(
        tab = tab,
        detail = ui.optional("detail"),
        detailTab = ui.optional("detailTab") ?: "over",
        sub = sub,
        machinesMenu = ui.optional("menu") == "machines",
    )
    return Scene(state, place, ui.optional("focusModel"), ui.flag("pickMetrics"),
        ui.optional("expMetric")?.let { key -> MetricId.entries.single { it.key == key } })
}

fun loadSceneOps(json: String): Map<String, OpsSnapshot> {
    val root = Json.parseToJsonElement(json).jsonObject
    return root.items("machines").associate { m ->
        val (machine, ops) = m.machineWithOps()
        machine.id to ops
    }
}

private fun JsonObject.machineWithOps(): Pair<Machine, OpsSnapshot> {
    val checked = (optionalNum("checked") ?: 0.0).roundToLong()
    val sample = (optionalNum("sampleTsMs") ?: optionalNum("ts"))?.roundToLong()
    val ticks = (get("historyTicks") as? JsonArray)?.map { it.jsonPrimitive.long }
    val end = sample ?: ticks?.lastOrNull() ?: optionalNum("grid")?.roundToLong()
    // App.load 固定打开 15 分钟快照，后台检查时间不是曲线的截止时间。
    val cached = optional("cachedRange")?.let { key -> MetricRange.entries.single { it.apiValue == key } }
        ?: MetricRange.M15.takeIf { end != null }

    val instObjs = optionalItems("insts")
    val instances = instObjs.map { it.instance() }
    val gpus = optionalItems("gpus").map { it.gpu() }
    val forward = (get("forward") as? JsonObject)?.forwardInfo(instances)
    val tasks = optionalItems("tasks").map { it.bgTask(checked) }

    val hostSpec = get("hostSpec") as? JsonObject
    val memoryTotalBytes = optionalNum("memoryTotalBytes")?.roundToLong()
        ?: hostSpec?.optionalNum("memTotal")?.let { (it * GiB).roundToLong() }
    val memoryUsedBytes = optionalNum("memoryUsedBytes")?.roundToLong()
        ?: hostSpec?.optionalNum("memUsed")?.let { (it * GiB).roundToLong() }
    val memoryUsedSeries = when {
        get("hostMemSeries") is JsonArray -> optionalPoints("hostMemSeries").map { it?.times(GiB.toDouble()) }
        get("memoryUsedSeries") is JsonArray -> optionalPoints("memoryUsedSeries")
        else -> emptyList()
    }
    val cpuUtilization = optionalNum("cpuUtilization")

    val machine = Machine(
        id = str("id"),
        name = str("name"),
        scope = Scope.valueOf(str("key").uppercase()),
        version = str("version"),
        route = (optionalNum("route") ?: 0.0).toInt(),
        checkedAt = checked,
        loading = flag("loading"),
        staleSince = (optionalNum("stale") ?: 0.0).roundToLong().takeIf { it > 0 },
        trouble = when (optional("trouble")) {
            "wrong" -> Trouble.OTHER_MACHINE
            "key" -> Trouble.KEY
            "domain" -> Trouble.DOMAIN
            "old" -> Trouble.OLD
            else -> when {
                flag("away") -> Trouble.AWAY
                flag("offline") -> Trouble.UNREACHABLE
                else -> Trouble.NONE
            }
        },
        addresses = optionalItems("addrs").map {
            val via = if (it.str("kind") == "ts") Via.TAILSCALE else Via.valueOf(it.str("kind").uppercase())
            val status = if (it.str("state") == "fail") AddressState.FAILED else AddressState.valueOf(it.str("state").uppercase())
            AddressView(it.str("url"), via, status, it.optional("reason").orEmpty())
        },
        instances = instances,
        gpus = gpus,
        alerts = optionalItems("alerts").map {
            val kind = if (it.str("kind") == "gpu") AlertKind.HOT else AlertKind.valueOf(it.str("kind").uppercase())
            Alert(it.str("id"), kind, it.optional("inst"), it.optional("gpu")?.toInt(), it.str("title"), it.str("text"))
        },
        // 新稿只给整句，未提供事件起止时间。
        past = optionalItems("recent").map { PastAlert(it.str("id"), "", it.str("text"), 0L, 0L) },
        sampleTsMs = end,
        exactSampleTs = flagOr("exactSampleTs", sample != null),
        cachedRange = cached,
        historyTicks = ticks ?: if (end == null || cached == null) emptyList() else List(cached.maxPoints) { i ->
            end - (cached.maxPoints - 1 - i) * (cached.durationMs / cached.maxPoints)
        },
        memoryTotalBytes = memoryTotalBytes,
        memoryUsedBytes = memoryUsedBytes,
        memoryUsedSeries = memoryUsedSeries,
        cpuUtilization = cpuUtilization,
        forward = forward,
        tasks = tasks,
    )

    val frameworks = optionalItems("frameworks").map { fw ->
        val fwName = fw.str("framework")
        val path = fw.optional("path").orEmpty()
        FrameworkVersion(
            id = fw.str("id"),
            framework = fwName,
            version = fw.str("version"),
            state = fw.optional("state") ?: "ready",
            installKind = fw.optional("kind").orEmpty(),
            binaryPath = path,
            installRoot = path,
            params = sampleParamCatalog(fwName),
        )
    }
    val fwById = frameworks.associateBy { it.id }
    val fwDir = optional("fwDir") ?: "/var/lib/llmon/frameworks"
    val modelDirs = optionalStrings("modelDirs").map { ModelDir(it) }
    val models = optionalItems("models").map { md ->
        ModelWeight(
            path = md.str("path"),
            name = md.str("name"),
            format = md.optional("format").orEmpty(),
            role = md.optional("role") ?: "主权重",
            sizeBytes = ((md.optionalNum("sizeGib") ?: 0.0) * GiB).roundToLong(),
        )
    }
    val services = optionalItems("takeover").map { sv ->
        TakeoverService(
            unitName = sv.str("unit"),
            eligible = sv.flag("eligible"),
            problem = sv.optional("problem").orEmpty(),
            listen = sv.optional("listen").orEmpty(),
            models = listOfNotNull(sv.optional("model")?.takeIf { it.isNotEmpty() }),
        )
    }
    val configs = LinkedHashMap<String, InstanceConfigDoc>()
    val revisions = LinkedHashMap<String, List<InstanceRevision>>()
    val commands = LinkedHashMap<String, String>()
    instObjs.zip(instances).forEach { (raw, inst) ->
        val cfg = raw.instanceConfig(inst)
        val revId = inst.revisionId.ifEmpty { "rev-${inst.revision ?: 1}" }
        configs[inst.id] = InstanceConfigDoc(revId, cfg,
            lastHealthyRevisionId = raw.optionalNum("lastHealthyRev")?.let { "rev-${it.toInt()}" }.orEmpty())
        commands[inst.id] = buildPreviewCommand(cfg, fwById[cfg.frameworkVersionId])
        val revs = raw.optionalItems("revisions").mapIndexed { idx, r ->
            val n = (r.optionalNum("rev") ?: (inst.revision ?: 1) - idx.toDouble()).toInt()
            InstanceRevision(
                id = "rev-$n",
                number = n,
                summary = r.optional("summary").orEmpty(),
                createdAt = r.optional("at")?.let { at ->
                    val zone = ZoneId.of("Asia/Shanghai")
                    val today = Instant.ofEpochMilli(checked).atZone(zone).toLocalDate()
                    val parts = at.split(' ')
                    val date = when (parts.first()) {
                        "今天" -> today.atTime(LocalTime.parse(parts[1]))
                        "昨天" -> today.minusDays(1).atTime(LocalTime.parse(parts[1]))
                        else -> today.withMonth(parts[0].toInt()).withDayOfMonth(parts[2].toInt()).atStartOfDay()
                    }
                    date.atZone(zone).toInstant().toEpochMilli()
                } ?: checked - (idx + 1) * 3_600_000L,
                startedOk = r.flag("healthy"),
                config = cfg,
            )
        }
        revisions[inst.id] = revs.ifEmpty {
            listOf(InstanceRevision(revId, inst.revision ?: 1, "当前配置", checked, inst.state == RunState.RUNNING, cfg))
        }
    }
    val host = hostSpec?.let { spec ->
        HostInfo(
            cpuModel = spec.optional("cpu"),
            cpuThreads = spec.optionalNum("threads")?.toInt(),
            memoryBytes = memoryTotalBytes,
            gpus = gpus.map { g -> HostInfo.Card(g.index, g.name, "570.124", g.totalBytes, g.usedBytes) },
        )
    }
    val ops = OpsSnapshot(
        configs = configs,
        revisions = revisions,
        commands = commands,
        forward = forward,
        tasks = tasks,
        modelDirs = if (modelDirs.isNotEmpty()) ModelDirsDoc(modelDirs, "dirs-1") else null,
        models = if (models.isNotEmpty()) ModelScan(models) else null,
        strata = sampleStrataCatalog(checked),
        frameworks = frameworks,
        installed = FrameworkScan(
            candidates = listOf(
                InstalledFramework("llama.cpp", "/usr/local/bin/llama-server", "/usr/local/bin", emptyList(), "local", "b13302"),
            ),
            truncated = false,
        ),
        releases = sampleReleasesFor("llama.cpp", checked),
        frameworkDir = FrameworkDirDoc(fwDir, "/var/lib/llmon/frameworks"),
        services = services,
        host = host,
        gpuSettings = gpus.map { g -> GpuPref(g.id, g.monitored, g.note, "all") },
    )
    return machine to ops
}

private fun JsonObject.instance(): Instance {
    val serviceName = str("name")
    val displayName = optional("displayName").orEmpty()
    val revision = optionalNum("rev")?.toInt()
    val revisionId = optional("revisionId").orEmpty().ifEmpty { revision?.let { "rev-$it" }.orEmpty() }
    return Instance(
        id = str("id"),
        name = displayName.ifEmpty { serviceName },
        serviceName = serviceName,
        state = RunState.valueOf(str("state").uppercase()),
        framework = str("fw"),
        model = str("model"),
        address = str("addr"),
        modelIds = optionalStrings("ids"),
        revision = revision,
        revisionId = revisionId,
        generation = optionalNum("gen"),
        generationSpeed = optionalNum("speed"),
        prompt = optionalNum("prompt"),
        processing = optionalNum("proc")?.toInt(),
        queued = optionalNum("queue")?.toInt(),
        queueAlert = flag("queueAlert"),
        vramBytes = optionalNum("vram")?.let { (it * GiB).roundToLong() },
        memoryBytes = optionalNum("ram")?.let { (it * GiB).roundToLong() },
        cpuCores = optionalNum("cpu"),
        ttftMs = optionalNum("ttft"),
        ttftWithQueue = !flag("noQueue"),
        itlMs = optionalNum("itl"),
        kvRatio = optionalNum("kv"),
        kvNote = optional("kvNote").orEmpty(),
        since = optionalNum("since")?.roundToLong(),
        startedAt = optionalNum("startAt")?.roundToLong()?.takeIf { it > 0 },
        restarts = optionalNum("restarts")?.toInt() ?: 0,
        reason = optional("reason").orEmpty(),
        shortReason = optional("short").orEmpty(),
        log = optionalStrings("log"),
        blocked = optional("blocked").orEmpty(),
        revisionPending = flag("revisionPending"),
        autostart = flag("autostart"),
        portInUse = flag("portInUse"),
        requiresKey = flag("requiresKey"),
        nextStartAction = optional("nextStartAction").orEmpty().ifEmpty { optional("nextAction").orEmpty() },
        color = str("color").removePrefix("var(--c").removeSuffix(")").toInt(),
        series = optionalPoints("series"),
        metricSeries = parseMetricSeries((get("metricSeries") ?: get("metrics")) as? JsonObject),
    )
}

private fun parseMetricSeries(obj: JsonObject?): Map<MetricId, List<Double?>> {
    if (obj == null) return emptyMap()
    val out = LinkedHashMap<MetricId, List<Double?>>()
    for ((key, value) in obj) {
        val metric = MetricId.entries.find { it.key == key } ?: continue
        val arr = value as? JsonArray ?: continue
        out[metric] = arr.map { el ->
            val v = el.jsonPrimitive.doubleOrNull ?: return@map null
            when (metric) {
                MetricId.KV_RATIO -> v / 100.0
                MetricId.VRAM, MetricId.MEMORY -> v * GiB.toDouble()
                else -> v
            }
        }
    }
    return out
}

private fun JsonObject.instanceConfig(inst: Instance): InstanceConfig {
    val host = optional("host") ?: inst.address.substringBeforeLast(':', "127.0.0.1")
    val port = optionalNum("port")?.toInt() ?: inst.address.substringAfterLast(':', "0").toIntOrNull() ?: 0
    return InstanceConfig(
        name = inst.serviceName.ifEmpty { inst.name },
        frameworkVersionId = optional("fwId") ?: "fw-llama",
        modelPath = optional("modelPath") ?: "/srv/models/gguf/${inst.model}",
        companionPaths = optionalStrings("companionPaths"),
        listenHost = host,
        listenPort = port,
        apiKeyFile = optional("apiKeyFile").orEmpty(),
        args = optionalItems("args").map { a ->
            ArgEntry(a.str("flag"), a.optional("value").orEmpty())
        },
        env = optionalItems("env").map { e ->
            EnvPair(e.str("key"), e.optional("value").orEmpty())
        },
        restartPolicy = RestartPolicy(
            restartSec = optionalNum("restartSec")?.toInt() ?: 15,
            healthTimeoutSec = optionalNum("healthTimeoutSec")?.toInt() ?: 180,
        ),
        autostart = inst.autostart,
        startOrder = optionalNum("startOrder")?.toInt() ?: 10,
    )
}

private fun JsonObject.gpu(): Gpu {
    val parts = if (flag("legacy")) null else optionalItems("parts").map {
        GpuPart(it.str("id"), ((it.optionalNum("gib") ?: 0.0) * GiB).roundToLong())
    }
    // 八卡场景沿用了 crowd 的旧总量。有显存明细时，只按生产实例和其他程序相加。
    val other = ((optionalNum("other") ?: 0.0) * GiB).roundToLong()
    val usedBytes = parts?.let { it.sumOf(GpuPart::bytes) + other }
        ?: ((optionalNum("usedOnly") ?: 0.0) * GiB).roundToLong()
    val temps = optionalPoints("temps")
    val vramSeries = optionalPoints("vramUsedSeries").ifEmpty {
        if (temps.isNotEmpty()) List(temps.size) { usedBytes.toDouble() } else emptyList()
    }
    return Gpu(
        id = str("id"),
        index = num("index")!!.toInt(),
        name = str("name"),
        temperature = optionalNum("temp"),
        power = optionalNum("power"),
        utilization = optionalNum("util"),
        usedBytes = usedBytes,
        totalBytes = ((optionalNum("total") ?: 0.0) * GiB).roundToLong(),
        parts = parts,
        otherBytes = other.takeIf { parts != null },
        temperatures = temps,
        utilizations = optionalPoints("utils").map { it?.div(100) },
        monitored = flagOr("monitored", true),
        note = optional("note").orEmpty(),
        powerSeries = optionalPoints("powers"),
        vramUsedSeries = vramSeries,
    )
}

private fun JsonObject.forwardInfo(instances: List<Instance>): ForwardInfo {
    val byId = instances.associateBy { it.id }
    val models = optionalItems("models").map { entry ->
        val instId = entry.optional("inst") ?: entry.optional("instanceId").orEmpty()
        val inst = byId[instId]
        ForwardModel(
            modelId = entry.optional("id") ?: entry.optional("modelId").orEmpty(),
            instanceId = instId,
            instanceName = inst?.name ?: instId,
            state = inst?.state?.name?.lowercase() ?: "stopped",
        )
    }
    return ForwardInfo(
        enabled = flag("enabled"),
        listen = optional("listen").orEmpty(),
        suggestedListen = optional("suggestedListen").orEmpty().ifEmpty { "100.64.0.10:8200" },
        active = optionalNum("active")?.toInt(),
        state = optional("state").orEmpty(),
        reason = optional("reason").orEmpty(),
        models = models,
        outdated = flag("outdated"),
        keyFile = optional("keyFile").orEmpty(),
        tlsCert = optional("tlsCert").orEmpty(),
        tlsKey = optional("tlsKey").orEmpty(),
    )
}

private fun JsonObject.bgTask(fallbackAt: Long): BgTask {
    val doneBytes = optionalNum("doneBytes")?.roundToLong()
        ?: optionalNum("doneMib")?.let { (it * MiB).roundToLong() } ?: 0L
    val totalBytes = optionalNum("totalBytes")?.roundToLong()
        ?: optionalNum("totalMib")?.let { (it * MiB).roundToLong() } ?: 0L
    return BgTask(
        id = str("id"),
        kind = optional("kind").orEmpty(),
        title = optional("title").orEmpty(),
        state = optional("state") ?: "done",
        step = optional("step").orEmpty(),
        doneBytes = doneBytes,
        totalBytes = totalBytes,
        error = optional("error").orEmpty(),
        createdAt = optionalNum("created")?.roundToLong() ?: optionalNum("createdAt")?.roundToLong() ?: fallbackAt,
        finishedAt = optionalNum("finishedAt")?.roundToLong() ?: 0L,
    )
}

private fun JsonObject.binding(machine: Machine?): Binding {
    val step = BindStep.valueOf(str("step").uppercase())
    if (step == BindStep.NOTICE && machine != null) {
        return Binding(step, name = machine.name, scope = machine.scope, addresses = machine.addresses)
    }
    val done = flag("done") || step == BindStep.UPDATE
    val fail = optional("fail").orEmpty()
    return Binding(
        step = step,
        error = fail.ifEmpty { optional("err").orEmpty() },
        name = if (done) "home-linux" else "",
        scope = if (done) Scope.valueOf(optional("key")?.uppercase() ?: "FULL") else null,
        addresses = if (fail.isNotEmpty() && step == BindStep.VERIFY) listOf(
            AddressView("https://192.168.1.20:8766", Via.LAN, AddressState.FAILED),
            AddressView("https://100.64.0.10:8766", Via.TAILSCALE, AddressState.FAILED),
            AddressView("https://llm.example.com", Via.DOMAIN, AddressState.FAILED),
        ) else if (!done) emptyList() else listOf(
            AddressView("https://192.168.1.20:8766", Via.LAN, AddressState.OK),
            AddressView("https://100.64.0.10:8766", Via.TAILSCALE, AddressState.OK),
            AddressView("https://llm.example.com", Via.DOMAIN),
        ),
        diffs = if (step != BindStep.UPDATE) emptyList() else listOf(
            BindDiff("密钥权限", "看和启停", "完全（推荐）"),
        ),
    )
}

private fun JsonObject.update() = Update(
    step = UpdateStep.valueOf(str("st")),
    version = optional("version") ?: "v0.4.0",
    totalBytes = 9 * MiB,
    gotBytes = ((optionalNum("got") ?: 0.0) * MiB).roundToLong(),
    seen = flag("seen"),
)

internal fun buildPreviewCommand(config: InstanceConfig, fw: FrameworkVersion?): String {
    val bin = fw?.binaryPath?.ifEmpty { "/var/lib/llmon/frameworks/${fw.framework}/${fw.version}" }
        ?: "/var/lib/llmon/frameworks/llama.cpp/b13302/llama-server"
    val parts = mutableListOf(bin)
    if (config.modelPath.isNotEmpty()) {
        parts += "--model"
        parts += config.modelPath
    }
    if (config.listenHost.isNotEmpty()) {
        parts += "--host"
        parts += config.listenHost
    }
    if (config.listenPort > 0) {
        parts += "--port"
        parts += config.listenPort.toString()
    }
    for (arg in config.args) {
        if (arg.flag.isBlank() || isSensitiveArgName(arg.flag) || arg.value == "[已隐藏]" || arg.values?.contains("[已隐藏]") == true) continue
        parts += arg.flag
        if (arg.value.isNotEmpty()) parts += arg.value
    }
    return parts.joinToString(" ")
}

internal fun sampleParamCatalog(framework: String): List<FrameworkVersion.Param> = when {
    framework.equals("vllm", ignoreCase = true) || framework.equals("sglang", ignoreCase = true) -> listOf(
        FrameworkVersion.Param("--max-model-len", "int", true, false, false, description = "上下文窗口长度（token 数）"),
        FrameworkVersion.Param("--gpu-memory-utilization", "float", true, false, false, min = 0.1, max = 0.98, description = "显存占用比例上限"),
        FrameworkVersion.Param("--max-num-seqs", "int", true, false, false, description = "最大并发请求数"),
        FrameworkVersion.Param("--kv-cache-dtype", "enum", true, false, false, values = listOf("auto", "fp8", "fp8_e5m2"), description = "KV 缓存数据类型"),
    )
    else -> listOf(
        FrameworkVersion.Param("--ctx-size", "int", true, false, false, description = "上下文窗口长度（token 数）"),
        FrameworkVersion.Param("--parallel", "int", true, false, false, description = "同时处理的并发槽位数"),
        FrameworkVersion.Param("--n-gpu-layers", "int", true, false, false, description = "卸载到 GPU 的层数，999 表示全部"),
        FrameworkVersion.Param("--flash-attn", "bool", true, false, false, description = "开启 Flash Attention 降低显存占用"),
        FrameworkVersion.Param("--cache-type-k", "enum", true, false, false, values = listOf("f16", "q8_0", "q4_0"), description = "KV 缓存 K 量化类型"),
        FrameworkVersion.Param("--cache-type-v", "enum", true, false, false, values = listOf("f16", "q8_0", "q4_0"), description = "KV 缓存 V 量化类型"),
        FrameworkVersion.Param("--batch-size", "int", true, false, false, description = "单次提示处理的批大小"),
        FrameworkVersion.Param("--reasoning-format", "enum", true, false, false, values = listOf("none", "deepseek", "auto"), description = "思考内容解析格式"),
    )
}

internal fun sampleStrataCatalog(now: Long): StrataCatalog = StrataCatalog(
    families = listOf(
        StrataFamily(
            id = "qwen3-moe",
            title = "Qwen3 MoE",
            about = "适合 24 GiB 单卡与大内存混合推理",
            engineReady = true,
            engineBytes = 142L * MiB,
            contexts = listOf(32768, 65536, 131072),
            defaultContext = 65536,
            models = listOf(
                StrataSpec("30B-A3B-Q4", "推荐 · 单卡 4090 可全速运行", (16.4 * GiB).roundToLong(), recommended = true, verdict = "fits", online = true,
                    vramBytes = (10.2 * GiB).roundToLong(), ramBytes = (8.4 * GiB).roundToLong()),
                StrataSpec("30B-A3B-Q8", "部分专家常驻内存，速度略慢", (30.8 * GiB).roundToLong(), recommended = false, verdict = "slower", online = true,
                    vramBytes = (18.6 * GiB).roundToLong(), ramBytes = (16.0 * GiB).roundToLong()),
                StrataSpec("235B-A22B-Q4", "超出当前推理机器可用内存", (124.0 * GiB).roundToLong(), recommended = false, verdict = "no", online = true,
                    vramBytes = (22.4 * GiB).roundToLong(), ramBytes = (112.0 * GiB).roundToLong()),
            ),
        ),
        StrataFamily(
            id = "hy4",
            title = "Hy4 MoE",
            about = "官方主引擎直接加载 GGUF 规格",
            engineReady = true,
            engineBytes = 142L * MiB,
            contexts = listOf(32768, 131072),
            defaultContext = 32768,
            models = listOf(
                StrataSpec("Hy4-Mini-Q4", "轻量快速，适合日常助手", (11.8 * GiB).roundToLong(), recommended = true, verdict = "fits", online = true,
                    vramBytes = (9.4 * GiB).roundToLong(), ramBytes = (4.2 * GiB).roundToLong()),
                StrataSpec("Hy4-Pro-Q4", "需要腾出部分显存", (38.2 * GiB).roundToLong(), recommended = false, verdict = "slower", online = true,
                    vramBytes = (21.0 * GiB).roundToLong(), ramBytes = (22.5 * GiB).roundToLong()),
            ),
        ),
    ),
    prepared = listOf(
        StrataModel(
            configPath = "/srv/models/gguf/strata/qwen3-30b-a3b-q4.json",
            name = "Qwen3-30B-A3B · Q4（32K）",
            family = "qwen3-moe",
            model = "30B-A3B-Q4",
            title = "Qwen3 MoE · 30B-A3B-Q4",
            engine = "strata-cuda",
            contextFlag = "32768",
            engineReady = true,
            filesMissing = false,
            preparedAt = now - 7_200_000L,
        ),
    ),
)

internal fun sampleReleasesFor(framework: String, now: Long): FrameworkReleases {
    val norm = framework.lowercase()
    val presets = listOf(
        FrameworkReleases.Index("official", "官方源"),
        FrameworkReleases.Index("mirror", "国内镜像"),
    )
    fun release(tag: String, name: String, rec: Boolean, assetId: Long, assetName: String, sizeBytes: Long, backend: String, reason: String) =
        FrameworkRelease(
            tag = tag,
            name = name,
            installable = true,
            recommended = rec,
            publishedAt = now - 86_400_000L,
            assets = listOf(
                FrameworkRelease.Asset(assetId, assetName, sizeBytes, sizeBytes, backend, rec, reason, true, ""),
            ),
        )
    val list = when (norm) {
        "vllm" -> listOf(
            release("0.35.2", "vLLM 0.35.2", true, 201L, "vllm-0.35.2-uv", (1.8 * GiB).roundToLong(), "uv", "Python uv 虚拟环境安装"),
            release("0.35.0", "vLLM 0.35.0", false, 202L, "vllm-0.35.0-uv", (1.8 * GiB).roundToLong(), "uv", "已登记"),
        )
        "sglang" -> listOf(
            release("1.0.3", "SGLang 1.0.3", true, 301L, "sglang-1.0.3-uv", (1.6 * GiB).roundToLong(), "uv", "Python uv 虚拟环境安装"),
        )
        "ktransformers" -> listOf(
            release("0.7.3", "KTransformers 0.7.3", true, 401L, "ktransformers-0.7.3-uv", (2.1 * GiB).roundToLong(), "uv", "Python uv 虚拟环境安装"),
        )
        "strata" -> listOf(
            release("0.2.43", "Strata 0.2.43", true, 501L, "strata-0.2.43-cuda.tar.gz", 142L * MiB, "CUDA", "控制包 + 主引擎包（CUDA）"),
        )
        else -> listOf(
            release("b13325", "llama.cpp b13325", true, 101L, "llama-b13325-bin-ubuntu-cuda-12.8.tar.gz", 68L * MiB, "CUDA 12.8", "推荐 · CUDA 12.8 预编译包"),
            release("b13310", "llama.cpp b13310", false, 102L, "llama-b13310-bin-ubuntu-cuda-12.8.tar.gz", 67L * MiB, "CUDA 12.8", "CUDA 12.8 预编译包"),
        )
    }
    return FrameworkReleases(framework, list, cached = true, fetchedAt = now, indexPresets = presets)
}

internal fun sampleRecommendFor(modelPath: String): RecommendResult {
    val big = Regex("30B|14B|DeepSeek", RegexOption.IGNORE_CASE).containsMatchIn(modelPath)
    val tiers = listOf(
        RecommendTier(
            id = "speed",
            label = "速度优先",
            available = true,
            fit = true,
            usage = ResourceUsage(((if (big) 13.8 else 6.4) * GiB).roundToLong(), (1.9 * GiB).roundToLong()),
            contextLength = 16384,
            concurrency = 1,
            args = listOf(ArgEntry("--ctx-size", "16384"), ArgEntry("--parallel", "1"), ArgEntry("--n-gpu-layers", "999")),
            env = emptyList(),
            confidence = "张量实账，已校准 3 次",
        ),
        RecommendTier(
            id = "long_context",
            label = "长上下文",
            available = true,
            fit = true,
            usage = ResourceUsage(((if (big) 18.4 else 9.8) * GiB).roundToLong(), (2.6 * GiB).roundToLong()),
            contextLength = 65536,
            concurrency = 1,
            args = listOf(ArgEntry("--ctx-size", "65536"), ArgEntry("--parallel", "1"), ArgEntry("--cache-type-k", "q8_0")),
            env = emptyList(),
            confidence = "KV 缓存用 q8_0",
            warnings = if (big) listOf("显存较紧") else emptyList(),
        ),
        RecommendTier(
            id = "concurrent",
            label = "多并发",
            available = true,
            fit = !big,
            usage = ResourceUsage(((if (big) 21.8 else 11.4) * GiB).roundToLong(), (3.4 * GiB).roundToLong()),
            contextLength = 32768,
            concurrency = 4,
            args = listOf(ArgEntry("--ctx-size", "32768"), ArgEntry("--parallel", "4")),
            env = emptyList(),
            confidence = "4 槽并行",
            eviction = if (big) Eviction(
                summary = "停掉 coder 可腾出 10.0 GiB 显存，之后放得下",
                canFitAfter = true,
                instances = listOf(Eviction.Candidate("coder", "coder", 10L * GiB, (5.1 * GiB).roundToLong())),
            ) else null,
        ),
    )
    return RecommendResult(eligible = true, tiers = tiers)
}
