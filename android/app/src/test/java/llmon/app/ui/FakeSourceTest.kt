package llmon.app.ui

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import llmon.app.FakeSource
import llmon.app.PrefsStore
import llmon.app.core.*
import llmon.app.net.Reply
import llmon.app.net.conflict
import org.junit.Assert.*
import org.junit.Test

internal class MemoryPrefsStore(var stored: Prefs? = null) : PrefsStore {
    override fun load(): Prefs? = stored
    override fun save(prefs: Prefs) { stored = prefs }
}

internal fun readBaseline(path: String): String =
    FakeSourceTest::class.java.getResource("/baseline/$path")!!.readText()

@OptIn(ExperimentalCoroutinesApi::class)
class FakeSourceTest {

    @Test fun cancelOnlyDropsUnconfirmedChecks() = runTest {
        val fake = FakeSource(::readBaseline, MemoryPrefsStore(), this)
        fake.load("daily")
        fake.send(Action.Request("chatbot", Op.STOP))
        fake.send(Action.CancelAsk)
        advanceTimeBy(500); runCurrent()
        assertNull(fake.state.value.ask)
        assertTrue(fake.state.value.checking.isEmpty())
        fake.send(Action.Request("chatbot", Op.STOP))
        advanceTimeBy(500); runCurrent()
        fake.send(Action.Confirm(fake.state.value.ask!!))
        fake.send(Action.CancelAsk)
        advanceTimeBy(500); runCurrent()
        assertEquals(Op.STOP, fake.state.value.doing["chatbot"])
        fake.send(Action.CancelAsk)
        advanceTimeBy(700); runCurrent()
        assertEquals(RunState.STOPPED, fake.state.value.machine!!.instances.first { it.id == "chatbot" }.state)
    }

    @Test fun sampleFinishesLoadingAndStartsGenerating() = runTest {
        val fake = FakeSource(::readBaseline, MemoryPrefsStore(), this)
        fake.load("daily")
        fake.send(Action.Request("q4-test", Op.START))
        fake.send(Action.CancelAsk)
        advanceTimeBy(1100); runCurrent()
        advanceTimeBy(6500); runCurrent()
        val running = fake.state.value.machine!!.instances.first { it.id == "q4-test" }
        assertEquals(RunState.RUNNING, running.state)
        assertEquals(0.0, running.generation)

        advanceTimeBy(2500); runCurrent()
        assertEquals(44.0, fake.state.value.machine!!.instances.first { it.id == "q4-test" }.generation)
    }

    @Test fun prefsPersistAcrossSceneSwitchAndRestart() = runTest {
        val store = MemoryPrefsStore()
        val first = FakeSource(::readBaseline, store, this)
        first.load("daily")
        first.send(Action.ChangeLook(Look.DARK))
        first.send(Action.HotAt(78))
        first.send(Action.Mute(AlertKind.SLOW, true))

        // 换场景不覆盖已选偏好
        first.load("alerts")
        assertEquals(Prefs(muted = setOf(AlertKind.SLOW), hotAt = 78, look = Look.DARK), first.state.value.prefs)

        // 重新创建 FakeSource 从存储恢复偏好
        val second = FakeSource(::readBaseline, store, this)
        second.load("settings")
        assertEquals(Prefs(muted = setOf(AlertKind.SLOW), hotAt = 78, look = Look.DARK), second.state.value.prefs)
    }

    @Test fun updateProgress() = runTest {
        val store = MemoryPrefsStore()
        val fake = FakeSource(::readBaseline, store, this)
        fake.load("box")
        fake.send(Action.CheckUpdate)
        assertEquals(UpdateStep.CHECKING, fake.state.value.update.step)
        advanceTimeBy(700); runCurrent()
        assertEquals(UpdateStep.AVAILABLE, fake.state.value.update.step)

        fake.send(Action.Download)
        assertEquals(UpdateStep.LOADING, fake.state.value.update.step)
        advanceTimeBy(600); runCurrent()
        assertTrue(fake.state.value.update.gotBytes > 0L)
        assertTrue(fake.state.value.update.gotBytes < fake.state.value.update.totalBytes)

        advanceTimeBy(4000); runCurrent()
        assertEquals(UpdateStep.READY, fake.state.value.update.step)

        fake.send(Action.Install)
        assertEquals(UpdateStep.INSTALLING, fake.state.value.update.step)
        advanceTimeBy(900); runCurrent()
        assertEquals("v0.4.0", fake.state.value.appVersion)
        assertEquals(UpdateStep.IDLE, fake.state.value.update.step)
    }

