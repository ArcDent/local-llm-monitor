package llmon.app.ui

import androidx.compose.runtime.staticCompositionLocalOf
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import llmon.app.core.*
import llmon.app.net.Reply

/** 画面只通过它读数据、发操作。假数据和真实数据各有一个实现。 */
interface Source {
    val state: StateFlow<AppState>
    val ops: OpsGateway get() = NoopOpsGateway
    fun send(action: Action)
    /** 画面看得见时一直运行，取消就停止读取。 */
    suspend fun live()
}

private val offline = Reply.Err(Failure.Offline)

/** 每次操作都带上画面里的推理机器编号。小样和预览默认返回离线。 */
interface OpsGateway {
    fun state(machineId: String): StateFlow<OpsSnapshot>

    suspend fun instanceConfig(machineId: String, id: String): Reply<InstanceConfigDoc> = offline
    suspend fun instanceCommand(machineId: String, id: String): Reply<String> = offline
    suspend fun instanceRevisions(machineId: String, id: String): Reply<List<InstanceRevision>> = offline
    suspend fun instanceLogs(machineId: String, id: String, lines: Int = 200): Reply<List<String>> = offline
    suspend fun previewInstance(machineId: String, config: InstanceConfig): Reply<String> = offline
    suspend fun createInstance(machineId: String, config: InstanceConfig,
                               modelIds: List<String> = listOf(config.name), summary: String = "",
                               ignoreResourceWarning: Boolean = false): Reply<Wire.Item> = offline
    suspend fun patchInstanceConfig(machineId: String, id: String, doc: InstanceConfigDoc, summary: String = "",
                                    overwriteManualEdit: Boolean = false): Reply<Wire.Item> = offline
    suspend fun setDisplayName(machineId: String, id: String, displayName: String): Reply<Wire.Item> = offline
    suspend fun setModelIds(machineId: String, id: String, modelIds: List<String>, baseModelIds: List<String>,
                            move: Map<String, String> = emptyMap()): Reply<List<String>> = offline
    suspend fun rollbackInstance(machineId: String, id: String, baseRevisionId: String, revisionId: String = "",
                                 lastHealthy: Boolean = false, overwriteManualEdit: Boolean = false): Reply<Wire.Item> = offline
    suspend fun changePort(machineId: String, id: String, start: Boolean = false): Reply<Wire.Item> = offline
    suspend fun deleteInstance(machineId: String, id: String, baseRevisionId: String): Reply<Unit> = offline
    suspend fun setAutostartOrder(machineId: String, items: List<AutostartItem>): Reply<List<Wire.Item>> = offline

    suspend fun forward(machineId: String): Reply<ForwardInfo> = offline
    suspend fun updateForward(machineId: String, patch: ForwardPatch): Reply<ForwardInfo> = offline
    suspend fun restartForward(machineId: String): Reply<ForwardInfo> = offline
    suspend fun adoptForward(machineId: String, instance: String, baseRevisionId: String,
                             modelIds: List<String>): Reply<BgTask> = offline

    suspend fun modelDirs(machineId: String): Reply<ModelDirsDoc> = offline
    suspend fun setModelDirs(machineId: String, dirs: List<ModelDir>, baseRevision: String): Reply<ModelDirsDoc> = offline
    suspend fun models(machineId: String): Reply<ModelScan> = offline
    suspend fun recommendModel(machineId: String, config: InstanceConfig): Reply<RecommendResult> = offline
    suspend fun estimateModel(machineId: String, config: InstanceConfig): Reply<EstimateResult> = offline
    suspend fun strataModels(machineId: String, frameworkVersionId: String): Reply<StrataCatalog> = offline
    suspend fun scanStrata(machineId: String, frameworkVersionId: String, path: String): Reply<StrataScan> = offline
    suspend fun prepareStrata(machineId: String, request: StrataPreparation): Reply<BgTask> = offline

