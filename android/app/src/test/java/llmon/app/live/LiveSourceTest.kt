package llmon.app.live

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.MutableStateFlow
import llmon.app.data.*
import llmon.app.net.*
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.LockSupport
import javax.crypto.KeyGenerator
import kotlinx.coroutines.test.*
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.watch.Target
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class LiveSourceTest {
    @get:Rule val dir = TemporaryFolder()
    private fun fixture(block: suspend Fixture.() -> Unit) = runTest {
        Fixture(this, dir.root).use { it.block() }
    }

    @Test fun foregroundIntervalsAndShiftedPoints() = fixture {
        start(2, online = false)
        tick(10_000)
        assertEquals(0, main.probes + other.probes)
        resume()
        await { state.machines.first().alerts.size == 1 }
        assertEquals(5, chatbot.series.size)
        main.firstPoint = 3
        for (s in 1..32) {
            main.count = 100 + s
            tick(1000)
            if (s % 2 == 0) await { chatbot.processing == main.count }
            if (s % 5 == 0) await { main.hits("alerts") == 1 + s / 5 }
            assertEquals(1 + s / 2, main.hits("instances"))
            assertEquals(1 + s / 2, main.hits("metrics/latest"))
            assertEquals(1 + s / 5, main.hits("alerts"))
            assertEquals(1 + s / 30, main.hits("metrics/range"))
        }
        assertEquals(listOf(0.0, 1.0, 2.0), chatbot.past)
        assertEquals(1, main.probes)
        assertEquals(2, other.requests.size)
        tick(28_000)
        await { other.requests.size == 4 }
        assertEquals(2, other.hits("metrics/latest"))
        assertEquals(2, other.hits("alerts"))
        send(Action.ShowMachine(0))
        await { machine.id == other.id && !machine.loading }
        val before = main.hits("instances")
        tick(5000)
        await { other.hits("instances") >= 2 }
        assertEquals(before, main.hits("instances"))
        send(Action.ShowMachine(1))
        assertFalse(machine.loading)
        assertEquals(35.0, chatbot.generation)
        job.cancelAndJoin()
        val total = main.requests.size + other.requests.size
        tick(120_000)
        assertEquals(total, main.requests.size + other.requests.size)
    }

    @Test fun otherMachineShowsItsOwnTrouble() = fixture {
        start(2)
        fun shown() = state.machines.first { it.id == other.id }
        // 没选中的机器每分钟读一次，断开后要到下一轮重连失败才算连不上。
        fun until(trouble: Trouble) {
            repeat(3) {
                if (shown().trouble == trouble) return
                tick(60_000)
                Thread.sleep(100)
                test.runCurrent()
            }
            assertEquals(trouble, shown().trouble)
        }
        await { shown().alerts.size == 1 }
        assertEquals(Trouble.NONE, shown().trouble)
        other.offline = true
        until(Trouble.UNREACHABLE)
        other.offline = false
        until(Trouble.NONE)
        other.errors = mapOf("alerts" to 401)
        until(Trouble.KEY)
        // 切过去之前没读过数据，不能写成没有生产实例。
        assertTrue(shown().loading)
        assertEquals(main.id, machine.id)
        assertEquals(Trouble.NONE, machine.trouble)
    }

    @Test fun changingNetworkTriesAgainAfterARefusal() = fixture {
        main.errors = mapOf("instances" to 404)
        start()
        assertEquals(Trouble.OLD, machine.trouble)
        main.errors = emptyMap()
        tick(15_000)
        assertEquals(1, main.probes)
        network.value = wifi.copy(id = 3)
        await { machine.instances.isNotEmpty() && machine.trouble == Trouble.NONE }
    }

    @Test fun switchingBackGivesTenSecondsBeforeStale() = fixture {
        start(2)
        send(Action.ShowMachine(state.machines.indexOfFirst { it.id == other.id }))
        await { machine.id == other.id && !machine.loading }
        tick(15_000)
        main.offline = true
        send(Action.ShowMachine(state.machines.indexOfFirst { it.id == main.id }))
        assertEquals(main.id, machine.id)
        assertNull(machine.staleSince)
        tick(9_999)
        assertNull(machine.staleSince)
        tick(1)
        assertNotNull(machine.staleSince)
    }

    // 显卡降温后又过热用的是同一个编号，后台检查清掉记录以后，再看到要重新记下。
    @Test fun seenAgainAfterBackgroundCheckForgetsIt() = fixture {
        main.hot = true
        start()
        fun seen() = source.saved.memory.machines[main.id]?.seen.orEmpty()
        await { "hot:card" in seen() }
        store.edit { s -> s.copy(memory = Memory()) }
        await { "hot:card" in seen() }
    }

    @Test fun pausedDetailsDoNotDiscardTheRunningRead() = fixture {
        start()
        main.failed = true
        tick(2000)
        await { chatbot.state == RunState.FAILED }
        main.errors = mapOf("instances/chatbot/logs" to 503)
        main.warning = "新的说明"
        main.holdNextRead = true
        tick(2000)
        source.showing(Place(detail = "chatbot"))
        await { main.hits("instances/chatbot/logs") == 1 }
        Thread.sleep(100)
        test.runCurrent()
        main.replyGate.countDown()
        await { chatbot.warning == "新的说明" }
    }

    @Test fun notificationStopsWaitingAfterTenSeconds() = fixture {
        main.errors = mapOf("instances" to 503)
        start(online = false)
        job = test.backgroundScope.launch { source.live() }
        test.runCurrent()
        val opening = test.backgroundScope.async { source.navigate(Target(main.id, "chatbot")) }
        tick(9_000)
        assertFalse(opening.isCompleted)
        tick(1_001)
        assertTrue(opening.isCompleted)
        assertEquals(Place(), opening.await().place)
    }

    @Test fun recoveredMachineIsNotLeftMarkedLost() = fixture {
        start(2)
        main.offline = true
        tick(12_000)
        await { machine.staleSince != null }
        send(Action.ShowMachine(state.machines.indexOfFirst { it.id == other.id }))
        await { machine.id == other.id && !machine.loading }
        main.offline = false
        fun shown() = state.machines.first { it.id == main.id }
        repeat(3) { tick(60_000); Thread.sleep(100); test.runCurrent() }
        assertNull(shown().staleSince)
        assertEquals(Trouble.NONE, shown().trouble)
    }

    // 后台检查已经确认降温，回来时画面上还是上次的读数，不能拿它再记一次看过。
    @Test fun cachedHeatIsNotSeenAgain() = fixture {
        main.hot = true
        start()
        fun seen() = source.saved.memory.machines[main.id]?.seen.orEmpty()
        await { "hot:card" in seen() }
        job.cancelAndJoin()
        store.edit { s -> s.copy(memory = Memory()) }
        main.hot = false
        val before = main.hits("alerts")
        resume()
        await { main.hits("alerts") > before && machine.alerts.none { it.kind == AlertKind.HOT } }
        assertFalse("hot:card" in seen())
    }

    @Test fun confirmOnlyWhatIsShown() = fixture {
        start()
        send(Action.Request("chatbot", Op.STOP))
        await { state.ask?.op == Op.STOP }
        val old = state.ask!!
        send(Action.Request("chatbot", Op.RESTART))
        await { state.ask?.op == Op.RESTART }
        // 旧的确认框正在退场，这时松手点到的是旧按钮。
        send(Action.Confirm(old))
        assertEquals(Op.RESTART, state.ask?.op)
        assertTrue(state.checking.isEmpty())
    }

    @Test fun leavingThePageDropsTheQuestionButNotAStart() = fixture {
        start()
        send(Action.Request("chatbot", Op.STOP))
        await { state.ask != null }
        source.showing(Place(Tab.SET))
        assertNull(state.ask)
        source.showing(Place())
        main.holdNextRead = true
        send(Action.Request("chatbot", Op.STOP))
        await { main.hits("instances") >= 3 }
        source.showing(Place(Tab.GPU))
        main.replyGate.countDown()
        tick(100)
        assertTrue(state.checking.isEmpty())
        assertNull(state.ask)
        send(Action.Request("q4-test", Op.START))
        source.showing(Place())
        await { main.submissions.size == 1 }
    }

    @Test fun deletedInstanceEndsTheQuery() = fixture {
        start()
        send(Action.Request("chatbot", Op.STOP))
        await { state.ask != null }
        main.cut = true
        send(Action.Confirm(state.ask!!))
        await { main.offline && "chatbot" in state.checking }
        main.removed = true
        main.offline = false
        repeat(4) { tick(5000); Thread.sleep(50); test.runCurrent() }
        await { state.checking.isEmpty() && !source.busy }
        assertEquals(1, main.submissions.size)
    }

    @Test fun lateReplyForTheOldKeyDoesNotStopTheNewOne() = fixture {
        start()
        send(Action.Request("chatbot", Op.STOP))
        await { state.ask != null }
        main.holdStop = true
        main.errors = mapOf("instances/chatbot/stop" to 401)
        send(Action.Confirm(state.ask!!))
        await { main.submissions.size == 1 }
        val key = Secret("llmon_newkey00_TEST")
        store.edit { it.changeKey(main.id, main.info(key), vault.encrypt(main.id, key)!!, null) }
        main.count = 12
        tick(2000)
        await { chatbot.processing == 12 || chatbot.state == RunState.STOPPED }
        main.replyGate.countDown()
        await { state.doing.isEmpty() }
        assertEquals(Trouble.NONE, machine.trouble)
        val before = main.hits("instances")
        tick(2000)
        await { main.hits("instances") > before }
    }

    @Test fun cellularAndConnectionTime() = fixture {
        network.value = wifi.copy(network = Network.CELLULAR)
        start()
        val first = now
        val saved = store.data.first().machines.single()
        assertEquals(main.pin, saved.fingerprint)
        assertEquals(first, saved.connectedAt)
        assertEquals(setOf("chatbot", "q4-test"), saved.colors.keys)
        main.count = 8
        tick(4999)
        assertEquals(4, main.requests.size)
        tick(1)
        await { chatbot.processing == 8 }
        assertEquals(2, main.hits("instances"))
        assertEquals(2, main.hits("metrics/latest"))
        assertEquals(2, main.hits("alerts"))
        assertEquals(first, store.data.first().machines.single().connectedAt)
        job.cancelAndJoin()
        test.runCurrent()
        assertEquals(now, store.data.first().machines.single().connectedAt)
        main.count = 12
        resume()
        await { chatbot.processing == 12 }
        assertEquals(1, main.probes)
    }

    @Test fun staleAfterTenSecondsExceptInBackground() = fixture {
        start()
        val at = now
        network.value = away
        tick(9999)
        assertNull(machine.staleSince)
        tick(1)
        assertEquals(at, machine.staleSince)
        assertEquals(35.0, chatbot.generation)
        assertEquals(Trouble.AWAY, machine.trouble)
        network.value = wifi
        await { machine.staleSince == null }
        job.cancelAndJoin()
        tick(90_000)
        network.value = away
        allowed = false
        resume()
        tick(9999)
        assertFalse(state.noticesAllowed)
        assertNull(machine.staleSince)
        assertEquals(Trouble.NONE, machine.trouble)
    }

    @Test fun coldFailureStopsUntilRetry() = fixture {
        locked = true
        start()
        assertEquals(Trouble.KEY, machine.trouble)
        assertEquals(123L, machine.staleSince)
        locked = false
        tick(15_000)
        assertEquals(0, main.probes)
        send(Action.Retry)
        await { machine.instances.isNotEmpty() }
        assertNull(machine.staleSince)
        assertEquals("已刷新", state.snack?.text)
    }

    @Test fun retryAfterDoesNotShowFailure() = fixture {
        network.value = wifi.copy(network = Network.CELLULAR)
        start()
        main.count = 7
        main.errors = mapOf("alerts" to 503)
        tick(5000)
        await { chatbot.processing == 7 }
        tick(6999)
        assertEquals(7, main.requests.size)
        assertEquals(Trouble.NONE, machine.trouble)
        main.errors = emptyMap()
        main.count = 8
        tick(1)
        await { chatbot.processing == 8 }
    }

    @Test fun failedRefreshKeepsAlertsAndCurves() = fixture {
        start()
        val previous = machine
        main.errors = mapOf("alerts" to 500, "metrics/range" to 500)
        main.count = 8
        send(Action.Retry)
        await { chatbot.processing == 8 }
        assertEquals(previous.alerts, machine.alerts)
        assertEquals(previous.past, machine.past)
        assertEquals(previous.instances.first().series, chatbot.series)
    }

    @Test fun replaceCheckingAndWaitingButNotConfirmedOperation() = fixture {
        start()
        main.holdNextRead = true
        send(Action.Request("chatbot", Op.STOP))
        await { main.hits("instances") == 2 }
        send(Action.Request("chatbot", Op.RESTART))
        await { state.ask != null }
        main.replyGate.countDown()
        assertEquals(Op.RESTART, state.ask?.op)
        send(Action.Request("chatbot", Op.STOP))
        await { state.ask != null }
        assertEquals(Op.STOP, state.ask?.op)
        source.send(Action.Confirm(state.ask!!))
        send(Action.Request("chatbot", Op.RESTART))
        await { chatbot.state == RunState.STOPPED }
        assertEquals(1, main.hits("instances/chatbot/stop"))
        assertNull(state.ask)
    }

    @Test fun connectionTimeUntilFirstBackgroundCheck() = fixture {
        start(online = false)
        assertEquals(123L, machine.checkedAt)
        resume()
        await { machine.checkedAt == now }
        assertNull(store.data.first().machines.single().checkedAt)
        store.edit { s -> s.update(main.id) { it.copy(checkedAt = 900) } }
        await { machine.checkedAt == 900L }
    }

    @Test fun failureDetailsRetryOnlyMissingLogsAndExpireOnRecovery() = fixture {
        main.failed = true
        val detail = "instances/chatbot"
        val logs = "$detail/logs"
        main.errors = mapOf(logs to 500)
        start()
        assertEquals(0, main.hits(detail) + main.hits(logs))
        source.showing(Place(detail = "chatbot"))
        await { chatbot.log == listOf("末一", "末二") }
        assertEquals("显存不足", chatbot.reason)
        source.showing(Place())
        main.errors = emptyMap()
        tick(2000)
        await { main.hits("instances") == 2 }
        send(Action.Reread("chatbot"))
        await { state.checking.isEmpty() }
        assertEquals(1, main.hits(logs))
        source.showing(Place(detail = "chatbot"))
        tick(2000)
        await { chatbot.log.firstOrNull() == "前文" }
        assertEquals("200", main.logLines)
        send(Action.Reread("chatbot"))
        await { state.checking.isEmpty() }
        assertEquals(1, main.hits(detail))
        assertEquals(2, main.hits(logs))
        main.failed = false
        tick(2000)
        await { chatbot.state == RunState.RUNNING }
        assertTrue(chatbot.log.isEmpty() && chatbot.reason.isEmpty())
        main.failed = true
        tick(2000)
        await { chatbot.log.isNotEmpty() }
        assertEquals(2, main.hits(detail))
        main.batch = "next"
        main.errors = mapOf(detail to 500)
        tick(2000)
        await { chatbot.invocationId == "next" && chatbot.log.isNotEmpty() }
        assertTrue(chatbot.reason.isEmpty())
        main.errors = emptyMap()
        tick(2000)
        await { chatbot.reason == "显存不足" }
        assertEquals(4, main.hits(detail))
        assertEquals(4, main.hits(logs))
    }

    @Test fun restartWarningWithAndWithoutReply() = fixture {
        start()
        for (lost in listOf(false, true)) {
            send(Action.Request("chatbot", Op.RESTART))
            await { state.ask != null }
            main.loseReply = lost
            main.warning = if (lost) "重启失败，原进程仍在运行" else "重启时显存不足"
            send(Action.Confirm(state.ask!!))
            await { state.doing.isEmpty() && state.checking.isEmpty() }
            assertEquals(RunState.RUNNING, chatbot.state)
            assertEquals(main.warning, state.notes["chatbot"])
        }
        assertEquals(2, main.hits("instances/chatbot/restart"))
    }

    @Test fun refreshOnlyAnnouncesReconnectionWhenOffline() = fixture {
        start()
        source.send(Action.Retry)
        assertNull(state.snack)
        await { state.snack?.text == "已刷新" }
        network.value = away
        test.runCurrent()
        source.send(Action.Retry)
        assertEquals("正在重新连接", state.snack?.text)
        await { state.snack?.text == "还是连不上" }
    }

    @Test fun reconfirmThenLoseTheReply() = fixture {
        start()
        send(Action.Request("chatbot", Op.STOP))
        await { state.ask?.processing == 3 }
        main.count = 9
        send(Action.Confirm(state.ask!!))
        await { state.ask?.processing == 9 }
        assertTrue(main.submissions.isEmpty())
        main.cut = true
        val again = Action.Confirm(state.ask!!)
        send(again)
        send(again)
        send(Action.Request("chatbot", Op.STOP))
        await { main.offline && "chatbot" in state.checking && main.hits("instances") >= 5 }
        assertEquals("""{"invocation_id":"batch","base_revision_id":"rev"}""", main.submissions.single())
        job.cancelAndJoin()
        main.offline = false
        resume()
        await { chatbot.state == RunState.STOPPED && state.checking.isEmpty() }
        assertEquals(1, main.hits("instances/chatbot/stop"))
    }

    @Test fun otherInstanceCanStartAndLeavingDoesNotCancelStop() = fixture {
        start()
        main.holdStop = true
        send(Action.Request("chatbot", Op.STOP))
        await { state.ask != null }
        send(Action.Install)
        assertEquals("等启停有了结果再安装", state.snack?.text)
        send(Action.Confirm(state.ask!!))
        await { main.submissions.size == 1 }
        send(Action.Request("q4-test", Op.START))
        await { main.submissions.size == 2 && state.doing.keys == setOf("chatbot") }
        job.cancelAndJoin()
        main.replyGate.countDown()
        await { state.doing.isEmpty() }
        assertEquals(RunState.STOPPED, chatbot.state)
        assertEquals(1, main.hits("instances/chatbot/stop"))
    }

    @Test fun noDeferredSubmissionAfterGoingOffline() = fixture {
        start()
        network.value = away
        send(Action.Request("chatbot", Op.STOP))
        assertEquals("暂时连不上，没有执行", state.notes["chatbot"])
        main.count = 9
        network.value = wifi
        await { chatbot.processing == 9 }
        assertNull(state.ask)
        assertTrue(main.submissions.isEmpty())
    }

    @Test fun seenDismissedAndUndoLeaveOtherWritesAlone() = fixture {
        main.hot = true
        start()
        val ids = setOf("queue", "hot:card")
        assertEquals(ids, store.data.first().memory.machines[main.id]?.seen)
        send(Action.DismissPast(machine.past.single().id))
        assertEquals(setOf("past"), store.data.first().machines.single().dismissed)
        send(Action.HotAt(95))
        send(Action.ChangeLook(Look.DARK))
        store.edit { s -> s.update(main.id) { it.copy(checkedAt = 9821) } }
        val undoId = state.snack!!.id
        send(Action.PauseSnack(false, undoId))
        send(Action.Undo(undoId))
        assertEquals(Look.DARK, state.prefs.look)
        assertEquals(9821L, machine.checkedAt)
        assertTrue(machine.past.isEmpty())
        main.recent = false
        main.count = 8
        tick(5000)
        await { chatbot.processing == 8 }
        await { main.hits("alerts") == 2 }
        await { source.saved.machines.single().dismissed.isEmpty() }
        send(Action.CheckNow)
        assertEquals("检查过了，没有新问题", state.snack?.text)
        checks = listOf(Checked(main.id, main.id, trouble = Trouble.UNREACHABLE))
        send(Action.CheckNow)
        assertEquals("检查过了，还是连不上", state.snack?.text)
        send(Action.DismissSnack(state.snack!!.id))
        checks = listOf(Checked(main.id, main.id, Wire.alerts("""{"checked_at":2,"alerts":[{"kind":"slow","id":"new","since":1}]}""")))
        send(Action.CheckNow)
        assertNull(state.snack)
    }

    @Test fun notificationOpensTheSelectedMachine() = fixture {
        start(2)
        val opening = test.backgroundScope.async { source.navigate(Target(other.id, "chatbot")) }
        await { opening.isCompleted }
        val nav = opening.await()
        assertEquals(Place(detail = "chatbot"), nav.place)
        nav.back()
        assertEquals(Place(), nav.place)
        assertEquals(other.id, machine.id)
        assertEquals(Place(Tab.GPU), source.navigate(Target(other.id, gpu = true)).place)
        assertEquals(Place(), source.navigate(Target(other.id, "gone")).place)
        assertEquals(Place(), source.navigate(Target("gone")).place)
    }

    private fun qr(id: String, address: String = url) =
        """{"t":"llmon-bind","v":1,"id":"$id","addr":["$address"],"key":"llmon_newkey00_TEST"}"""

    @Test fun changingKeyKeepsAddressesAndSelectedMachine() = fixture {
        start(2)
        val old = listOf(second, "https://backup.example")
        send(Action.SaveAddresses(other.id, old, "已添加地址"))
        send(Action.StartBinding(BindStep.MANUAL, other.id))
        send(Action.Connect(second, "llmon_newkey00_TEST"))
        assertEquals(listOf("管理密钥"), state.binding?.diffs?.map { it.name })
        send(Action.SaveBinding)
        await { state.binding == null }
        val saved = store.data.first().machines.first { it.id == other.id }
        assertEquals("newkey00", saved.keyId)
        assertEquals(old, saved.addresses.map { it.url })
        assertEquals(main.id, machine.id)
    }

    @Test fun manualBindingAppendsUpToFiveAndScanReplaces() = fixture {
        start()
        val extra = "https://backup.example"
        send(Action.StartBinding(BindStep.MANUAL))
        send(Action.Connect(extra, testKey))
        assertEquals("$url、$extra", state.binding!!.diffs.first { it.name == "域名地址" }.new)
        send(Action.SaveBinding)
        await { state.binding == null }
        assertEquals(listOf(url, extra), store.data.first().machines.single().addresses.map { it.url })
        val full = listOf(url, extra) + (1..3).map { "https://arc$it.example" }
        send(Action.SaveAddresses(main.id, full, "已添加地址"))
        send(Action.StartBinding(BindStep.MANUAL))
        send(Action.Connect("https://six.example", testKey))
        assertTrue(state.binding!!.diffs.isEmpty())
        send(Action.SaveBinding)
        await { state.binding == null }
        assertEquals(full, store.data.first().machines.single().addresses.map { it.url })
        send(Action.StartBinding(BindStep.SCAN))
        send(Action.Scanned(qr(main.id, extra)))
        assertEquals(extra, state.binding!!.diffs.first { it.name == "域名地址" }.new)
        send(Action.SaveBinding)
        await { state.binding == null }
        assertEquals(listOf(extra), store.data.first().machines.single().addresses.map { it.url })
    }

    @Test fun validateBeforeConnectingAndCheckMachineIdentity() = fixture {
        start(0)
        send(Action.BindTo(BindStep.MANUAL))
        send(Action.Connect("http://203.0.113.8:8766", testKey))
        assertEquals("不能用公网 IP，请改用域名", state.binding?.urlError)
        send(Action.Connect("http://arc.example", testKey))
        assertEquals("要写成 http://地址:端口 或 https://域名", state.binding?.urlError)
        send(Action.Connect(url, ""))
        assertEquals("请填写管理密钥", state.binding?.keyError)
        send(Action.Connect(url, "abc"))
        assertTrue(state.binding!!.keyError.isNotEmpty())
        assertEquals(0, main.probes)
        send(Action.Scanned(qr(other.id)))
        assertEquals("连到的不是二维码写的那台推理机器。", state.binding?.error)
        send(Action.SaveBinding)
        assertTrue(store.data.first().machines.isEmpty())
        send(Action.LeaveBinding)
        assertEquals(BindStep.HOME, state.binding?.step)
        send(Action.Connect(url, testKey))
        assertEquals(BindStep.VERIFY, state.binding?.step)
        assertFalse(state.toString().contains(testKey))
        locked = true
        send(Action.SaveBinding)
        await { state.binding?.busy == false }
        assertEquals("手机没能保存管理密钥，请重试。", state.binding?.error)
        locked = false
        send(Action.SaveBinding)
        await { state.binding?.step == BindStep.NOTICE }
        send(Action.Notices(false))
        assertNull(state.binding)
        send(Action.Unbind(main.id))
        await { state.binding?.step == BindStep.HOME }
    }

    @Test fun scanReportsEachAddressAndCannotSaveMixedIdentities() = fixture {
        start(0)
        send(Action.Scanned("""{"t":"llmon-bind","v":2}"""))
        assertEquals("请更新手机软件，这个二维码要新版本才能读。", state.binding?.error)
        send(Action.Scanned(qr(main.id).replace(url, "${url}\",\"$second")))
        assertEquals(listOf(AddressState.OK, AddressState.TRYING), state.binding?.addresses?.map { it.state })
        assertEquals(main.id, state.binding?.name)
        tick(1200)
        assertEquals("连到的不是二维码写的那台推理机器。", state.binding?.error)
        send(Action.SaveBinding)
        assertTrue(store.data.first().machines.isEmpty())
    }

    @Test fun rekeyRejectsAnotherMachineAndRebindingKeepsPreferences() = fixture {
        start()
        send(Action.StartBinding(BindStep.SCAN, main.id))
        send(Action.Scanned(qr(other.id, second)))
        assertEquals("这不是 ${main.id}", state.binding?.error)
        assertEquals(BindStep.SCAN, state.binding?.step)
        send(Action.SaveBinding)
        assertTrue(store.data.first().machines.single().unlock(vault).secret?.bearer() == testKey)
        send(Action.Mute(AlertKind.QUEUE, true))
        send(Action.StartBinding(BindStep.SCAN))
        send(Action.Scanned(qr(main.id)))
        assertEquals(BindStep.UPDATE, state.binding?.step)
        assertEquals(listOf(BindDiff("管理密钥", "手机（testkey0）", "手机（newkey00）")), state.binding?.diffs)
        send(Action.SaveBinding)
        await { state.binding == null }
        val saved = store.data.first()
        assertEquals("newkey00", saved.machines.single().keyId)
        assertTrue(AlertKind.QUEUE in saved.prefs.muted)
        assertEquals("已更新绑定", state.snack?.text)
    }

    @Test fun queuedUndoBlocksInstallAndNeverCrossesMachines() = fixture {
        start(2)
        send(Action.HotAt(78))
        await { state.snack?.undo == true }
        val first = state.snack!!
        send(Action.PauseSnack(false, first.id))
        tick(500)
        send(Action.ShowSnack("检查结束"))
        assertTrue(source.busy)
        send(Action.DismissSnack(state.snack!!.id))
        assertEquals(6000L, state.snack!!.remainingMs)
        send(Action.HotAt(82))
        await { state.snack?.expectedVersion == first.expectedVersion + 1 }
        send(Action.Undo(first.id))
        assertEquals(82, state.prefs.hotAt)
        send(Action.ShowMachine(state.machines.indexOfFirst { it.id == other.id }))
        assertFalse(source.busy)
        assertNull(state.snack)
    }

    @Test fun rangeFailureKeepsThePreviousTicksAndCurves() = fixture {
        start()
        val first = machine
        assertEquals(12L, first.sampleTsMs)
        assertEquals(MetricRange.M15, first.cachedRange)
        main.errors = mapOf("metrics/range" to 500)
        send(Action.SetMetricRange(MetricRange.H1))
        await { machine.historyError.isNotEmpty() }
        assertEquals(first.requestId, machine.requestId)
        assertEquals(first.historyTicks, machine.historyTicks)
        assertEquals(first.instances.first().series, chatbot.series)
        main.errors = emptyMap()
        send(Action.SetMetricRange(MetricRange.H24))
        send(Action.SetMetricRange(MetricRange.H1))
        await { machine.cachedRange == MetricRange.H1 && machine.pendingRange == null }
        assertTrue(machine.requestId > first.requestId)
        assertTrue(machine.historyError.isEmpty())
    }
}