    @Test fun liveTicksSeparateReadingsFromSeriesShift() = runTest {
        val store = MemoryPrefsStore()
        val fake = FakeSource(::readBaseline, store, this)
        fake.load("daily")
        val before = fake.state.value.machine!!.instances.first { it.id == "chatbot" }

        fake.tickReadings()
        val afterReading = fake.state.value.machine!!.instances.first { it.id == "chatbot" }
        assertNotEquals(before.generation, afterReading.generation)
        assertEquals(before.series, afterReading.series)
        assertTrue(afterReading.past.isEmpty())

        fake.tickSeries()
        val afterSeries = fake.state.value.machine!!.instances.first { it.id == "chatbot" }
        assertEquals(before.series.take(3), afterSeries.past)
        assertEquals(before.series.size, afterSeries.series.size)
        assertNotEquals(before.series, afterSeries.series)
    }

    @Test fun bindingDemoFlowAndScenesList() = runTest {
        val fake = FakeSource(::readBaseline, MemoryPrefsStore(), this)
        assertTrue(fake.listScenes().any { it.group == "绑定" })

        fake.load("manual")
        fake.send(Action.Scanned("https://example.com"))
        assertEquals("这不是绑定推理机器的二维码。请扫描网页新建管理密钥时显示的二维码。", fake.state.value.binding?.error)

        val qr = """{"t":"llmon-bind","v":1,"id":"home-linux","addr":["http://192.168.1.20:8766","http://100.64.0.10:8766","https://llm.example.com"],"key":"llmon_p7d1x0qe_demo"}"""
        fake.send(Action.Scanned(qr))
        assertEquals(BindStep.VERIFY, fake.state.value.binding?.step)
        assertTrue(fake.state.value.binding!!.busy)
        advanceTimeBy(700); runCurrent()
        assertEquals(listOf(AddressState.OK, AddressState.TRYING, AddressState.TRYING), fake.state.value.binding!!.addresses.map { it.state })
        advanceTimeBy(1700); runCurrent()
        assertFalse(fake.state.value.binding!!.busy)
        assertEquals(listOf(AddressState.OK, AddressState.OK, AddressState.NEVER), fake.state.value.binding!!.addresses.map { it.state })

        fake.send(Action.SaveBinding)
        assertEquals(BindStep.NOTICE, fake.state.value.binding?.step)
        fake.send(Action.Notices(true))
        assertNull(fake.state.value.binding)
        assertEquals(1, fake.state.value.machines.size)

        // 已有机器时走「更新绑定」。
        fake.send(Action.StartBinding(BindStep.MANUAL))
        fake.send(Action.Connect("http://203.0.113.8:8766", "bad"))
        assertEquals("不能用公网 IP，请改用域名", fake.state.value.binding?.urlError)
        assertEquals("管理密钥不对或已吊销。请在网页新建一把。", fake.state.value.binding?.keyError)

        fake.send(Action.Connect("https://llm.example.com", "llmon_p7d1x0qe_demo"))
        assertTrue(fake.state.value.binding!!.busy)
        advanceTimeBy(1600); runCurrent()
        assertEquals(BindStep.UPDATE, fake.state.value.binding?.step)
        fake.send(Action.SaveBinding)
        assertNull(fake.state.value.binding)
        assertEquals(1, fake.state.value.machines.size)
        assertEquals("已更新绑定", fake.state.value.snack?.text)
    }

