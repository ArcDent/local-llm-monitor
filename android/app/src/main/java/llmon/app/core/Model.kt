package llmon.app.core

/** 推理机器和生产实例现在的样子。读不到的数是 null，不写成 0。时间是 Unix 毫秒，大小是字节，比例是 0 到 1。 */

enum class RunState { RUNNING, STARTING, STOPPED, FAILED, DISCONNECTED, UNAVAILABLE }

enum class Scope { READ, OPERATE, FULL }

enum class Via { LAN, TAILSCALE, DOMAIN }

/** OTHER：连到的不是绑定的那一台，在当前网络里停用。 */
enum class AddressState { OK, NEVER, TRYING, FAILED, OTHER }

data class AddressView(val url: String, val via: Via, val state: AddressState = AddressState.NEVER, val reason: String = "")

/** 连不上的原因。AWAY 是当前网络够不着，不算故障。 */
enum class Trouble { NONE, AWAY, UNREACHABLE, KEY, DOMAIN, OTHER_MACHINE, OLD }

data class Instance(
    val id: String,
    val name: String,
    val state: RunState,
    val framework: String = "",
    val model: String = "",
    val address: String = "",
    val modelIds: List<String> = emptyList(),
    val revision: Int? = null,
    val revisionId: String = "",
    val invocationId: String = "",
    val generation: Double? = null,
    val prompt: Double? = null,
    val processing: Int? = null,
    val queued: Int? = null,
    val queueAlert: Boolean = false,
    val vramBytes: Long? = null,
    val ttftMs: Double? = null,
    val ttftWithQueue: Boolean = false,
    val kvRatio: Double? = null,
    val kvNote: String = "",
    /** 进入现在这个状态的时间。 */
    val since: Long? = null,
    /** 这一次启动从什么时候开始，读不到就不显示已用多久。 */
    val startedAt: Long? = null,
    val restarts: Int? = null,
    val reason: String = "",
    val shortReason: String = "",
    val log: List<String> = emptyList(),
    /** 为什么下次不能启动，空的表示能。 */
    val blocked: String = "",
    val needsReview: Boolean = false,
    /** 启动时的提醒。重启没成功、还在运行原来的进程时也写在这里。 */
    val warning: String = "",
    /** 1 到 12，对应主题里的 c1 到 c12。 */
    val color: Int = 1,
    /** 所选时间范围的生成吞吐。只有 15 分钟范围保留移出左边的点，供左移动画使用。 */
    val series: List<Double?> = emptyList(),
    val past: List<Double?> = emptyList(),
    val serviceName: String = "",
    val generationSpeed: Double? = null,
    val itlMs: Double? = null,
    val memoryBytes: Long? = null,
    val cpuCores: Double? = null,
    val revisionPending: Boolean = false,
    val autostart: Boolean = false,
    val portInUse: Boolean = false,
    val requiresKey: Boolean = false,
    val nextStartAction: String = "",
    val metricSeries: Map<MetricId, List<Double?>> = emptyMap(),
)

data class GpuPart(val instanceId: String, val bytes: Long)

data class Gpu(
    val id: String,
    val index: Int,
    val name: String,
    val temperature: Double? = null,
    val power: Double? = null,
    val utilization: Double? = null,
    val usedBytes: Long? = null,
    val totalBytes: Long? = null,
    /** null 表示读不到每个实例各占多少。 */
    val parts: List<GpuPart>? = null,
    val otherBytes: Long? = null,
    val temperatures: List<Double?> = emptyList(),
    val utilizations: List<Double?> = emptyList(),
    val monitored: Boolean = true,
    val note: String = "",
    val powerSeries: List<Double?> = emptyList(),
    val vramUsedSeries: List<Double?> = emptyList(),
)

enum class AlertKind { FAILED, CRASH_LOOP, EXITED, QUEUE, SLOW, HOT, LOST }

