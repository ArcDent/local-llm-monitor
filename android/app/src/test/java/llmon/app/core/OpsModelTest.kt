package llmon.app.core

import kotlinx.coroutines.runBlocking
import llmon.app.buildPreviewCommand
import llmon.app.net.Reply
import llmon.app.net.strataModels
import llmon.app.net.stubApi
import org.junit.Assert.*
import org.junit.Test

class OpsModelTest {
    @Test fun activeTasksIncludeRollback() {
        val task = BgTask("prepare:1", "prepare", "模型", "queued")
        for (s in listOf("queued", "running", "rolling_back")) assertTrue(task.copy(state = s).isActive)
        for (s in listOf("done", "failed", "cancelled", "rolled_back", "interrupted")) {
            assertFalse(task.copy(state = s).isActive)
            assertEquals(s == "failed", task.copy(state = s).isFailed)
        }
    }

    @Test fun editingDoesNotPrintValues() {
        val arg = ArgEntry("--api-key", "sensitive")
        val multi = ArgEntry("--keys", values = listOf("sensitive"))
        val env = EnvPair("TOKEN", "sensitive")
        val doc = InstanceConfigDoc("r", InstanceConfig(args = listOf(arg, multi), env = listOf(env)))
        val conflict = ApiConflict("manual_edit", "", "sensitive")
        val state = OpsSnapshot(configs = mapOf("a" to doc), commands = mapOf("a" to "sensitive"), conflict = conflict)
        for (v in listOf(arg, multi, env, doc, conflict, state)) assertFalse(v.toString().contains("sensitive"))
    }

    @Test fun samplePreviewOmitsHiddenAndSensitiveArguments() {
        val cfg = InstanceConfig(listenHost = "", args = listOf(
            ArgEntry("--api-key", "sample"), ArgEntry("--name", "[已隐藏]"),
            ArgEntry("--list", values = listOf("[已隐藏]")), ArgEntry("--ctx-size", "8192"),
        ))
        assertEquals("llama-server --ctx-size 8192", buildPreviewCommand(cfg, FrameworkVersion(
            "v", "llama.cpp", "b1", "ready", "manual", binaryPath = "llama-server")))
    }

    @Test fun strataReadsOptionalEstimatesAndFamilyAbout() = runBlocking {
        val api = stubApi { 200 to """{"families":[{"id":"q","title":"Q","about":"系列介绍","engine_ready":true,
            "engine_bytes":0,"contexts":[],"default_context":0,"models":[
            {"id":"a","vram_bytes":10952166605,"ram_bytes":9019431322,"disk_read_bytes":0},{"id":"b"}]}],"prepared":[]}""" }
        val family = (api.strataModels("v") as Reply.Ok).value.families.single()
        assertEquals("系列介绍", family.about)
        assertEquals(listOf(10952166605L, null), family.models.map { it.vramBytes })
        assertEquals(listOf(9019431322L, null), family.models.map { it.ramBytes })
    }
}
