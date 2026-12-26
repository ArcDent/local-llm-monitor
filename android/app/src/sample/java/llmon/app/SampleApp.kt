package llmon.app

import android.app.Application
import android.os.SystemClock
import androidx.compose.runtime.*
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import llmon.app.ui.Host
import llmon.app.ui.Place
import llmon.app.ui.frame.Nav

private data class SceneSlot(val token: Long, val place: Place)

class SampleApp : Application(), AppHost {
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val bootElapsed = SystemClock.elapsedRealtime()
    private val slot = MutableStateFlow(SceneSlot(0L, Place()))
    private val baseTime: Long by lazy {
        runCatching {
            val text = assets.open("index.json").bufferedReader().use { it.readText() }
            Json.parseToJsonElement(text).jsonObject.getValue("now").jsonPrimitive.long
        }.getOrElse { System.currentTimeMillis() }
    }

    val source: FakeSource by lazy {
        val fake = FakeSource(
            readAsset = { path -> assets.open(path).bufferedReader().use { it.readText() } },
            prefsStore = SharedPrefsStore(this),
            scope = appScope,
            now = { clockNow() },
        )
        val initialPlace = fake.load("daily")
        slot.value = SceneSlot(1L, initialPlace)
        fake
    }

    private val sampleClock: Clock by lazy {
        val zone = ZoneId.of("Asia/Shanghai")
        object : Clock() {
            override fun getZone(): ZoneId = zone
            override fun withZone(z: ZoneId): Clock = this
            override fun instant(): Instant = Instant.ofEpochMilli(clockNow())
        }
    }

    private fun clockNow(): Long = baseTime + (SystemClock.elapsedRealtime() - bootElapsed)

    fun selectScene(sceneId: String) {
        val place = source.load(sceneId)
        slot.value = SceneSlot(slot.value.token + 1L, place)
    }

    @Composable
    override fun Content() {
        val current by slot.collectAsState()
        val nav = remember(current.token) { Nav(current.place) }
        Host(source, nav, sampleClock)
    }
}
