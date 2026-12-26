package llmon.app.net

import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.selects.select
import llmon.app.core.*
import java.util.concurrent.ConcurrentHashMap

data class Route(val address: Address, val info: Wire.Info, val api: MachineApi, val fingerprint: String?)
data class Attempt(val address: Address, val state: AddressState, val reason: Reply.Err? = null)
data class Pick(val route: Route?, val attempts: List<Attempt>, val newFingerprint: String?,
                val trouble: Trouble, val failure: Reply.Err?) {
    val bindingMessage get() = (failure?.failure as? Failure.Unverified)?.takeUnless { it.bound }?.bindingMessage
}

private suspend fun Link.tryAddress(address: Address, secret: Secret, machineId: String?, pin: String?,
                                    bound: Boolean): Reply<Route> {
    // 每一步各算一次超时。第一次绑定和换过证书时要多核对一步，合在一起算，经中继连接会次次超时。
    suspend fun <T> step(run: suspend () -> Reply<T>) = withTimeoutOrNull(address.connectMs) { run() } ?: Reply.Err(Failure.Timeout)
    suspend fun read(expected: String?, fp: String?): Reply<Route> {
        val api = open(address, secret, fp, expected, bound)
        return when (val info = step { api.info() }) {
            is Reply.Ok -> Reply.Ok(Route(address, info.value, api, fp))
            is Reply.Err -> info.also { api.close() }
        }
    }
    if (address is Address.Domain) return read(machineId, null)
    if (pin != null && bound) {
        val result = read(machineId, pin)
        if (result !is Reply.Err || result.failure != Failure.UntrustedCertificate) return result
    }
    val proof = step { verify(address as Address.Direct, secret.keyId, secret.digest, machineId, bound) }
    if (proof is Reply.Err) return proof
    val verified = (proof as Reply.Ok).value
    val result = read(verified.machineId, verified.fingerprint)
    // 核对与正式连接之间又换了公钥，这次不再重试。
    return if (result is Reply.Err && result.failure == Failure.UntrustedCertificate)
        Reply.Err(Failure.Unverified(bound)) else result
}

private fun Reply.Err.trouble(): Trouble {
    val trouble = troubleOf(failure)
    if (trouble == Trouble.NONE && failure is Failure.Http && failure.status != 429 && failure.status != 503)
        return Trouble.UNREACHABLE
    return trouble
}

private fun priority(err: Reply.Err): Int = when (err.trouble()) {
    Trouble.KEY -> 0
    Trouble.DOMAIN -> 1
    Trouble.OLD -> 2
    Trouble.OTHER_MACHINE -> 3
    Trouble.NONE -> 4
    Trouble.UNREACHABLE -> 5
    Trouble.AWAY -> 6
}

class Router internal constructor(
    private val probe: suspend (Address, Secret, String?, String?, Boolean) -> Reply<Route>,
) {
    constructor(link: Link = Link.shared) : this(link::tryAddress)

    private class Stops(val network: Long, val addresses: List<Address>, val keyId: String) {
        val reasons = ConcurrentHashMap<Address, Reply.Err>()
    }
    private val stops = ConcurrentHashMap<String, Stops>()

    fun reset(machineId: String) { stops.remove(machineId) }

    suspend fun pick(addresses: List<Address>, secret: Secret, network: NetworkState,
                     machineId: String? = null, fingerprint: String? = null,
                     bound: Boolean = machineId != null, all: Boolean = !bound,
                     report: (Attempt, Wire.Info?) -> Unit = { _, _ -> }): Pick = coroutineScope {
        val disabled = if (!bound || machineId == null) null else stops.compute(machineId) { _, old ->
            old?.takeIf { it.network == network.id && it.addresses == addresses && it.keyId == secret.keyId }
                ?: Stops(network.id, addresses.toList(), secret.keyId)
        }!!.reasons
        val attempts = addresses.map { address ->
            val stopped = disabled?.get(address)
            when {
                !address.reachable(network.networks) -> Attempt(address, if (bound) AddressState.FAILED else AddressState.NEVER,
                    Reply.Err(Failure.NoAddress))
                stopped != null -> Attempt(address, AddressState.OTHER, stopped)
                else -> Attempt(address, AddressState.NEVER)
            }
        }.toMutableList()
        attempts.filter { it.reason != null }.forEach { report(it, null) }
        val queue = attempts.indices.filter { attempts[it].reason == null }.iterator()
        val completed = Channel<Pair<Int, Reply<Route>>>(Channel.UNLIMITED, onUndeliveredElement = { (_, result) ->
            if (result is Reply.Ok) result.value.api.close()
        })
        val running = mutableMapOf<Int, Job>()
        var timer: Deferred<Unit>? = null
        var winner: Route? = null
        var fresh: String? = null

        fun startNext() {
            if (!queue.hasNext()) return
            val index = queue.next()
            val address = addresses[index]
            running[index] = launch {
                completed.send(index to probe(address, secret, machineId, fingerprint, bound))
            }
            timer?.cancel()
            timer = if (queue.hasNext()) async { delay(1_200) } else null
        }

        startNext()
        while (running.isNotEmpty() || timer != null) {
            val done = select {
                completed.onReceive { it }
                timer?.onAwait { null }
            }
            if (done == null) {
                startNext()
                continue
            }
            val (index, result) = done
            running.remove(index)
            val address = addresses[index]
            if (result is Reply.Ok && (winner == null || winner.info.machineId == result.value.info.machineId)) {
                attempts[index] = Attempt(address, AddressState.OK)
                if (winner == null) winner = result.value else result.value.api.close()
                val fp = result.value.fingerprint
                if (fp != null && fp != fingerprint) fresh = fp
                report(attempts[index], result.value.info)
                if (!all) break
            } else {
                if (result is Reply.Ok) result.value.api.close()
                val error = result as? Reply.Err ?: Reply.Err(Failure.WrongMachine)
                val stop = troubleOf(error.failure) == Trouble.OTHER_MACHINE
                if (stop) disabled?.put(address, error)
                val state = when {
                    !bound -> AddressState.NEVER
                    stop -> AddressState.OTHER
                    else -> AddressState.FAILED
                }
                attempts[index] = Attempt(address, state, error)
                report(attempts[index], null)
                startNext()
            }
        }
        timer?.cancel()
        running.values.forEach { it.cancel() }
        completed.cancel()
        val failures = attempts.mapNotNull { it.reason }
        // 扫码时不能因为有一个地址能用，就把编号对不上的地址也保存进去。
        val mismatch = failures.find { it.failure == Failure.WrongMachine }
        if (!bound && mismatch != null) {
            winner?.api?.close()
            return@coroutineScope Pick(null, attempts, null, Trouble.OTHER_MACHINE, mismatch)
        }
        if (winner != null) return@coroutineScope Pick(winner, attempts, fresh, Trouble.NONE, null)
        val error = failures.minByOrNull(::priority) ?: Reply.Err(Failure.NoAddress)
        Pick(null, attempts, null, error.trouble(), error)
    }
}
