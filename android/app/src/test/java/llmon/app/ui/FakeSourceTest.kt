package llmon.app.ui

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import llmon.app.FakeSource
import llmon.app.PrefsStore
import llmon.app.core.*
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

    @Test fun sampleFinishesLoadingAndStartsGenerating() = runTest {
        val fake = FakeSource(::readBaseline, MemoryPrefsStore(), this)
        fake.load("daily")
        fake.send(Action.Request("q4-test", Op.START))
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

        fake.load("bind")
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
}
