package llmon.app.ui.ops

import android.graphics.Insets as KeyboardInsets
import android.view.WindowInsets
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import llmon.app.MainActivity
import llmon.app.Paint
import llmon.app.sampleStrataCatalog
import llmon.app.core.*
import llmon.app.net.Reply
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import llmon.app.ui.frame.Page
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.Insets
import llmon.app.ui.theme.LlmonTheme
import llmon.app.ui.theme.LocalInsets
import llmon.app.ui.theme.wrappable
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

internal fun sampleWireItem(id: String = "chatbot", name: String = "chatbot", revId: String = "rev-2") = Wire.Item(
    id = id,
    name = name,
    displayName = name,
    state = RunState.RUNNING,
    reason = "",
    stopReason = "",
    crashLoop = false,
    address = "127.0.0.1:18001",
    requiresKey = false,
    modelIds = listOf(name),
    framework = "llama.cpp",
    frameworkVersion = "b4200",
    model = "qwen3-8b.gguf",
    currentRevisionId = revId,
    revision = 2,
    revisionPending = false,
    invocationId = "inv-1",
    startedAt = 1_798_090_000_000L,
    restarts = 0,
    autostart = false,
    portInUse = false,
    startWarning = "",
    nextStartBlockedReason = "",
    needsReview = false,
    failure = null,
)

internal class FakeOpsGateway : OpsGateway {
    private val snap = MutableStateFlow(OpsSnapshot())
    override fun state(machineId: String): StateFlow<OpsSnapshot> = snap

    val calls = mutableListOf<String>()
    val fullCalls = mutableListOf<String>()

    var configReply: suspend () -> Reply<InstanceConfigDoc> = {
        Reply.Ok(
            InstanceConfigDoc(
                baseRevisionId = "rev-2",
                config = InstanceConfig(
                    name = "chatbot",
                    frameworkVersionId = "fw-llama",
                    modelPath = "/srv/models/qwen3-8b.gguf",
                    listenHost = "100.64.0.10",
                    listenPort = 8080,
                    args = listOf(
                        ArgEntry("--ctx-size", "32768"),
                        ArgEntry("--api-key", "[已隐藏]"),
                    ),
                    autostart = true,
                ),
            ),
        )
    }
    var commandReply: suspend () -> Reply<String> = { Reply.Ok("llama-server --model /srv/models/qwen3-8b.gguf --port 8080") }
    var revisionsReply: () -> Reply<List<InstanceRevision>> = {
        Reply.Ok(
            listOf(
                InstanceRevision("rev-2", 2, "修改端口", 1_798_090_000_000L, false, InstanceConfig(name = "chatbot")),
                InstanceRevision("rev-1", 1, "初始配置", 1_798_080_000_000L, true, InstanceConfig(name = "chatbot")),
            ),
        )
    }
    var patchHandler: suspend (String, InstanceConfigDoc, String, Boolean) -> Reply<Wire.Item> = { id, _, _, _ ->
        Reply.Ok(sampleWireItem(id))
    }
    var setDisplayNameHandler: suspend (String, String) -> Reply<Wire.Item> = { id, name ->
        Reply.Ok(sampleWireItem(id, name))
    }
    var setModelIdsHandler: (String, List<String>, List<String>, Map<String, String>) -> Reply<List<String>> = { _, ids, _, _ ->
        Reply.Ok(ids)
    }
    var changePortHandler: (String, Boolean) -> Reply<Wire.Item> = { id, _ ->
        Reply.Ok(sampleWireItem(id))
    }
    var rollbackHandler: (String, String, String, Boolean, Boolean) -> Reply<Wire.Item> = { id, _, _, _, _ ->
        Reply.Ok(sampleWireItem(id))
    }
    var deleteHandler: (String, String) -> Reply<Unit> = { _, _ -> Reply.Ok(Unit) }
    var createHandler: (InstanceConfig, List<String>, Boolean) -> Reply<Wire.Item> = { cfg, _, _ ->
        Reply.Ok(sampleWireItem(cfg.name, cfg.name))
    }
    var createSuspendHandler: (suspend (InstanceConfig, List<String>, Boolean) -> Reply<Wire.Item>)? = null
    var estimateReply: () -> Reply<EstimateResult> = {
        Reply.Ok(
            EstimateResult(
                fit = true,
                usage = ResourceUsage(vramTotalBytes = 8L shl 30, ramTotalBytes = 2L shl 30),
            ),
        )
    }
    var previewReply: () -> Reply<String> = { Reply.Ok("llama-server --model /srv/models/qwen3-8b.gguf --ctx-size 32768") }

    var taskGate: CompletableDeferred<Unit>? = null
    var scanCandidates = listOf(InstalledFramework("llama.cpp", "/usr/local/bin/llama-server", version = "b4300"))
    val registerGates = mutableMapOf<String, CompletableDeferred<Unit>>()
    var scanError: Reply.Err? = null
    var lastDownload: List<Any?>? = null
    var frameworksData = listOf(
        FrameworkVersion("fw-llama", "llama.cpp", "b4200", "ready", "download", binaryPath = "/opt/fw/llama-server"),
        FrameworkVersion("fw-strata", "Strata", "0.2.41", "ready", "download", installRoot = "/opt/fw/strata"),
    )
    var modelsData = ModelScan(
        models = listOf(
            ModelWeight("/srv/models/qwen3-8b.gguf", "qwen3-8b.gguf", "GGUF", "主权重", 5L shl 30),
            ModelWeight("/srv/models/qwen3-mmproj.gguf", "qwen3-mmproj.gguf", "GGUF", "配套权重", 1L shl 30),
            ModelWeight("/srv/models/mmproj-f16.gguf", "mmproj-f16.gguf", "GGUF", "companion", 1L shl 30),
        ),
    )
    var modelDirsData = ModelDirsDoc(listOf(ModelDir("/srv/models")), "dir-rev-1")
    var recommendData = RecommendResult(
        eligible = true,
        tiers = listOf(
            RecommendTier(
                id = "speed",
                label = "速度优先",
                available = true,
                fit = true,
                usage = ResourceUsage(6L shl 30, 1L shl 30),
                contextLength = 8192,
                concurrency = 1,
                args = listOf(ArgEntry("--ctx-size", "8192")),
                env = emptyList(),
            ),
            RecommendTier(
                id = "long",
                label = "长上下文",
                available = true,
                fit = true,
                usage = ResourceUsage(10L shl 30, 2L shl 30),
                contextLength = 32768,
                concurrency = 1,
                args = listOf(ArgEntry("--ctx-size", "32768")),
                env = emptyList(),
            ),
            RecommendTier(
                id = "multi",
                label = "多并发",
                available = true,
                fit = false,
                usage = ResourceUsage(28L shl 30, 4L shl 30),
                contextLength = 16384,
                concurrency = 4,
                args = listOf(ArgEntry("--parallel", "4")),
                env = emptyList(),
            ),
        ),
    )
    var strataData = StrataCatalog(
        families = listOf(
            StrataFamily(
                id = "qwen3",
                title = "Qwen3 MoE",
                engineReady = true,
                engineBytes = 200L shl 20,
                contexts = listOf(32768, 65536),
                defaultContext = 32768,
                models = listOf(
                    StrataSpec("qwen3-30b-q4", "通用推理", 16L shl 30, recommended = true, verdict = "fits", online = true),
                ),
            ),
        ),
        prepared = emptyList(),
    )
    var forwardReply: suspend () -> Reply<ForwardInfo> = { Reply.Ok(forwardData) }
    var forwardData = ForwardInfo(
        enabled = true,
        listen = "100.64.0.10:8200",
        suggestedListen = "100.64.0.10:8200",
        active = 2,
        state = "listening",
        outdated = true,
        keyFile = "/etc/llmon/forward.key",
        models = listOf(ForwardModel("chat", "chatbot", "chatbot", "running")),
    )
    var tasksData = listOf(
        BgTask("dl-1", "download", "安装 llama.cpp b4300", "running", "正在下载", 512L shl 20, 1024L shl 20),
        BgTask("prep-1", "prepare", "准备 Strata qwen3-30b-q4", "failed", "", 0, 0, error = "下载连接中断"),
    )
    var gpuPrefsData = listOf(GpuPref("gpu-0", monitored = true, note = "旧备注"))
    var lastPrepareRequest: StrataPreparation? = null
    var lastAutostartItems: List<AutostartItem>? = null
    var lastCancelledTaskId: String? = null
    var lastRetriedTaskId: String? = null
    var lastGpuUpdate: Triple<String, Boolean?, String?>? = null
    var lastCreatedConfig: Pair<InstanceConfig, Boolean>? = null
    var lastCreatedModelIds: List<String>? = null

    var instanceLogsHandler: suspend (String, Int) -> Reply<List<String>> = { _, _ ->
        Reply.Ok(listOf("line 1", "line 2"))
    }
    var autostartHandler: (List<AutostartItem>) -> Reply<List<Wire.Item>> = { Reply.Ok(emptyList()) }
    var lastForwardPatch: ForwardPatch? = null
    var lastAdoptCall: Triple<String, String, List<String>>? = null
    var recommendHandler: (suspend (InstanceConfig) -> Reply<RecommendResult>)? = null
    var frameworkReleasesHandler: (suspend (String, Boolean) -> Reply<FrameworkReleases>)? = null
    var strataModelsHandler: (suspend (String) -> Reply<StrataCatalog>)? = null
    var cancelGate: CompletableDeferred<Unit>? = null
    var inlineGate: CompletableDeferred<Unit>? = null
    var tasksReply: (() -> Reply<List<BgTask>>)? = null
    var takeoverServicesData = listOf(
        TakeoverService("legacy-llama.service", true, "", "100.64.0.10:8090", listOf("qwen3-8b.gguf")),
    )

    private fun recordFull(name: String) {
        calls += name
        fullCalls += name
    }

    override suspend fun instanceLogs(machineId: String, id: String, lines: Int): Reply<List<String>> {
        calls += "instanceLogs"
        return instanceLogsHandler(id, lines)
    }

    override suspend fun instanceConfig(machineId: String, id: String): Reply<InstanceConfigDoc> {
        recordFull("instanceConfig")
        return configReply()
    }

    override suspend fun instanceCommand(machineId: String, id: String): Reply<String> {
        recordFull("instanceCommand")
        return commandReply()
    }

    override suspend fun instanceRevisions(machineId: String, id: String): Reply<List<InstanceRevision>> {
        recordFull("instanceRevisions")
        return revisionsReply()
    }

    override suspend fun previewInstance(machineId: String, config: InstanceConfig): Reply<String> {
        recordFull("previewInstance")
        return previewReply()
    }

    override suspend fun createInstance(
        machineId: String,
        config: InstanceConfig,
        modelIds: List<String>,
        summary: String,
        ignoreResourceWarning: Boolean,
    ): Reply<Wire.Item> {
        recordFull("createInstance")
        lastCreatedConfig = config to ignoreResourceWarning
        lastCreatedModelIds = modelIds
        return createSuspendHandler?.invoke(config, modelIds, ignoreResourceWarning)
            ?: createHandler(config, modelIds, ignoreResourceWarning)
    }

    override suspend fun patchInstanceConfig(
        machineId: String,
        id: String,
        doc: InstanceConfigDoc,
        summary: String,
        overwriteManualEdit: Boolean,
    ): Reply<Wire.Item> {
        recordFull("patchInstanceConfig")
        return patchHandler(id, doc, summary, overwriteManualEdit)
    }

    override suspend fun setDisplayName(machineId: String, id: String, displayName: String): Reply<Wire.Item> {
        recordFull("setDisplayName")
        return setDisplayNameHandler(id, displayName)
    }

    override suspend fun setModelIds(
        machineId: String,
        id: String,
        modelIds: List<String>,
        baseModelIds: List<String>,
        move: Map<String, String>,
    ): Reply<List<String>> {
        recordFull("setModelIds")
        return setModelIdsHandler(id, modelIds, baseModelIds, move)
    }

    override suspend fun rollbackInstance(
        machineId: String,
        id: String,
        baseRevisionId: String,
        revisionId: String,
        lastHealthy: Boolean,
        overwriteManualEdit: Boolean,
    ): Reply<Wire.Item> {
        recordFull("rollbackInstance")
        return rollbackHandler(id, baseRevisionId, revisionId, lastHealthy, overwriteManualEdit)
    }

    override suspend fun changePort(machineId: String, id: String, start: Boolean): Reply<Wire.Item> {
        recordFull("changePort")
        return changePortHandler(id, start)
    }

    override suspend fun deleteInstance(machineId: String, id: String, baseRevisionId: String): Reply<Unit> {
        recordFull("deleteInstance")
        return deleteHandler(id, baseRevisionId)
    }

