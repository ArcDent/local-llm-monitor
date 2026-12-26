package llmon.app

import android.content.Context
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.board.isOffline

interface PrefsStore {
    fun load(): Prefs?
    fun save(prefs: Prefs)
}

class SharedPrefsStore(context: Context) : PrefsStore {
    private val sp = context.getSharedPreferences("llmon_sample_prefs", Context.MODE_PRIVATE)

    override fun load(): Prefs? {
        if (!sp.getBoolean("saved", false)) return null
        val look = runCatching { Look.valueOf(sp.getString("look", Look.SYSTEM.name)!!) }.getOrDefault(Look.SYSTEM)
        val hotAt = sp.getInt("hotAt", 85).coerceIn(50, 110)
        val muted = sp.getStringSet("muted", emptySet()).orEmpty()
            .mapNotNull { runCatching { AlertKind.valueOf(it) }.getOrNull() }
            .toSet()
        return Prefs(muted = muted, hotAt = hotAt, look = look)
    }

    override fun save(prefs: Prefs) {
        sp.edit()
            .putBoolean("saved", true)
            .putString("look", prefs.look.name)
            .putInt("hotAt", prefs.hotAt)
            .putStringSet("muted", prefs.muted.mapTo(HashSet()) { it.name })
            .apply()
    }
}

data class SceneMeta(val id: String, val name: String, val group: String)

private data class UndoPoint(val machines: List<Machine>, val current: Int, val prefs: Prefs)

