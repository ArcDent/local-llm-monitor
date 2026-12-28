package llmon.app.live

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.test.*
import llmon.app.core.*
import llmon.app.data.*
import llmon.app.net.*
import llmon.app.ui.*
import mockwebserver3.*
import okhttp3.Protocol
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import java.io.File
import java.net.InetAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.LockSupport
import javax.crypto.KeyGenerator

internal const val url = "https://arc.example"
internal const val second = "https://second.example"
internal const val testKey = "llmon_testkey0_ONLY-A-TEST-KEY"
internal val wifi = NetworkState(1, Networks(true, false, emptyList()), Network.WIFI)
internal val away = NetworkState(2, Networks(false, false, emptyList()), Network.NONE)

internal class MachineServer(val id: String = "home-linux", val access: Scope = Scope.OPERATE) : AutoCloseable {
    val requests = CopyOnWriteArrayList<String>()
    val submissions = CopyOnWriteArrayList<String>()
    var count = 3
    var stopped = false
    var starting = false
    val replyGate = CountDownLatch(1)
    var holdNextRead = false
    var holdStop = false
    var cut = false
    var offline = false
    var recent = true
    var firstPoint = 0
    var hot = false
    var errors = emptyMap<String, Int>()
    var failed = false
    var batch = "batch"
    var warning = ""
    var loseReply = false
    var logLines: String? = null
    var probes = 0
    var removed = false
    private val certificate = HeldCertificate.Builder().build()
    val pin = fingerprint(certificate.certificate.publicKey.encoded)
    private val server = MockWebServer().apply {
        protocols = listOf(Protocol.HTTP_1_1)
        useHttps(HandshakeCertificates.Builder().heldCertificate(certificate).build().sslSocketFactory())
        dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath.removePrefix("/api/v1/")
                val hold = path == "instances" && holdNextRead
                if (hold) holdNextRead = false
                requests.add(path)
                if (hold) replyGate.await(5, TimeUnit.SECONDS)
                if (request.method == "POST") {
                    submissions.add(request.body!!.utf8())
                    if (path.endsWith("stop")) stopped = true else starting = true
                    if (holdStop && path.endsWith("stop")) replyGate.await(3, TimeUnit.SECONDS)
                    if (cut) offline = true
                    if (loseReply) return MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build()
                }
                if (offline) return MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build()
                errors[path]?.let { return MockResponse.Builder().code(it).setHeader("Retry-After", "7")
                    .body("""{"code":"unavailable"}""").build() }
                val state = if (failed) "failed" else if (stopped) "stopped" else "running"
                val chatbot = """{"id":"chatbot","name":"chatbot","state":"$state","current_revision_id":"rev","invocation_id":"$batch","start_warning":"$warning"}"""
                val q4 = """{"id":"q4-test","state":"${if (starting) "starting" else "stopped"}"}"""
                val history = if (recent) """{"kind":"queue","id":"past","since":3,"ended_at":4}""" else ""
                return MockResponse.Builder().body(when (path) {
                    "forward" -> """{"enabled":false,"listen":"","state":"off","models":[]}"""
                    "tasks" -> """{"tasks":[]}"""
                    "instances" -> """{"instances":[${if (removed) q4 else "$chatbot,$q4"}]}"""
                    "instances/chatbot" -> """{"id":"chatbot","state":"$state","invocation_id":"$batch","failure":{"summary":"显存不足","log_tail":"末一\n末二"}}"""
                    "instances/chatbot/logs" -> {
                        logLines = request.url.queryParameter("lines")
                        """{"invocation_id":"$batch","lines":["前文","末一","末二"],"truncated":false}"""
                    }
                    "metrics/latest" -> """{"ts":12,"instances":[{"id":"chatbot","generation_tps":35,"requests_processing":$count,"requests_queued":0}],"gpus":[{"id":"card","index":1,"temperature_c":${if (hot) 90 else 70}}]}"""
                    "alerts" -> """{"checked_at":22,"complete":true,"alerts":[{"kind":"queue","id":"queue","since":1}],"recent":[$history]}"""
                    "metrics/range" -> """{"series":[{"id":"chatbot","kind":"instance","metric":"generation_tps","points":[${(firstPoint..firstPoint+4).joinToString { "[${it*10000},$it]" }}]}]}"""
                    "instances/q4-test/start" -> q4
                    else -> chatbot
                }).build()
            }
        }
        start(InetAddress.getByName("127.0.0.1"), 0)
    }
    fun info(key: Secret) = Wire.Info(id, id, "v1", "v1", key.keyId, "手机", access)
    fun route(address: Address, key: Secret, expected: String?): Reply<Route> {
        probes++
        if (offline) return Reply.Err(Failure.Closed)
        if (expected != null && expected != id) return Reply.Err(Failure.WrongMachine)
        val local = Address.Direct("127.0.0.1", server.port, Via.LAN)
        return Reply.Ok(Route(address, info(key), Link.shared.open(local, key, pin, id), pin))
    }
    fun hits(path: String) = requests.count { it == path }
    override fun close() { replyGate.countDown(); server.close() }
}

@OptIn(ExperimentalCoroutinesApi::class)
internal class Fixture(val test: TestScope, dir: File, readOnly: Boolean = false) : AutoCloseable {
    val main = MachineServer(access = if (readOnly) Scope.READ else Scope.OPERATE)
    val other = MachineServer("nas")
    val store = Store(File(dir, "llmon.json"), test.backgroundScope)
    private val aes = KeyGenerator.getInstance("AES").generateKey()
    var locked = false
    val vault = Vault { if (locked) null else aes }
    val network = MutableStateFlow(wifi)
    var checks = emptyList<Checked>()
    var allowed = true
    private val router = Router { a, key, expected, _, _ ->
        (if (a.url == second) other else main).route(a, key, expected)
    }
    lateinit var source: LiveSource
    val state get() = source.state.value
    val machine get() = state.machine!!
    val chatbot get() = machine.instances.first { it.id == "chatbot" }
    val now get() = 123_000L + test.currentTime
    lateinit var job: Job

    suspend fun start(number: Int = 1, online: Boolean = true) {
        val key = Secret(testKey)
        listOf(main to url, other to second).take(number).reversed().forEach { (server, addr) ->
            store.edit { it.bind(server.info(key), listOf(SavedAddress(addr, true)), Vault { aes }.encrypt(server.id, key)!!, null, 123) }
        }
        source = LiveSource(store, vault, router, network, test.backgroundScope, { checks },
            noticesAllowed = { allowed }, now = { now }, elapsed = { test.currentTime })
        test.runCurrent()
        if (online) resume()
    }

    fun resume() {
        job = test.backgroundScope.launch { source.live() }
        test.runCurrent()
        await { state.machines.isEmpty() || !machine.loading }
    }

    fun send(action: Action) { source.send(action); test.runCurrent() }
    fun tick(ms: Long) { test.advanceTimeBy(ms); test.runCurrent() }
    fun await(condition: () -> Boolean) {
        // 只等本机套接字和密钥库返回，不让测试时钟在网络线程回调之前跑到下一轮。
        val deadline = System.nanoTime() + 3_000_000_000
        while (!condition()) {
            check(System.nanoTime() < deadline) { "等待超时，已收到 ${main.requests}，${other.requests}" }
            LockSupport.parkNanos(500_000)
            test.runCurrent()
        }
    }
    override fun close() {
        if (::job.isInitialized) job.cancel()
        test.runCurrent()
        main.close()
        other.close()
    }
}
