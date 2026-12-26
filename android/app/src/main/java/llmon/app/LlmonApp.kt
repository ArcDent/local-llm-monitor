package llmon.app

import android.app.Application
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.SystemClock
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import llmon.app.data.Store
import llmon.app.data.Vault
import llmon.app.live.LiveSource
import llmon.app.net.NetworkWatch
import llmon.app.net.Router
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import llmon.app.update.Updater
import llmon.app.watch.Target
import llmon.app.watch.askForNotices
import llmon.app.watch.checkAll
import llmon.app.watch.startWatching

open class LlmonApp : Application(), AppHost {
    val store by lazy { Store.get(this) }
    val vault by lazy { Vault() }
    val router by lazy { Router() }
    val network by lazy { NetworkWatch(this) }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var updater: Updater
    private var nav by mutableStateOf(Nav())
    private var opening: Job? = null
    private val source by lazy {
        val version = packageManager.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0)).versionName.orEmpty()
        LiveSource(store, vault, router, network.state, scope, ::checkAll, updater, "v${version.removePrefix("v")}",
            { getSystemService(NotificationManager::class.java).areNotificationsEnabled() }, ::open,
            elapsed = SystemClock::elapsedRealtime)
    }

    override fun onCreate() {
        super.onCreate()
        val connection = network.state.map { it.network }.stateIn(scope, SharingStarted.Eagerly, network.state.value.network)
        updater = Updater(this, connection) { source.busy || nav.dirty }
        startWatching(scope)
    }

    internal fun notification(target: Target) {
        opening?.cancel()
        opening = scope.launch { nav = source.navigate(target) }
    }

    private fun open(action: Action) {
        val uri = Uri.parse("package:$packageName")
        val intent = when ((action as? Action.OpenSystemSettings)?.page) {
            SystemPage.NOTICES -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
            SystemPage.BATTERY -> Intent("android.settings.VIEW_ADVANCED_POWER_USAGE_DETAIL", uri)
            SystemPage.INSTALL -> Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, uri)
            SystemPage.CAMERA -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, uri)
            null -> Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/ArcDent/local-llm-monitor/releases"))
        }
        try {
            startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
            if (action is Action.OpenSystemSettings) startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, uri)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    @Composable
    override fun Content() {
        val activity = LocalActivity.current as ComponentActivity
        val owner = rememberCoroutineScope()
        val current = nav
        LaunchedEffect(current) {
            snapshotFlow { current.place }.collectIndexed { count, place ->
                // 用户自己换了页，就不再跳去通知里的那一页。
                if (count > 0) opening?.cancel()
                source.showing(place)
            }
        }
        Host(source, current) { action ->
            if (action is Action.Notices && action.enable) owner.launch {
                activity.askForNotices(store)
                source.send(action)
            } else source.send(action)
        }
    }
}

val Context.llmon get() = applicationContext as LlmonApp
