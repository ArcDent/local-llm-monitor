package llmon.app.update

import android.app.Application
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import llmon.app.core.Network
import llmon.app.ui.Update
import llmon.app.ui.UpdateStep
import llmon.app.ui.UpdateStep.*
import java.io.File
import java.io.IOException
import java.util.UUID

/** 随 Application 创建一次，画面和系统回调在主线程共用同一份状态。 */
class Updater internal constructor(
    context: Context, private val network: StateFlow<Network>, private val busy: () -> Boolean,
    private val source: Releases, private val io: CoroutineDispatcher = Dispatchers.IO,
    private val now: () -> Long = System::currentTimeMillis,
    private val enqueue: (OneTimeWorkRequest) -> Unit = { WorkManager.getInstance(context).enqueue(it) },
) {
    constructor(context: Context, network: StateFlow<Network>, busy: () -> Boolean) :
        this(context.applicationContext, network, busy, Releases(site = releaseSite(context)))

    internal companion object {
        var current: Updater? = null
            private set
    }

    private val app = context.applicationContext as Application
    private val installer = Install(app)
    private val installed = app.packageManager.getPackageInfo(app.packageName, PackageManager.PackageInfoFlags.of(0))
    private val prefs = app.getSharedPreferences("update", Context.MODE_PRIVATE)
    private val file = File(app.noBackupFilesDir, apkName)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val changes = MutableStateFlow(Update())
    val state: StateFlow<Update> = changes
    private var release: Release? = null
    private var checking = false
    private var auto = false
    private var cellular = false
    private var permissionForInstall = false
    private var work: UUID? = null
    private var transfer: Transfer? = null
    private var watcher: Job? = null

    init {
        current = this
        if (!prefs.contains("installed")) prefs.edit().putLong("installed", installed.longVersionCode).apply()
        val tag = prefs.getString("tag", null)
        val sum = prefs.getString("sum", null)
        if (tag != null && sum != null && (versionCode(tag) ?: 0) > installed.longVersionCode) {
            release = Release(tag, prefs.getLong("bytes", 0), sum)
            cellular = prefs.getBoolean("cellular", false)
            permissionForInstall = prefs.getBoolean("permissionForInstall", false)
            changes.value = snapshot(savedStep())
        } else if (tag != null) {
            forget()
        }
    }

    private fun savedStep(): UpdateStep {
        val step = UpdateStep.valueOf(prefs.getString("step", AVAILABLE.name)!!)
        return if (step == READY && !file.exists()) CUT else step
    }

    private fun snapshot(step: UpdateStep): Update {
        val item = release ?: return Update(step)
        return Update(step, item.tag, item.size, file.length(), prefs.getBoolean("seen.${item.tag}", false))
    }

    private fun show(step: UpdateStep) {
        // 进程重建不能沿用用户上次允许的下载或安装动作。
        val saved = when (step) {
            LOADING, VERIFYING -> CUT
            INSTALLING -> READY
            else -> step
        }
        val edit = prefs.edit().putString("step", saved.name)
        if (step == NOT_ALLOWED) {
            edit.putBoolean("permissionForInstall", permissionForInstall).putBoolean("cellular", cellular)
        }
        // 授权页可能杀进程；任务也可能在写盘之前就被系统接管。
        if (step == NOT_ALLOWED || step == LOADING || saved == READY) edit.commit() else edit.apply()
        changes.value = snapshot(step)
    }

    private fun forget() {
        release = null
        file.delete()
        prefs.edit().remove("tag").remove("validator").remove("step").apply()
    }

    fun check(manual: Boolean) {
        val before = state.value.step
        if (before in setOf(LOADING, VERIFYING, INSTALLING)) return
        if (checking) {
            // 自动检查期间手动点了检查，就把这次结果显示给用户。
            if (manual) changes.value = Update(CHECKING)
            return
        }
        if (!manual) {
            if (before !in setOf(IDLE, LATEST, AVAILABLE, SOURCE_DOWN, OFFLINE)) return
            val time = now()
            if (prefs.contains("checked") && time - prefs.getLong("checked", 0) < 86_400_000L) return
            prefs.edit().putLong("checked", time).apply()
        }
        checking = true
        if (manual) changes.value = Update(CHECKING)
        scope.launch {
            try {
                if (network.value == Network.NONE) throw IOException()
                val next = withContext(io) { source.latest(installed.longVersionCode) }
                val requested = state.value.step == CHECKING
                if (!requested && state.value.step != before) return@launch
                if (next != release) {
                    forget()
                    release = next
                    if (next != null) prefs.edit().putString("tag", next.tag).putLong("bytes", next.size)
                        .putString("sum", next.sum).apply()
                }
                changes.value = if (next != null) snapshot(savedStep()) else Update(if (requested) LATEST else IDLE)
            } catch (_: IOException) {
                if (state.value.step == CHECKING) changes.value = Update(if (network.value == Network.NONE) OFFLINE else SOURCE_DOWN)
            } finally {
                checking = false
            }
        }
    }

    fun seen() {
        val update = state.value
        if (update.version.isEmpty() || update.seen) return
        prefs.edit().putBoolean("seen.${update.version}", true).apply()
        changes.value = update.copy(seen = true)
    }

    fun download() {
        if (state.value.step !in setOf(AVAILABLE, PAUSED, CUT, NO_SPACE, BAD_SUM)) return
        auto = true
        cellular = network.value == Network.CELLULAR
        permissionForInstall = false
        if (!installer.allowed) show(NOT_ALLOWED) else start()
    }

    fun back() {
        if (state.value.step != NOT_ALLOWED || !installer.allowed) return
        if (permissionForInstall) beginInstall() else start()
    }

    private fun start() {
        val item = release ?: return
        if (network.value == Network.NONE) {
            if (state.value.step != AVAILABLE) return show(CUT)
            changes.value = Update(OFFLINE)
            return
        }
        if (network.value == Network.CELLULAR && !cellular) return show(PAUSED)
        val task = OneTimeWorkRequestBuilder<Download>().build()
        val pending = Transfer(source, item, file, prefs, cellular)
        transfer = pending
        work = task.id
        watcher = scope.launch { network.collect(pending::network) }
        show(LOADING)
        enqueue(task)
    }

    fun cancel() {
        if (state.value.step !in setOf(LOADING, PAUSED, CUT, NO_SPACE)) return
        watcher?.cancel()
        transfer?.stop(AVAILABLE)
        transfer = null
        work?.let { WorkManager.getInstance(app).cancelWorkById(it) }
        work = null
        file.delete()
        prefs.edit().remove("validator").apply()
        show(AVAILABLE)
    }

    internal suspend fun runDownload(id: UUID, attempts: Int) {
        val pending = transfer ?: return
        if (work != id) return
        try {
            if (attempts != 0) {
                pending.stop(CUT)
                return show(CUT)
            }
            val result = withContext(io) {
                pending.fetch { got ->
                    scope.launch {
                        if (work == id && state.value.step == LOADING) changes.value = state.value.copy(gotBytes = got)
                    }
                }
            }
            if (work != id) return
            watcher?.cancel()
            if (result != VERIFYING) return show(result)
            show(VERIFYING)
            val verified = withContext(io) { Check.apk(app, file, release?.sum) }
            if (work != id) return
            if (verified != READY) return show(verified)
            beginInstall()
        } catch (e: CancellationException) {
            if (work == id) show(CUT)
            throw e
        } finally {
            if (work == id) {
                watcher?.cancel()
                work = null
                transfer = null
            }
        }
    }

    fun leave() { auto = false }

    fun install() {
        if (state.value.step != READY) return
        auto = true
        beginInstall()
    }

    private fun canInstall() = auto && installer.foreground && !busy()

    private fun beginInstall() {
        if (!canInstall()) {
            show(READY)
            if (!installer.foreground) installer.notifyReady()
            return
        }
        permissionForInstall = true
        if (!installer.allowed) return show(NOT_ALLOWED)
        show(INSTALLING)
        scope.launch {
            val result = withContext(io) {
                if (Check.matches(file, release?.sum)) installer.submit(file, ::canInstall) else {
                    file.delete()
                    BAD_SUM
                }
            }
            if (result != INSTALLING) show(result)
            if (result == READY && !installer.foreground) installer.notifyReady()
        }
    }

    internal fun result(intent: Intent) { installer.result(intent)?.let(::show) }

    fun updatedTo(): String? {
        if (prefs.getLong("installed", 0) >= installed.longVersionCode) return null
        prefs.edit().putLong("installed", installed.longVersionCode).commit()
        return installed.versionName?.let { "v${it.removePrefix("v")}" }
    }
}
