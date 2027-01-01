package llmon.app.live

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.*
import llmon.app.core.*
import llmon.app.data.*
import llmon.app.net.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.locks.LockSupport
import javax.crypto.KeyGenerator

@OptIn(ExperimentalCoroutinesApi::class)
class OpsControllerTest {
    @get:Rule val dir = TemporaryFolder()
    private val requests = CopyOnWriteArrayList<String>()
    private val busy = """{"id":"prepare:1","kind":"prepare","title":"模型","state":"running"}"""
    @Volatile private var tasks = "[]"
    @Volatile private var latest = """{"ts":1,"gpus":[{"id":"g","index":0,"monitored":false}]}"""
    @Volatile private var legacy = false
    @Volatile private var scope = Scope.READ
    @Volatile private var lateForward: CompletableDeferred<Unit>? = null
    private var pickGate: CompletableDeferred<Unit>? = null
    private val api = stubApi { request ->
        val path = request.url.encodedPath.removePrefix("/api/v1/")
        requests.add("${request.method} $path" + request.url.query?.let { "?$it" }.orEmpty())
        when (path) {
            "info" -> 200 to """{"machine_id":"m","api_version":"v1","key":{"id":"testkey0","scope":"${scope.name.lowercase()}"}}"""
            "host" -> 200 to """{"cpu_threads":8,"gpus":[]}"""
            "alerts" -> 200 to """{"checked_at":1,"complete":true}"""
            "instances" -> 200 to """{"instances":[{"id":"i","name":"A","state":"running"}]}"""
            "instances/i/logs" -> 200 to """{"lines":["第一行","第二行"],"truncated":true}"""
            "metrics/latest" -> 200 to latest
            "metrics/range" -> 200 to """{"series":[{"kind":"instance","id":"i","metric":"generation_tps","points":[[1,7]]}]}"""
            "frameworks" -> 200 to """{"frameworks":[]}"""
            "forward/adopt" -> 202 to busy
            "forward" -> when {
                request.method == "GET" && lateForward != null -> {
                    val gate = lateForward!!
                    lateForward = null
                    runBlocking { gate.await() }
                    200 to """{"enabled":true,"listen":":8100"}"""
                }
                legacy -> 404 to """{"code":"not_found"}"""
                scope == Scope.FULL -> 200 to """{"enabled":true,"listen":":8800","key_file":"/keys/entry"}"""
                else -> 200 to """{"enabled":true,"listen":":8800"}"""
            }
            "forward/restart" -> 200 to """{"enabled":true,"listen":":8800"}"""
            "tasks" -> if (legacy) 404 to """{"code":"not_found"}""" else 200 to """{"tasks":$tasks}"""
            "tasks/prepare:1" -> 200 to busy
            "instances/i/config" -> if (request.method == "GET") 200 to """{"base_revision_id":"r1","last_healthy_revision_id":"r1","config":{"name":"A"}}"""
                else 409 to """{"code":"manual_edit","error":"请核对","details":{"diff":"差异"}}"""
            "settings/gpus" -> 200 to """{"gpus":[{"id":"g","note":"一号","monitored":false}]}"""
            "strata/prepare" -> 202 to busy
            else -> 403 to """{"code":"forbidden"}"""
        }
    }

    private fun TestScope.await(done: () -> Boolean) {
        val end = System.nanoTime() + 3_000_000_000
        while (!done()) {
            check(System.nanoTime() < end) { "等待超时，已收到 $requests" }
            LockSupport.parkNanos(500_000)
            runCurrent()
        }
    }

    // 等 OkHttp 回调时不推进测试时钟，以免穿插下一轮看板读取。
    private fun <T> TestScope.submit(block: suspend () -> T): T {
        val result = backgroundScope.async { block() }
        await { result.isCompleted }
        return result.getCompleted()
    }

    private suspend fun TestScope.open(access: Scope): LiveSource {
        scope = access
        val store = Store(File(dir.root, "${access.name}.json"), backgroundScope)
        val aes = KeyGenerator.getInstance("AES").generateKey()
        val vault = Vault { aes }
        val key = Secret(testKey)
        val info = Wire.Info("m", "home", "v1", "v1", key.keyId, "手机", access)
        store.edit { it.bind(info, listOf(SavedAddress(url, true)), vault.encrypt("m", key)!!, null, 0) }
        val router = Router { a, secret, _, _, _ ->
            pickGate?.await()
            Reply.Ok(Route(a, info.copy(scope = scope, keyId = secret.keyId), api, null))
        }
        val source = LiveSource(store, vault, router, MutableStateFlow(wifi), backgroundScope, { emptyList() }, elapsed = { currentTime })
        backgroundScope.launch { source.live() }
        await { source.state.value.machine?.loading == false && "GET tasks" in requests && "GET forward" in requests }
        return source
    }

