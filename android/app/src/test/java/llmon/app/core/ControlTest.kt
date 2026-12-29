package llmon.app.core

import llmon.app.core.Control.Event
import llmon.app.core.Control.State
import org.junit.Assert.*
import org.junit.Test
import kotlin.random.Random

class ControlTest {
    private val row = Instance("id", "chatbot", RunState.RUNNING, revisionId = "r1", invocationId = "batch1", processing = 2, queued = 1)
    private val request = Event.Request(row, Op.RESTART, Scope.OPERATE)
    private fun State.on(event: Event) = Control.next(this, event)
    private fun waitFor(x: Instance = row, op: Op = Op.RESTART): State.Waiting {
        val check = State.Idle.on(Event.Request(x, op, Scope.OPERATE))
        assertEquals(Effect.Read(x.id), check.effect)
        val wait = check.state.on(Event.Read(x))
        assertEquals(Effect.None, wait.effect)
        return wait.state as State.Waiting
    }
    private fun confirm(wait: State.Waiting = waitFor()): State {
        val step = wait.on(Event.Confirm)
        assertEquals(Effect.Read(row.id), step.effect)
        return step.state
    }
    private fun submitting() = confirm().on(Event.Read(row)).state as State.Submitting

    @Test fun impactDistinguishesMissingCountsAndEachOperation() {
        assertEquals("模型加载需要一些时间，期间可以离开页面", Ask("id", Op.START, null, null).impact())
        assertEquals("本次启动会立即中止，模型不会完成加载", Ask("id", Op.ABORT, 2, 1).impact())
        assertEquals("会中断 3 个请求，重新加载期间暂不可用", waitFor().ask.impact())
        assertEquals("当前没有请求，停止后不再接收新请求", Ask("id", Op.STOP, 0, 0).impact())
        for ((processing, queued) in listOf(0 to null, null to 0)) {
            assertEquals("暂时读不到请求数，正在处理和排队的请求会中断，停止后不再接收新请求",
                Ask("id", Op.STOP, processing, queued).impact())
        }
    }

    @Test fun allStatesScopesAndRestrictions() {
        val operations = mapOf(RunState.RUNNING to setOf(Op.RESTART, Op.STOP), RunState.STARTING to setOf(Op.ABORT),
            RunState.STOPPED to setOf(Op.START), RunState.FAILED to setOf(Op.START),
            RunState.DISCONNECTED to emptySet(), RunState.UNAVAILABLE to emptySet())
        for (scope in Scope.entries) for (state in RunState.entries) {
            val x = row.copy(state = state)
            val expected = if (scope == Scope.READ) emptySet() else operations.getValue(state)
            assertEquals(expected, Control.allowed(x, scope))
            assertEquals(expected - Op.START, Control.allowed(x, scope, quick = true))
            assertTrue(Control.allowed(x.copy(needsReview = true), scope).isEmpty())
            for (op in Op.entries - expected) assertEquals(Effect.None, State.Idle.on(Event.Request(x, op, scope)).effect)
        }
        assertEquals("这把密钥只能查看", State.Idle.on(request.copy(scope = Scope.READ)).note)
        val review = row.copy(needsReview = true, reason = "请在网页处理后重试。")
        assertEquals(review.reason, State.Idle.on(request.copy(shown = review)).note)
        val blocked = row.copy(blocked = "重新保存配置")
        assertEquals(setOf(Op.STOP), Control.allowed(blocked, Scope.FULL))
        assertTrue(Control.allowed(blocked.copy(state = RunState.FAILED), Scope.FULL).isEmpty())
        assertEquals("现在能继续用，停下后不能再启动。重新保存配置。请在网页处理后重试。", State.Idle.on(request.copy(shown = blocked)).note)
        assertEquals(Effect.None, confirm().on(Event.Read(blocked)).effect)
        assertTrue(confirm(waitFor(blocked, Op.STOP)).on(Event.Read(blocked)).effect is Effect.Submit)
    }

