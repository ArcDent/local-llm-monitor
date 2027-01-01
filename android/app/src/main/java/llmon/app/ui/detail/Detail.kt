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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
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
import llmon.app.ui.frame.DockPortAction
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.SubmitLock
import llmon.app.ui.frame.mix
import llmon.app.ui.ops.*
import llmon.app.ui.parts.*
import llmon.app.ui.parts.CheckRow
import llmon.app.ui.settings.AddressMenu
import llmon.app.ui.theme.*

private fun Modifier.toEdges() = layout { item, limits ->
    val edge = PageEdge.roundToPx()
    val child = item.measure(limits.copy(maxWidth = limits.maxWidth + 2 * edge))
    layout(child.width - 2 * edge, child.height) { child.place(-edge, 0) }
}

@Composable
fun DetailPage(instanceId: String, state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val machine = state.machine
    val inst = machine?.instances?.find { it.id == instanceId }
    val latestInst by rememberUpdatedState(inst)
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
    var actionFailure by remember(instanceId) { mutableIntStateOf(0) }
    fun showFailure(failure: Reply.Err) {
        actionError = replyErrorMessage(failure)
        actionFailure++
    }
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
    var changePortFrom by remember(instanceId) { mutableStateOf<Instance?>(null) }
    val changePortPrompt = changePortFrom != null
    var changePortStart by remember(instanceId) { mutableStateOf(false) }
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
            changePortFrom = null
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
        actionFailure = 0
        changePortFrom = item
        changePortStart = defaultStart
    }

    if (writable && !actionBusy && generation != null) DockPortAction(instanceId) {
        if (canWrite() && !actionBusy) openChangePort(true)
    }
    var menuAnchor by remember(instanceId) { mutableStateOf<Rect?>(null) }
    LaunchedEffect(writable, activeTab) { menuAnchor = null }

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
                        showFailure(cfgRes)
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
                            showFailure(patchRes)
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
            Swap(renaming && full, immediate = !full || renameErr.isNotEmpty()) { showEditor ->
                if (showEditor) {
                    Column {
                        BackBar(backLabel, "显示名称") { nav.back() }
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
                    }
                } else {
                    val rename: @Composable () -> Unit = {
                        IconBtn(Glyph.EDIT, "修改显示名称", enabled = writable && !editingIds,
                            modifier = Modifier.k("rename"), onClick = {
                                renameText = inst.name
                                renameErr = ""
                                renameGeneration++
                                renaming = true
                            })
                    }
                    BackBar(backLabel, inst.name, right = if (full) rename else null) { nav.back() }
                }
            }
            FlowRow(Modifier.fillMaxWidth().heightIn(min = 28.dp).padding(start = 34.dp, end = 4.dp, bottom = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
                itemVerticalAlignment = Alignment.CenterVertically) {
                StateLabel(inst.state, Modifier.k("state"))
                val since = when {
                    on && inst.since != null -> "已运行 ${Words.ago(inst.since, now)}"
                    inst.state == RunState.STARTING && inst.startedAt != null -> "已用 ${Words.spent(inst.startedAt, now)}，可以离开"
                    inst.state == RunState.STOPPED && inst.since != null -> "停了 ${Words.ago(inst.since, now)}"
                    else -> null
                }
                if (since != null) BasicText(since, Modifier.k("since"), style = lineType(13, 20, color = c.soft))
                if (inst.revisionPending) StaticBadge("配置已改，重启生效", StaticTone.WARN, Modifier.k("pending"))
                if (late) Row(Modifier.k("head.fresh"), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                    Icon(Glyph.BROKEN, 14.dp, c.warnFg)
                    BasicText(machine.freshness(clock.zone), style = lineType(13, 20, 600, c.warnFg))
                }
            }
            LostSection(machine, onShowAddrs = null, send = send, showCheckLag = false)
            UnderlineTabs(listOf("概览", "配置与修订"), if (activeTab == "over") 0 else 1, {
                val next = if (it == 0) "over" else "cfg"
                if (next != activeTab) changeTab(next)
            }, Modifier.padding(top = 4.dp))
            if (inst.needsReview) Note(Tone.WARN, "等待人工核对，暂时不能启停。", Modifier.padding(top = 12.dp))
            val warning = note.ifEmpty { inst.warning }
            if (warning.isNotEmpty() && warning != inst.reason) Note(Tone.WARN, warning, Modifier.padding(top = 12.dp))
            if (!changePortPrompt) key(actionFailure) { ErrorBar(actionError, reveal = actionFailure != 0) }

            val urgent = if (activeTab == "cfg") configError.value.isNotEmpty()
                else bad || logsError.isNotEmpty() || idsError.isNotEmpty()
            var overviewMounted by remember { mutableStateOf(activeTab == "over") }
            Swap(activeTab, Modifier.toEdges(), immediate = !full || late || urgent) { tab ->
                Column(Modifier.fillMaxWidth().padding(horizontal = PageEdge)) {
                    if (tab == "over") {
                        DisposableEffect(Unit) {
                            overviewMounted = true
                            onDispose { overviewMounted = false }
                        }
                        key(machine.id, inst.id) {
                            Held(inst.takeIf { bad }, arrive = Arrive.NOW) { failed ->
                                val fill = Brush.horizontalGradient(0f to c.bad, .5f to c.bad, .5f to c.bannerBadBg,
                                    1f to c.bannerBadBg, endX = with(LocalDensity.current) { 8.dp.toPx() })
                                Column(Modifier.fillMaxWidth().padding(top = 12.dp).k("fail")
                                    .background(fill, RoundedCornerShape(18.dp)).padding(20.dp, 14.dp, 16.dp, 10.dp)) {
                                    BasicText(failed.reason.ifEmpty { failed.shortReason }.wrappable(), style = type(14, 500))
                                    if (failed.portInUse && !full) BasicText("换端口需要「完全」权限的管理密钥。",
                                        Modifier.padding(top = 4.dp), style = lineType(13, 20, color = c.soft))
                                    if (failed.log.isNotEmpty()) {
                                        Spacer(Modifier.height(10.dp))
                                        LogBox(failed.log, logOpen, c.surfaceElevated)
                                        Pill(if (logOpen) "只看最后 5 行" else "看最近 200 行", expanded = logOpen,
                                            onClick = { if (logOpen) closeLog() else logOpen = true },
                                            modifier = Modifier.k("log.more"), textModifier = Modifier.k("log.more.text"))
                                    }
                                }
                            }

                            if (inst.blocked.isNotEmpty()) {
                                Spacer(Modifier.height(12.dp))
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

                            Held(inst.takeIf { hist }, Modifier.fillMaxWidth()) { cur ->
                                val caption = "最近 ${(machine.cachedRange ?: state.prefs.metricRange).label}的生成吞吐"
                                Column(Modifier.fillMaxWidth().padding(top = 16.dp)) {
                                    Ribbon(cur.series, if (late) c.soft else c.lanes[cur.color - 1], cur.state == RunState.RUNNING,
                                        Modifier.toEdges().height(96.dp).semantics { contentDescription = caption }.k("ribbon"))
                                    BasicText(caption, Modifier.padding(4.dp, 4.dp, 4.dp, 10.dp).k("ribbon.cap"),
                                        style = lineType(13, 20, color = c.soft))
                                }
                            }
                            Held(inst.takeIf { hist || on }, Modifier.fillMaxWidth()) { cur ->
                                Readings(cur, late, if (hist) Modifier else Modifier.padding(top = 16.dp))
                            }
                        }
                        val accessGroup = if (hist || on) 2 else 0
                        SectionHead("访问", modifier = Modifier.padding(top = GroupGap), tag = "cap.0")
                        Group(tag = "group.$accessGroup") {
                            Row(Modifier.fillMaxWidth().padding(16.dp, 8.dp, 8.dp, 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                                Column(Modifier.weight(1f)) {
                                    BasicText("直连地址", Modifier.k("addr.label"), style = lineType(13, 20, color = c.soft))
                                    BasicText(inst.address.ifEmpty { "不可用" }, Modifier.padding(top = 1.dp).k("addr.value"),
                                        style = type(14, leading = 1.6f).copy(fontFamily = FontFamily.Monospace))
                                }
                                if (full) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Pill("修改端口", enabled = writable, onClick = { changeTab("cfg", locate = true) },
                                        modifier = Modifier.k("addr.edit_port"))
                                    var bounds by remember { mutableStateOf(Rect.Zero) }
                                    IconBtn(Glyph.MORE, "直连地址的更多操作", { menuAnchor = bounds }, enabled = writable && !actionBusy,
                                        modifier = Modifier.trackBounds { bounds = it }.k("addr.more"))
                                }
                            }
                            Swap(editingIds && full, Modifier.padding(16.dp, 8.dp), immediate = !full || idsError.isNotEmpty()) { showIds ->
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
                                    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                                        Column(Modifier.weight(1f)) {
                                            BasicText("模型标识", Modifier.k("model_ids.label"), style = lineType(13, 20, color = c.soft))
                                            if (inst.modelIds.isEmpty()) BasicText("没有挂到统一端口", style = lineType(15, 22))
                                            else FlowRow(Modifier.padding(top = 5.dp), horizontalArrangement = Arrangement.spacedBy(6.dp),
                                                verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                                inst.modelIds.forEach { mid -> StaticBadge(mid, modifier = Modifier.k("model_ids.chip.$mid")) }
                                            }
                                        }
                                        if (full) Pill("编辑", enabled = writable && !renaming,
                                            modifier = Modifier.k("model_ids.edit").semantics { contentDescription = "编辑模型标识" }, onClick = {
                                                baseIds = inst.modelIds
                                                draftIds = inst.modelIds
                                                newIdInput = ""
                                                idsError = ""
                                                editingIds = true
                                            })
                                    }
                                }
                            }
                        }
                        if (!bad) {
                            Spacer(Modifier.height(GroupGap))
                            Group(tag = "group.${accessGroup + 1}") {
                                MoreRow("运行日志", logOpen, {
                                    if (logOpen) closeLog() else {
                                        logOpen = true
                                        if (inst.log.isEmpty()) loadLogs()
                                    }
                                }, tag = "runlog.toggle") {
                                    if (logsError.isEmpty()) Column(Modifier.padding(16.dp, 14.dp)) {
                                        val logs = inst.log.ifEmpty { fetchedLogs.orEmpty() }
                                        when {
                                            logsLoading -> BusyNote("正在读取运行日志…")
                                            logs.isNotEmpty() -> LogBox(logs, open = true)
                                            else -> BasicText("暂无日志", style = type(color = c.soft))
                                        }
                                    }
                                }
                                if (logOpen && logsError.isNotEmpty()) ErrorBar(logsError, onRetry = ::loadLogs)
                            }
                        }
                        Facts(inst, machine, accessGroup + if (bad) 1 else 2)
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
                            onShowManualEdit = { manualEditPrompt = it },
                            onShowConfirm = { confirmPrompt = it },
                        )
                    }
                }
            }
        }

        AddressMenu(menuAnchor.takeIf { writable && !actionBusy }, { menuAnchor = null }) {
            MenuItem({
                menuAnchor = null
                if (canWrite()) openChangePort(inst?.state == RunState.RUNNING)
            }, Modifier.k("addr.change_port")) { BasicText("换回环空闲端口", style = lineType(15, 22, 500)) }
            if (inst?.state == RunState.RUNNING && !inst.address.startsWith("127.0.0.1:")) {
                MenuItem({
                    menuAnchor = null
                    if (canWrite()) adoptBaseRev = inst.revisionId
                }, Modifier.k("addr.adopt")) { BasicText("让统一端口接过", style = lineType(15, 22, 500)) }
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
            instance = inst,
            startAfter = changePortStart,
            busy = actionBusy,
            error = actionError,
            onToggleStart = { changePortStart = !changePortStart },
            onDismiss = { if (!actionBusy) { changePortFrom = null; actionError = "" } },
            onConfirm = {
                val frozen = changePortFrom ?: return@ChangePortSheet
                if (inst == null || !canWrite() || actionBusy) return@ChangePortSheet
                val startNow = changePortStart
                val frozenRev = frozen.revisionId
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
                        val latest = latestInst ?: return@launch
                        if (startNow && (latest.state != frozen.state || latest.invocationId != frozen.invocationId)) {
                            actionError = "生产实例的状态刚变过，请核对后再换端口。"
                            return@launch
                        }
                        val r = ops.changePort(machine.id, inst.id, start = startNow)
                        if (generation != nav.pageGeneration) return@launch
                        when (r) {
                            is Reply.Ok -> {
                                changePortFrom = null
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
            label = "由统一端口接过地址",
            title = "让统一端口接过 ${inst?.address.orEmpty()}？",
            text = "统一端口将改用 ${inst?.address.orEmpty()}，这个生产实例会换到回环直连地址并重启一次。统一端口将改用该生产实例的密钥设置，所有挂在统一端口上的模型都会共用同一套鉴权，原有统一端口密钥会失效。",
            confirmLabel = "确认接过",
            danger = false,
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
                            is Reply.Err -> showFailure(r)
                        }
                    } finally {
                        actionBusy = false
                    }
                }
            },
        )

        // 配置与回退修订的确认弹窗
        val cp = confirmPrompt
        SureSheet(
            open = cp != null && writable,
            label = cp?.label.orEmpty(),
            title = cp?.title.orEmpty(),
            text = cp?.text.orEmpty(),
            confirmLabel = cp?.confirmLabel.orEmpty(),
            danger = cp?.danger == true,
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
private fun Readings(inst: Instance, late: Boolean, modifier: Modifier) {
    val live = inst.takeIf { it.state == RunState.RUNNING }
    val c = LocalColors.current
    val color = if (late) c.soft else c.ink
    val ttft = live?.ttftMs?.let(Words::millis)
    val itl = live?.itlMs?.let(Words::millis)
    Column(modifier, verticalArrangement = Arrangement.spacedBy(10.dp)) {
        CellGrid(tag = "group.0") {
            NumCell("生成速度", live?.generationSpeed?.let(Words::tenth), "tok/s", tag = "speed", color = color)
            NumCell("首 token 延迟", ttft?.first, ttft?.second.orEmpty(), if (inst.ttftWithQueue) "含排队时间" else "不含排队时间", "ttft", color)
            NumCell("KV 缓存占用", live?.kvRatio?.let { (it * 100).roundToInt().toString() }, "%", inst.kvNote, "kv", color)
            NumCell("token 间隔", itl?.first, itl?.second.orEmpty(), tag = "itl", color = color)
        }
        CellGrid(3, tag = "group.1") {
            NumCell("显存", live?.vramBytes?.let { Words.tenth(it / 1073741824.0) }, "GiB", tag = "res.vram", color = color)
            NumCell("内存", live?.memoryBytes?.let { Words.tenth(it / 1073741824.0) }, "GiB", tag = "res.memory", color = color)
            NumCell("CPU", live?.cpuCores?.let(Words::tenth), "核", tag = "res.cpu", color = color)
        }
    }
}

@Composable
private fun Facts(inst: Instance, machine: Machine, group: Int) {
    val large = LocalDensity.current.fontScale > 1.15f
    val c = LocalColors.current
    val order = machine.instances.takeWhile { it.id != inst.id }.count { it.autostart } + 1
    val facts = listOf(
        "服务名" to inst.serviceName.ifEmpty { inst.name },
        "框架版本" to inst.framework.ifEmpty { "不可用" },
        "模型权重" to inst.model.ifEmpty { "不可用" },
        "修订" to (inst.revision?.let { "#$it" } ?: "不可用"),
        "重启次数" to (inst.restarts?.let { "$it 次" } ?: "不可用"),
        "开机自启" to if (inst.autostart) "第 $order 个启动" else "手动启动",
    )
    SectionHead("基本信息", modifier = Modifier.padding(top = GroupGap), tag = "cap.1")
    Group(tag = "group.$group") {
        Column(Modifier.padding(vertical = 6.dp)) {
            facts.forEachIndexed { i, (name, value) ->
                val row = Modifier.fillMaxWidth().padding(16.dp, 9.dp)
                val label = Modifier.k("facts.key.$i")
                val keyStyle = lineType(14, 22, color = c.soft)
                val text = value.wrappable()
                if (large) Column(row) {
                    BasicText(name, label, style = keyStyle)
                    BasicText(text, Modifier.k("facts.value.$i"), style = lineType(14, 22))
                } else Row(row, Arrangement.spacedBy(12.dp)) {
                    BasicText(name, label.width(88.dp), style = keyStyle)
                    BasicText(text, Modifier.weight(1f).k("facts.value.$i"), style = lineType(14, 22))
                }
            }
        }
    }
}

@Composable
private fun ChangePortSheet(
    open: Boolean, immediate: Boolean, instance: Instance?, startAfter: Boolean, busy: Boolean, error: String,
    onToggleStart: () -> Unit, onDismiss: () -> Unit, onConfirm: () -> Unit,
) {
    val c = LocalColors.current
    val running = instance?.state == RunState.RUNNING
    val confirm = when {
        busy -> "正在更换"
        !startAfter -> "确认更换"
        running -> "更换并重启"
        else -> "更换并启动"
    }
    ModalSheetFrame(open, "换回环空闲端口", onDismiss, Modifier.k("change_port.sheet"), immediate = immediate, actions = {
        Btn("取消", onClick = onDismiss, enabled = !busy, immediate = true, small = true, modifier = Modifier.weight(1f))
        Btn(confirm, BtnKind.MAIN, onConfirm, enabled = error.isEmpty(), busy = busy, small = true,
            immediate = true, modifier = Modifier.weight(1.35f).k("change_port.confirm"))
    }) {
        BasicText("给 ${instance?.name.orEmpty()} 换一个空闲端口？".wrappable(), style = lineType(18, 24, 600))
        val impact = if (instance != null && running && startAfter) {
            "重启时${Ask(instance.id, Op.RESTART, instance.processing, instance.queued).impact()}。"
        } else ""
        BasicText("会改用 127.0.0.1 上的空闲端口，其他机器要经统一端口才能访问。$impact",
            Modifier.padding(top = 6.dp), style = lineType(14, 22, color = c.soft))
        CheckRow(if (running) "更换后立即重启" else "更换后立即启动", on = startAfter, enabled = !busy,
            onToggle = onToggleStart, modifier = Modifier.k("change_port.start"))
        ErrorBar(error)
    }
}

@Composable
private fun LogBox(lines: List<String>, open: Boolean, background: Color = LocalColors.current.well) {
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
    // 初始值给大数，首次测量时 ScrollState 会自动收到 maxValue，展开落地即停在末尾。
    val logScroll = remember(settledOpen) { ScrollState(Int.MAX_VALUE) }
    var manual by remember(settledOpen) { mutableStateOf(false) }
    LaunchedEffect(logScroll) {
        logScroll.interactionSource.interactions.collect { if (it is DragInteraction.Start) manual = true }
    }
    LaunchedEffect(logScroll, manual) {
        if (!manual) snapshotFlow { logScroll.maxValue }.collect { logScroll.scrollTo(it) }
    }
    val logShape = RoundedCornerShape(12.dp)
    val style = type(12, 400, c.ink, leading = 1.6f).copy(fontFamily = FontFamily.Monospace, letterSpacing = .0025.em)
    val targetH = with(density) { 260.dp.roundToPx() }
    val fallbackShortH = with(density) { 120.dp.roundToPx() }

    val boxMod = Modifier.fillMaxWidth()
        .k("log")
        .clip(logShape)
        .background(background, logShape)

    BoxWithConstraints {
        val measure = rememberTextMeasurer()
        val width = constraints.maxWidth - with(density) { 24.dp.roundToPx() }
        // 路径放不下时从下一行开始，避免把目录名接在上一句的末尾。
        val logText = remember(lines, showFull, width, style) {
            (if (showFull) lines else lines.takeLast(5)).joinToString("\n") { line ->
                val path = line.indexOf(" /")
                if (path > 0 && measure.measure(line, style, softWrap = false).size.width > width)
                    line.replaceRange(path, path + 1, "\n") else line
            }.wrappable()
        }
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
}
