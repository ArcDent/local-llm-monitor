package llmon.app.net

import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import llmon.app.core.*
import org.junit.Assert.*
import org.junit.Test

internal val secret = Secret("llmon_testkey0_ONLY-A-TEST-KEY")
internal val local = NetworkState(1, Networks(true, false, listOf(Subnet("127.0.0.1", 8))), Network.WIFI)

@OptIn(ExperimentalCoroutinesApi::class)
class RouterTest {
    private val ip = Address.Direct("127.0.0.1", 8766, Via.LAN)
    private val first = Address.Domain("first.example")
    private val second = Address.Domain("second.example")
    private val addresses = listOf(first, ip, second)
    private val info = Wire.Info("m", "machine", "v1", "v1", secret.keyId, "test", Scope.OPERATE)
    private fun ok(address: Address) = Reply.Ok(Route(address, info, Link.shared.open(address, secret, "pin", "m"), null))

    @Test fun staggerAndCancel() = runTest {
        val starts = mutableListOf<Long>()
        val cancelled = mutableListOf<Address>()
        val router = Router { address, _, _, _, _ ->
            starts.add(currentTime)
            if (address == second) ok(address) else try { awaitCancellation() } finally { cancelled.add(address) }
        }
        val result = router.pick(addresses, secret, local, "m")
        assertEquals(listOf(0L, 1200L, 2400L), starts)
        assertEquals(second, result.route!!.address)
        assertEquals(setOf(first, ip), cancelled.toSet())
    }

    @Test fun failureStartsNextImmediatelyAndBindingCollectsAll() = runTest {
        val starts = mutableListOf<Long>()
        val router = Router { address, _, _, _, _ ->
            starts.add(currentTime)
            if (address == first) { delay(50); Reply.Err(Failure.Closed) } else ok(address)
        }
        val result = router.pick(addresses, secret, local)
        assertEquals(listOf(0L, 50L, 1250L), starts)
        assertEquals(ip, result.route!!.address)
        assertEquals(listOf(AddressState.NEVER, AddressState.OK, AddressState.OK), result.attempts.map { it.state })
    }

    @Test fun timeouts() {
        assertEquals(2000L, ip.connectMs)
        assertEquals(4000L, first.connectMs)
    }

    @Test fun stoppedUntilNetworkChangeAddressEditOrRescan() = runTest {
        val calls = mutableListOf<Address>()
        val router = Router { address, _, _, _, _ ->
            calls.add(address)
            when (address) {
                first -> Reply.Err(Failure.WrongMachine)
                ip -> Reply.Err(Failure.Unverified(true))
                else -> ok(address)
            }
        }
        suspend fun check(network: NetworkState, expected: List<Address>, order: List<Address> = addresses) {
            calls.clear()
            val pick = router.pick(order, secret, network, "m")
            assertEquals(expected, calls)
            assertEquals(Trouble.NONE, pick.trouble)
            assertEquals(AddressState.OTHER, pick.attempts.first().state)
        }
        check(local, addresses)
        check(local, listOf(second))
        val home = local.copy(id = 2)
        check(home, addresses)
        router.reset("m")
        check(home, addresses)
        check(home, listOf(first, second), listOf(first, second))
    }

    @Test fun awayMakesNoRequests() = runTest {
        val router = Router { _, _, _, _, _ -> error("不应连接") }
        val away = NetworkState(2, Networks(false, false, emptyList()), Network.NONE)
        assertEquals(Trouble.AWAY, router.pick(addresses, secret, away, "m").trouble)
    }

    @Test fun troublePriorityAndQrMismatch() = runTest {
        val errors = listOf(Failure.Http(401, "invalid_key"), Failure.Http(421, "wrong_host"),
            Failure.UnsupportedApi, Failure.WrongMachine, Failure.Closed)
        val expected = listOf(Trouble.KEY, Trouble.DOMAIN, Trouble.OLD, Trouble.OTHER_MACHINE, Trouble.UNREACHABLE)
        for (i in errors.indices) {
            val failures = errors.drop(i).reversed().iterator()
            val router = Router { _, _, _, _, _ -> Reply.Err(failures.next()) }
            val urls = (i..errors.lastIndex).map { Address.Domain("test$it.example") }
            assertEquals(expected[i], router.pick(urls, secret, local, "m").trouble)
        }
        val router = Router { a, _, _, _, _ -> if (a == ip) Reply.Err(Failure.WrongMachine) else ok(a) }
        val qr = router.pick(addresses, secret, local, "m", bound = false)
        assertNull(qr.route)
        assertEquals(Failure.WrongMachine, qr.failure!!.failure)
    }
}