    suspend fun frameworks(machineId: String): Reply<List<FrameworkVersion>> = offline
    suspend fun frameworkDetail(machineId: String, id: String): Reply<FrameworkVersion> = offline
    suspend fun registerFramework(machineId: String, candidate: InstalledFramework): Reply<FrameworkVersion> = offline
    suspend fun refreshFramework(machineId: String, id: String, force: Boolean = false): Reply<FrameworkVersion> = offline
    suspend fun deleteFramework(machineId: String, id: String): Reply<Unit> = offline
    suspend fun installedFrameworks(machineId: String, framework: String = ""): Reply<FrameworkScan> = offline
    suspend fun frameworkReleases(machineId: String, framework: String, refresh: Boolean = false): Reply<FrameworkReleases> = offline
    suspend fun frameworkDir(machineId: String): Reply<FrameworkDirDoc> = offline
    suspend fun setFrameworkDir(machineId: String, dir: String): Reply<FrameworkDirDoc> = offline
    suspend fun downloadFramework(machineId: String, framework: String, tag: String, assetId: Long? = null,
                                  indexPreset: String? = null): Reply<BgTask> = offline

    suspend fun takeoverServices(machineId: String): Reply<List<TakeoverService>> = offline
    suspend fun previewTakeover(machineId: String, unitName: String): Reply<TakeoverPreview> = offline
    suspend fun switchTakeover(machineId: String, previewId: String, acceptDifferences: Boolean,
                               healthTimeoutSec: Int = 0): Reply<BgTask> = offline
    suspend fun restoreTakeover(machineId: String, taskId: String): Reply<BgTask> = offline

    suspend fun tasks(machineId: String): Reply<List<BgTask>> = offline
    suspend fun task(machineId: String, id: String): Reply<BgTask> = offline
    suspend fun cancelTask(machineId: String, id: String): Reply<BgTask> = offline
    suspend fun retryTask(machineId: String, id: String): Reply<BgTask> = offline

    suspend fun host(machineId: String): Reply<HostInfo> = offline
    suspend fun reprobeHost(machineId: String): Reply<HostInfo> = offline
    suspend fun gpuSettings(machineId: String): Reply<List<GpuPref>> = offline
    suspend fun updateGpuSetting(machineId: String, id: String, monitored: Boolean? = null,
                                 note: String? = null, processFilter: String? = null): Reply<List<GpuPref>> = offline
}

object NoopOpsGateway : OpsGateway {
    private val empty = MutableStateFlow(OpsSnapshot())
    override fun state(machineId: String): StateFlow<OpsSnapshot> = empty
}

val LocalOps = staticCompositionLocalOf<OpsGateway> { NoopOpsGateway }

enum class BindStep { HOME, PERMISSION, SCAN, MANUAL, VERIFY, UPDATE, NOTICE }

data class BindDiff(val name: String, val old: String, val new: String)

data class Binding(
    val step: BindStep,
    /** 给这一台换管理密钥时是它的编号，绑定另一台或第一次绑定时是 null。 */
    val rekey: String? = null,
    val error: String = "",
    val urlError: String = "",
    val keyError: String = "",
    val busy: Boolean = false,
    /** 还没连上任何一个地址时是空的。 */
    val name: String = "",
    val scope: Scope? = null,
    val addresses: List<AddressView> = emptyList(),
    val diffs: List<BindDiff> = emptyList(),
)

enum class UpdateStep { IDLE, CHECKING, LATEST, AVAILABLE, NOT_ALLOWED, LOADING, PAUSED, VERIFYING, INSTALLING, READY, OFFLINE, SOURCE_DOWN, CUT, NO_SPACE, BAD_SUM, BAD_SIGNATURE }

data class Update(val step: UpdateStep = UpdateStep.IDLE, val version: String = "", val totalBytes: Long = 0, val gotBytes: Long = 0, val seen: Boolean = false)

