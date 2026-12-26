package llmon.app.core

sealed interface Effect {
    data object None : Effect
    data class Read(val instanceId: String) : Effect
    data class Submit(val instanceId: String, val op: Op, val invocationId: String, val revisionId: String) : Effect
}

data class Step(val state: Control.State, val effect: Effect = Effect.None, val note: String = "",
                val trouble: Trouble = Trouble.NONE)

private fun Instance.requestCount() = if (processing == null || queued == null) null else processing + queued

object Control {
    sealed interface State {
        data object Idle : State
        data class Checking(val request: Event.Request) : State
        data class Waiting(val shown: Instance, val op: Op) : State {
            val ask = Ask(shown.id, op, shown.processing, shown.queued)
            val text = ask.text(shown.name)
        }
        data class Rechecking(val confirmation: Waiting) : State
        data class Submitting(val instanceId: String, val op: Op, val name: String) : State
        data class Querying(val instanceId: String, val op: Op) : State
    }

    sealed interface Event {
        data class Request(val shown: Instance, val op: Op, val scope: Scope, val online: Boolean = true) : Event
        data class Read(val instance: Instance) : Event
        data object Confirm : Event
        data object Cancel : Event
        data object NoReply : Event
        /** 提交前就没有可用的连接，请求没有发出去。 */
        data object Unsent : Event
        data object Retry : Event
        data class Accepted(val instance: Instance) : Event
        data class Rejected(val status: Int, val code: String, val error: String) : Event
    }

    fun allowed(instance: Instance, scope: Scope, quick: Boolean = false): Set<Op> {
        if (scope == Scope.READ || instance.needsReview) return emptySet()
        val blocked = instance.blocked.isNotEmpty()
        return when (instance.state) {
            RunState.STOPPED, RunState.FAILED -> if (blocked || quick) emptySet() else setOf(Op.START)
            RunState.RUNNING -> if (blocked) setOf(Op.STOP) else setOf(Op.RESTART, Op.STOP)
            RunState.STARTING -> setOf(Op.ABORT)
            RunState.UNAVAILABLE, RunState.DISCONNECTED -> emptySet()
        }
    }

    fun next(state: State, event: Event): Step = when (state) {
        State.Idle -> when {
            event !is Event.Request -> Step(state)
            !event.online -> offline()
            event.scope == Scope.READ -> Step(state, note = "这把密钥只能查看")
            event.op !in allowed(event.shown, event.scope) -> Step(state, note = blocked(event.shown))
            else -> Step(State.Checking(event), Effect.Read(event.shown.id), "正在核对状态")
        }
        is State.Checking -> when (event) {
            Event.Cancel -> Step(State.Idle)
            Event.NoReply -> offline()
            is Event.Rejected -> rejected(state.request.shown.name, event)
            is Event.Read -> {
                val request = state.request
                val fresh = event.instance
                when {
                    fresh.id != request.shown.id -> Step(state)
                    request.op == Op.START -> recheck(request.shown, request.op, fresh)
                    request.op !in allowed(fresh, request.scope) ->
                        if (fresh.state != request.shown.state) changed(request.shown.name) else Step(State.Idle, note = blocked(fresh))
                    else -> Step(State.Waiting(fresh, request.op))
                }
            }
            else -> Step(state)
        }
        is State.Waiting -> when (event) {
            Event.Cancel -> Step(State.Idle)
            Event.Confirm -> Step(State.Rechecking(state), Effect.Read(state.shown.id))
            else -> Step(state)
        }
        is State.Rechecking -> when {
            event == Event.Cancel -> Step(State.Idle)
            event == Event.NoReply -> offline()
            event is Event.Rejected -> rejected(state.confirmation.shown.name, event)
            event is Event.Read && event.instance.id == state.confirmation.shown.id ->
                recheck(state.confirmation.shown, state.confirmation.op, event.instance)
            else -> Step(state)
        }
        // 提交后不再持有确认页的批次和修订，断线也只能读取。
        is State.Submitting -> when {
            event == Event.Unsent -> offline()
            event == Event.NoReply -> Step(State.Querying(state.instanceId, state.op), Effect.Read(state.instanceId))
            event is Event.Accepted && event.instance.id == state.instanceId -> result(event.instance)
            event is Event.Rejected -> rejected(state.name, event)
            else -> Step(state)
        }
        is State.Querying -> when {
            event == Event.Retry -> Step(state, Effect.Read(state.instanceId))
            // 读到了完整的列表，里面已经没有它。
            event is Event.Rejected && event.code == "state_changed" -> Step(State.Idle)
            event is Event.Read && event.instance.id == state.instanceId &&
                event.instance.state !in setOf(RunState.DISCONNECTED, RunState.UNAVAILABLE) -> result(event.instance)
            else -> Step(state)
        }
    }

    private fun recheck(shown: Instance, op: Op, fresh: Instance): Step {
        if (shown.state != fresh.state || shown.invocationId != fresh.invocationId ||
            shown.revisionId != fresh.revisionId || fresh.needsReview) return changed(shown.name)
        if (op !in allowed(fresh, Scope.OPERATE)) return Step(State.Idle, note = blocked(fresh))
        if (op != Op.START) {
            val was = shown.requestCount()
            val now = fresh.requestCount()
            if (was != null && (now == null || now > was)) return Step(State.Waiting(fresh, op))
        }
        return Step(State.Submitting(shown.id, op, shown.name),
            Effect.Submit(shown.id, op, shown.invocationId, shown.revisionId), op.doing)
    }

    private fun blocked(instance: Instance): String {
        if (instance.blocked.isEmpty()) return instance.reason
        val title = if (instance.state == RunState.RUNNING) "现在能继续用，停下后不能再启动" else "暂时不能启动"
        return "$title。${instance.blocked}。请在网页处理后重试。"
    }

    private fun result(instance: Instance) = Step(State.Idle,
        note = if (instance.state == RunState.FAILED) instance.reason else instance.warning.ifEmpty { instance.state.label })

    private fun offline() = Step(State.Idle, note = "暂时连不上，没有执行")
    private fun changed(name: String) = Step(State.Idle, note = "$name 的状态变了，刚才的确认已取消。请重新查看。")
    private fun rejected(name: String, reply: Event.Rejected): Step = when {
        reply.status == 400 -> Step(State.Idle, trouble = Trouble.OLD)
        reply.code == "state_changed" || reply.code == "revision_conflict" -> changed(name)
        else -> Step(State.Idle, note = reply.error.ifEmpty { "没有成功，推理机器返回 ${reply.status}" }, trouble = troubleOf(Failure.Http(reply.status, reply.code)))
    }
}
