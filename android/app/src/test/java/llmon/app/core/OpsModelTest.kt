package llmon.app.core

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
}
