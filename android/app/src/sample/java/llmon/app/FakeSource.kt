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
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import llmon.app.core.*
import llmon.app.net.Reply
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
        val metrics = sp.getString("metrics", null)?.let { Json.decodeFromString<List<String>>(it) }
            ?.mapNotNull { key -> MetricId.entries.find { it.key == key } } ?: DEFAULT_METRICS
        val range = sp.getString("metricRange", null)
        return Prefs(muted = muted, hotAt = hotAt, look = look, metrics = metrics,
            metricRange = MetricRange.entries.find { it.apiValue == range } ?: MetricRange.M15)
    }

    override fun save(prefs: Prefs) {
        sp.edit()
            .putBoolean("saved", true)
            .putString("look", prefs.look.name)
            .putInt("hotAt", prefs.hotAt)
            .putString("metrics", Json.encodeToString(prefs.metrics.map { it.key }))
            .putString("metricRange", prefs.metricRange.apiValue)
            .putStringSet("muted", prefs.muted.mapTo(HashSet()) { it.name })
            .apply()
    }
}

data class SceneMeta(val id: String, val name: String, val group: String)

class FakeSource(
    private val readAsset: (String) -> String,
    private val prefsStore: PrefsStore,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
) : Source {
    private val _state = MutableStateFlow(AppState(prefs = prefsStore.load() ?: Prefs()))
    override val state: StateFlow<AppState> = _state.asStateFlow()

    private val opsGateway = FakeOpsGateway(
        readMachine = { id -> _state.value.machines.find { it.id == id } },
        mutateMachine = ::updateMachine,
        onSnapshotChanged = { id, snap ->
            if (_state.value.machine?.id == id) updateState { it.copy(ops = snap) }
        },
        onStartInstance = { _, instId -> handleRequest(instId, Op.START) },
        now = now,
    )
    override val ops: OpsGateway = opsGateway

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
    private val snacks = SnackQueue<AppState>(scope, { System.nanoTime() / 1_000_000 }) { n ->
        updateState { it.copy(snack = n) }
    }
    private var historyId = 0L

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
        snacks.clear()
        val raw = readAsset("scenes/$sceneId.json")
        val (loaded, place) = loadScene(raw)
        val sceneOps = loadSceneOps(raw)
        opsGateway.replace(sceneOps)
        currentScene = sceneId
        // 换场景时保留用户选过的明暗、提醒温度和通知开关；场景显式指定指标时按场景展示。
        val keptPrefs = _state.value.prefs
        val mergedPrefs = if (loaded.prefs.metrics != DEFAULT_METRICS) {
            keptPrefs.copy(metrics = loaded.prefs.metrics, metricRange = loaded.prefs.metricRange)
        } else keptPrefs
        val rawMachines = Json.parseToJsonElement(raw).jsonObject["machines"] as? JsonArray
        val machines = loaded.machines.mapIndexed { i, m ->
            val ts = rawMachines?.getOrNull(i)?.jsonObject?.get("ts")?.jsonPrimitive?.longOrNull
            val cached = m.instances.any { inst -> inst.series.any { it != null } } ||
                m.gpus.any { gpu -> gpu.utilizations.any { it != null } } || m.memoryUsedSeries.any { it != null }
            m.copy(cachedRange = mergedPrefs.metricRange.takeIf { cached }, requestId = ++historyId,
                sampleTsMs = ts ?: m.sampleTsMs, exactSampleTs = ts != null || m.exactSampleTs)
        }
        _state.value = loaded.copy(machines = machines, prefs = mergedPrefs)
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

    private fun nextSnack(text: String) = snacks.show(text, _state.value.machine?.id)

    private fun updateState(transform: (AppState) -> AppState) {
        _state.value = transform(_state.value)
    }

    private fun updateMachine(machineId: String, transform: (Machine) -> Machine) {
        updateState { cur ->
            cur.copy(machines = cur.machines.map { if (it.id == machineId) transform(it) else it })
        }
    }

    private fun savePrefs(prefs: Prefs) {
        prefsStore.save(prefs)
        updateState { it.copy(prefs = prefs) }
    }

    override fun send(action: Action) {
        when (action) {
            is Action.ShowMachine -> {
                if (action.index !in _state.value.machines.indices) return
                if (action.index == _state.value.current) return
                snacks.clear()
                cancelTasks()
                val nextMachine = _state.value.machines[action.index]
                updateState {
                    it.copy(
                        current = action.index,
                        ask = null,
                        checking = emptySet(),
                        doing = emptyMap(),
                        notes = emptyMap(),
                        ops = opsGateway.state(nextMachine.id).value,
                    )
                }
            }
            Action.Retry -> handleRetry()
            Action.CheckNow -> handleCheckNow()
            is Action.DismissPast -> {
                val m = _state.value.machine ?: return
                updateMachine(m.id) { it.copy(past = it.past.filterNot { p -> p.id == action.id }) }
            }
            is Action.Request -> handleRequest(action.instanceId, action.op, action.revisionId)
            is SavedRevisionChanged -> updateState { it.copy(notes = it.notes + (action.instanceId to SavedRevisionChanged.message)) }
            is Action.Confirm -> handleConfirm(action.ask)
            Action.CancelAsk -> handleCancelAsk()
            is Action.Reread -> handleReread(action.instanceId)
            is Action.SaveAddresses -> handleSaveAddresses(action)
            is Action.Unbind -> handleUnbind(action.machineId)
            is Action.Mute -> handleMute(action.kind, action.muted)
            is Action.HotAt -> handleHotAt(action.celsius)
            is Action.ChangeLook -> savePrefs(_state.value.prefs.copy(look = action.look))
            is Action.SetMetrics -> savePrefs(_state.value.prefs.copy(metrics = action.metrics.distinct()))
            is Action.SetMetricRange -> {
                val m = _state.value.machine ?: return
                if (m.isOffline() || m.cachedRange == action.range) return
                val prefs = _state.value.prefs.copy(metricRange = action.range)
                prefsStore.save(prefs)
                updateState { cur -> cur.copy(prefs = prefs, machines = cur.machines.map {
                    if (it.id != m.id) it else it.copy(cachedRange = action.range, requestId = ++historyId)
                }) }
            }
            is Action.ShowSnack -> updateState { it.copy(snack = nextSnack(action.text)) }
            is Action.Undo -> handleUndo(action.key)
            is Action.PauseSnack -> snacks.pause(action.paused, action.key)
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
            is Action.DismissSnack -> snacks.dismiss(action.key)
            is Action.StartBinding -> {
                bindJob?.cancel(); bindJob = null
                updateState { it.copy(binding = Binding(action.step, action.rekey), ask = null) }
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

    private fun handleRequest(instanceId: String, op: Op, revisionId: String = "") {
        val m = _state.value.machine ?: return
        val inst = m.instances.find { it.id == instanceId } ?: return
        if (revisionId.isNotEmpty() && inst.revisionId != revisionId) return send(SavedRevisionChanged(instanceId))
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
        val active = ctrl
        if (active !is Control.State.Waiting && !(active is Control.State.Checking && active.request.op != Op.START)) return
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

    private fun handleSaveAddresses(action: Action.SaveAddresses) {
        val target = _state.value.machines.find { it.id == action.machineId } ?: return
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
        val id = target.id
        val old = target.addresses
        snacks.show(action.said, id, "addresses:$id", matches = { s ->
            s.machines.find { it.id == id }?.addresses?.map { it.url } == action.urls
        }, restore = { s -> s.copy(machines = s.machines.map { m ->
            if (m.id != id) m else m.copy(addresses = old, route = old.indexOfFirst { it.url == activeUrl }.coerceAtLeast(0))
        }) })
    }

    private fun handleUnbind(machineId: String) {
        if (_state.value.machine?.id == machineId) snacks.clear() else snacks.invalidate(machineId)
        updateState { cur ->
            val left = cur.machines.filterNot { it.id == machineId }
            val nextCur = cur.current.coerceAtMost(maxOf(0, left.lastIndex))
            cur.copy(
                machines = left,
                current = nextCur,
                binding = if (left.isEmpty()) Binding(BindStep.HOME) else cur.binding,
                snack = snacks.show("已解除绑定", left.getOrNull(nextCur)?.id),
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
            snacks.invalidate(b.rekey ?: _state.value.machine?.id)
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
        snacks.clear()
        val raw = readAsset("scenes/daily.json")
        val (sampleState, _) = loadScene(raw)
        val sample = sampleState.machines.first()
        val bound = sample.copy(
            name = b.name.ifEmpty { sample.name },
            scope = b.scope ?: Scope.OPERATE,
            addresses = b.addresses,
            route = b.addresses.indexOfFirst { it.state == AddressState.OK }.coerceAtLeast(0),
        )
        loadSceneOps(raw)[sample.id]?.let { opsGateway.put(bound.id, it) }
        updateState { cur ->
            val first = cur.machines.isEmpty()
            cur.copy(
                machines = if (first) listOf(bound) else cur.machines + bound,
                current = if (first) 0 else cur.machines.size,
                binding = if (first) Binding(BindStep.NOTICE, name = bound.name) else null,
                ops = opsGateway.state(bound.id).value,
            )
        }
    }

    private fun handleMute(kind: AlertKind, muted: Boolean) {
        val prefs = _state.value.prefs
        val was = kind in prefs.muted
        fun Prefs.mute(on: Boolean) = copy(muted = if (on) this.muted + kind else this.muted - kind)
        savePrefs(prefs.mute(muted))
        snacks.show(if (muted) "已关闭提醒" else "已开启提醒", _state.value.machine?.id, "mute:$kind",
            matches = { (kind in it.prefs.muted) == muted }, restore = { it.copy(prefs = it.prefs.mute(was)) })
    }

    private fun handleHotAt(celsius: Int) {
        val was = _state.value.prefs.hotAt
        savePrefs(_state.value.prefs.copy(hotAt = celsius))
        snacks.show("提醒温度已改为 ${celsius}°C", _state.value.machine?.id, "hotAt",
            matches = { it.prefs.hotAt == celsius }, restore = { it.copy(prefs = it.prefs.copy(hotAt = was)) })
    }

    private fun handleUndo(key: Long) {
        val point = snacks.claim(key) ?: return
        val next = snacks.undo(point, _state.value)
        prefsStore.save(next.prefs)
        _state.value = next
        snacks.finish(point)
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
            val nextTasks = machine.tasks.map { task ->
                if (task.state == "running" && task.totalBytes > 0L) {
                    val stepBytes = (2L shl 20).coerceAtLeast(task.totalBytes / 30)
                    val done = (task.doneBytes + stepBytes).coerceAtMost(task.totalBytes)
                    if (done >= task.totalBytes) task.copy(state = "done", step = "已完成", doneBytes = done, finishedAt = now())
                    else task.copy(doneBytes = done)
                } else task
            }
            machine.copy(checkedAt = now(), instances = nextInsts, gpus = nextGpus, tasks = nextTasks)
        }
        opsGateway.syncTasksFromMachine(m.id)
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

class FakeOpsGateway(
    private val readMachine: (String) -> Machine?,
    private val mutateMachine: (String, (Machine) -> Machine) -> Unit,
    private val onSnapshotChanged: (String, OpsSnapshot) -> Unit = { _, _ -> },
    private val onStartInstance: (String, String) -> Unit = { _, _ -> },
    private val now: () -> Long = System::currentTimeMillis,
) : OpsGateway {
    private val flows = LinkedHashMap<String, MutableStateFlow<OpsSnapshot>>()
    private val previews = LinkedHashMap<String, Pair<String, TakeoverPreview>>()
    private var seq = 100

    override fun state(machineId: String): StateFlow<OpsSnapshot> = flowOf(machineId).asStateFlow()

    fun replace(snapshots: Map<String, OpsSnapshot>) {
        previews.clear()
        val removed = flows.keys - snapshots.keys
        for (id in removed) flows[id]?.value = OpsSnapshot()
        for ((id, snap) in snapshots) {
            flowOf(id).value = snap
            onSnapshotChanged(id, snap)
        }
    }

    fun put(machineId: String, snapshot: OpsSnapshot) {
        flowOf(machineId).value = snapshot
        onSnapshotChanged(machineId, snapshot)
    }

    internal fun syncTasksFromMachine(machineId: String) {
        val m = readMachine(machineId) ?: return
        updateSnap(machineId) { it.copy(tasks = m.tasks) }
    }

    private fun flowOf(machineId: String): MutableStateFlow<OpsSnapshot> =
        flows.getOrPut(machineId) { MutableStateFlow(OpsSnapshot()) }

    private fun updateSnap(machineId: String, transform: (OpsSnapshot) -> OpsSnapshot): OpsSnapshot {
        val flow = flowOf(machineId)
        val next = transform(flow.value)
        flow.value = next
        onSnapshotChanged(machineId, next)
        return next
    }

    private fun check(machineId: String, requireFull: Boolean = true): Pair<Machine?, Reply.Err?> {
        val m = readMachine(machineId) ?: return null to Reply.Err(Failure.Offline)
        if (m.isOffline()) return null to Reply.Err(Failure.Offline)
        if (requireFull && m.scope != Scope.FULL) {
            return null to Reply.Err(Failure.Http(403, "forbidden"), "需要完全权限的管理密钥。")
        }
        return m to null
    }

    private fun nextFreePort(machine: Machine, start: Int = 18020): Int {
        val used = machine.instances.mapNotNull { it.address.substringAfterLast(':').toIntOrNull() }.toSet()
        var p = start
        while (p in used) p++
        return p
    }

    private fun buildForwardModels(instances: List<Instance>): List<ForwardModel> =
        instances.flatMap { inst ->
            inst.modelIds.map { mid ->
                ForwardModel(mid, inst.id, inst.name, inst.state.name.lowercase())
            }
        }

    private fun syncForwardModels(machineId: String) {
        val m = readMachine(machineId) ?: return
        val cur = flowOf(machineId).value.forward ?: m.forward ?: return
        val next = cur.copy(models = buildForwardModels(m.instances))
        mutateMachine(machineId) { it.copy(forward = next) }
        updateSnap(machineId) { it.copy(forward = next) }
    }

    private fun prependTask(machineId: String, task: BgTask) {
        mutateMachine(machineId) { m -> m.copy(tasks = listOf(task) + m.tasks.filterNot { it.id == task.id }) }
        updateSnap(machineId) { s -> s.copy(tasks = listOf(task) + s.tasks.filterNot { it.id == task.id }) }
    }

    private fun Instance.toWireItem(): Wire.Item = Wire.Item(
        id = id,
        name = serviceName.ifEmpty { name },
        displayName = if (name != serviceName) name else "",
        state = state,
        reason = reason,
        stopReason = "",
        crashLoop = false,
        address = address,
        requiresKey = requiresKey,
        modelIds = modelIds,
        framework = framework.substringBefore(' '),
        frameworkVersion = framework.substringAfter(' ', ""),
        model = model,
        currentRevisionId = revisionId,
        revision = revision,
        revisionPending = revisionPending,
        invocationId = invocationId,
        startedAt = startedAt,
        restarts = restarts,
        autostart = autostart,
        portInUse = portInUse,
        startWarning = warning,
        nextStartBlockedReason = blocked,
        needsReview = needsReview,
        failure = if (state == RunState.FAILED) Wire.Problem(reason, if (portInUse) "port_in_use" else "failed", log) else null,
        nextStartAction = nextStartAction,
    )

    private fun lastHealthyRevisionIdFor(machineId: String, inst: Instance, fallbackRevId: String): String {
        val revs = flowOf(machineId).value.revisions[inst.id].orEmpty()
        val healthy = revs.firstOrNull { it.startedOk }?.id
        if (!healthy.isNullOrEmpty()) return healthy
        return if (inst.state == RunState.RUNNING) fallbackRevId else ""
    }

    private fun ensureConfigDoc(machineId: String, inst: Instance): InstanceConfigDoc {
        val existing = flowOf(machineId).value.configs[inst.id]
        if (existing != null) {
            return if (existing.lastHealthyRevisionId.isNotEmpty()) existing
            else existing.copy(lastHealthyRevisionId = lastHealthyRevisionIdFor(machineId, inst, existing.baseRevisionId))
        }
        val host = inst.address.substringBeforeLast(':', "127.0.0.1")
        val port = inst.address.substringAfterLast(':', "8080").toIntOrNull() ?: 8080
        val fwId = flowOf(machineId).value.frameworks.firstOrNull {
            inst.framework.startsWith(it.framework, ignoreCase = true)
        }?.id ?: "fw-llama"
        val cfg = InstanceConfig(
            name = inst.serviceName.ifEmpty { inst.name },
            frameworkVersionId = fwId,
            modelPath = "/srv/models/gguf/${inst.model}",
            listenHost = host,
            listenPort = port,
            autostart = inst.autostart,
        )
        val revId = inst.revisionId.ifEmpty { "rev-${inst.revision ?: 1}" }
        return InstanceConfigDoc(revId, cfg, lastHealthyRevisionId = lastHealthyRevisionIdFor(machineId, inst, revId))
    }

    override suspend fun instanceConfig(machineId: String, id: String): Reply<InstanceConfigDoc> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val inst = m!!.instances.find { it.id == id } ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        return Reply.Ok(ensureConfigDoc(machineId, inst))
    }

    override suspend fun instanceLogs(machineId: String, id: String, lines: Int): Reply<List<String>> {
        val (m, err) = check(machineId, requireFull = false)
        if (err != null) return err
        val inst = m!!.instances.find { it.id == id } ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        val raw = inst.log.ifEmpty {
            val svc = inst.serviceName.ifEmpty { inst.name }
            listOf(
                "[info] $svc: framework=${inst.framework.ifEmpty { "llama.cpp" }} model=${inst.model.ifEmpty { "model.gguf" }}",
                "[info] $svc: listening on ${inst.address.ifEmpty { "127.0.0.1:18020" }} state=${inst.state.name.lowercase()}",
                "[info] $svc: health check ready",
            )
        }
        return Reply.Ok(if (lines > 0) raw.takeLast(lines) else raw)
    }

    override suspend fun instanceCommand(machineId: String, id: String): Reply<String> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val snap = flowOf(machineId).value
        snap.commands[id]?.let { return Reply.Ok(it) }
        val inst = m!!.instances.find { it.id == id } ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        val doc = ensureConfigDoc(machineId, inst)
        val fw = snap.frameworks.find { it.id == doc.config.frameworkVersionId }
        return Reply.Ok(buildPreviewCommand(doc.config, fw))
    }

    override suspend fun instanceRevisions(machineId: String, id: String): Reply<List<InstanceRevision>> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val inst = m!!.instances.find { it.id == id } ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        val existing = flowOf(machineId).value.revisions[id]
        if (!existing.isNullOrEmpty()) return Reply.Ok(existing)
        val doc = ensureConfigDoc(machineId, inst)
        return Reply.Ok(listOf(InstanceRevision(doc.baseRevisionId, inst.revision ?: 1, "当前配置", now(), inst.state == RunState.RUNNING, doc.config)))
    }

    override suspend fun previewInstance(machineId: String, config: InstanceConfig): Reply<String> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val fw = flowOf(machineId).value.frameworks.find { it.id == config.frameworkVersionId }
        return Reply.Ok(buildPreviewCommand(config, fw))
    }

    override suspend fun createInstance(
        machineId: String,
        config: InstanceConfig,
        modelIds: List<String>,
        summary: String,
        ignoreResourceWarning: Boolean,
    ): Reply<Wire.Item> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val slug = config.name.trim().ifEmpty { "inst-${++seq}" }
        if (m!!.instances.any { it.id == slug || it.serviceName == slug }) {
            return Reply.Err(Failure.Http(409, "already_exists"), "已有同名的生产实例。")
        }
        val host = config.listenHost.ifEmpty { "127.0.0.1" }
        val port = if (config.listenPort > 0) config.listenPort else nextFreePort(m)
        val resolved = config.copy(name = slug, listenHost = host, listenPort = port)
        val snap = flowOf(machineId).value
        val fw = snap.frameworks.find { it.id == resolved.frameworkVersionId }
        val fwLabel = fw?.let { "${it.framework} ${it.version}" } ?: "llama.cpp b13302"
        val modelName = resolved.modelPath.substringAfterLast('/').ifEmpty { "$slug.gguf" }
        val ids = modelIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct().ifEmpty { listOf(slug) }
        val t = now()
        val inst = Instance(
            id = slug,
            name = slug,
            serviceName = slug,
            state = RunState.RUNNING,
            framework = fwLabel,
            model = modelName,
            address = "$host:$port",
            modelIds = ids,
            revision = 1,
            revisionId = "rev-1",
            generation = 0.0,
            prompt = 0.0,
            processing = 0,
            queued = 0,
            vramBytes = 6L shl 30,
            memoryBytes = 2L shl 30,
            cpuCores = 0.4,
            kvRatio = 0.02,
            since = t,
            restarts = 0,
            autostart = resolved.autostart,
            color = (m.instances.size % 12) + 1,
            series = List(90) { 0.0 },
        )
        mutateMachine(machineId) { cur -> cur.copy(instances = cur.instances + inst) }
        val doc = InstanceConfigDoc("rev-1", resolved, lastHealthyRevisionId = "rev-1")
        val rev = InstanceRevision("rev-1", 1, summary.ifEmpty { "首次创建生产实例" }, t, true, resolved)
        updateSnap(machineId) { s ->
            s.copy(
                configs = s.configs + (slug to doc),
                revisions = s.revisions + (slug to listOf(rev)),
                commands = s.commands + (slug to buildPreviewCommand(resolved, fw)),
            )
        }
        syncForwardModels(machineId)
        return Reply.Ok(inst.toWireItem())
    }

    override suspend fun patchInstanceConfig(
        machineId: String,
        id: String,
        doc: InstanceConfigDoc,
        summary: String,
        overwriteManualEdit: Boolean,
    ): Reply<Wire.Item> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val inst = m!!.instances.find { it.id == id } ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        val host = doc.config.listenHost.ifEmpty { "127.0.0.1" }
        val port = if (doc.config.listenPort > 0) doc.config.listenPort else nextFreePort(m)
        val nextCfg = doc.config.copy(listenHost = host, listenPort = port)
        val snap = flowOf(machineId).value
        val fw = snap.frameworks.find { it.id == nextCfg.frameworkVersionId }
        val fwLabel = fw?.let { "${it.framework} ${it.version}" } ?: inst.framework
        val modelName = nextCfg.modelPath.substringAfterLast('/').ifEmpty { inst.model }
        val nextNum = (inst.revision ?: 0) + 1
        val nextRevId = "rev-$nextNum"
        val updated = inst.copy(
            framework = fwLabel,
            model = modelName,
            address = "$host:$port",
            revision = nextNum,
            revisionId = nextRevId,
            revisionPending = inst.state == RunState.RUNNING,
            autostart = nextCfg.autostart,
            portInUse = false,
            requiresKey = nextCfg.apiKeyFile.isNotEmpty(),
        )
        mutateMachine(machineId) { cur ->
            cur.copy(instances = cur.instances.map { if (it.id == id) updated else it })
        }
        val prevHealthy = ensureConfigDoc(machineId, inst).lastHealthyRevisionId
        val rev = InstanceRevision(nextRevId, nextNum, summary.ifEmpty { "修改监听或启动参数" }, now(), false, nextCfg)
        updateSnap(machineId) { s ->
            s.copy(
                configs = s.configs + (id to InstanceConfigDoc(nextRevId, nextCfg, lastHealthyRevisionId = prevHealthy)),
                revisions = s.revisions + (id to (listOf(rev) + s.revisions[id].orEmpty())),
                commands = s.commands + (id to buildPreviewCommand(nextCfg, fw)),
            )
        }
        return Reply.Ok(updated.toWireItem())
    }

    override suspend fun setDisplayName(machineId: String, id: String, displayName: String): Reply<Wire.Item> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val inst = m!!.instances.find { it.id == id } ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        val nextName = displayName.trim().ifEmpty { inst.serviceName.ifEmpty { inst.id } }
        val updated = inst.copy(name = nextName)
        mutateMachine(machineId) { cur ->
            cur.copy(instances = cur.instances.map { if (it.id == id) updated else it })
        }
        syncForwardModels(machineId)
        return Reply.Ok(updated.toWireItem())
    }

    override suspend fun setModelIds(
        machineId: String,
        id: String,
        modelIds: List<String>,
        baseModelIds: List<String>,
        move: Map<String, String>,
    ): Reply<List<String>> {
        val (m, err) = check(machineId)
        if (err != null) return err
        if (m!!.instances.none { it.id == id }) return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        val cleaned = modelIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        val taken = mutableListOf<TakenModelId>()
        for (other in m.instances) {
            if (other.id == id) continue
            for (mid in cleaned) {
                if (mid in other.modelIds && move[mid] != other.id) {
                    taken += TakenModelId(mid, other.id, other.name)
                }
            }
        }
        if (taken.isNotEmpty()) {
            val details = buildJsonObject {
                putJsonArray("taken") {
                    for (t in taken) addJsonObject {
                        put("model_id", t.modelId)
                        put("instance_id", t.instanceId)
                        put("instance_name", t.instanceName)
                    }
                }
            }
            return Reply.Err(Failure.Http(409, "model_id_conflict"), "模型标识已被其他实例占用。", details = details)
        }
        mutateMachine(machineId) { cur ->
            cur.copy(instances = cur.instances.map { inst ->
                when {
                    inst.id == id -> inst.copy(modelIds = cleaned)
                    else -> {
                        val stripped = inst.modelIds.filterNot { mid -> move[mid] == inst.id }
                        if (stripped.size == inst.modelIds.size) inst else inst.copy(modelIds = stripped)
                    }
                }
            })
        }
        syncForwardModels(machineId)
        return Reply.Ok(cleaned)
    }

    override suspend fun rollbackInstance(
        machineId: String,
        id: String,
        baseRevisionId: String,
        revisionId: String,
        lastHealthy: Boolean,
        overwriteManualEdit: Boolean,
    ): Reply<Wire.Item> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val inst = m!!.instances.find { it.id == id } ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        val revs = flowOf(machineId).value.revisions[id].orEmpty()
        val target = if (lastHealthy) revs.firstOrNull { it.startedOk } ?: revs.firstOrNull()
        else revs.firstOrNull { it.id == revisionId }
        if (target == null) return Reply.Err(Failure.Http(404, "not_found"), "找不到可回滚的修订版本。")
        return patchInstanceConfig(
            machineId = machineId,
            id = id,
            doc = InstanceConfigDoc(baseRevisionId, target.config),
            summary = "回滚到修订 #${target.number}",
            overwriteManualEdit = overwriteManualEdit,
        )
    }

    override suspend fun changePort(machineId: String, id: String, start: Boolean): Reply<Wire.Item> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val inst = m!!.instances.find { it.id == id } ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        val freePort = nextFreePort(m)
        val doc = ensureConfigDoc(machineId, inst)
        val nextCfg = doc.config.copy(listenHost = "127.0.0.1", listenPort = freePort)
        val nextNum = (inst.revision ?: 0) + 1
        val nextRevId = "rev-$nextNum"
        val updated = inst.copy(
            address = "127.0.0.1:$freePort",
            portInUse = false,
            reason = if (inst.portInUse) "" else inst.reason,
            shortReason = if (inst.portInUse) "" else inst.shortReason,
            revision = nextNum,
            revisionId = nextRevId,
            revisionPending = inst.state == RunState.RUNNING,
        )
        mutateMachine(machineId) { cur ->
            cur.copy(
                instances = cur.instances.map { if (it.id == id) updated else it },
                alerts = if (inst.portInUse) cur.alerts.filterNot { it.instanceId == id } else cur.alerts,
            )
        }
        val fw = flowOf(machineId).value.frameworks.find { it.id == nextCfg.frameworkVersionId }
        val rev = InstanceRevision(nextRevId, nextNum, "换到空闲端口 $freePort", now(), false, nextCfg)
        updateSnap(machineId) { s ->
            s.copy(
                configs = s.configs + (id to InstanceConfigDoc(nextRevId, nextCfg, lastHealthyRevisionId = doc.lastHealthyRevisionId)),
                revisions = s.revisions + (id to (listOf(rev) + s.revisions[id].orEmpty())),
                commands = s.commands + (id to buildPreviewCommand(nextCfg, fw)),
            )
        }
        if (start) onStartInstance(machineId, id)
        return Reply.Ok(updated.toWireItem())
    }

    override suspend fun deleteInstance(machineId: String, id: String, baseRevisionId: String): Reply<Unit> {
        val (m, err) = check(machineId)
        if (err != null) return err
        if (m!!.instances.none { it.id == id }) return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        mutateMachine(machineId) { cur ->
            cur.copy(
                instances = cur.instances.filterNot { it.id == id },
                gpus = cur.gpus.map { g -> g.copy(parts = g.parts?.filterNot { p -> p.instanceId == id }) },
                alerts = cur.alerts.filterNot { it.instanceId == id },
            )
        }
        updateSnap(machineId) { s ->
            s.copy(configs = s.configs - id, revisions = s.revisions - id, commands = s.commands - id)
        }
        syncForwardModels(machineId)
        return Reply.Ok(Unit)
    }

    override suspend fun setAutostartOrder(machineId: String, items: List<AutostartItem>): Reply<List<Wire.Item>> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val byId = m!!.instances.associateBy { it.id }
        val ordered = mutableListOf<Instance>()
        val cfgUpdates = LinkedHashMap<String, InstanceConfigDoc>()
        for (item in items) {
            val inst = byId[item.instance] ?: continue
            val nextInst = inst.copy(autostart = item.autostart)
            ordered += nextInst
            val doc = ensureConfigDoc(machineId, inst)
            cfgUpdates[inst.id] = doc.copy(config = doc.config.copy(autostart = item.autostart, startOrder = item.startOrder))
        }
        val seen = ordered.mapTo(HashSet()) { it.id }
        for (inst in m.instances) {
            if (inst.id !in seen) ordered += inst
        }
        mutateMachine(machineId) { cur -> cur.copy(instances = ordered) }
        updateSnap(machineId) { s -> s.copy(configs = s.configs + cfgUpdates) }
        return Reply.Ok(ordered.map { it.toWireItem() })
    }

    override suspend fun forward(machineId: String): Reply<ForwardInfo> {
        val (m, err) = check(machineId, requireFull = false)
        if (err != null) return err
        val cur = flowOf(machineId).value.forward ?: m!!.forward ?: ForwardInfo(
            enabled = false,
            listen = "100.64.0.10:8200",
            suggestedListen = "100.64.0.10:8200",
            state = "stopped",
            models = buildForwardModels(m!!.instances),
        )
        return Reply.Ok(cur)
    }

    override suspend fun updateForward(machineId: String, patch: ForwardPatch): Reply<ForwardInfo> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val cur = flowOf(machineId).value.forward ?: m!!.forward ?: ForwardInfo(false, "100.64.0.10:8200")
        val enabled = patch.enabled ?: cur.enabled
        val next = cur.copy(
            enabled = enabled,
            listen = patch.listen ?: cur.listen,
            state = if (enabled) "listening" else "stopped",
            outdated = false,
            keyFile = patch.keyFile ?: cur.keyFile,
            tlsCert = patch.tlsCert ?: cur.tlsCert,
            tlsKey = patch.tlsKey ?: cur.tlsKey,
            models = buildForwardModels(m!!.instances),
        )
        mutateMachine(machineId) { it.copy(forward = next) }
        updateSnap(machineId) { it.copy(forward = next) }
        return Reply.Ok(next)
    }

    override suspend fun restartForward(machineId: String): Reply<ForwardInfo> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val cur = flowOf(machineId).value.forward ?: m!!.forward ?: ForwardInfo(false, "100.64.0.10:8200")
        val next = cur.copy(state = if (cur.enabled) "listening" else "stopped", outdated = false)
        mutateMachine(machineId) { it.copy(forward = next) }
        updateSnap(machineId) { it.copy(forward = next) }
        return Reply.Ok(next)
    }

    override suspend fun adoptForward(
        machineId: String,
        instance: String,
        baseRevisionId: String,
        modelIds: List<String>,
    ): Reply<BgTask> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val inst = m!!.instances.find { it.id == instance }
            ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个生产实例。")
        val ids = modelIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct().ifEmpty { listOf(inst.serviceName.ifEmpty { inst.name }) }
        val oldAddress = inst.address
        val freePort = nextFreePort(m)
        val nextAddr = if (oldAddress.startsWith("127.0.0.1:")) oldAddress else "127.0.0.1:$freePort"
        val updatedInst = inst.copy(address = nextAddr, modelIds = ids)
        val curFwd = flowOf(machineId).value.forward ?: m.forward ?: ForwardInfo(true, oldAddress)
        val nextFwd = curFwd.copy(
            enabled = true,
            listen = if (oldAddress.startsWith("127.0.0.1:")) curFwd.listen.ifEmpty { "100.64.0.10:8200" } else oldAddress,
            state = "listening",
            outdated = false,
            models = buildForwardModels(m.instances.map { if (it.id == instance) updatedInst else it }),
        )
        mutateMachine(machineId) { cur ->
            cur.copy(
                instances = cur.instances.map { if (it.id == instance) updatedInst else it },
                forward = nextFwd,
            )
        }
        val t = now()
        val task = BgTask("adopt-${++seq}", "adopt", "统一端口接过 ${inst.name} 的地址", "done", "已切到统一端口并更新内部监听", 0, 0, "", t, t)
        updateSnap(machineId) { s -> s.copy(forward = nextFwd) }
        prependTask(machineId, task)
        return Reply.Ok(task)
    }

    override suspend fun modelDirs(machineId: String): Reply<ModelDirsDoc> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val doc = flowOf(machineId).value.modelDirs ?: ModelDirsDoc(
            listOf(ModelDir("/srv/models/gguf"), ModelDir("/srv/models/hf")),
            "dirs-1",
        )
        return Reply.Ok(doc)
    }

    override suspend fun setModelDirs(machineId: String, dirs: List<ModelDir>, baseRevision: String): Reply<ModelDirsDoc> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val cleaned = dirs.map { ModelDir(it.path.trim()) }.filter { it.path.isNotEmpty() }.distinct()
        val doc = ModelDirsDoc(cleaned, "dirs-${++seq}")
        updateSnap(machineId) { it.copy(modelDirs = doc) }
        return Reply.Ok(doc)
    }

    override suspend fun models(machineId: String): Reply<ModelScan> {
        val (_, err) = check(machineId)
        if (err != null) return err
        return Reply.Ok(flowOf(machineId).value.models ?: ModelScan(emptyList()))
    }

    override suspend fun recommendModel(machineId: String, config: InstanceConfig): Reply<RecommendResult> {
        val (_, err) = check(machineId)
        if (err != null) return err
        return Reply.Ok(sampleRecommendFor(config.modelPath))
    }

    override suspend fun estimateModel(machineId: String, config: InstanceConfig): Reply<EstimateResult> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val rec = sampleRecommendFor(config.modelPath)
        val ctx = config.args.find { it.flag == "--ctx-size" }?.value?.toIntOrNull() ?: 32768
        val tier = rec.tiers.minByOrNull { kotlin.math.abs(it.contextLength - ctx) } ?: rec.tiers.first()
        return Reply.Ok(
            EstimateResult(
                fit = tier.fit,
                usage = tier.usage,
                confidence = tier.confidence,
                warnings = tier.warnings,
                eviction = tier.eviction,
            ),
        )
    }

    override suspend fun strataModels(machineId: String, frameworkVersionId: String): Reply<StrataCatalog> {
        val (_, err) = check(machineId)
        if (err != null) return err
        return Reply.Ok(flowOf(machineId).value.strata ?: sampleStrataCatalog(now()))
    }

    override suspend fun scanStrata(machineId: String, frameworkVersionId: String, path: String): Reply<StrataScan> {
        val (_, err) = check(machineId)
        if (err != null) return err
        return Reply.Ok(StrataScan(emptyList(), emptyList(), emptyList()))
    }

    override suspend fun prepareStrata(machineId: String, request: StrataPreparation): Reply<BgTask> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val task = BgTask(
            id = "prep-${++seq}",
            kind = "prepare",
            title = "准备 Strata · ${request.model}",
            state = "running",
            step = "正在下载并校验权重",
            doneBytes = 128L shl 20,
            totalBytes = 16_800L shl 20,
            createdAt = now(),
        )
        prependTask(machineId, task)
        return Reply.Ok(task)
    }

    override suspend fun frameworks(machineId: String): Reply<List<FrameworkVersion>> {
        val (_, err) = check(machineId, requireFull = false)
        if (err != null) return err
        return Reply.Ok(flowOf(machineId).value.frameworks)
    }

    override suspend fun frameworkDetail(machineId: String, id: String): Reply<FrameworkVersion> {
        val (_, err) = check(machineId, requireFull = false)
        if (err != null) return err
        val fw = flowOf(machineId).value.frameworks.find { it.id == id }
            ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个框架版本。")
        return Reply.Ok(fw)
    }

    override suspend fun registerFramework(machineId: String, candidate: InstalledFramework): Reply<FrameworkVersion> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val fw = FrameworkVersion(
            id = "fw-${++seq}",
            framework = candidate.framework,
            version = candidate.version.ifEmpty { "custom" },
            state = "ready",
            installKind = candidate.installKind.ifEmpty { "local" },
            binaryPath = candidate.binaryPath,
            installRoot = candidate.installRoot.ifEmpty { candidate.binaryPath },
            params = sampleParamCatalog(candidate.framework),
        )
        updateSnap(machineId) { it.copy(frameworks = it.frameworks + fw) }
        return Reply.Ok(fw)
    }

    override suspend fun refreshFramework(machineId: String, id: String, force: Boolean): Reply<FrameworkVersion> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val cur = flowOf(machineId).value.frameworks.find { it.id == id }
            ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个框架版本。")
        val updated = cur.copy(state = "ready", problem = "", params = cur.params.ifEmpty { sampleParamCatalog(cur.framework) })
        updateSnap(machineId) { s -> s.copy(frameworks = s.frameworks.map { if (it.id == id) updated else it }) }
        return Reply.Ok(updated)
    }

    override suspend fun deleteFramework(machineId: String, id: String): Reply<Unit> {
        val (_, err) = check(machineId)
        if (err != null) return err
        updateSnap(machineId) { s -> s.copy(frameworks = s.frameworks.filterNot { it.id == id }) }
        return Reply.Ok(Unit)
    }

    override suspend fun installedFrameworks(machineId: String, framework: String): Reply<FrameworkScan> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val scan = flowOf(machineId).value.installed ?: FrameworkScan(emptyList(), false)
        val filtered = if (framework.isBlank()) scan.candidates else scan.candidates.filter { it.framework.equals(framework, ignoreCase = true) }
        return Reply.Ok(scan.copy(candidates = filtered))
    }

    override suspend fun frameworkReleases(machineId: String, framework: String, refresh: Boolean): Reply<FrameworkReleases> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val rel = sampleReleasesFor(framework, now())
        updateSnap(machineId) { it.copy(releases = rel) }
        return Reply.Ok(rel)
    }

    override suspend fun frameworkDir(machineId: String): Reply<FrameworkDirDoc> {
        val (_, err) = check(machineId)
        if (err != null) return err
        return Reply.Ok(flowOf(machineId).value.frameworkDir ?: FrameworkDirDoc("/var/lib/llmon/frameworks", "/var/lib/llmon/frameworks"))
    }

    override suspend fun setFrameworkDir(machineId: String, dir: String): Reply<FrameworkDirDoc> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val cur = flowOf(machineId).value.frameworkDir ?: FrameworkDirDoc("/var/lib/llmon/frameworks", "/var/lib/llmon/frameworks")
        val next = cur.copy(dir = dir.trim().ifEmpty { cur.defaultDir })
        updateSnap(machineId) { it.copy(frameworkDir = next) }
        return Reply.Ok(next)
    }

    override suspend fun downloadFramework(
        machineId: String,
        framework: String,
        tag: String,
        assetId: Long?,
        indexPreset: String?,
    ): Reply<BgTask> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val task = BgTask(
            id = "dl-${++seq}",
            kind = "download",
            title = "下载 $framework $tag",
            state = "running",
            step = "正在下载并校验安装包",
            doneBytes = 16L shl 20,
            totalBytes = 68L shl 20,
            createdAt = now(),
        )
        prependTask(machineId, task)
        return Reply.Ok(task)
    }

    override suspend fun takeoverServices(machineId: String): Reply<List<TakeoverService>> {
        val (_, err) = check(machineId)
        if (err != null) return err
        return Reply.Ok(flowOf(machineId).value.services)
    }

    override suspend fun previewTakeover(machineId: String, unitName: String): Reply<TakeoverPreview> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val svc = flowOf(machineId).value.services.find { it.unitName == unitName }
            ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到待接管的服务。")
        val previewId = "prev-${++seq}"
        val slug = unitName.removeSuffix(".service")
        val host = svc.listen.substringBeforeLast(':', "100.64.0.10")
        val port = svc.listen.substringAfterLast(':', "8090").toIntOrNull() ?: 8090
        val preview = TakeoverPreview(
            previewId = previewId,
            expiresAt = now() + 300_000L,
            config = InstanceConfig(
                name = slug,
                frameworkVersionId = "fw-llama",
                modelPath = svc.models.firstOrNull() ?: "/srv/models/gguf/Qwen3-8B-Instruct-Q4_K_M.gguf",
                listenHost = host,
                listenPort = port,
                autostart = true,
            ),
            differences = listOf(
                TakeoverPreview.Difference("--metrics", "自动开启（用于监控吞吐与排队）", "未开启", "unit"),
                TakeoverPreview.Difference("RestartSec", "15s", "5s", "unit"),
            ),
            blockers = emptyList(),
            ignored = emptyList(),
        )
        previews[previewId] = unitName to preview
        updateSnap(machineId) { it.copy(takeover = preview) }
        return Reply.Ok(preview)
    }

    override suspend fun switchTakeover(
        machineId: String,
        previewId: String,
        acceptDifferences: Boolean,
        healthTimeoutSec: Int,
    ): Reply<BgTask> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val (unitName, preview) = previews.remove(previewId)
            ?: return Reply.Err(Failure.Http(404, "not_found"), "接管预览已过期，请重新检查。")
        val t = now()
        val slug = preview.config.name
        if (m!!.instances.none { it.id == slug }) {
            val inst = Instance(
                id = slug,
                name = slug,
                serviceName = slug,
                state = RunState.RUNNING,
                framework = "llama.cpp b13302",
                model = preview.config.modelPath.substringAfterLast('/'),
                address = "${preview.config.listenHost}:${preview.config.listenPort}",
                modelIds = listOf(slug),
                revision = 1,
                revisionId = "rev-1",
                generation = 0.0,
                vramBytes = 6L shl 30,
                since = t,
                autostart = true,
                color = (m.instances.size % 12) + 1,
                series = List(90) { 0.0 },
            )
            mutateMachine(machineId) { cur -> cur.copy(instances = cur.instances + inst) }
        }
        val task = BgTask("takeover-${++seq}", "takeover", "接管 $unitName", "done", "已完成切换并健康就绪", 0, 0, "", t, t)
        updateSnap(machineId) { s ->
            s.copy(
                services = s.services.filterNot { it.unitName == unitName },
                takeover = null,
            )
        }
        prependTask(machineId, task)
        syncForwardModels(machineId)
        return Reply.Ok(task)
    }

    override suspend fun restoreTakeover(machineId: String, taskId: String): Reply<BgTask> {
        val (_, err) = check(machineId)
        if (err != null) return err
        val t = now()
        val task = BgTask("restore-${++seq}", "restore", "恢复原服务", "done", "已切回原 systemd 服务", 0, 0, "", t, t)
        prependTask(machineId, task)
        return Reply.Ok(task)
    }

    override suspend fun tasks(machineId: String): Reply<List<BgTask>> {
        val (m, err) = check(machineId, requireFull = false)
        if (err != null) return err
        val list = flowOf(machineId).value.tasks.ifEmpty { m!!.tasks }
        return Reply.Ok(list)
    }

    override suspend fun task(machineId: String, id: String): Reply<BgTask> {
        val (m, err) = check(machineId, requireFull = false)
        if (err != null) return err
        val found = flowOf(machineId).value.tasks.find { it.id == id }
            ?: m!!.tasks.find { it.id == id }
            ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个后台任务。")
        return Reply.Ok(found)
    }

    override suspend fun cancelTask(machineId: String, id: String): Reply<BgTask> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val current = flowOf(machineId).value.tasks.ifEmpty { m!!.tasks }
        val target = current.find { it.id == id }
            ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个后台任务。")
        val updated = target.copy(state = "cancelled", step = "已取消", finishedAt = now())
        val nextList = current.map { if (it.id == id) updated else it }
        mutateMachine(machineId) { it.copy(tasks = nextList) }
        updateSnap(machineId) { it.copy(tasks = nextList) }
        return Reply.Ok(updated)
    }

    override suspend fun retryTask(machineId: String, id: String): Reply<BgTask> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val current = flowOf(machineId).value.tasks.ifEmpty { m!!.tasks }
        val target = current.find { it.id == id }
            ?: return Reply.Err(Failure.Http(404, "not_found"), "找不到这个后台任务。")
        val updated = target.copy(state = "running", step = "正在重试", error = "", finishedAt = 0L)
        val nextList = current.map { if (it.id == id) updated else it }
        mutateMachine(machineId) { it.copy(tasks = nextList) }
        updateSnap(machineId) { it.copy(tasks = nextList) }
        return Reply.Ok(updated)
    }

    override suspend fun host(machineId: String): Reply<HostInfo> {
        val (m, err) = check(machineId, requireFull = false)
        if (err != null) return err
        val info = flowOf(machineId).value.host ?: HostInfo(
            cpuModel = "AMD Ryzen 9 7950X",
            cpuThreads = 32,
            memoryBytes = m!!.memoryTotalBytes,
            gpus = m.gpus.map { HostInfo.Card(it.index, it.name, "570.124", it.totalBytes, it.usedBytes) },
        )
        return Reply.Ok(info)
    }

    override suspend fun reprobeHost(machineId: String): Reply<HostInfo> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val cur = flowOf(machineId).value.host
        val refreshed = HostInfo(
            cpuModel = cur?.cpuModel ?: "AMD Ryzen 9 7950X",
            cpuThreads = cur?.cpuThreads ?: 32,
            memoryBytes = m!!.memoryTotalBytes ?: cur?.memoryBytes,
            gpus = m.gpus.map { HostInfo.Card(it.index, it.name, "570.124", it.totalBytes, it.usedBytes) },
        )
        updateSnap(machineId) { it.copy(host = refreshed) }
        return Reply.Ok(refreshed)
    }

    override suspend fun gpuSettings(machineId: String): Reply<List<GpuPref>> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val list = flowOf(machineId).value.gpuSettings.ifEmpty {
            m!!.gpus.map { GpuPref(it.id, it.monitored, it.note, "all") }
        }
        return Reply.Ok(list)
    }

    override suspend fun updateGpuSetting(
        machineId: String,
        id: String,
        monitored: Boolean?,
        note: String?,
        processFilter: String?,
    ): Reply<List<GpuPref>> {
        val (m, err) = check(machineId)
        if (err != null) return err
        val base = flowOf(machineId).value.gpuSettings.ifEmpty {
            m!!.gpus.map { GpuPref(it.id, it.monitored, it.note, "all") }
        }
        val next = base.map { pref ->
            if (pref.id != id) pref else pref.copy(
                monitored = monitored ?: pref.monitored,
                note = note ?: pref.note,
                processFilter = processFilter ?: pref.processFilter,
            )
        }
        val target = next.find { it.id == id }
        if (target != null) {
            mutateMachine(machineId) { cur ->
                cur.copy(gpus = cur.gpus.map { g ->
                    if (g.id != id) g else g.copy(monitored = target.monitored, note = target.note)
                })
            }
        }
        updateSnap(machineId) { it.copy(gpuSettings = next) }
        return Reply.Ok(next)
    }
}
