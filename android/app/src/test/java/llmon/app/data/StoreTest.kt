package llmon.app.data

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import llmon.app.core.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import javax.crypto.KeyGenerator
import javax.xml.parsers.DocumentBuilderFactory
import org.w3c.dom.Element

class StoreTest {
    @get:Rule val folder = TemporaryFolder()
    private val secret = Secret("llmon_testkey0_ONLY-A-TEST-KEY")
    private val key = KeyGenerator.getInstance("AES").generateKey()
    private val vault = Vault { key }
    private val info = Wire.Info("a", "one", "v0.3", "v1", secret.keyId, "test", Scope.OPERATE)
    private val domain = Address.Domain("llm.example.org")
    private val addresses = listOf(SavedAddress(domain.url, true))
    private val encrypted = vault.encrypt("a", secret)!!
    private val file get() = File(folder.root, "llmon.json")

    private suspend fun <T> withStore(block: suspend (Store) -> T): T {
        val job = SupervisorJob()
        return try { block(Store(file, CoroutineScope(job + Dispatchers.IO))) } finally { job.cancelAndJoin() }
    }

    @Test fun ciphertextAndLostKey() = runBlocking {
        assertNotEquals(encrypted.value, vault.encrypt("a", secret)!!.value)
        val other = vault.encrypt("b", secret)!!
        assertNull(vault.decrypt("b", encrypted))
        assertNull(vault.decrypt("a", other))
        val prefs = Prefs(setOf(AlertKind.HOT), 90, Look.DARK)
        val memory = Watch.seen(Memory(), "a", listOf("queue"))
        withStore { store ->
            store.edit { it.bind(info, addresses, encrypted, "fp", 1).copy(prefs = prefs, memory = memory, askedBackground = true) }
        }
        assertFalse(file.readText().contains(secret.bearer()))
        withStore { store ->
            val read = store.data.first()
            assertTrue(read.askedBackground)
            assertEquals(prefs, read.prefs)
            assertEquals(memory, read.memory)
            val machine = read.machines.single()
            assertEquals(secret.bearer(), machine.unlock(vault).secret!!.bearer())
            val lost = machine.unlock(Vault { null })
            assertNull(lost.secret)
            assertEquals(Trouble.KEY, lost.trouble)
            assertEquals(addresses, store.data.first().machines.single().addresses)
        }
    }

    @Test fun oldFormatAndCorruption() = runBlocking {
        file.writeText("""{"format":0,"prefs":{"hotAt":99,"new":true},"extra":1}""")
        withStore { assertEquals(99, it.data.first().prefs.hotAt) }
        file.writeText("broken")
        withStore { store ->
            assertEquals(Snapshot(), store.data.first())
            assertEquals("broken", folder.root.listFiles()!!.single { it.extension == "broken" }.readText())
            store.edit { it.copy(askedBackground = true) }
            assertTrue(file.readText().contains("\"format\":1"))
        }
    }

    @Test fun atomicEditsRebindAndRemove() = runBlocking {
        withStore { store ->
            store.edit { it.bind(info, addresses, encrypted, "fp", 1)
                .bind(info.copy(machineId = "b"), addresses, vault.encrypt("b", secret)!!, "other", 2) }
            coroutineScope {
                launch(Dispatchers.IO) { store.edit { it.copy(prefs = Prefs(hotAt = 95), memory = Watch.seen(it.memory, "a", listOf("x"))) } }
                launch(Dispatchers.IO) { store.edit { it.update("a") { m -> m.copy(checkedAt = 3, colors = mapOf("i" to 13), dismissed = setOf("x")) } } }
            }
            val newKey = vault.encrypt("a", Secret("llmon_nextkey0_REPLACEMENT"))!!
            val next = store.edit { it.bind(info.copy(keyId = "nextkey0"), addresses, newKey, "new", 4) }
            assertEquals(listOf("a", "b"), next.machines.map { it.id })
            assertEquals(95, next.prefs.hotAt)
            assertEquals(3L, next.machines.first().checkedAt)
            assertEquals(13, next.machines.first().colors["i"])
            assertEquals(setOf("x"), next.machines.first().dismissed)
            assertEquals(next, next.changeKey("a", info.copy(machineId = "b"), encrypted, null))
            val changed = store.edit { it.changeAddresses("a", listOf(Address.Domain("new.example"), domain)) }
            assertEquals(listOf(false, true), changed.machines.first().addresses.map { it.connected })
            assertEquals(addresses, changed.machines.last().addresses)
            val left = store.edit { it.unbind("a") }
            assertEquals("b", left.current)
            assertEquals("b", left.machines.single().id)
            assertEquals(Memory(), left.memory)
            assertFalse(file.readText().contains(newKey.value))
            assertNull(store.edit { it.unbind("b") }.current)
        }
    }

    @Test fun noBackupOrTransfer() {
        val xml = DocumentBuilderFactory.newInstance().newDocumentBuilder()
        val app = xml.parse(File("src/main/AndroidManifest.xml")).getElementsByTagName("application").item(0) as Element
        assertEquals("false", app.getAttribute("android:allowBackup"))
        assertEquals("false", app.getAttribute("android:usesCleartextTraffic"))
        val name = app.getAttribute("android:dataExtractionRules").removePrefix("@xml/")
        val rules = xml.parse(File("src/main/res/xml/$name.xml"))
        for (section in listOf("cloud-backup", "device-transfer")) {
            val exclusions = (rules.getElementsByTagName(section).item(0) as Element).getElementsByTagName("exclude")
            val domains = (0 until exclusions.length).map { exclusions.item(it) as Element }
                .filter { it.getAttribute("path") == "." }.map { it.getAttribute("domain") }.toSet()
            assertEquals(setOf("file", "root", "database", "sharedpref", "external", "device_file", "device_root",
                "device_database", "device_sharedpref"), domains)
        }
    }

    @Test fun metricKeysAndRangeRoundTrip() = runBlocking {
        file.writeText("""{"prefs":{"hotAt":91}}""")
        withStore { assertEquals(DEFAULT_METRICS, it.data.first().prefs.metrics) }
        file.writeText("""{"prefs":{"metrics":["power","unknown","ttft"],"metricRange":"future"}}""")
        withStore { store ->
            val prefs = store.data.first().prefs
            assertEquals(listOf(MetricId.POWER, MetricId.TTFT), prefs.metrics)
            assertEquals(MetricRange.M15, prefs.metricRange)
            store.edit { it.copy(prefs = prefs.copy(metrics = emptyList(), metricRange = MetricRange.H24)) }
            Unit
        }
        withStore { store ->
            assertTrue(store.data.first().prefs.metrics.isEmpty())
            assertEquals(MetricRange.H24, store.data.first().prefs.metricRange)
        }
    }
}
