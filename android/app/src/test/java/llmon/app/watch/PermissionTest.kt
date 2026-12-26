package llmon.app.watch

import android.Manifest
import android.app.Activity
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.ComponentActivity
import java.io.File
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.*
import llmon.app.data.Store
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalCoroutinesApi::class)
class PermissionTest {
    private val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
    private val shadow = shadowOf(activity)
    private val permission = Manifest.permission.POST_NOTIFICATIONS

    @After fun reset() { Dispatchers.resetMain() }

    private fun TestScope.ask(store: Store, allow: Boolean): Deferred<Unit> {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        shadowOf(activity.application).denyPermissions(permission)
        val result = async { activity.askForNotices(store) }
        runCurrent()
        assertEquals(listOf(permission), shadow.lastRequestedPermission.requestedPermissions.toList())
        val request = shadow.nextStartedActivityForResult
        assertEquals(shadow.lastRequestedPermission.requestCode, request.requestCode)
        assertNull(shadow.peekNextStartedActivityForResult())
        if (allow) shadowOf(activity.application).grantPermissions(permission)
        activity.activityResultRegistry.dispatchResult(request.requestCode, allow)
        runCurrent()
        return result
    }

    @Test fun declineNoticesStopsThere() = runTest {
        val store = Store(File(activity.noBackupFilesDir, "permission.json"), backgroundScope)
        ask(store, false).await()
        assertFalse(store.data.first().askedBackground)
        assertNull(shadow.peekNextStartedActivityForResult())
    }

    @Test fun grantNoticesThenDeclineBackgroundOnlyOnce() = runTest {
        val store = Store(File(activity.noBackupFilesDir, "permission.json"), backgroundScope)
        val granted = ask(store, true)
        assertTrue(store.data.first().askedBackground)
        val background = shadow.nextStartedActivityForResult
        assertEquals(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, background.intent.action)
        assertEquals("package:${activity.packageName}", background.intent.dataString)
        assertFalse(granted.isCompleted)
        activity.activityResultRegistry.dispatchResult(background.requestCode, Activity.RESULT_CANCELED, null)
        granted.await()
        activity.askForNotices(store)
        assertNull(shadow.peekNextStartedActivityForResult())

        shadowOf(activity.getSystemService(PowerManager::class.java)).setIgnoringBatteryOptimizations(activity.packageName, true)
        store.edit { it.copy(askedBackground = false) }
        activity.askForNotices(store)
        assertNull(shadow.peekNextStartedActivityForResult())
        assertFalse(store.data.first().askedBackground)
    }
}
