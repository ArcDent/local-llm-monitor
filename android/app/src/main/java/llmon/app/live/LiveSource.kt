package llmon.app.live

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import llmon.app.core.*
import llmon.app.data.*
import llmon.app.net.*
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import llmon.app.update.Updater
import llmon.app.watch.Target

private class UndoPoint(val id: String?, val restore: (Snapshot) -> Snapshot)

class LiveSource(
    internal val store: Store, internal val vault: Vault, internal val router: Router,
    internal val network: StateFlow<NetworkState>, internal val scope: CoroutineScope,
    private val check: suspend () -> List<Checked>, private val updater: Updater? = null,
    appVersion: String = "", private val noticesAllowed: () -> Boolean = { true },
    private val open: (Action) -> Unit = {}, internal val now: () -> Long = System::currentTimeMillis,
    internal val elapsed: () -> Long = { System.nanoTime() / 1_000_000 },
) : Source {
    private val changes = MutableStateFlow(AppState(appVersion = appVersion))
    override val state = changes.asStateFlow()
    internal val readers = mutableMapOf<String, Readings>()
    override val ops = LiveOpsGateway(OpsController(this))
    private val current get() = readers[saved.current]
    internal var saved = Snapshot()
        private set
    internal var visible: CoroutineScope? = null
        private set
    private val loaded = CompletableDeferred<Unit>()
    private val binding = BindingFlow(this)
    private val edits = Mutex()
    private val undos = ArrayDeque<UndoPoint>()
    private var sequence = 0L
    private var place = Place()
    private var offered = ""
    private var seen = emptySet<String>()
    private val operating get() = readers.values.any { it.controls.busy }
    val busy get() = operating || state.value.snack?.undo == true

    init {
        scope.launch {
            var opsJob: Job? = null
            store.data.collect { next ->
                val before = saved
                saved = next
                for (id in readers.keys - next.machines.map { it.id }.toSet()) {
                    readers.remove(id)?.stop()
                    ops.clear(id, remove = true)
                    router.reset(id)
                    undos.removeAll { it.id == id }
                }
                // 后台检查会清掉已经恢复的，下次画面更新时按存下来的重新判断。
                seen = emptySet()
                sync(before.prefs.hotAt != next.prefs.hotAt)
                if (before.current != next.current) {
                    opsJob?.cancel()
                    opsJob = next.current?.let { id ->
                        launch { ops.state(id).collect { changes.value = changes.value.copy(ops = it) } }
                    }
                }
                loaded.complete(Unit)
            }
        }
        if (updater != null) scope.launch { loaded.await(); updater.state.collect { render() } }
    }

    private fun sync(prefsChanged: Boolean = false) {
        for (m in saved.machines) readers.getOrPut(m.id) { Readings(this, m) }.sync(m, saved.current == m.id, prefsChanged)
        render()
    }

    internal fun render() {
        val page = binding.page ?: if (saved.machines.isEmpty()) Binding(BindStep.HOME) else null
        current?.showDetail(place.detail.takeIf { page == null && visible != null })
        val update = updater?.state?.value ?: Update()
        var next = changes.value.copy(machines = saved.machines.mapNotNull { readers[it.id]?.machine },
            current = saved.machines.indexOfFirst { it.id == saved.current }.coerceAtLeast(0), prefs = saved.prefs,
            // 切换推理机器时，同一帧就要换掉上一台的管理数据。
            ops = current?.let { ops.state(it.id).value } ?: OpsSnapshot(),
            network = network.value.network, binding = page, update = update)
        next = current?.controls?.show(next) ?: next.copy(ask = null, checking = emptySet(), doing = emptyMap(), notes = emptyMap())
        if (update.step != UpdateStep.READY) offered = ""
        if (visible != null && page == null) {
            if (place == Place() && current?.fresh == true) next.machine?.let(::markSeen)
            if (place != Place(Tab.SET) && !busy && next.snack == null && update.step == UpdateStep.READY && offered != update.version) {
                offered = update.version
                next = next.copy(snack = Snack(++sequence, "$offered 已下载", action = "安装", send = Action.Install))
            }
        }
        changes.value = next
    }

    private fun markSeen(machine: Machine) {
        val ids = machine.alerts.map { it.id }.toSet()
        if (ids == seen) return
        seen = ids
        if (saved.memory.machines[machine.id]?.seen.orEmpty().containsAll(ids)) return
        scope.launch { store.edit { s ->
            if (s.machines.none { it.id == machine.id }) s else s.copy(memory = Watch.seen(s.memory, machine.id, ids))
        } }
    }

    internal fun snack(text: String, undo: Boolean = false) {
        changes.value = changes.value.copy(snack = Snack(++sequence, text, undo))
    }

    fun showing(next: Place) {
        if (place == Place(Tab.SET) && next != place) updater?.leave()
        if (next.copy(machinesMenu = false) != place.copy(machinesMenu = false)) current?.controls?.leave()
        place = next
        render()
    }

    override suspend fun live(): Unit = coroutineScope {
        loaded.await()
        visible = this
        changes.value = changes.value.copy(noticesAllowed = noticesAllowed())
        updater?.updatedTo()?.let { snack("已更新到 $it") }
        updater?.back()
        updater?.check(false)
        if (binding.page?.busy == true) binding.retry()
        try {
            network.collect { sync() }
        } finally {
            visible = null
            readers.values.forEach { it.stop() }
        }
    }

    suspend fun navigate(target: Target): Nav {
        loaded.await()
        val id = target.machineId
        binding.reset()
        current?.controls?.cancelAsk()
        if (id !in readers) return Nav()
        select(id)
        // 等太久就不再跳转，那时用户可能已经在看别的。
        val s = withTimeoutOrNull(10_000) {
            state.first { st -> st.machines.none { it.id == id } ||
                st.machine?.id == id && (target.instanceId == null || !st.machine!!.loading) }
        }
        val m = s?.machine?.takeIf { it.id == id } ?: return Nav()
        val detail = target.instanceId?.takeIf { instance -> m.instances.any { it.id == instance } }
        return Nav(if (target.gpu) Place(Tab.GPU) else Place(detail = detail))
    }

    private suspend fun select(id: String) {
        store.edit { s -> if (s.machines.any { it.id == id }) s.copy(current = id) else s }
    }

    internal suspend fun bound(id: String, update: Boolean) {
        state.first { it.machine?.id == id }
        undos.removeAll { it.id == id }
        if (update) snack("已更新绑定")
    }

    fun setMetrics(metrics: List<MetricId> = DEFAULT_METRICS) = scope.launch {
        store.edit { it.copy(prefs = it.prefs.copy(metrics = metrics.distinct())) }
    }

    fun setMetricRange(range: MetricRange = MetricRange.M15) = scope.launch {
        store.edit { it.copy(prefs = it.prefs.copy(metricRange = range)) }
    }

    private fun settings(action: Action) = scope.launch {
        edits.withLock {
            if (action == Action.Undo) {
                val last = undos.removeLastOrNull() ?: return@withLock
                store.edit(last.restore)
                send(Action.DismissSnack)
                return@withLock
            }
            var point: UndoPoint? = null
            var said = ""
            store.edit { s ->
                val p = s.prefs
                when (action) {
                    is Action.Mute -> {
                        val kind = action.kind
                        fun Prefs.mute(on: Boolean) = copy(muted = if (on) muted + kind else muted - kind)
                        point = UndoPoint(null) { it.copy(prefs = it.prefs.mute(kind in p.muted)) }
                        said = if (action.muted) "已关闭提醒" else "已开启提醒"
                        s.copy(prefs = p.mute(action.muted))
                    }
                    is Action.HotAt -> {
                        point = UndoPoint(null) { it.copy(prefs = it.prefs.copy(hotAt = p.hotAt)) }
                        said = "提醒温度已改为 ${action.celsius}°C"
                        s.copy(prefs = p.copy(hotAt = action.celsius))
                    }
                    is Action.ChangeLook -> s.copy(prefs = p.copy(look = action.look))
                    is Action.SaveAddresses -> {
                        val id = action.machineId
                        val old = s.machines.find { it.id == id }?.addresses ?: return@edit s
                        val urls = action.urls.map { (Address.parse(it) as? Parsed.Ok)?.address ?: return@edit s }
                        val next = s.changeAddresses(id, urls)
                        if (next == s) return@edit s
                        point = UndoPoint(id) { snapshot -> snapshot.update(id) { it.copy(addresses = old) } }
                        said = action.said
                        next
                    }
                    is Action.Unbind -> { said = "已解除绑定"; s.unbind(action.machineId) }
                    else -> s
                }
            }
            point?.let { undos.addLast(it) }
            if (said.isNotEmpty()) snack(said, point != null)
        }
    }

    private fun checkNow() = scope.launch {
        val before = state.value.machines.associate { m -> m.id to m.alerts.map { it.id }.toSet() }
        val results = check()
        for (result in results) {
            val known = before[result.machineId].orEmpty()
            if (result.alerts?.alerts.orEmpty().any { it.id !in known } || result.gpus.any {
                it.hotId !in known && (it.temperature ?: return@any false) >= saved.prefs.hotAt
            }) return@launch
        }
        snack(if (results.any { it.trouble != Trouble.NONE }) "检查过了，还是连不上" else "检查过了，没有新问题")
    }

    override fun send(action: Action) {
        val controls = current?.controls
        when (action) {
            is Action.ShowMachine -> saved.machines.getOrNull(action.index)?.let { scope.launch { select(it.id) } }
            Action.Retry -> if (binding.page != null) binding.retry() else current?.retry()
            Action.CheckNow -> checkNow()
            is Action.DismissPast -> current?.id?.let { id -> scope.launch {
                store.edit { s -> s.update(id) { it.copy(dismissed = it.dismissed + action.id) } }
            } }
            is Action.Request -> controls?.request(action.instanceId, action.op)
            is Action.Confirm -> controls?.confirm(action.ask)
            Action.CancelAsk -> controls?.cancelAsk()
            is Action.Reread -> controls?.reread(action.instanceId)
            is Action.Mute, is Action.HotAt, is Action.ChangeLook, is Action.SaveAddresses, is Action.Unbind, Action.Undo -> settings(action)
            is Action.SetMetrics -> setMetrics(action.metrics)
            is Action.SetMetricRange -> setMetricRange(action.range)
            is Action.ShowSnack -> snack(action.text)
            is Action.StartBinding -> {
                controls?.cancelAsk()
                updater?.leave()
                binding.reset(Binding(action.step, action.rekey))
            }
            is Action.BindTo -> binding.reset(Binding(action.step, binding.page?.rekey))
            is Action.Scanned -> binding.scan(action.text)
            is Action.Connect -> binding.connect(action.url, action.key.trim())
            Action.SaveBinding -> binding.save()
            Action.LeaveBinding -> binding.reset()
            is Action.Notices -> {
                changes.value = changes.value.copy(noticesAllowed = noticesAllowed())
                binding.reset()
            }
            Action.CheckUpdate -> updater?.check(true)
            Action.Download -> updater?.download()
            Action.CancelDownload -> updater?.cancel()
            Action.Install -> if (operating) snack("等启停有了结果再安装") else {
                if (state.value.snack?.send == Action.Install) send(Action.DismissSnack)
                updater?.install()
            }
            Action.UpdateSeen -> updater?.seen()
            is Action.OpenSystemSettings, Action.OpenReleasePage -> open(action)
            Action.DismissSnack -> { changes.value = changes.value.copy(snack = null); render() }
        }
    }
}

