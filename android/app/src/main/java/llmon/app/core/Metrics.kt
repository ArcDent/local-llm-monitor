package llmon.app.core

import llmon.app.core.MetricGroup.*
import llmon.app.core.MetricId.*
import kotlin.math.roundToLong

enum class MetricGroup(val label: String) { THROUGHPUT("吞吐"), LOAD("负载"), LATENCY("延迟"), RESOURCES("资源") }

enum class MetricId(val key: String, val wireMetric: String, val label: String, val unit: String,
                    val group: MetricGroup, val note: String, val instanceScoped: Boolean) {
    GENERATION_SPEED("generation_speed", "generation_speed", "生成速度", "tok/s", THROUGHPUT, "单请求平均生成速度，不含空闲时段", true),
    PROMPT_THROUGHPUT("prompt_throughput", "prompt_tps", "提示处理吞吐", "tok/s", THROUGHPUT, "每秒处理的输入提示词 token 总数", true),
    REQUESTS_PROCESSING("requests_processing", "requests_processing", "处理中请求", "", LOAD, "当前正在推理的请求总数", true),
    REQUESTS_QUEUED("requests_queued", "requests_queued", "排队请求", "", LOAD, "等待推理槽位的排队请求数", true),
    KV_RATIO("kv_ratio", "kv_cache_ratio", "KV 缓存占用", "%", LOAD, "各实例最高占比；llama.cpp/Strata 含可复用缓存，vLLM 等只算活跃请求", true),
    TTFT("ttft", "ttft_ms", "首 token 延迟", "ms", LATENCY, "最近请求中位数；llama.cpp 与 Strata 不含排队时间", true),
    ITL("itl", "itl_ms", "token 间隔", "ms", LATENCY, "生成相邻 token 间隔；vLLM 按解码步统计", true),
    VRAM("vram", "vram_bytes", "显存", "GiB", RESOURCES, "监控显卡上已占用的显存总量", false),
    MEMORY("memory", "memory_used_bytes", "内存", "GiB", RESOURCES, "推理机器当前已用物理内存", false),
    CPU("cpu", "cpu_cores", "CPU 占用", "核", RESOURCES, "生产实例合计占用的逻辑核数", true),
    GPU("gpu", "utilization", "GPU 利用率", "%", RESOURCES, "监控显卡平均算力利用率", false),
    POWER("power", "power_watts", "功耗", "W", RESOURCES, "监控显卡实时功耗合计", false),
    TEMP("temp", "temperature_c", "温度", "°C", RESOURCES, "监控显卡最高核心温度", false),
}

enum class MetricRange(val apiValue: String, val label: String, val durationMs: Long, val maxPoints: Int) {
    M15("15m", "15 分钟", 900_000L, 90), H1("1h", "1 小时", 3_600_000L, 120), H24("24h", "24 小时", 86_400_000L, 144),
}

data class MetricPreset(val id: String, val label: String, val metrics: List<MetricId>)
val DEFAULT_METRICS = listOf(GENERATION_SPEED, TTFT, KV_RATIO, VRAM, GPU, TEMP)
val METRIC_PRESETS = listOf(
    MetricPreset("slim", "精简 4", listOf(TTFT, KV_RATIO, VRAM, GPU)),
    MetricPreset("common", "常用 6", DEFAULT_METRICS),
    MetricPreset("all", "全选 13", MetricId.entries),
    MetricPreset("none", "全部隐藏", emptyList()),
)

/** valueText 不带单位，单位用 id.unit。曲线保留采样原值，比例为 0 到 1，容量为字节。 */
data class MetricSummary(val id: MetricId, val valueText: String, val spark: List<Double?>, val lines: List<MetricLine>,
                         val filtered: Boolean, val unitNote: String)
data class MetricLine(val id: String, val label: String, val colorIndex: Int?, val valueText: String, val points: List<Double?>)

private fun MetricId.format(value: Double?): String = when {
    value == null -> "—"
    this == GPU || this == KV_RATIO -> (value * 100).roundToLong().toString()
    this == MEMORY || this == VRAM -> Words.tenth(value / 1073741824.0)
    this == CPU -> if (value < 0.05) "0" else Words.tenth(value)
    group == THROUGHPUT && value >= 1000 -> "${Words.tenth(value / 1000)}K"
    else -> value.roundToLong().toString()
}

fun metricSummary(metric: MetricId, machine: Machine, focusInstanceId: String? = null): MetricSummary {
    val filtered = metric.instanceScoped && focusInstanceId != null
    val values = mutableListOf<Double>()
    fun line(id: String, label: String, color: Int?, value: Number?, points: List<Double?>): MetricLine {
        val v = value?.toDouble()
        if (v != null) values.add(v)
        return MetricLine(id, label, color, metric.format(v), points)
    }
    val lines = when {
        metric.instanceScoped -> machine.running.filter { !filtered || it.id == focusInstanceId }.map { i ->
            val v = when (metric) {
                GENERATION_SPEED -> i.generationSpeed
                PROMPT_THROUGHPUT -> i.prompt
                REQUESTS_PROCESSING -> i.processing
                REQUESTS_QUEUED -> i.queued
                KV_RATIO -> i.kvRatio
                TTFT -> i.ttftMs
                ITL -> i.itlMs
                CPU -> i.cpuCores
                else -> error(metric.key)
            }
            line(i.id, i.name, i.color, v, i.metricSeries[metric].orEmpty())
        }
        metric == MEMORY -> listOf(line(machine.id, machine.name, null, machine.memoryUsedBytes, machine.memoryUsedSeries))
        else -> machine.gpus.filter { it.monitored }.map { g ->
            val (v, points) = when (metric) {
                VRAM -> g.usedBytes to g.vramUsedSeries
                GPU -> g.utilization to g.utilizations
                POWER -> g.power to g.powerSeries
                TEMP -> g.temperature to g.temperatures
                else -> error(metric.key)
            }
            line(g.id, "显卡 ${g.index} · ${g.name}", null, v, points)
        }
    }
    val highest = metric == KV_RATIO || metric == TTFT || metric == ITL || metric == TEMP
    fun aggregate(samples: List<Double>): Double? = when {
        samples.isEmpty() -> null
        highest || metric == GENERATION_SPEED -> samples.max()
        metric == GPU -> samples.average()
        else -> samples.sum()
    }
    val spark = List(lines.maxOfOrNull { it.points.size } ?: 0) { n -> aggregate(lines.mapNotNull { it.points.getOrNull(n) }) }
    val text = metric.format(aggregate(values))
    val low = if (metric == GENERATION_SPEED && values.size > 1) metric.format(values.min()) else text
    val note = listOfNotNull(
        when {
            metric.instanceScoped -> null
            metric == MEMORY -> "整机"
            else -> "整卡"
        },
        "最高".takeIf { highest && lines.size > 1 },
    ).joinToString(" · ")
    return MetricSummary(metric, if (low == text) text else "$low–$text", spark, lines, filtered, note)
}