    @Test fun askBeforeInterruptingAndStartWithoutConfirmation() {
        assertEquals("重启 chatbot 会中断 3 个请求。模型重新加载期间不能使用。", waitFor().text)
        assertEquals("停止 chatbot 会中断 3 个请求。停止后不再接收新请求。", waitFor(op = Op.STOP).text)
        val none = waitFor(row.copy(processing = 0, queued = 0))
        assertEquals("重启 chatbot，现在没有请求在处理。模型重新加载期间不能使用。", none.text)
        val unknown = waitFor(row.copy(queued = null))
        assertEquals("暂时读不到请求数。重启会中断正在处理和排队的请求。", unknown.text)
        assertEquals(Step(State.Idle), unknown.on(Event.Cancel))
        val starting = row.copy(state = RunState.STARTING)
        val abort = waitFor(starting, Op.ABORT)
        assertEquals("停止加载后，这次启动会中止。", abort.text)
        assertEquals(Op.ABORT, (confirm(abort).on(Event.Read(starting)).effect as Effect.Submit).op)
        val stopped = row.copy(state = RunState.STOPPED, invocationId = "")
        val check = State.Idle.on(request.copy(shown = stopped, op = Op.START))
        val start = check.state.on(Event.Read(stopped))
        assertEquals(Effect.Submit("id", Op.START, "", "r1"), start.effect)
        assertEquals("正在启动", start.note)
        assertEquals("启动中", start.state.on(Event.Accepted(starting)).note)
        assertEquals("显存不足", start.state.on(Event.Accepted(row.copy(state = RunState.FAILED, reason = "显存不足"))).note)
    }

    @Test fun recheckStateBatchRevisionAndCount() {
        val check = confirm()
        for (x in listOf(row.copy(state = RunState.STOPPED), row.copy(invocationId = "batch2"), row.copy(revisionId = "r2"),
            row.copy(needsReview = true))) {
            val step = check.on(Event.Read(x))
            assertEquals(Step(State.Idle, note = "chatbot 的状态变了，刚才的确认已取消。请重新查看。"), step)
        }
        val many = row.copy(queued = 7)
        val changed = check.on(Event.Read(many))
        assertEquals(Effect.None, changed.effect)
        val wait = changed.state as State.Waiting
        assertTrue(wait.text.contains("9 个请求"))
        assertEquals(Effect.Submit("id", Op.RESTART, "batch1", "r1"), confirm(wait).on(Event.Read(row)).effect)
        assertTrue(check.on(Event.Read(row.copy(processing = null))).state is State.Waiting)
        val updated = row.copy(invocationId = "batch2", revisionId = "r2")
        val shown = State.Idle.on(request).state.on(Event.Read(updated)).state as State.Waiting
        assertEquals(Effect.Submit("id", Op.RESTART, "batch2", "r2"), confirm(shown).on(Event.Read(updated)).effect)
    }

    @Test fun cancelPendingReadAndIgnoreOtherInstances() {
        val first = State.Idle.on(request).state
        for (pending in listOf(first, confirm())) {
            assertEquals(Step(pending), pending.on(Event.Read(row.copy(id = "different"))))
            val cancelled = pending.on(Event.Cancel)
            assertEquals(Step(State.Idle), cancelled)
            assertEquals(Effect.None, cancelled.state.on(Event.Read(row)).effect)
        }
        val start = row.copy(state = RunState.FAILED)
        val checking = State.Idle.on(request.copy(shown = start, op = Op.START)).state
        val changed = checking.on(Event.Read(start.copy(revisionId = "new")))
        assertEquals(Effect.None, changed.effect)
        assertEquals(State.Idle, changed.state)
    }