class LiveOpsGateway internal constructor(private val controller: OpsController) : OpsGateway {
    override fun state(machineId: String) = controller.state(machineId)
    internal fun clear(id: String, remove: Boolean = false) = controller.clear(id, remove)
    internal suspend fun readForward(machineId: String, silent: Boolean) = controller.readForward(machineId, silent)
    internal suspend fun readTasks(machineId: String, silent: Boolean) = controller.readTasks(machineId, silent)

    override suspend fun instanceConfig(machineId: String, id: String) = controller.instanceConfig(machineId, id)
    override suspend fun instanceCommand(machineId: String, id: String) = controller.instanceCommand(machineId, id)
    override suspend fun instanceLogs(machineId: String, id: String, lines: Int) = controller.instanceLogs(machineId, id, lines)
    override suspend fun instanceRevisions(machineId: String, id: String) = controller.instanceRevisions(machineId, id)
    override suspend fun previewInstance(machineId: String, config: InstanceConfig) = controller.previewInstance(machineId, config)
    override suspend fun createInstance(machineId: String, config: InstanceConfig, modelIds: List<String>,
                                        summary: String, ignoreResourceWarning: Boolean) =
        controller.createInstance(machineId, config, modelIds, summary, ignoreResourceWarning)
    override suspend fun patchInstanceConfig(machineId: String, id: String, doc: InstanceConfigDoc,
                                             summary: String, overwriteManualEdit: Boolean) =
        controller.patchInstanceConfig(machineId, id, doc, summary, overwriteManualEdit)
    override suspend fun setDisplayName(machineId: String, id: String, displayName: String) =
        controller.setDisplayName(machineId, id, displayName)
    override suspend fun setModelIds(machineId: String, id: String, modelIds: List<String>,
                                     baseModelIds: List<String>, move: Map<String, String>) =
        controller.setModelIds(machineId, id, modelIds, baseModelIds, move)
    override suspend fun rollbackInstance(machineId: String, id: String, baseRevisionId: String,
                                          revisionId: String, lastHealthy: Boolean, overwriteManualEdit: Boolean) =
        controller.rollbackInstance(machineId, id, baseRevisionId, revisionId, lastHealthy, overwriteManualEdit)
    override suspend fun changePort(machineId: String, id: String, start: Boolean) = controller.changePort(machineId, id, start)
    override suspend fun deleteInstance(machineId: String, id: String, baseRevisionId: String) =
        controller.deleteInstance(machineId, id, baseRevisionId)
    override suspend fun setAutostartOrder(machineId: String, items: List<AutostartItem>) =
        controller.setAutostartOrder(machineId, items)

