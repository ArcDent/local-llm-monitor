package llmon.app.watch

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import llmon.app.LlmonApp
import llmon.app.core.*
import llmon.app.data.SavedMachine
import llmon.app.data.Store
import llmon.app.data.Vault
import llmon.app.net.*

private val rounds = Mutex()
private val delivery = Mutex()

/** 后台任务和「立即检查」各跑一轮，不共用上一轮的结果。 */
suspend fun LlmonApp.checkAll(): List<Checked> = withContext(Dispatchers.IO) {
    runChecks(store, Notices(this@checkAll)) { it.pick(vault, router, network.state.value) }
}

internal suspend fun SavedMachine.pick(vault: Vault, router: Router, network: NetworkState): Pick {
    val urls = addresses.mapNotNull { (Address.parse(it.url) as? Parsed.Ok)?.address }
    if (urls.none { it.reachable(network.networks) }) return Pick(null, emptyList(), null, Trouble.AWAY, null)
    val secret = unlock(vault).secret ?: return Pick(null, emptyList(), null, Trouble.KEY, null)
    return router.pick(urls, secret, network, id, fingerprint)
}

private data class Reading(val from: SavedMachine, val result: Checked, val fingerprint: String?)

private suspend fun check(machine: SavedMachine, pick: suspend (SavedMachine) -> Pick): Reading {
    val empty = Checked(machine.id, machine.name)
    var fingerprint: String? = null
    var reached = false
    val result = withTimeoutOrNull(10_000) {
        val choice = pick(machine)
        fingerprint = choice.newFingerprint
        val route = choice.route ?: return@withTimeoutOrNull empty.copy(trouble = choice.trouble)
        reached = true
        route.api.use { it.read(empty) }
        // 连上了只是读得慢，不算连不上。
    } ?: if (reached) empty else empty.copy(trouble = Trouble.UNREACHABLE)
    return Reading(machine, result, fingerprint)
}

private suspend fun MachineApi.read(machine: Checked): Checked = coroutineScope {
    val alerts = async { (alerts() as? Reply.Ok)?.value }
    val latest = async { (latest() as? Reply.Ok)?.value }
    val items = (instances() as? Reply.Ok)?.value
    val report = alerts.await()
    // 没读到生产实例列表时，无法排除它还在重新启动。
    machine.copy(alerts = if (items == null) report?.copy(complete = false) else report,
        gpus = latest.await()?.gpus.orEmpty(),
        restarting = items.orEmpty().filter { it.state == RunState.STARTING }.map { it.id }.toSet())
}

internal suspend fun runChecks(store: Store, notices: Notices, pick: suspend (SavedMachine) -> Pick): List<Checked> =
    rounds.withLock {
        val machines = store.data.first().machines
        val readings = coroutineScope {
            machines.map { async { check(it, pick) } }.awaitAll().associateBy { it.from.id }
        }
        // 解除绑定后的清理不能插到存盘和发通知之间。等待网络时不占这把锁。
        // 系统这时停掉后台任务也要做完，否则存成已经通知过，通知却没有发。
        withContext(NonCancellable) { delivery.withLock {
            lateinit var results: List<Checked>
            lateinit var plan: Plan
            store.edit { state ->
                val now = System.currentTimeMillis()
                // 同一编号解除后重新绑定，旧的检查也不能写回去。
                val bound = state.machines.associateBy { it.id }
                val kept = readings.filter { (id, read) -> bound[id]?.ciphertext?.value == read.from.ciphertext.value }
                results = kept.values.map { it.result }
                // 检查期间新绑定的机器也可能已经在看板上读过异常，保留它的记录。
                val before = Memory(state.memory.machines.filterKeys { it in kept })
                plan = Watch.plan(before, results, state.prefs, now)
                val updated = state.machines.map { machine ->
                    val read = kept[machine.id] ?: return@map machine
                    val pin = read.fingerprint.takeIf { machine.fingerprint == read.from.fingerprint }
                    machine.copy(checkedAt = now, fingerprint = pin ?: machine.fingerprint)
                }
                state.copy(machines = updated, memory = Memory(state.memory.machines + plan.memory.machines))
            }
            notices.apply(plan)
            results
        } }
    }

fun LlmonApp.startWatching(scope: CoroutineScope) {
    scope.launch(Dispatchers.IO) {
        val notices = Notices(this@startWatching)
        store.data.map { state -> state.machines.map { it.id }.toSet() }.distinctUntilChanged().collect { ids ->
            delivery.withLock {
                notices.withdrawUnbound(ids)
            }
            schedule(this@startWatching, ids.isNotEmpty())
        }
    }
}
