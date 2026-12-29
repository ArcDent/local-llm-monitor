package llmon.app.live

import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import llmon.app.core.*
import llmon.app.data.*
import llmon.app.net.*

private val emptyAlerts = Wire.Alerts(0, false, emptyList(), emptyList())
private val Trouble.terminal get() = this == Trouble.KEY || this == Trouble.DOMAIN || this == Trouble.OLD
internal val Reply.Err.limited get() = failure is Failure.Http && (failure.status == 429 || failure.status == 503)

internal val Reply.Err.waitMs get() = retryAfterMs.takeIf { it > 0L } ?: 5_000L

internal class Readings(val app: LiveSource, private var saved: SavedMachine) {
    val controls = Controls(this)
    val id = saved.id
    private var route: Route? = null
    private var pickWaiter: CompletableDeferred<Unit>? = null
    private var net = app.network.value
    private var current = false
    private var job: Job? = null
    private var expiry: Job? = null
    private var trouble = Trouble.NONE
    private var retryAt = 0L
    private var lastRead: Long? = null
    private var connected = false
    private var refreshing = false
    private val reads = Mutex()
    private var lastTick = 0L
    private var items = emptyList<Wire.Item>()
    private var alerts = emptyAlerts
    private var latest: Wire.Latest? = null
    private var range = emptyList<Wire.Series>()
    private var rangeSequence = 0L
    private var liveSequence = 0L
    private var window = app.historyRange
    private var extras: Job? = null
    private var activeTasks: Job? = null
    private var past = emptyMap<String, List<Double?>>()
    private class Diagnosis(val batch: String, var problem: Wire.Problem? = null, var log: List<String>? = null)
    private val failures = mutableMapOf<String, Diagnosis>()
    private var detail: String? = null
    private var detailJob: Job? = null
    private var colors = saved.colors.mapValues { InstanceColor(it.value) }
    private var addresses = saved.addresses.map { (Address.parse(it.url) as Parsed.Ok).address }
    var machine = Machine(id, saved.name, saved.scope, saved.version, loading = true, route = -1)
        private set
    val keyName get() = route?.info?.keyName
    val credential get() = saved.ciphertext.value
    /** 这次打开看板以后读到过，画面上不是上次留下的。 */
    var fresh = false
        private set
    private val connection get() = route?.api?.takeIf { app.visible != null && net == app.network.value && !trouble.terminal }
    val api get() = connection?.takeIf { app.elapsed() >= retryAt }

    suspend fun awaitApi(): MachineApi? {
        if (route == null && !trouble.terminal && trouble != Trouble.AWAY && app.visible != null) {
            val waiter = pickWaiter ?: CompletableDeferred<Unit>().also { pickWaiter = it }
            withTimeoutOrNull(5_000) { waiter.await() }
        }
        return api
    }

    private fun finishPick() {
        val waiter = pickWaiter
        pickWaiter = null
        waiter?.complete(Unit)
    }

    private fun views() = addresses.mapIndexed { i, a ->
        AddressView(a.url, a.via, if (saved.addresses[i].connected) AddressState.OK else AddressState.NEVER)
    }

    private fun clearOps(scope: Scope) {
        app.ops.clear(id)
        machine = machine.copy(scope = scope, forward = null, tasks = emptyList(), gpus = machine.gpus.map { it.copy(note = "") })
    }

    suspend fun refreshScope(client: MachineApi) {
        val link = route?.takeIf { it.api === client } ?: return
        val info = (client.info() as? Reply.Ok)?.value ?: return
        if (route !== link || info.scope >= machine.scope) return
        clearOps(info.scope)
        app.render()
        edit { it.copy(scope = info.scope) }.join()
    }

