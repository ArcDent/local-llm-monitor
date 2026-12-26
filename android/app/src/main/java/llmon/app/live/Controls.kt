package llmon.app.live

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import llmon.app.core.*
import llmon.app.core.Control.Event
import llmon.app.core.Control.State
import llmon.app.net.*
import llmon.app.ui.*

internal class Controls(private val reader: Readings) {
    private val states = mutableMapOf<String, State>()
    private val checks = mutableMapOf<String, Job>()
    private val notes = mutableMapOf<String, String>()
    private val reading = mutableSetOf<String>()
    private val app get() = reader.app
    private val waiting get() = states.values.filterIsInstance<State.Waiting>().singleOrNull()
    val busy get() = states.isNotEmpty()
    val queries get() = states.filterValues { it is State.Querying }
    val querying get() = states.values.any { it is State.Querying }

    fun show(state: AppState) = state.copy(ask = waiting?.ask, notes = notes.toMap(),
        checking = reading + states.filterValues { it is State.Checking || it is State.Rechecking || it is State.Querying }.keys,
        doing = states.mapNotNull { (id, s) -> (s as? State.Submitting)?.let { id to it.op } }.toMap())

    fun cancelAsk() { waiting?.let { advance(it.shown.id, Event.Cancel) } }
    fun confirm(ask: Ask) { waiting?.takeIf { it.ask == ask }?.let { advance(it.shown.id, Event.Confirm) } }

    /** 换了页就看不到确认框了，还没确认的不算数。启动不用确认，已经提交的接着等结果。 */
    fun leave() {
        cancelAsk()
        for ((id, s) in states.toMap()) if (s is State.Checking && s.request.op != Op.START) {
            advance(id, Event.Cancel)
            checks.remove(id)?.cancel()
        }
    }

    fun request(id: String, op: Op) {
        if (id in reading) return
        when (states[id]) {
            is State.Checking, is State.Waiting -> {
                advance(id, Event.Cancel)
                // 旧核对还占着读取锁时，新请求不必等它超时。
                checks.remove(id)?.cancel()
            }
            null -> Unit
            else -> return
        }
        val machine = reader.machine
        val shown = machine.instances.find { it.id == id } ?: return
        cancelAsk()
        advance(id, Event.Request(shown, op, machine.scope, reader.api != null))
    }

    fun reread(id: String) {
        if (app.visible == null || id in states || !reading.add(id)) return
        notes.remove(id)
        app.render()
        app.visible?.launch {
            try {
                if (reader.api?.let { reader.reread(it) } !is Reply.Ok) notes[id] = "暂时连不上，没有执行"
            } finally {
                reading.remove(id)
                app.render()
            }
        }
    }

    // 提交之前已经发出的读取，不能当成提交之后的查结果。
    fun observed(pending: Map<String, State>, items: List<Instance>) {
        for ((id, query) in pending) if (states[id] === query) advance(id, items.found(id))
    }

    private fun List<Instance>.found(id: String) =
        find { it.id == id }?.let { Event.Read(it) } ?: Event.Rejected(409, "state_changed", "")

    private fun advance(id: String, event: Event) {
        val step = Control.next(states[id] ?: State.Idle, event)
        val next = step.state
        if (next is State.Waiting) {
            if (app.saved.current != reader.id) return advance(id, Event.Cancel)
            cancelAsk()
        }
        if (next == State.Idle) states.remove(id) else states[id] = next
        notes.remove(id)
        val row = when (event) {
            is Event.Accepted -> event.instance
            is Event.Read -> event.instance
            else -> null
        }
        val result = row != null && row.warning.isEmpty() && step.note == row.state.label
        if (next == State.Idle && !result && step.note.isNotEmpty()) notes[id] = step.note
        if (step.trouble != Trouble.NONE) reader.fail(step.trouble)
        app.render()
        val client = reader.api
        when (val effect = step.effect) {
            Effect.None -> Unit
            is Effect.Read -> app.visible?.launch {
                if (states[id] !== next) return@launch
                if (next is State.Checking) checks[id] = coroutineContext.job
                val reply = try {
                    client?.let { reader.reread(it) }
                } catch (cancelled: CancellationException) {
                    if (states[id] === next && next !is State.Querying) advance(id, Event.Cancel)
                    throw cancelled
                } finally {
                    checks.remove(id, coroutineContext.job)
                }
                if (states[id] !== next) return@launch
                val answer = when (reply) {
                    is Reply.Ok -> reply.value.found(id)
                    is Reply.Err -> reply.event()
                    null -> Event.NoReply
                }
                advance(id, answer)
            }
            is Effect.Submit -> if (client == null) advance(id, Event.Unsent) else app.scope.launch {
                val key = reader.credential
                // 等回应时换了密钥，旧密钥的结果不能算到新连接上，用新连接查一次状态。
                val reply = client.operate(id, effect.op, effect.invocationId, effect.revisionId).takeIf { reader.credential == key }
                if (states[id] !== next) return@launch
                reader.submitted(reply)
                val updated = if (reply is Reply.Ok && reply.value.id == id) reader.machine.instances.find { it.id == id } else null
                advance(id, updated?.let { Event.Accepted(it) } ?: (reply as? Reply.Err)?.event() ?: Event.NoReply)
            }
        }
    }

    private fun Reply.Err.event(): Event {
        val http = failure as? Failure.Http ?: return Event.NoReply
        return Event.Rejected(http.status, http.code, error)
    }
}
