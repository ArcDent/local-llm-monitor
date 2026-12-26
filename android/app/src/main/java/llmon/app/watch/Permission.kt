package llmon.app.watch

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import llmon.app.data.Store

/** 先申请通知权限，允许后接着申请后台运行，都问完才返回。 */
suspend fun ComponentActivity.askForNotices(store: Store) = withContext(Dispatchers.Main.immediate) {
    val permission = Manifest.permission.POST_NOTIFICATIONS
    if (checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED &&
        !request(RequestPermission(), permission)) return@withContext
    if (getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)) return@withContext

    // 先记下来，即使在系统窗口里退出软件，下次也不再问。
    var ask = false
    store.edit {
        ask = !it.askedBackground
        it.copy(askedBackground = true)
    }
    if (ask) {
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.fromParts("package", packageName, null))
        try {
            request(StartActivityForResult(), intent)
        } catch (_: ActivityNotFoundException) {
            // 有的手机去掉了这个系统窗口，设置里还能打开电池设置。
        }
    }
}

private suspend fun <I, O> ComponentActivity.request(contract: ActivityResultContract<I, O>, input: I): O {
    val answer = CompletableDeferred<O>()
    val launcher = activityResultRegistry.register(UUID.randomUUID().toString(), contract) { answer.complete(it) }
    try {
        launcher.launch(input)
        return answer.await()
    } finally {
        launcher.unregister()
    }
}