data class Snack(
    val id: Long, val text: String, val undo: Boolean = false, val action: String = "", val send: Action? = null,
    val machineId: String? = null, val bindGeneration: Long = 0L, val targetKey: String = "",
    val expectedVersion: Long = 0L, val remainingMs: Long = if (undo) 6500L else 3500L, val paused: Boolean = false,
) {
    val key get() = id
}

/** 只保存被改字段的判定和反向操作；不保存整台机器或整份偏好。 */
internal class UndoPoint<T>(var snack: Snack, val matches: (T) -> Boolean, val restore: (T) -> T)

/** 新提示挤占旧提示时，只有仍能撤销的记录进入等待队列。 */
internal class SnackQueue<T>(private val scope: CoroutineScope, private val elapsed: () -> Long,
                             private val publish: (Snack?) -> Unit) {
    private val waiting = ArrayDeque<UndoPoint<T>>()
    private val generations = mutableMapOf<String?, Long>()
    private val versions = mutableMapOf<String, Long>()
    private var sequence = 0L
    private var timer: Job? = null
    private var started = 0L
    private var active: UndoPoint<T>? = null
    private var inFlight: UndoPoint<T>? = null
    private var executing: Long? = null
    val busy get() = inFlight != null || waiting.isNotEmpty() || active?.snack?.let { it.undo && remaining(it) > 0 } == true
    fun generation(id: String?) = generations[id] ?: 0L
    private fun remaining(n: Snack) = if (n.paused) n.remainingMs else n.remainingMs - (elapsed() - started)

    fun show(text: String, machineId: String?, targetKey: String = "", action: String = "", send: Action? = null,
             matches: (T) -> Boolean = { true }, restore: (T) -> T = { it }): Snack {
        timer?.cancel()
        val undo = targetKey.isNotEmpty()
        active?.let {
            val n = it.snack
            val left = remaining(n)
            if (n.undo && n.targetKey != targetKey && left > 0) {
                it.snack = n.copy(paused = true, remainingMs = left)
                waiting.addLast(it)
            }
        }
        if (undo) waiting.removeAll { it.snack.targetKey == targetKey }
        val version = if (undo) (versions[targetKey] ?: 0L) + 1 else 0L
        if (undo) versions[targetKey] = version
        val n = Snack(++sequence, text, undo, action, send, machineId, generation(machineId), targetKey, version, paused = true)
        active = UndoPoint(n, matches, restore)
        publish(n)
        return n
    }

    fun pause(paused: Boolean, key: Long = -1) {
        val point = active ?: return
        val n = point.snack
        if (key != -1L && key != n.id || n.paused == paused) return
        timer?.cancel()
        val left = remaining(n)
        if (left <= 0) return dismiss(n.id)
        point.snack = n.copy(paused = paused, remainingMs = left)
        if (!paused) {
            started = elapsed()
            timer = scope.launch { delay(left); dismiss(n.id) }
        }
        publish(point.snack)
    }

    fun dismiss(key: Long) {
        val n = active?.snack ?: return
        if (key != -1L && n.id != key) return
        timer?.cancel()
        active = waiting.removeLastOrNull()
        publish(active?.snack)
    }

    fun invalidate(id: String?) {
        generations[id] = generation(id) + 1
        inFlight?.takeIf { it.snack.machineId == id }?.let(::finish)
        waiting.removeAll { it.snack.machineId == id }
        active?.snack?.takeIf { it.machineId == id }?.let { dismiss(it.id) }
    }

    fun clear() {
        inFlight?.let(::finish)
        waiting.clear()
        active?.let { dismiss(it.snack.id) }
    }

    fun validate(value: T) {
        waiting.removeAll { !it.matches(value) }
        active?.takeUnless { it.matches(value) }?.let { dismiss(it.snack.id) }
    }

    fun claim(key: Long): UndoPoint<T>? {
        val point = active ?: return null
        val n = point.snack
        if (!n.undo || executing != null || n.paused || key != -1L && n.id != key) return null
        if (remaining(n) <= 0) { dismiss(n.id); return null }
        timer?.cancel()
        inFlight = point
        executing = n.id
        active = null
        publish(null)
        return point
    }

    fun undo(point: UndoPoint<T>, value: T): T {
        val n = point.snack
        return if (inFlight === point && executing == n.id && n.bindGeneration == generation(n.machineId) &&
            n.targetKey.isNotEmpty() && n.expectedVersion == versions[n.targetKey] &&
            point.matches(value)) point.restore(value) else value
    }

    fun finish(point: UndoPoint<T>) {
        if (inFlight !== point) return
        inFlight = null
        executing = null
        if (active == null) {
            active = waiting.removeLastOrNull()
            publish(active?.snack)
        }
    }
}

