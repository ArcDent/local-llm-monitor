package llmon.app.ui.detail

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.dialog
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlinx.coroutines.launch
import llmon.app.core.*
import llmon.app.net.Reply
import llmon.app.net.conflict
import llmon.app.ui.*
import llmon.app.ui.board.LostSection
import llmon.app.ui.board.freshness
import llmon.app.ui.board.isOffline
import llmon.app.ui.board.troubleDetail
import llmon.app.ui.draw.Ribbon
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.mix
import llmon.app.ui.ops.*
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private class FailSnap(val reason: String, val log: List<String>, val portInUse: Boolean)
private class RibbonSnap(val series: List<Double?>, val color: Color, val live: Boolean, val late: Boolean)
private class MetricsSnap(
    val ttftValue: String?,
    val ttftUnit: String,
    val ttftWhy: String,
    val kvValue: String?,
    val kvWhy: String,
    val speedValue: String,
    val speedUnit: String,
    val itlValue: String,
    val itlUnit: String,
)

@Composable
fun DetailPage(instanceId: String, state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val machine = state.machine
    val inst = machine?.instances?.find { it.id == instanceId }
    val scope = rememberCoroutineScope()

    var activeTab by remember(instanceId, nav.place.detailTab) {
        mutableStateOf(if (nav.place.detailTab == "cfg") "cfg" else "over")
    }
    var logOpen by remember(instanceId) { mutableStateOf(false) }
    val failedNow = inst?.state == RunState.FAILED

    // 改名状态
    var renaming by remember(instanceId) { mutableStateOf(false) }
    var renameText by remember(instanceId) { mutableStateOf("") }
    var renameErr by remember(instanceId) { mutableStateOf("") }

    // 模型标识编辑状态
    var editingIds by remember(instanceId) { mutableStateOf(false) }
    var baseIds by remember(instanceId) { mutableStateOf<List<String>>(emptyList()) }
    var draftIds by remember(instanceId) { mutableStateOf<List<String>>(emptyList()) }
    var newIdInput by remember(instanceId) { mutableStateOf("") }
    var idsBusy by remember(instanceId) { mutableStateOf(false) }
    var idsError by remember(instanceId) { mutableStateOf("") }
    var takenConflict by remember(instanceId) { mutableStateOf<ApiConflict?>(null) }
    var pendingModelIds by remember(instanceId) { mutableStateOf<List<String>>(emptyList()) }

    // 非失败实例按需运行日志状态
    var fetchedLogs by remember(instanceId) { mutableStateOf<List<String>?>(null) }
    var logsLoading by remember(instanceId) { mutableStateOf(false) }
    var logsError by remember(instanceId) { mutableStateOf("") }

    // 概览操作错误与忙碌状态
    var actionBusy by remember(instanceId) { mutableStateOf(false) }
    var actionError by remember(instanceId) { mutableStateOf("") }
    var configReloadTick by remember(instanceId) { mutableIntStateOf(0) }

    // 共享弹窗状态
    var changePortPrompt by remember(instanceId) { mutableStateOf<Boolean?>(null) }
    var changePortStart by remember(instanceId) { mutableStateOf(false) }
    var changePortRev by remember(instanceId) { mutableStateOf("") }
    var adoptBaseRev by remember(instanceId) { mutableStateOf<String?>(null) }
    var manualEditPrompt by remember(instanceId) { mutableStateOf<ManualEditPrompt?>(null) }
    var confirmPrompt by remember(instanceId) { mutableStateOf<ConfirmSheetPrompt?>(null) }

    val anySheetOpen = takenConflict != null ||
        (changePortPrompt == true && machine != null && inst != null) ||
        (adoptBaseRev != null && machine != null && inst != null) ||
        confirmPrompt != null ||
        manualEditPrompt != null
    DisposableEffect(anySheetOpen) {
        nav.sheetOpen = anySheetOpen
        onDispose { nav.sheetOpen = false }
    }

    LaunchedEffect(instanceId, failedNow) { if (failedNow) logOpen = false }
    BackHandler(enabled = failedNow && logOpen && activeTab == "over") { logOpen = false }

    fun openChangePort(defaultStart: Boolean) {
        val item = inst ?: return
        changePortRev = item.revisionId
        changePortStart = defaultStart
        changePortPrompt = true
    }

    fun loadLogs() {
        val m = machine ?: return
        val item = inst ?: return
        scope.launch {
            logsLoading = true
            logsError = ""
            when (val r = ops.instanceLogs(m.id, item.id, 200)) {
                is Reply.Ok -> fetchedLogs = r.value
                is Reply.Err -> logsError = replyErrorMessage(r)
            }
            logsLoading = false
        }
    }

    fun submitModelIds(nextIds: List<String>, move: Map<String, String> = emptyMap()) {
        val m = machine ?: return
        val item = inst ?: return
        scope.launch {
            idsBusy = true
            idsError = ""
            when (val r = ops.setModelIds(m.id, item.id, nextIds, baseIds, move)) {
                is Reply.Ok -> {
                    takenConflict = null
                    editingIds = false
                    newIdInput = ""
                    send(Action.ShowSnack("模型标识已保存"))
                }
                is Reply.Err -> {
                    val conflict = r.conflict()
                    if (conflict?.code == "model_id_taken" && conflict.taken.isNotEmpty()) {
                        pendingModelIds = nextIds
                        takenConflict = conflict
                    } else {
                        idsError = replyErrorMessage(r)
                    }
                }
            }
            idsBusy = false
        }
    }

    fun resaveConfig(existingDoc: InstanceConfigDoc? = null, overwriteManualEdit: Boolean = false) {
        val m = machine ?: return
        val item = inst ?: return
        scope.launch {
            actionBusy = true
            actionError = ""
            val cfgDoc = existingDoc ?: when (val cfgRes = ops.instanceConfig(m.id, item.id)) {
                is Reply.Ok -> cfgRes.value
                is Reply.Err -> {
                    actionError = replyErrorMessage(cfgRes)
                    actionBusy = false
                    return@launch
                }
            }
            when (val patchRes = ops.patchInstanceConfig(
                machineId = m.id,
                id = item.id,
                doc = cfgDoc,
                summary = "原样重存配置",
                overwriteManualEdit = overwriteManualEdit,
            )) {
                is Reply.Ok -> {
                    configReloadTick++
                    send(Action.ShowSnack("配置已原样重存"))
                }
                is Reply.Err -> {
                    val conflict = patchRes.conflict()
                    if (conflict?.code == "manual_edit") {
                        manualEditPrompt = ManualEditPrompt(
                            diff = conflict.diff,
                            onOverwrite = { resaveConfig(existingDoc = cfgDoc, overwriteManualEdit = true) },
                        )
                    } else {
                        actionError = replyErrorMessage(patchRes)
                    }
                }
            }
            actionBusy = false
        }
    }

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.Detail(instanceId), onRefresh = { send(Action.Reread(instanceId)) }) {
            if (inst == null) return@PageColumn
            val c = LocalColors.current
            val clock = LocalClock.current
            val now = clock.millis()
            val late = machine.isOffline()
            val dimInk = if (late) c.soft else c.ink
            val bigFont = LocalDensity.current.fontScale > 1.15f
            val on = inst.state == RunState.RUNNING
            val bad = inst.state == RunState.FAILED
            val hist = inst.series.any { it != null }
            val full = machine.scope == Scope.FULL
            val note = state.notes[inst.id].orEmpty()

            val backLabel = if (nav.place.tab == Tab.GPU) "返回显卡" else "返回看板"
            Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                BackBar(backLabel) { if (bad && logOpen && activeTab == "over") logOpen = false else nav.back() }
                if (late) {
                    Row(
                        Modifier.k("head.fresh"),
                        Arrangement.spacedBy(6.dp),
                        Alignment.CenterVertically,
                    ) {
                        Icon(Glyph.BROKEN, 14.dp, c.warnFg)
                        BasicText(
                            machine.freshness(clock.zone),
                            style = type(13, 600, c.warnFg),
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            }
            LostSection(machine, onShowAddrs = null, send = send, showCheckLag = false)

            Column(Modifier.fillMaxWidth().padding(top = 4.dp)) {
                if (renaming && full) {
                    InlineEdit(
                        value = renameText,
                        label = "显示名称",
                        error = renameErr,
                        onChange = { renameText = it; renameErr = "" },
                        onCancel = { renaming = false; renameErr = "" },
                        onSave = {
                            val next = renameText.trim()
                            scope.launch {
                                when (val r = ops.setDisplayName(machine.id, inst.id, next)) {
                                    is Reply.Ok -> {
                                        renaming = false
                                        send(Action.ShowSnack(if (next.isEmpty()) "已恢复为服务名" else "已改名为「$next」"))
                                    }
                                    is Reply.Err -> renameErr = replyErrorMessage(r)
                                }
                            }
                        },
                        topDivider = false,
                    )
                } else {
                    Row(
                        Modifier.fillMaxWidth(),
                        Arrangement.spacedBy(6.dp),
                        Alignment.Top,
                    ) {
                        BasicText(
                            inst.name.wrappable(),
                            Modifier.weight(1f).k("title"),
                            style = type(26, 550, c.ink, leading = 1.31f),
                        )
                        if (full) {
                            IconBtn(
                                glyph = Glyph.EDIT,
                                label = "修改显示名称",
                                onClick = {
                                    renameText = inst.name
                                    renameErr = ""
                                    renaming = true
                                },
                                modifier = Modifier.k("rename"),
                            )
                        }
                    }
                }

                val fs = LocalDensity.current.fontScale
                FlowRow(
                    Modifier.padding(top = 4.dp).heightIn(min = (4.3f + 17.7f * fs).dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                    itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    StateLabel(inst.state, Modifier.k("state"))
                    if (on && inst.since != null) {
                        BasicText(
                            "　${Words.ago(inst.since, now)}",
                            Modifier.k("since"),
                            style = type(13, 450, c.soft, leading = 1.54f),
                        )
                    } else if (inst.state == RunState.STARTING && inst.startedAt != null) {
                        BasicText(
                            "　已用 ${Words.spent(inst.startedAt, now)}，可以离开",
                            Modifier.k("since"),
                            style = type(13, 450, c.soft, leading = 1.54f),
                        )
                    }
                    if (inst.revisionPending) {
                        Badge("配置待重启", BadgeTone.WARN, Modifier.k("pending"))
                    }
                }
            }

            Spacer(Modifier.height(10.dp))
            SegBar(
                items = listOf("over" to "概览", "cfg" to "配置与修订"),
                active = activeTab,
                onSelect = { nextTab ->
                    if (activeTab == "cfg" && nextTab == "over" && nav.dirty) {
                        confirmPrompt = ConfirmSheetPrompt(
                            label = "放弃改动",
                            title = "配置有未保存的改动，切回概览将放弃这些改动？",
                            text = "未保存的修改不会被保留。",
                            confirmLabel = "放弃并切回",
                            onConfirm = {
                                nav.dirty = false
                                activeTab = "over"
                            },
                        )
                    } else {
                        activeTab = nextTab
                    }
                },
            )

            if (note.isNotEmpty()) {
                BasicText(note, Modifier.padding(top = 10.dp), style = type(14, 450, c.warnFg))
            }
            ErrorBar(actionError)

            if (activeTab == "over") {
                val fail = if (bad) FailSnap(inst.reason.ifEmpty { inst.shortReason }, inst.log, inst.portInUse) else null
                val ribbon = if (hist) RibbonSnap(inst.series, c.lanes[inst.color - 1], on, late) else null
                val metrics = if (hist || on) {
                    val ttft = if (on && inst.ttftMs != null) Words.millis(inst.ttftMs) else null
                    val kv = if (on && inst.kvRatio != null) (inst.kvRatio * 100).roundToInt().toString() else null
                    val speed = if (on && inst.generationSpeed != null) Words.tenth(inst.generationSpeed) else "—"
                    val itlPair = if (on && inst.itlMs != null) Words.millis(inst.itlMs) else null
                    MetricsSnap(
                        ttftValue = ttft?.first,
                        ttftUnit = ttft?.second.orEmpty(),
                        ttftWhy = if (inst.ttftWithQueue) "含排队时间" else "不含排队时间",
                        kvValue = kv,
                        kvWhy = inst.kvNote,
                        speedValue = speed,
                        speedUnit = if (on && inst.generationSpeed != null) "tok/s" else "",
                        itlValue = itlPair?.first ?: "—",
                        itlUnit = itlPair?.second.orEmpty(),
                    )
                } else null

                key(machine.id, inst.id) {
                    Held(fail, Modifier.fillMaxWidth(), arrive = Arrive.NOW) { snap ->
                        Column(Modifier.fillMaxWidth()) {
                            val failShape = RoundedCornerShape(topEnd = 8.dp, bottomEnd = 8.dp)
                            Box(
                                Modifier.fillMaxWidth().padding(top = 16.dp)
                                    .k("fail")
                                    .clip(failShape).background(c.bannerBadBg, failShape)
                                    .drawBehind { drawRect(c.bad, Offset.Zero, Size(3.dp.toPx(), size.height)) }
                                    .padding(start = 17.dp, top = 12.dp, end = 14.dp, bottom = 12.dp),
                            ) {
                                BasicText(snap.reason.wrappable(), style = type(14, 450, c.ink))
                            }

                            if (snap.portInUse && full) {
                                FlowRow(
                                    Modifier.padding(top = 6.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Pill(
                                        "换回环空闲端口并启动",
                                        main = true,
                                        onClick = { openChangePort(defaultStart = true) },
                                    )
                                    Pill("修改端口", onClick = { activeTab = "cfg" })
                                }
                            }

                            LogBox(snap.log, logOpen)

                            Pill(
                                if (logOpen) "只看最后 5 行" else "查看最近 200 行",
                                onClick = { logOpen = !logOpen },
                                modifier = Modifier.k("log.more"),
                                textModifier = Modifier.k("log.more.text"),
                            )
                        }
                    }

                    if (inst.blocked.isNotEmpty()) {
                        val prefix = if (on) "现在能继续用，停下后不能再启动" else "暂时不能启动"
                        val blockedTag = if (late || troubleDetail(machine) != null) "note.1" else "note.0"
                        when {
                            inst.nextStartAction == "resave" && full -> Note(
                                Tone.WARN,
                                "$prefix。${inst.blocked}。",
                                Modifier.k(blockedTag),
                                actions = {
                                    Pill(
                                        if (actionBusy) "重存中…" else "原样重存配置",
                                        main = true,
                                        enabled = !actionBusy,
                                        onClick = { resaveConfig(overwriteManualEdit = false) },
                                        modifier = Modifier.k("blocked.resave"),
                                    )
                                },
                            )
                            inst.nextStartAction == "edit" && full -> Note(
                                Tone.WARN,
                                "$prefix。${inst.blocked}。",
                                Modifier.k(blockedTag),
                                actions = {
                                    Pill(
                                        "前往修改配置",
                                        main = true,
                                        onClick = { activeTab = "cfg" },
                                        modifier = Modifier.k("blocked.edit"),
                                    )
                                },
                            )
                            full -> Note(
                                Tone.WARN,
                                "$prefix。${inst.blocked}。请检查配置后重试。",
                                Modifier.k(blockedTag),
                                actions = {
                                    Pill("前往修改配置", onClick = { activeTab = "cfg" }, modifier = Modifier.k("blocked.edit"))
                                    if (inst.nextStartAction.isEmpty()) {
                                        Pill(
                                            if (actionBusy) "重存中…" else "原样重存配置",
                                            enabled = !actionBusy,
                                            onClick = { resaveConfig() },
                                            modifier = Modifier.k("blocked.resave"),
                                        )
                                    }
                                },
                            )
                            else -> Note(
                                Tone.WARN,
                                "$prefix。${inst.blocked}。需要完全权限的管理密钥才能修改配置。",
                                Modifier.k(blockedTag),
                            )
                        }
                    }

                    Held(ribbon, Modifier.fillMaxWidth()) { cur ->
                        val ribbonCap = "最近 ${state.prefs.metricRange.label} 的生成吞吐"
                        Column(Modifier.fillMaxWidth()) {
                            Spacer(Modifier.height(26.dp))
                            Ribbon(
                                series = cur.series,
                                color = cur.color,
                                live = cur.live,
                                modifier = Modifier.semantics { contentDescription = ribbonCap }
                                    .let { if (cur.late) it.alpha(0.55f) else it }
                                    .k("ribbon"),
                            )
                            BasicText(ribbonCap, Modifier.padding(top = 4.dp).k("ribbon.cap"), style = type(13, 450, c.soft))
                        }
                    }

                    Held(metrics, Modifier.fillMaxWidth()) { cur ->
                        Column(Modifier.fillMaxWidth().padding(top = 16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp)) {
                                MetricCell(
                                    label = "首 token 延迟",
                                    value = cur.ttftValue,
                                    unit = cur.ttftUnit,
                                    tag = "ttft",
                                    color = dimInk,
                                    modifier = Modifier.weight(1f),
                                    why = cur.ttftWhy,
                                )
                                MetricCell(
                                    label = "KV 缓存占用",
                                    value = cur.kvValue,
                                    unit = "%",
                                    tag = "kv",
                                    color = dimInk,
                                    modifier = Modifier.weight(1f),
                                    why = cur.kvWhy,
                                )
                            }
                            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp)) {
                                MetricCell(
                                    label = "生成速度",
                                    value = cur.speedValue,
                                    unit = cur.speedUnit,
                                    tag = "speed",
                                    color = dimInk,
                                    modifier = Modifier.weight(1f),
                                )
                                MetricCell(
                                    label = "token 间隔",
                                    value = cur.itlValue,
                                    unit = cur.itlUnit,
                                    tag = "itl",
                                    color = dimInk,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }

                // 模型标识区块
                SectionCap(
                    "模型标识",
                    action = if (full) {
                        {
                            Pill(
                                if (editingIds) "取消" else "编辑",
                                onClick = {
                                    if (editingIds) {
                                        editingIds = false
                                        idsError = ""
                                    } else {
                                        baseIds = inst.modelIds
                                        draftIds = inst.modelIds
                                        newIdInput = ""
                                        idsError = ""
                                        editingIds = true
                                    }
                                },
                                modifier = Modifier.k("model_ids.edit"),
                            )
                        }
                    } else null,
                )
                if (editingIds && full) {
                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (draftIds.isNotEmpty()) {
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                draftIds.forEach { mid ->
                                    Chip(
                                        label = "$mid ×",
                                        selected = true,
                                        onClick = { draftIds = draftIds.filterNot { it == mid } },
                                        modifier = Modifier.k("model_ids.chip.$mid"),
                                    )
                                }
                            }
                        }
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            MonoField(
                                label = "",
                                value = newIdInput,
                                onChange = { newIdInput = it; idsError = "" },
                                placeholder = "输入模型标识，多个用逗号隔开",
                                modifier = Modifier.weight(1f).k("model_ids.input"),
                            )
                            Pill(
                                "添加",
                                enabled = newIdInput.isNotBlank() && !idsBusy,
                                onClick = {
                                    draftIds = (draftIds + splitModelIds(newIdInput)).distinct()
                                    newIdInput = ""
                                },
                                modifier = Modifier.k("model_ids.add"),
                            )
                        }
                        ErrorBar(idsError)
                        Row(Modifier.fillMaxWidth(), Arrangement.End) {
                            Pill(
                                if (idsBusy) "保存中…" else "保存模型标识",
                                main = true,
                                enabled = !idsBusy,
                                onClick = {
                                    val combined = (draftIds + splitModelIds(newIdInput)).distinct()
                                    submitModelIds(combined)
                                },
                                modifier = Modifier.k("model_ids.save"),
                            )
                        }
                    }
                } else {
                    if (inst.modelIds.isEmpty()) {
                        BasicText("未挂到统一端口，仅直连访问", style = type(13, 450, c.soft))
                    } else {
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            inst.modelIds.forEach { mid ->
                                Badge(mid, BadgeTone.NEUTRAL, mono = true)
                            }
                        }
                    }
                }

                // 直连地址区块
                SectionCap("直连地址")
                BasicText(
                    inst.address.ifEmpty { "不可用" },
                    Modifier.k("addr.value"),
                    style = type(14, 500, c.ink).copy(fontFamily = FontFamily.Monospace),
                )
                if (full) {
                    FlowRow(
                        Modifier.padding(top = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Pill("修改端口", onClick = { activeTab = "cfg" }, modifier = Modifier.k("addr.edit_port"))
                        Pill(
                            "换回环空闲端口",
                            onClick = { openChangePort(defaultStart = on || bad) },
                            modifier = Modifier.k("addr.change_port"),
                        )
                        Pill(
                            "让统一端口接过",
                            onClick = { adoptBaseRev = inst.revisionId },
                            modifier = Modifier.k("addr.adopt"),
                        )
                    }
                }

                // 非失败状态始终展示「运行日志」入口，展开时若本地无日志则按需拉取最近 200 行
                if (!bad) {
                    SectionCap(
                        "运行日志",
                        action = {
                            Pill(
                                if (logOpen) "收起日志" else "查看最近 200 行",
                                onClick = {
                                    val next = !logOpen
                                    logOpen = next
                                    if (next && inst.log.isEmpty() && (fetchedLogs == null || logsError.isNotEmpty()) && !logsLoading) {
                                        loadLogs()
                                    }
                                },
                                modifier = Modifier.k("runlog.toggle"),
                            )
                        },
                    )
                    Fold(open = logOpen) {
                        val displayLogs = inst.log.ifEmpty { fetchedLogs.orEmpty() }
                        when {
                            logsLoading -> BusyNote("正在读取运行日志…")
                            logsError.isNotEmpty() -> ErrorBar(logsError, onRetry = ::loadLogs)
                            displayLogs.isNotEmpty() -> LogBox(displayLogs, open = true)
                            else -> BasicText("暂无运行日志。", Modifier.padding(vertical = 8.dp), style = type(13, 450, c.soft))
                        }
                    }
                }

                Column(Modifier.fillMaxWidth().padding(top = 28.dp)) {
                    BasicText("基本信息", Modifier.k("facts.title"), style = type(17, 600, c.ink, leading = 1.4f))
                    Spacer(Modifier.height(10.dp))
                    val facts = listOf(
                        "框架版本" to inst.framework.ifEmpty { "不可用" },
                        "模型" to inst.model.ifEmpty { "不可用" },
                        "服务名" to inst.serviceName.ifEmpty { inst.name },
                        "直连地址" to inst.address.ifEmpty { "不可用" },
                        "模型标识" to if (inst.modelIds.isEmpty()) "不可用" else inst.modelIds.joinToString("、"),
                        "修订" to (inst.revision?.let { "#$it" } ?: "不可用"),
                        "重启次数" to (inst.restarts?.let { "$it 次" } ?: "不可用"),
                    )
                    facts.forEachIndexed { i, (k, v) ->
                        Box(Modifier.fillMaxWidth().height(1.dp).background(c.line))
                        if (bigFont) {
                            Column(Modifier.fillMaxWidth().padding(vertical = 11.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                BasicText(k, Modifier.k("facts.key.$i"), style = type(14, 450, c.soft))
                                BasicText(v.wrappable(), Modifier.k("facts.value.$i"), style = type(14, 450, c.ink))
                            }
                        } else {
                            Row(Modifier.fillMaxWidth().padding(vertical = 11.dp), Arrangement.spacedBy(12.dp)) {
                                BasicText(k, Modifier.width(104.dp).k("facts.key.$i"), style = type(14, 450, c.soft))
                                BasicText(v.wrappable(), Modifier.weight(1f).k("facts.value.$i"), style = type(14, 450, c.ink))
                            }
                        }
                    }
                }
            } else {
                DetailConfigSection(
                    machine = machine,
                    inst = inst,
                    reloadTick = configReloadTick,
                    send = send,
                    onAskChangePort = ::openChangePort,
                    onAskAdopt = { baseRev -> adoptBaseRev = baseRev },
                    onShowManualEdit = { manualEditPrompt = it },
                    onShowConfirm = { confirmPrompt = it },
                )
            }
        }

        // 模型标识被占用确认弹窗
        val conflict = takenConflict
        SureSheet(
            open = conflict != null,
            label = "移交模型标识",
            title = "模型标识已被其他生产实例占用，是否移交过来？",
            text = conflict?.taken.orEmpty().joinToString("\n") {
                "「${it.modelId}」正由 ${it.instanceName.ifEmpty { it.instanceId }} 使用"
            },
            confirmLabel = "确认移交",
            onDismiss = { takenConflict = null },
            onConfirm = {
                val cfl = conflict ?: return@SureSheet
                val move = cfl.taken.associate { it.modelId to it.instanceId }
                takenConflict = null
                submitModelIds(pendingModelIds, move)
            },
        )

        // 换回环空闲端口确认弹窗（支持选择是否立即启动）
        if (changePortPrompt == true && machine != null && inst != null) {
            ChangePortSheet(
                instanceName = inst.name,
                startAfter = changePortStart,
                onToggleStart = { changePortStart = !changePortStart },
                onDismiss = { changePortPrompt = null },
                onConfirm = {
                    val startNow = changePortStart
                    val frozenRev = changePortRev
                    changePortPrompt = null
                    if (frozenRev != inst.revisionId) {
                        actionError = "生产实例配置已更新，请核对后再换端口"
                        return@ChangePortSheet
                    }
                    scope.launch {
                        actionBusy = true
                        actionError = ""
                        when (val cfgRes = ops.instanceConfig(machine.id, inst.id)) {
                            is Reply.Ok -> {
                                val serverRev = cfgRes.value.baseRevisionId
                                if (serverRev.isNotEmpty() && frozenRev.isNotEmpty() && serverRev != frozenRev) {
                                    actionError = "生产实例配置已更新，请核对后再换端口"
                                    actionBusy = false
                                    return@launch
                                }
                            }
                            is Reply.Err -> {
                                actionError = replyErrorMessage(cfgRes)
                                actionBusy = false
                                return@launch
                            }
                        }
                        when (val r = ops.changePort(machine.id, inst.id, start = startNow)) {
                            is Reply.Ok -> {
                                configReloadTick++
                                send(Action.ShowSnack("已换到 127.0.0.1 空闲端口"))
                            }
                            is Reply.Err -> actionError = replyErrorMessage(r)
                        }
                        actionBusy = false
                    }
                },
            )
        }

        // 让统一端口接过确认弹窗
        val adoptRev = adoptBaseRev
        SureSheet(
            open = adoptRev != null && machine != null && inst != null,
            label = "让统一端口接过",
            title = "让统一端口接过 ${inst?.name.orEmpty()} 的地址？",
            text = "统一端口将改用 ${inst?.address.orEmpty()}，这个生产实例会换到回环直连地址并重启一次。统一端口将改用该生产实例的密钥设置，所有挂在统一端口上的模型都会共用同一套鉴权，原有统一端口密钥会失效。",
            confirmLabel = "确认接过",
            onDismiss = { adoptBaseRev = null },
            onConfirm = {
                val m = machine ?: return@SureSheet
                val item = inst ?: return@SureSheet
                val rev = adoptRev ?: return@SureSheet
                adoptBaseRev = null
                scope.launch {
                    actionBusy = true
                    actionError = ""
                    val ids = item.modelIds.ifEmpty { listOf(item.serviceName.ifEmpty { item.name }) }
                    when (val r = ops.adoptForward(m.id, item.id, rev, ids)) {
                        is Reply.Ok -> {
                            send(Action.ShowSnack("已开始接过地址"))
                            nav.openSub(Sub.Tasks)
                        }
                        is Reply.Err -> actionError = replyErrorMessage(r)
                    }
                    actionBusy = false
                }
            },
        )

        // 配置/回滚通用确认弹窗
        val cp = confirmPrompt
        SureSheet(
            open = cp != null,
            label = cp?.label.orEmpty(),
            title = cp?.title.orEmpty(),
            text = cp?.text.orEmpty(),
            confirmLabel = cp?.confirmLabel.orEmpty(),
            onDismiss = { confirmPrompt = null },
            onConfirm = {
                val act = cp?.onConfirm
                confirmPrompt = null
                act?.invoke()
            },
        )

        // 409 manual_edit 差异确认覆盖弹窗
        val mp = manualEditPrompt
        if (mp != null) {
            ManualEditDialog(
                diff = mp.diff,
                onDismiss = { manualEditPrompt = null },
                onOverwrite = {
                    val act = mp.onOverwrite
                    manualEditPrompt = null
                    act()
                },
            )
        }
    }
}

@Composable
private fun ChangePortSheet(
    instanceName: String,
    startAfter: Boolean,
    onToggleStart: () -> Unit,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    val c = LocalColors.current
    val insets = LocalInsets.current
    val shape = RoundedCornerShape(12.dp)
    val shadow = if (c === Colors.dark) Shadow(40.dp, Color(0x85070510), offset = DpOffset(0.dp, 16.dp))
    else Shadow(32.dp, Color(0x1F151B2B), offset = DpOffset(0.dp, 12.dp))
    BackHandler(onBack = onDismiss)
    Box(Modifier.fillMaxSize().k("change_port.sheet"), contentAlignment = Alignment.BottomCenter) {
        Box(
            Modifier.matchParentSize()
                .background(c.backdrop)
                .pointerInput(onDismiss) { detectTapGestures { onDismiss() } },
        )
        Column(
            Modifier.fillMaxWidth()
                .padding(start = 20.dp, end = 20.dp, bottom = insets.bottom + 36.dp)
                .pointerInput(Unit) { detectTapGestures { } }
                .dropShadow(shape, shadow).clip(shape)
                .background(c.surfaceElevated, shape).border(1.dp, c.frame, shape)
                .semantics { dialog(); contentDescription = "换回环空闲端口" }
                .padding(16.dp),
        ) {
            BasicText("将 $instanceName 换到回环空闲端口？".wrappable(), style = type(15, 600, c.ink))
            BasicText(
                "监听地址会改为 127.0.0.1 的空闲端口；若实例正在运行，换端口后会重启并中断当前请求。",
                Modifier.padding(top = 6.dp),
                style = type(13, 450, c.soft, leading = 1.45f),
            )
            Spacer(Modifier.height(6.dp))
            SwitchRow(
                label = "更换后立即启动",
                checked = startAfter,
                onToggle = onToggleStart,
                modifier = Modifier.k("change_port.start"),
            )
            Row(
                Modifier.fillMaxWidth().padding(top = 12.dp),
                Arrangement.spacedBy(8.dp, Alignment.End),
                Alignment.CenterVertically,
            ) {
                Btn("取消", BtnKind.NORMAL, onDismiss)
                Btn("确认更换", BtnKind.MAIN, onConfirm, modifier = Modifier.k("change_port.confirm"))
            }
        }
    }
}

@Composable
private fun LogBox(lines: List<String>, open: Boolean) {
    val c = LocalColors.current
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val progress = remember { Progress(if (open) 1f else 0f) }
    var full by remember { mutableStateOf(open) }
    var shortH by remember { mutableIntStateOf(0) }

    // 高度在 5 行实际高度与 260dp 之间走，途中始终贴着最后一行，不能用收起至 0 的 Fold。
    LaunchedEffect(open) {
        if (open) {
            full = true
            progress.go(scope, 1f)
        } else {
            progress.go(scope, 0f) { full = false }
        }
    }

    val showFull = open || full
    val settledOpen by remember(open) { derivedStateOf { open && progress.now >= 1f } }
    val logText = remember(lines, showFull) { (if (showFull) lines else lines.takeLast(5)).joinToString("\n") }
    // 初始值给大数，首次测量时 ScrollState 会自动收到 maxValue，展开落地即停在末尾。
    val logScroll = remember(settledOpen, lines.size) { ScrollState(Int.MAX_VALUE) }
    val logShape = RoundedCornerShape(8.dp)
    val style = type(12.5f, 400, c.ink, leading = 1.6f).copy(fontFamily = FontFamily.Monospace)
    val targetH = with(density) { 260.dp.roundToPx() }
    val fallbackShortH = with(density) { 120.dp.roundToPx() }

    val boxMod = Modifier.fillMaxWidth().padding(top = 8.dp)
        .k("log")
        .clip(logShape)
        .background(c.well, logShape)

    when {
        !showFull -> Box(
            boxMod.onSizeChanged { if (it.height > 0) shortH = it.height }.padding(12.dp),
        ) {
            BasicText(logText, style = style)
        }
        settledOpen -> Box(
            boxMod.height(260.dp).verticalScroll(logScroll).padding(12.dp),
        ) {
            BasicText(logText, style = style)
        }
        else -> Box(
            boxMod.layout { measurable, limits ->
                val child = measurable.measure(limits.copy(minHeight = 0, maxHeight = Int.MAX_VALUE))
                val fromH = if (shortH > 0) shortH else fallbackShortH
                val h = mix(fromH.toFloat(), targetH.toFloat(), progress.now).roundToInt().coerceAtLeast(0)
                layout(child.width, h) {
                    child.place(0, minOf(0, h - child.height))
                }
            },
        ) {
            BasicText(logText, Modifier.padding(12.dp), style = style)
        }
    }
}
