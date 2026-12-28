package llmon.app.data

import android.content.Context
import androidx.datastore.core.CorruptionException
import androidx.datastore.core.DataStoreFactory
import androidx.datastore.core.Serializer
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import llmon.app.core.*
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Files

@Serializable
data class SavedAddress(val url: String, val connected: Boolean = false)

@Serializable
data class SavedMachine(
    val id: String, val name: String, val scope: Scope, val version: String,
    val addresses: List<SavedAddress>, val ciphertext: Ciphertext, val keyId: String,
    val fingerprint: String? = null, val connectedAt: Long? = null, val checkedAt: Long? = null,
    val colors: Map<String, Int> = emptyMap(), val dismissed: Set<String> = emptySet(),
) {
    fun unlock(vault: Vault) = Unlocked(vault.decrypt(id, ciphertext))
}

class Unlocked(val secret: Secret?) {
    val trouble = if (secret == null) Trouble.KEY else Trouble.NONE
}

data class Snapshot(
    val machines: List<SavedMachine> = emptyList(), val current: String? = null, val prefs: Prefs = Prefs(),
    val memory: Memory = Memory(), val askedBackground: Boolean = false,
) {
    fun bind(info: Wire.Info, addresses: List<SavedAddress>, ciphertext: Ciphertext,
             fingerprint: String?, now: Long): Snapshot {
        if (addresses.size !in 1..5 || addresses.none { it.connected } || addresses.distinctBy { it.url }.size != addresses.size)
            return this
        val old = machines.find { it.id == info.machineId }
        val saved = SavedMachine(info.machineId, info.hostname, info.scope, info.version, addresses, ciphertext,
            info.keyId, fingerprint, now)
        if (old == null) return copy(machines = machines + saved, current = saved.id)
        val connected = old.addresses.filter { it.connected }.map { it.url }
        val updated = saved.copy(checkedAt = old.checkedAt, colors = old.colors, dismissed = old.dismissed,
            fingerprint = fingerprint ?: old.fingerprint.takeIf { old.keyId == info.keyId },
            addresses = addresses.map { if (it.url in connected) it.copy(connected = true) else it })
        return update(old.id) { updated }.copy(current = old.id)
    }

    fun update(id: String, change: (SavedMachine) -> SavedMachine) =
        copy(machines = machines.map { if (it.id == id) change(it) else it })

    fun changeKey(id: String, info: Wire.Info, ciphertext: Ciphertext, fingerprint: String?): Snapshot {
        if (info.machineId != id) return this
        return update(id) {
            it.copy(ciphertext = ciphertext, keyId = info.keyId, scope = info.scope,
                fingerprint = fingerprint, name = info.hostname, version = info.version)
        }
    }

    fun changeAddresses(id: String, addresses: List<Address>): Snapshot {
        val urls = addresses.map { it.url }
        if (urls.size !in 1..5 || urls.distinct().size != urls.size) return this
        return update(id) { machine ->
            val previous = machine.addresses.associateBy { it.url }
            machine.copy(addresses = urls.map { previous[it] ?: SavedAddress(it) })
        }
    }

    fun unbind(id: String): Snapshot {
        val remaining = machines.filterNot { it.id == id }
        return copy(machines = remaining, current = if (current == id) remaining.firstOrNull()?.id else current,
            memory = Memory(memory.machines - id))
    }
}

@Serializable
private data class Settings(val muted: Set<AlertKind> = emptySet(), val hotAt: Int = 85, val look: Look = Look.SYSTEM,
                            val metrics: List<String>? = null, val metricRange: String = "15m")

@Serializable
private data class Document(
    val format: Int = 1, val machines: List<SavedMachine> = emptyList(), val current: String? = null,
    val prefs: Settings = Settings(), val memory: JsonObject = JsonObject(emptyMap()), val askedBackground: Boolean = false,
)

private object SnapshotJson : Serializer<Snapshot> {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    override val defaultValue = Snapshot()

    override suspend fun readFrom(input: InputStream): Snapshot {
        val text = input.readBytes().decodeToString()
        return try {
            val doc = json.decodeFromString<Document>(text)
            with(doc) {
                val metrics = prefs.metrics?.mapNotNull { key -> MetricId.entries.find { it.key == key } } ?: DEFAULT_METRICS
                val range = MetricRange.entries.find { it.apiValue == prefs.metricRange } ?: MetricRange.M15
                Snapshot(machines, current, Prefs(prefs.muted, prefs.hotAt, prefs.look, metrics, range),
                    Memory.decode(memory.toString()), askedBackground)
            }
        } catch (_: RuntimeException) {
            throw CorruptionException("无法读取绑定和设置")
        }
    }

    override suspend fun writeTo(t: Snapshot, output: OutputStream) {
        val prefs = with(t.prefs) { Settings(muted, hotAt, look, metrics.map { it.key }, metricRange.apiValue) }
        val doc = Document(machines = t.machines, current = t.current, prefs = prefs,
            memory = json.parseToJsonElement(t.memory.encode()).jsonObject, askedBackground = t.askedBackground)
        output.write(json.encodeToString(doc).encodeToByteArray())
    }
}

class Store internal constructor(file: File, scope: CoroutineScope) {
    companion object {
        private var instance: Store? = null

        @Synchronized fun get(context: Context): Store = instance ?: Store(
            File(context.noBackupFilesDir, "llmon.json"), CoroutineScope(Dispatchers.IO + SupervisorJob())
        ).also { instance = it }
    }

    private val store = DataStoreFactory.create(SnapshotJson, scope = scope,
        corruptionHandler = ReplaceFileCorruptionHandler {
            // 保留原文件失败时不允许空数据覆盖它。
            val backup = File(file.parentFile, "${file.name}.${System.currentTimeMillis()}.broken")
            Files.move(file.toPath(), backup.toPath())
            Snapshot()
        }, produceFile = { file })

    val data = store.data
    suspend fun edit(change: (Snapshot) -> Snapshot): Snapshot = store.updateData { change(it) }
}