    override suspend fun forward(machineId: String) = controller.forward(machineId)
    override suspend fun updateForward(machineId: String, patch: ForwardPatch) = controller.updateForward(machineId, patch)
    override suspend fun restartForward(machineId: String) = controller.restartForward(machineId)
    override suspend fun adoptForward(machineId: String, instance: String, baseRevisionId: String, modelIds: List<String>) =
        controller.adoptForward(machineId, instance, baseRevisionId, modelIds)

    override suspend fun modelDirs(machineId: String) = controller.modelDirs(machineId)
    override suspend fun setModelDirs(machineId: String, dirs: List<ModelDir>, baseRevision: String) =
        controller.setModelDirs(machineId, dirs, baseRevision)
    override suspend fun models(machineId: String) = controller.models(machineId)
    override suspend fun recommendModel(machineId: String, config: InstanceConfig) = controller.recommendModel(machineId, config)
    override suspend fun estimateModel(machineId: String, config: InstanceConfig) = controller.estimateModel(machineId, config)
    override suspend fun strataModels(machineId: String, frameworkVersionId: String) =
        controller.strataModels(machineId, frameworkVersionId)
    override suspend fun scanStrata(machineId: String, frameworkVersionId: String, path: String) =
        controller.scanStrata(machineId, frameworkVersionId, path)
    override suspend fun prepareStrata(machineId: String, request: StrataPreparation) = controller.prepareStrata(machineId, request)