class FakeSource(
    private val readAsset: (String) -> String,
    private val prefsStore: PrefsStore,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
) : Source {
    private val _state = MutableStateFlow(AppState(prefs = prefsStore.load() ?: Prefs()))
    override val state: StateFlow<AppState> = _state.asStateFlow()

    var currentScene: String = "daily"
        private set

    private var snackSeq = 0L
    private var tickStep = 0
    private var ctrl: Control.State = Control.State.Idle
    private var ctrlJob: Job? = null
    private var updateJob: Job? = null
    private var retryJob: Job? = null
    private var bindJob: Job? = null
    private var pendingKeyId: String = ""
    private val startJobs = mutableMapOf<String, Job>()
    private val epochs = mutableMapOf<String, Int>()
    private val undos = ArrayDeque<UndoPoint>()

    val baseTime: Long = runCatching {
        Json.parseToJsonElement(readAsset("index.json")).jsonObject.getValue("now").jsonPrimitive.long
    }.getOrElse { now() }

    fun listScenes(): List<SceneMeta> {
        val root = Json.parseToJsonElement(readAsset("index.json")).jsonObject
        return root.getValue("scenes").jsonArray.mapNotNull { item ->
            val id = item.jsonPrimitive.content
            val obj = Json.parseToJsonElement(readAsset("scenes/$id.json")).jsonObject
            val group = obj["group"]?.jsonPrimitive?.content.orEmpty()
            val name = obj["name"]?.jsonPrimitive?.content ?: id
            SceneMeta(id, name, group)
        }
    }

    fun load(sceneId: String): Place {
        cancelTasks()
        undos.clear()
        val (loaded, place) = loadScene(readAsset("scenes/$sceneId.json"))
        currentScene = sceneId
        // 换场景时保留用户选过的明暗、提醒温度和通知开关。
        val keptPrefs = _state.value.prefs
        _state.value = loaded.copy(prefs = keptPrefs)
        return place
    }

    private fun cancelTasks() {
        ctrl = Control.State.Idle
        ctrlJob?.cancel()
        ctrlJob = null
        updateJob?.cancel()
        updateJob = null
        retryJob?.cancel()
        retryJob = null
        bindJob?.cancel()
        bindJob = null
        startJobs.values.forEach { it.cancel() }
        startJobs.clear()
        epochs.clear()
    }

    private fun bump(id: String): Int {
        startJobs.remove(id)?.cancel()
        val next = (epochs[id] ?: 0) + 1
        epochs[id] = next
        return next
    }

    private fun nextSnack(text: String, undo: Boolean = false, action: String = "", send: Action? = null) =
        Snack(++snackSeq, text, undo, action, send)

    private fun updateState(transform: (AppState) -> AppState) {
        _state.value = transform(_state.value)
    }

    private fun updateMachine(machineId: String, transform: (Machine) -> Machine) {
        updateState { cur ->
            cur.copy(machines = cur.machines.map { if (it.id == machineId) transform(it) else it })
        }
    }

    override fun send(action: Action) {
        when (action) {
            is Action.ShowMachine -> {
                if (action.index !in _state.value.machines.indices) return
                cancelTasks()
                updateState { it.copy(current = action.index, ask = null, checking = emptySet(), doing = emptyMap(), notes = emptyMap()) }
            }
            Action.Retry -> handleRetry()
            Action.CheckNow -> handleCheckNow()
            is Action.DismissPast -> {
                val m = _state.value.machine ?: return
                updateMachine(m.id) { it.copy(past = it.past.filterNot { p -> p.id == action.id }) }
            }
            is Action.Request -> handleRequest(action.instanceId, action.op)
            is Action.Confirm -> handleConfirm(action.ask)
            Action.CancelAsk -> handleCancelAsk()
            is Action.Reread -> handleReread(action.instanceId)
            is Action.SaveAddresses -> handleSaveAddresses(action)
            is Action.Unbind -> handleUnbind(action.machineId)
            is Action.Mute -> handleMute(action.kind, action.muted)
            is Action.HotAt -> handleHotAt(action.celsius)
            is Action.ChangeLook -> {
                val next = _state.value.prefs.copy(look = action.look)
                prefsStore.save(next)
                updateState { it.copy(prefs = next) }
            }
            Action.Undo -> handleUndo()
            Action.CheckUpdate -> handleCheckUpdate()
            Action.Download -> handleDownload()
            Action.CancelDownload -> {
                updateJob?.cancel()
                updateJob = null
                updateState { it.copy(update = it.update.copy(step = UpdateStep.AVAILABLE, gotBytes = 0L)) }
            }
            Action.Install -> handleInstall()
            Action.OpenReleasePage -> updateState { it.copy(snack = nextSnack("会用浏览器打开 GitHub 的发布页")) }
            Action.UpdateSeen -> updateState { it.copy(update = it.update.copy(seen = true)) }
            is Action.OpenSystemSettings -> {
                val label = when (action.page) {
                    SystemPage.NOTICES -> "会打开系统的通知设置"
                    SystemPage.BATTERY -> "会打开系统的电池设置"
                    SystemPage.INSTALL -> "会打开系统的安装未知应用设置"
                    SystemPage.CAMERA -> "会打开系统的相机权限设置"
                }
                updateState { it.copy(snack = nextSnack(label)) }
            }
            Action.DismissSnack -> updateState { it.copy(snack = null) }
            is Action.StartBinding -> {
                bindJob?.cancel(); bindJob = null
                updateState { it.copy(binding = Binding(action.step, action.rekey), ask = null, snack = null) }
            }
            is Action.BindTo -> {
                bindJob?.cancel(); bindJob = null
                updateState { it.copy(binding = Binding(action.step, it.binding?.rekey)) }
            }
            is Action.Scanned -> handleScanned(action.text)
            is Action.Connect -> handleConnect(action.url, action.key)
            Action.SaveBinding -> handleSaveBinding()
            Action.LeaveBinding -> {
                bindJob?.cancel(); bindJob = null
                updateState { cur -> cur.copy(binding = if (cur.machines.isEmpty()) Binding(BindStep.HOME) else null) }
            }
            is Action.Notices -> {
                bindJob?.cancel(); bindJob = null
                updateState { it.copy(noticesAllowed = action.enable, binding = null) }
            }
        }
    }

    private fun handleRetry() {
        val b = _state.value.binding
        if (b != null) {
            if (b.busy) return
            val parsed = b.addresses.mapNotNull { (Address.parse(it.url) as? Parsed.Ok)?.address }
            if (parsed.isNotEmpty()) startVerify(parsed, b.rekey, fromManual = false)
            return
        }
        val m = _state.value.machine ?: return
        retryJob?.cancel()
        if (m.isOffline()) {
            updateState { it.copy(snack = nextSnack("正在重新连接")) }
            retryJob = scope.launch {
                delay(900)
                updateState { it.copy(snack = nextSnack("还是连不上")) }
            }
        } else {
            val t = now()
            updateMachine(m.id) { it.copy(checkedAt = t) }
            updateState { it.copy(snack = nextSnack("已刷新")) }
        }
    }

    private fun handleCheckNow() {
        val m = _state.value.machine ?: return
        val t = now()
        updateMachine(m.id) { it.copy(checkedAt = t) }
        val msg = if (m.isOffline()) "检查过了，还是连不上" else "检查过了，没有新问题"
        updateState { it.copy(snack = nextSnack(msg)) }
    }

    private fun handleRequest(instanceId: String, op: Op) {
        val m = _state.value.machine ?: return
        val inst = m.instances.find { it.id == instanceId } ?: return
        if (ctrl !is Control.State.Idle) {
            ctrlJob?.cancel()
            ctrl = Control.State.Idle
            updateState { it.copy(ask = null, checking = emptySet()) }
        }
        val online = !m.isOffline()
        advanceControl(Control.Event.Request(inst, op, m.scope, online), m.id, instanceId)
    }

    private fun handleConfirm(ask: Ask) {
        val waiting = (ctrl as? Control.State.Waiting)?.takeIf { it.ask == ask } ?: return
        val m = _state.value.machine ?: return
        advanceControl(Control.Event.Confirm, m.id, waiting.shown.id)
    }

    private fun handleCancelAsk() {
        ctrlJob?.cancel()
        ctrlJob = null
        val step = Control.next(ctrl, Control.Event.Cancel)
        ctrl = step.state
        updateState { it.copy(ask = null, checking = emptySet()) }
    }

    private fun handleReread(instanceId: String) {
        val m = _state.value.machine ?: return
        val machineId = m.id
        updateState { it.copy(checking = it.checking + instanceId, notes = it.notes - instanceId) }
        scope.launch {
            delay(600)
            val cur = _state.value.machines.find { it.id == machineId } ?: return@launch
            if (cur.isOffline()) {
                updateState { it.copy(checking = it.checking - instanceId, notes = it.notes + (instanceId to "暂时连不上，没有执行")) }
            } else {
                updateMachine(machineId) { it.copy(checkedAt = now()) }
                updateState { it.copy(checking = it.checking - instanceId) }
            }
        }
    }

    private fun advanceControl(event: Control.Event, machineId: String, instanceId: String) {
        val step = Control.next(ctrl, event)
        ctrl = step.state
        when (val s = step.state) {
            Control.State.Idle -> {
                val keepNote = when {
                    event is Control.Event.Accepted && event.instance.state != RunState.FAILED -> ""
                    else -> step.note
                }
                updateState { cur ->
                    val nextNotes = if (keepNote.isNotEmpty()) cur.notes + (instanceId to keepNote) else cur.notes - instanceId
                    cur.copy(
                        ask = null,
                        checking = cur.checking - instanceId,
                        doing = cur.doing - instanceId,
                        notes = nextNotes,
                    )
                }
            }
            is Control.State.Checking -> updateState { cur ->
                cur.copy(ask = null, checking = cur.checking + instanceId, notes = cur.notes - instanceId)
            }
            is Control.State.Waiting -> updateState { cur ->
                cur.copy(ask = s.ask, checking = cur.checking - instanceId)
            }
            is Control.State.Rechecking -> updateState { cur ->
                cur.copy(ask = null, checking = cur.checking + instanceId)
            }
            is Control.State.Submitting -> updateState { cur ->
                cur.copy(ask = null, checking = cur.checking - instanceId, doing = cur.doing + (instanceId to s.op))
            }
            is Control.State.Querying -> updateState { cur ->
                cur.copy(checking = cur.checking + instanceId, doing = cur.doing - instanceId)
            }
        }
        when (val effect = step.effect) {
            Effect.None -> Unit
            is Effect.Read -> {
                ctrlJob?.cancel()
                ctrlJob = scope.launch {
                    delay(420)
                    val m = _state.value.machines.find { it.id == machineId } ?: return@launch
                    val fresh = m.instances.find { it.id == effect.instanceId } ?: return@launch
                    val reply = if (m.isOffline()) Control.Event.NoReply else Control.Event.Read(fresh)
                    advanceControl(reply, machineId, effect.instanceId)
                }
            }
            is Effect.Submit -> {
                ctrlJob?.cancel()
                val mine = bump(effect.instanceId)
                ctrlJob = scope.launch {
                    delay(680)
                    val m = _state.value.machines.find { it.id == machineId } ?: return@launch
                    val inst = m.instances.find { it.id == effect.instanceId } ?: return@launch
                    val t = now()
                    val updated = applySubmit(inst, effect.op, t)
                    updateMachine(machineId) { machine ->
                        val nextInsts = machine.instances.map { if (it.id == updated.id) updated else it }
                        val nextGpus = if (effect.op == Op.STOP || effect.op == Op.ABORT) {
                            machine.gpus.map { g -> g.copy(parts = g.parts?.filterNot { p -> p.instanceId == updated.id }) }
                        } else machine.gpus
                        val nextAlerts = if (effect.op == Op.START || effect.op == Op.RESTART) {
                            machine.alerts.filterNot { it.instanceId == updated.id }
                        } else machine.alerts
                        machine.copy(instances = nextInsts, gpus = nextGpus, alerts = nextAlerts)
                    }
                    advanceControl(Control.Event.Accepted(updated), machineId, effect.instanceId)
                    if (effect.op == Op.START || effect.op == Op.RESTART) {
                        scheduleStartup(machineId, effect.instanceId, mine)
                    }
                }
            }
        }
    }

    private fun applySubmit(inst: Instance, op: Op, t: Long): Instance = when (op) {
        Op.STOP, Op.ABORT -> inst.copy(
            state = RunState.STOPPED,
            generation = null,
            prompt = 0.0,
            processing = 0,
            queued = 0,
            queueAlert = false,
            vramBytes = 0L,
            since = t,
            startedAt = null,
        )
        Op.START, Op.RESTART -> inst.copy(
            state = RunState.STARTING,
            generation = null,
            prompt = 0.0,
            processing = 0,
            queued = 0,
            queueAlert = false,
            startedAt = t,
            reason = "",
            shortReason = "",
        )
    }

    private fun scheduleStartup(machineId: String, instanceId: String, mine: Int) {
        startJobs[instanceId] = scope.launch {
            delay(6500)
            if (epochs[instanceId] != mine) return@launch
            val m = _state.value.machines.find { it.id == machineId } ?: return@launch
            val cur = m.instances.find { it.id == instanceId } ?: return@launch
            if (cur.state != RunState.STARTING) return@launch
            val vram = 8L shl 30
            updateMachine(machineId) { machine ->
                val nextInsts = machine.instances.map {
                    if (it.id != instanceId) it else it.copy(
                        state = RunState.RUNNING,
                        generation = 0.0,
                        prompt = 0.0,
                        processing = 0,
                        queued = 0,
                        vramBytes = vram,
                        since = now(),
                        startedAt = null,
                        kvRatio = 0.01,
                    )
                }
                val nextGpus = machine.gpus.mapIndexed { idx, g ->
                    if (idx == 0 && g.parts != null && g.parts.none { it.instanceId == instanceId }) {
                        val parts = g.parts + GpuPart(instanceId, vram)
                        g.copy(parts = parts, usedBytes = parts.sumOf { it.bytes } + (g.otherBytes ?: 0L))
                    } else g
                }
                machine.copy(instances = nextInsts, gpus = nextGpus)
            }
            delay(2500)
            if (epochs[instanceId] != mine) return@launch
            updateMachine(machineId) { machine ->
                machine.copy(instances = machine.instances.map {
                    if (it.id == instanceId && it.state == RunState.RUNNING) {
                        it.copy(generation = 44.0, prompt = 210.0, processing = 1, queued = 0)
                    } else it
                })
            }
        }
    }

    private fun pushUndo() {
        val cur = _state.value
        undos.addLast(UndoPoint(cur.machines, cur.current, cur.prefs))
    }

    private fun handleSaveAddresses(action: Action.SaveAddresses) {
        val target = _state.value.machines.find { it.id == action.machineId } ?: return
        pushUndo()
        val existing = target.addresses.associateBy { it.url }
        val nextAddrs = action.urls.map { url ->
            existing[url] ?: run {
                val parsed = Address.parse(url)
                val via = when {
                    parsed is Parsed.Ok -> parsed.address.via
                    url.startsWith("https://", ignoreCase = true) -> Via.DOMAIN
                    else -> Via.LAN
                }
                AddressView(url, via, AddressState.NEVER)
            }
        }
        val activeUrl = target.addresses.getOrNull(target.route)?.url
        val nextRoute = nextAddrs.indexOfFirst { it.url == activeUrl }.takeIf { it >= 0 } ?: 0
        updateMachine(action.machineId) { it.copy(addresses = nextAddrs, route = nextRoute) }
        updateState { it.copy(snack = nextSnack(action.said, undo = true)) }
    }

    private fun handleUnbind(machineId: String) {
        updateState { cur ->
            val left = cur.machines.filterNot { it.id == machineId }
            val nextCur = cur.current.coerceAtMost(maxOf(0, left.lastIndex))
            cur.copy(
                machines = left,
                current = nextCur,
                binding = if (left.isEmpty()) Binding(BindStep.HOME) else cur.binding,
                snack = nextSnack("已解除绑定"),
            )
        }
    }

    private fun handleScanned(text: String) {
        bindJob?.cancel(); bindJob = null
        val rekey = _state.value.binding?.rekey
        when (val code = BindCode.parse(text)) {
            BindCode.Error.NEWER -> updateState {
                it.copy(binding = Binding(BindStep.SCAN, rekey, error = "请更新手机软件，这个二维码要新版本才能读。"))
            }
            is BindCode.Ok -> {
                pendingKeyId = code.secret.keyId
                startVerify(code.addresses.distinct(), rekey, fromManual = false)
            }
            else -> updateState {
                it.copy(binding = Binding(BindStep.SCAN, rekey, error = "这不是绑定推理机器的二维码。请扫描网页新建管理密钥时显示的二维码。"))
            }
        }
    }

    private fun handleConnect(url: String, key: String) {
        bindJob?.cancel(); bindJob = null
        val rekey = _state.value.binding?.rekey
        val trimmed = key.trim()
        val parsed = Address.parse(url)
        val urlErr = when (parsed) {
            is Parsed.Ok -> ""
            Parsed.Error.PUBLIC_IP -> "不能用公网 IP，请改用域名"
            else -> "要写成 http://地址:端口 或 https://域名"
        }
        val keyErr = when {
            trimmed.isBlank() -> "请填写管理密钥"
            !Secret.format.matches(trimmed) -> "管理密钥不对或已吊销。请在网页新建一把。"
            else -> ""
        }
        if (parsed !is Parsed.Ok || keyErr.isNotEmpty()) {
            updateState { it.copy(binding = Binding(BindStep.MANUAL, rekey, urlError = urlErr, keyError = keyErr)) }
            return
        }
        pendingKeyId = Secret(trimmed).keyId
        startVerify(listOf(parsed.address), rekey, fromManual = true)
    }

    private fun startVerify(addresses: List<Address>, rekey: String?, fromManual: Boolean) {
        bindJob?.cancel()
        val existing = rekey?.let { id -> _state.value.machines.find { it.id == id } } ?: _state.value.machine
        val name = existing?.name ?: "home-linux"
        val views = addresses.map { AddressView(it.url, it.via, AddressState.TRYING) }.toMutableList()
        updateState {
            it.copy(binding = if (fromManual) Binding(BindStep.MANUAL, rekey, busy = true)
            else Binding(BindStep.VERIFY, rekey, busy = true, addresses = views.toList()))
        }
        bindJob = scope.launch {
            if (fromManual) {
                delay(900)
                updateState { it.copy(binding = Binding(BindStep.VERIFY, rekey, busy = true, addresses = views.toList())) }
            }
            for (i in views.indices) {
                delay(when (i) { 0 -> 700L; 1 -> 800L; 2 -> 900L; else -> 700L })
                views[i] = views[i].copy(state = if (i < 2) AddressState.OK else AddressState.NEVER)
                val done = i == views.lastIndex
                val step = if (done && existing != null) BindStep.UPDATE else BindStep.VERIFY
                val diffs = if (step != BindStep.UPDATE) emptyList() else {
                    val proposed = if (rekey != null) existing!!.addresses.mapNotNull { (Address.parse(it.url) as? Parsed.Ok)?.address } else addresses
                    sampleDiffs(existing!!, proposed, pendingKeyId)
                }
                updateState {
                    it.copy(binding = Binding(step, rekey, busy = !done, name = name, scope = Scope.OPERATE, addresses = views.toList(), diffs = diffs))
                }
            }
        }
    }

    private fun sampleDiffs(old: Machine, proposed: List<Address>, keyId: String): List<BindDiff> = buildList {
        fun diff(label: String, before: String, after: String) {
            if (before != after) add(BindDiff(label, before.ifEmpty { "没有" }, after.ifEmpty { "没有" }))
        }
        fun Via.title() = label.removePrefix("经").trim()
        fun List<Address>.urls(via: Via) = filter { it.via == via }.joinToString("、") { it.url }
        diff("管理密钥", "手机（k3f9a2bc）", "手机-新（${keyId.ifEmpty { "p7d1x0qe" }}）")
        val was = old.addresses.mapNotNull { (Address.parse(it.url) as? Parsed.Ok)?.address }
        for (via in Via.entries) diff("${via.title()}地址", was.urls(via), proposed.urls(via))
        diff("地址顺序", was.joinToString("、") { it.via.title() }, proposed.joinToString("、") { it.via.title() })
    }

    private fun handleSaveBinding() {
        val b = _state.value.binding ?: return
        if (b.busy) return
        if (b.step == BindStep.UPDATE) {
            bindJob?.cancel(); bindJob = null
            updateState { cur ->
                val target = b.rekey?.let { id -> cur.machines.find { it.id == id } } ?: cur.machine
                val keepAddrs = b.rekey != null || b.addresses.isEmpty()
                val next = cur.machines.map { m ->
                    if (m.id != target?.id) m else m.copy(
                        scope = b.scope ?: m.scope,
                        addresses = if (keepAddrs) m.addresses else b.addresses,
                        route = if (keepAddrs) m.route else b.addresses.indexOfFirst { it.state == AddressState.OK }.coerceAtLeast(0),
                    )
                }
                cur.copy(machines = next, binding = null, snack = nextSnack("已更新绑定"))
            }
            return
        }
        if (b.step != BindStep.VERIFY || b.addresses.none { it.state == AddressState.OK }) return
        bindJob?.cancel(); bindJob = null
        val sample = loadScene(readAsset("scenes/daily.json")).first.machines.first()
        val bound = sample.copy(
            name = b.name.ifEmpty { sample.name },
            scope = b.scope ?: Scope.OPERATE,
            addresses = b.addresses,
            route = b.addresses.indexOfFirst { it.state == AddressState.OK }.coerceAtLeast(0),
        )
        updateState { cur ->
            val first = cur.machines.isEmpty()
            cur.copy(
                machines = if (first) listOf(bound) else cur.machines + bound,
                current = if (first) 0 else cur.machines.size,
                binding = if (first) Binding(BindStep.NOTICE, name = bound.name) else null,
            )
        }
    }

    private fun handleMute(kind: AlertKind, muted: Boolean) {
        pushUndo()
        val cur = _state.value.prefs
        val nextMuted = if (muted) cur.muted + kind else cur.muted - kind
        val nextPrefs = cur.copy(muted = nextMuted)
        prefsStore.save(nextPrefs)
        updateState { it.copy(prefs = nextPrefs, snack = nextSnack(if (muted) "已关闭提醒" else "已开启提醒", undo = true)) }
    }

    private fun handleHotAt(celsius: Int) {
        pushUndo()
        val nextPrefs = _state.value.prefs.copy(hotAt = celsius)
        prefsStore.save(nextPrefs)
        updateState { it.copy(prefs = nextPrefs, snack = nextSnack("提醒温度已改为 ${celsius}°C", undo = true)) }
    }

    private fun handleUndo() {
        val prev = undos.removeLastOrNull() ?: return
        prefsStore.save(prev.prefs)
        updateState { it.copy(machines = prev.machines, current = prev.current, prefs = prev.prefs, snack = null) }
    }

    private fun handleCheckUpdate() {
        updateJob?.cancel()
        updateState { it.copy(update = it.update.copy(step = UpdateStep.CHECKING)) }
        updateJob = scope.launch {
            delay(700)
            updateState { cur ->
                if (cur.appVersion == "v0.4.0") {
                    cur.copy(update = Update(step = UpdateStep.LATEST))
                } else {
                    cur.copy(update = Update(step = UpdateStep.AVAILABLE, version = "v0.4.0", totalBytes = 9L shl 20, gotBytes = 0L, seen = false))
                }
            }
        }
    }

    private fun handleDownload() {
        updateJob?.cancel()
        val total = _state.value.update.totalBytes.takeIf { it > 0L } ?: (9L shl 20)
        val version = _state.value.update.version.ifEmpty { "v0.4.0" }
        updateState { it.copy(update = it.update.copy(step = UpdateStep.LOADING, version = version, totalBytes = total)) }
        updateJob = scope.launch {
            var got = _state.value.update.gotBytes
            val chunk = 640L shl 10
            while (got < total) {
                delay(200)
                got = minOf(total, got + chunk)
                updateState { it.copy(update = it.update.copy(step = UpdateStep.LOADING, gotBytes = got)) }
            }
            updateState { it.copy(update = it.update.copy(step = UpdateStep.VERIFYING, gotBytes = total)) }
            delay(700)
            updateState { it.copy(update = it.update.copy(step = UpdateStep.READY, gotBytes = total)) }
        }
    }

    private fun handleInstall() {
        updateJob?.cancel()
        val target = _state.value.update.version.ifEmpty { "v0.4.0" }
        updateState { it.copy(update = it.update.copy(step = UpdateStep.INSTALLING)) }
        updateJob = scope.launch {
            delay(900)
            updateState { it.copy(appVersion = target, update = Update(), snack = nextSnack("已更新到 $target")) }
        }
    }

    override suspend fun live(): Unit = coroutineScope {
        launch {
            while (isActive) {
                delay(2000)
                tickReadings()
            }
        }
        launch {
            while (isActive) {
                delay(30_000)
                tickSeries()
            }
        }
    }

    internal fun tickReadings() {
        val m = _state.value.machine ?: return
        if (m.loading || m.isOffline()) return
        tickStep++
        val wave = sin(tickStep * 0.85)
        updateMachine(m.id) { machine ->
            val nextInsts = machine.instances.mapIndexed { i, inst ->
                if (inst.state != RunState.RUNNING || inst.generation == null || inst.generation == 0.0) inst
                else {
                    val shift = sin((tickStep + i) * 0.9)
                    val nextGen = (inst.generation + shift * maxOf(1.2, inst.generation * 0.03)).coerceAtLeast(1.0)
                    val nextTtft = inst.ttftMs?.let { (it + shift * maxOf(4.0, it * 0.04)).coerceAtLeast(10.0) }
                    inst.copy(generation = (nextGen * 10).roundToInt() / 10.0, ttftMs = nextTtft)
                }
            }
            val nextGpus = machine.gpus.mapIndexed { i, gpu ->
                val shift = sin((tickStep + i * 2) * 0.7)
                gpu.copy(
                    power = gpu.power?.let { (it + shift * 3.0).coerceAtLeast(10.0) },
                    utilization = gpu.utilization?.let { (it + wave * 0.02).coerceIn(0.0, 1.0) },
                )
            }
            machine.copy(checkedAt = now(), instances = nextInsts, gpus = nextGpus)
        }
    }

    internal fun tickSeries() {
        val m = _state.value.machine ?: return
        if (m.loading || m.isOffline()) return
        tickStep++
        updateMachine(m.id) { machine ->
            val nextInsts = machine.instances.mapIndexed { i, inst ->
                if (inst.series.size < 3) inst
                else {
                    val past = inst.series.take(3)
                    val tail = List(3) { k ->
                        if (inst.state == RunState.RUNNING && inst.generation != null) {
                            (inst.generation + sin((tickStep + i + k) * 0.8) * maxOf(0.8, inst.generation * 0.04)).coerceAtLeast(0.0)
                        } else null
                    }
                    inst.copy(series = inst.series.drop(3) + tail, past = past)
                }
            }
            val nextGpus = machine.gpus.map { gpu ->
                val nextUtils = if (gpu.utilizations.size < 3) gpu.utilizations else {
                    gpu.utilizations.drop(3) + List(3) { gpu.utilization }
                }
                val nextTemps = if (gpu.temperatures.size < 3) gpu.temperatures else {
                    gpu.temperatures.drop(3) + List(3) { gpu.temperature }
                }
                gpu.copy(utilizations = nextUtils, temperatures = nextTemps)
            }
            machine.copy(instances = nextInsts, gpus = nextGpus)
        }
    }
}