    fun sync(next: SavedMachine, selected: Boolean, prefsChanged: Boolean) {
        val keyChanged = next.ciphertext.value != saved.ciphertext.value ||
            (next.scope != saved.scope && next.scope != machine.scope)
        val changed = keyChanged || next.addresses.map { it.url } != addresses.map { it.url }
        val switched = current != selected
        val rangeChanged = window != app.historyRange
        if (rangeChanged) {
            window = app.historyRange
            invalidateRange()
            if (selected && app.visible != null && app.network.value.network != Network.NONE)
                machine = machine.copy(pendingRange = window, historyError = "")
        }
        if (keyChanged) clearOps(next.scope)
        val network = net != app.network.value
        saved = next
        current = selected
        net = app.network.value
        if (changed || network) {
            disconnect()
            // 域名没登记只说明那个地址不能用，换了网络可能有别的地址。
            trouble = Trouble.NONE
        }
        if (changed) {
            addresses = next.addresses.map { (Address.parse(it.url) as Parsed.Ok).address }
            machine = machine.copy(name = next.name, scope = next.scope, version = next.version, route = -1)
            controls.cancelAsk()
        }
        if (machine.addresses.isEmpty() || changed || network) machine = machine.copy(addresses = views())
        machine = machine.copy(checkedAt = next.checkedAt ?: next.connectedAt ?: 0,
            past = machine.past.filterNot { it.id in next.dismissed })
        if (prefsChanged || rangeChanged) compose()
        if (switched) {
            if (!current) {
                stopExtras()
                showDetail(null)
            }
            if (!current) controls.cancelAsk() else if (trouble.terminal) fail(trouble)
            expiry?.cancel()
            // 第一次切到这台，先写正在连接，等这次连接的结果。
            if (current && lastRead == null && !trouble.terminal) machine = machine.copy(trouble = Trouble.NONE)
            fresh = false
        }
        if (app.visible != null && (job == null || changed || switched || network || current && rangeChanged)) {
            // 切回来或回到前台，都重新给 10 秒去读，不能一上来就说数据过期。
            if (current && lastRead != null && (switched || job == null)) {
                lastTick = app.elapsed()
                armExpiry()
            }
            restart()
        }
    }

    private fun restart() {
        job?.cancel()
        job = app.visible?.launch { poll() }
    }

    fun retry() {
        if (route == null || net != app.network.value || machine.staleSince != null) app.snack("正在重新连接")
        trouble = Trouble.NONE
        refreshing = true
        restart()
    }

    private fun invalidateRange() {
        rangeSequence++
        machine = machine.copy(pendingRange = null)
    }

    private fun stopExtras() {
        invalidateRange()
        extras?.cancel()
        activeTasks?.cancel()
    }

    private fun disconnect() {
        stopExtras()
        detailJob?.cancel()
        route?.api?.close()
        route = null
        finishPick()
    }

    fun stop() {
        stopExtras()
        showDetail(null)
        job?.cancel()
        job = null
        expiry?.cancel()
        // 关掉空闲连接，同一网络回到前台仍用原先选中的地址。
        if (id in app.readers && route != null) route?.api?.close() else disconnect()
        if (connected) saveTime()
        connected = false
        fresh = false
    }

    private fun edit(change: (SavedMachine) -> SavedMachine): Job {
        val key = saved.ciphertext
        return app.scope.launch { app.store.edit { s -> s.update(id) { if (it.ciphertext.value == key.value) change(it) else it } } }
    }

    private fun saveTime() {
        val at = lastRead
        edit { it.copy(connectedAt = at) }
    }

    private fun armExpiry() {
        expiry?.cancel()
        if (!trouble.terminal) machine = machine.copy(staleSince = null, trouble = Trouble.NONE)
        val until = lastTick + 10_000
        expiry = app.visible?.launch {
            delay(until - app.elapsed())
            invalidateRange()
            machine = machine.copy(staleSince = lastRead, trouble = trouble)
            app.render()
        }
    }

    fun fail(reason: Trouble) {
        trouble = reason
        if (reason.terminal) {
            machine = machine.copy(addresses = machine.addresses.mapIndexed { i, a ->
                if (i == machine.route) a.copy(state = AddressState.FAILED, reason = reason.addressReason()) else a
            })
            job?.cancel()
            disconnect()
        }
        if (current && (lastRead == null || machine.staleSince != null || reason.terminal)) {
            machine = machine.copy(loading = false, trouble = reason, staleSince = lastRead ?: saved.connectedAt, route = -1)
        } else if (!current) {
            // 没选中的机器还没读过数据，loading 不能改，只记下原因给设置里的列表看。
            machine = machine.copy(trouble = reason)
        }
        if (refreshing) app.snack("还是连不上")
        refreshing = false
        app.render()
    }

    private fun pause(error: Reply.Err) {
        retryAt = maxOf(retryAt, app.elapsed() + error.waitMs)
    }