    @Test fun weakKeysSendOnlyPublicManagementReads() = runTest {
        for (scope in listOf(Scope.READ, Scope.OPERATE)) {
            requests.clear()
            val source = open(scope)
            val ops = source.ops
            val before = requests.size
            for (reply in listOf(ops.instanceConfig("m", "i"), ops.frameworkDetail("m", "v"), ops.reprobeHost("m"),
                ops.retryTask("m", "prepare:1"), ops.cancelTask("m", "prepare:1"), ops.models("m"), ops.takeoverServices("m"),
                ops.updateForward("m", ForwardPatch(enabled = false)), ops.gpuSettings("m"), ops.setDisplayName("m", "i", "B"))) {
                assertEquals("需要完全权限的管理密钥才能执行这项操作。", (reply as Reply.Err).error)
            }
            assertEquals(before, requests.size)
            assertTrue(submit { ops.frameworks("m") } is Reply.Ok)
            assertTrue(submit { ops.forward("m") } is Reply.Ok)
            assertTrue(submit { ops.tasks("m") } is Reply.Ok)
            assertEquals(8, (submit { ops.host("m") } as Reply.Ok).value.cpuThreads)
            assertEquals("prepare:1", (submit { ops.task("m", "prepare:1") } as Reply.Ok).value.id)
            assertEquals(listOf("第一行", "第二行"), (submit { ops.instanceLogs("m", "i", 2) } as Reply.Ok).value)
            assertEquals(listOf("GET frameworks", "GET forward", "GET tasks", "GET host", "GET tasks/prepare:1",
                "GET instances/i/logs?lines=2"), requests.drop(before))
            assertFalse(ops.state("m").value.loading)
            source.visible!!.cancel()
            runCurrent()
        }
    }

    @Test fun cachesByMachineSurfacesConflictsAndRefreshesWrites() = runTest {
        val source = open(Scope.FULL)
        val ops = source.ops
        val state = ops.state("m")
        val doc = (submit { ops.instanceConfig("m", "i") } as Reply.Ok).value
        assertEquals("r1", doc.lastHealthyRevisionId)
        assertEquals(doc, state.value.configs["i"])
        assertTrue(ops.state("other").value.configs.isEmpty())
        val error = submit { ops.patchInstanceConfig("m", "i", doc) } as Reply.Err
        assertEquals("差异", error.conflict()?.diff)
        assertEquals(error.conflict(), state.value.conflict)
        assertEquals(1, requests.count { it == "GET instances" })
        assertTrue(submit { ops.updateGpuSetting("m", "g", false, "一号") } is Reply.Ok)
        assertEquals(2, requests.count { it == "GET instances" })
        assertNull(state.value.conflict)
        assertEquals("一号", source.state.value.machine!!.gpus.single().note)
        assertFalse(source.state.value.machine!!.gpus.single().monitored)
        assertEquals("/keys/entry", (submit { ops.restartForward("m") } as Reply.Ok).value.keyFile)
        assertEquals(":8800", source.state.value.machine!!.forward?.listen)
        assertEquals(listOf("POST forward/restart", "GET forward"), requests.takeLast(2))
        source.store.edit { it.unbind("m") }
        await { source.state.value.machines.isEmpty() }
        assertTrue(state.value.configs.isEmpty())
    }

    @Test fun gpuSettingsApplyImmediatelyWithoutOverwritingNewerReadings() = runTest {
        latest = """{"ts":1,"gpus":[{"id":"g","index":0}]}"""
        val source = open(Scope.FULL)
        fun gpu() = source.state.value.machine!!.gpus.single()
        assertTrue(gpu().monitored)
        assertTrue(submit { source.ops.gpuSettings("m") } is Reply.Ok)
        assertFalse(gpu().monitored)
        assertEquals("一号", gpu().note)
        latest = """{"ts":2,"gpus":[{"id":"g","index":0,"monitored":true}]}"""
        submit { source.readers.getValue("m").reread(api) }
        submit { source.ops.task("m", "prepare:1") }
        assertTrue(gpu().monitored)
    }

    @Test fun lowerScopeCannotReuseFullData() = runTest {
        val source = open(Scope.FULL)
        val ops = source.ops
        val state = ops.state("m")
        submit { ops.instanceConfig("m", "i") }
        submit { ops.forward("m") }
        assertEquals("/keys/entry", state.value.forward?.keyFile)
        scope = Scope.READ
        submit { source.store.edit { s -> s.update("m") { it.copy(scope = Scope.READ) } } }
        await { source.state.value.machine?.scope == Scope.READ && state.value.forward != null }
        assertEquals("", state.value.forward?.keyFile)
        assertTrue(state.value.configs.isEmpty())
        assertTrue(ops.instanceConfig("m", "i") is Reply.Err)
        assertEquals(1, requests.count { it == "GET instances/i/config" })
    }