    override suspend fun setAutostartOrder(machineId: String, items: List<AutostartItem>): Reply<List<Wire.Item>> {
        recordFull("setAutostartOrder")
        lastAutostartItems = items
        return autostartHandler(items)
    }

    override suspend fun forward(machineId: String): Reply<ForwardInfo> {
        calls += "forward"
        return forwardReply()
    }

    override suspend fun updateForward(machineId: String, patch: ForwardPatch): Reply<ForwardInfo> {
        recordFull("updateForward")
        lastForwardPatch = patch
        forwardData = forwardData.copy(
            enabled = patch.enabled ?: forwardData.enabled,
            listen = patch.listen ?: forwardData.listen,
        )
        return Reply.Ok(forwardData)
    }

    override suspend fun restartForward(machineId: String): Reply<ForwardInfo> {
        recordFull("restartForward")
        forwardData = forwardData.copy(outdated = false)
        return Reply.Ok(forwardData)
    }

    override suspend fun adoptForward(
        machineId: String,
        instance: String,
        baseRevisionId: String,
        modelIds: List<String>,
    ): Reply<BgTask> {
        recordFull("adoptForward")
        taskGate?.await()
        lastAdoptCall = Triple(instance, baseRevisionId, modelIds)
        return Reply.Ok(BgTask("adopt-1", "adopt", "接过地址", "running"))
    }

    override suspend fun modelDirs(machineId: String): Reply<ModelDirsDoc> {
        recordFull("modelDirs")
        return Reply.Ok(modelDirsData)
    }

    override suspend fun setModelDirs(machineId: String, dirs: List<ModelDir>, baseRevision: String): Reply<ModelDirsDoc> {
        recordFull("setModelDirs")
        modelDirsData = ModelDirsDoc(dirs, "dir-rev-2")
        return Reply.Ok(modelDirsData)
    }

    override suspend fun models(machineId: String): Reply<ModelScan> {
        recordFull("models")
        return Reply.Ok(modelsData)
    }

    override suspend fun recommendModel(machineId: String, config: InstanceConfig): Reply<RecommendResult> {
        recordFull("recommendModel")
        return recommendHandler?.invoke(config) ?: Reply.Ok(recommendData)
    }

    override suspend fun estimateModel(machineId: String, config: InstanceConfig): Reply<EstimateResult> {
        recordFull("estimateModel")
        return estimateReply()
    }

    override suspend fun strataModels(machineId: String, frameworkVersionId: String): Reply<StrataCatalog> {
        recordFull("strataModels")
        return strataModelsHandler?.invoke(frameworkVersionId) ?: Reply.Ok(strataData)
    }

    override suspend fun prepareStrata(machineId: String, request: StrataPreparation): Reply<BgTask> {
        recordFull("prepareStrata")
        taskGate?.await()
        lastPrepareRequest = request
        return Reply.Ok(BgTask("prep-new", "prepare", "准备 Strata", "running"))
    }

    override suspend fun frameworks(machineId: String): Reply<List<FrameworkVersion>> {
        calls += "frameworks"
        return Reply.Ok(frameworksData)
    }

    override suspend fun frameworkDir(machineId: String): Reply<FrameworkDirDoc> {
        recordFull("frameworkDir")
        return Reply.Ok(FrameworkDirDoc("/srv/frameworks", "/var/lib/llmon/frameworks"))
    }

    override suspend fun setFrameworkDir(machineId: String, dir: String): Reply<FrameworkDirDoc> {
        recordFull("setFrameworkDir")
        inlineGate?.await()
        return Reply.Ok(FrameworkDirDoc(dir, "/var/lib/llmon/frameworks"))
    }

    override suspend fun refreshFramework(machineId: String, id: String, force: Boolean): Reply<FrameworkVersion> {
        recordFull("refreshFramework")
        inlineGate?.await()
        return Reply.Ok(frameworksData.first { it.id == id })
    }

    override suspend fun deleteFramework(machineId: String, id: String): Reply<Unit> {
        recordFull("deleteFramework")
        inlineGate?.await()
        return Reply.Ok(Unit)
    }

    override suspend fun installedFrameworks(machineId: String, framework: String): Reply<FrameworkScan> {
        recordFull("installedFrameworks")
        return scanError ?: Reply.Ok(FrameworkScan(scanCandidates, false))
    }

    override suspend fun registerFramework(machineId: String, candidate: InstalledFramework): Reply<FrameworkVersion> {
        recordFull("registerFramework")
        registerGates[candidate.version]?.await()
        return Reply.Ok(FrameworkVersion("fw-new", candidate.framework, candidate.version, "ready", "manual", binaryPath = candidate.binaryPath))
    }

    override suspend fun frameworkReleases(machineId: String, framework: String, refresh: Boolean): Reply<FrameworkReleases> {
        recordFull("frameworkReleases")
        frameworkReleasesHandler?.let { return it(framework, refresh) }
        return Reply.Ok(
            FrameworkReleases(
                framework = framework,
                releases = listOf(
                    FrameworkRelease(
                        tag = "b4300",
                        name = "b4300",
                        installable = true,
                        recommended = true,
                        assets = listOf(
                            FrameworkRelease.Asset(101L, "llama-b4300-cuda.tar.gz", 100L shl 20, 100L shl 20, "CUDA", true, "推荐", true, ""),
                        ),
                    ),
                ),
                cached = false,
                fetchedAt = 1_798_090_000_000L,
                indexPresets = emptyList(),
            ),
        )
    }

    override suspend fun downloadFramework(
        machineId: String,
        framework: String,
        tag: String,
        assetId: Long?,
        indexPreset: String?,
    ): Reply<BgTask> {
        recordFull("downloadFramework")
        taskGate?.await()
        lastDownload = listOf(framework, tag, assetId, indexPreset)
        return Reply.Ok(BgTask("dl-new", "download", "安装 $framework $tag", "running"))
    }

    override suspend fun takeoverServices(machineId: String): Reply<List<TakeoverService>> {
        recordFull("takeoverServices")
        return Reply.Ok(takeoverServicesData)
    }

    override suspend fun previewTakeover(machineId: String, unitName: String): Reply<TakeoverPreview> {
        recordFull("previewTakeover")
        return Reply.Ok(
            TakeoverPreview(
                previewId = "pv-1",
                expiresAt = 1_800_000_000_000L,
                config = InstanceConfig(name = "legacy-llama", listenHost = "100.64.0.10", listenPort = 8090, modelPath = "/srv/models/qwen3-8b.gguf"),
                differences = listOf(TakeoverPreview.Difference("--host", "100.64.0.10", "0.0.0.0", "systemd")),
                blockers = emptyList(),
                ignored = listOf("Nice"),
            ),
        )
    }

    override suspend fun switchTakeover(machineId: String, previewId: String, acceptDifferences: Boolean, healthTimeoutSec: Int): Reply<BgTask> {
        recordFull("switchTakeover")
        taskGate?.await()
        return Reply.Ok(BgTask("tk-1", "takeover", "接管 legacy-llama", "running"))
    }

    override suspend fun restoreTakeover(machineId: String, taskId: String): Reply<BgTask> {
        recordFull("restoreTakeover")
        taskGate?.await()
        return Reply.Ok(BgTask("rs-1", "restore", "恢复原服务", "running"))
    }

    override suspend fun tasks(machineId: String): Reply<List<BgTask>> {
        calls += "tasks"
        return tasksReply?.invoke() ?: Reply.Ok(tasksData)
    }

    override suspend fun cancelTask(machineId: String, id: String): Reply<BgTask> {
        recordFull("cancelTask")
        cancelGate?.await()
        lastCancelledTaskId = id
        return Reply.Ok(tasksData.first { it.id == id }.copy(state = "cancelled", step = "已取消"))
    }

    override suspend fun retryTask(machineId: String, id: String): Reply<BgTask> {
        recordFull("retryTask")
        lastRetriedTaskId = id
        return Reply.Ok(tasksData.first { it.id == id }.copy(state = "running", error = "", step = "正在重试"))
    }

    override suspend fun gpuSettings(machineId: String): Reply<List<GpuPref>> {
        recordFull("gpuSettings")
        return Reply.Ok(gpuPrefsData)
    }

    override suspend fun updateGpuSetting(
        machineId: String,
        id: String,
        monitored: Boolean?,
        note: String?,
        processFilter: String?,
    ): Reply<List<GpuPref>> {
        recordFull("updateGpuSetting")
        inlineGate?.await()
        lastGpuUpdate = Triple(id, monitored, note)
        gpuPrefsData = gpuPrefsData.map {
            if (it.id == id) it.copy(monitored = monitored ?: it.monitored, note = note ?: it.note) else it
        }
        return Reply.Ok(gpuPrefsData)
    }