    private suspend fun pick(): Boolean {
        if (addresses.none { it.reachable(net.networks) }) {
            machine = machine.copy(route = -1, addresses = addresses.map {
                AddressView(it.url, it.via, AddressState.FAILED, "当前网络到不了")
            })
            fail(Trouble.AWAY)
            return false
        }
        val binding = saved
        val key = withContext(Dispatchers.IO) { binding.unlock(app.vault).secret }
        if (key == null) {
            fail(Trouble.KEY)
            return false
        }
        val result = app.router.pick(addresses, key, net, id, saved.fingerprint)
        val picked = result.route
        val seen = views()
        machine = machine.copy(route = addresses.indexOf(picked?.address), addresses = result.attempts.mapIndexed { i, a ->
            if (a.state == AddressState.NEVER && a.reason == null || a.reason?.limited == true) seen[i] else a.view()
        })
        if (picked != null && machine.scope != picked.info.scope) clearOps(picked.info.scope)
        route = picked
        if (picked == null) {
            if (result.failure?.limited == true) pause(result.failure) else fail(result.trouble)
            return false
        }
        if (result.newFingerprint != null || saved.addresses.none { it.url == picked.address.url && it.connected }) edit { m ->
            m.copy(fingerprint = result.newFingerprint ?: m.fingerprint, addresses = m.addresses.map {
                if (it.url == picked.address.url) it.copy(connected = true) else it
            })
        }
        return true
    }

    private suspend fun poll() {
        var nextRead = 0L
        var nextAlerts = 0L
        var nextRange = 0L
        // 蜂窝网络先完成看板首屏，下一轮再读管理摘要。
        var nextOps = if (net.network == Network.CELLULAR) app.elapsed() + 5_000 else 0L
        var retried = false
        while (currentCoroutineContext().isActive && !trouble.terminal) {
            val due = when {
                current -> minOf(nextRead, nextAlerts, nextRange)
                controls.querying -> minOf(nextRead, nextAlerts)
                else -> nextAlerts
            }
            delay(maxOf(due, retryAt) - app.elapsed())
            if (app.elapsed() < retryAt) continue
            if (route == null) {
                val picked = pick()
                finishPick()
                if (!picked) {
                    if (trouble == Trouble.AWAY || trouble.terminal) return
                    if (retryAt <= app.elapsed()) delay(if (current || controls.querying) 5_000 else 60_000)
                    continue
                }
            }
            val link = route ?: return
            val t = app.elapsed()
            val read = (current || controls.querying) && t >= nextRead
            val issues = t >= nextAlerts
            val curves = current && t >= nextRange
            if (issues) nextAlerts = t + if (current) 5_000 else 60_000
            if (curves) nextRange = t + 30_000
            if (read) nextRead = t + if (net.network == Network.CELLULAR) 5_000 else 2_000
            val errors = round(link, read, issues, curves)
            if (link !== route) return
            if (current && fresh && errors.isEmpty() && t >= nextOps) {
                nextOps = t + 30_000
                // 旧版不支持这些读取，失败或超时不应拖住看板轮询。
                extras?.cancel()
                extras = app.visible?.launch {
                    launch { app.ops.readForward(id, silent = true) }
                    if (activeTasks?.isActive != true) {
                        app.ops.readTasks(id, silent = true)
                        watchTasks()
                    }
                }
            }
            errors.firstOrNull { troubleOf(it.failure).terminal }?.let { return fail(troubleOf(it.failure)) }
            errors.filter { it.limited }.forEach(::pause)
            if (errors.any { it.noReply || troubleOf(it.failure) == Trouble.UNREACHABLE }) {
                disconnect()
                if (current || controls.querying) {
                    if (retried) delay(5_000)
                    retried = true
                    nextRead = 0
                }
            } else retried = false
        }
    }

    private fun watchTasks() {
        if (!current || activeTasks?.isActive == true || machine.tasks.none { it.isActive }) return
        activeTasks = app.visible?.launch {
            while (machine.tasks.any { it.isActive }) {
                delay(3_000)
                if (machine.tasks.any { it.isActive }) app.ops.readTasks(id, silent = true)
            }
        }
    }

    fun opsChanged(gpuChanged: Boolean) {
        val snapshot = app.ops.state(id).value
        // 任务进度更新时，不能用上一次读取的显卡设置盖掉更新的采样。
        val gpus = if (!gpuChanged) machine.gpus else machine.gpus.map { gpu ->
            val pref = snapshot.gpuSettings.find { it.id == gpu.id }
            if (pref == null) gpu else gpu.copy(monitored = pref.monitored, note = pref.note)
        }
        machine = machine.copy(forward = snapshot.forward, tasks = snapshot.tasks, gpus = gpus)
        watchTasks()
        app.render()
    }

