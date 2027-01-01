package llmon.app.live

import java.io.File
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.LockSupport
import javax.crypto.KeyGenerator
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.*
import llmon.app.core.*
import llmon.app.data.*
import llmon.app.net.*
import llmon.app.FakeSource
import llmon.app.ui.Action
import llmon.app.ui.MemoryPrefsStore
import llmon.app.ui.readBaseline
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class ControlsTest {
    @get:Rule val dir = TemporaryFolder()
    private lateinit var source: LiveSource
    private val state get() = source.state.value
    private class Gate(val fail: Boolean = false) {
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val returned = CountDownLatch(1)
        fun hold() {
            started.countDown()
            release.await(5, TimeUnit.SECONDS)
            returned.countDown()
        }
    }
    private val reads = ConcurrentLinkedQueue<Gate>()
    private val stop = Gate()
    @Volatile private var processing = 1
    private val api = stubApi { request ->
        when (request.url.encodedPath.removePrefix("/api/v1/")) {
            "instances" -> {
                val gate = reads.poll()
                gate?.hold()
                if (gate?.fail == true) 409 to """{"code":"state_changed"}"""
                else 200 to """{"instances":[{"id":"a","state":"running"},{"id":"b","state":"running"},{"id":"c","state":"running"},{"id":"d","state":"stopped","current_revision_id":"new"}]}"""
            }
            "metrics/latest" -> 200 to """{"ts":1,"instances":[{"id":"a","requests_processing":$processing,"requests_queued":0}]}"""
            "alerts" -> 200 to """{"complete":true,"checked_at":1}"""
            "metrics/range" -> 200 to """{"series":[]}"""
            "tasks" -> 200 to """{"tasks":[]}"""
            "forward" -> 200 to """{"enabled":false,"listen":""}"""
            "instances/a/stop" -> { stop.hold(); 200 to """{"id":"a","state":"stopped"}""" }
            "instances/d/start" -> 200 to """{"id":"d","state":"starting"}"""
            else -> error(request.url.encodedPath)
        }
    }

    private fun TestScope.await(done: () -> Boolean) {
        val deadline = System.nanoTime() + 3_000_000_000
        while (!done()) {
            check(System.nanoTime() < deadline) { "核对超时：${state.checking}，确认：${state.ask}" }
            LockSupport.parkNanos(500_000)
            runCurrent()
        }
    }

    private fun TestScope.send(action: Action) { source.send(action); runCurrent() }
    private fun TestScope.request(id: String, fail: Boolean = false): Gate {
        val gate = Gate(fail)
        reads.add(gate)
        send(Action.Request(id, if (id == "d") Op.START else Op.STOP))
        await { gate.started.count == 0L }
        return gate
    }

    private fun controls(block: TestScope.() -> Unit) = runTest {
        val store = Store(File(dir.root, "llmon.json"), backgroundScope)
        val aes = KeyGenerator.getInstance("AES").generateKey()
        val vault = Vault { aes }
        val key = Secret(testKey)
        val info = Wire.Info("m", "home-linux", "v1", "v1", key.keyId, "手机", Scope.OPERATE)
        store.edit { it.bind(info, listOf(SavedAddress(url, true)), vault.encrypt("m", key)!!, null, 0) }
        val router = Router { a, _, _, _, _ -> Reply.Ok(Route(a, info, api, null)) }
        source = LiveSource(store, vault, router, MutableStateFlow(wifi), backgroundScope, { emptyList() }, elapsed = { currentTime })
        backgroundScope.launch { source.live() }
        await { state.machine?.loading == false }
        send(Action.Request("a", Op.STOP))
        await { state.ask?.instanceId == "a" }
        block()
    }

    private fun handoff(fail: Boolean) = controls {
        val b = request("b")
        val c = request("c", fail)
        assertEquals(setOf("c"), state.checking)
        b.release.countDown()
        await { b.returned.count == 0L }
        runCurrent()
        assertNull(state.ask)
        assertEquals(setOf("c"), state.checking)
        c.release.countDown()
        await { state.checking.isEmpty() }
        assertEquals(if (fail) null else "c", state.ask?.instanceId)
        if (fail) assertFalse(source.busy)
    }

    @Test fun savedRevisionMustMatchBeforeTheFirstCheck() = controls {
        send(Action.CancelAsk)
        send(Action.Request("d", Op.START, revisionId = "mine"))
        assertEquals("配置刚在别处改过，这次只保存，没有启停。", state.notes["d"])
        assertTrue(state.checking.isEmpty())
        assertFalse(source.busy)
        send(Action.Request("d", Op.START, revisionId = "new"))
        await { !source.busy }
        assertEquals(RunState.STARTING, state.machine!!.instances.single { it.id == "d" }.state)
    }

    @Test fun sampleAlsoRejectsStartingADifferentRevision() = runTest {
        val sample = FakeSource(::readBaseline, MemoryPrefsStore(), backgroundScope)
        sample.load("daily")
        sample.send(Action.Request("chatbot", Op.RESTART, revisionId = "mine"))
        assertEquals("配置刚在别处改过，这次只保存，没有启停。", sample.state.value.notes["chatbot"])
        assertTrue(sample.state.value.checking.isEmpty())
    }

    @Test fun earlierReplyCannotReplaceTheLastChoice() = handoff(false)
    @Test fun failedLastCheckDoesNotRestoreAnEarlierChoice() = handoff(true)

    @Test fun cancelDropsPendingChecksButNotStartOrSubmission() = controls {
        send(Action.Confirm(state.ask!!))
        await { stop.started.count == 0L }
        val b = request("b")
        send(Action.CancelAsk)
        assertTrue(state.checking.isEmpty())
        b.release.countDown()
        val d = request("d")
        send(Action.Request("c", Op.STOP))
        send(Action.CancelAsk)
        assertEquals(setOf("d"), state.checking)
        assertEquals(mapOf("a" to Op.STOP), state.doing)
        stop.release.countDown()
        d.release.countDown()
        await { !source.busy }
        val items = state.machine!!.instances.associate { it.id to it.state }
        assertEquals(RunState.STOPPED, items["a"])
        assertEquals(RunState.STARTING, items["d"])
        assertNull(state.ask)
    }

    @Test fun recheckWithMoreRequestsCannotReopenAnOlderConfirmation() = controls {
        val old = Gate()
        reads.add(old)
        processing++
        send(Action.Confirm(state.ask!!))
        await { old.started.count == 0L }
        send(Action.Request("b", Op.STOP))
        old.release.countDown()
        await { "a" !in state.checking }
        assertNotEquals("a", state.ask?.instanceId)
        await { state.ask?.instanceId == "b" }
        assertEquals(1L, stop.started.count)
    }
}