    override suspend fun reprobeHost(machineId: String): Reply<HostInfo> {
        recordFull("reprobeHost")
        return Reply.Ok(HostInfo("Test CPU", 16, 64L shl 30, emptyList()))
    }
}

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class OpsPagesTest {
    private val still = object : MotionDurationScale { override val scaleFactor = 0f }

    private fun testMachine(scope: Scope = Scope.FULL) = Machine(
        id = "home-linux",
        name = "home-linux",
        scope = scope,
        version = "v0.3.0",
        addresses = listOf(AddressView("http://100.64.0.10:8766", Via.TAILSCALE, AddressState.OK)),
        instances = listOf(
            Instance(
                id = "chatbot",
                name = "chatbot",
                serviceName = "chatbot",
                state = RunState.RUNNING,
                framework = "llama.cpp b4200",
                model = "qwen3-8b.gguf",
                address = "100.64.0.10:8080",
                modelIds = listOf("chat"),
                revision = 2,
                revisionId = "rev-chat-2",
                autostart = true,
            ),
            Instance(
                id = "coder",
                name = "coder",
                serviceName = "coder",
                state = RunState.STOPPED,
                framework = "llama.cpp b4200",
                model = "qwen3-coder.gguf",
                address = "127.0.0.1:18002",
                modelIds = listOf("code"),
                revision = 5,
                revisionId = "rev-coder-5",
                autostart = false,
            ),
        ),
        gpus = listOf(
            Gpu(
                id = "gpu-0",
                index = 0,
                name = "RTX 4090",
                temperature = 58.0,
                power = 120.0,
                utilization = 0.42,
                usedBytes = 10L shl 30,
                totalBytes = 24L shl 30,
                parts = listOf(GpuPart("chatbot", 10L shl 30)),
                otherBytes = 0L,
                monitored = true,
                note = "旧备注",
            ),
        ),
    )

    private fun render(
        state: AppState,
        place: Place,
        ops: FakeOpsGateway,
        block: AndroidComposeUiTest<MainActivity>.(Nav, MutableList<Action>) -> Unit,
    ) = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val sent = mutableListOf<Action>()
        val nav = Nav(place)
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalOps provides ops) {
                        App(state, nav) { sent += it }
                    }
                }
            }
        }
        waitForIdle()
        block(nav, sent)
    }

    @Test fun weakScopesNeverCallFullApisAndReadOnlyPagesStillLoad() {
        for (scope in listOf(Scope.READ, Scope.OPERATE)) {
            val state = AppState(machines = listOf(testMachine(scope)))
            val home = FakeOpsGateway()
            render(state, Place(Tab.OPS), home) { _, sent ->
                onNodeWithTag("ops.quick.0", true).assertDoesNotExist()
                onNodeWithTag("ops.quick.1", true).assertDoesNotExist()
                onNodeWithTag("note.0.act.0", true).performClick()
                assertEquals("home-linux", (sent.last() as Action.StartBinding).rekey)
                assertTrue(home.fullCalls.isEmpty())
            }
            val gatedPlaces = listOf(
                Place(Tab.OPS, sub = Sub.Launch),
                Place(Tab.OPS, sub = Sub.Models()),
                Place(Tab.OPS, sub = Sub.Takeover),
                Place(Tab.OPS, sub = Sub.Autostart),
                Place(Tab.OPS, sub = Sub.Frameworks("install")),
                Place(Tab.DASH, detail = "chatbot", detailTab = "cfg"),
            )
            for (place in gatedPlaces) {
                val ops = FakeOpsGateway()
                render(state, place, ops) { _, sent ->
                    assertTrue("弱权限($scope)在 $place 不得调用 full 接口：${ops.fullCalls}", ops.fullCalls.isEmpty())
                    onNodeWithTag("perm.gate", useUnmergedTree = true).assertExists()
                    onNodeWithTag("perm.rekey", useUnmergedTree = true).performClick()
                    runOnIdle {
                        val action = sent.lastOrNull() as? Action.StartBinding
                        assertNotNull("点击更换管理密钥应触发 StartBinding", action)
                        assertEquals("home-linux", action!!.rekey)
                    }
                }
            }

            // 显卡页弱权限绝不调用 gpuSettings 或 reprobeHost
            val gpuOps = FakeOpsGateway()
            render(state, Place(Tab.GPU), gpuOps) { _, _ ->
                assertTrue("弱权限($scope)显卡页不得调用 full 接口：${gpuOps.fullCalls}", gpuOps.fullCalls.isEmpty())
                onNodeWithTag("gpu.0.monitor", useUnmergedTree = true).assertDoesNotExist()
                onNodeWithTag("gpu.reprobe", useUnmergedTree = true).assertDoesNotExist()
            }

            // 统一端口、后台任务和已登记框架在弱权限下正常只读展示
            val forwardOps = FakeOpsGateway()
            render(state, Place(Tab.OPS, sub = Sub.Forward), forwardOps) { _, _ ->
                assertTrue("弱权限($scope)统一端口页不得调用 full 接口：${forwardOps.fullCalls}", forwardOps.fullCalls.isEmpty())
                assertTrue("应调用只读 forward", "forward" in forwardOps.calls)
                onNodeWithText("100.64.0.10:8200", useUnmergedTree = true).assertExists()
                onNodeWithTag("dock.save.0", useUnmergedTree = true).assertDoesNotExist()
            }

            val tasksOps = FakeOpsGateway()
            render(state, Place(Tab.OPS, sub = Sub.Tasks), tasksOps) { _, _ ->
                assertTrue("弱权限($scope)后台任务页不得调用 full 接口：${tasksOps.fullCalls}", tasksOps.fullCalls.isEmpty())
                assertTrue("应调用只读 tasks", "tasks" in tasksOps.calls)
                onNodeWithText("安装 llama.cpp b4300", useUnmergedTree = true).assertExists()
                onNodeWithTag("task.dl-1.cancel", useUnmergedTree = true).assertDoesNotExist()
                onNodeWithTag("task.prep-1.retry", useUnmergedTree = true).assertDoesNotExist()
            }
        }
    }

    @Test fun launchFiltersCompanionWeightsSelectsTierAndHandlesResourceChanged() {
        val ops = FakeOpsGateway()
        var attempts = 0
        ops.createHandler = { cfg, _, ignoreWarn ->
            attempts++
            if (attempts == 1 && !ignoreWarn) {
                Reply.Err(
                    Failure.Http(409, "resource_changed"),
                    "可用显存减少",
                    details = buildJsonObject {
                        put("previous_free_vram_bytes", (14L shl 30).toString())
                        put("current_free_vram_bytes", (9L shl 30).toString())
                        put("reason", "另一实例刚刚启动")
                    },
                )
            } else {
                Reply.Ok(sampleWireItem(cfg.name, cfg.name))
            }
        }
        val state = AppState(machines = listOf(testMachine(Scope.FULL)))
        render(state, Place(Tab.OPS, sub = Sub.Launch), ops) { nav, _ ->
            // 配套权重不得出现在主模型候选列表
            onNodeWithTag("launch.model.0", true).performClick()
            onNodeWithTag("launch.model.option.0.name", true).assertTextEquals("qwen3-8b.gguf".wrappable())
            onNodeWithText("qwen3-mmproj.gguf".wrappable(), useUnmergedTree = true).assertDoesNotExist()
            onNodeWithText("mmproj-f16.gguf".wrappable(), useUnmergedTree = true).assertDoesNotExist()
            onNodeWithTag("launch.model.option.1", useUnmergedTree = true).assertDoesNotExist()

            onNodeWithTag("launch.model.option.0", true).performClick()
            onNodeWithTag("launch.model.option.0", true).assertDoesNotExist()
            // 选择「长上下文」档位并点击开启生产
            onNodeWithTag("tier.long", useUnmergedTree = true).performScrollTo().performClick()
            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()

            // 首次触发 409 resource_changed 确认弹窗，展示最新空闲显存
            onNodeWithText("推理机器可用显存已变化，仍要继续开启？", useUnmergedTree = true).assertExists()
            onNodeWithText("9 GiB", substring = true, useUnmergedTree = true).assertExists()
            onNodeWithText("仍要开启", useUnmergedTree = true).performClick()
            waitForIdle()

            assertEquals(2, attempts)
            val created = ops.lastCreatedConfig
            assertNotNull(created)
            assertTrue("二次确认后应带 ignoreResourceWarning = true", created!!.second)
            assertTrue("应填入所选长上下文档位参数", created.first.args.any { it.flag == "--ctx-size" && it.value == "32768" })
            assertEquals("qwen3-8b", nav.place.detail)
        }
    }

    @Test fun strataPreparePassesMirrorParameter() {
        val ops = FakeOpsGateway()
        val state = AppState(machines = listOf(testMachine(Scope.FULL)))
        render(state, Place(Tab.OPS, sub = Sub.Models("strata")), ops) { nav, _ ->
            onNodeWithTag("strata.vision", true).assertDoesNotExist()
            onNodeWithTag("dock.fit", true).assertTextEquals("下载 16 GiB")
            onNodeWithTag("dock.addr", true).assertTextEquals("qwen3-30b-q4")
            onNodeWithTag("strata.spec.qwen3-30b-q4.desc.0", true).assertDoesNotExist()
            onNodeWithTag("strata.hint", true).assertTextEquals("引擎已就绪")
            onNodeWithTag("strata.mirror.hf-mirror", useUnmergedTree = true).performScrollTo().performClick()
            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()

            val req = ops.lastPrepareRequest
            assertNotNull("应提交 prepareStrata 请求", req)
            assertEquals("hf-mirror", req!!.mirror)
            assertEquals("qwen3", req.family)
            assertEquals("qwen3-30b-q4", req.model)
            assertEquals(Sub.Tasks, nav.place.sub)
        }
    }

    @Test fun saveBarsSlideInAndOutAndMoveOneTargetAcrossThreeHeights() {
        for (sub in listOf(Sub.Forward, Sub.Autostart)) runAndroidComposeUiTest<MainActivity>(
            effectContext = object : MotionDurationScale { override val scaleFactor = 1f },
        ) {
            val ops = FakeOpsGateway()
            ops.forwardData = ops.forwardData.copy(outdated = false, active = 0)
            val data = AppState(listOf(testMachine().copy(forward = ops.forwardData)))
            val nav = Nav(Place(Tab.OPS, sub = sub))
            var height by mutableIntStateOf(720)
            val forward = sub == Sub.Forward
            val prefix = if (forward) "forward" else "auto"
            val hint = "有没保存的改动"
            val edit = if (forward) "switch.0" else "auto.coder.toggle"
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalDensity provides Density(3f), LocalInsets provides Insets(0.dp, 0.dp), LocalOps provides ops) {
                            Box(Modifier.requiredSize(360.dp, height.dp)) { App(data, nav) {} }
                        }
                    }
                }
            }
            fun submissions() = ops.fullCalls.filter { it == "setAutostartOrder" || it == "updateForward" }
            fun tick(frames: Int) = repeat(frames) { mainClock.advanceTimeByFrame(); waitForIdle() }
            fun resize(visible: Int) = runOnUiThread {
                if (forward) {
                    activity!!.window.decorView.dispatchApplyWindowInsets(WindowInsets.Builder()
                        .setInsets(WindowInsets.Type.ime(), KeyboardInsets.of(0, 0, 0, (720 - visible) * 3)).build())
                } else height = visible
            }
            fun move(tag: String): List<Float> {
                val click = onNodeWithTag(tag, true).fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
                mainClock.autoAdvance = false
                runOnUiThread { click() }
                val tops = mutableListOf<Float>()
                repeat(25) { frame ->
                    tick(1)
                    val dock = onAllNodesWithTag("dock", true).fetchSemanticsNodes().singleOrNull()
                    if (dock != null) tops += dock.positionInRoot.y / 3f
                    if (frame in 4..10) onNodeWithTag("dock.save.0").assertDoesNotExist()
                }
                mainClock.autoAdvance = true
                assertTrue("$prefix $tag $tops", tops.size >= 14)
                assertSmooth("$prefix $tag", tops)
                return tops
            }
            val save = onNodeWithTag("dock.save.0", true)
            fun oneTarget(floating: Boolean) {
                onAllNodesWithTag("dock.save.0", true).assertCountEquals(1)
                onAllNodesWithTag("dock", true).assertCountEquals(if (floating) 1 else 0)
                if (floating) save.assert(hasAnyAncestor(hasTestTag("dock")))
                else save.assert(hasAnyAncestor(hasScrollAction()))
            }
            onNodeWithTag("dock", true).assertDoesNotExist()
            val enter = move(edit)
            assertTrue("$sub 升起 $enter", enter.first() - enter.last() > 110f)
            oneTarget(true)
            onNodeWithText(hint).assertIsDisplayed()
            onNodeWithTag("dock.drop", true).assertIsDisplayed()
            mainClock.autoAdvance = false
            resize(210)
            tick(20)
            oneTarget(true)
            onNodeWithText(hint, useUnmergedTree = true).assertDoesNotExist()
            onNodeWithTag("dock.drop", true).assertDoesNotExist()
            onNodeWithTag("dock", true).assertHeightIsEqualTo(60.dp)
            save.performTouchInput { down(center) }
            resize(155)
            tick(20)
            oneTarget(false)
            onRoot().performTouchInput { up() }
            tick(2)
            assertTrue("$sub 换位 ${submissions()}", submissions().isEmpty())
            assertTrue(nav.dirty)
            resize(710)
            tick(4)
            oneTarget(false)
            resize(720)
            tick(4)
            oneTarget(false)
            tick(5)
            oneTarget(true)
            tick(20)
            mainClock.autoAdvance = true
            onNodeWithText(hint).assertIsDisplayed()
            val drop = move("dock.drop")
            assertTrue("$sub 放弃 $drop", drop.last() - drop.first() > 110f)
            assertFalse(nav.dirty)
            assertTrue(submissions().isEmpty())
            onNodeWithTag("dock", true).assertDoesNotExist()
            onNodeWithTag(edit, true).performSemanticsAction(SemanticsActions.OnClick)
            val exit = move("dock.save.0")
            assertTrue("$sub 保存 $exit", exit.last() - exit.first() > 110f)
            assertEquals(listOf(if (forward) "updateForward" else "setAutostartOrder"), submissions())
            assertFalse(nav.dirty)
            onNodeWithTag("dock", true).assertDoesNotExist()
        }
    }

    @Test fun forwardRejectsAnOccupiedAddressAndDiscardRestoresBothFields() {
        val ops = FakeOpsGateway()
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Forward), ops) { nav, _ ->
            onNodeWithTag("entry.act.0", true).assertIsEnabled()
            onNodeWithTag("switch.0", true).performScrollTo().performClick()
            val address = onNodeWithTag("field.0", true)
            address.performTextReplacement(" 100.64.0.10:8080 ")
            onNodeWithText("这个地址正由 chatbot 使用，可以在下面接过它。").assertExists()
            onNodeWithTag("dock.save.0", true).assertIsNotEnabled().performClick()
            assertNull(ops.lastForwardPatch)
            assertTrue(nav.dirty)
            address.performTextReplacement("100.64.0.10:9200")
            onNodeWithTag("dock.save.0", true).assertIsEnabled()
            onNodeWithTag("dock.drop", true).performClick()
            onNodeWithTag("switch.0", true).assertIsOn()
            address.assertTextContains(ops.forwardData.listen)
            onNodeWithTag("dock", true).assertDoesNotExist()
            assertFalse(nav.dirty)
        }
    }

    @Test fun autostartReorderSubmitsBaseRevisionIds() {
        val ops = FakeOpsGateway()
        val state = AppState(machines = listOf(testMachine(Scope.FULL)))
        render(state, Place(Tab.OPS, sub = Sub.Autostart), ops) { nav, _ ->
            val coder = onNodeWithTag("auto.coder", true)
            val chat = onNodeWithTag("auto.chatbot", true)
            onNodeWithTag("auto.coder.desc", true).assertTextEquals("手动启动")
            assertTrue(coder.fetchSemanticsNode().positionInRoot.y > chat.fetchSemanticsNode().positionInRoot.y)
            onNodeWithTag("auto.coder.up", useUnmergedTree = true).performClick()
            onNodeWithTag("auto.coder.up", useUnmergedTree = true).assertIsNotEnabled()
            onNodeWithTag("auto.chatbot.down", useUnmergedTree = true).assertIsNotEnabled()
            onNodeWithTag("auto.coder.desc", true).assertTextEquals("手动启动")
            assertTrue(coder.fetchSemanticsNode().positionInRoot.y < chat.fetchSemanticsNode().positionInRoot.y)
            onNodeWithTag("auto.coder.toggle", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("auto.coder.desc", true).assertTextEquals("开机第 1 个")
            onNodeWithTag("auto.chatbot.desc", true).assertTextEquals("开机第 2 个")
            assertTrue("调整顺序后应设置 nav.dirty", nav.dirty)

            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()

            val items = ops.lastAutostartItems
            assertNotNull(items)
            assertEquals(2, items!!.size)
            assertEquals("coder", items[0].instance)
            assertEquals("rev-coder-5", items[0].baseRevisionId)
            assertTrue(items[0].autostart)
            assertEquals("chatbot", items[1].instance)
            assertEquals("rev-chat-2", items[1].baseRevisionId)
            assertFalse("保存成功后应清除 dirty", nav.dirty)
        }
    }

    @Test fun tasksPageSupportsCancelAndRetry() {
        val ops = FakeOpsGateway()
        val state = AppState(machines = listOf(testMachine(Scope.FULL)))
        render(state, Place(Tab.OPS, sub = Sub.Tasks), ops) { _, _ ->
            onNodeWithTag("task.dl-1.cancel", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals("dl-1", ops.lastCancelledTaskId)

            onNodeWithTag("task.prep-1.retry", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            assertEquals("prep-1", ops.lastRetriedTaskId)
        }
    }

    @Test fun gpuPageTogglesMonitorEditsNoteAndReprobesUnderFullScope() {
        val ops = FakeOpsGateway()
        val state = AppState(machines = listOf(testMachine(Scope.FULL)))
        render(state, Place(Tab.GPU), ops) { _, sent ->
            assertTrue("应自动读取 gpuSettings", "gpuSettings" in ops.fullCalls)

            // 先滑到底部，让控制区避开底部悬浮栏。
            onRoot().performTouchInput { swipeUp(); swipeUp() }
            waitForIdle()

            onNodeWithTag("gpu.0.monitor", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(Triple("gpu-0", false, null), ops.lastGpuUpdate)
            onNodeWithTag("gpu.0.unmonitored", useUnmergedTree = true).assertExists()

            onNodeWithTag("gpu.0.note", useUnmergedTree = true).performClick()
            waitForIdle()
            onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("主力推理卡")
            onNodeWithText("保存", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(Triple("gpu-0", null, "主力推理卡"), ops.lastGpuUpdate)

            onRoot().performTouchInput { swipeUp() }
            onNodeWithTag("gpu.reprobe", useUnmergedTree = true).performClick()
            waitForIdle()
            assertTrue("应调用 reprobeHost", "reprobeHost" in ops.fullCalls)
            assertTrue(sent.any { it is Action.ShowSnack && it.text.contains("重新探测") })
        }
    }

    @Test fun prepareNewModelOpensStrataAndUnknownTaskHasNoPour() {
        val ops = FakeOpsGateway()
        val machine = testMachine(Scope.FULL).copy(tasks = listOf(BgTask("a", "prepare", "准备模型", "running")))
        render(AppState(machines = listOf(machine)), Place(Tab.OPS), ops) { nav, _ ->
            onNodeWithTag("task.line").assertHasClickAction()
            onNodeWithTag("task.line.bar", true).assertDoesNotExist()
            onNodeWithTag("row.launch", true).assertDoesNotExist()
            onNodeWithText("准备新模型").performClick()
            waitForIdle()
            assertEquals(Sub.Models("strata"), nav.place.sub)
            onNodeWithTag("seg.1", true).assertIsSelected()
        }
    }

    @Test fun changingTierWaitsBeforeOverwritingManualParameters() {
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Launch), FakeOpsGateway()) { _, _ ->
            onNodeWithTag("launch.adv", true).performScrollTo().performClick()
            val field = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.0.input")), true)
            field.performTextReplacement("12345")
            onNodeWithTag("tier.speed", true).performScrollTo().performClick()
            field.assertTextContains("12345")
            onNodeWithTag("tier.long", true).performScrollTo().performClick()
            onNodeWithTag("tier.speed", true).assertIsSelected()
            onNodeWithText("覆盖参数").performClick()
            onNodeWithTag("tier.long", true).assertIsSelected()
            field.assertTextContains("32768")
        }
    }

    @Test fun reconnectKeepsManualLaunchParameters() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val ops = FakeOpsGateway()
        val machine = testMachine(Scope.FULL)
        var live by mutableStateOf(AppState(machines = listOf(machine)))
        val nav = Nav(Place(Tab.OPS, sub = Sub.Launch))
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalOps provides ops) { App(live, nav) {} }
                }
            }
        }
        onNodeWithTag("launch.adv", true).performScrollTo().performClick()
        val field = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.0.input")), true)
        field.performTextReplacement("12345")
        runOnIdle { live = live.copy(machines = listOf(machine.copy(staleSince = 100L))) }
        onNodeWithTag("dock.submit", true).assertIsNotEnabled()
        field.assertTextContains("12345")
        runOnIdle { live = live.copy(machines = listOf(machine)) }
        waitForIdle()
        field.assertTextContains("12345")
        onNodeWithTag("dock.submit", true).assertIsEnabled()
    }

    @Test fun opsHomeForwardFrameworksAndTakeoverWork() {
        val ops = FakeOpsGateway()
        val state = AppState(
            machines = listOf(
                testMachine(Scope.FULL).copy(
                    forward = ops.forwardData,
                    tasks = ops.tasksData,
                ),
            ),
        )
        render(state, Place(Tab.OPS), ops) { nav, _ ->
            onNodeWithTag("task.line", useUnmergedTree = true).assertExists()
            onNodeWithTag("row.models.right", true).assertTextEquals("3 个权重")
            onNodeWithTag("row.frameworks.right", true).assertTextEquals("2 个已登记")
            onNodeWithTag("row.entry", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            assertEquals(Sub.Forward, nav.place.sub)
            onNodeWithTag("facts.value.0", true).assertDoesNotExist()
            onNodeWithTag("forward.security", true).performScrollTo().performClick()
            onNodeWithTag("facts.value.0", true).assertTextEquals(ops.forwardData.keyFile)
            onNodeWithTag("forward.outdated.restart", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            assertTrue("restartForward" in ops.fullCalls)

            onNodeWithTag("forward.adopt.btn", true).assertDoesNotExist()
            onNodeWithTag("forward.adopt", true).performScrollTo().performClick()
            onNodeWithTag("forward.adopt.btn", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithText("确认接过", useUnmergedTree = true).performClick()
            waitForIdle()
            assertTrue("adoptForward" in ops.fullCalls)
            assertEquals(Sub.Tasks, nav.place.sub)
        }

        val fwOps = FakeOpsGateway()
        render(state, Place(Tab.OPS, sub = Sub.Frameworks("install")), fwOps) { nav, _ ->
            onNodeWithTag("fw.scan", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            assertTrue("installedFrameworks" in fwOps.fullCalls)
            onNodeWithTag("fw.register.0", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            assertTrue("registerFramework" in fwOps.fullCalls)
            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertTrue("downloadFramework" in fwOps.fullCalls)
            assertEquals(Sub.Tasks, nav.place.sub)
        }

        val tkOps = FakeOpsGateway()
        render(state, Place(Tab.OPS, sub = Sub.Takeover), tkOps) { nav, _ ->
            onNodeWithTag("takeover.preview.0", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            assertTrue("previewTakeover" in tkOps.fullCalls)
            onNodeWithTag("takeover.accept", useUnmergedTree = true).performScrollTo().performClick()
            onNodeWithTag("takeover.switch", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onAllNodesWithText("确认切换", useUnmergedTree = true).onLast().performClick()
            waitForIdle()
            assertTrue("switchTakeover" in tkOps.fullCalls)
            assertEquals(Sub.Tasks, nav.place.sub)
        }
    }

    @Test fun autostartIgnoresPollingMetaAndSyncsReturnedRevisions() {
        val ops = FakeOpsGateway()
        ops.autostartHandler = { items ->
            Reply.Ok(
                items.map {
                    sampleWireItem(it.instance, it.instance, revId = "${it.baseRevisionId}-next")
                        .copy(autostart = it.autostart)
                },
            )
        }
        var liveState by mutableStateOf(AppState(machines = listOf(testMachine(Scope.FULL))))
        runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val nav = Nav(Place(Tab.OPS, sub = Sub.Autostart))
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalOps provides ops) {
                            App(liveState, nav) {}
                        }
                    }
                }
            }
            waitForIdle()
            assertFalse(nav.dirty)

            // 后台轮询更新实例名和修订号，未编辑时不误标脏
            runOnIdle {
                val m = liveState.machine!!
                liveState = liveState.copy(
                    machines = listOf(
                        m.copy(instances = m.instances.map {
                            if (it.id == "chatbot") it.copy(name = "chatbot-renamed", revisionId = "rev-chat-9") else it
                        }),
                    ),
                )
            }
            waitForIdle()
            assertFalse("轮询更新名称/修订号不得标脏", nav.dirty)
            onNodeWithText("chatbot-renamed".wrappable(), useUnmergedTree = true).assertExists()

            // 第一次编辑保存：使用最新修订号，保存后保存条收起
            onNodeWithTag("auto.coder.up", useUnmergedTree = true).performClick()
            waitForIdle()
            assertTrue(nav.dirty)
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertFalse("保存后应清除 dirty", nav.dirty)
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertDoesNotExist()
            assertEquals("rev-chat-9", ops.lastAutostartItems!!.first { it.instance == "chatbot" }.baseRevisionId)

            // 轮询未回写前二次编辑保存：应使用第一次保存返回的新修订号，避免 409
            onNodeWithTag("auto.coder.toggle", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals("rev-coder-5-next", ops.lastAutostartItems!!.first { it.instance == "coder" }.baseRevisionId)
            assertEquals("rev-chat-9-next", ops.lastAutostartItems!!.first { it.instance == "chatbot" }.baseRevisionId)
        }
    }

    @Test fun tasksMergePollingUpdatesAndShowRolledBackBadge() {
        val ops = FakeOpsGateway()
        ops.tasksData = listOf(
            BgTask("dl-1", "download", "安装框架", "running", "步骤一", 100L shl 20, 1000L shl 20),
            BgTask("rb-1", "takeover", "接管回退记录", "rolled_back", "已回退原服务"),
        )
        var liveState by mutableStateOf(
            AppState(machines = listOf(testMachine(Scope.FULL).copy(tasks = ops.tasksData))),
        )
        runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val nav = Nav(Place(Tab.OPS, sub = Sub.Tasks))
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalOps provides ops) {
                            App(liveState, nav) {}
                        }
                    }
                }
            }
            waitForIdle()
            onNodeWithText("已回退", useUnmergedTree = true).assertExists()
            onNodeWithTag("task.dl-1.meta", true).assertTextEquals("步骤一 · 100 / 1000 MiB")
            onNodeWithTag("task.dl-1", true).assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "框架安装，进行中，10%"))

            // 轮询推送更高进度覆盖 loadedTasks 旧快照
            runOnIdle {
                val m = liveState.machine!!
                liveState = liveState.copy(
                    machines = listOf(
                        m.copy(
                            tasks = listOf(
                                BgTask("dl-1", "download", "安装框架", "running", "步骤二", 600L shl 20, 1000L shl 20),
                                BgTask("rb-1", "takeover", "接管回退记录", "rolled_back", "已回退原服务"),
                            ),
                        ),
                    ),
                )
            }
            waitForIdle()
            onNodeWithTag("task.dl-1.meta", true).assertTextEquals("步骤二 · 600 / 1000 MiB")
            onNodeWithTag("task.dl-1", true).assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "框架安装，进行中，60%"))

            // 取消任务后保留最新已取消状态，不被尚未更新的 machine.tasks 盖回
            onNodeWithTag("task.dl-1.cancel", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("task.dl-1.cancel", useUnmergedTree = true).assertDoesNotExist()
            onAllNodesWithText("已取消", useUnmergedTree = true).onFirst().assertExists()
        }
    }

    @Test fun launchFrameworksAndModelsHandleAsyncResetAndValidation() {
        // 1. LaunchPage: >12 模型占位符、挂起期间禁用提交、切换模型取消旧推荐、多值参数保留末尾逗号
        val launchOps = FakeOpsGateway()
        launchOps.modelsData = ModelScan(
            models = (1..13).map { i ->
                ModelWeight("/srv/models/m$i.gguf", "m$i.gguf", "GGUF", "主权重", 4L shl 30)
            },
        )
        val firstRec = CompletableDeferred<Reply<RecommendResult>>()
        val secondRec = CompletableDeferred<Reply<RecommendResult>>()
        launchOps.recommendHandler = { cfg ->
            if (cfg.modelPath.endsWith("m1.gguf")) firstRec.await() else secondRec.await()
        }
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Launch), launchOps) { _, _ ->
            onNodeWithTag("launch.model.0", true).performClick()
            onNodeWithText("查找模型权重", useUnmergedTree = true).assertExists()
            onNodeWithTag("launch.model.option.12", true).assertExists()
            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsNotEnabled()

            // 切到第 2 个模型，先完成第 2 个推荐，再尝试完成第 1 个（已被取消/校验抛弃）
            onNodeWithTag("launch.model.option.1", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            secondRec.complete(
                Reply.Ok(
                    RecommendResult(
                        eligible = true,
                        tiers = listOf(
                            RecommendTier(
                                id = "t2",
                                label = "新模型档位",
                                available = true,
                                fit = true,
                                usage = ResourceUsage(4L shl 30, 1L shl 30),
                                contextLength = 8192,
                                concurrency = 1,
                                args = listOf(ArgEntry("--tags", values = listOf("v1"))),
                                env = emptyList(),
                            ),
                        ),
                    ),
                ),
            )
            firstRec.complete(
                Reply.Ok(
                    RecommendResult(
                        eligible = true,
                        tiers = listOf(
                            RecommendTier(
                                id = "t1",
                                label = "旧模型档位",
                                available = true,
                                fit = true,
                                usage = ResourceUsage(9L shl 30, 1L shl 30),
                                contextLength = 4096,
                                concurrency = 1,
                                args = emptyList(),
                                env = emptyList(),
                            ),
                        ),
                    ),
                ),
            )
            waitForIdle()
            onNodeWithText("新模型档位", useUnmergedTree = true).assertExists()
            onNodeWithText("旧模型档位", useUnmergedTree = true).assertDoesNotExist()

            // 展开高级参数，多值参数按独立元素追加并提交
            onNodeWithTag("launch.adv", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            val argVal0 = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.0.val.0")), useUnmergedTree = true)
            argVal0.performScrollTo().assertTextContains("v1")
            onNodeWithTag("launch.arg.0.add_val", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            val argVal1 = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.0.val.1")), useUnmergedTree = true)
            argVal1.performScrollTo().performTextInput("v2")
            waitForIdle()
            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals(listOf("v1", "v2"), launchOps.lastCreatedConfig?.first?.args?.single()?.values)
        }

        // 2. FrameworksPage: 切换 pickFw 清空旧版本并忽略迟到响应；升权后补拉 frameworkDir
        val fwOps = FakeOpsGateway()
        val llamaDeferred = CompletableDeferred<Reply<FrameworkReleases>>()
        fwOps.frameworkReleasesHandler = { fw, _ ->
            if (fw == "llama.cpp") llamaDeferred.await()
            else Reply.Ok(
                FrameworkReleases(
                    framework = fw,
                    releases = listOf(FrameworkRelease("v0.8.0", "vLLM 0.8.0", true, true)),
                    cached = false,
                    fetchedAt = 1L,
                    indexPresets = emptyList(),
                ),
            )
        }
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Frameworks("install")), fwOps) { _, _ ->
            onNodeWithTag("fw.pick.vllm", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            llamaDeferred.complete(
                Reply.Ok(
                    FrameworkReleases(
                        framework = "llama.cpp",
                        releases = listOf(FrameworkRelease("b9999", "llama-old-late", true, true)),
                        cached = false,
                        fetchedAt = 1L,
                        indexPresets = emptyList(),
                    ),
                ),
            )
            waitForIdle()
            onNodeWithText("vLLM 0.8.0", useUnmergedTree = true).assertExists()
            onNodeWithText("llama-old-late", useUnmergedTree = true).assertDoesNotExist()
        }

        val upgradeOps = FakeOpsGateway()
        var scopeState by mutableStateOf(AppState(machines = listOf(testMachine(Scope.READ))))
        runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val nav = Nav(Place(Tab.OPS, sub = Sub.Frameworks("reg")))
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalOps provides upgradeOps) {
                            App(scopeState, nav) {}
                        }
                    }
                }
            }
            waitForIdle()
            assertFalse("READ 不得拉取 frameworkDir", "frameworkDir" in upgradeOps.fullCalls)
            runOnIdle { scopeState = AppState(machines = listOf(testMachine(Scope.FULL))) }
            waitForIdle()
            assertTrue("升级 FULL 后应自动补拉 frameworkDir", "frameworkDir" in upgradeOps.fullCalls)
        }

        // 3. ModelsPage: 切 family 重置 vision 并按 activeSpec.vision 提交；删除选中目录后重置 targetDir
        val modelOps = FakeOpsGateway()
        modelOps.modelDirsData = ModelDirsDoc(listOf(ModelDir("/srv/m1"), ModelDir("/srv/m2")), "r1")
        modelOps.strataData = StrataCatalog(
            families = listOf(
                StrataFamily(
                    id = "fam-vl",
                    title = "视觉系列",
                    engineReady = true,
                    engineBytes = 100L shl 20,
                    contexts = listOf(8192),
                    defaultContext = 8192,
                    models = listOf(StrataSpec("vl-7b", recommended = true, vision = true, online = true)),
                ),
                StrataFamily(
                    id = "fam-text",
                    title = "纯文系列",
                    engineReady = true,
                    engineBytes = 100L shl 20,
                    contexts = listOf(8192),
                    defaultContext = 8192,
                    models = listOf(StrataSpec("text-7b", recommended = true, vision = false, online = true)),
                ),
            ),
            prepared = emptyList(),
        )
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Models("strata")), modelOps) { _, _ ->
            onNodeWithText("视觉能力", useUnmergedTree = true).performScrollTo().performClick()
            onNodeWithText("纯文系列", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals("纯文本模型不得携带 vision = true", false, modelOps.lastPrepareRequest?.vision)
        }

        val dirOps = FakeOpsGateway()
        dirOps.modelDirsData = ModelDirsDoc(listOf(ModelDir("/srv/m1"), ModelDir("/srv/m2")), "r1")
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Models("weights")), dirOps) { _, _ ->
            // 删除第 0 个（当前默认选中的 /srv/m1）后切到 Strata 准备应自动选剩余的 /srv/m2
            val remove = onNodeWithTag("models.dir.del.0", true)
            remove.performScrollTo().performClick()
            onNodeWithText("移除这个模型目录？").assertIsDisplayed()
            onNodeWithText("以后不再扫描 /srv/m1，里面的文件不会删除。").assertIsDisplayed()
            onNodeWithText("取消").performClick()
            waitForIdle()
            assertFalse("setModelDirs" in dirOps.calls)
            remove.performClick()
            onNode(hasText("移除") and hasAnyAncestor(isDialog()), true).performClick()
            waitForIdle()
            assertEquals(1, dirOps.calls.count { it == "setModelDirs" })
            onNodeWithTag("seg.1", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals("/srv/m2", dirOps.lastPrepareRequest?.targetDir)
        }
    }

    @Test fun takeoverFilterForwardPartialPatchAndGpuRangeAndReconnect() {
        // 1. TakeoverPage: 仅 done/completed 可恢复，确认标题带原任务名
        val tkOps = FakeOpsGateway()
        tkOps.tasksData = listOf(
            BgTask("tk-done", "takeover", "legacy-ok.service", "done", "完成"),
            BgTask("tk-fail", "takeover", "legacy-fail.service", "failed", error = "失败"),
            BgTask("tk-cancel", "takeover", "legacy-cancel.service", "cancelled"),
        )
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Takeover), tkOps) { _, _ ->
            onNodeWithText("legacy-ok.service".wrappable(), useUnmergedTree = true).assertExists()
            onNodeWithText("legacy-fail.service".wrappable(), useUnmergedTree = true).assertDoesNotExist()
            onNodeWithText("legacy-cancel.service".wrappable(), useUnmergedTree = true).assertDoesNotExist()
            onNodeWithTag("takeover.restore.0", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithText("恢复原服务 legacy-ok.service？".wrappable(), useUnmergedTree = true).assertExists()
        }

        // 2. ForwardPage: dirty、局部 patch、error 徽标、非运行中实例禁用并提示、接过弹窗鉴权提示
        val fwdOps = FakeOpsGateway()
        fwdOps.forwardData = fwdOps.forwardData.copy(state = "error", outdated = false)
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Forward), fwdOps) { nav, _ ->
            onNodeWithText("异常", useUnmergedTree = true).assertExists()
            assertFalse(nav.dirty)
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("forward.listen.input")), useUnmergedTree = true)
                .performScrollTo()
                .performTextReplacement("100.64.0.10:9200")
            waitForIdle()
            assertTrue("改监听地址应标记 nav.dirty", nav.dirty)
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertNull("未修改 enabled 时 patch.enabled 应为 null", fwdOps.lastForwardPatch?.enabled)
            assertEquals("100.64.0.10:9200", fwdOps.lastForwardPatch?.listen)
            assertFalse("保存后应清除 nav.dirty", nav.dirty)

            onNodeWithTag("forward.adopt", true).performScrollTo().performClick()
            // 非运行中候选 coder 应禁用并显示「需先启动实例」
            onNodeWithText("需先启动实例", useUnmergedTree = true).assertExists()
            onNodeWithTag("forward.target.1", useUnmergedTree = true).assertIsNotEnabled()

            // 接过地址弹窗应包含鉴权变更提示
            onNodeWithTag("forward.adopt.btn", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithText("原有统一端口密钥会失效", substring = true, useUnmergedTree = true).assertExists()
        }

        // 3. GpuPage: 离线不调 gpuSettings，重连后自动拉取，时间描述跟随 metricRange (H1)
        val gpuOps = FakeOpsGateway()
        val offlineMachine = testMachine(Scope.FULL).copy(staleSince = 1_798_090_000_000L)
        var gpuState by mutableStateOf(
            AppState(
                machines = listOf(offlineMachine),
                prefs = Prefs(metricRange = MetricRange.H1),
            ),
        )
        runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val nav = Nav(Place(Tab.GPU))
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalOps provides gpuOps) {
                            App(gpuState, nav) {}
                        }
                    }
                }
            }
            waitForIdle()
            assertFalse("离线时不应调用 gpuSettings", "gpuSettings" in gpuOps.fullCalls)
            onNodeWithContentDescription("最近 1 小时的显卡利用率", useUnmergedTree = true).assertExists()
            runOnIdle {
                gpuState = gpuState.copy(machines = listOf(testMachine(Scope.FULL)))
            }
            waitForIdle()
            assertTrue("重连后应自动拉取 gpuSettings", "gpuSettings" in gpuOps.fullCalls)
        }
    }

    @Test fun autostartFreezesBaseRevisionsAgainstExternalPollingUpdates() {
        val ops = FakeOpsGateway()
        ops.autostartHandler = { items ->
            val chatRev = items.first { it.instance == "chatbot" }.baseRevisionId
            if (chatRev != "rev-chat-99") {
                Reply.Err(Failure.Http(409, "revision_conflict"), "生产实例配置已被别端修改，请刷新后重试。")
            } else {
                Reply.Ok(items.map { sampleWireItem(it.instance, it.instance, revId = "${it.baseRevisionId}-next") })
            }
        }
        var liveState by mutableStateOf(AppState(machines = listOf(testMachine(Scope.FULL))))
        runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val nav = Nav(Place(Tab.OPS, sub = Sub.Autostart))
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalOps provides ops) {
                            App(liveState, nav) {}
                        }
                    }
                }
            }
            waitForIdle()

            // 开始编辑（此时冻结 chatbot=rev-chat-2, coder=rev-coder-5）
            onNodeWithTag("auto.coder.up", useUnmergedTree = true).performClick()
            waitForIdle()
            assertTrue(nav.dirty)

            // 编辑期间别端改过 chatbot，后台轮询推来新修订 rev-chat-99
            runOnIdle {
                val m = liveState.machine!!
                liveState = liveState.copy(
                    machines = listOf(
                        m.copy(instances = m.instances.map {
                            if (it.id == "chatbot") it.copy(revisionId = "rev-chat-99") else it
                        }),
                    ),
                )
            }
            waitForIdle()

            // 点击保存：必须传冻结的 rev-chat-2 让服务端以 409 拦住，不得借用 rev-chat-99 静默覆盖
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals("rev-chat-2", ops.lastAutostartItems!!.first { it.instance == "chatbot" }.baseRevisionId)
            assertEquals("rev-coder-5", ops.lastAutostartItems!!.first { it.instance == "coder" }.baseRevisionId)
            onNodeWithText("生产实例配置已被别端修改，请刷新后重试。", useUnmergedTree = true).assertExists()
            assertTrue("409 拦截后仍保留未保存草稿", nav.dirty)
            onNodeWithTag("dock.save.0", true).assertIsNotEnabled()
            val reload = onNodeWithText("重新加载")
            reload.performClick()
            runOnIdle { liveState = liveState.copy(machines = listOf(liveState.machine!!.copy(checkedAt = 1))) }
            onNodeWithTag("auto.coder.up", true).assertIsNotEnabled()
            assertTrue(nav.dirty)
            reload.assertIsEnabled().performClick()
            runOnIdle {
                val m = liveState.machine!!
                liveState = liveState.copy(machines = listOf(m.copy(liveSeq = 1, instances = m.instances.map {
                    if (it.id == "chatbot") it.copy(name = "更新后的名称") else it
                })))
            }
            onNodeWithText("更新后的名称").assertExists()
            onNodeWithTag("dock", true).assertDoesNotExist()
            onNodeWithTag("auto.chatbot.up", true).assertIsNotEnabled()
            assertFalse(nav.dirty)
        }
    }

    @Test fun forwardAdoptConfirmFreezesSnapshotAndClosesOnTargetChange() {
        val ops = FakeOpsGateway()
        ops.forwardData = ops.forwardData.copy(outdated = false)
        val twoRunningMachine = testMachine(Scope.FULL).copy(
            forward = ops.forwardData,
            instances = listOf(
                Instance(
                    id = "chatbot",
                    name = "chatbot",
                    serviceName = "chatbot",
                    state = RunState.RUNNING,
                    address = "100.64.0.10:8080",
                    modelIds = listOf("chat"),
                    revisionId = "rev-chat-2",
                ),
                Instance(
                    id = "coder",
                    name = "coder",
                    serviceName = "coder",
                    state = RunState.RUNNING,
                    address = "100.64.0.10:8081",
                    modelIds = listOf("code"),
                    revisionId = "rev-coder-5",
                ),
            ),
        )
        var liveState by mutableStateOf(AppState(machines = listOf(twoRunningMachine)))
        runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val nav = Nav(Place(Tab.OPS, sub = Sub.Forward))
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalOps provides ops) {
                            App(liveState, nav) {}
                        }
                    }
                }
            }
            waitForIdle()

            // 1. 打开 chatbot 确认弹窗，期间 chatbot 停止（coder 仍在运行）：自动关闭弹窗，不切换成 coder
            onNodeWithTag("forward.adopt.btn", true).assertDoesNotExist()
            onNodeWithTag("forward.adopt", true).performScrollTo().performClick()
            onNodeWithTag("forward.adopt.btn", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithText("让统一端口接过 chatbot 的地址？", useUnmergedTree = true).assertExists()

            runOnIdle {
                val m = liveState.machine!!
                liveState = liveState.copy(
                    machines = listOf(
                        m.copy(instances = m.instances.map {
                            if (it.id == "chatbot") it.copy(state = RunState.STOPPED) else it
                        }),
                    ),
                )
            }
            waitForIdle()
            onNodeWithText("确认接过", useUnmergedTree = true).assertDoesNotExist()
            onNodeWithText("目标生产实例状态或配置已变化，请重新选择后再确认。", useUnmergedTree = true).assertExists()
            assertNull("目标停止后不得提交 adoptForward", ops.lastAdoptCall)

            // 2. 此时自动回落选中 coder，打开弹窗后 coder 修订号变化 -> 同样自动关闭弹窗
            onNodeWithTag("forward.adopt.btn", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithText("让统一端口接过 coder 的地址？", useUnmergedTree = true).assertExists()
            runOnIdle {
                val m = liveState.machine!!
                liveState = liveState.copy(
                    machines = listOf(
                        m.copy(instances = m.instances.map {
                            if (it.id == "coder") it.copy(revisionId = "rev-coder-6") else it
                        }),
                    ),
                )
            }
            waitForIdle()
            onNodeWithText("确认接过", useUnmergedTree = true).assertDoesNotExist()
            onNodeWithText("目标生产实例状态或配置已变化，请重新选择后再确认。", useUnmergedTree = true).assertExists()

            // 3. 重新选择 coder 打开弹窗，验证确认使用冻结快照中的模型标识（不受外部输入框改动影响）
            onNodeWithTag("forward.target.0", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("forward.adopt.ids")), useUnmergedTree = true)
                .performScrollTo()
                .performTextReplacement("frozen-id")
            onNodeWithTag("forward.adopt.btn", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("forward.adopt.ids")), useUnmergedTree = true)
                .performTextReplacement("mutated-after-open")
            waitForIdle()
            onNodeWithText("确认接过", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(Triple("coder", "rev-coder-6", listOf("frozen-id")), ops.lastAdoptCall)
        }
    }

    @Test fun forwardTracksEnabledAndListenEditsIndependently() {
        // 1. 只改监听地址，期间重启/刷新收到别端改过的 enabled=false -> 同步开关且不覆盖 enabled
        val ops1 = FakeOpsGateway()
        ops1.forwardData = ops1.forwardData.copy(enabled = true, listen = "100.64.0.10:8200", outdated = true)
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Forward), ops1) { nav, _ ->
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("forward.listen.input")), useUnmergedTree = true)
                .performScrollTo()
                .performTextReplacement("100.64.0.10:9300")
            waitForIdle()
            assertTrue(nav.dirty)

            // 模拟别端关闭了统一端口，再通过重启按钮触发 syncDraft(res.value, force = false)
            ops1.forwardData = ops1.forwardData.copy(enabled = false)
            onNodeWithTag("forward.outdated.restart", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()

            // 保存时只提交修改过的 listen，不把旧 enabled=true 写回覆盖别端
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertNull("未修改开关时不得写回旧 enabled", ops1.lastForwardPatch?.enabled)
            assertEquals("100.64.0.10:9300", ops1.lastForwardPatch?.listen)
            assertFalse(nav.dirty)
        }

        // 2. 只改开关，期间刷新收到别端改过的 listen -> 同步新地址且不覆盖 listen
        val ops2 = FakeOpsGateway()
        ops2.forwardData = ops2.forwardData.copy(enabled = true, listen = "100.64.0.10:8200", outdated = true)
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Forward), ops2) { nav, _ ->
            onNodeWithTag("switch.0", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            assertTrue(nav.dirty)

            ops2.forwardData = ops2.forwardData.copy(listen = "100.64.0.10:9400")
            onNodeWithTag("forward.outdated.restart", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("forward.listen.input")), useUnmergedTree = true)
                .performScrollTo()
                .assertTextContains("100.64.0.10:9400")

            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertNull("有活跃请求时须先确认关闭", ops2.lastForwardPatch)
            onNodeWithText("确认关闭").performClick()
            waitForIdle()
            assertEquals(false, ops2.lastForwardPatch?.enabled)
            assertNull("未修改监听地址时不得写回旧 listen", ops2.lastForwardPatch?.listen)
            assertFalse(nav.dirty)
        }
    }

    @Test fun launchMasksSensitiveArgsPreservesCommaMultiValuesAndBindsResourceConflictSnapshot() {
        val jsonItem = """{"k":1,"v":2}"""
        val addedJsonItem = """{"x":3,"y":4}"""

        // 1. 敏感参数遮蔽 + 含逗号 JSON 多值参数原样保留与逐项编辑
        val ops1 = FakeOpsGateway()
        ops1.recommendData = RecommendResult(
            eligible = true,
            tiers = listOf(
                RecommendTier(
                    id = "speed",
                    label = "速度优先",
                    available = true,
                    fit = true,
                    usage = ResourceUsage(6L shl 30, 1L shl 30),
                    contextLength = 8192,
                    concurrency = 1,
                    args = listOf(
                        ArgEntry("--override-kv", values = listOf(jsonItem)),
                        ArgEntry("--auth-token", "preset-tok"),
                    ),
                    env = emptyList(),
                ),
            ),
        )
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Launch), ops1) { _, _ ->
            onNodeWithTag("launch.adv", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()

            // 既有敏感参数启用 Password 遮蔽
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.1.input")), useUnmergedTree = true)
                .assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))

            // 新增敏感参数名时，新增值框和加入后的行框均启用 Password 遮蔽
            val newFlagNode = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.new_flag")), useUnmergedTree = true)
            val newValNode = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.new_val")), useUnmergedTree = true)
            newFlagNode.performScrollTo().performTextReplacement("--api-key")
            waitForIdle()
            newValNode.assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))
            newValNode.performScrollTo().performTextInput("sample")
            newFlagNode.performTextReplacement("--api-ke")
            newValNode.assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))
            newValNode.performTextClearance()
            newValNode.assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Password))
            newFlagNode.performTextReplacement("--api-key")
            newValNode.performScrollTo().performTextInput("launch-secret-1")
            onNodeWithTag("launch.arg.add", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            newValNode.assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Password))
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.2.input")), useUnmergedTree = true)
                .assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))

            // 多值参数逐项追加含逗号的 JSON 元素，不拆分原项也不拆分新项
            onNodeWithTag("launch.arg.0.add_val", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.0.val.1")), useUnmergedTree = true)
                .performScrollTo()
                .performTextInput(addedJsonItem)
            waitForIdle()

            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            val submitted = ops1.lastCreatedConfig?.first
            assertNotNull(submitted)
            assertEquals(listOf(jsonItem, addedJsonItem), submitted!!.args.first { it.flag == "--override-kv" }.values)
            assertEquals("launch-secret-1", submitted.args.first { it.flag == "--api-key" }.value)
        }

        // 2. resource_changed 绑定快照：提交中禁用关键控件；修改表单立即清空弹窗；确认则提交冻结快照
        val ops2 = FakeOpsGateway()
        val firstCreate = CompletableDeferred<Reply<Wire.Item>>()
        val submittedReqs = mutableListOf<Triple<InstanceConfig, List<String>, Boolean>>()
        ops2.createSuspendHandler = { cfg, ids, ignoreWarn ->
            submittedReqs += Triple(cfg, ids, ignoreWarn)
            if (submittedReqs.size == 1) {
                firstCreate.await()
            } else {
                Reply.Ok(sampleWireItem(cfg.name, cfg.name))
            }
        }
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Launch), ops2) { _, _ ->
            onNodeWithTag("tier.long", useUnmergedTree = true).performScrollTo().performClick()
            onNodeWithTag("launch.name", true).performScrollTo().performClick()
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.model_ids")), useUnmergedTree = true)
                .performScrollTo()
                .performTextReplacement("id-v1")
            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()

            // 提交挂起期间禁用关键选择控件
            onNodeWithTag("launch.fw.0", useUnmergedTree = true).assertIsNotEnabled()
            onNodeWithTag("launch.model.0", useUnmergedTree = true).assertIsNotEnabled()

            // 返回 409 resource_changed 弹出确认框
            firstCreate.complete(
                Reply.Err(
                    Failure.Http(409, "resource_changed"),
                    "可用显存减少",
                    details = buildJsonObject {
                        put("previous_free_vram_bytes", (14L shl 30).toString())
                        put("current_free_vram_bytes", (8L shl 30).toString())
                        put("reason", "另一实例刚刚启动")
                    },
                ),
            )
            waitForIdle()
            onNodeWithText("推理机器可用显存已变化，仍要继续开启？", useUnmergedTree = true).assertExists()

            // 弹窗打开期间若修改模型标识，立即清空 resourceConflict 并关闭弹窗
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.model_ids")), useUnmergedTree = true)
                .performTextReplacement("id-v2")
            waitForIdle()
            onNodeWithText("推理机器可用显存已变化，仍要继续开启？", useUnmergedTree = true).assertDoesNotExist()
        }

        // 3. 验证 409 resource_changed 确认后按首次提交的冻结快照直接发送（即使未编辑表单或外部已触发重置）
        val ops3 = FakeOpsGateway()
        val reqs3 = mutableListOf<Triple<InstanceConfig, List<String>, Boolean>>()
        ops3.createHandler = { cfg, ids, ignoreWarn ->
            reqs3 += Triple(cfg, ids, ignoreWarn)
            if (reqs3.size == 1) {
                Reply.Err(
                    Failure.Http(409, "resource_changed"),
                    "可用显存减少",
                    details = buildJsonObject {
                        put("current_free_vram_bytes", (8L shl 30).toString())
                    },
                )
            } else {
                Reply.Ok(sampleWireItem(cfg.name, cfg.name))
            }
        }
        render(AppState(machines = listOf(testMachine(Scope.FULL))), Place(Tab.OPS, sub = Sub.Launch), ops3) { _, _ ->
            onNodeWithTag("tier.long", useUnmergedTree = true).performScrollTo().performClick()
            onNodeWithTag("launch.name", true).performScrollTo().performClick()
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.model_ids")), useUnmergedTree = true)
                .performScrollTo()
                .performTextReplacement("snap-a, snap-b")
            onNodeWithTag("dock.submit", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            onNodeWithText("仍要开启", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(2, reqs3.size)
            assertEquals("二次确认必须使用冻结的同一份配置快照", reqs3[0].first, reqs3[1].first)
            assertEquals(listOf("snap-a", "snap-b"), reqs3[1].second)
            assertTrue(reqs3[1].third)
        }
    }

    @Test fun launchWarningResetsWhenArgumentsOrRecommendationChange() {
        val ops = FakeOpsGateway()
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Launch), ops) { _, _ ->
            onNodeWithTag("tier.multi", true).performScrollTo().performClick()
            onNodeWithTag("launch.adv", true).performScrollTo().performClick()
            val warning = onNodeWithTag("launch.ignore_warning", true)
            val submit = onNodeWithTag("dock.submit", true)
            fun confirm() {
                warning.assertIsOff().performClick()
                submit.assertIsEnabled()
            }
            for ((tag, value) in listOf("0.input" to "9", "new_flag" to "--ctx-size", "new_val" to "512")) {
                confirm()
                onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("launch.arg.$tag")), true)
                    .performTextReplacement(value)
                submit.assertIsNotEnabled()
            }
            confirm()
            ops.recommendData = ops.recommendData.copy(snapshotStale = true)
            onNodeWithText("刷新推荐").performScrollTo().performClick()
            submit.assertIsNotEnabled()
            confirm()
            ops.recommendData = ops.recommendData.copy(tiers = ops.recommendData.tiers.map { it.copy(fit = true) })
            onNodeWithText("刷新推荐").performScrollTo().performClick()
            warning.assertDoesNotExist()
            submit.performClick()
            waitForIdle()
            assertEquals(false, ops.lastCreatedConfig?.second)
        }
    }

    @Test fun forceAfterResourceChangeOnlyAppliesToFrozenAttempt() {
        val ops = FakeOpsGateway()
        val flags = mutableListOf<Boolean>()
        ops.createHandler = { _, _, ignored ->
            flags += ignored
            if (flags.size == 1) Reply.Err(Failure.Http(409, "resource_changed"), "显存余量变化",
                details = buildJsonObject { put("current_free_vram_bytes", "1024") })
            else Reply.Err(Failure.Offline)
        }
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Launch), ops) { _, _ ->
            val submit = onNodeWithTag("dock.submit", true)
            submit.performClick()
            onNodeWithText("仍要开启").performClick()
            submit.performClick()
            waitForIdle()
            assertEquals(listOf(false, true, false), flags)
        }
    }

    @Test fun forwardWaitingUsesTheWarningColorAndChineseLabel() {
        val ops = FakeOpsGateway()
        ops.forwardData = ops.forwardData.copy(state = "waiting", outdated = false)
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Forward), ops) { _, _ ->
            val status = onNodeWithTag("entry.state", true).assertTextEquals("等待监听")
            onNodeWithText("waiting", substring = true, useUnmergedTree = true).assertDoesNotExist()
            val layout = mutableListOf<TextLayoutResult>()
            status.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layout) }
            assertEquals(Colors.light.warnFg, layout.single().layoutInput.style.color)
        }
    }

    @Test fun forwardRechecksConnectionsOnceAndKeepsDraftAcrossPolling() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val ops = FakeOpsGateway()
        ops.forwardData = ops.forwardData.copy(active = 0, outdated = false)
        var machine by mutableStateOf(testMachine().copy(forward = ops.forwardData))
        val nav = Nav(Place(Tab.OPS, sub = Sub.Forward))
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalOps provides ops) { App(AppState(listOf(machine)), nav) {} }
                }
            }
        }
        val switch = onNodeWithTag("switch.0", true)
        switch.performScrollTo().performClick()
        runOnIdle { machine = machine.copy(forward = ops.forwardData.copy(listen = "100.64.0.10:9200", active = 3)) }
        switch.assertIsOff()
        onNodeWithText("模型标识 1").assertExists()
        onNodeWithText("3 个请求正在转发").assertExists()
        onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("forward.listen.input")), true).assertTextContains("100.64.0.10:9200")
        val fresh = CompletableDeferred<Reply<ForwardInfo>>()
        ops.forwardReply = { fresh.await() }
        val save = onNodeWithTag("dock.save.0", true)
        val click = save.fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
        runOnUiThread { click(); click() }
        save.assertIsNotEnabled()
        assertEquals(2, ops.calls.count { it == "forward" })
        assertNull(ops.lastForwardPatch)
        fresh.complete(Reply.Ok(ops.forwardData.copy(active = 7)))
        onNodeWithText("还有 7 个活跃请求。关闭会中断正在处理的请求。").assertExists()
        assertNull(ops.lastForwardPatch)
        onNodeWithText("确认关闭").performClick()
        waitForIdle()
        assertEquals(ForwardPatch(enabled = false), ops.lastForwardPatch)
    }

    @Test fun forwardUnknownNeedsConfirmationAndZeroCanClose() {
        val ops = FakeOpsGateway()
        ops.forwardData = ops.forwardData.copy(active = 0)
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Forward), ops) { _, _ ->
            onNodeWithTag("switch.0", true).performScrollTo().performClick()
            val save = onNodeWithTag("dock.save.0", true)
            for (reply in listOf(Reply.Err(Failure.Offline), Reply.Ok(ops.forwardData.copy(active = null)))) {
                ops.forwardReply = { reply }
                save.assertIsDisplayed().performClick()
                onNodeWithText("当前活跃请求数未知，关闭可能中断正在处理的请求。").assertExists()
                assertNull(ops.lastForwardPatch)
                onNodeWithText("取消").performClick()
            }
            save.assertIsDisplayed().performClick()
            val switch = onNodeWithTag("switch.0", true)
            switch.performSemanticsAction(SemanticsActions.OnClick)
            onNodeWithText("确认关闭").performClick()
            switch.assertIsOn()
            assertNull(ops.lastForwardPatch)
            switch.performScrollTo().performClick()
            ops.forwardReply = { Reply.Ok(ops.forwardData) }
            save.assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals(ForwardPatch(enabled = false), ops.lastForwardPatch)
        }
    }

    @Test fun taskReplacementDuringPressCannotCancelOrRetryAnotherTask() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val ops = FakeOpsGateway()
        var tasks by mutableStateOf(ops.tasksData)
        val nav = Nav(Place(Tab.OPS, sub = Sub.Tasks))
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalOps provides ops) {
                        App(AppState(listOf(testMachine().copy(tasks = tasks))), nav) {}
                    }
                }
            }
        }
        for ((index, action) in listOf("cancel", "retry").withIndex()) {
            val id = tasks[index].id
            val target = onNodeWithTag("task.$id.$action", true)
            target.performTouchInput { down(center) }
            runOnIdle {
                tasks = tasks.map { if (it.id == id) it.copy(id = "next-$id") else it }
                ops.tasksData = tasks
            }
            target.assertDoesNotExist()
            onNodeWithTag("task.next-$id.$action", true).performTouchInput { up() }
            waitForIdle()
            assertFalse("cancelTask" in ops.calls || "retryTask" in ops.calls)
        }
    }

    @Test fun cancelledTaskRequestReleasesBusyFlag() {
        val ops = FakeOpsGateway()
        val gate = CompletableDeferred<Unit>()
        ops.cancelGate = gate
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Tasks), ops) { _, _ ->
            val cancel = onNodeWithTag("task.dl-1.cancel", true)
            cancel.performClick()
            cancel.assertIsNotEnabled()
            gate.cancel()
            cancel.assertIsEnabled()
            ops.cancelGate = null
            cancel.performClick()
            waitForIdle()
            assertEquals("dl-1", ops.lastCancelledTaskId)
        }
    }

    @Test fun predictiveReturnActivatesLaunchAndInvalidatesOldSubmission() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 1f },
    ) {
        val ops = FakeOpsGateway()
        val nav = Nav(Place(Tab.OPS, sub = Sub.Launch))
        val state = AppState(listOf(testMachine()))
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) { CompositionLocalProvider(LocalOps provides ops) { App(state, nav) {} } }
            }
        }
        runOnIdle { nav.openStrata() }
        runOnIdle { nav.drag(.6f) }
        waitForIdle()
        assertTrue(nav.dragging)
        val before = nav.pageGeneration
        runOnIdle { nav.cancelDrag() }
        waitForIdle()
        assertEquals(before, nav.pageGeneration)
        runOnIdle { nav.drag(.6f) }
        onNodeWithTag("launch.fw.0", true).assertExists()
        runOnIdle { nav.back() }
        waitForIdle()
        assertEquals(before + 1, nav.pageGeneration)
        val delayed = CompletableDeferred<Reply<Wire.Item>>()
        ops.createSuspendHandler = { _, _, _ -> delayed.await() }
        onNodeWithTag("dock.submit", true).performClick()
        waitForIdle()
        assertNotNull(ops.lastCreatedConfig)
        runOnUiThread { nav.openStrata(); delayed.complete(Reply.Ok(sampleWireItem())) }
        waitForIdle()
        assertEquals(Sub.Models("strata"), nav.place.sub)
    }

    @Test fun gpuAndFrameworkSavesCannotDismissReopenedEditors() {
        for ((place, tag) in listOf(Place(Tab.GPU) to "gpu.0.note", Place(Tab.OPS, sub = Sub.Frameworks()) to "fw.dir.edit")) {
            val ops = FakeOpsGateway()
            val gate = CompletableDeferred<Unit>()
            ops.inlineGate = gate
            render(AppState(listOf(testMachine())), place, ops) { nav, _ ->
                fun open() {
                    if (place.tab == Tab.GPU) onRoot().performTouchInput { swipeUp(); swipeUp() }
                    onNodeWithTag(tag, true).performScrollTo().performClick()
                }
                open()
                onNodeWithText("保存").performScrollTo().performClick()
                onNodeWithText("取消").assertIsNotEnabled()
                onNodeWithText("保存").assertIsNotEnabled()
                runOnIdle { nav.back() }
                waitForIdle()
                assertFalse(nav.editing)
                open()
                waitForIdle()
                assertTrue(nav.editing)
                gate.complete(Unit)
                onNodeWithText("保存").assertIsEnabled()
                assertTrue(nav.editing)
            }
        }
    }

    @Test fun launchFoldsOnlyTheLastPickAndCancelsOnInterruptions() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 1f },
    ) {
        val ops = FakeOpsGateway()
        ops.modelsData = ModelScan((0..13).map { ModelWeight("/m$it", "m$it.gguf", "GGUF", "主权重", 4L shl 30) })
        val nav = Nav(Place(Tab.OPS, sub = Sub.Launch))
        var machine by mutableStateOf(testMachine())
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalOps provides ops, LocalDensity provides Density(3f)) {
                        Box(Modifier.requiredSize(360.dp, 760.dp)) { App(AppState(listOf(machine)), nav) {} }
                    }
                }
            }
        }
        fun tap(tag: String) = onNodeWithTag(tag, true).performSemanticsAction(SemanticsActions.OnClick)
        fun advance(ms: Int) = repeat((ms + 15) / 16) { mainClock.advanceTimeByFrame(); waitForIdle() }
        fun height() = onNode(hasTestTag("group.0") and hasAnyDescendant(hasTestTag("launch.fw.0")), true)
            .fetchSemanticsNode().size.height / 3f
        val option = "launch.model.option."
        val header = "launch.model.0"
        onNodeWithTag("$header.right", true).assertTextEquals("m0.gguf")
        val collapsed = height()
        tap(header)
        waitForIdle()
        mainClock.autoAdvance = false
        advance(450)
        val expanded = height()
        assertTrue(expanded > collapsed)
        tap(option + 1)
        advance(80)
        tap(option + 2)
        advance(96)
        onNodeWithTag(option + 2, true).assertIsSelected()
        onNodeWithTag(option + 1, true).assertIsNotSelected()
        assertEquals(expanded, height(), 1f)
        val frames = List(22) { advance(16); height() }
        assertSmooth("最后一次点选后收起", frames)
        assertTrue(frames[6] in (collapsed + 1)..(expanded - 1))
        assertEquals(collapsed, frames.last(), 1f)
        onNodeWithTag("$header.right", true).assertTextEquals("m2.gguf")
        tap(header)
        advance(320)
        tap(option + 3)
        advance(48)
        runOnUiThread { nav.scrolls.getValue(Page.OpsSub(Sub.Launch)).dispatchRawDelta(90f) }
        advance(420)
        onNodeWithTag(option + 3, true).assertIsSelected()
        tap(option + 4)
        advance(48)
        runOnUiThread { machine = machine.copy(staleSince = 1L) }
        advance(420)
        onNodeWithTag(option + 4, true).assertIsSelected()
        runOnUiThread { machine = testMachine() }
        advance(64)
        tap(option + 5)
        advance(48)
        tap("launch.fw.0")
        advance(420)
        onNodeWithTag("launch.fw.option.0", true).assertIsSelected()
        tap("launch.fw.option.0")
        advance(48)
        runOnUiThread { nav.drag(.3f) }
        advance(32)
        assertTrue(nav.dragging)
        runOnUiThread { nav.cancelDrag() }
        advance(460)
        onNodeWithTag("launch.fw.option.0", true).assertIsSelected()
    }

    @Test fun autostartRowsMoveRatherThanJumpAndCanReverse() {
        film(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Autostart)) {
            fun move(tag: String, count: Int): List<Float?> {
                val action = node(tag)!!.config[SemanticsActions.OnClick].action!!
                return frames({ action() }, count) { top("auto.coder") }
            }
            val up = move("auto.coder.up", 20)
            assertSmooth("上移", up)
            assertEquals(68f, up.first()!! - up.last()!!, 1f)
            val down = move("auto.coder.down", 20)
            assertSmooth("下移", down)
            assertEquals(up.first()!!, down.last()!!, 1f)
        }
    }

    @Test fun installUsesSelectedVersionPackageAndSourceInOneSubmitBar() {
        val ops = FakeOpsGateway()
        fun asset(id: Long) = FrameworkRelease.Asset(id, "包$id", 68L shl 20, 68L shl 20, "设备$id", false, "", true, "")
        ops.frameworkReleasesHandler = { fw, _ ->
            Reply.Ok(FrameworkReleases(fw, listOf(FrameworkRelease("v1", "v1", true, true),
                FrameworkRelease("v2", "v2", true, false, assets = listOf(asset(11), asset(12)))), false, 1L,
                listOf(FrameworkReleases.Index("official", "官方源"), FrameworkReleases.Index("mirror", "国内镜像"))))
        }
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Frameworks("install")), ops) { nav, _ ->
            onNodeWithTag("fw.rel.1", true).performClick()
            onNodeWithText("设备12").performScrollTo().performClick()
            onNodeWithText("国内镜像").performScrollTo().performClick()
            onNodeWithTag("dock.fit", true).assertTextEquals("llama.cpp v2")
            onNodeWithTag("dock.addr", true).assertTextEquals("68 MiB")
            onNodeWithTag("dock.submit", true).assert(hasAnyAncestor(hasTestTag("dock"))).performClick()
            waitForIdle()
            assertEquals(listOf("llama.cpp", "v2", 12L, "mirror"), ops.lastDownload)
            assertEquals(Sub.Tasks, nav.place.sub)
        }
    }

    @Test fun launchRevealsRepeatedPreviewAndSubmitFailures() {
        val ops = FakeOpsGateway()
        val tier = ops.recommendData.tiers.first().copy(args = List(12) { ArgEntry("--arg-$it", "value") })
        ops.recommendData = ops.recommendData.copy(tiers = listOf(tier))
        ops.previewReply = { Reply.Err(Failure.Timeout, "无法预览") }
        ops.createHandler = { _, _, _ -> Reply.Err(Failure.Timeout, "无法开启生产") }
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Launch), ops) { _, _ ->
            onNodeWithTag("launch.adv", true).performScrollTo().performClick()
            repeat(2) {
                onNodeWithTag("launch.preview", true).performScrollTo()
                onNodeWithTag("launch.fw.0", true).assertIsNotDisplayed()
                onNodeWithTag("launch.preview", true).performClick()
                onNodeWithText("无法预览").assertIsDisplayed()
            }
            onNodeWithTag("launch.preview", true).performScrollTo()
            onNodeWithTag("dock.submit", true).performClick()
            onNodeWithText("无法开启生产").assertIsDisplayed()
        }
    }

    @Test fun frameworkReadStaysPutButScanFailureIsRevealed() {
        val ops = FakeOpsGateway()
        val read = CompletableDeferred<Reply<FrameworkReleases>>()
        ops.frameworkReleasesHandler = { _, _ -> read.await() }
        ops.scanCandidates = List(10) { InstalledFramework("vllm", "/opt/$it", version = "$it") }
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Frameworks("install")), ops) { _, _ ->
            val scan = onNodeWithTag("fw.scan", true)
            scan.performScrollTo().performClick()
            onNodeWithTag("fw.register.9", true).performScrollTo()
            read.complete(Reply.Err(Failure.Timeout, "版本读取失败"))
            onNodeWithText("版本读取失败").assertExists().assertIsNotDisplayed()
            ops.scanError = Reply.Err(Failure.Timeout, "扫描失败")
            scan.performSemanticsAction(SemanticsActions.OnClick)
            onNodeWithText("扫描失败").assertIsDisplayed()
        }
    }

    @Test fun strataShowsEstimatesAndStillExplainsEngineDownload() {
        val ops = FakeOpsGateway()
        val catalog = sampleStrataCatalog(0)
        ops.strataData = catalog.copy(families = catalog.families.map { it.copy(engineReady = false, engineBytes = 2L shl 30) })
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Models("strata")), ops) { _, _ ->
            val hint = onNodeWithTag("strata.hint", true)
            hint.assertTextContains("适合 24 GiB 单卡与大内存混合推理", substring = true)
                .assertTextContains("需下载独立引擎包 2 GiB", substring = true)
            onNodeWithTag("strata.family.hy4", true).performScrollTo().performClick()
            hint.assertTextContains("官方主引擎直接加载 GGUF 规格", substring = true)
            onNodeWithTag("strata.spec.Hy4-Mini-Q4.desc.0", true).assertTextEquals("显存 9.4 GiB · 内存 4.2 GiB")
            onNodeWithTag("strata.spec.Hy4-Pro-Q4.desc.0", true).assertTextEquals("显存 21.0 GiB · 内存 22.5 GiB")
            onNodeWithTag("dock.addr", true).assertTextEquals("Hy4-Mini-Q4 · 显存 9.4 GiB")
        }
    }

    @Test fun forwardTracksModelIdsAndInvalidatesAdoption() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val ops = FakeOpsGateway()
        var machine by mutableStateOf(testMachine().copy(forward = ops.forwardData))
        val nav = Nav(Place(Tab.OPS, sub = Sub.Forward))
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) { CompositionLocalProvider(LocalOps provides ops) { App(AppState(listOf(machine)), nav) {} } }
            }
        }
        fun append(id: String) = runOnIdle {
            machine = machine.copy(instances = machine.instances.map { it.copy(modelIds = it.modelIds + id) })
        }
        onNodeWithTag("forward.adopt", true).performScrollTo().performClick()
        val ids = onNodeWithTag("field.1", true)
        val warning = onNodeWithText("模型标识刚在别处改过，请核对后再接过地址。")
        append("new")
        ids.assertTextContains("chat, new")
        warning.assertDoesNotExist()
        onNodeWithTag("forward.adopt.btn", true).performScrollTo().performClick()
        onNodeWithText("确认接过").assertExists()
        append("later")
        onNodeWithText("确认接过").assertDoesNotExist()
        warning.assertExists()
        onNodeWithText("重试").performClick()
        warning.assertDoesNotExist()
        ids.performScrollTo().performTextReplacement("edited")
        append("latest")
        ids.assertTextContains("edited")
        warning.assertExists()
        assertNull(ops.lastAdoptCall)
    }

    @Test fun autostartBusyAllowsAnotherSaveWithoutLosingDraft() {
        val ops = FakeOpsGateway()
        ops.autostartHandler = { Reply.Err(Failure.Http(409, "busy"), "正在处理其他操作") }
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Autostart), ops) { nav, _ ->
            onNodeWithTag("auto.coder.up", true).performClick()
            val save = onNodeWithTag("dock.save.0", true)
            save.performClick()
            onNodeWithText("正在处理其他操作").assertIsDisplayed()
            onNodeWithText("重新加载").assertDoesNotExist()
            assertTrue(nav.dirty)
            ops.autostartHandler = { Reply.Ok(emptyList()) }
            save.assertIsEnabled().performClick()
            waitForIdle()
            assertEquals(2, ops.calls.count { it == "setAutostartOrder" })
            assertEquals("coder", ops.lastAutostartItems!!.first().instance)
            assertFalse(nav.dirty)
        }
    }

    @Test fun registrationLocksOnlyItsPathAndUsesLatestScan() {
        val ops = FakeOpsGateway()
        val first = InstalledFramework("llama.cpp", "/a", version = "a")
        val second = first.copy(binaryPath = "/b", version = "b")
        ops.scanCandidates = listOf(first, second)
        val a = CompletableDeferred<Unit>()
        val b = CompletableDeferred<Unit>()
        ops.registerGates.putAll(mapOf("a" to a, "b" to b))
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Frameworks("install")), ops) { _, _ ->
            val scan = onNodeWithTag("fw.scan", true)
            scan.performScrollTo().performClick()
            val one = onNodeWithTag("fw.register.0", true)
            val two = onNodeWithTag("fw.register.1", true)
            val click = one.fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            runOnUiThread { click(); click() }
            one.assertIsNotEnabled()
            two.assertIsEnabled().performScrollTo().performClick()
            two.assertIsNotEnabled()
            assertEquals(2, ops.calls.count { it == "registerFramework" })
            ops.scanCandidates = listOf(second, first.copy(framework = "vllm", version = "c"), first.copy(version = "a2"))
            scan.performScrollTo().performClick()
            onNodeWithTag("fw.register.2", true).assertIsNotEnabled()
            a.complete(Unit)
            onNodeWithText("llama.cpp a2").assertDoesNotExist()
            b.complete(Unit)
            onNodeWithText("llama.cpp b").assertDoesNotExist()
            onNodeWithText("vllm c").assertExists()
            two.assertDoesNotExist()
        }
    }

    @Test fun completedTasksDoNotNavigateAfterLeaving() {
        for ((page, call) in listOf(Sub.Frameworks("install") to "downloadFramework", Sub.Models("strata") to "prepareStrata",
            Sub.Forward to "adoptForward", Sub.Takeover to "switchTakeover", Sub.Takeover to "restoreTakeover")) {
            val ops = FakeOpsGateway()
            val gate = CompletableDeferred<Unit>()
            ops.taskGate = gate
            ops.tasksData = listOf(BgTask("old", "takeover", "legacy", "done"))
            render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = page), ops) { nav, _ ->
                fun tap(tag: String) = onNodeWithTag(tag, true).performScrollTo().performClick()
                when (call) {
                    "adoptForward" -> {
                        tap("forward.adopt")
                        tap("forward.adopt.btn")
                        onNodeWithText("确认接过").performClick()
                    }
                    "switchTakeover" -> {
                        tap("takeover.preview.0")
                        tap("takeover.accept")
                        tap("takeover.switch")
                        onNodeWithText("确认切换").performClick()
                    }
                    "restoreTakeover" -> {
                        tap("takeover.restore.0")
                        onNodeWithText("确认恢复").performClick()
                    }
                    else -> onNodeWithTag("dock.submit", true).performClick()
                }
                waitForIdle()
                assertTrue(call, call in ops.calls)
                runOnUiThread { nav.back(); gate.complete(Unit) }
                waitForIdle()
                assertNull(call, nav.place.sub)
            }
        }
    }

    @Test fun disabledTierAndSpecUseMutedRadioMarks() {
        val ops = FakeOpsGateway()
        ops.recommendData = ops.recommendData.copy(tiers = ops.recommendData.tiers.map { it.copy(available = it.id != "multi") })
        val family = ops.strataData.families.single()
        ops.strataData = ops.strataData.copy(families = listOf(family.copy(models = family.models + StrataSpec("offline"))))
        for ((page, tag) in listOf(Sub.Launch to "tier.multi", Sub.Models("strata") to "strata.spec.offline")) {
            render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = page), ops) { _, _ ->
                val dot = Paint(onNodeWithTag("$tag.dot", true).fetchSemanticsNode())
                assertEquals(Colors.light.well, dot.fill)
                assertEquals(Colors.light.frame, dot.line)
            }
        }
    }

    @Test fun refreshAndUnregisterLockBeforeLaunching() {
        val ops = FakeOpsGateway()
        render(AppState(listOf(testMachine())), Place(Tab.OPS, sub = Sub.Frameworks("reg")), ops) { _, _ ->
            fun twice(button: SemanticsNodeInteraction, call: String) {
                val gate = CompletableDeferred<Unit>()
                ops.inlineGate = gate
                val click = button.fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
                runOnUiThread { click(); click() }
                waitForIdle()
                assertEquals(call, 1, ops.calls.count { it == call })
                gate.complete(Unit)
                waitForIdle()
            }
            twice(onNodeWithTag("fw.refresh.0", true), "refreshFramework")
            onNodeWithTag("fw.del.1", true).performScrollTo().performClick()
            twice(onNode(hasClickAction() and hasAnyDescendant(hasText("取消登记")) and hasAnyAncestor(isDialog()), true), "deleteFramework")
        }
    }
}