data class Alert(val id: String, val kind: AlertKind, val instanceId: String? = null, val gpuIndex: Int? = null, val title: String, val text: String, val since: Long = 0)

/** 24 小时内出现过、已经恢复的异常。 */
data class PastAlert(val id: String, val name: String, val what: String, val from: Long, val to: Long)

typealias HistoryRange = MetricRange

data class Machine(
    val id: String,
    val name: String,
    val scope: Scope = Scope.OPERATE,
    val version: String = "",
    val addresses: List<AddressView> = emptyList(),
    /** 正在用第几个地址。 */
    val route: Int = 0,
    val trouble: Trouble = Trouble.NONE,
    /** 第一次连接，还没有任何数据。 */
    val loading: Boolean = false,
    /** 超过 10 秒没读到新数据时，写最后一次读到的时间。null 表示数据是新的。 */
    val staleSince: Long? = null,
    /** 上次后台检查的时间。和画面上的数据是什么时候的无关。 */
    val checkedAt: Long = 0,
    val instances: List<Instance> = emptyList(),
    val gpus: List<Gpu> = emptyList(),
    val alerts: List<Alert> = emptyList(),
    val past: List<PastAlert> = emptyList(),
    val memoryTotalBytes: Long? = null,
    val memoryUsedBytes: Long? = null,
    val memoryUsedSeries: List<Double?> = emptyList(),
    val cpuUtilization: Double? = null,
    val cpuSeries: List<Double?> = emptyList(),
    val forward: ForwardInfo? = null,
    val tasks: List<BgTask> = emptyList(),
    /** 和曲线一起发布。requestId 是已接受的编号，不是下一次请求的编号。 */
    val cachedRange: HistoryRange? = null,
    val sampleTsMs: Long? = null,
    val exactSampleTs: Boolean = false,
    val requestId: Long = 0L,
    /** 每次最新实时读数更新递增，供读数缩高防抖计数，与历史曲线快照解耦。 */
    val liveSeq: Long = 0L,
    val historyTicks: List<Long> = emptyList(),
    val pendingRange: HistoryRange? = null,
    val historyError: String = "",
)

enum class Look { SYSTEM, LIGHT, DARK }

enum class Network { NONE, WIFI, CELLULAR }

enum class Op(val label: String, val doing: String) {
    START("启动", "正在启动"),
    STOP("停止", "正在停止"),
    RESTART("重启", "正在重启"),
    ABORT("停止加载", "正在停止加载"),
}

data class Prefs(val muted: Set<AlertKind> = emptySet(), val hotAt: Int = 85, val look: Look = Look.SYSTEM,
                 val metrics: List<MetricId> = DEFAULT_METRICS, val metricRange: MetricRange = MetricRange.M15)

/** 等用户确认的启停。请求数是最近一次读到的，读不到是 null。 */
data class Ask(val instanceId: String, val op: Op, val processing: Int?, val queued: Int?) {
    fun impact(): String {
        if (op == Op.START) return "模型加载需要一些时间，期间可以离开页面"
        if (op == Op.ABORT) return "本次启动会立即中止，模型不会完成加载"
        val cut = when {
            processing == null || queued == null -> "暂时读不到请求数，正在处理和排队的请求会中断"
            processing + queued > 0 -> "会中断 ${processing + queued} 个请求"
            else -> "当前没有请求"
        }
        return if (op == Op.STOP) "$cut，停止后不再接收新请求" else "$cut，重新加载期间暂不可用"
    }

    fun text(name: String): String {
        if (op == Op.ABORT) return "停止加载后，这次启动会中止。"
        if (processing == null || queued == null) return "暂时读不到请求数。${op.label}会中断正在处理和排队的请求。"
        val count = processing + queued
        val cut = if (count > 0) " 会中断 $count 个请求" else "，现在没有请求在处理"
        return if (op == Op.STOP) "停止 $name$cut。停止后不再接收新请求。" else "重启 $name$cut。模型重新加载期间不能使用。"
    }
}