    @Test fun fakeOpsGatewaySupportsFullManagementFlow() = runTest {
        val fake = FakeSource(::readBaseline, MemoryPrefsStore(), this)
        fake.load("daily")
        val mid = fake.state.value.machine!!.id
        val ops = fake.ops

        // 1. 改显示名与模型标识（含冲突检测与移交）
        assertTrue(ops.setDisplayName(mid, "chatbot", "对话主助手") is Reply.Ok)
        assertEquals("对话主助手", fake.state.value.machine!!.instances.first { it.id == "chatbot" }.name)

        val conflict = ops.setModelIds(mid, "chatbot", listOf("chat", "coder"), listOf("chat", "chatbot"))
        assertTrue("占用其他实例模型标识应返回 409 冲突", conflict is Reply.Err && conflict.conflict()?.taken?.single()?.modelId == "coder")
        assertTrue(ops.setModelIds(mid, "chatbot", listOf("chat", "coder"), listOf("chat", "chatbot"), move = mapOf("coder" to "coder")) is Reply.Ok)
        assertTrue("coder" in fake.state.value.machine!!.instances.first { it.id == "chatbot" }.modelIds)
        assertFalse("coder" in fake.state.value.machine!!.instances.first { it.id == "coder" }.modelIds)

        // 2. 配置读写、保存新修订、换空闲端口与创建实例
        val cfgDoc = (ops.instanceConfig(mid, "chatbot") as Reply.Ok).value
        val patched = ops.patchInstanceConfig(mid, "chatbot", cfgDoc.copy(config = cfgDoc.config.copy(listenPort = 18081)), summary = "改端口测试")
        assertTrue(patched is Reply.Ok)
        assertEquals("100.64.0.10:18081", fake.state.value.machine!!.instances.first { it.id == "chatbot" }.address)

        val portChanged = ops.changePort(mid, "chatbot", start = false)
        assertTrue(portChanged is Reply.Ok)
        assertTrue(fake.state.value.machine!!.instances.first { it.id == "chatbot" }.address.startsWith("127.0.0.1:"))

        val created = ops.createInstance(mid, InstanceConfig(name = "new-qa", frameworkVersionId = "fw-llama", modelPath = "/srv/models/gguf/Qwen3-8B-Instruct-Q4_K_M.gguf", autostart = true), listOf("new-qa"))
        assertTrue(created is Reply.Ok)
        assertTrue(fake.state.value.machine!!.instances.any { it.id == "new-qa" })

        // 3. 统一端口切换与接过地址
        val fwdOff = (ops.updateForward(mid, ForwardPatch(enabled = false)) as Reply.Ok).value
        assertFalse(fwdOff.enabled)
        val adoptTask = (ops.adoptForward(mid, "chatbot", "rev-1", listOf("chat-unified")) as Reply.Ok).value
        assertEquals("adopt", adoptTask.kind)
        assertTrue(fake.state.value.machine!!.forward!!.enabled)

        // 4. 模型目录增删、Strata 准备、框架刷新与安装
        val dirs = (ops.modelDirs(mid) as Reply.Ok).value
        val nextDirs = (ops.setModelDirs(mid, dirs.dirs + ModelDir("/mnt/extra-models"), dirs.revision) as Reply.Ok).value
        assertEquals(dirs.dirs.size + 1, nextDirs.dirs.size)

        val prep = (ops.prepareStrata(mid, StrataPreparation("fw-strata", "qwen3-moe", "30B-A3B-Q4", "/srv/models/gguf", "official")) as Reply.Ok).value
        assertEquals("prepare", prep.kind)
        assertTrue(ops.refreshFramework(mid, "fw-llama") is Reply.Ok)
        val dl = (ops.downloadFramework(mid, "llama.cpp", "b13325") as Reply.Ok).value
        assertEquals("download", dl.kind)

        // 5. 接管预览与切换、开机自启顺序
        val preview = (ops.previewTakeover(mid, "llama-legacy-chat.service") as Reply.Ok).value
        val switched = (ops.switchTakeover(mid, preview.previewId, acceptDifferences = true) as Reply.Ok).value
        assertEquals("takeover", switched.kind)
        assertTrue(fake.state.value.machine!!.instances.any { it.id == "llama-legacy-chat" })

        val autostart = ops.setAutostartOrder(mid, listOf(
            AutostartItem("coder", "rev-18", true, 10),
            AutostartItem("chatbot", "rev-18", false, 20),
        ))
        assertTrue(autostart is Reply.Ok)
        assertEquals("coder", fake.state.value.machine!!.instances.first().id)
        assertFalse(fake.state.value.machine!!.instances.first { it.id == "chatbot" }.autostart)

        // 6. 取消与重试后台任务
        val cancelled = (ops.cancelTask(mid, dl.id) as Reply.Ok).value
        assertEquals("cancelled", cancelled.state)
        val retried = (ops.retryTask(mid, dl.id) as Reply.Ok).value
        assertEquals("running", retried.state)

        // 7. 显卡监控开关与备注
        val updatedGpus = (ops.updateGpuSetting(mid, "gpu-0", monitored = false, note = "临时维护") as Reply.Ok).value
        assertFalse(updatedGpus.first { it.id == "gpu-0" }.monitored)
        assertEquals("临时维护", updatedGpus.first { it.id == "gpu-0" }.note)
        assertFalse(fake.state.value.machine!!.gpus.first().monitored)
        assertEquals("临时维护", fake.state.value.machine!!.gpus.first().note)

        // 8. 非失败实例日志与 lastHealthyRevisionId
        val logs = (ops.instanceLogs(mid, "chatbot", 200) as Reply.Ok).value
        assertTrue("instanceLogs 应返回模拟日志行", logs.isNotEmpty())
        val updatedCfg = (ops.instanceConfig(mid, "chatbot") as Reply.Ok).value
        assertTrue("instanceConfig 应返回合理的 lastHealthyRevisionId", updatedCfg.lastHealthyRevisionId.isNotEmpty())
    }