    @Test fun forbiddenRechecksScopeAndRemovesFullDataWithoutChangingKey() = runTest {
        val source = open(Scope.FULL)
        val ops = source.ops
        submit { ops.instanceConfig("m", "i") }
        submit { ops.forward("m") }
        assertEquals("/keys/entry", source.state.value.machine!!.forward?.keyFile)
        scope = Scope.READ
        val denied = submit { ops.models("m") } as Reply.Err
        assertEquals(Failure.Http(403, "forbidden"), denied.failure)
        assertEquals(1, requests.count { it == "GET info" })
        assertEquals(Scope.READ, source.store.data.first().machines.single().scope)
        assertEquals(Scope.READ, source.state.value.machine!!.scope)
        assertNull(source.state.value.machine!!.forward)
        assertNull(ops.state("m").value.forward)
        assertTrue(ops.state("m").value.configs.isEmpty())
        submit { source.readers.getValue("m").reread(api) }
        assertEquals(Scope.READ, source.state.value.machine!!.scope)
        assertTrue(ops.instanceConfig("m", "i") is Reply.Err)
        assertEquals(1, requests.count { it == "GET instances/i/config" })
    }

    @Test fun firstRequestAfterRekeyWaitsForTheNewConnection() = runTest {
        val source = open(Scope.FULL)
        val gate = CompletableDeferred<Unit>()
        pickGate = gate
        val key = Secret("llmon_newkey00_TEST")
        val info = Wire.Info("m", "home", "v1", "v1", key.keyId, "手机", Scope.FULL)
        val encrypted = source.vault.encrypt("m", key)!!
        source.store.edit { it.changeKey("m", info, encrypted, null) }
        await { source.readers.getValue("m").credential == encrypted.value }
        val first = backgroundScope.async { source.ops.instanceConfig("m", "i") }
        val cancelled = backgroundScope.async { source.ops.host("m") }
        runCurrent()
        assertFalse(first.isCompleted)
        cancelled.cancelAndJoin()
        assertFalse("GET instances/i/config" in requests)
        gate.complete(Unit)
        await { first.isCompleted }
        assertTrue(first.await() is Reply.Ok)
        assertEquals(1, requests.count { it == "GET instances/i/config" })
        assertFalse("GET host" in requests)
    }

    @Test fun tasksPollEveryThreeSecondsOnlyWhileActive() = runTest {
        val source = open(Scope.FULL)
        val ops = source.ops
        submit { ops.tasks("m") }
        val before = requests.count { it == "GET tasks" }
        tasks = "[$busy]"
        assertTrue(submit { ops.prepareStrata("m", StrataPreparation("v", "f", "a", "/models", "official")) } is Reply.Ok)
        assertTrue(source.state.value.machine!!.tasks.single().isActive)
        tasks = "[${busy.replace("running", "done")}]"
        advanceTimeBy(2999)
        runCurrent()
        assertEquals(before, requests.count { it == "GET tasks" })
        advanceTimeBy(1)
        await { source.state.value.machine!!.tasks.single().state == "done" }
        advanceTimeBy(6000)
        runCurrent()
        assertEquals(before + 1, requests.count { it == "GET tasks" })
    }

    @Test fun changingRangeReadsImmediatelyDespiteMissingOptionalEndpoints() = runTest {
        legacy = true
        val source = open(Scope.READ)
        source.setMetrics(emptyList())
        source.setMetricRange(MetricRange.H24)
        await { requests.contains("GET metrics/range?range=24h&max_points=144") &&
            source.state.value.machine!!.instances.single().series.isNotEmpty() }
        val state = source.state.value
        assertTrue(state.prefs.metrics.isEmpty())
        assertEquals(MetricRange.H24, state.prefs.metricRange)
        assertTrue(state.machine!!.instances.single().past.isEmpty())
        assertEquals(Trouble.NONE, state.machine!!.trouble)
        assertTrue(requests.none { "dashboard-charts" in it })
    }

    @Test fun forwardWritesInvalidateEarlierReads() = runTest {
        val source = open(Scope.FULL)
        val ops = source.ops
        await { source.state.value.machine?.forward != null }
        for (write in listOf("save", "restart", "adopt")) {
            val gate = CompletableDeferred<Unit>()
            lateForward = gate
            val old = backgroundScope.async { ops.forward("m") }
            try {
                await { lateForward == null }
                val result = submit {
                    when (write) {
                        "save" -> ops.updateForward("m", ForwardPatch(listen = ":8800"))
                        "restart" -> ops.restartForward("m")
                        else -> ops.adoptForward("m", "i", "r1", listOf("a"))
                    }
                }
                assertTrue(write, result is Reply.Ok)
            } finally {
                gate.complete(Unit)
            }
            await { old.isCompleted }
            assertEquals(write, ":8800", ops.state("m").value.forward?.listen)
            assertEquals(write, ":8800", source.state.value.machine?.forward?.listen)
            assertTrue(write, old.isCancelled || (old.await() as? Reply.Ok)?.value?.listen != ":8100")
        }
    }
}
