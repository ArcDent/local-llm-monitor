package llmon.app.ui

import android.content.res.Configuration
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import llmon.app.MainActivity
import llmon.app.core.*
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class MonitoringTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val nowMs = ZonedDateTime.of(2026, 12, 24, 14, 32, 0, 0, zone).toInstant().toEpochMilli()
    private val clock = Clock.fixed(Instant.ofEpochMilli(nowMs), zone)
    private val still = object : MotionDurationScale { override val scaleFactor = 0f }
    private val giB = 1L shl 30

    private fun uiTest(
        width: Int = 390,
        fontScale: Float = 1f,
        block: AndroidComposeUiTest<MainActivity>.(mount: (@Composable () -> Unit) -> Unit) -> Unit,
    ) = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val mount: (@Composable () -> Unit) -> Unit = { content ->
            runOnUiThread {
                activity!!.setContent {
                    val config = Configuration(LocalConfiguration.current).also {
                        it.screenWidthDp = width
                        it.screenHeightDp = 844
                        it.fontScale = fontScale
                    }
                    CompositionLocalProvider(
                        LocalConfiguration provides config,
                        LocalDensity provides Density(3f, fontScale),
                    ) {
                        LlmonTheme(false) {
                            CompositionLocalProvider(
                                LocalClock provides clock,
                                LocalInsets provides Insets(40.dp, 34.dp),
                            ) {
                                Box(Modifier.wrapContentSize(Alignment.TopStart, unbounded = true).requiredSize(width.dp, 844.dp)) {
                                    content()
                                }
                            }
                        }
                    }
                }
            }
            waitForIdle()
        }
        block(mount)
    }

    private fun addr(url: String = "http://192.168.1.20:8766", via: Via = Via.LAN, state: AddressState = AddressState.OK, reason: String = "") =
        AddressView(url, via, state, reason)

    private fun inst(
        id: String,
        name: String = id,
        state: RunState = RunState.RUNNING,
        gen: Double? = 46.0,
        prompt: Double? = 120.0,
        proc: Int? = 2,
        queued: Int? = 0,
        vramGiB: Long? = 8,
        series: List<Double?> = List(12) { 40.0 },
        color: Int = 1,
        reason: String = "",
        log: List<String> = emptyList(),
        queueAlert: Boolean = false,
        ttftMs: Double? = 1500.0,
        ttftWithQueue: Boolean = false,
        kvRatio: Double? = 0.31,
        kvNote: String = "包含留在槽里供复用的提示缓存",
    ) = Instance(
        id = id, name = name, state = state, framework = "llama.cpp b13302", model = "model.gguf",
        address = "100.64.0.10:8081", modelIds = listOf(id), revision = 18,
        generation = gen, prompt = prompt, processing = proc, queued = queued, queueAlert = queueAlert,
        vramBytes = vramGiB?.times(giB), ttftMs = ttftMs, ttftWithQueue = ttftWithQueue,
        kvRatio = kvRatio, kvNote = kvNote, since = nowMs - 3_600_000L, restarts = 0,
        reason = reason, shortReason = reason, log = log, color = color, series = series,
    )

    private fun gpu(
        index: Int = 0,
        temp: Double? = 62.0,
        power: Double? = 218.0,
        util: Double? = 0.87,
        usedGiB: Long? = 19,
        totalGiB: Long? = 24,
        parts: List<GpuPart>? = listOf(GpuPart("chatbot", 8 * giB), GpuPart("coder", 10 * giB)),
        otherGiB: Long? = 1,
    ) = Gpu(
        id = "gpu-$index", index = index, name = "RTX 4090", temperature = temp, power = power, utilization = util,
        usedBytes = usedGiB?.times(giB), totalBytes = totalGiB?.times(giB), parts = parts, otherBytes = otherGiB?.times(giB),
        temperatures = listOf(58.0, 60.0, null, 62.0), utilizations = listOf(0.5, null, 0.87),
    )

    private fun machine(
        id: String = "home-linux",
        name: String = id,
        instances: List<Instance> = listOf(inst("chatbot"), inst("coder", gen = 0.0, prompt = 0.0, proc = 0, queued = 0, vramGiB = 10, color = 2)),
        gpus: List<Gpu> = listOf(gpu()),
        alerts: List<Alert> = emptyList(),
        past: List<PastAlert> = emptyList(),
        loading: Boolean = false,
        staleSince: Long? = null,
        trouble: Trouble = Trouble.NONE,
        route: Int = 0,
        checkedAt: Long = nowMs - 60_000L,
        addresses: List<AddressView> = listOf(addr()),
        sampleTsMs: Long? = if (checkedAt > 0L) nowMs else null,
        exactSampleTs: Boolean = sampleTsMs != null,
        cachedRange: MetricRange? = if (sampleTsMs != null) MetricRange.M15 else null,
    ) = Machine(
        id = id, name = name, addresses = addresses, route = route, trouble = trouble,
        loading = loading, staleSince = staleSince, checkedAt = checkedAt,
        cachedRange = cachedRange, sampleTsMs = sampleTsMs, exactSampleTs = exactSampleTs,
        instances = instances, gpus = gpus, alerts = alerts, past = past,
    )

    private fun tagText(node: SemanticsNode): String {
        val parts = mutableListOf<String>()
        fun collect(n: SemanticsNode) {
            n.config.getOrNull(SemanticsProperties.Text)?.forEach { parts += it.text }
            n.config.getOrNull(SemanticsProperties.EditableText)?.let { if (it.text.isNotEmpty()) parts += it.text }
            for (child in n.children) collect(child)
        }
        collect(node)
        return parts.joinToString("").replace("\u200B", "")
    }

    private fun AndroidComposeUiTest<MainActivity>.textOf(tag: String): String =
        tagText(onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode())

    private fun textColor(node: SemanticsNode): Color {
        fun find(n: SemanticsNode): Color? {
            val out = mutableListOf<TextLayoutResult>()
            n.config.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(out)
            out.firstOrNull()?.let { return it.layoutInput.style.color }
            for (child in n.children) find(child)?.let { return it }
            return null
        }
        return find(node) ?: error("找不到文本样式")
    }

    @Test fun openAppShowsBoardOrderAndKeepsInstanceOrderWhenReadingsChange() = uiTest { mount ->
        var state by mutableStateOf(AppState(machines = listOf(machine())))
        mount { App(state, remember { Nav() }) {} }

        val yHead = onNodeWithTag("head.name", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.y
        onNodeWithTag("head.route", true).assertDoesNotExist()
        val yGen = onNodeWithTag("fig.gen", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.y
        val yStream = onNodeWithTag("stream", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.y
        val yGlance = onNodeWithTag("glance", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.y
        val yFirst = onNodeWithTag("inst.chatbot", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.y
        val ySecond = onNodeWithTag("inst.coder", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.y
        assertTrue(yHead < yGen && yGen < yStream && yStream < yGlance && yGlance < yFirst && yFirst < ySecond)
        assertTrue(textOf("fig.gen").contains("46"))
        assertTrue(textOf("glance.hot").contains("62°C"))
        assertEquals("运行中", textOf("inst.chatbot.state"))

        // 读数大幅变化后，行顺序保持不变。
        runOnUiThread {
            val m = state.machine!!
            state = state.copy(machines = listOf(m.copy(instances = listOf(
                m.instances[0].copy(generation = 1.0),
                m.instances[1].copy(generation = 999.0, processing = 8),
            ))))
        }
        waitForIdle()
        val afterFirst = onNodeWithTag("inst.chatbot", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.y
        val afterSecond = onNodeWithTag("inst.coder", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.y
        assertTrue(afterFirst < afterSecond)
    }

    @Test fun todoAlertsNavigateToDetailGpuAndOtherMachinesAndHideWhenEmpty() = uiTest { mount ->
        val nav = Nav()
        val failed = inst("chatbot", state = RunState.FAILED, gen = null, proc = null, queued = null, vramGiB = null, reason = "显存不足")
        val a1 = Alert("f1", AlertKind.FAILED, instanceId = "chatbot", title = "chatbot 启动失败", text = "显存不足")
        val a2 = Alert("h0", AlertKind.HOT, gpuIndex = 0, title = "显卡 0 温度 87°C", text = "提醒温度 85°C")
        val other1 = machine("nas-lab", alerts = listOf(Alert("o1", AlertKind.EXITED, title = "a 意外退出", text = "")))
        val other2 = machine("office", alerts = listOf(
            Alert("o2", AlertKind.QUEUE, title = "b 在排队", text = ""),
            Alert("o3", AlertKind.SLOW, title = "c 变慢", text = ""),
        ))
        var state by mutableStateOf(AppState(machines = listOf(
            machine(instances = listOf(failed), gpus = listOf(gpu(temp = 87.0)), alerts = listOf(a1, a2)),
            other1, other2,
        )))
        mount { App(state, nav) {} }

        onNodeWithTag("todo.0.title", useUnmergedTree = true).assertTextEquals("chatbot 启动失败")
        onNodeWithTag("todo.0.text", useUnmergedTree = true).assertTextEquals("显存不足")
        onNodeWithTag("todo.more.text", useUnmergedTree = true).assertTextEquals("另外 2 台推理机器有 3 项异常")

        onNodeWithTag("todo.0", useUnmergedTree = true).performClick()
        runOnIdle { assertEquals("chatbot", nav.place.detail) }
        runOnIdle { nav.back() }
        waitForIdle()

        onNodeWithTag("todo.1", useUnmergedTree = true).performClick()
        runOnIdle { assertEquals(Tab.GPU, nav.place.tab) }
        runOnIdle { nav.show(Tab.DASH) }
        waitForIdle()

        onNodeWithTag("todo.more", useUnmergedTree = true).performClick()
        runOnIdle { assertTrue(nav.place.machinesMenu) }
        runOnIdle { nav.machinesMenu(false) }

        // 无异常时不占位。
        runOnUiThread { state = AppState(machines = listOf(machine())) }
        waitForIdle()
        onNodeWithTag("todo.0", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("todo.more", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test fun recoveredAlertsShowSingleOrGroupedAndStayGoneAfterSwipeDismiss() = uiTest { mount ->
        val t302 = ZonedDateTime.of(2026, 12, 24, 3, 2, 0, 0, zone).toInstant().toEpochMilli()
        val t304 = ZonedDateTime.of(2026, 12, 24, 3, 4, 0, 0, zone).toInstant().toEpochMilli()
        val p1 = PastAlert("r1", "chatbot", "崩溃过", t302, t304)
        val p2 = PastAlert("r2", "coder", "排过队", t302 + 600_000, t304 + 600_000)
        val dismissed = mutableListOf<String>()
        var state by mutableStateOf(AppState(machines = listOf(machine(past = listOf(p1)))))
        mount {
            App(state, remember { Nav() }) { act ->
                if (act is Action.DismissPast) {
                    dismissed += act.id
                    val m = state.machine!!
                    state = state.copy(machines = listOf(m.copy(past = m.past.filterNot { it.id == act.id })))
                }
            }
        }

        onNodeWithTag("past.text", useUnmergedTree = true).assertTextEquals("chatbot 3:02 崩溃过，3:04 已恢复")
        onNodeWithTag("past", useUnmergedTree = true).performTouchInput { swipeRight(startX = 20f, endX = 600f) }
        waitForIdle()
        assertEquals(listOf("r1"), dismissed)
        onNodeWithTag("past", useUnmergedTree = true).assertDoesNotExist()

        // 多条合成一行，点开后依次划掉第一条和第二条，不串位。
        runOnUiThread { state = AppState(machines = listOf(machine(past = listOf(p1, p2)))) }
        waitForIdle()
        onNodeWithTag("past.text", useUnmergedTree = true).assertTextEquals("已恢复异常 2 条")
        onNodeWithTag("past", useUnmergedTree = true).performClick()
        waitForIdle()
        onNodeWithTag("past.item.0", useUnmergedTree = true).performTouchInput { swipeRight(startX = 20f, endX = 600f) }
        waitForIdle()
        assertEquals(listOf("r1", "r1"), dismissed)
        onNodeWithTag("past.text", useUnmergedTree = true).assertTextEquals("coder 3:12 排过队，3:14 已恢复")
        onNodeWithTag("past", useUnmergedTree = true).performTouchInput { swipeRight(startX = 20f, endX = 600f) }
        waitForIdle()
        assertEquals(listOf("r1", "r1", "r2"), dismissed)
        onNodeWithTag("past", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test fun idleRequiresAllFourZerosAndStoppedOrFailedShowNoZeros() = uiTest { mount ->
        val list = listOf(
            inst("allzero", gen = 0.0, prompt = 0.0, proc = 0, queued = 0),
            inst("nogen", gen = null, prompt = 0.0, proc = 0, queued = 0),
            inst("noprompt", gen = 0.0, prompt = null, proc = 0, queued = 0),
            inst("noproc", gen = 0.0, prompt = 0.0, proc = null, queued = 0),
            inst("busypr", gen = 0.0, prompt = 12.0, proc = 0, queued = 0),
            inst("noqueue", gen = 0.0, prompt = 0.0, proc = 0, queued = null),
            inst("stopped", state = RunState.STOPPED, gen = 0.0, prompt = 0.0, proc = 0, queued = 0, vramGiB = 0),
            inst("failed", state = RunState.FAILED, gen = 0.0, prompt = 0.0, proc = 0, queued = 0, vramGiB = 0, reason = "显存不足"),
        )
        mount { App(AppState(machines = listOf(machine(instances = list))), remember { Nav() }) {} }

        onNodeWithTag("inst.allzero.gen", useUnmergedTree = true).assertTextEquals("空闲")
        onNodeWithTag("inst.nogen.gen", useUnmergedTree = true).assertTextEquals("不可用")
        onNodeWithTag("inst.noprompt.gen", useUnmergedTree = true).assertTextEquals("0 tok/s")
        onNodeWithTag("inst.noproc.gen", useUnmergedTree = true).assertTextEquals("0 tok/s")
        onNodeWithTag("inst.busypr.gen", useUnmergedTree = true).assertTextEquals("0 tok/s")
        onNodeWithTag("inst.noqueue.gen", useUnmergedTree = true).assertTextEquals("0 tok/s")
        onNodeWithTag("inst.noqueue.queue", useUnmergedTree = true).assertTextEquals("排队 不可用")

        // 已停止和失败不显示 0 读数。
        for (id in listOf("stopped", "failed")) {
            onNodeWithTag("inst.$id.gen", useUnmergedTree = true).assertDoesNotExist()
            onNodeWithTag("inst.$id.queue", useUnmergedTree = true).assertDoesNotExist()
            onNodeWithTag("inst.$id.vram", useUnmergedTree = true).assertDoesNotExist()
        }
        onNodeWithTag("inst.failed.read", useUnmergedTree = true).assertTextEquals("显存不足")
    }

    @Test fun searchAppearsAtNineFiltersAlertsShowsEmptyAndSurvivesRefresh() = uiTest { mount ->
        fun makeInstances(n: Int) = List(n) { i ->
            inst("i$i", name = "model-$i", gen = 10.0 + i, color = (i % 12) + 1)
        }
        var state by mutableStateOf(AppState(machines = listOf(machine(instances = makeInstances(8)))))
        mount { App(state, remember { Nav() }) {} }

        onNodeWithTag("find", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("stream.sum", useUnmergedTree = true).assertDoesNotExist()

        runOnUiThread {
            state = AppState(machines = listOf(machine(instances = makeInstances(9))))
        }
        waitForIdle()
        onNodeWithTag("find.input", useUnmergedTree = true).assertExists()
        onNodeWithTag("stream.sum", useUnmergedTree = true).assertTextEquals("9 个实例合计")

        // 20 个正常实例下点「只看异常」显示「没有符合的实例」。
        runOnUiThread {
            state = AppState(machines = listOf(machine(instances = makeInstances(20))))
        }
        waitForIdle()
        onNodeWithTag("find.only", useUnmergedTree = true).performScrollTo().performClick()
        waitForIdle()
        onNodeWithTag("empty.0", useUnmergedTree = true).assertTextEquals("没有符合的实例")

        // 出现异常实例（含 SLOW 告警）时只留下有异常的。
        runOnUiThread {
            val base = makeInstances(20).toMutableList()
            base[2] = base[2].copy(state = RunState.FAILED, reason = "崩溃")
            val slow = Alert("s5", AlertKind.SLOW, instanceId = "i5", title = "model-5 变慢", text = "3.2s")
            state = AppState(machines = listOf(machine(instances = base, alerts = listOf(slow))))
        }
        waitForIdle()
        onNodeWithTag("inst.i2", useUnmergedTree = true).assertExists()
        onNodeWithTag("inst.i5", useUnmergedTree = true).assertExists()
        onNodeWithTag("inst.i0", useUnmergedTree = true).assertDoesNotExist()

        // 切回全部，输入查找词，数据刷新不清空查找框。
        onNodeWithTag("find.only", useUnmergedTree = true).performScrollTo().performClick()
        onNodeWithTag("find.input", useUnmergedTree = true).performScrollTo().performTextInput("model-17")
        waitForIdle()
        onNodeWithTag("inst.i17", useUnmergedTree = true).assertExists()
        onNodeWithTag("inst.i0", useUnmergedTree = true).assertDoesNotExist()

        runOnUiThread {
            val m = state.machine!!
            state = state.copy(machines = listOf(m.copy(instances = m.instances.map { it.copy(generation = (it.generation ?: 0.0) + 5.0) })))
        }
        waitForIdle()
        onNodeWithTag("find.input", useUnmergedTree = true).assert(hasText("model-17"))
        onNodeWithTag("inst.i17", useUnmergedTree = true).assertExists()
        onNodeWithTag("inst.i0", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test fun switchMachineFromGpuUpdatesBoardAndSingleMachineIsNotButton() = uiTest { mount ->
        val nav = Nav(Place(Tab.GPU))
        val m1 = machine("home-linux", gpus = listOf(gpu(index = 0, temp = 62.0)))
        val m2 = machine(
            id = "nas-lab",
            instances = listOf(inst("embed", name = "embed-zh")),
            gpus = listOf(Gpu("g0", 0, "RTX 3060", 44.0, 32.0, 0.05, 2 * giB, 12 * giB, listOf(GpuPart("embed", 2 * giB)), null)),
        )
        var state by mutableStateOf(AppState(machines = listOf(m1)))
        mount {
            App(state, nav) { act ->
                if (act is Action.ShowMachine) state = state.copy(current = act.index)
            }
        }

        // 只有一台时机器名不能点、也不念成按钮。
        val singleNode = onNodeWithTag("head.machine", useUnmergedTree = true).fetchSemanticsNode()
        assertNull(singleNode.config.getOrNull(SemanticsActions.OnClick))
        assertNull(singleNode.config.getOrNull(SemanticsProperties.Role))

        // 两台时在显卡页换到 nas-lab，显卡页和看板一起换。
        runOnUiThread { state = AppState(machines = listOf(m1, m2), current = 0) }
        waitForIdle()
        val multiNode = onNodeWithTag("head.machine", useUnmergedTree = true).fetchSemanticsNode()
        assertEquals(Role.Button, multiNode.config.getOrNull(SemanticsProperties.Role))
        onNodeWithTag("head.machine", useUnmergedTree = true).performClick()
        waitForIdle()
        onNodeWithTag("menu.1", useUnmergedTree = true).performClick()
        waitForIdle()

        assertEquals("nas-lab", textOf("head.name"))
        assertTrue(textOf("gpu.0.name").contains("RTX 3060"))

        onNodeWithTag("tab.dash", useUnmergedTree = true).performClick()
        waitForIdle()
        assertEquals("nas-lab", textOf("head.name"))
        onNodeWithTag("inst.embed", useUnmergedTree = true).assertExists()
    }

    @Test fun gpuVramBreakdownOpensDetailUnmeasuredOtherOverheatAndNoGpu() = uiTest { mount ->
        val nav = Nav(Place(Tab.GPU))
        val measuredGpu = gpu(index = 0, temp = 87.0, usedGiB = 19, totalGiB = 24,
            parts = listOf(GpuPart("chatbot", 8 * giB), GpuPart("coder", 10 * giB)), otherGiB = 1)
        val hotAlert = Alert("hot:0", AlertKind.HOT, gpuIndex = 0, title = "显卡 0 温度 87°C", text = "提醒温度 85°C")
        var state by mutableStateOf(AppState(machines = listOf(machine(gpus = listOf(measuredGpu), alerts = listOf(hotAlert)))))
        mount { App(state, nav) {} }

        // 各段加起来等于已用（8 + 10 + 1 = 19 GiB），剩余 5 GiB；过热写「超过 85°C」。
        assertEquals(measuredGpu.usedBytes, measuredGpu.parts!!.sumOf { it.bytes } + measuredGpu.otherBytes!!)
        assertTrue(textOf("gpu.0.over").contains("超过 85°C"))
        assertEquals("19 GiB / 24 GiB", textOf("gpu.0.vram.1"))
        assertTrue(textOf("gpu.0.part.chatbot").contains("8 GiB"))
        assertTrue(textOf("gpu.0.part.coder").contains("10 GiB"))
        assertTrue(textOf("gpu.0.part.other").contains("1 GiB"))
        assertTrue(textOf("gpu.0.part.free").contains("5 GiB"))

        // 没有实测的其他程序写「不可用」，不用减法推（19 - 18 ≠ 1）。
        runOnUiThread {
            val unmeasured = measuredGpu.copy(otherBytes = null)
            state = AppState(machines = listOf(machine(gpus = listOf(unmeasured), alerts = listOf(hotAlert))))
        }
        waitForIdle()
        assertTrue(textOf("gpu.0.part.other").contains("不可用"))

        // 点实例名进它的详情。
        onNodeWithTag("gpu.0.part.chatbot", useUnmergedTree = true).performClick()
        waitForIdle()
        assertEquals("chatbot", nav.place.detail)
        onNodeWithTag("title", useUnmergedTree = true).assertTextEquals("chatbot")
        onNodeWithTag("back", useUnmergedTree = true).assert(
            SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("返回显卡")),
        )
        runOnIdle { nav.back() }
        waitForIdle()

        // 切回看板也有过热告警。
        runOnIdle { nav.show(Tab.DASH) }
        waitForIdle()
        onNodeWithTag("todo.0.title", useUnmergedTree = true).assertTextEquals("显卡 0 温度 87°C")

        // 没有读到显卡。
        runOnIdle { nav.show(Tab.GPU) }
        runOnUiThread { state = AppState(machines = listOf(machine(gpus = emptyList()))) }
        waitForIdle()
        onNodeWithTag("empty.0", useUnmergedTree = true).assertTextEquals("没有读到显卡")
    }

    @Test fun newInstanceHidesCurveAndDetailShowsFrameworkTtftAndKvNotes() = uiTest { mount ->
        val info = Wire.Info("m", "home-linux", "v0.3.0", "v1", "k", "手机", Scope.OPERATE)
        val noAlerts = Wire.Alerts(nowMs, true, emptyList(), emptyList())
        val latest = Wire.latest("""{"ts":$nowMs,"instances":[
            {"id":"a","generation_tps":20,"ttft_ms":420,"kv_cache_ratio":0.25},
            {"id":"b","generation_tps":20,"ttft_ms":850,"kv_cache_ratio":0.40}
        ],"gpus":[]}""")
        val items = Wire.instances("""{"instances":[
            {"id":"a","name":"llama-inst","state":"running","framework":"llama.cpp","framework_version":"b13302","model":"m.gguf","address":"127.0.0.1:8001","model_ids":["a"],"revision":1,"started_at":${nowMs - 120_000},"restarts":0},
            {"id":"b","name":"vllm-inst","state":"running","framework":"vllm","framework_version":"0.8.0","model":"qwen","address":"127.0.0.1:8002","model_ids":["b"],"revision":2,"started_at":${nowMs - 120_000},"restarts":1}
        ]}""")
        val range = Wire.range("""{"series":[{"kind":"instance","id":"b","metric":"generation_tps","points":[[1000,10],[11000,null],[21000,20]]}]}""")
        val m = machineView(info, items, noAlerts, latest, range).copy(addresses = listOf(addr()), checkedAt = nowMs)

        // 刚创建的 a 没有历史数据：不显示曲线那一块，其他内容照常；llama.cpp 写「不含排队时间」。
        val nav = Nav(Place(detail = "a"))
        mount { App(AppState(machines = listOf(m)), nav) {} }
        onNodeWithTag("ribbon", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("ribbon.cap", useUnmergedTree = true).assertDoesNotExist()
        assertEquals("llama-inst", textOf("title"))
        assertEquals("运行中", textOf("state"))
        assertTrue(textOf("since").contains("2 分钟"))
        onNodeWithTag("ttft", useUnmergedTree = true).assertTextEquals("420 ms")
        onNodeWithTag("ttft.why", useUnmergedTree = true).assertTextEquals("不含排队时间")
        onNodeWithTag("kv", useUnmergedTree = true).assertTextEquals("25 %")
        onNodeWithTag("kv.why", useUnmergedTree = true).assertTextEquals("包含留在槽里供复用的提示缓存")
        onNodeWithTag("facts.key.0", useUnmergedTree = true).assertTextEquals("框架版本")
        onNodeWithTag("facts.value.0", useUnmergedTree = true).assertTextEquals("llama.cpp b13302")
        onNodeWithTag("facts.key.1", useUnmergedTree = true).assertTextEquals("模型")
        onNodeWithTag("facts.value.1", useUnmergedTree = true).assertTextEquals("m.gguf")
        onNodeWithTag("facts.key.2", useUnmergedTree = true).assertTextEquals("服务名")
        assertEquals("llama-inst", textOf("facts.value.2"))
        onNodeWithTag("facts.key.3", useUnmergedTree = true).assertTextEquals("直连地址")
        onNodeWithTag("facts.value.3", useUnmergedTree = true).assertTextEquals("127.0.0.1:8001")
        onNodeWithTag("facts.key.4", useUnmergedTree = true).assertTextEquals("模型标识")
        onNodeWithTag("facts.value.4", useUnmergedTree = true).assertTextEquals("a")
        onNodeWithTag("facts.key.5", useUnmergedTree = true).assertTextEquals("修订")
        onNodeWithTag("facts.value.5", useUnmergedTree = true).assertTextEquals("#1")
        onNodeWithTag("facts.key.6", useUnmergedTree = true).assertTextEquals("重启次数")
        onNodeWithTag("facts.value.6", useUnmergedTree = true).assertTextEquals("0 次")

        // vLLM 有历史数据：显示曲线且写「含排队时间」与网页一致的 KV 口径。
        runOnIdle { nav.openDetail("b") }
        waitForIdle()
        onNodeWithTag("ribbon", useUnmergedTree = true).assertExists()
        onNodeWithTag("ttft.why", useUnmergedTree = true).assertTextEquals("含排队时间")
        onNodeWithTag("kv.why", useUnmergedTree = true).assertTextEquals("仅统计活跃请求占用，不含可淘汰提示缓存")
    }

    @Test fun failedDetailShowsReasonAndFiveLinesAt360x13AndExpands200ToBottom() = uiTest(width = 360, fontScale = 1.3f) { mount ->
        val lines = (1..200).map { "line %03d: log entry".format(it) }
        val failed = inst("chatbot", state = RunState.FAILED, gen = null, proc = null, queued = null, vramGiB = null,
            reason = "显存不足，还差 2.6 GiB。", log = lines)
        mount { App(AppState(machines = listOf(machine(instances = listOf(failed)))), remember { Nav(Place(detail = "chatbot")) }) {} }

        // 360 宽 1.3 倍字号，不滚动即可看到原因和末 5 行日志（都在悬浮栏之上）。
        val dockTop = onNodeWithTag("dock", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.top
        val failBounds = onNodeWithTag("fail", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        val logBounds = onNodeWithTag("log", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        assertTrue("原因底部 ${failBounds.bottom} 应在悬浮栏 $dockTop 上方", failBounds.bottom < dockTop)
        assertTrue("5 行日志底部 ${logBounds.bottom} 应在悬浮栏 $dockTop 上方", logBounds.bottom <= dockTop)
        val logFive = textOf("log")
        assertTrue(logFive.contains("line 196: log entry"))
        assertTrue(logFive.contains("line 200: log entry"))
        assertFalse(logFive.contains("line 001"))

        // 展开 200 行停在最后一行，收起回到 5 行。
        onNodeWithTag("log.more", useUnmergedTree = true).performClick()
        waitForIdle()
        assertEquals("只看最后 5 行", textOf("log.more.text"))
        assertTrue(textOf("log").contains("line 001: log entry"))
        val scroll = onNodeWithTag("log", useUnmergedTree = true).fetchSemanticsNode()
            .config.getOrNull(SemanticsProperties.VerticalScrollAxisRange)
        assertNotNull(scroll)
        assertTrue("200 行日志应可滚动", scroll!!.maxValue() > 0f)
        assertEquals("展开后应停在最后一行", scroll.maxValue(), scroll.value(), 1f)

        onNodeWithTag("log.more", useUnmergedTree = true).performClick()
        waitForIdle()
        assertEquals("查看最近 200 行", textOf("log.more.text"))
        assertFalse(textOf("log").contains("line 001"))
        assertNull(onNodeWithTag("log", useUnmergedTree = true).fetchSemanticsNode()
            .config.getOrNull(SemanticsProperties.VerticalScrollAxisRange))
    }

    @Test fun coldStartLoadingAndOfflineHideEmptyPromptUntilConnected() = uiTest { mount ->
        val nav = Nav()
        var state by mutableStateOf(AppState(machines = listOf(
            machine(instances = emptyList(), gpus = emptyList(), loading = true, route = -1),
        )))
        mount { App(state, nav) {} }

        // 首次连接写「正在连接」和机器名，不出现 0。
        onNodeWithTag("empty.0", useUnmergedTree = true).assertTextEquals("正在连接 home-linux")
        onNodeWithTag("fig.gen", useUnmergedTree = true).assertDoesNotExist()
        onAllNodesWithText("0", substring = true, useUnmergedTree = true).assertCountEquals(0)

        // 刚启动就连不上（从未读到过数据）：不写 0、不写「没有读到显卡」、不写「还没有生产实例，请在网页开启生产。」。
        runOnUiThread {
            state = AppState(machines = listOf(
                machine(instances = emptyList(), gpus = emptyList(), loading = false, route = -1,
                    staleSince = null, checkedAt = 0L, trouble = Trouble.UNREACHABLE),
            ))
        }
        waitForIdle()
        assertEquals("离线 · 没有缓存", textOf("head.fresh"))
        assertTrue(textOf("note.0").contains("所有地址都连不上 home-linux。"))
        onAllNodesWithText("0", substring = true, useUnmergedTree = true).assertCountEquals(0)
        onAllNodesWithText("还没有生产实例", substring = true, useUnmergedTree = true).assertCountEquals(0)
        onAllNodesWithText("没有读到显卡", useUnmergedTree = true).assertCountEquals(0)
        onNodeWithTag("fig.gen", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("fig.proc", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("fig.queue", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("glance.text", useUnmergedTree = true).assertDoesNotExist()

        // 显卡页在冷启动连不上时也不误写「没有读到显卡」。
        runOnIdle { nav.show(Tab.GPU) }
        waitForIdle()
        assertEquals("离线 · 没有缓存", textOf("head.fresh"))
        onAllNodesWithText("没有读到显卡", useUnmergedTree = true).assertCountEquals(0)
        assertTrue(textOf("note.0").contains("所有地址都连不上 home-linux。"))

        // 真正连上且确实一个都没有时：弱权限提示需要完全权限，完全权限显示「开启生产」入口。
        runOnIdle { nav.show(Tab.DASH) }
        runOnUiThread {
            state = AppState(machines = listOf(machine(instances = emptyList(), gpus = emptyList())))
        }
        waitForIdle()
        assertEquals("还没有生产实例，需要完全权限的管理密钥才能在手机上开启生产。", textOf("empty.0"))
        assertEquals("没有读到显卡", textOf("glance.text"))

        runOnUiThread {
            state = AppState(machines = listOf(machine(instances = emptyList(), gpus = emptyList()).copy(scope = Scope.FULL)))
        }
        waitForIdle()
        onNodeWithTag("empty.act.0", useUnmergedTree = true).assertExists()
        assertEquals("开启生产", textOf("empty.act.0"))
    }

    @Test fun staleDataDimsAndShowsTimestampAndReasonAcrossBoardGpuAndDetailThenRecovers() = uiTest { mount ->
        val nav = Nav()
        val freshMachine = machine()
        val staleMachine = freshMachine.copy(staleSince = nowMs, trouble = Trouble.UNREACHABLE, route = -1)
        var state by mutableStateOf(AppState(machines = listOf(staleMachine)))
        mount { App(state, nav) {} }

        // 看板：显示停在几点、原因，数字保留且变淡。
        assertEquals("离线 · 数据截至 14:32", textOf("head.fresh"))
        assertTrue(textOf("note.0").contains("所有地址都连不上 home-linux"))
        assertTrue(textOf("fig.gen").contains("46"))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("fig.gen", useUnmergedTree = true).fetchSemanticsNode()))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("inst.chatbot.gen", useUnmergedTree = true).fetchSemanticsNode()))

        // 显卡页：同样显示停在几点、原因、数字保留且变淡。
        runOnIdle { nav.show(Tab.GPU) }
        waitForIdle()
        assertEquals("离线 · 数据截至 14:32", textOf("head.fresh"))
        assertTrue(textOf("note.0").contains("所有地址都连不上 home-linux"))
        assertTrue(textOf("gpu.0.temp").contains("62"))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("gpu.0.temp", useUnmergedTree = true).fetchSemanticsNode()))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("gpu.0.power", useUnmergedTree = true).fetchSemanticsNode()))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("gpu.0.vram.1", useUnmergedTree = true).fetchSemanticsNode()))

        // 详情页：同样显示停在几点、原因、数字保留且变淡。
        runOnIdle { nav.openDetail("chatbot") }
        waitForIdle()
        assertEquals("离线 · 数据截至 14:32", textOf("head.fresh"))
        assertTrue(textOf("note.0").contains("所有地址都连不上 home-linux"))
        assertEquals("1.5 s", textOf("ttft"))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("ttft", useUnmergedTree = true).fetchSemanticsNode()))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("kv", useUnmergedTree = true).fetchSemanticsNode()))

        // 恢复后三页自动变回正常颜色和状态，提示消失。
        runOnUiThread { state = AppState(machines = listOf(freshMachine)) }
        waitForIdle()
        onNodeWithTag("head.fresh", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("note.0", useUnmergedTree = true).assertDoesNotExist()
        assertEquals(Colors.light.ink, textColor(onNodeWithTag("ttft", useUnmergedTree = true).fetchSemanticsNode()))

        runOnIdle { nav.back() }
        waitForIdle()
        assertEquals("刚刚更新", textOf("head.fresh"))
        onNodeWithTag("note.0", useUnmergedTree = true).assertDoesNotExist()
        assertEquals(Colors.light.ink, textColor(onNodeWithTag("gpu.0.temp", useUnmergedTree = true).fetchSemanticsNode()))
        assertEquals(Colors.light.ink, textColor(onNodeWithTag("gpu.0.power", useUnmergedTree = true).fetchSemanticsNode()))

        runOnIdle { nav.show(Tab.DASH) }
        waitForIdle()
        assertEquals("刚刚更新", textOf("head.fresh"))
        onNodeWithTag("note.0", useUnmergedTree = true).assertDoesNotExist()
        assertEquals(Colors.light.ink, textColor(onNodeWithTag("fig.gen", useUnmergedTree = true).fetchSemanticsNode()))
    }

    @Test fun revokedKeyShowsTimestampReasonAndDimmedReadingsOnDetailAndGpuPages() = uiTest { mount ->
        val nav = Nav(Place(detail = "chatbot"))
        val sent = mutableListOf<Action>()
        var state by mutableStateOf(AppState(machines = listOf(machine())))
        mount { App(state, nav) { sent += it } }

        // 正常停在详情页时没有过期提示，读数为正常颜色。
        onNodeWithTag("head.fresh", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("note.0", useUnmergedTree = true).assertDoesNotExist()
        assertEquals(Colors.light.ink, textColor(onNodeWithTag("ttft", useUnmergedTree = true).fetchSemanticsNode()))

        // 密钥被吊销后，详情页立即显示停在几点、原因、更换管理密钥按钮，并淡化读数。
        runOnUiThread {
            state = AppState(machines = listOf(machine(staleSince = nowMs, trouble = Trouble.KEY, route = -1)))
        }
        waitForIdle()
        assertEquals("离线 · 数据截至 14:32", textOf("head.fresh"))
        assertTrue(textOf("note.0").contains("管理密钥不对或已吊销。请在网页新建一把。"))
        assertEquals("更换管理密钥", textOf("note.0.act.0.text"))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("ttft", useUnmergedTree = true).fetchSemanticsNode()))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("kv", useUnmergedTree = true).fetchSemanticsNode()))
        onNodeWithTag("note.0.act.0", useUnmergedTree = true).performClick()
        waitForIdle()
        assertTrue(sent.single() is Action.StartBinding)

        // 显卡页同样显示停在几点、密钥失效原因并淡化读数。
        runOnIdle { nav.show(Tab.GPU) }
        waitForIdle()
        assertEquals("离线 · 数据截至 14:32", textOf("head.fresh"))
        onNodeWithTag("head.route", true).assertDoesNotExist()
        assertTrue(textOf("note.0").contains("管理密钥不对或已吊销。请在网页新建一把。"))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("gpu.0.temp", useUnmergedTree = true).fetchSemanticsNode()))
        assertEquals(Colors.light.soft, textColor(onNodeWithTag("gpu.0.power", useUnmergedTree = true).fetchSemanticsNode()))
    }

    @Test fun unavailablePowerOrMetricShowsUnavailableWithoutAffectingOthers() = uiTest { mount ->
        val nav = Nav(Place(Tab.GPU))
        val m = machine(
            instances = listOf(inst("chatbot", gen = 46.0, proc = null, queued = null, vramGiB = null)),
            gpus = listOf(gpu(power = null, temp = 62.0, util = 0.87)),
        )
        mount { App(AppState(machines = listOf(m)), nav) {} }

        assertEquals("不可用", textOf("gpu.0.power"))
        assertEquals("62 °C", textOf("gpu.0.temp"))
        assertEquals("87 %", textOf("gpu.0.util"))

        runOnIdle { nav.show(Tab.DASH) }
        waitForIdle()
        assertTrue(textOf("fig.gen").contains("46"))
        assertEquals("不可用", textOf("fig.proc"))
        assertEquals("不可用", textOf("fig.queue"))
        assertEquals("显存 不可用", textOf("inst.chatbot.vram"))
    }

    @Test fun statusNamesMatchWebUseGibNoBenjiAndDisabledAddressInRouteList() = uiTest { mount ->
        val states = listOf(
            inst("s1", name = "r-run", state = RunState.RUNNING),
            inst("s2", name = "r-start", state = RunState.STARTING),
            inst("s3", name = "r-stop", state = RunState.STOPPED),
            inst("s4", name = "r-fail", state = RunState.FAILED, reason = "失败"),
            inst("s5", name = "r-disc", state = RunState.DISCONNECTED, reason = "连不上 systemd"),
            inst("s6", name = "r-unavail", state = RunState.UNAVAILABLE, reason = "读不到状态"),
        )
        val addrs = listOf(
            addr("http://192.168.1.20:8766", Via.LAN, AddressState.OTHER),
            addr("http://100.64.0.10:8766", Via.TAILSCALE, AddressState.OK),
        )
        mount { App(AppState(machines = listOf(machine(instances = states, addresses = addrs, route = 1))), remember { Nav() }) {} }

        assertEquals("运行中", textOf("inst.s1.state"))
        assertEquals("启动中", textOf("inst.s2.state"))
        assertEquals("已停止", textOf("inst.s3.state"))
        assertEquals("失败", textOf("inst.s4.state"))
        assertEquals("连接断开", textOf("inst.s5.state"))
        assertEquals("不可用", textOf("inst.s6.state"))
        onAllNodesWithText("本机", substring = true, useUnmergedTree = true).assertCountEquals(0)
        assertTrue(textOf("inst.s1.vram").contains("GiB"))

        // 有别的地址能用时，停用的地址只在地址列表里标明，不占主画面报错条。
        onNodeWithTag("note.0", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("head.route", true).assertDoesNotExist()
        onNodeWithTag("tab.set", true).performClick()
        assertEquals("经 Tailscale", textOf("row.home-linux.right"))
        onNodeWithTag("row.home-linux", true).performClick()
        assertEquals("连接方式 · 经 Tailscale", textOf("cap.0"))
        assertEquals("不是同一台，已停止使用", textOf("addr.0.state"))
        assertEquals("当前使用", textOf("addr.1.state"))
    }

    @Test fun touchPressFreezesRowsAndCancelsTapWhenTargetChanges() = uiTest { mount ->
        val nav = Nav()
        val sent = mutableListOf<Action>()
        val a = inst("a", name = "alpha", color = 1)
        val b = inst("b", name = "beta", color = 2)
        var state by mutableStateOf(AppState(machines = listOf(machine(instances = listOf(a, b)))))
        mount { App(state, nav) { sent += it } }

        // 看板新增自选指标区后实例列表位于首屏之下，先滚到可见区域（且避开底部悬浮栏）。
        onNodeWithTag("inst.b", useUnmergedTree = true).performScrollTo()
        waitForIdle()
        val boundsA = onNodeWithTag("inst.a", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        val boundsB = onNodeWithTag("inst.b", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot

        // 按住 A 时列表顺序改变，行位置不能移动；松手时原位置已变成 B，不触发打开详情。
        onNodeWithTag("inst.a.open", useUnmergedTree = true).performTouchInput { down(center) }
        runOnUiThread { state = AppState(machines = listOf(machine(instances = listOf(b, a)))) }
        waitForIdle()
        assertEquals(boundsA.top, onNodeWithTag("inst.a", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.top, 0.5f)
        assertEquals(boundsB.top, onNodeWithTag("inst.b", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.top, 0.5f)

        onNodeWithTag("inst.a.open", useUnmergedTree = true).performTouchInput { up() }
        waitForIdle()
        assertNull("松手时原位置已变，不应触发进入详情", nav.place.detail)
        // 松手后顺序更新为 [b, a]。
        assertTrue(
            onNodeWithTag("inst.b", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.top <
                onNodeWithTag("inst.a", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.top,
        )

        // 按住 B 的快捷按钮时列表变回 [a, b]，松手时也不触发重启。
        onNodeWithTag("inst.b.restart", useUnmergedTree = true).performTouchInput { down(center) }
        runOnUiThread { state = AppState(machines = listOf(machine(instances = listOf(a, b)))) }
        waitForIdle()
        onNodeWithTag("inst.b.restart", useUnmergedTree = true).performTouchInput { up() }
        waitForIdle()
        assertTrue("松手时原位置已变，不应触发快捷按钮", sent.isEmpty())

        // 正常点按不移动的行仍能进入详情。
        onNodeWithTag("inst.a.open", useUnmergedTree = true).performScrollTo().performClick()
        waitForIdle()
        assertEquals("a", nav.place.detail)
    }

    @Test fun extremeContentAt360x13HasNoHorizontalOverflowAndButtonsWork() = uiTest(width = 360, fontScale = 1.3f) { mount ->
        val longName = "model-sixty-characters-name-alpha-beta-gamma-delta-epsilon01"
        assertEquals(60, longName.length)
        val nav = Nav()
        val sent = mutableListOf<Action>()
        val instances = List(20) { i ->
            inst("i$i", name = if (i == 0) longName else "instance-long-$i", color = (i % 12) + 1)
        }
        val gpus = List(8) { i ->
            gpu(index = i, temp = 60.0 + i * 3, parts = listOf(GpuPart("i0", 8 * giB)), otherGiB = null)
        }
        mount { App(AppState(machines = listOf(machine(instances = instances, gpus = gpus))), nav) { sent += it } }

        val maxRight = 360f * 3f + 1f
        fun checkNoOverflow(tags: List<String>) {
            for (tag in tags) {
                val r = onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
                assertTrue("$tag 左边界 ${r.left} 溢出", r.left >= -1f)
                assertTrue("$tag 右边界 ${r.right} 超过 $maxRight", r.right <= maxRight)
            }
        }
        checkNoOverflow(listOf("head.name", "head.fresh"))
        onNodeWithTag("inst.i2", useUnmergedTree = true).performScrollTo()
        waitForIdle()
        checkNoOverflow(listOf("find.input", "find.only", "inst.i0.name", "inst.i0.restart", "inst.i0.stop"))
        onNodeWithTag("inst.i0.restart", useUnmergedTree = true).performClick()
        waitForIdle()
        assertEquals(Action.Request("i0", Op.RESTART), sent.single())

        // 8 张显卡在 360 宽 1.3 倍字号下不溢出，可展开并点进 60 字实例详情。
        runOnIdle { nav.show(Tab.GPU) }
        waitForIdle()
        checkNoOverflow(listOf("gpu.0", "gpu.0.name", "gpu.7"))
        onNodeWithTag("gpu.0", useUnmergedTree = true).performClick()
        waitForIdle()
        checkNoOverflow(listOf("gpu.0.part.i0", "gpu.0.part.i0.name"))
        onNodeWithTag("gpu.0.part.i0", useUnmergedTree = true).performClick()
        waitForIdle()
        assertEquals("i0", nav.place.detail)
        checkNoOverflow(listOf("title", "facts.value.0"))
    }

    @Test fun accessibilityIconButtonsAnnounceActionAndObjectAndStatesNotColorOnly() = uiTest { mount ->
        val m = machine(instances = listOf(
            inst("chatbot", name = "chatbot", state = RunState.RUNNING, queued = 3, queueAlert = true),
            inst("boot", name = "booter", state = RunState.STARTING),
            inst("bad", name = "broken", state = RunState.FAILED, reason = "显存不足"),
        ))
        mount { App(AppState(machines = listOf(m)), remember { Nav() }) {} }

        onNodeWithTag("inst.chatbot.restart", useUnmergedTree = true).assert(
            SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("重启 chatbot")),
        )
        onNodeWithTag("inst.chatbot.stop", useUnmergedTree = true).assert(
            SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("停止 chatbot")),
        )
        onNodeWithTag("inst.boot.stop", useUnmergedTree = true).assert(
            SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("停止加载 booter")),
        )
        onNodeWithTag("inst.chatbot.open", useUnmergedTree = true).assert(
            SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("chatbot，运行中，查看详情")),
        )
        // 状态用文字加图形表达，不只靠颜色。
        assertEquals("运行中", textOf("inst.chatbot.state"))
        assertEquals("启动中", textOf("inst.boot.state"))
        assertEquals("失败", textOf("inst.bad.state"))
    }
}