data class AppState(
    val machines: List<Machine> = emptyList(),
    val current: Int = 0,
    val prefs: Prefs = Prefs(),
    val appVersion: String = "",
    val network: Network = Network.WIFI,
    val noticesAllowed: Boolean = true,
    val ask: Ask? = null,
    /** 正在进行的操作，键是生产实例编号。 */
    val doing: Map<String, Op> = emptyMap(),
    /** 正在核对最新状态的生产实例，写「正在核对状态」，这时还没有提交。 */
    val checking: Set<String> = emptySet(),
    /** 写在生产实例那一行的话，比如「暂时连不上，没有执行」。 */
    val notes: Map<String, String> = emptyMap(),
    val binding: Binding? = null,
    val update: Update = Update(),
    val snack: Snack? = null,
    val ops: OpsSnapshot = OpsSnapshot(),
) {
    val machine: Machine? get() = machines.getOrNull(current)
}

internal data class SavedRevisionChanged(val instanceId: String) : Action {
    companion object { const val message = "配置刚在别处改过，这次只保存，没有启停。" }
}

sealed interface Action {
    data class ShowMachine(val index: Int) : Action
    data object Retry : Action
    data object CheckNow : Action
    data class DismissPast(val id: String) : Action

    data class Request(val instanceId: String, val op: Op, val revisionId: String = "") : Action
    /** 带上按钮所在的那个确认框。它退场时还能点到，不能拿来确认后来换上的另一个。 */
    data class Confirm(val ask: Ask) : Action
    data object CancelAsk : Action
    data class Reread(val instanceId: String) : Action

    data class SaveAddresses(val machineId: String, val urls: List<String>, val said: String) : Action
    data class Unbind(val machineId: String) : Action
    data class Mute(val kind: AlertKind, val muted: Boolean) : Action
    data class HotAt(val celsius: Int) : Action
    data class ChangeLook(val look: Look) : Action
    data class SetMetrics(val metrics: List<MetricId>) : Action
    data class SetMetricRange(val range: MetricRange) : Action
    data class Undo(val key: Long = -1L) : Action

    data class StartBinding(val step: BindStep, val rekey: String? = null) : Action
    data class BindTo(val step: BindStep) : Action
    // 这两个带着管理密钥，不能让它跟着 toString 进日志。
    data class Scanned(val text: String) : Action { override fun toString() = "Scanned" }
    data class Connect(val url: String, val key: String) : Action { override fun toString() = "Connect" }
    data object SaveBinding : Action
    data object LeaveBinding : Action
    data class Notices(val enable: Boolean) : Action

    data object CheckUpdate : Action
    data object Download : Action
    data object CancelDownload : Action
    data object Install : Action
    data object OpenReleasePage : Action
    data object UpdateSeen : Action

    data class OpenSystemSettings(val page: SystemPage) : Action
    data class ShowSnack(val text: String) : Action
    data class DismissSnack(val key: Long = -1L) : Action
    data class PauseSnack(val paused: Boolean, val key: Long = -1L) : Action
}

enum class SystemPage { NOTICES, BATTERY, INSTALL, CAMERA }