    @Test fun beforeAndAfterSubmissionNetworkLoss() {
        val offline = Step(State.Idle, note = "暂时连不上，没有执行")
        assertEquals(offline, State.Idle.on(request.copy(online = false)))
        assertEquals(offline, State.Idle.on(request).state.on(Event.NoReply))
        assertEquals(offline, confirm().on(Event.NoReply))
        assertEquals(Effect.None, offline.state.on(Event.Read(row)).effect)
        val query = submitting().on(Event.NoReply)
        assertEquals(Effect.Read("id"), query.effect)
        for (event in listOf(Event.NoReply, Event.Confirm, request, Event.Cancel, Event.Read(row.copy(state = RunState.UNAVAILABLE)))) {
            assertEquals(Step(query.state), query.state.on(event))
        }
        assertEquals(Effect.Read("id"), query.state.on(Event.Retry).effect)
        val next = row.copy(state = RunState.STARTING, invocationId = "batch2")
        assertEquals(Step(State.Idle, note = "启动中"), query.state.on(Event.Read(next)))
    }

    @Test fun neverDropPreconditionsOnRejection() {
        val sent = submitting()
        for (code in listOf("revision_conflict", "state_changed")) {
            val result = sent.on(Event.Rejected(409, code, ""))
            assertEquals(Step(State.Idle, note = "chatbot 的状态变了，刚才的确认已取消。请重新查看。"), result)
        }
        assertEquals(Step(State.Idle, trouble = Trouble.OLD), sent.on(Event.Rejected(400, "bad_request", "")))
        for ((code, text) in mapOf("busy" to "正在接过地址", "resource_changed" to "显存不足")) {
            assertEquals(Step(State.Idle, note = text), sent.on(Event.Rejected(409, code, text)))
        }
    }

    @Test fun oldProcessStillRunningIsExplained() {
        val why = "重启没有成功，仍在运行原来的进程：显存不足"
        assertEquals(why, submitting().on(Event.Accepted(row.copy(warning = why))).note)
        assertEquals("没有成功，推理机器返回 500", submitting().on(Event.Rejected(500, "", "")).note)
    }

    @Test fun aThousandSequencesSubmitAtMostOncePerConfirmation() {
        val random = Random(20261224)
        repeat(1000) { run ->
            val x = row.copy(invocationId = "batch$run", revisionId = "r$run")
            val wait = waitFor(x, if (random.nextBoolean()) Op.RESTART else Op.STOP)
            var state = confirm(wait)
            var confirmed: State.Waiting? = wait
            var submitted = 0
            val noise = listOf(Event.Confirm, Event.Cancel, Event.Retry, Event.NoReply, Event.Accepted(x),
                Event.Rejected(400, "bad_request", ""), Event.Read(x), Event.Read(x.copy(queued = 7)),
                Event.Read(x.copy(invocationId = "new")), Event.Read(x.copy(revisionId = "changed")), request.copy(shown = x))
            repeat(80) { index ->
                val event = when {
                    index == 0 -> Event.Read(x)
                    state is State.Waiting && random.nextBoolean() -> Event.Confirm
                    (state is State.Checking || state is State.Rechecking) && random.nextBoolean() -> Event.Read(x)
                    else -> noise.random(random)
                }
                if (state is State.Waiting && event == Event.Confirm) confirmed = state
                val step = state.on(event)
                if (step.effect is Effect.Submit) {
                    val shown = checkNotNull(confirmed) { "第 $run 组，第 $index 步重复提交" }
                    assertEquals(Effect.Submit(x.id, shown.op, shown.shown.invocationId, shown.shown.revisionId), step.effect)
                    confirmed = null
                    submitted++
                }
                state = step.state
                if (state == State.Idle) confirmed = null
            }
            assertTrue(submitted >= 1)
        }
    }

    @Test fun neverSentAndDeleted() {
        val submitting = State.Submitting("a", Op.STOP, "chatbot")
        assertEquals(Step(State.Idle, note = "暂时连不上，没有执行"), Control.next(submitting, Event.Unsent))
        val querying = State.Querying("a", Op.STOP)
        assertEquals(State.Idle, Control.next(querying, Event.Rejected(409, "state_changed", "")).state)
        assertEquals(querying, Control.next(querying, Event.Rejected(401, "invalid_key", "")).state)
    }
}
