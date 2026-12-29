package llmon.app.ui.ops

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import llmon.app.core.*
import llmon.app.net.Reply
import llmon.app.net.conflict
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.LocalOps
import llmon.app.ui.Sub
import llmon.app.ui.frame.DockForm
import llmon.app.ui.frame.DockFormSlot
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.SubmitLock
import llmon.app.ui.frame.TURN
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
        PageColumn(Page.OpsSub(Sub.Launch)) { BackBar("返回") { nav.back() } }
        return
    }

    if (machine.scope != Scope.FULL) {
        PageColumn(Page.OpsSub(Sub.Launch)) {
            BackBar("返回") { nav.back() }
            BasicText("开启生产", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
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

    var advOpen by remember(machine.id) { mutableStateOf(false) }
    var newFlag by remember(machine.id) { mutableStateOf("") }
    var newFlagVal by remember(machine.id) { mutableStateOf("") }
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
    var submitError by remember(machine.id) { mutableStateOf("") }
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
            submitError = ""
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
                        submitError = replyErrorMessage(res)
                    }
                }
            }
        }
    }

    fun submit(forceIgnoreWarning: Boolean) {
        val cfg = buildConfig()
        if (cfg.name.isEmpty()) {
            submitError = "请填写服务名。"
            return
        }
        if (cfg.frameworkVersionId.isEmpty() || cfg.modelPath.isEmpty()) {
            submitError = "请先选择框架版本和模型权重。"
            return
        }
        if (portMode == "custom" && cfg.listenPort !in 1..65535) {
            submitError = "监听端口需在 1 到 65535 之间。"
            return
        }
        val currentNeedConfirm = recommend?.tiers?.find { it.id == selectedTierId }?.let { !it.fit } == true
        val currentConfirmed = confirmedWarning == warningSnapshot()
        if (currentNeedConfirm && !currentConfirmed && !forceIgnoreWarning) return
        val parsedIds = splitModelIds(modelIdsText)
        submitSnapshot(cfg, parsedIds, if (forceIgnoreWarning) true else currentNeedConfirm && currentConfirmed)
    }

    val selectedTier = recommend?.tiers?.find { it.id == selectedTierId }
    val needConfirmFit = selectedTier != null && !selectedTier.fit
    val tierReady = recommend?.tiers.isNullOrEmpty() || selectedTier?.available == true || manual
    val canSubmit = connected && !expired && !submitting && !recommendLoading && tierReady &&
        selectedFwId.isNotEmpty() && selectedModelPath.isNotEmpty() && serviceName.isNotBlank() &&
        (!needConfirmFit || ignoreWarning)

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.OpsSub(Sub.Launch)) {
            BackBar("返回") { nav.back() }
            BasicText("开启生产", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            BasicText(
                "在 ${machine.name} 上安排一个新的生产实例",
                Modifier.padding(top = 4.dp),
                style = type(13, 450, c.soft),
            )

            if (loading && frameworks.isEmpty()) {
                BusyNote("正在读取框架版本与模型权重…")
                return@PageColumn
            }
            if (!connected || expired) ErrorBar("推荐配置与估算已过期。手工参数已保留。")
            ErrorBar(loadError, onRetry = ::loadInitial)

            if (frameworks.isEmpty()) {
                Note(
                    Tone.WARN,
                    "这台推理机器还没有已登记的框架版本，请先安装或登记框架。",
                    Modifier.padding(top = 12.dp),
                    actions = {
                        Pill("去安装框架版本", main = true, onClick = { nav.openSub(Sub.Frameworks("install")) })
                    },
                )
                return@PageColumn
            }

            SectionCap("1. 选择框架版本")
            frameworks.forEachIndexed { idx, fw ->
                RadioRow(
                    title = "${fw.framework} ${fw.version}".trim(),
                    subtitle = fw.problem.ifEmpty { fw.binaryPath.ifEmpty { fw.installRoot } },
                    badge = if (fw.state == "ready") "就绪" to StaticTone.GOOD else fw.state to StaticTone.WARN,
                    selected = fw.id == selectedFwId,
                    enabled = !submitting,
                    topDivider = idx > 0,
                    modifier = Modifier.k("launch.fw.$idx"),
                    onClick = {
                        if (selectedFwId != fw.id) {
                            selectedFwId = fw.id
                            selectedModelPath = ""
                            resetDerivedSelection()
                        }
                    },
                )
            }

            SectionCap(
                if (isStrata) "2. 选择已准备的 Strata 模型配置" else "2. 选择模型权重",
                action = if (isStrata) {
                    { Pill("准备 Strata 模型", onClick = { nav.openStrata() }) }
                } else null,
            )
            if (isStrata) {
                if (strataLoading) {
                    BusyNote("正在读取已准备的 Strata 模型配置…")
                } else if (strataPrepared.isEmpty()) {
                    Note(
                        Tone.WARN,
                        "当前 Strata 框架下还没有已准备好的模型配置。",
                        actions = {
                            Pill("去准备 Strata 模型", main = true, onClick = { nav.openStrata() })
                        },
                    )
                } else {
                    strataPrepared.forEachIndexed { idx, sm ->
                        RadioRow(
                            title = sm.title.ifEmpty { sm.name },
                            subtitle = sm.configPath,
                            badge = when {
                                sm.filesMissing -> "文件缺失" to StaticTone.BAD
                                !sm.engineReady -> "缺少引擎" to StaticTone.WARN
                                else -> "已就绪" to StaticTone.GOOD
                            },
                            selected = sm.configPath == selectedModelPath,
                            enabled = !submitting && !sm.filesMissing && sm.engineReady,
                            topDivider = idx > 0,
                            modifier = Modifier.k("launch.model.$idx"),
                            onClick = {
                                resourceConflict = null
                                if (selectedModelPath != sm.configPath) {
                                    selectedModelPath = sm.configPath
                                    resetDerivedSelection()
                                }
                                if (!nameEdited) {
                                    val slug = suggestSlug(sm.name.ifEmpty { sm.model })
                                    serviceName = slug
                                    if (!modelIdsEdited) modelIdsText = slug
                                }
                            },
                        )
                    }
                }
            } else {
                Fold(models.size > 12) {
                    MonoField(
                        label = "",
                        value = modelQuery,
                        onChange = { modelQuery = it },
                        placeholder = "搜索模型权重名称",
                        mono = false,
                        modifier = Modifier.padding(bottom = 8.dp),
                    )
                }
                val shownModels = models.filter {
                    models.size <= 12 || modelQuery.isBlank() || it.name.contains(modelQuery, ignoreCase = true)
                }
                if (shownModels.isEmpty()) {
                    Note(
                        Tone.WARN,
                        "没有找到可用的主模型权重。",
                        actions = {
                            Pill("查看模型目录", onClick = { nav.openSub(Sub.Models("weights")) })
                        },
                    )
                } else {
                    Rows(shownModels, key = { it.path }) { idx, w ->
                        RadioRow(
                            title = w.name,
                            subtitle = "${w.format} · ${w.role.ifEmpty { "主权重" }} · ${Words.gib(w.sizeBytes)}",
                            selected = w.path == selectedModelPath,
                            enabled = !submitting,
                            topDivider = idx > 0,
                            modifier = Modifier.k("launch.model.$idx"),
                            onClick = {
                                resourceConflict = null
                                if (selectedModelPath != w.path) {
                                    selectedModelPath = w.path
                                    resetDerivedSelection()
                                }
                                if (!nameEdited) {
                                    val slug = suggestSlug(w.name)
                                    serviceName = slug
                                    if (!modelIdsEdited) modelIdsText = slug
                                }
                            },
                        )
                    }
                }
                modelWarnings.forEach { warn ->
                    BasicText(warn, Modifier.padding(top = 6.dp), style = type(12, 450, c.warnFg))
                }
            }

            if (selectedFwId.isNotEmpty() && selectedModelPath.isNotEmpty()) {
                SectionCap(
                    "3. 推荐配置档位",
                    action = { Pill("刷新推荐", onClick = { recommendTick++ }, enabled = connected && !recommendLoading && !submitting) },
                )
                if (recommendLoading && recommend == null) {
                    BusyNote("正在计算推荐配置…")
                } else if (recommendError.isNotEmpty()) {
                    ErrorBar(recommendError, onRetry = { recommendTick++ })
                } else {
                    val rec = recommend
                    if (rec != null && !rec.eligible && rec.ineligibleReason.isNotEmpty()) {
                        Note(Tone.WARN, rec.ineligibleReason)
                    }
                    TierList(selectedTierId) { mark ->
                        rec?.tiers?.forEach { tier ->
                            val picked = tier.id == selectedTierId
                            val badgeText = when {
                                !tier.available -> "不可用"
                                tier.fit -> "放得下"
                                else -> "显存不足"
                            }
                            val badgeTone = when {
                                !tier.available -> StaticTone.NEUTRAL
                                tier.fit -> StaticTone.GOOD
                                else -> StaticTone.WARN
                            }
                            val enabled = connected && tier.available && !submitting
                            val press = rememberPressProgress(enabled, survivesClick = !manual || picked, targetKey = tier.id)
                            val base = if (picked) srgbMixOver(c.surface, c.selectedBg, c.selectedBg.alpha) else c.surface
                            val fill = srgbLerp(base, srgbMixOver(c.surface, c.wash, c.wash.alpha), press.value)
                            val edge = if (picked) c.accent else srgbLerp(c.controlLine, c.controlHover, press.value)
                            val shape = RoundedCornerShape(10.dp)
                            Row(Modifier.fillMaxWidth().padding(vertical = 4.dp).heightIn(min = 88.dp)
                                .then(if (picked) mark else Modifier).clip(shape)
                                .background(if (enabled) fill else c.well)
                                .border(1.dp, if (enabled) edge else c.frame, shape)
                                .semantics { selected = picked }
                                .pressFeedback(press, Role.RadioButton) {
                                    if (!picked) {
                                        if (manual) pendingTier = tier else applyTier(tier)
                                    }
                                }.padding(12.dp).k("tier.${tier.id}"),
                                horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
                            ) {
                                RadioMark(picked, enabled)
                                if (LocalDensity.current.fontScale <= 1.15f) TierGlyph(tier.concurrency)
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Row(
                                        Modifier.fillMaxWidth(),
                                        Arrangement.SpaceBetween,
                                        Alignment.CenterVertically,
                                    ) {
                                        BasicText(tier.label, Modifier.weight(1f), style = type(14, 600, if (enabled) c.ink else c.soft))
                                        StaticBadge(badgeText, badgeTone)
                                    }
                                    FlowRow(
                                        maxItemsInEachRow = 2,
                                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        val ctxText = if (tier.contextLength >= 1024) "${tier.contextLength / 1024}K" else "${tier.contextLength}"
                                        BasicText("上下文 $ctxText", style = type(12, 450, c.soft))
                                        BasicText("并发 ${tier.concurrency}", style = type(12, 450, c.soft))
                                        BasicText("显存 ${Words.gib(tier.usage.vramTotalBytes)}", style = type(12, 450, c.soft))
                                        BasicText("内存 ${Words.gib(tier.usage.ramTotalBytes)}", style = type(12, 450, c.soft))
                                    }
                                    if (!tier.available && tier.unavailableReason.isNotEmpty()) {
                                        BasicText(tier.unavailableReason, style = type(12, 450, c.soft))
                                    }
                                }
                            }
                        }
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

            SectionCap("4. 服务名、标识与直连端口")
            MonoField(
                label = "服务名（创建后不可改）",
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
                modifier = Modifier.k("launch.name"),
            )
            Spacer(Modifier.height(12.dp))
            MonoField(
                label = "模型标识（多个用逗号隔开，留空则仅直连）",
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
            Spacer(Modifier.height(12.dp))
            BasicText("直连端口", style = type(13, 500, c.soft))
            FlowRow(
                Modifier.padding(top = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Chip("自动分配（127.0.0.1）", portMode == "auto", { portMode = "auto"; previewCmd = ""; resourceConflict = null }, enabled = !submitting)
                Chip("自定义监听地址与端口", portMode == "custom", { portMode = "custom"; previewCmd = ""; resourceConflict = null }, enabled = !submitting)
            }
            Fold(open = portMode == "custom") {
                Column(Modifier.padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    MonoField(
                        label = "监听地址",
                        value = listenHost,
                        onChange = { listenHost = it; previewCmd = ""; resourceConflict = null },
                        placeholder = "100.64.0.10",
                        enabled = !submitting,
                        modifier = Modifier.k("launch.host"),
                    )
                    MonoField(
                        label = "监听端口",
                        value = listenPort,
                        onChange = { listenPort = it; previewCmd = ""; resourceConflict = null },
                        placeholder = "18020",
                        numeric = true,
                        enabled = !submitting,
                        modifier = Modifier.k("launch.port"),
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
            SwitchRow(
                label = "开机自启",
                subtitle = "推理机器开机时自动启动这个生产实例",
                checked = autostart,
                enabled = !submitting,
                onToggle = { autostart = !autostart; previewCmd = ""; resourceConflict = null },
                modifier = Modifier.k("launch.autostart"),
            )

            ExpandRow("高级启动参数与命令预览", advOpen, { advOpen = !advOpen }, Modifier.k("launch.adv"))
            Fold(open = advOpen) {
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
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
                            { newFlag = it },
                            placeholder = "--ctx-size",
                            enabled = !submitting,
                            modifier = Modifier.weight(1f).k("launch.arg.new_flag"),
                        )
                        val newValSecret = isSensitiveArgName(newFlag)
                        // Compose BasicTextField 动态切 visualTransformation 不更新 isPassword 语义，切敏感状态时重建节点。
                        key(newValSecret) {
                            MonoField(
                                "",
                                newFlagVal,
                                { newFlagVal = it },
                                placeholder = "值",
                                secret = newValSecret,
                                enabled = !submitting,
                                modifier = Modifier.weight(1f).k("launch.arg.new_val"),
                            )
                        }
                        Pill(
                            "添加",
                            enabled = !submitting,
                            onClick = {
                                val f = newFlag.trim()
                                if (f.isNotEmpty()) {
                                    argRows = argRows + LaunchArgRow(key = nextArgKey++, entry = ArgEntry(f, newFlagVal.trim()))
                                    newFlag = ""
                                    newFlagVal = ""
                                    previewCmd = ""
                                    resourceConflict = null
                                }
                            },
                            modifier = Modifier.k("launch.arg.add"),
                        )
                    }
                    Pill(
                        if (previewBusy) "正在生成…" else "预览启动命令",
                        enabled = connected && !previewBusy && selectedFwId.isNotEmpty() && selectedModelPath.isNotEmpty(),
                        onClick = {
                            scope.launch {
                                previewBusy = true
                                try {
                                    when (val res = ops.previewInstance(machine.id, buildConfig())) {
                                        is Reply.Ok -> previewCmd = res.value
                                        is Reply.Err -> submitError = replyErrorMessage(res)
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

            DockFormSlot(DockForm.LaunchSubmit) { compact ->
                Column(Modifier.fillMaxWidth()) {
                    if (needConfirmFit) CheckRow("仍要尝试开启", "预计显存不足，开启生产可能失败。",
                        checked = ignoreWarning, enabled = !submitting && connected,
                        onToggle = {
                            val snapNow = warningSnapshot()
                            confirmedWarning = if (confirmedWarning == snapNow) null else snapNow
                            resourceConflict = null
                        },
                        modifier = Modifier.k("launch.ignore_warning"))
                    ErrorBar(submitError)
                    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                        if (!compact) {
                            val estimate = when {
                                expired || !connected -> "推荐与估算已过期"
                                manual -> "已修改手工参数，估算仅供参考"
                                selectedTier == null -> "选好框架和模型后自动估算显存"
                                else -> "预计显存 ${Words.gib(selectedTier.usage.vramTotalBytes)} · 内存 ${Words.gib(selectedTier.usage.ramTotalBytes)}"
                            }
                            BasicText(estimate, Modifier.weight(1f), style = type(13, 500, c.ink))
                        }
                        Btn(if (submitting) "正在开启…" else "开启生产", BtnKind.MAIN,
                            enabled = canSubmit, wide = compact, immediate = true,
                            onClick = { submit(false) }, modifier = Modifier.widthIn(min = 104.dp).k("launch.submit"))
                    }
                }
            }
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

@Composable
private fun TierList(selected: String, content: @Composable ColumnScope.(Modifier) -> Unit) {
    val accent = LocalColors.current.accent
    var bounds by remember { mutableStateOf<Pair<Float, Float>?>(null) }
    val target = bounds.takeIf { selected.isNotEmpty() }
    val top = target?.let { animateFloatAsState(it.first, tween(TURN, easing = FLOW)) }
    val bottom = target?.let { animateFloatAsState(it.second, tween(TURN, easing = FLOW)) }
    Column(Modifier.fillMaxWidth().drawWithContent {
        drawContent()
        if (top != null && bottom != null) drawLine(accent, Offset(1.5.dp.toPx(), top.value + 8.dp.toPx()),
            Offset(1.5.dp.toPx(), bottom.value - 8.dp.toPx()), 3.dp.toPx())
    }) {
        content(Modifier.onPlaced {
            val y = it.positionInParent().y
            bounds = y to y + it.size.height
        })
    }
}
