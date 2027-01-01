package llmon.app.ui.ops

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import llmon.app.core.*
import llmon.app.net.Reply
import llmon.app.net.conflict
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.LocalOps
import llmon.app.ui.Sub
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.SubmitBar
import llmon.app.ui.frame.SubmitLock
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private fun suggestSlug(name: String): String =
    name.substringBeforeLast('.')
        .lowercase()
        .replace(Regex("[^a-z0-9]+"), "-")
        .trim('-')
        .take(24)
        .ifEmpty { "model" }

private data class LaunchArgRow(
    val key: Long,
    val entry: ArgEntry,
    val valuesDraft: List<String>? = entry.values,
    val valuesEdited: Boolean = false,
) {
    fun toArgEntry(): ArgEntry = if (valuesDraft != null && valuesEdited) {
        entry.copy(
            value = "",
            values = valuesDraft.map { it.trim() }.filter { it.isNotEmpty() },
        )
    } else entry
}

private data class ResourceConflictSnap(
    val conflict: ApiConflict,
    val config: InstanceConfig,
    val modelIds: List<String>,
)

@Composable
fun LaunchPage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val machine = state.machine
    val c = LocalColors.current

    if (machine == null) {
        PageColumn(Page.OpsSub(Sub.Launch)) { BackBar("返回管理", "开启生产") { nav.back() } }
        return
    }

    if (machine.scope != Scope.FULL) {
        PageColumn(Page.OpsSub(Sub.Launch)) {
            BackBar("返回管理", "开启生产") { nav.back() }
            PermGate(machine.id, "开启生产", "安排和启动新的生产实例需要完全权限。", send)
        }
        return
    }
    val scope = rememberCoroutineScope()

    var loading by remember(machine.id) { mutableStateOf(true) }
    var loadError by remember(machine.id) { mutableStateOf("") }
    var frameworks by remember(machine.id) { mutableStateOf<List<FrameworkVersion>>(emptyList()) }
    var models by remember(machine.id) { mutableStateOf<List<ModelWeight>>(emptyList()) }
    var modelWarnings by remember(machine.id) { mutableStateOf<List<String>>(emptyList()) }
    var strataPrepared by remember(machine.id) { mutableStateOf<List<StrataModel>>(emptyList()) }
    var strataLoading by remember(machine.id) { mutableStateOf(false) }

    var selectedFwId by remember(machine.id) { mutableStateOf("") }
    var selectedModelPath by remember(machine.id) { mutableStateOf("") }
    var modelQuery by remember(machine.id) { mutableStateOf("") }

    var recommend by remember(machine.id) { mutableStateOf<RecommendResult?>(null) }
    var recommendLoading by remember(machine.id) { mutableStateOf(false) }
    var recommendError by remember(machine.id) { mutableStateOf("") }
    var recommendTick by remember(machine.id) { mutableIntStateOf(0) }
    var selectedTierId by remember(machine.id) { mutableStateOf("") }

    var serviceName by remember(machine.id) { mutableStateOf("") }
    var nameEdited by remember(machine.id) { mutableStateOf(false) }
    var modelIdsText by remember(machine.id) { mutableStateOf("") }
    var modelIdsEdited by remember(machine.id) { mutableStateOf(false) }
    var portMode by remember(machine.id) { mutableStateOf("auto") }
    var listenHost by remember(machine.id) { mutableStateOf("127.0.0.1") }
    var listenPort by remember(machine.id) { mutableStateOf("18020") }
    var autostart by remember(machine.id) { mutableStateOf(false) }
    var argRows by remember(machine.id) { mutableStateOf<List<LaunchArgRow>>(emptyList()) }
    var nextArgKey by remember(machine.id) { mutableLongStateOf(1L) }
    var env by remember(machine.id) { mutableStateOf<List<EnvPair>>(emptyList()) }

    var open by remember(machine.id) { mutableStateOf("") }
    var settling by remember(machine.id) { mutableStateOf<Job?>(null) }
    var newFlag by remember(machine.id) { mutableStateOf("") }
    var newFlagVal by remember(machine.id) { mutableStateOf("") }
    var masked by remember(machine.id) { mutableStateOf(false) }
    var previewCmd by remember(machine.id) { mutableStateOf("") }
    var previewBusy by remember(machine.id) { mutableStateOf(false) }

    fun warningSnapshot() = listOf(machine.id, selectedFwId, selectedModelPath, argRows, newFlag, newFlagVal,
        env, recommend, selectedTierId)
    val warningKey = remember(machine.id, selectedFwId, selectedModelPath, argRows, newFlag, newFlagVal,
        env, recommend, selectedTierId) { Any() }
    var confirmedWarning by remember(machine.id) { mutableStateOf<List<Any?>?>(null) }
    val ignoreWarning = confirmedWarning == warningSnapshot()
    val lock = remember(machine.id) { SubmitLock() }
    val submitting = lock.busy
    var appliedRows by remember { mutableStateOf(argRows) }
    val manual = argRows != appliedRows || newFlag.isNotBlank() || newFlagVal.isNotBlank()
    var pendingTier by remember { mutableStateOf<RecommendTier?>(null) }
    var expired by remember { mutableStateOf(false) }
    val generation = nav.activation(Page.OpsSub(Sub.Launch))
    val changed = manual || nameEdited || modelIdsEdited || autostart || portMode != "auto"
    if (generation != null) DisposableEffect(changed) {
        nav.dirty = changed
        onDispose { nav.dirty = false }
    }
    var submitError by remember(machine.id) { mutableStateOf<PageError?>(null) }
    var resourceConflict by remember(warningKey) { mutableStateOf<ResourceConflictSnap?>(null) }

    val connected = machine.isConnected()

    fun toRows(list: List<ArgEntry>): List<LaunchArgRow> =
        list.map { LaunchArgRow(key = nextArgKey++, entry = it) }

    fun resetDerivedSelection() {
        recommend = null
        recommendError = ""
        selectedTierId = ""
        argRows = emptyList()
        appliedRows = argRows
        pendingTier = null
        env = emptyList()
        previewCmd = ""
        confirmedWarning = null
        resourceConflict = null
    }

    fun loadInitial() {
        scope.launch {
            loading = true
            try {
                loadError = ""
                val fwDeferred = async { ops.frameworks(machine.id) }
                val modelDeferred = async { ops.models(machine.id) }
                val fwRes = fwDeferred.await()
                val modelRes = modelDeferred.await()
                when (fwRes) {
                    is Reply.Ok -> {
                        frameworks = fwRes.value
                        if (selectedFwId.isEmpty() || fwRes.value.none { it.id == selectedFwId }) {
                            selectedFwId = fwRes.value.firstOrNull { it.state == "ready" }?.id
                                ?: fwRes.value.firstOrNull()?.id.orEmpty()
                        }
                    }
                    is Reply.Err -> loadError = replyErrorMessage(fwRes)
                }
                when (modelRes) {
                    is Reply.Ok -> {
                        models = modelRes.value.models.filterNot(::isCompanionWeight)
                        modelWarnings = modelRes.value.warnings
                    }
                    is Reply.Err -> if (loadError.isEmpty()) loadError = replyErrorMessage(modelRes)
                }
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(machine.id, connected) {
        if (connected) {
            loadInitial()
        } else if (!machine.loading && frameworks.isEmpty()) {
            loading = false
            loadError = "暂时连不上推理机器。"
        }
    }

    val selectedFw = frameworks.find { it.id == selectedFwId }
    val isStrata = selectedFw?.framework.equals("strata", ignoreCase = true)

    LaunchedEffect(machine.id, selectedFwId, isStrata, connected) {
        if (!connected) return@LaunchedEffect
        if (selectedFwId.isNotEmpty() && isStrata) {
            val targetFwId = selectedFwId
            strataLoading = true
            try {
                when (val res = ops.strataModels(machine.id, targetFwId)) {
                    is Reply.Ok -> {
                        if (selectedFwId == targetFwId) {
                            strataPrepared = res.value.prepared
                            if (selectedModelPath.isEmpty() || res.value.prepared.none { it.configPath == selectedModelPath }) {
                                val first = res.value.prepared.firstOrNull { !it.filesMissing && it.engineReady }
                                selectedModelPath = first?.configPath.orEmpty()
                                if (first != null && !nameEdited) {
                                    val slug = suggestSlug(first.name.ifEmpty { first.model })
                                    serviceName = slug
                                    if (!modelIdsEdited) modelIdsText = slug
                                }
                            }
                        }
                    }
                    is Reply.Err -> if (selectedFwId == targetFwId) loadError = replyErrorMessage(res)
                }
            } finally {
                if (selectedFwId == targetFwId) strataLoading = false
            }
        } else if (!isStrata && models.isNotEmpty()) {
            if (selectedModelPath.isEmpty() || models.none { it.path == selectedModelPath }) {
                val first = models.first()
                selectedModelPath = first.path
                if (!nameEdited) {
                    val slug = suggestSlug(first.name)
                    serviceName = slug
                    if (!modelIdsEdited) modelIdsText = slug
                }
            }
        }
    }

    fun applyTier(tier: RecommendTier) {
        selectedTierId = tier.id
        argRows = toRows(tier.args)
        appliedRows = argRows
        newFlag = ""
        newFlagVal = ""
        masked = false
        env = tier.env
        previewCmd = ""
        confirmedWarning = null
        resourceConflict = null
    }

    LaunchedEffect(machine.id, selectedFwId, selectedModelPath, connected, recommendTick) {
        if (!connected) {
            expired = true
            resourceConflict = null
            pendingTier = null
        }
        val fwId = selectedFwId
        val modelPath = selectedModelPath
        if (!connected || fwId.isEmpty() || modelPath.isEmpty()) {
            recommendLoading = false
            return@LaunchedEffect
        }
        recommendError = ""
        recommendLoading = true
        try {
            when (val res = ops.recommendModel(
                machine.id,
                InstanceConfig(frameworkVersionId = fwId, modelPath = modelPath),
            )) {
                is Reply.Ok -> {
                    if (selectedFwId == fwId && selectedModelPath == modelPath) {
                        recommend = res.value
                        expired = false
                        val picked = res.value.tiers.firstOrNull { it.available && it.id == selectedTierId }
                            ?: res.value.tiers.firstOrNull { it.available && it.fit }
                            ?: res.value.tiers.firstOrNull { it.available }
                        if (argRows == appliedRows && newFlag.isBlank() && newFlagVal.isBlank() && picked != null) applyTier(picked)
                        else if (picked?.id != selectedTierId) selectedTierId = ""
                    }
                }
                is Reply.Err -> {
                    if (selectedFwId == fwId && selectedModelPath == modelPath) {
                        recommendError = replyErrorMessage(res)
                    }
                }
            }
        } finally {
            if (selectedFwId == fwId && selectedModelPath == modelPath) {
                recommendLoading = false
            }
        }
    }

    fun buildConfig(): InstanceConfig {
        val host = if (portMode == "custom") listenHost.trim().ifEmpty { "127.0.0.1" } else "127.0.0.1"
        val port = if (portMode == "custom") listenPort.trim().toIntOrNull() ?: 0 else 0
        return InstanceConfig(
            name = serviceName.trim(),
            frameworkVersionId = selectedFwId,
            modelPath = selectedModelPath,
            listenHost = host,
            listenPort = port,
            args = argRows.map { it.toArgEntry() },
            env = env,
            autostart = autostart,
        )
    }

    fun submitSnapshot(cfg: InstanceConfig, parsedIds: List<String>, forceIgnoreWarning: Boolean) {
        if (!connected || generation != nav.pageGeneration) return
        lock.launch(scope) {
            submitError = null
            val res = ops.createInstance(
                machineId = machine.id,
                config = cfg,
                modelIds = parsedIds,
                ignoreResourceWarning = forceIgnoreWarning,
            )
            if (generation != nav.pageGeneration) return@launch
            when (res) {
                is Reply.Ok -> {
                    resourceConflict = null
                    val label = res.value.displayName.ifBlank { res.value.name }
                    send(Action.ShowSnack("已开启生产：$label"))
                    nav.openDetail(res.value.id, replace = true)
                }
                is Reply.Err -> {
                    val conflict = res.conflict()
                    if (conflict?.code == "resource_changed") {
                        resourceConflict = ResourceConflictSnap(conflict, cfg, parsedIds)
                    } else {
                        submitError = PageError(replyErrorMessage(res), reveal = true)
                    }
                }
            }
        }
    }

    fun submit() {
        val cfg = buildConfig()
        if (cfg.name.isEmpty()) {
            submitError = PageError("请填写服务名。", reveal = true)
            return
        }
        if (cfg.frameworkVersionId.isEmpty() || cfg.modelPath.isEmpty()) {
            submitError = PageError("请先选择框架版本和模型权重。", reveal = true)
            return
        }
        if (portMode == "custom" && cfg.listenPort !in 1..65535) {
            submitError = PageError("监听端口需在 1 到 65535 之间。", reveal = true)
            return
        }
        val currentNeedConfirm = recommend?.tiers?.find { it.id == selectedTierId }?.let { !it.fit } == true
        val currentConfirmed = confirmedWarning == warningSnapshot()
        if (currentNeedConfirm && !currentConfirmed) return
        val parsedIds = splitModelIds(modelIdsText)
        submitSnapshot(cfg, parsedIds, currentNeedConfirm && currentConfirmed)
    }

    val selectedTier = recommend?.tiers?.find { it.id == selectedTierId }
    val needConfirmFit = selectedTier != null && !selectedTier.fit
    val tierReady = recommend?.tiers.isNullOrEmpty() || selectedTier?.available == true || manual
    val canSubmit = connected && !expired && !submitting && !recommendLoading && tierReady &&
        selectedFwId.isNotEmpty() && selectedModelPath.isNotEmpty() && serviceName.isNotBlank() &&
        (!needConfirmFit || ignoreWarning)

    val addr = if (portMode == "custom") "$listenHost:$listenPort" else "自动分配地址"
    fun toggle(key: String) {
        if (lock.busy) return
        settling?.cancel()
        open = if (open == key) "" else key
    }
    fun settle() {
        settling?.cancel()
        val scroll = nav.scrolls[Page.OpsSub(Sub.Launch)] ?: return
        val start = scroll.value
        val row = open
        if (scope.speedScale == 0f) {
            open = ""
            return
        }
        settling = scope.launch {
            // 即使拖回原位或取消返回手势，也不再自动收起。
            val cancelled = withTimeoutOrNull((120 * speedScale).toLong()) {
                snapshotFlow {
                    scroll.isScrollInProgress || scroll.value != start || nav.dragging || nav.discard ||
                        nav.pageGeneration != generation || open != row
                }.first { it }
            }
            if (cancelled == null && row == open && generation == nav.pageGeneration) open = ""
        }
    }
    LaunchedEffect(connected, generation) {
        if (!connected || generation == null) settling?.cancel()
    }
    fun pickModel(path: String, name: String) {
        if (path != selectedModelPath) {
            selectedModelPath = path
            resetDerivedSelection()
            if (!nameEdited) {
                serviceName = suggestSlug(name)
                if (!modelIdsEdited) modelIdsText = serviceName
            }
        }
        settle()
    }
    val modelName = if (isStrata) strataPrepared.find { it.configPath == selectedModelPath }?.let { it.title.ifEmpty { it.name } }
        else models.find { it.path == selectedModelPath }?.name
    val pickModifier = if (!submitting) Modifier else Modifier.semantics { disabled() }
    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.OpsSub(Sub.Launch)) {
            BackBar("返回管理", "开启生产") { settling?.cancel(); nav.back() }
            Spacer(Modifier.height(8.dp))
            if (loading && frameworks.isEmpty()) {
                BusyNote("正在读取框架版本与模型权重…")
                return@PageColumn
            }
            if (!connected || expired) ErrorBar("推荐配置与估算已过期。手工参数已保留。")
            ErrorBar(loadError, onRetry = ::loadInitial)
            ErrorBar(submitError)
            if (frameworks.isEmpty()) {
                Note(Tone.WARN, "还没有已登记的框架版本，请先安装一个。", actions = {
                    Pill("去安装框架版本", main = true, onClick = { nav.openSub(Sub.Frameworks("install")) })
                })
                return@PageColumn
            }
            Group(tag = "group.0") {
                MoreRow("框架版本", open == "fw", { toggle("fw") }, selectedFw?.let { "${it.framework} ${it.version}" } ?: "请选择",
                    "launch.fw.0", pickModifier) {
                    GroupRows {
                        frameworks.forEachIndexed { idx, fw ->
                            RadioRow("${fw.framework} ${fw.version}".trim(), fw.id == selectedFwId, {
                                if (selectedFwId != fw.id) {
                                    selectedFwId = fw.id
                                    selectedModelPath = ""
                                    resetDerivedSelection()
                                }
                                settle()
                            }, "launch.fw.option.$idx", !submitting,
                                subtitle = fw.problem.ifEmpty { fw.binaryPath.ifEmpty { fw.installRoot } },
                                badge = if (fw.state == "ready") "就绪" to StaticTone.GOOD else fw.state to StaticTone.WARN)
                        }
                    }
                }
                MoreRow(if (isStrata) "模型配置" else "模型权重", open == "model", { toggle("model") },
                    modelName ?: "没有可用的", "launch.model.0", pickModifier) {
                    Column {
                        if (isStrata) {
                            if (strataLoading) BusyNote("正在读取已准备的 Strata 模型配置…")
                            else if (strataPrepared.isEmpty()) Note(Tone.WARN, "当前 Strata 框架下还没有已准备好的模型配置。")
                            else GroupRows {
                                strataPrepared.forEachIndexed { idx, sm ->
                                    RadioRow(sm.title.ifEmpty { sm.name }, sm.configPath == selectedModelPath,
                                        { pickModel(sm.configPath, sm.name.ifEmpty { sm.model }) }, "launch.model.option.$idx",
                                        !submitting && !sm.filesMissing && sm.engineReady, subtitle = sm.configPath,
                                        badge = when {
                                            sm.filesMissing -> "文件缺失" to StaticTone.BAD
                                            !sm.engineReady -> "缺少引擎" to StaticTone.WARN
                                            else -> "已就绪" to StaticTone.GOOD
                                        })
                                }
                            }
                        } else {
                            if (models.size > 12) Box(Modifier.padding(16.dp, 10.dp)) {
                                WeightSearch(modelQuery, "查找模型权重") { modelQuery = it }
                            }
                            val shown = models.filter { models.size <= 12 || it.name.contains(modelQuery, true) }
                            if (shown.isEmpty()) BasicText("没有找到可用的主模型权重。", Modifier.padding(16.dp), style = type(color = c.soft))
                            Rows(shown, key = { it.path }) { idx, w ->
                                RadioRow(w.name.wrappable(), w.path == selectedModelPath, { pickModel(w.path, w.name) },
                                    "launch.model.option.$idx", !submitting,
                                    modifier = if (idx > 0) Modifier.edgeLine(c.line) else Modifier,
                                    subtitle = "${w.format} · ${w.role.ifEmpty { "主权重" }} · ${Words.gib(w.sizeBytes)}")
                            }
                        }
                        Pill(if (isStrata) "准备新模型" else "查看模型目录", modifier = Modifier.padding(16.dp, 6.dp),
                            onClick = { if (isStrata) nav.openStrata() else nav.openSub(Sub.Models("weights")) })
                    }
                }
            }
            if (!isStrata) modelWarnings.forEach { Note(Tone.WARN, it) }
            if (selectedFwId.isNotEmpty() && selectedModelPath.isNotEmpty()) {
                SectionHead("推荐配置", modifier = Modifier.padding(top = GroupGap), tag = "cap.0")
                if (recommendLoading && recommend == null) BusyNote("正在计算推荐配置…")
                else if (recommendError.isNotEmpty()) ErrorBar(recommendError, onRetry = { recommendTick++ })
                else {
                    val rec = recommend
                    if (rec != null && !rec.eligible && rec.ineligibleReason.isNotEmpty()) Note(Tone.WARN, rec.ineligibleReason)
                    Group(tag = "group.1") {
                        rec?.tiers?.forEach { tier -> key(tier.id) {
                            val picked = tier.id == selectedTierId
                            val tag = "tier.${tier.id}"
                            val enabled = connected && tier.available && !submitting
                            val detail = lineType(13, 20, color = if (enabled) c.soft else c.muted)
                            OptionBody(tag, tier.label, tier.badge(), picked, enabled, {
                                if (!picked) {
                                    if (manual) pendingTier = tier else applyTier(tier)
                                }
                            }, tier = true) {
                                BasicText(tier.summary(), Modifier.k("$tag.meta.0"), style = detail)
                                if (!tier.available && tier.unavailableReason.isNotEmpty()) BasicText(tier.unavailableReason, style = detail)
                                Fold(picked) {
                                    Column {
                                        BasicText("显存 ${Words.gib(tier.usage.vramTotalBytes)} · 内存 ${Words.gib(tier.usage.ramTotalBytes)}",
                                            Modifier.k("$tag.meta.1"), style = detail)
                                        if (tier.confidence.isNotBlank()) BasicText(tier.confidence, Modifier.k("$tag.basis"), style = detail)
                                    }
                                }
                            }
                        } }
                    }
                    selectedTier?.eviction?.let { ev ->
                        Note(
                            Tone.WARN,
                            buildString {
                                append(ev.summary)
                                if (ev.instances.isNotEmpty()) {
                                    append("\n可腾出：")
                                    append(ev.instances.joinToString("、") {
                                        "${it.name}（${Words.gib(it.reclaimVramBytes)}）"
                                    })
                                }
                            },
                            Modifier.padding(top = 6.dp),
                        )
                    }
                    selectedTier?.warnings?.forEach { w ->
                        BasicText(w, Modifier.padding(top = 4.dp), style = type(12, 450, c.warnFg))
                    }
                }
            }

            if (needConfirmFit) {
                Note(Tone.WARN, "显存不足，开启生产可能失败。")
                CheckRow("仍要尝试开启", ignoreWarning, {
                    val snapNow = warningSnapshot()
                    confirmedWarning = if (confirmedWarning == snapNow) null else snapNow
                    resourceConflict = null
                }, "launch.ignore_warning", !submitting && connected)
            }
            Group(Modifier.padding(top = GroupGap), tag = "group.2") {
                MoreRow("名称、地址与自启", open == "name", { toggle("name") }, tag = "launch.name",
                    subtitle = "${serviceName.ifBlank { "未命名" }} · $addr · ${if (autostart) "开机自启" else "手动启动"}") {
                    Column(Modifier.padding(16.dp, 14.dp)) {
                        MonoField(
                            label = "服务名，创建后不能改",
                            value = serviceName,
                            onChange = {
                                serviceName = it
                                nameEdited = true
                                if (!modelIdsEdited) modelIdsText = it
                                previewCmd = ""
                                resourceConflict = null
                            },
                            placeholder = "chatbot",
                            enabled = !submitting,
                            modifier = Modifier.k("launch.service"),
                        )
                        Spacer(Modifier.height(12.dp))
                        BasicText("直连地址", style = lineType(13, 18, color = c.soft))
                        FlowRow(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Choice("自动分配", portMode == "auto", { portMode = "auto"; previewCmd = ""; resourceConflict = null }, enabled = !submitting)
                            Choice("指定地址", portMode == "custom", { portMode = "custom"; previewCmd = ""; resourceConflict = null }, enabled = !submitting)
                        }
                        Fold(open = portMode == "custom") {
                            Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                MonoField(
                                    label = "监听地址",
                                    value = listenHost,
                                    onChange = { listenHost = it; previewCmd = ""; resourceConflict = null },
                                    placeholder = "100.64.0.10",
                                    enabled = !submitting,
                                    modifier = Modifier.weight(1.6f).k("launch.host"),
                                )
                                MonoField(
                                    label = "监听端口",
                                    value = listenPort,
                                    onChange = { listenPort = it; previewCmd = ""; resourceConflict = null },
                                    placeholder = "18020",
                                    numeric = true,
                                    enabled = !submitting,
                                    modifier = Modifier.weight(1f).k("launch.port"),
                                )
                            }
                        }
                        Spacer(Modifier.height(12.dp))
                        MonoField(
                            label = "模型标识，多个用逗号隔开，留空就只能直连",
                            value = modelIdsText,
                            onChange = {
                                modelIdsText = it
                                modelIdsEdited = true
                                resourceConflict = null
                            },
                            placeholder = serviceName.ifEmpty { "chatbot" },
                            enabled = !submitting,
                            modifier = Modifier.k("launch.model_ids"),
                        )
                        SwitchRow("开机自启", autostart, { autostart = !autostart; previewCmd = ""; resourceConflict = null },
                            tag = "launch.autostart", enabled = !submitting)
                    }
                }
                MoreRow("参数与启动命令", open == "args", { toggle("args") }, tag = "launch.adv",
                    subtitle = if (manual) "手工参数 ${argRows.size} 项" else selectedTier?.summary() ?: "${argRows.size} 项参数") {
                    Column(Modifier.fillMaxWidth().padding(16.dp, 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Pill("刷新推荐", onClick = { recommendTick++ }, enabled = connected && !recommendLoading && !submitting)
                        Rows(argRows, key = { it.key }) { idx, row ->
                            Column(Modifier.fillMaxWidth().padding(top = if (idx > 0) 8.dp else 0.dp)) {
                                val isSecret = isSensitiveArgName(row.entry.flag)
                                if (row.valuesDraft != null) {
                                    Column(
                                        Modifier.fillMaxWidth().k("launch.arg.$idx"),
                                        verticalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Row(
                                            Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            BasicText(
                                                row.entry.flag.wrappable(),
                                                Modifier.weight(1f),
                                                style = type(12, 500, c.ink).copy(fontFamily = FontFamily.Monospace),
                                            )
                                            IconBtn(
                                                glyph = Glyph.CROSS,
                                                label = "删除 ${row.entry.flag}",
                                                enabled = !submitting,
                                                onClick = {
                                                    argRows = argRows.filterNot { it.key == row.key }
                                                    previewCmd = ""
                                                    resourceConflict = null
                                                },
                                                modifier = Modifier.k("launch.arg.$idx.del"),
                                            )
                                        }
                                        row.valuesDraft.forEachIndexed { valIdx, itemVal ->
                                            Row(
                                                Modifier.fillMaxWidth().padding(start = 12.dp),
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                MonoField(
                                                    label = "",
                                                    value = itemVal,
                                                    onChange = { nextVal ->
                                                        argRows = argRows.map { item ->
                                                            if (item.key != row.key) item
                                                            else {
                                                                val nextVals = item.valuesDraft.orEmpty().mapIndexed { i, old ->
                                                                    if (i == valIdx) nextVal else old
                                                                }
                                                                item.copy(
                                                                    valuesDraft = nextVals,
                                                                    valuesEdited = nextVals != item.entry.values,
                                                                )
                                                            }
                                                        }
                                                        previewCmd = ""
                                                        resourceConflict = null
                                                    },
                                                    placeholder = "值 ${valIdx + 1}",
                                                    secret = isSecret,
                                                    enabled = !submitting,
                                                    modifier = Modifier.weight(1f).k("launch.arg.$idx.val.$valIdx"),
                                                )
                                                IconBtn(
                                                    glyph = Glyph.CROSS,
                                                    label = "删除 ${row.entry.flag} 第 ${valIdx + 1} 项",
                                                    enabled = !submitting,
                                                    onClick = {
                                                        argRows = argRows.map { item ->
                                                            if (item.key != row.key) item
                                                            else {
                                                                val nextVals = item.valuesDraft.orEmpty().filterIndexed { i, _ -> i != valIdx }
                                                                item.copy(
                                                                    valuesDraft = nextVals,
                                                                    valuesEdited = nextVals != item.entry.values,
                                                                )
                                                            }
                                                        }
                                                        previewCmd = ""
                                                        resourceConflict = null
                                                    },
                                                    modifier = Modifier.k("launch.arg.$idx.val.$valIdx.del"),
                                                )
                                            }
                                        }
                                        Row(
                                            Modifier.fillMaxWidth().padding(start = 12.dp),
                                            horizontalArrangement = Arrangement.Start,
                                        ) {
                                            Pill(
                                                "+ 值",
                                                enabled = !submitting,
                                                onClick = {
                                                    argRows = argRows.map { item ->
                                                        if (item.key != row.key) item
                                                        else {
                                                            val nextVals = item.valuesDraft.orEmpty() + ""
                                                            item.copy(
                                                                valuesDraft = nextVals,
                                                                valuesEdited = nextVals != item.entry.values,
                                                            )
                                                        }
                                                    }
                                                    previewCmd = ""
                                                    resourceConflict = null
                                                },
                                                modifier = Modifier.k("launch.arg.$idx.add_val"),
                                            )
                                        }
                                    }
                                } else {
                                    Row(
                                        Modifier.fillMaxWidth().k("launch.arg.$idx"),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        BasicText(
                                            row.entry.flag,
                                            Modifier.widthIn(min = 84.dp, max = 140.dp),
                                            style = type(12, 500, c.ink).copy(fontFamily = FontFamily.Monospace),
                                        )
                                        MonoField(
                                            label = "",
                                            value = row.entry.value,
                                            onChange = { v ->
                                                argRows = argRows.map { item ->
                                                    if (item.key != row.key) item
                                                    else item.copy(entry = item.entry.copy(value = v))
                                                }
                                                previewCmd = ""
                                                resourceConflict = null
                                            },
                                            placeholder = "开关可留空",
                                            secret = isSecret,
                                            enabled = !submitting,
                                            modifier = Modifier.weight(1f).k("launch.arg.$idx.input"),
                                        )
                                        IconBtn(
                                            glyph = Glyph.CROSS,
                                            label = "删除 ${row.entry.flag}",
                                            enabled = !submitting,
                                            onClick = {
                                                argRows = argRows.filterNot { it.key == row.key }
                                                previewCmd = ""
                                                resourceConflict = null
                                            },
                                            modifier = Modifier.k("launch.arg.$idx.del"),
                                        )
                                    }
                                }
                            }
                        }
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            MonoField(
                                "",
                                newFlag,
                                {
                                    newFlag = it
                                    if (newFlagVal.isNotEmpty() && isSensitiveArgName(it)) masked = true
                                },
                                placeholder = "--ctx-size",
                                enabled = !submitting,
                                modifier = Modifier.weight(1f).k("launch.arg.new_flag"),
                            )
                            MonoField(
                                "",
                                newFlagVal,
                                {
                                    newFlagVal = it
                                    masked = it.isNotEmpty() && (masked || isSensitiveArgName(newFlag))
                                },
                                placeholder = "值",
                                secret = masked || isSensitiveArgName(newFlag),
                                enabled = !submitting,
                                modifier = Modifier.weight(1f).k("launch.arg.new_val"),
                            )
                            Pill(
                                "添加",
                                enabled = !submitting,
                                onClick = {
                                    val f = newFlag.trim()
                                    if (f.isNotEmpty()) {
                                        argRows = argRows + LaunchArgRow(key = nextArgKey++, entry = ArgEntry(f, newFlagVal.trim()))
                                        newFlag = ""
                                        newFlagVal = ""
                                        masked = false
                                        previewCmd = ""
                                        resourceConflict = null
                                    }
                                },
                                modifier = Modifier.k("launch.arg.add"),
                            )
                        }
                        Pill(
                            "预览启动命令", busy = previewBusy,
                            enabled = connected && !previewBusy && selectedFwId.isNotEmpty() && selectedModelPath.isNotEmpty(),
                            onClick = {
                                scope.launch {
                                    previewBusy = true
                                    try {
                                        when (val res = ops.previewInstance(machine.id, buildConfig())) {
                                            is Reply.Ok -> previewCmd = res.value
                                            is Reply.Err -> submitError = PageError(replyErrorMessage(res), reveal = true)
                                        }
                                    } finally {
                                        previewBusy = false
                                    }
                                }
                            },
                            modifier = Modifier.k("launch.preview"),
                        )
                        if (previewCmd.isNotEmpty()) {
                            CmdPreviewBox(previewCmd, Modifier.k("launch.cmd"))
                        }
                    }
                }
            }
            val estimate = when {
                expired || !connected -> "推荐与估算已过期"
                manual -> "已修改手工参数，估算仅供参考"
                selectedTier == null -> "先选模型权重"
                else -> "${Words.gib(selectedTier.usage.vramTotalBytes)} · ${selectedTier.badge().first}"
            }
            val ink = when (selectedTier?.badge()?.second) {
                StaticTone.GOOD -> c.goodFg
                StaticTone.WARN -> c.warnFg
                StaticTone.BAD -> c.badFg
                else -> c.ink
            }
            SubmitBar(estimate, addr, "开启生产", ::submit, enabled = canSubmit, busy = submitting,
                color = if (manual || expired || !connected) c.ink else ink)
        }

        SureSheet(open = pendingTier != null, label = "覆盖手工参数", title = "用推荐配置覆盖手工参数？",
            confirmLabel = "覆盖参数", onDismiss = { pendingTier = null }, onConfirm = {
                pendingTier?.let(::applyTier)
                pendingTier = null
            })
        val snap = resourceConflict
        val conflict = snap?.conflict
        SureSheet(
            open = snap != null,
            immediate = snap != null,
            label = "显存余量变化",
            title = "推理机器可用显存已变化，仍要继续开启？",
            text = buildString {
                if (conflict != null) {
                    if (conflict.reason.isNotEmpty()) append(conflict.reason).append("\n")
                    else if (conflict.message.isNotEmpty()) append(conflict.message).append("\n")
                    val prev = conflict.previousFreeVramBytes?.let(Words::gib)
                    val cur = conflict.currentFreeVramBytes?.let(Words::gib)
                    if (cur != null) {
                        append(if (prev != null) "可用显存：$prev → $cur" else "最新可用显存：$cur")
                    }
                }
            },
            confirmLabel = "仍要开启",
            onDismiss = { resourceConflict = null },
            onConfirm = {
                val frozen = snap ?: return@SureSheet
                resourceConflict = null
                submitSnapshot(frozen.config, frozen.modelIds, forceIgnoreWarning = true)
            },
        )
    }
}

private fun RecommendTier.summary(): String {
    val ctx = if (contextLength >= 1024) "${contextLength / 1024}K" else "$contextLength"
    return "上下文 $ctx · 并发 $concurrency"
}

private fun RecommendTier.badge() = when {
    !available -> "不可用" to StaticTone.NEUTRAL
    !fit -> "显存不足" to StaticTone.BAD
    "显存较紧" in warnings -> "显存较紧" to StaticTone.WARN
    else -> "放得下" to StaticTone.GOOD
}