/** 在请求离开进程前控制返回顺序，不依赖回环端口。 */
@OptIn(ExperimentalCoroutinesApi::class)
class LiveHistoryTest {
    @get:Rule val dir = TemporaryFolder()

    @Test fun lateFirstHourCannotReplaceSecondHourOrOtherFields() = runTest {
        val store = Store(dir.newFolder().resolve("state.json"), backgroundScope)
        val aes = KeyGenerator.getInstance("AES").generateKey()
        val vault = Vault { aes }
        val key = Secret(testKey)
        val info = Wire.Info("m", "home", "v1", "v1", key.keyId, "手机", Scope.OPERATE)
        store.edit { it.bind(info, listOf(SavedAddress(url, true)), vault.encrypt("m", key)!!, null, 0) }
        val count = AtomicInteger()
        val release = CountDownLatch(1)
        val api = stubApi { request ->
            when (request.url.encodedPath.removePrefix("/api/v1/")) {
                "alerts" -> 200 to """{"checked_at":123,"complete":true}"""
                "instances" -> 200 to """{"instances":[{"id":"i","name":"A","state":"running"}]}"""
                "metrics/latest" -> 200 to """{"ts":97}"""
                "metrics/range" -> {
                    val n = count.incrementAndGet()
                    if (n == 2) release.await(3, TimeUnit.SECONDS)
                    200 to """{"series":[{"kind":"instance","id":"i","metric":"generation_tps","points":[[$n,$n]]}]}"""
                }
                else -> 404 to "{}"
            }
        }
        val router = Router { address, _, _, _, _ -> Reply.Ok(Route(address, info, api, null)) }
        val source = LiveSource(store, vault, router, MutableStateFlow(wifi), backgroundScope, { emptyList() }, elapsed = { currentTime })
        val job = backgroundScope.launch { source.live() }
        fun await(condition: () -> Boolean) {
            val end = System.nanoTime() + 3_000_000_000
            while (!condition()) {
                check(System.nanoTime() < end) { "已收到 ${count.get()} 次历史请求" }
                runCurrent()
                LockSupport.parkNanos(500_000)
            }
        }
        fun machine() = source.state.value.machine!!
        try {
            await { source.state.value.machine?.cachedRange == MetricRange.M15 }
            val first = machine()
            source.send(Action.SetMetricRange(MetricRange.H1))
            await { count.get() == 2 }
            assertEquals(first.requestId, machine().requestId)
            assertEquals(first.historyTicks, machine().historyTicks)
            source.send(Action.SetMetricRange(MetricRange.H24))
            await { count.get() == 3 }
            source.send(Action.SetMetricRange(MetricRange.H1))
            await { machine().historyTicks == listOf(4L) }
            release.countDown()
            source.send(Action.HotAt(77))
            await { source.state.value.snack?.undo == true }
            val id = source.state.value.snack!!.id
            source.send(Action.PauseSnack(false, id))
            advanceTimeBy(900)
            source.send(Action.PauseSnack(true, id))
            assertTrue(source.busy)
            assertEquals(5600L, source.state.value.snack!!.remainingMs)
            source.send(Action.ChangeLook(Look.DARK))
            source.send(Action.PauseSnack(false, id))
            source.send(Action.Undo(id))
            await { source.state.value.prefs == Prefs(look = Look.DARK, metricRange = MetricRange.H1) }
            assertFalse(source.busy)
            assertEquals(listOf(4L), machine().historyTicks)
            assertEquals(97L, machine().sampleTsMs)
            assertEquals(listOf(4.0), machine().instances.single().series)
        } finally {
            release.countDown()
            job.cancel()
        }
    }

