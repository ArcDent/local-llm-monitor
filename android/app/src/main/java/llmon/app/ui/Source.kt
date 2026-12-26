package llmon.app.ui

import kotlinx.coroutines.flow.StateFlow
import llmon.app.core.AddressView
import llmon.app.core.AlertKind
import llmon.app.core.Ask
import llmon.app.core.Look
import llmon.app.core.Machine
import llmon.app.core.Network
import llmon.app.core.Op
import llmon.app.core.Prefs
import llmon.app.core.Scope

/** 画面只通过它读数据、发操作。假数据和真实数据各有一个实现。 */
interface Source {
    val state: StateFlow<AppState>
    fun send(action: Action)
    /** 画面看得见时一直运行，取消就停止读取。 */
    suspend fun live()
}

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

/** key 每次都不同，同样的文字连着出现两次也能重新计时。undo 为真时带「撤销」，发 Action.Undo。 */
data class Snack(val key: Long, val text: String, val undo: Boolean = false, val action: String = "", val send: Action? = null)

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
) {
    val machine: Machine? get() = machines.getOrNull(current)
}

sealed interface Action {
    data class ShowMachine(val index: Int) : Action
    data object Retry : Action
    data object CheckNow : Action
    data class DismissPast(val id: String) : Action

    data class Request(val instanceId: String, val op: Op) : Action
    /** 带上按钮所在的那个确认框。它退场时还能点到，不能拿来确认后来换上的另一个。 */
    data class Confirm(val ask: Ask) : Action
    data object CancelAsk : Action
    data class Reread(val instanceId: String) : Action

    data class SaveAddresses(val machineId: String, val urls: List<String>, val said: String) : Action
    data class Unbind(val machineId: String) : Action
    data class Mute(val kind: AlertKind, val muted: Boolean) : Action
    data class HotAt(val celsius: Int) : Action
    data class ChangeLook(val look: Look) : Action
    data object Undo : Action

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
    data object DismissSnack : Action
}

enum class SystemPage { NOTICES, BATTERY, INSTALL, CAMERA }