    @Test fun interruptedUndoKeepsOnlyItsOwnTimeAndField() = runTest {
        var current: Snack? = null
        val queue = SnackQueue<Int>(this, { testScheduler.currentTime }) { current = it }
        val first = queue.show("温度", "a", "temp", matches = { it == 8 }, restore = { 5 })
        queue.pause(false, first.id)
        testScheduler.advanceTimeBy(900)
        val other = queue.show("地址", "a", "address")
        assertTrue(queue.busy)
        queue.dismiss(first.id)
        assertEquals(other.id, current!!.id)
        queue.dismiss(other.id)
        assertTrue(current!!.paused)
        assertNull(queue.claim(first.id))
        assertEquals(5600L, current!!.remainingMs)
        queue.pause(false, first.id)
        val point = queue.claim(first.id)!!
        assertNull(current)
        assertTrue(queue.busy)
        assertNull(queue.claim(first.id))
        assertEquals(7, queue.undo(point, 7))
        assertEquals(5, queue.undo(point, 8))
        queue.finish(point)
        assertFalse(queue.busy)
        val replaced = queue.show("温度", "a", "temp")
        queue.show("地址", "a", "address")
        val last = queue.show("新温度", "a", "temp")
        assertNull(queue.claim(replaced.id))
        queue.pause(false, last.id)
        testScheduler.advanceTimeBy(6499)
        testScheduler.runCurrent()
        assertEquals(last.id, current!!.id)
        testScheduler.advanceTimeBy(1)
        testScheduler.runCurrent()
        assertEquals("address", current!!.targetKey)
        queue.invalidate("a")
        assertNull(current)
        assertFalse(queue.busy)
    }

    @Test fun claimedUndoSurvivesExpiryAndUnrelatedSnacks() = runTest {
        var shown: Snack? = null
        val queue = SnackQueue<Int>(this, { testScheduler.currentTime }) { shown = it }
        val waiting = queue.show("地址", "a", "address")
        val first = queue.show("温度", "a", "temp", matches = { it == 8 }, restore = { 5 })
        queue.pause(false, first.id)
        advanceTimeBy(6499)
        val point = queue.claim(first.id)!!
        assertNull(shown)
        val other = queue.show("已保存", "b")
        advanceTimeBy(7000)
        assertTrue(queue.busy)
        assertEquals(5, queue.undo(point, 8))
        queue.finish(point)
        assertEquals(other.id, shown!!.id)
        queue.dismiss(other.id)
        assertEquals(waiting.id, shown!!.id)
        queue.dismiss(waiting.id)
        assertFalse(queue.busy)
        val w2 = queue.show("地址二", "a", "address")
        val f2 = queue.show("温度二", "a", "temp", matches = { it == 8 }, restore = { 5 })
        queue.pause(false, f2.id)
        val p2 = queue.claim(f2.id)!!
        assertNull(shown)
        queue.finish(p2)
        assertEquals(w2.id, shown!!.id)
        assertTrue(shown!!.paused)
        queue.dismiss(w2.id)
        assertFalse(queue.busy)
    }

    @Test fun claimedUndoStillChecksVersionBindingAndOwner() = runTest {
        val queue = SnackQueue<Int>(this, { testScheduler.currentTime }) {}
        fun claim(): UndoPoint<Int> {
            val n = queue.show("温度", "a", "temp", restore = { 5 })
            queue.pause(false, n.id)
            return queue.claim(n.id)!!
        }
        val first = claim()
        queue.show("新温度", "a", "temp")
        assertEquals(8, queue.undo(first, 8))
        queue.invalidate("a")
        assertFalse(queue.busy)
        val second = claim()
        queue.finish(first)
        assertTrue(queue.busy)
        assertEquals(5, queue.undo(second, 8))
        queue.clear()
        assertFalse(queue.busy)
        assertEquals(8, queue.undo(second, 8))
        val third = claim()
        queue.invalidate("a")
        assertEquals(8, queue.undo(third, 8))
        assertFalse(queue.busy)
    }
}