    @Test fun latestPollKeepsCutoffUntilNextAcceptedRange() = runTest {
        val store = Store(dir.newFolder().resolve("state.json"), backgroundScope)
        val aes = KeyGenerator.getInstance("AES").generateKey()
        val vault = Vault { aes }
        val key = Secret(testKey)
        val info = Wire.Info("m", "home", "v1", "v1", key.keyId, "手机", Scope.OPERATE)
        store.edit { it.bind(info, listOf(SavedAddress(url, true)), vault.encrypt("m", key)!!, null, 0) }
        val ts = AtomicInteger(100)
        val api = stubApi { request ->
            when (request.url.encodedPath.removePrefix("/api/v1/")) {
                "alerts" -> 200 to """{"checked_at":123,"complete":true}"""
                "instances" -> 200 to """{"instances":[{"id":"i","name":"A","state":"running"}]}"""
                "metrics/latest" -> 200 to """{"ts":${ts.get()},"instances":[{"id":"i","requests_processing":${ts.get()}}]}"""
                "metrics/range" -> 200 to """{"series":[{"kind":"instance","id":"i","metric":"generation_tps","points":[[${ts.get()},1]]}]}"""
                else -> 404 to "{}"
            }
        }
        val router = Router { address, _, _, _, _ -> Reply.Ok(Route(address, info, api, null)) }
        val source = LiveSource(store, vault, router, MutableStateFlow(wifi), backgroundScope, { emptyList() }, elapsed = { currentTime })
        val job = backgroundScope.launch { source.live() }
        fun machine() = source.state.value.machine!!
        fun await(condition: () -> Boolean) {
            val end = System.nanoTime() + 3_000_000_000
            while (!condition()) {
                check(System.nanoTime() < end)
                runCurrent()
                LockSupport.parkNanos(500_000)
            }
        }
        try {
            await { source.state.value.machine?.historyTicks == listOf(100L) }
            val first = machine()
            assertEquals(100L, first.sampleTsMs)
            ts.set(200)
            advanceTimeBy(2000)
            await { machine().instances.single().processing == 200 }
            assertEquals(first.historyTicks, machine().historyTicks)
            assertEquals(first.sampleTsMs, machine().sampleTsMs)
            assertEquals(first.exactSampleTs, machine().exactSampleTs)
            source.send(Action.SetMetricRange(MetricRange.H1))
            await { machine().historyTicks == listOf(200L) }
            assertEquals(200L, machine().sampleTsMs)
            assertTrue(machine().exactSampleTs)
        } finally {
            job.cancel()
        }
    }
}
