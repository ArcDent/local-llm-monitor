package llmon.app.ui.detail

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.DragInteraction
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlinx.coroutines.Job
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
import llmon.app.ui.frame.SubmitLock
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

    val page = remember(instanceId) {
        val place = nav.place.takeIf { it.detail == instanceId } ?: nav.returnPlace
        Page.Detail(instanceId, place.detailTab)
    }
    val generation = nav.activation(page)
    val writable = machine?.scope == Scope.FULL && inst != null && machine.isConnected()
    val writableNow by rememberUpdatedState(writable)
    fun canWrite() = writableNow && generation == nav.pageGeneration
    var activeTab by remember(page) { mutableStateOf(if (page.initialTab == "cfg") "cfg" else "over") }
    var logOpen by remember(instanceId) { mutableStateOf(false) }
    val failedNow = inst?.state == RunState.FAILED

    // 改名状态
    var renaming by remember(instanceId) { mutableStateOf(false) }
    var renameText by remember(instanceId) { mutableStateOf("") }
    val renameLock = remember { SubmitLock() }
    var renameGeneration by remember(instanceId) { mutableLongStateOf(0L) }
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
    val configError = remember(instanceId) { mutableStateOf("") }
    var savedRestart by remember(instanceId) { mutableStateOf(false) }
    var restartShown by remember(instanceId) { mutableStateOf(false) }
    val askingRestart = state.ask?.let { it.instanceId == instanceId && it.op == Op.RESTART } == true
    LaunchedEffect(askingRestart, savedRestart) {
        if (!savedRestart) return@LaunchedEffect
        if (askingRestart) restartShown = true
        else if (restartShown) {
            if (instanceId !in state.checking && instanceId !in state.doing) {
                send(Action.ShowSnack("配置已保存，尚未重启"))
            }
            savedRestart = false
            restartShown = false
        }
    }
    var configReloadTick by remember(instanceId) { mutableIntStateOf(0) }

    // 共享弹窗状态
    var changePortPrompt by remember(instanceId) { mutableStateOf(false) }
    var changePortStart by remember(instanceId) { mutableStateOf(false) }
    var changePortRev by remember(instanceId) { mutableStateOf("") }
    var adoptBaseRev by remember(instanceId) { mutableStateOf<String?>(null) }
    var manualEditPrompt by remember(instanceId) { mutableStateOf<ManualEditPrompt?>(null) }
    var confirmPrompt by remember(instanceId) { mutableStateOf<ConfirmSheetPrompt?>(null) }

    val anySheetOpen = takenConflict != null ||
        (changePortPrompt && machine != null && inst != null) ||
        (adoptBaseRev != null && machine != null && inst != null) ||
        confirmPrompt != null ||
        manualEditPrompt != null
    if (generation != null) DisposableEffect(anySheetOpen) {
        nav.sheetOpen = anySheetOpen
        onDispose { nav.sheetOpen = false }
    }

    var logRead by remember { mutableStateOf<Job?>(null) }
    val editing = renaming || editingIds
    fun closeEdit() {
        renaming = false
        editingIds = false
        idsError = ""
        renameErr = ""
    }
    var configDirty by remember(instanceId) { mutableStateOf(false) }
    val editDirty = (renaming && renameText != inst?.name) || (editingIds && (draftIds != baseIds || newIdInput.isNotBlank()))
    val totalDirty = configDirty || editDirty
    val checking = instanceId in state.checking
    LaunchedEffect(generation, editing, totalDirty, state.ask, checking) {
        if (generation != null && (editing || totalDirty) && (state.ask != null || checking)) send(Action.CancelAsk)
    }
    // 系统返回放弃行内编辑时会清掉导航标记，编辑框关闭后要重新登记配置草稿。
    if (generation != null) key(editing) {
        DisposableEffect(totalDirty) {
            nav.dirty = totalDirty
            onDispose { nav.dirty = false }
        }
        if (editing) DisposableEffect(Unit) {
            nav.setEditor(::closeEdit)
            onDispose { nav.setEditor(null) }
        }
    }
    LaunchedEffect(writable) {
        if (!writable) {
            if (machine?.scope != Scope.FULL || inst == null) closeEdit()
            takenConflict = null
            changePortPrompt = false
            adoptBaseRev = null
            manualEditPrompt = null
            confirmPrompt = null
        }
    }
    fun closeLog() {
        logOpen = false
        logRead?.cancel()
        logsLoading = false
        fetchedLogs = null
    }
    LaunchedEffect(failedNow, inst == null, nav.pageGeneration) { closeLog() }
    if (logOpen && activeTab == "over") DisposableEffect(page) {
        nav.setPanel(BackPanel.instanceLog, true, page, ::closeLog)
        onDispose { nav.setPanel(BackPanel.instanceLog, false, page); logRead?.cancel() }
    }
    fun changeTab(next: String, locate: Boolean = false) {
        nav.cancelPortLocate()
        nav.protect {
            if (activeTab != next && (state.ask != null || checking)) send(Action.CancelAsk)
            closeEdit()
            closeLog()
            configError.value = ""
            if (locate && canWrite() && machine != null) nav.locatePort(machine.id, instanceId)
            activeTab = next
        }
    }

    fun openChangePort(defaultStart: Boolean) {
        val item = inst ?: return
        actionError = ""
        changePortRev = item.revisionId
        changePortStart = defaultStart
        changePortPrompt = true
    }

    fun loadLogs() {
        val m = machine ?: return
        val item = inst ?: return
        logRead?.cancel()
        logRead = scope.launch {
            logsLoading = true
            logsError = ""
            val r = try { ops.instanceLogs(m.id, item.id, 200) } finally {
                if (logRead == coroutineContext[Job]) logsLoading = false
            }
            if (!logOpen || nav.pageGeneration != generation) return@launch
            when (r) {
                is Reply.Ok -> fetchedLogs = r.value
                is Reply.Err -> logsError = replyErrorMessage(r)
            }
        }
    }

    fun submitModelIds(nextIds: List<String>, move: Map<String, String> = emptyMap()) {
        val m = machine ?: return
        val item = inst ?: return
        if (!canWrite() || idsBusy) return
        idsBusy = true
        scope.launch {
            try {
                idsError = ""
                val r = ops.setModelIds(m.id, item.id, nextIds, baseIds, move)
                if (generation != nav.pageGeneration) return@launch
                when (r) {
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
            } finally {
                idsBusy = false
            }
        }
    }

    fun resaveConfig(existingDoc: InstanceConfigDoc? = null, overwriteManualEdit: Boolean = false) {
        val m = machine ?: return
        val item = inst ?: return
        if (!canWrite() || actionBusy) return
        scope.launch {
            actionBusy = true
            try {
                actionError = ""
                val cfgDoc = existingDoc ?: when (val cfgRes = ops.instanceConfig(m.id, item.id)) {
                    is Reply.Ok -> cfgRes.value
                    is Reply.Err -> {
                        actionError = replyErrorMessage(cfgRes)
                        return@launch
                    }
                }
                if (!canWrite()) return@launch
                val patchRes = ops.patchInstanceConfig(
                    machineId = m.id,
                    id = item.id,
                    doc = cfgDoc,
                    summary = "原样重存配置",
                    overwriteManualEdit = overwriteManualEdit,
                )
                if (generation != nav.pageGeneration) return@launch
                when (patchRes) {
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
            } finally {
                actionBusy = false
            }
        }
    }

    Box(Modifier.fillMaxSize()) {
        PageColumn(page, onRefresh = { send(Action.Reread(instanceId)) }) {
            if (inst == null) {
                BackBar("返回") { nav.back() }
                ErrorBar("找不到这个生产实例，可能已被删除。")
                return@PageColumn
            }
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

            val backLabel = when {
                nav.returnPlace.sub == Sub.Forward -> "返回统一端口"
                nav.place.tab == Tab.GPU -> "返回显卡"
                nav.place.tab == Tab.OPS -> "返回管理"
                else -> "返回看板"
            }
            Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                BackBar(backLabel) { nav.back() }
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
                Swap(renaming && full, immediate = !full || renameErr.isNotEmpty()) { showEditor ->
                    if (showEditor) {
                        val requester = remember { FocusRequester() }
                        InlineEdit(
                            busy = renameLock.busy,
                            focusRequester = requester,
                            inputModifier = Modifier.editFocus(requester, renaming),
                            value = renameText,
                            label = "显示名称",
                            error = renameErr,
                            onChange = { renameText = it; renameErr = "" },
                            onCancel = { renaming = false; renameErr = "" },
                            onSave = {
                                if (!canWrite() || !renaming) return@InlineEdit
                                val next = renameText.trim()
                                val edit = renameGeneration
                                renameLock.launch(scope) {
                                    val r = ops.setDisplayName(machine.id, inst.id, next)
                                    if (!canWrite() || !renaming || edit != renameGeneration) return@launch
                                    when (r) {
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
                                    enabled = writable && !editingIds,
                                    label = "修改显示名称",
                                    onClick = {
                                        renameText = inst.name
                                        renameErr = ""
                                        renameGeneration++
                                        renaming = true
                                    },
                                    modifier = Modifier.k("rename"),
                                )
                            }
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
                        Box(Modifier.k("pending")) { StaticBadge("待重启生效", StaticTone.WARN) }
                    }
                }
            }

            Spacer(Modifier.height(10.dp))
            SegBar(
                items = listOf("over" to "概览", "cfg" to "配置与修订"),
                active = activeTab,
                onSelect = { changeTab(it) },
            )

            if (note.isNotEmpty()) {
                BasicText(note, Modifier.padding(top = 10.dp), style = type(14, 450, c.warnFg))
            }
            if (!changePortPrompt) ErrorBar(actionError)

            val urgent = if (activeTab == "cfg") configError.value.isNotEmpty()
                else bad || logsError.isNotEmpty() || idsError.isNotEmpty()
            var overviewMounted by remember { mutableStateOf(activeTab == "over") }
            Swap(activeTab, immediate = !full || late || urgent) { tab ->
                Column(Modifier.fillMaxWidth()) {
                    if (tab == "over") {
                        DisposableEffect(Unit) {
                            overviewMounted = true
                            onDispose { overviewMounted = false }
                        }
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
                                                enabled = writable && !actionBusy,
                                                onClick = { openChangePort(defaultStart = true) },
                                            )
                                            Pill("修改端口", enabled = writable, onClick = { changeTab("cfg", locate = true) })
                                        }
                                    }

                                    LogBox(snap.log, logOpen)

                                    Pill(
                                        if (logOpen) "只看最后 5 行" else "查看最近 200 行",
                                        onClick = { if (logOpen) closeLog() else logOpen = true },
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
                                                enabled = writable && !actionBusy,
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
                                                onClick = { changeTab("cfg") },
                                                modifier = Modifier.k("blocked.edit"),
                                            )
                                        },
                                    )
                                    full -> Note(
                                        Tone.WARN,
                                        "$prefix。${inst.blocked}。请检查配置后重试。",
                                        Modifier.k(blockedTag),
                                        actions = {
                                            Pill("前往修改配置", onClick = { changeTab("cfg") }, modifier = Modifier.k("blocked.edit"))
                                            if (inst.nextStartAction.isEmpty()) {
                                                Pill(
                                                    if (actionBusy) "重存中…" else "原样重存配置",
                                                    enabled = writable && !actionBusy,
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
                                val ribbonCap = "最近 ${(machine.cachedRange ?: state.prefs.metricRange).label} 的生成吞吐"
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

                        SectionCap("模型标识", action = {
                            if (full && !editingIds) IconBtn(Glyph.EDIT, "编辑模型标识", enabled = writable && !renaming,
                                modifier = Modifier.k("model_ids.edit"), onClick = {
                                    baseIds = inst.modelIds
                                    draftIds = inst.modelIds
                                    newIdInput = ""
                                    idsError = ""
                                    editingIds = true
                                })
                        })
                        Swap(editingIds && full, immediate = !full || idsError.isNotEmpty()) { showIds ->
                            if (showIds) {
                                val requester = remember { FocusRequester() }
                                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (draftIds.isNotEmpty()) {
                                        FlowRow(
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            verticalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            draftIds.forEach { mid ->
                                                Pill(
                                                    text = "$mid ×",
                                                    enabled = !idsBusy,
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
                                            enabled = !idsBusy,
                                            focusRequester = requester,
                                            inputModifier = Modifier.editFocus(requester, editingIds),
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
                                    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp, Alignment.End)) {
                                        Btn("取消", enabled = !idsBusy, onClick = ::closeEdit)
                                        Btn(
                                            if (idsBusy) "保存中…" else "保存模型标识",
                                            kind = BtnKind.MAIN,
                                            enabled = !idsBusy && writable,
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
                                            StaticBadge(mid)
                                        }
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
                                Pill("修改端口", enabled = writable, onClick = { changeTab("cfg", locate = true) }, modifier = Modifier.k("addr.edit_port"))
                                Pill(
                                    "换回环空闲端口",
                                    enabled = writable && !actionBusy,
                                    onClick = { openChangePort(defaultStart = on || bad) },
                                    modifier = Modifier.k("addr.change_port"),
                                )
                                Pill(
                                    "让统一端口接过",
                                    enabled = writable && !actionBusy,
                                    onClick = { adoptBaseRev = inst.revisionId },
                                    modifier = Modifier.k("addr.adopt"),
                                )
                            }
                        }

                        // 非失败状态始终展示「运行日志」入口，展开时若本地无日志则按需拉取最近 200 行
                        if (!bad) {
                            ExpandRow("运行日志", logOpen, {
                                if (logOpen) closeLog() else {
                                    logOpen = true
                                    if (inst.log.isEmpty()) loadLogs()
                                }
                            }, Modifier.k("runlog.toggle"))
                            Fold(open = logOpen, immediate = logsError.isNotEmpty()) {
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
                            active = activeTab == "cfg" && generation != null,
                            pageGeneration = generation,
                            onDirty = { configDirty = it },
                            overviewMounted = overviewMounted,
                            errorState = configError,
                            onSavedRestart = { savedRestart = true },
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
            }
        }

        // 模型标识被占用确认弹窗
        val conflict = takenConflict
        SureSheet(
            open = conflict != null && writable,
            immediate = conflict != null,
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
        ChangePortSheet(
            open = changePortPrompt && writable,
            immediate = changePortPrompt && (inst?.portInUse == true || actionError.isNotEmpty()),
            instanceName = inst?.name.orEmpty(),
            startAfter = changePortStart,
            busy = actionBusy,
            error = actionError,
            onToggleStart = { changePortStart = !changePortStart },
            onDismiss = { if (!actionBusy) { changePortPrompt = false; actionError = "" } },
            onConfirm = {
                if (inst == null || !canWrite() || !changePortPrompt || actionBusy) return@ChangePortSheet
                val startNow = changePortStart
                val frozenRev = changePortRev
                if (frozenRev != inst.revisionId) {
                    actionError = "生产实例配置已更新，请核对后再换端口"
                    return@ChangePortSheet
                }
                actionBusy = true
                scope.launch {
                    try {
                        actionError = ""
                        when (val cfgRes = ops.instanceConfig(machine.id, inst.id)) {
                            is Reply.Ok -> {
                                val serverRev = cfgRes.value.baseRevisionId
                                if (serverRev.isNotEmpty() && frozenRev.isNotEmpty() && serverRev != frozenRev) {
                                    actionError = "生产实例配置已更新，请核对后再换端口"
                                    return@launch
                                }
                            }
                            is Reply.Err -> {
                                actionError = replyErrorMessage(cfgRes)
                                return@launch
                            }
                        }
                        if (!canWrite()) return@launch
                        val r = ops.changePort(machine.id, inst.id, start = startNow)
                        if (generation != nav.pageGeneration) return@launch
                        when (r) {
                            is Reply.Ok -> {
                                changePortPrompt = false
                                configReloadTick++
                                send(Action.ShowSnack("已换到 127.0.0.1 空闲端口"))
                            }
                            is Reply.Err -> actionError = replyErrorMessage(r)
                        }
                    } finally {
                        actionBusy = false
                    }
                }
            },
        )

        // 让统一端口接过确认弹窗
        val adoptRev = adoptBaseRev
        SureSheet(
            open = adoptRev != null && writable,
            label = "让统一端口接过",
            title = "让统一端口接过 ${inst?.name.orEmpty()} 的地址？",
            text = "统一端口将改用 ${inst?.address.orEmpty()}，这个生产实例会换到回环直连地址并重启一次。统一端口将改用该生产实例的密钥设置，所有挂在统一端口上的模型都会共用同一套鉴权，原有统一端口密钥会失效。",
            confirmLabel = "确认接过",
            onDismiss = { adoptBaseRev = null },
            onConfirm = {
                val m = machine ?: return@SureSheet
                val item = inst ?: return@SureSheet
                val rev = adoptRev ?: return@SureSheet
                if (!canWrite() || actionBusy) return@SureSheet
                adoptBaseRev = null
                scope.launch {
                    actionBusy = true
                    try {
                        actionError = ""
                        val ids = item.modelIds.ifEmpty { listOf(item.serviceName.ifEmpty { item.name }) }
                        val r = ops.adoptForward(m.id, item.id, rev, ids)
                        if (generation != nav.pageGeneration) return@launch
                        when (r) {
                            is Reply.Ok -> {
                                send(Action.ShowSnack("已开始接过地址"))
                                nav.openSub(Sub.Tasks)
                            }
                            is Reply.Err -> actionError = replyErrorMessage(r)
                        }
                    } finally {
                        actionBusy = false
                    }
                }
            },
        )

        // 配置/回滚通用确认弹窗
        val cp = confirmPrompt
        SureSheet(
            open = cp != null && writable,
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
        ManualEditDialog(open = mp != null && writable, diff = mp?.diff.orEmpty(),
            onDismiss = { manualEditPrompt = null }, onOverwrite = {
                manualEditPrompt = null
                mp?.onOverwrite?.invoke()
            })
    }
}

@Composable
private fun ChangePortSheet(
    open: Boolean, immediate: Boolean, instanceName: String, startAfter: Boolean, busy: Boolean, error: String,
    onToggleStart: () -> Unit, onDismiss: () -> Unit, onConfirm: () -> Unit,
) {
    val c = LocalColors.current
    ModalSheetFrame(open, "换回环空闲端口", onDismiss, Modifier.k("change_port.sheet"), immediate = immediate, actions = {
        Btn("取消", onClick = onDismiss, enabled = !busy, immediate = true)
        Btn(if (busy) "更换中…" else "确认更换", BtnKind.MAIN, onConfirm, enabled = !busy && error.isEmpty(), immediate = true, modifier = Modifier.k("change_port.confirm"))
    }) {
        BasicText("将 $instanceName 换到回环空闲端口？".wrappable(), style = type(15, 600, c.ink))
        BasicText("监听地址会改为 127.0.0.1 的空闲端口。若生产实例正在运行，换端口会重启并中断当前请求。",
            Modifier.padding(top = 6.dp), style = type(13, 450, c.soft, leading = 1.45f))
        CheckRow("更换后自动启动", checked = startAfter, enabled = !busy, onToggle = onToggleStart, modifier = Modifier.k("change_port.start"))
        ErrorBar(error)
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
    val logScroll = remember(settledOpen) { ScrollState(Int.MAX_VALUE) }
    var manual by remember(settledOpen) { mutableStateOf(false) }
    LaunchedEffect(logScroll) {
        logScroll.interactionSource.interactions.collect { if (it is DragInteraction.Start) manual = true }
    }
    LaunchedEffect(logScroll, manual) {
        if (!manual) snapshotFlow { logScroll.maxValue }.collect { logScroll.scrollTo(it) }
    }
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
