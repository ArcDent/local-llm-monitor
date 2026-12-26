package llmon.app.update

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.*
import androidx.work.OneTimeWorkRequest
import androidx.work.testing.TestListenableWorkerBuilder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import llmon.app.core.Network
import llmon.app.ui.UpdateStep.*
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowPackageManager
import org.robolectric.shadows.ShadowSigningInfo
import org.robolectric.shadows.ShadowSystemClock
import java.io.File
import java.security.MessageDigest
import java.time.Duration
import java.util.concurrent.TimeUnit

// Robolectric 的 setPackageArchiveInfo 只覆盖旧的 Int 参数，补上 Android 13 起的重载。
@Implements(PackageManager::class)
class ArchiveManager : ShadowPackageManager() {
    companion object {
        @Suppress("DEPRECATION")
        @JvmStatic @Implementation
        fun getPackageArchiveInfo(path: String, flags: PackageManager.PackageInfoFlags): PackageInfo? =
            RuntimeEnvironment.getApplication().packageManager.getPackageArchiveInfo(path, flags.value.toInt())
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(shadows = [ArchiveManager::class])
class UpdateTest {
    private val app = RuntimeEnvironment.getApplication()
    private val pm = shadowOf(app.packageManager)
    private val file = File(app.noBackupFilesDir, apkName)
    private val server = MockWebServer()
    private val network = MutableStateFlow(Network.WIFI)
    private var time = 0L
    private var busy = false
    private lateinit var task: OneTimeWorkRequest
    private lateinit var updater: Updater
    private val state get() = updater.state.value
    private val source = Releases(OkHttpClient.Builder().addInterceptor { chain ->
        val request = chain.request()
        assertTrue(request.url.isHttps)
        assertTrue(request.url.host in setOf("github.com", "release-assets.githubusercontent.com"))
        chain.proceed(request.newBuilder().url(server.url(request.url.encodedPath)).build())
    }.build())
    private val sum = MessageDigest.getInstance("SHA-256").digest("abcdef".toByteArray()).toHexString()
    private val checksums = "$sum  $apkName\n"

    private fun create() {
        updater = Updater(app, network, { busy }, source, Dispatchers.Main.immediate, { time }) { task = it }
    }

    private fun signer(key: String) = SigningInfo().also {
        Shadow.extract<ShadowSigningInfo>(it).setSignatures(arrayOf(Signature(key.toByteArray())))
    }

    private fun archive(name: String = app.packageName, version: Long = 4_000, key: String? = "current") {
        pm.setPackageArchiveInfo(file.path, PackageInfo().apply {
            packageName = name
            longVersionCode = version
            signingInfo = key?.let(::signer)
        })
    }

    @Before fun setup() {
        server.start()
        pm.getInternalMutablePackageInfo(app.packageName).apply {
            signingInfo = signer("current")
            longVersionCode = 3_000
        }
        pm.setCanRequestPackageInstalls(true)
        archive()
        create()
    }

    @After fun close() { server.close() }

    private fun response(code: Int = 200, body: String = "", vararg headers: Pair<String, Any>) {
        val builder = MockResponse.Builder().code(code).body(body)
        headers.forEach { (name, value) -> builder.setHeader(name, value) }
        server.enqueue(builder.build())
    }

    private fun tag(version: String = "v0.4.0") = response(302, "", "Location" to
        "https://github.com/ArcDent/local-llm-monitor/releases/tag/$version")

    private fun release() {
        tag()
        response(200, "", "Content-Length" to 6)
        response(body = checksums)
    }

    private fun checkAndStart() {
        release()
        updater.check(true)
        assertEquals(AVAILABLE, state.step)
        assertEquals(6L, state.totalBytes)
        updater.download()
    }

    private fun runTask(attempt: Int = 0) {
        val worker = TestListenableWorkerBuilder.from(app, Download::class.java)
            .setId(task.id).setRunAttemptCount(attempt).build()
        runBlocking { worker.doWork() }
    }

    private fun request() = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS))

    @Test fun skipsPrereleaseAndOldVersions() {
        for (version in listOf("v0.4.0-rc1", "v0.003.000", "v0.2.999", "v0.1000.0")) {
            tag(version)
            assertNull(source.latest(3_000))
        }
        assertEquals(1_002_003L, versionCode("v1.2.3"))
    }