    private suspend fun round(link: Route, read: Boolean, issues: Boolean, curves: Boolean) = coroutineScope {
        val a = if (issues) async { link.api.alerts() } else null
        val requested = window
        val request = if (curves) ++rangeSequence else rangeSequence
        if (curves && requested != machine.cachedRange) {
            machine = machine.copy(pendingRange = requested, historyError = "")
            app.render()
        }
        val r = if (curves) async { link.api.range(requested) } else null
        val m = if (!current && issues && !read) async { link.api.latest() } else null
        val checking = controls.queries
        val status = if (read) fresh(link.api) else null
        val report = a?.await()
        val series = r?.await()
        val other = m?.await()
        ensureActive()
        if (link === route && link.info.machineId == id) {
            if (current) {
                if (report is Reply.Ok) {
                    alerts = report.value
                    trimDismissed()
                }
                var accepted: Long? = null
                if (curves && request == rangeSequence && requested == window && app.saved.current == id &&
                    app.readers[id] === this@Readings && app.network.value == net && net.network != Network.NONE) {
                    val online = app.visible != null && status !is Reply.Err && machine.staleSince == null && trouble == Trouble.NONE
                    if (online && series is Reply.Ok) {
                        shift(series.value)
                        accepted = request
                    } else {
                        machine = machine.copy(pendingRange = null, historyError = when {
                            machine.cachedRange == null -> "读取历史数据失败"
                            requested != machine.cachedRange -> "读取失败，已恢复上次时间范围"
                            else -> "读取历史数据失败，已保留上次数据"
                        })
                    }
                }
                if (status is Reply.Err && !status.limited) {
                    val cause = troubleOf(status.failure)
                    fail(if (cause == Trouble.NONE) Trouble.UNREACHABLE else cause)
                }
                if (status is Reply.Ok && report is Reply.Ok) fresh = true
                compose(refresh = status is Reply.Ok, accepted = accepted)
            } else if (report is Reply.Ok && other is Reply.Ok) {
                val summary = machineView(link.info, emptyList(), report.value, other.value, emptyList(), app.saved.prefs)
                trouble = Trouble.NONE
                machine = machine.copy(alerts = summary.alerts, trouble = trouble, staleSince = null, route = addresses.indexOf(route?.address))
            } else if (status is Reply.Ok) compose()
            if (status is Reply.Ok) controls.observed(checking, machine.instances)
            app.render()
        }
        listOfNotNull(status, report, series, other).filterIsInstance<Reply.Err>()
    }

    private fun trimDismissed() {
        val ids = alerts.recent.map { it.id }.toSet()
        if (!ids.containsAll(saved.dismissed)) edit { it.copy(dismissed = it.dismissed.intersect(ids)) }
    }

    private fun shift(next: List<Wire.Series>) {
        if (window != MetricRange.M15 || machine.cachedRange != window) {
            past = emptyMap()
            range = next
            return
        }
        val starts = next.filter { it.kind == "instance" && it.metric == "generation_tps" }
            .associate { it.id to it.points.firstOrNull()?.ts }
        past = range.filter { it.kind == "instance" && it.metric == "generation_tps" }.associate { old ->
            old.id to old.points.takeWhile { it.ts < (starts[old.id] ?: Long.MIN_VALUE) }.map { it.value }
        }
        range = next
    }

    private fun success() {
        trouble = Trouble.NONE
        lastRead = app.now()
        lastTick = app.elapsed()
        if (!connected) saveTime()
        connected = true
        machine = machine.copy(route = addresses.indexOf(route?.address))
        if (current) armExpiry()
        if (refreshing) app.snack("已刷新")
        refreshing = false
    }

