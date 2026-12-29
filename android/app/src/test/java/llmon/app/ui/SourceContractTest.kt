package llmon.app.ui

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.*
import llmon.app.FakeSource
import llmon.app.core.*
import llmon.app.live.Fixture
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.junit.runners.Parameterized

@RunWith(Parameterized::class)
@OptIn(ExperimentalCoroutinesApi::class)
class SourceContractTest(private val live: Boolean) {
    companion object {
        @JvmStatic @Parameterized.Parameters(name = "live={0}") fun implementations() = listOf(false, true)
    }
    @get:Rule val dir = TemporaryFolder()
    private lateinit var source: Source
    private val state get() = source.state.value
    private fun contract(readOnly: Boolean = false, body: (send: (Action) -> Unit, wait: (() -> Boolean) -> Unit) -> Unit) = runTest {
        val fixture = if (live) Fixture(this, dir.root, readOnly) else null
        fixture.use {
            source = if (fixture != null) {
                fixture.start()
                fixture.source
            } else FakeSource(::readBaseline, MemoryPrefsStore(), this).also { it.load(if (readOnly) "viewer" else "daily") }
            body({ source.send(it); runCurrent() }) { condition ->
                if (fixture != null) fixture.await(condition) else {
                    repeat(24) { if (!condition()) { advanceTimeBy(100); runCurrent() } }
                    assertTrue(condition())
                }
            }
        }
    }

    @Test fun cancelThenConfirmStopAndStartWithoutAsking() = contract { send, wait ->
        fun status(id: String) = state.machine!!.instances.first { it.id == id }.state
        repeat(2) { n ->
            send(Action.Request("chatbot", Op.STOP))
            assertTrue("chatbot" in state.checking)
            wait { state.ask?.op == Op.STOP }
            assertEquals(RunState.RUNNING, status("chatbot"))
            send(if (n == 0) Action.CancelAsk else Action.Confirm(state.ask!!))
            assertNull(state.ask)
        }
        wait { status("chatbot") == RunState.STOPPED && state.doing.isEmpty() }
        send(Action.Request("q4-test", Op.START))
        wait { status("q4-test") == RunState.STARTING }
        assertNull(state.ask)
    }

    @Test fun readOnlyCannotOperate() = contract(true) { send, _ ->
        send(Action.Request("chatbot", Op.STOP))
        assertEquals(Scope.READ, state.machine!!.scope)
        assertNull(state.ask)
        assertTrue(state.doing.isEmpty() && state.checking.isEmpty())
        assertEquals("这把密钥只能查看", state.notes["chatbot"])
    }

    @Test fun settingsUndoAndUnbind() = contract { send, wait ->
        fun undoVisible() {
            val id = state.snack!!.id
            send(Action.PauseSnack(false, id))
            send(Action.Undo(id))
        }
        val initial = state.prefs
        send(Action.Mute(AlertKind.SLOW, true))
        send(Action.HotAt(78))
        wait { state.prefs.hotAt == 78 && state.snack?.undo == true }
        undoVisible()
        wait { state.prefs.hotAt == initial.hotAt }
        assertTrue(AlertKind.SLOW in state.prefs.muted)
        undoVisible()
        wait { state.prefs == initial }
        val machine = state.machine!!
        val urls = machine.addresses.map { it.url }
        val added = urls + "https://new.example.com"
        val moved = listOf(added.last()) + urls
        fun shown() = state.machine!!.addresses.map { it.url }
        send(Action.SaveAddresses(machine.id, added, "已添加地址"))
        wait { shown() == added && state.snack?.undo == true }
        val removed = state.snack!!.id
        send(Action.SaveAddresses(machine.id, moved, "已移到最前"))
        wait { shown() == moved && state.snack?.text == "已移到最前" }
        // 移动和添加改的是同一份地址列表，不能再撤第二次。
        undoVisible()
        wait { shown() == added && state.snack == null }
        send(Action.Undo(removed))
        assertEquals(added, shown())
        send(Action.Unbind(machine.id))
        wait { state.machines.isEmpty() && state.snack?.text == "已解除绑定" }
    }
}