    @Test fun noApkOrSums() {
        tag()
        response(404)
        assertNull(source.latest(1))
        tag()
        response(200, "", "Content-Length" to 6)
        response(404)
        assertNull(source.latest(1))
        tag()
        response(200, "", "Content-Length" to 6)
        response(body = "$sum  other.apk")
        assertNull(source.latest(1))
    }

    @Test fun onlyGithubAndAnonymousHeaders() {
        tag()
        response(302, "", "Location" to "https://release-assets.githubusercontent.com/asset")
        response(200, "", "Content-Length" to 6)
        response(body = checksums)
        updater.check(true)
        assertEquals("v0.4.0", state.version)
        updater.download()
        response(body = "abcdef")
        runTask()
        for (path in listOf("latest", "download/v0.4.0/$apkName", "/asset", "download/v0.4.0/SHA256SUMS", "download/v0.4.0/$apkName")) {
            val req = request()
            assertEquals(if (path == "/asset") path else "/ArcDent/local-llm-monitor/releases/$path", req.target)
            assertEquals(setOf("Host", "Connection", "User-Agent", "Accept-Encoding"), req.headers.names())
            assertEquals("arcLLMon", req.headers["User-Agent"])
        }
        tag()
        response(302, "", "Location" to "https://release-assets.githubusercontent.com.example.org/other")
        updater.check(true)
        assertEquals(SOURCE_DOWN, state.step)
        assertEquals(7, server.requestCount)
    }

    @Test fun dailyLimitManualAndSeenSurviveRestart() {
        release()
        updater.check(false)
        assertFalse(state.seen)
        updater.seen()
        create()
        updater.check(false)
        assertEquals(3, server.requestCount)
        release()
        updater.check(true)
        assertTrue(state.seen)
        assertEquals(6, server.requestCount)
        time += 86_400_000
        release()
        updater.check(false)
        assertEquals(9, server.requestCount)
        assertTrue(state.seen)
    }

    @Test fun manualErrorsAndSilentAutoFailure() {
        response(429)
        updater.check(false)
        assertEquals(IDLE, state.step)
        response(403)
        updater.check(true)
        assertEquals(SOURCE_DOWN, state.step)
        network.value = Network.NONE
        updater.check(true)
        assertEquals(OFFLINE, state.step)
    }

    private fun interrupted() {
        checkAndStart()
        server.enqueue(MockResponse.Builder().body("abc").setHeader("Content-Length", 6)
            .setHeader("ETag", "\"one\"").onResponseEnd(SocketEffect.CloseSocket()).build())
        runTask()
        assertEquals(CUT, state.step)
        assertEquals("abc", file.readText())
        repeat(4) { request() }
    }

    @Test fun resumeWithValidator() {
        interrupted()
        create()
        updater.download()
        response(206, "def", "Content-Range" to "bytes 3-5/6", "ETag" to "\"one\"")
        runTask()
        val req = request()
        assertEquals("bytes=3-", req.headers["Range"])
        assertEquals("\"one\"", req.headers["If-Range"])
        assertEquals("abcdef", file.readText())
        assertEquals(READY, state.step)
    }

    @Test fun changedFileReplacesPartial() {
        interrupted()
        updater.download()
        response(200, "abcdef", "ETag" to "\"two\"")
        runTask()
        assertEquals("abcdef", file.readText())
        assertEquals(READY, state.step)
    }

    @Test fun pausesOnCellularUntilUserContinues() {
        interrupted()
        updater.download()
        network.value = Network.CELLULAR
        runTask()
        assertEquals(PAUSED, state.step)
        assertEquals(4, server.requestCount)
        updater.download()
        response(206, "def", "Content-Range" to "bytes 3-5/6")
        runTask()
        assertEquals(READY, state.step)
    }

    @Test fun cellularStopsActiveStream() = runBlocking {
        val bytes = "a".repeat(128 * 1024)
        response(body = bytes)
        val transfer = Transfer(source, Release("v0.4.0", bytes.length.toLong(), sum), file,
            app.getSharedPreferences("update", 0), false)
        ShadowSystemClock.advanceBy(Duration.ofMillis(100))
        val result = transfer.fetch { transfer.network(Network.CELLULAR) }
        assertEquals(PAUSED, result)
        assertTrue(file.length() in 1L until bytes.length.toLong())
    }

    @Test fun cancelDiscardsPartial() {
        interrupted()
        updater.cancel()
        assertFalse(file.exists())
        assertEquals(AVAILABLE, state.step)
    }