    fun showDetail(id: String?, refresh: Boolean = false) {
        if (detail != id) {
            detailJob?.cancel()
            detail = id
        } else if (!refresh || detailJob?.isActive == true) return
        val client = api ?: return
        val row = items.find { it.id == id && it.state == RunState.FAILED } ?: return
        val failure = failures.getOrPut(row.id) { Diagnosis(row.invocationId) }
        if (failure.problem != null && failure.log != null) return
        detailJob = app.visible?.launch {
            // 两个接口独立重试，完整日志没读到之前先显示诊断里的末几行。
            val pending = if (failure.problem == null) async { client.instance(row.id) } else null
            val logs = if (failure.log == null) client.logs(row.id, 200) else null
            val info = pending?.await()
            if (info is Reply.Ok) failure.problem = info.value.failure
            if (logs is Reply.Ok) failure.log = logs.value.lines
            listOfNotNull(info, logs).filterIsInstance<Reply.Err>().filter { it.limited }.forEach(::pause)
            compose()
            app.render()
        }
    }

    private fun compose(refresh: Boolean = false, accepted: Long? = null) {
        val data = latest ?: return
        failures.entries.removeAll { (id, failure) ->
            val expired = items.none { it.id == id && it.state == RunState.FAILED && it.invocationId == failure.batch }
            if (expired && id == detail) detailJob?.cancel()
            expired
        }
        val info = route?.info ?: Wire.Info(id, saved.name, saved.version, "v1", saved.keyId, "", saved.scope)
        val ids = items.map { it.id } + range.filter { it.kind == "instance" }.map { it.id }
        val palette = instanceColors(ids, colors)
        if (colors != palette) {
            colors = palette
            edit { it.copy(colors = palette.mapValues { entry -> entry.value.slot }) }
        }
        val snapshot = app.ops.state(id).value
        val view = machineView(info, items, alerts, data, range, app.saved.prefs.copy(metricRange = window), machine, colors,
            snapshot.forward, snapshot.tasks, snapshot.gpuSettings)
        val history = if (accepted != null) view.copy(requestId = accepted) else machine
        val sample = data.ts?.takeIf {
            history.pendingRange == null && history.historyError.isEmpty() &&
                (accepted != null || history.historyTicks.isEmpty() && history.sampleTsMs == null)
        }
        // 建连时读取的权限可能已过期，不能盖掉 403 后重新核对的权限。
        machine = view.copy(cachedRange = history.cachedRange, requestId = history.requestId, liveSeq = liveSequence,
            pendingRange = history.pendingRange, historyError = history.historyError, historyTicks = history.historyTicks,
            sampleTsMs = sample ?: history.sampleTsMs, exactSampleTs = sample != null || history.exactSampleTs,
            scope = machine.scope, addresses = machine.addresses, route = machine.route, checkedAt = machine.checkedAt,
            trouble = machine.trouble, staleSince = machine.staleSince, past = view.past.filterNot { it.id in saved.dismissed },
            instances = view.instances.map {
                val failure = failures[it.id]
                it.copy(past = past[it.id].orEmpty(), reason = failure?.problem?.summary ?: it.reason,
                    log = failure?.log ?: failure?.problem?.logTail ?: it.log)
            })
        if (refresh) showDetail(detail, refresh = true)
    }

    private suspend fun fresh(client: MachineApi): Reply<Unit> = reads.withLock {
        if (client !== connection) return Reply.Err(Failure.Offline)
        val before = items
        val (list, data) = coroutineScope {
            val pending = async { client.instances() }
            val metrics = client.latest()
            pending.await() to metrics
        }
        if (client !== connection) return Reply.Err(Failure.Offline)
        if (list is Reply.Err) return list
        if (data is Reply.Err) return data
        // 读取过程中别的生产实例可能收到了启停结果，只保留那一行较新的状态。
        val rows = (list as Reply.Ok).value
        items = if (before === items) rows else rows.map { row -> items.find { it.id == row.id && it !in before } ?: row }
        latest = (data as Reply.Ok).value
        liveSequence++
        success()
        Reply.Ok(Unit)
    }

    suspend fun reread(client: MachineApi): Reply<List<Instance>> {
        val result = fresh(client)
        if (result is Reply.Err) {
            when {
                result.limited -> pause(result)
                result.noReply -> { disconnect(); restart() }
                troubleOf(result.failure).terminal -> fail(troubleOf(result.failure))
            }
            return result
        }
        compose(refresh = true)
        app.render()
        return Reply.Ok(machine.instances)
    }

    fun submitted(reply: Reply<Wire.Item>?) {
        if (reply is Reply.Err && reply.limited) pause(reply)
        if (reply is Reply.Ok) {
            items = items.map { if (it.id == reply.value.id) reply.value else it }
            compose(refresh = true)
        }
    }
}
