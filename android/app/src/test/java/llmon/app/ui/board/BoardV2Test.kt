package llmon.app.ui.board

import android.content.res.Configuration
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import llmon.app.MainActivity
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.frame.Frame
import llmon.app.ui.frame.Nav
import llmon.app.ui.frame.Page
import llmon.app.ui.theme.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class BoardV2Test {
    private val still = object : MotionDurationScale { override val scaleFactor = 0f }
    private val now = 1_798_093_800_000L
    private val clock = Clock.fixed(Instant.ofEpochMilli(now), ZoneId.of("Asia/Shanghai"))

    private fun sampleInstance(
        id: String,
        name: String,
        color: Int,
        gen: Double = 40.0,
        speed: Double = 36.0,
        ttft: Double = 420.0,
        kv: Double = 0.28,
        state: RunState = RunState.RUNNING,
        revisionPending: Boolean = false,
    ): Instance = Instance(
        id = id,
        name = name,
        state = state,
        color = color,
        generation = if (state == RunState.RUNNING) gen else null,
        generationSpeed = if (state == RunState.RUNNING) speed else null,
        prompt = if (state == RunState.RUNNING) 180.0 else 0.0,
        processing = if (state == RunState.RUNNING) 1 else 0,
        queued = 0,
        vramBytes = if (state == RunState.RUNNING) 8L shl 30 else 0L,
        ttftMs = ttft,
        kvRatio = kv,
        itlMs = 24.0,
        cpuCores = 1.5,
        revisionPending = revisionPending,
        series = List(90) { gen + (it % 5) },
        metricSeries = mapOf(
            MetricId.GENERATION_SPEED to List(30) { speed + (it % 3) },
            MetricId.TTFT to List(30) { ttft + it * 2.0 },
            MetricId.KV_RATIO to List(30) { kv },
            MetricId.PROMPT_THROUGHPUT to List(30) { 180.0 },
            MetricId.REQUESTS_PROCESSING to List(30) { 1.0 },
            MetricId.REQUESTS_QUEUED to List(30) { 0.0 },
            MetricId.ITL to List(30) { 24.0 },
            MetricId.CPU to List(30) { 1.5 },
        ),
    )

    private fun sampleMachine(
        id: String = "home-linux",
        name: String = "home-linux",
        scope: Scope = Scope.FULL,
        instances: List<Instance>,
        tasks: List<BgTask> = emptyList(),
    ): Machine = Machine(
        id = id,
        name = name,
        scope = scope,
        version = "v0.3.0",
        addresses = listOf(AddressView("http://192.168.1.20:8766", Via.LAN, AddressState.OK)),
        route = 0,
        checkedAt = now - 30_000L,
        instances = instances,
        gpus = listOf(
            Gpu(
                id = "gpu-0",
                index = 0,
                name = "RTX 4090",
                temperature = 64.0,
                power = 210.0,
                utilization = 0.72,
                usedBytes = 16L shl 30,
                totalBytes = 24L shl 30,
                monitored = true,
                temperatures = List(30) { 60.0 + it * 0.1 },
                utilizations = List(30) { 0.65 + (it % 4) * 0.02 },
                powerSeries = List(30) { 200.0 + it },
                vramUsedSeries = List(30) { (16L shl 30).toDouble() },
            ),
        ),
        memoryTotalBytes = 64L shl 30,
        memoryUsedBytes = 28L shl 30,
        memoryUsedSeries = List(30) { (28L shl 30).toDouble() },
        tasks = tasks,
    )

    private fun runBoard(
        initial: AppState,
        width: Int = 390,
        fontScale: Float = 1f,
        block: AndroidComposeUiTest<MainActivity>.(
            setState: (AppState) -> Unit,
            nav: Nav,
            sent: MutableList<Action>,
        ) -> Unit,
    ) = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        var state by mutableStateOf(initial)
        val nav = Nav()
        val sent = mutableListOf<Action>()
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
                    LocalClock provides clock,
                    LocalInsets provides Insets(40.dp, 24.dp),
                ) {
                    LlmonTheme(false) {
                        Box(Modifier.wrapContentSize(Alignment.TopStart, unbounded = true).requiredSize(width.dp, 844.dp)) {
                            Frame(state, nav, { action ->
                                sent += action
                                when (action) {
                                    is Action.SetMetrics -> state = state.copy(prefs = state.prefs.copy(metrics = action.metrics))
                                    is Action.SetMetricRange -> state = state.copy(prefs = state.prefs.copy(metricRange = action.range))
                                    else -> Unit
                                }
                            }) { page ->
                                if (page == Page.Dash) BoardPage(state) { action ->
                                    sent += action
                                    when (action) {
                                        is Action.SetMetrics -> state = state.copy(prefs = state.prefs.copy(metrics = action.metrics))
                                        is Action.SetMetricRange -> state = state.copy(prefs = state.prefs.copy(metricRange = action.range))
                                        else -> Unit
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        waitForIdle()
        block({ next -> runOnIdle { state = next }; waitForIdle() }, nav, sent)
    }

    @Test fun pollingClearsConfirmationWhenItsRowLeavesTheAlertFilter() {
        val items = List(9) { sampleInstance("m$it", "model-$it", it + 1) }
        val machine = sampleMachine(instances = items)
        val alerted = machine.copy(instances = items.map { it.copy(queueAlert = it.id == "m0") })
        val state = AppState(listOf(alerted))
        runBoard(state) { set, _, sent ->
            onNodeWithTag("find.only", true).performSemanticsAction(SemanticsActions.OnClick)
            val asking = state.copy(ask = Ask("m0", Op.STOP, 1, 0))
            set(asking)
            onNodeWithTag("inst.m0", true).assertExists()
            onNodeWithText("确认停止").assertIsDisplayed()
            assertTrue(sent.isEmpty())
            set(asking.copy(machines = listOf(machine)))
            onNodeWithTag("inst.m0", true).assertDoesNotExist()
            assertEquals(listOf(Action.CancelAsk), sent)
            set(AppState(listOf(machine)))
            onNodeWithText("确认停止").assertDoesNotExist()
        }
    }

    @Test fun oneToThreeRunningModelsShowFilterButtonsAndLinkFocusToMetrics() {
        val m = sampleMachine(
            instances = listOf(
                sampleInstance("alpha", "alpha-chat", color = 1, gen = 48.0, speed = 48.0, ttft = 320.0, revisionPending = true),
                sampleInstance("beta", "beta-code", color = 2, gen = 22.0, speed = 22.0, ttft = 910.0),
                sampleInstance("gamma", "gamma-vl", color = 3, gen = 0.0, speed = 0.0, ttft = 500.0).copy(prompt = 0.0, processing = 0),
            ),
        )
        runBoard(AppState(machines = listOf(m))) { _, _, _ ->
            // 三个运行中模型各有一个 76 × 48dp 按钮，标题和画布顶部齐平。
            onAllNodesWithTag("model.pack", useUnmergedTree = true).assertCountEquals(0)
            onNodeWithText("模型筛选", useUnmergedTree = true).assertExists()
            val title = onNodeWithTag("model.title", true).fetchSemanticsNode()
            val stream = onNodeWithTag("stream", true).fetchSemanticsNode()
            assertEquals(stream.positionInRoot.y, title.positionInRoot.y, 1f)
            assertEquals(178 * 3, stream.size.height)
            for (i in 0..2) {
                val n = onNodeWithTag("model.$i", useUnmergedTree = true).fetchSemanticsNode()
                assertEquals(48 * 3, n.size.height)
                assertEquals(76 * 3, n.size.width)
            }
            onNodeWithTag("model.0.name", useUnmergedTree = true).assertTextEquals("alpha-chat")
            onNodeWithTag("model.2.gen", useUnmergedTree = true).assertTextEquals("空闲")
            onNodeWithTag("inst.alpha.pending").assertTextEquals("待重启生效")

            // 未聚焦时无清除胶囊；点 model.0 聚焦后出现清除胶囊，实例指标切为单模型，GPU 指标标「整卡」。
            onAllNodesWithTag("metrics.focus", useUnmergedTree = true).assertCountEquals(0)
            onNodeWithTag("model.0", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("metrics.focus", useUnmergedTree = true).assertExists()
            onNodeWithTag("metrics.focus", true).assertContentDescriptionEquals("只看 alpha-chat，清除筛选")
            // DEFAULT_METRICS[0] 是 GENERATION_SPEED：聚焦前是 0–48，聚焦 alpha-chat 后变为 48 tok/s。
            onNodeWithTag("metric.0.value", useUnmergedTree = true).assertTextContains("48", substring = true)
            // DEFAULT_METRICS[3] 是 VRAM（整卡）。
            onNodeWithTag("metric.3.tag", useUnmergedTree = true).assertTextEquals("整卡")

            // 再点 model.0 取消聚焦。
            onNodeWithTag("model.0", useUnmergedTree = true).performClick()
            waitForIdle()
            onAllNodesWithTag("metrics.focus", useUnmergedTree = true).assertCountEquals(0)

            // 再次聚焦后通过清除胶囊取消。
            onNodeWithTag("model.1", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("metrics.focus", useUnmergedTree = true).performClick()
            waitForIdle()
            onAllNodesWithTag("metrics.focus", useUnmergedTree = true).assertCountEquals(0)
        }
    }

    @Test fun fourPlusRunningModelsShowCompactPackAndOpenFullMenu() {
        val insts = (1..7).map { i ->
            sampleInstance("m$i", "model-$i", color = i, gen = 10.0 * i)
        }
        val m = sampleMachine(instances = insts)
        runBoard(AppState(machines = listOf(m))) { _, nav, _ ->
            onAllNodesWithTag("model.0", useUnmergedTree = true).assertCountEquals(0)
            onNodeWithTag("model.pack", useUnmergedTree = true).assertExists()
            onNodeWithTag("model.pack.count", useUnmergedTree = true).assertTextEquals("7 个")
            // 前 5 个色片 + 第 6 格 +2。
            onNodeWithTag("model.pack.tile.0", useUnmergedTree = true).assertExists()
            onNodeWithTag("model.pack.tile.5", useUnmergedTree = true).assertExists()
            onNodeWithText("+2", useUnmergedTree = true).assertExists()

            // 点击拼块打开完整运行中模型菜单，7 个模型全部列出。
            onNodeWithTag("model.pack", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("menu", useUnmergedTree = true).assertExists()
            onNodeWithTag("menu.0.name", useUnmergedTree = true).assertTextEquals("model-1".wrappable())
            onNodeWithTag("menu.6.name", useUnmergedTree = true).assertTextEquals("model-7".wrappable())

            // 点击某项聚焦该模型，再次打开菜单可见「显示全部模型」。
            onNodeWithTag("menu.2.text", true).assertTextEquals("30 tok/s · 显存占用 8 GiB")
            onNodeWithTag("menu.6", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithTag("metrics.focus", true).assertContentDescriptionEquals("只看 model-7，清除筛选")
            onNodeWithTag("model.pack.check.4", true).assertExists()

            onNodeWithTag("model.pack", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("menu.all", useUnmergedTree = true).assertExists()
            onNodeWithText("显示全部模型", useUnmergedTree = true).assertExists()

            // 点击右侧箭头直达该实例详情。
            onNodeWithTag("menu.1.open", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals("m2", nav.place.detail)
        }
    }

    @Test fun metricsPickerPresetsHideAllRangeAndExpandDetail() {
        val m = sampleMachine(
            instances = listOf(
                sampleInstance("alpha", "alpha-chat", color = 1, gen = 45.0, speed = 45.0, ttft = 380.0),
                sampleInstance("beta", "beta-code", color = 2, gen = 18.0, speed = 18.0, ttft = 820.0),
            ),
            tasks = listOf(BgTask("t1", "download", "下载 llama.cpp", "running", "下载中", 40, 100)),
        )
        val m2 = sampleMachine(id = "other", name = "nas-lab", instances = listOf(sampleInstance("solo", "solo", color = 4)))
        runBoard(AppState(machines = listOf(m, m2), current = 0)) { setState, nav, sent ->
            // 默认 6 项指标存在。
            onNodeWithTag("metrics.title", useUnmergedTree = true).assertTextEquals("实时指标")
            for (i in 0 until DEFAULT_METRICS.size) {
                onNodeWithTag("metric.$i", useUnmergedTree = true).assertExists()
            }

            // 展开指标选择器，测试 4 组快捷组合与全隐藏零崩溃。
            onNodeWithTag("metrics.pick", useUnmergedTree = true).performClick()
            waitForIdle()
            for (i in 0..3) onNodeWithTag("metrics.preset.$i", useUnmergedTree = true).assertExists()
            for (g in 0..3) onNodeWithTag("metrics.group.$g", useUnmergedTree = true).assertExists()

            // 点「精简 4」
            onNodeWithTag("metrics.preset.0", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(Action.SetMetrics(METRIC_PRESETS[0].metrics), sent.last())
            onAllNodesWithTag("metric.4", useUnmergedTree = true).assertCountEquals(0)

            // 点「全选 13」
            onNodeWithTag("metrics.preset.2", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(Action.SetMetrics(MetricId.entries), sent.last())
            onNodeWithTag("metric.12", useUnmergedTree = true).assertExists()

            // 点「全部隐藏」：零指标格，无崩溃，仍保留选择入口。
            onNodeWithTag("metrics.preset.3", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(Action.SetMetrics(emptyList()), sent.last())
            onAllNodesWithTag("metric.0", useUnmergedTree = true).assertCountEquals(0)

            // 单选切换指标（吞吐组第 0 项：生成速度）触发 Action.SetMetrics。
            onNodeWithTag("metrics.opt.0.0", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(Action.SetMetrics(listOf(MetricId.GENERATION_SPEED)), sent.last())
            onNodeWithTag("metric.0", useUnmergedTree = true).assertExists()

            // 收起选择器。
            onNodeWithTag("metrics.pick", useUnmergedTree = true).performClick()
            waitForIdle()

            // 切换 15m / 1h / 24h 触发 Action.SetMetricRange，同时保留中文无障碍说明。
            onNodeWithTag("metrics.range.0")
                .assertTextEquals("15m")
                .assertContentDescriptionEquals("时间范围 15 分钟")
            onNodeWithTag("metrics.range.1")
                .assertTextEquals("1h")
                .assertContentDescriptionEquals("时间范围 1 小时")
                .performClick()
            waitForIdle()
            assertEquals(Action.SetMetricRange(MetricRange.H1), sent.last())
            onNodeWithTag("metrics.range.2")
                .assertTextEquals("24h")
                .assertContentDescriptionEquals("时间范围 24 小时")
                .performClick()
            waitForIdle()
            assertEquals(Action.SetMetricRange(MetricRange.H24), sent.last())

            // 点击指标格原地展开详图，再点关闭按钮收起，然后再展开验证切机重置。
            onNodeWithTag("metric.0", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("mexp", useUnmergedTree = true).assertExists()
            onNodeWithTag("mexp.title", useUnmergedTree = true).assertTextEquals("生成速度")
            onNodeWithTag("mexp.plot", useUnmergedTree = true).assertExists()
            onNodeWithTag("mexp.row.0", useUnmergedTree = true).assertExists()

            onNodeWithTag("mexp.close", useUnmergedTree = true).performClick()
            waitForIdle()
            onAllNodesWithTag("mexp", useUnmergedTree = true).assertCountEquals(0)

            onNodeWithTag("metric.0", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("mexp", useUnmergedTree = true).assertExists()

            // 切换推理机器应重置聚焦、选择器与展开详图。
            onNodeWithTag("model.0", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("metrics.focus", useUnmergedTree = true).assertExists()
            setState(AppState(machines = listOf(m, m2), current = 1))
            onAllNodesWithTag("mexp", useUnmergedTree = true).assertCountEquals(0)
            onAllNodesWithTag("metrics.focus", useUnmergedTree = true).assertCountEquals(0)

            // 切回第一台验证运行中任务条点击跳 Sub.Tasks。
            setState(AppState(machines = listOf(m, m2), current = 0))
            onNodeWithTag("task.strip", useUnmergedTree = true).assertExists()
            onNodeWithTag("task.strip", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(Sub.Tasks, nav.place.sub)
        }
    }

    @Test fun launchButtonAndEmptyStateRespectKeyScope() {
        val fullEmpty = sampleMachine(scope = Scope.FULL, instances = emptyList())
        val operateEmpty = sampleMachine(scope = Scope.OPERATE, instances = emptyList())
        val readEmpty = sampleMachine(scope = Scope.READ, instances = emptyList())

        runBoard(AppState(machines = listOf(fullEmpty))) { setState, nav, _ ->
            // 空态只保留一组入口。
            onNodeWithTag("insts.title", useUnmergedTree = true).assertExists()
            onNodeWithTag("insts.launch", useUnmergedTree = true).assertDoesNotExist()
            onNodeWithText("还没有生产实例", useUnmergedTree = true).assertExists()
            onNodeWithText("开启生产", useUnmergedTree = true).assertExists()
            onNodeWithText("接管已有服务", useUnmergedTree = true).assertExists()

            // OPERATE 权限隐藏「+ 开启生产」，显示弱权限空态文案。
            setState(AppState(machines = listOf(operateEmpty)))
            onAllNodesWithTag("insts.launch", useUnmergedTree = true).assertCountEquals(0)
            onNodeWithText("还没有生产实例，需要完全权限的管理密钥才能在手机上开启生产。", useUnmergedTree = true).assertExists()

            // READ 权限同样隐藏「+ 开启生产」。
            setState(AppState(machines = listOf(readEmpty)))
            onAllNodesWithTag("insts.launch", useUnmergedTree = true).assertCountEquals(0)
            onNodeWithText("还没有生产实例，需要完全权限的管理密钥才能在手机上开启生产。", useUnmergedTree = true).assertExists()

            // 切回 FULL 并点击空态「开启生产」跳转 Sub.Launch。
            setState(AppState(machines = listOf(fullEmpty)))
            onNodeWithTag("empty.act.1", true).performScrollTo()
            onNodeWithTag("empty.act.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals(Sub.Launch, nav.place.sub)
        }
    }

    @Test fun railDimensionsAndWideFontRows() {
        for ((index, w) in listOf(360, 390, 430).withIndex()) {
            assertEquals(listOf(72, 76, 80)[index].dp, railWidth(w.dp, false))
            assertEquals(listOf(78, 80, 82)[index].dp, railWidth(w.dp, true))
        }
        assertEquals(listOf(160, 160, 178, 108, 124).map { it.dp }, (1..5).map { flowHeight(it, 1f) })
        assertEquals(listOf(176, 176, 207, 118, 146).map { it.dp }, (1..5).map { flowHeight(it, 1.3f) })
        val items = (1..3).map { sampleInstance("m$it", "same-prefix-chat-$it", it) }
        val app = AppState(machines = listOf(sampleMachine(instances = items)), prefs = Prefs(metrics = MetricId.entries))
        runBoard(app, 360, 1.3f) { _, _, _ ->
            fun n(tag: String) = onNodeWithTag(tag, true).fetchSemanticsNode()
            assertEquals(78 * 3, n("model.0").size.width)
            assertEquals(56 * 3, n("model.0").size.height)
            assertEquals(207 * 3, n("stream").size.height)
            for (layer in listOf("label", "value", "tag", "spark")) {
                assertEquals(n("metric.0.$layer").positionInRoot.y, n("metric.1.$layer").positionInRoot.y, 1f)
            }
            assertEquals(30 * 3, n("metric.0.spark").size.height)
            assertEquals(16 * 3, n("metric.0.arrow").size.width)
            assertEquals(156 * 3, n("metric.12").size.width)
            assertEquals(52 * 3, n("metrics.range.0").size.width)
            for (i in 1..3) {
                val detail = n("inst.m$i.open")
                assertEquals(320 * 3, detail.size.width)
                assertTrue(n("inst.m$i.restart").positionInRoot.y >= detail.positionInRoot.y + detail.size.height + 8 * 3)
            }
        }
    }

    @Test fun rangeFreezeAndFocusSurviveOfflineUntilConfirmedStop() {
        val it = sampleInstance("a", "alpha", 1)
        val end = java.time.ZonedDateTime.of(2026, 12, 28, 0, 6, 0, 0, clock.zone).toInstant().toEpochMilli()
        val m = sampleMachine(instances = listOf(it)).copy(cachedRange = MetricRange.M15, sampleTsMs = end, exactSampleTs = true)
        fun app(view: Machine) = AppState(machines = listOf(view), prefs = Prefs(metrics = emptyList()))
        runBoard(app(m)) { set, _, sent ->
            onNodeWithTag("model.0", true).performClick()
            onNodeWithTag("metrics.range.0").performClick()
            assertTrue(sent.isEmpty())
            val offline = m.copy(trouble = Trouble.AWAY, pendingRange = MetricRange.H24)
            set(app(offline))
            onNodeWithTag("metrics.focus", true).assertExists()
            onNodeWithTag("metrics.range.0").assertIsSelected()
            onNodeWithTag("metrics.range.1").assertIsNotEnabled()
            onNodeWithTag("metrics.range.2").assertIsNotEnabled()
            onNodeWithText("离线 · 数据截至 12月28日 00:06", useUnmergedTree = true).assertExists()
            onNodeWithTag("stream.axis.0", true).assertTextEquals("12月27日\n23:51")
            onNodeWithTag("stream.axis.2", true).assertTextEquals("12月28日\n00:06")
            onNodeWithTag("stream.axis.1", true).assertDoesNotExist()
            set(app(offline.copy(exactSampleTs = false, sampleTsMs = null, historyTicks = listOf(end))))
            onNodeWithText("离线 · 历史数据至 12月28日 00:06", useUnmergedTree = true).assertExists()
            set(app(offline.copy(cachedRange = null, sampleTsMs = null, exactSampleTs = false)))
            repeat(3) { i -> onNodeWithTag("metrics.range.$i").assertIsNotEnabled().assertIsNotSelected() }
            set(app(m.copy(instances = listOf(it.copy(state = RunState.STOPPED)))))
            onNodeWithTag("metrics.focus", true).assertDoesNotExist()
            assertEquals(listOf(Action.ShowSnack("该生产实例已停止，已显示全部模型")), sent)
        }
    }

    @Test fun backClosesOnePanelInOpeningOrderAndUnknownTaskHasNoProgress() {
        val tasks = listOf(BgTask("first", "download", "下载模型", "running", "读取清单"),
            BgTask("second", "download", "准备模型", "queued"))
        val m = sampleMachine(instances = listOf(sampleInstance("a", "alpha", 1)), tasks = tasks)
        runBoard(AppState(machines = listOf(m))) { _, nav, _ ->
            onNodeWithText("后台任务 · 2 项", useUnmergedTree = true).assertExists()
            onNodeWithTag("task.strip.pour", true).assertDoesNotExist()
            onNodeWithTag("task.strip.pct", true).assertDoesNotExist()
            onNodeWithTag("metric.0", true).performClick()
            onNodeWithTag("metrics.pick", true).performClick()
            waitForIdle()
            assertEquals(listOf(BackPanel.metricsDetail, BackPanel.metricsPicker), nav.panelStack)
            runOnIdle { nav.back() }
            onNodeWithTag("metrics.preset.0", true).assertDoesNotExist()
            onNodeWithTag("mexp", true).assertExists()
            runOnIdle { nav.back() }
            onNodeWithTag("mexp", true).assertDoesNotExist()
        }
    }

    @Test fun narrowerGradeRequiresTwoDistinctValidSamplesWithFourDpSpare() {
        val level = ReadingGrade()
        assertEquals(0, level.update(1, 0, 0, true))
        assertEquals(3, level.update(2, 3, 3, true))
        assertEquals(3, level.update(3, 0, 0, true))
        assertEquals(3, level.update(3, 0, 0, true))
        assertEquals(3, level.update(4, 2, 3, true))
        assertEquals(3, level.update(5, 0, 0, true))
        assertEquals(3, level.update(6, 0, 0, false))
        assertEquals(3, level.update(7, 0, 1, true))
        assertEquals(1, level.update(8, 0, 1, true))
    }

    @Test fun oversizedReadingUsesWholeRowUntilTwoNewSnapshotsFit() {
        fun board(ts: Long, value: Double): AppState {
            val machine = sampleMachine(instances = listOf(sampleInstance("a", "alpha", 1, ttft = value))).copy(sampleTsMs = ts)
            return AppState(machines = listOf(machine), prefs = Prefs(metrics = listOf(MetricId.TTFT, MetricId.GPU)))
        }
        runBoard(board(1, 18.0), width = 360) { set, _, _ ->
            fun tileWidth() = onNodeWithTag("metric.0", true).fetchSemanticsNode().size.width
            assertEquals(156 * 3, tileWidth())
            set(board(2, 1e17))
            assertEquals(320 * 3, tileWidth())
            set(board(3, 18.0))
            assertEquals(320 * 3, tileWidth())
            set(board(3, 18.0).copy(noticesAllowed = false))
            assertEquals(320 * 3, tileWidth())
            set(board(4, 18.0))
            assertEquals(156 * 3, tileWidth())
        }
    }
}