    @Test fun rerunWithoutUserIsCut() {
        checkAndStart()
        runTask(1)
        assertEquals(CUT, state.step)
        updater.download()
        create()
        runTask()
        assertEquals(CUT, state.step)
        assertEquals(3, server.requestCount)
    }

    @Test fun notEnoughSpace() {
        checkAndStart()
        response(200, "", "Content-Length" to Long.MAX_VALUE)
        runTask()
        assertEquals(NO_SPACE, state.step)
    }

    private fun verify(expected: String? = sum) = Check.apk(app, file.apply { writeText("abcdef") }, expected)

    @Test fun wrongDigestDeletesFile() {
        assertEquals(BAD_SUM, verify("0".repeat(64)))
        assertFalse(file.exists())
    }

    @Test fun missingEntry() = assertEquals(BAD_SUM, verify(Check.sum("$sum  $apkName.bak")))
    @Test fun wrongPackage() { archive(name = "other"); assertEquals(BAD_SUM, verify()) }
    @Test fun notNewer() { archive(version = 3_000); assertEquals(BAD_SUM, verify()) }
    @Test fun wrongSigner() { archive(key = "other"); assertEquals(BAD_SIGNATURE, verify()) }
    @Test fun missingSigner() { archive(key = null); assertEquals(BAD_SIGNATURE, verify()) }

    @Test fun grantResumesAfterProcessDeath() {
        pm.setCanRequestPackageInstalls(false)
        checkAndStart()
        assertEquals(NOT_ALLOWED, state.step)
        create()
        pm.setCanRequestPackageInstalls(true)
        updater.back()
        assertEquals(LOADING, state.step)
        response(body = "abcdef")
        runTask()
        assertEquals(READY, state.step)
    }

    @Test fun leaveStopsAutoAndManualRechecks() {
        Robolectric.buildActivity(Activity::class.java).setup()
        checkAndStart()
        updater.leave()
        response(body = "abcdef")
        runTask()
        assertEquals(READY, state.step)
        create()
        assertEquals(READY, state.step)
        Robolectric.buildActivity(Activity::class.java).setup()
        file.writeText("broken")
        updater.install()
        assertEquals(BAD_SUM, state.step)
        assertFalse(file.exists())
    }

    @Test fun busyStopsAuto() {
        Robolectric.buildActivity(Activity::class.java).setup()
        checkAndStart()
        busy = true
        response(body = "abcdef")
        runTask()
        assertEquals(READY, state.step)
        assertTrue(app.packageManager.packageInstaller.mySessions.isEmpty())
    }

    @Test fun noNotificationWithoutPermission() {
        shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        checkAndStart()
        response(body = "abcdef")
        runTask()
        assertEquals(READY, state.step)
        assertTrue(shadowOf(app.getSystemService(NotificationManager::class.java)).allNotifications.isEmpty())
    }

    @Test fun silentBackgroundNotification() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        checkAndStart()
        response(body = "abcdef")
        runTask()
        val manager = app.getSystemService(NotificationManager::class.java)
        val notification = shadowOf(manager).allNotifications.single()
        assertEquals("已下载，点按安装", notification.extras.getString(Notification.EXTRA_TITLE))
        assertNull(manager.getNotificationChannel(notification.channelId).sound)
        assertTrue(notification.contentIntent.isImmutable)
        assertEquals(READY, state.step)
    }

    @Test fun foregroundAutoThenSystemCancel() {
        Robolectric.buildActivity(Activity::class.java).setup()
        checkAndStart()
        response(body = "abcdef")
        runTask()
        val id = app.packageManager.packageInstaller.mySessions.single().sessionId
        assertEquals(INSTALLING, state.step)
        val result = Intent("${app.packageName}.install.$id")
        result.putExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_PENDING_USER_ACTION)
            .putExtra(Intent.EXTRA_INTENT, Intent("confirm"))
        InstallResult().onReceive(app, result)
        assertEquals("confirm", shadowOf(app).nextStartedActivity.action)
        result.putExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE_ABORTED)
        InstallResult().onReceive(app, result)
        assertEquals(READY, state.step)
    }

    @Test fun updatedOnce() {
        assertNull(updater.updatedTo())
        pm.getInternalMutablePackageInfo(app.packageName).apply { longVersionCode = 4_000; versionName = "0.4.0" }
        create()
        assertEquals("v0.4.0", updater.updatedTo())
        assertNull(updater.updatedTo())
        create()
        assertNull(updater.updatedTo())
    }
}