    override suspend fun frameworks(machineId: String) = controller.frameworks(machineId)
    override suspend fun frameworkDetail(machineId: String, id: String) = controller.frameworkDetail(machineId, id)
    override suspend fun registerFramework(machineId: String, candidate: InstalledFramework) =
        controller.registerFramework(machineId, candidate)
    override suspend fun refreshFramework(machineId: String, id: String, force: Boolean) =
        controller.refreshFramework(machineId, id, force)
    override suspend fun deleteFramework(machineId: String, id: String) = controller.deleteFramework(machineId, id)
    override suspend fun installedFrameworks(machineId: String, framework: String) =
        controller.installedFrameworks(machineId, framework)
    override suspend fun frameworkReleases(machineId: String, framework: String, refresh: Boolean) =
        controller.frameworkReleases(machineId, framework, refresh)
    override suspend fun frameworkDir(machineId: String) = controller.frameworkDir(machineId)
    override suspend fun setFrameworkDir(machineId: String, dir: String) = controller.setFrameworkDir(machineId, dir)
    override suspend fun downloadFramework(machineId: String, framework: String, tag: String, assetId: Long?, indexPreset: String?) =
        controller.downloadFramework(machineId, framework, tag, assetId, indexPreset)

    override suspend fun takeoverServices(machineId: String) = controller.takeoverServices(machineId)
    override suspend fun previewTakeover(machineId: String, unitName: String) = controller.previewTakeover(machineId, unitName)
    override suspend fun switchTakeover(machineId: String, previewId: String, acceptDifferences: Boolean, healthTimeoutSec: Int) =
        controller.switchTakeover(machineId, previewId, acceptDifferences, healthTimeoutSec)
    override suspend fun restoreTakeover(machineId: String, taskId: String) = controller.restoreTakeover(machineId, taskId)

    override suspend fun tasks(machineId: String) = controller.tasks(machineId)
    override suspend fun task(machineId: String, id: String) = controller.task(machineId, id)
    override suspend fun cancelTask(machineId: String, id: String) = controller.cancelTask(machineId, id)
    override suspend fun retryTask(machineId: String, id: String) = controller.retryTask(machineId, id)

    override suspend fun host(machineId: String) = controller.host(machineId)
    override suspend fun reprobeHost(machineId: String) = controller.reprobeHost(machineId)
    override suspend fun gpuSettings(machineId: String) = controller.gpuSettings(machineId)
    override suspend fun updateGpuSetting(machineId: String, id: String, monitored: Boolean?, note: String?, processFilter: String?) =
        controller.updateGpuSetting(machineId, id, monitored, note, processFilter)
}
