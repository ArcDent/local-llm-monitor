package llmon.app.watch

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.net.ConnectivityManager
import androidx.work.ListenableWorker
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import javax.crypto.KeyGenerator
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.*
import llmon.app.LlmonApp
import llmon.app.core.*
import llmon.app.data.*
import llmon.app.llmon
import llmon.app.net.*
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.Shadows.shadowOf

/** 真机上系统会在 Application 之前准备好 WorkManager，电脑上要自己准备。 */
class WatchedApp : LlmonApp() {
    override fun onCreate() {
        WorkManagerTestInitHelper.initializeTestWorkManager(this)
        // 软件启动时就会读一次网络，断网要在那之前。
        shadowOf(getSystemService(ConnectivityManager::class.java)).clearAllNetworks()
        super.onCreate()
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(application = WatchedApp::class)
@OptIn(ExperimentalCoroutinesApi::class)
class CheckTest {
    private val app = RuntimeEnvironment.getApplication().llmon.also { shadowOf(it).grantPermissions(Manifest.permission.POST_NOTIFICATIONS) }
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val notices = Notices(app)
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private val store = Store(File(app.noBackupFilesDir, "check.json"), scope)
    private val key = KeyGenerator.getInstance("AES").generateKey()
    private val vault = Vault { key }
    private val machine = SavedMachine("m", "home-linux", Scope.OPERATE, "v1", listOf(SavedAddress("https://m.example")),
        vault.encrypt("m", secret)!!, secret.keyId)
    private val down = Pick(null, emptyList(), null, Trouble.UNREACHABLE, null)
    private val notification get() = manager.activeNotifications.single().notification

    @After fun stop() { scope.cancel() }

    @Test fun uniqueQuarterHourWorkRunsOfflineAndEndsWithLastBinding() = runBlocking {
        val work = WorkManager.getInstance(app)
        val changes = work.getWorkInfosForUniqueWorkFlow("check")
        app.store.edit { Snapshot(machines = listOf(machine), memory = Memory(mapOf("m" to Record(misses = 1)))) }
        val info = withTimeout(5000) { changes.first { it.isNotEmpty() }.single() }
        assertTrue(CheckWorker::class.java.name in info.tags)
        assertEquals(900_000L, info.periodicityInfo!!.repeatIntervalMillis)
        assertEquals(NetworkType.NOT_REQUIRED, info.constraints.requiredNetworkType)
        schedule(app, true)
        assertEquals(info.id, work.getWorkInfosForUniqueWork("check").get().single().id)
        val worker = TestListenableWorkerBuilder.from(app, CheckWorker::class.java).build()
        assertEquals(ListenableWorker.Result.success(), worker.doWork())
        val after = app.store.data.first()
        assertNotNull(after.machines.single().checkedAt)
        assertEquals(0, after.memory.machines.getValue("m").misses)
        assertEquals(Trouble.AWAY, app.checkAll().single().trouble)
        val lost = Checked("m", machine.name, trouble = Trouble.UNREACHABLE)
        notices.apply(Watch.plan(Memory(mapOf("m" to Record(misses = 1))), listOf(lost), Prefs(), 1))
        assertEquals(1, manager.activeNotifications.size)
        app.store.edit { it.unbind("m") }
        withTimeout(5000) { changes.first { it.singleOrNull()?.state == WorkInfo.State.CANCELLED } }
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun parallelMachinesHaveTenSecondsEachAndRoundsWaitTheirTurn() = runTest {
        store.edit { Snapshot(machines = listOf(machine, machine.copy(id = "b"))) }
        val starts = mutableListOf<Long>()
        suspend fun round() = runChecks(store, notices) {
            starts += currentTime
            if (it.id == "m") awaitCancellation()
            down.copy(trouble = Trouble.DOMAIN)
        }
        val first = async { round() }
        val next = async { round() }
        for (round in listOf(first, next)) assertEquals(listOf(Trouble.UNREACHABLE, Trouble.DOMAIN), round.await().map { it.trouble })
        assertEquals(listOf(0L, 0L, 10_000L, 10_000L), starts)
        assertEquals(20_000L, currentTime)
        assertTrue(store.data.first().machines.all { it.checkedAt != null })
        assertEquals("连不上 home-linux", notification.extras.getString(Notification.EXTRA_TITLE))
    }

    @Test fun slowAnswersAreNotALostConnection() = runTest {
        store.edit { Snapshot(machines = listOf(machine), memory = Memory(mapOf("m" to Record(misses = 1)))) }
        // 只接连接，不回应。
        ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { silent ->
            val address = Address.Direct("127.0.0.1", silent.localPort, Via.LAN)
            val info = Wire.Info("m", machine.name, "v1", "v1", secret.keyId, "test", Scope.OPERATE)
            val route = Route(address, info, Link().open(address, secret, "pin", "m"), null)
            val result = runChecks(store, notices) { Pick(route, emptyList(), null, Trouble.NONE, null) }
            assertEquals(Trouble.NONE, result.single().trouble)
        }
        assertEquals(10_000L, currentTime)
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun unbindDuringCheckDiscardsResultAndKeepsNewBinding() = runBlocking {
        store.edit { Snapshot(machines = listOf(machine), memory = Memory(mapOf("m" to Record(misses = 1)))) }
        val results = runChecks(store, notices) {
            store.edit { it.unbind("m").copy(machines = listOf(machine.copy(id = "b")), memory = Watch.seen(Memory(), "b", listOf("x"))) }
            down
        }
        val state = store.data.first()
        assertTrue(results.isEmpty())
        assertEquals("b", state.machines.single().id)
        assertNull(state.machines.single().checkedAt)
        assertEquals(Watch.seen(Memory(), "b", listOf("x")), state.memory)
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun deniedPermissionStillSavesAndLostKeyIsNotAFailedConnection() = runBlocking {
        shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        store.edit { Snapshot(machines = listOf(machine)) }
        repeat(2) { runChecks(store, notices) { down } }
        assertEquals(AlertKind.LOST, store.data.first().memory.machines.getValue("m").active.single().kind)
        assertTrue(manager.activeNotifications.isEmpty())
        val result = runChecks(store, notices) { it.pick(Vault { null }, Router(), local) }
        assertEquals(Trouble.KEY, result.single().trouble)
        assertEquals(0, store.data.first().memory.machines.getValue("m").misses)
    }

    @Test fun lostThenRecoveredAndPartialReadingsOverTls() = runBlocking {
        store.edit { Snapshot(machines = listOf(machine)) }
        runChecks(store, notices) { down }
        assertTrue(manager.activeNotifications.isEmpty())
        runChecks(store, notices) { down }
        assertEquals(0, notification.flags and Notification.FLAG_ONLY_ALERT_ONCE)
        val cert = HeldCertificate.Builder().build()
        val pin = fingerprint(cert.certificate.publicKey.encoded)
        val replies = mutableMapOf("alerts" to """{"checked_at":1,"complete":true}""",
            "instances" to """{"instances":[{"id":"a","state":"starting"}]}""")
        MockWebServer().use { server ->
            server.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory())
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val body = replies[request.url.encodedPath.removePrefix("/api/v1/")]
                    return if (body == null) MockResponse(code = 503) else MockResponse.Builder().body(body).build()
                }
            }
            server.start()
            val address = Address.Direct("127.0.0.1", server.port, Via.LAN)
            val info = Wire.Info("m", machine.name, "v1", "v1", secret.keyId, "test", Scope.OPERATE)
            val router = Router { _, key, id, _, _ -> Reply.Ok(Route(address, info, Link().open(address, key, pin, id), pin)) }
            suspend fun read() = runChecks(store, notices) { it.pick(vault, router, local) }.single()
            val result = read()
            assertEquals(setOf("a"), result.restarting)
            assertTrue(result.gpus.isEmpty())
            val saved = store.data.first().machines.single()
            assertEquals(pin, saved.fingerprint)
            assertTrue(saved.checkedAt!! > 1)
            assertEquals("home-linux 已恢复", notification.extras.getString(Notification.EXTRA_TITLE))
            assertTrue(notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
            replies.remove("alerts")
            replies["metrics/latest"] = """{"ts":1,"gpus":[{"id":"g","index":0,"temperature_c":87}]}"""
            assertNull(read().alerts)
            assertEquals("home-linux 显卡温度过高", notification.extras.getString(Notification.EXTRA_TITLE))
        }
    }
}
