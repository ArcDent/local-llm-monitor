package llmon.app.ui.gpu

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import kotlinx.coroutines.launch
import llmon.app.core.Gpu
import llmon.app.core.GpuPref
import llmon.app.core.Machine
import llmon.app.core.MetricRange
import llmon.app.core.Scope
import llmon.app.core.Words
import llmon.app.net.Reply
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.LocalOps
import llmon.app.ui.Sub
import llmon.app.ui.board.LostSection
import llmon.app.ui.board.MachineHead
import llmon.app.ui.board.PlotAxis
import llmon.app.ui.board.isOffline
import llmon.app.ui.board.neverRead
import llmon.app.ui.board.woes
import llmon.app.ui.draw.LineChart
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.SubmitLock
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.anchor
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.ops.ErrorBar
import llmon.app.ui.ops.SwitchRow
import llmon.app.ui.ops.editFocus
import llmon.app.ui.ops.isConnected
import llmon.app.ui.ops.replyErrorMessage
import llmon.app.ui.ops.rowPress
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private const val GiB = 1073741824.0

@Composable
fun GpuPage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val ops = LocalOps.current
    val machine = state.machine
    val scope = rememberCoroutineScope()

    var gpuPrefSnaps by remember(machine?.id) {
        mutableStateOf<Map<String, Pair<GpuPref, Pair<Boolean, String>>>>(emptyMap())
    }
    var opsError by remember(machine?.id) { mutableStateOf("") }
    val updating = remember(machine?.id) { mutableStateMapOf<String, Boolean>() }
    var reprobing by remember(machine?.id) { mutableStateOf(false) }

    val connected = machine?.isConnected() == true

    fun recordGpuPrefs(m: Machine, list: List<GpuPref>) {
        val baseById = m.gpus.associate { it.id to (it.monitored to it.note) }
        gpuPrefSnaps = list.associate { pref ->
            pref.id to (pref to (baseById[pref.id] ?: (pref.monitored to pref.note)))
        }
    }

    fun loadGpuSettings() {
        val m = machine ?: return
        if (m.scope != Scope.FULL) {
            gpuPrefSnaps = emptyMap()
            opsError = ""
            return
        }
        if (!m.isConnected()) return
        scope.launch {
            opsError = ""
            when (val r = ops.gpuSettings(m.id)) {
                is Reply.Ok -> recordGpuPrefs(m, r.value)
                is Reply.Err -> opsError = replyErrorMessage(r)
            }
        }
    }

    // 仅连接就绪且 FULL 权限自动拉取 gpuSettings，弱权限绝不请求 full 接口。
    LaunchedEffect(machine?.id, machine?.scope, connected) {
        val m = machine ?: return@LaunchedEffect
        if (m.scope != Scope.FULL) {
            gpuPrefSnaps = emptyMap()
            opsError = ""
            return@LaunchedEffect
        }
        if (!connected) return@LaunchedEffect
        opsError = ""
        when (val r = ops.gpuSettings(m.id)) {
            is Reply.Ok -> recordGpuPrefs(m, r.value)
            is Reply.Err -> opsError = replyErrorMessage(r)
        }
    }

    fun triggerReprobe() {
        val m = machine ?: return
        if (m.scope != Scope.FULL || reprobing) return
        scope.launch {
            reprobing = true
            try {
                opsError = ""
                when (val r = ops.reprobeHost(m.id)) {
                    is Reply.Ok -> send(Action.ShowSnack("已重新探测硬件"))
                    is Reply.Err -> opsError = replyErrorMessage(r)
                }
            } finally {
                reprobing = false
            }
        }
    }

    PageColumn(Page.Gpus, onRefresh = { send(Action.Retry); loadGpuSettings() }) {
        if (machine == null) return@PageColumn
        val c = LocalColors.current
        val opened = remember(machine.id) { mutableStateMapOf<String, Boolean>() }
        val late = machine.isOffline()
        val dimInk = if (late) c.soft else c.ink
        val full = machine.scope == Scope.FULL

        MachineHead(
            machine = machine,
            many = state.machines.size > 1,
            onOpenMachines = { nav.machinesMenu(true) },
        )
        if (machine.loading && machine.woes().isEmpty()) {
            BasicText(
                "正在连接 ${machine.name}",
                Modifier.padding(vertical = 48.dp).k("empty.0"),
                style = type(14, 450, c.soft),
            )
            return@PageColumn
        }
        LostSection(machine, onShowAddrs = { nav.openSub(Sub.MachinePage(machine.id)) }, send = send, showCheckLag = false)
        if (machine.neverRead()) return@PageColumn
        ErrorBar(opsError, onRetry = ::loadGpuSettings)
        if (machine.gpus.isEmpty()) {
            BasicText(
                "没有读到显卡",
                Modifier.padding(top = 48.dp, bottom = 12.dp).k("empty.0"),
                style = type(14, 450, c.soft),
            )
            if (full) {
                Pill(
                    if (reprobing) "探测中…" else "重新探测硬件",
                    enabled = connected && !reprobing,
                    onClick = ::triggerReprobe,
                    modifier = Modifier.k("gpu.reprobe"),
                )
            }
        } else {
            val one = machine.gpus.size == 1
            machine.gpus.forEachIndexed { idx, gpu ->
                val snap = gpuPrefSnaps[gpu.id]
                val useSnap = snap != null && snap.second == (gpu.monitored to gpu.note)
                val monitored = if (useSnap) snap.first.monitored else gpu.monitored
                val note = if (useSnap) snap.first.note else gpu.note
                GpuCard(
                    idx = idx,
                    gpu = gpu,
                    machine = machine,
                    monitored = monitored,
                    monitoringBusy = updating[gpu.id] == true,
                    note = note,
                    full = full,
                    hotAt = state.prefs.hotAt,
                    metricRange = machine.cachedRange ?: state.prefs.metricRange,
                    late = late,
                    dimInk = dimInk,
                    one = one,
                    open = one || opened[gpu.id] == true,
                    onToggle = { opened[gpu.id] = !(opened[gpu.id] == true) },
                    onOpenDetail = nav::openDetail,
                    onToggleMonitor = {
                        if (updating[gpu.id] == true) return@GpuCard
                        updating[gpu.id] = true
                        val next = !monitored
                        scope.launch {
                            try {
                                opsError = ""
                                when (val r = ops.updateGpuSetting(machine.id, gpu.id, monitored = next)) {
                                    is Reply.Ok -> {
                                        recordGpuPrefs(machine, r.value)
                                        send(Action.ShowSnack(if (next) "已开启显卡 ${gpu.index} 监控" else "已关闭显卡 ${gpu.index} 监控"))
                                    }
                                    is Reply.Err -> opsError = replyErrorMessage(r)
                                }
                            } finally {
                                updating.remove(gpu.id)
                            }
                        }
                    },
                    onSaveNote = { nextNote ->
                        opsError = ""
                        when (val r = ops.updateGpuSetting(machine.id, gpu.id, note = nextNote)) {
                            is Reply.Ok -> {
                                recordGpuPrefs(machine, r.value)
                                send(Action.ShowSnack("显卡备注已保存"))
                                ""
                            }
                            is Reply.Err -> replyErrorMessage(r)
                        }
                    },
                )
            }
            if (full) {
                Row(
                    Modifier.fillMaxWidth().padding(top = 12.dp),
                    Arrangement.End,
                ) {
                    Pill(
                        if (reprobing) "探测中…" else "重新探测硬件",
                        enabled = connected && !reprobing,
                        onClick = ::triggerReprobe,
                        modifier = Modifier.k("gpu.reprobe"),
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun GpuCard(
    idx: Int,
    gpu: Gpu,
    machine: Machine,
    monitored: Boolean,
    monitoringBusy: Boolean,
    note: String,
    full: Boolean,
    hotAt: Int,
    metricRange: MetricRange,
    late: Boolean,
    dimInk: Color,
    one: Boolean,
    open: Boolean,
    onToggle: () -> Unit,
    onOpenDetail: (String, Rect?) -> Unit,
    onToggleMonitor: () -> Unit,
    onSaveNote: suspend (String) -> String,
) {
    val c = LocalColors.current
    val density = LocalDensity.current
    val fs = density.fontScale
    val hot = gpu.temperature != null && gpu.temperature >= hotAt
    val used = gpu.usedBytes
    val total = gpu.totalBytes
    val over = used != null && total != null && used >= total && total > 0L
    val free = if (used != null && total != null) maxOf(0L, total - used) else null
    var editingNote by remember(machine.id, gpu.id) { mutableStateOf(false) }
    var noteDraft by remember(machine.id, gpu.id) { mutableStateOf("") }
    var noteErr by remember(machine.id, gpu.id) { mutableStateOf("") }

    val nav = LocalNav.current
    val scope = rememberCoroutineScope()
    val noteLock = remember(gpu.id) { SubmitLock() }
    var noteGeneration by remember(gpu.id) { mutableLongStateOf(0L) }
    if (editingNote && full) DisposableEffect(noteDraft != note) {
        nav.setEditor { editingNote = false }
        nav.dirty = noteDraft != note
        onDispose { nav.setEditor(null); nav.dirty = false }
    }
    LaunchedEffect(full) { if (!full) { editingNote = false; noteDraft = "" } }
    val body: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth().padding(bottom = 20.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(top = if (one) 16.dp else 0.dp).let { if (one) it.anchor() else it },
                Arrangement.spacedBy(12.dp),
            ) {
                MetricCell("功耗", gpu.power?.roundToInt()?.toString(), "W", "gpu.$idx.power", Modifier.weight(1f), color = dimInk)
                MetricCell("利用率", gpu.utilization?.let { (it * 100).roundToInt().toString() }, "%", "gpu.$idx.util", Modifier.weight(1f), color = dimInk)
            }

            Column(Modifier.fillMaxWidth().padding(top = 20.dp).let { if (one) it.anchor() else it }) {
                Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                    BasicText("显存", Modifier.k("gpu.$idx.vram.0"), style = type(13, 500, c.soft))
                    val vramText = if (used != null && total != null) "${Words.gib(used)} / ${Words.gib(total)}" else "不可用"
                    BasicText(vramText, Modifier.k("gpu.$idx.vram.1"), style = type(14, 450, if (over) c.warnFg else dimInk))
                }
                VramTrack(
                    gpu,
                    machine,
                    used,
                    free,
                    Modifier.padding(top = 6.dp, bottom = 4.dp).let { if (late) it.alpha(0.55f) else it }.k("gpu.$idx.track"),
                )
                val parts = gpu.parts
                if (parts == null) {
                    BasicText(
                        "每个实例在这张卡上占多少，现在读不到。",
                        Modifier.k("gpu.$idx.nosplit"),
                        style = type(13, 450, c.soft, leading = 1.54f),
                    )
                } else {
                    val numMod = Modifier.widthIn(min = (62f * fs).dp)
                    val numStyle = type(14, 450, dimInk).copy(textAlign = TextAlign.End)
                    key(machine.id, gpu.id) {
                        Rows(parts, key = { it.instanceId }) { _, part ->
                            val inst = machine.instances.find { it.id == part.instanceId }
                            val barColor = inst?.let { c.lanes[it.color - 1] } ?: c.soft
                            val name = inst?.name ?: part.instanceId
                            var bounds by remember { mutableStateOf<Rect?>(null) }
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 44.dp)
                                    .trackBounds { bounds = it }
                                    .edgeLine(c.line, top = false, bottom = true)
                                    .let {
                                        if (inst != null) {
                                            it.semantics { contentDescription = "$name 占显存 ${Words.gib(part.bytes)}，查看详情" }
                                                .rowPress(rememberPressProgress(survivesClick = false, targetKey = inst.id)) { onOpenDetail(part.instanceId, bounds) }
                                        } else it
                                    }
                                    .k("gpu.$idx.part.${part.instanceId}")
                                    .padding(vertical = 6.dp),
                                Arrangement.spacedBy(10.dp),
                                Alignment.CenterVertically,
                            ) {
                                Box(Modifier.size(12.dp, 3.dp).background(barColor, RoundedCornerShape(2.dp)))
                                BasicText(name.wrappable(), Modifier.weight(1f).k("gpu.$idx.part.${part.instanceId}.name"), style = type(14, 450, dimInk))
                                BasicText(Words.gib(part.bytes), numMod, style = numStyle, maxLines = 1, softWrap = false)
                                if (inst != null) Icon(Glyph.RIGHT, 16.dp, c.soft)
                            }
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 44.dp)
                            .edgeLine(c.line, top = false, bottom = true)
                            .k("gpu.$idx.part.other"),
                        Arrangement.spacedBy(10.dp),
                        Alignment.CenterVertically,
                    ) {
                        Box(Modifier.size(12.dp, 3.dp).background(c.soft, RoundedCornerShape(2.dp)))
                        BasicText("其他程序", Modifier.weight(1f).k("gpu.$idx.part.other.name"), style = type(14, 450, dimInk))
                        val otherText = gpu.otherBytes?.takeIf { it > 0L }?.let(Words::gib) ?: "不可用"
                        BasicText(otherText, numMod, style = numStyle, maxLines = 1, softWrap = false)
                    }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 44.dp).k("gpu.$idx.part.free"),
                        Arrangement.spacedBy(10.dp),
                        Alignment.CenterVertically,
                    ) {
                        Box(Modifier.size(12.dp, 1.5.dp).background(c.ink))
                        BasicText("剩余", Modifier.weight(1f).k("gpu.$idx.part.free.name"), style = type(14, 450, dimInk))
                        BasicText(free?.let(Words::gib) ?: "不可用", numMod, style = numStyle, maxLines = 1, softWrap = false)
                    }
                }
            }

            if (gpu.parts == null) {
                Column(Modifier.fillMaxWidth().padding(top = 20.dp)) {
                    Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), Arrangement.SpaceBetween) {
                        BasicText("最近 ${metricRange.label}", Modifier.k("gpu.$idx.plot.0.head.0"), style = type(13, 500, c.soft))
                        BasicText("不可用", Modifier.k("gpu.$idx.plot.0.head.1"), style = type(13, 500, c.soft))
                    }
                }
            } else {
                Column(Modifier.fillMaxWidth().padding(top = 18.dp).let { if (one) it.anchor() else it }) {
                    Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), Arrangement.SpaceBetween) {
                        BasicText("利用率", Modifier.k("gpu.$idx.plot.0.head.0"), style = type(13, 500, c.soft))
                        BasicText("100%", Modifier.k("gpu.$idx.plot.0.head.1"), style = type(13, 500, c.soft))
                    }
                    LineChart(
                        gpu.utilizations,
                        0.0,
                        1.0,
                        modifier = Modifier.semantics { contentDescription = "最近 ${metricRange.label}的显卡利用率" }
                            .let { if (late) it.alpha(0.55f) else it }
                            .k("gpu.$idx.plot.0"),
                    )
                }
                Column(Modifier.fillMaxWidth().padding(top = 18.dp).let { if (one) it.anchor() else it }) {
                    Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), Arrangement.SpaceBetween) {
                        BasicText("温度", Modifier.k("gpu.$idx.plot.1.head.0"), style = type(13, 500, c.soft))
                        BasicText("100°C", Modifier.k("gpu.$idx.plot.1.head.1"), style = type(13, 500, c.soft))
                    }
                    LineChart(
                        gpu.temperatures,
                        30.0,
                        100.0,
                        limit = hotAt.toDouble(),
                        modifier = Modifier.semantics { contentDescription = "最近 ${metricRange.label}的显卡温度" }
                            .let { if (late) it.alpha(0.55f) else it }
                            .k("gpu.$idx.plot.1"),
                    )
                    PlotAxis(machine, metricRange, "gpu.$idx.plot.1")
                }
            }

            if (full) {
                Column(
                    Modifier.fillMaxWidth().padding(top = 18.dp).edgeLine(c.line, top = true),
                ) {
                    SwitchRow(
                        label = "参与监控",
                        subtitle = "关闭后不计入看板显卡汇总，不影响推理",
                        checked = monitored,
                        enabled = !late && !monitoringBusy,
                        onToggle = onToggleMonitor,
                        modifier = Modifier.k("gpu.$idx.monitor"),
                    )
                    Swap(editingNote, immediate = noteErr.isNotEmpty()) { editing ->
                        if (editing) {
                            val requester = remember { FocusRequester() }
                            InlineEdit(
                                busy = noteLock.busy,
                                focusRequester = requester,
                                inputModifier = Modifier.editFocus(requester, editingNote),
                                value = noteDraft,
                                label = "备注",
                                error = noteErr,
                                onChange = { noteDraft = it; noteErr = "" },
                                onCancel = { editingNote = false; noteErr = "" },
                                onSave = {
                                    if (late || !editingNote) return@InlineEdit
                                    val edit = noteGeneration
                                    noteLock.launch(scope) {
                                        val err = onSaveNote(noteDraft.trim())
                                        if (!editingNote || edit != noteGeneration) return@launch
                                        noteErr = err
                                        if (err.isEmpty()) editingNote = false
                                    }
                                },
                                topDivider = true,
                            )
                        } else {
                            val press = rememberPressProgress(!late && !nav.editing, survivesClick = false, targetKey = gpu.id)
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 56.dp)
                                    .edgeLine(c.line, top = true)
                                    .semantics { contentDescription = "显卡备注：${note.ifEmpty { "未填写" }}" }
                                    .rowPress(press) {
                                        noteDraft = note
                                        noteErr = ""
                                        noteGeneration++
                                        editingNote = true
                                    }
                                    .k("gpu.$idx.note")
                                    .padding(vertical = 8.dp),
                                Arrangement.spacedBy(10.dp),
                                Alignment.CenterVertically,
                            ) {
                                BasicText("备注", Modifier.k("gpu.$idx.note.label"), style = type(14, 500, c.ink))
                                BasicText(
                                    note.ifEmpty { "未填写" }.wrappable(),
                                    Modifier.weight(1f).k("gpu.$idx.note.value"),
                                    style = type(13, 450, c.soft).copy(textAlign = TextAlign.End),
                                )
                                Icon(Glyph.EDIT, 16.dp, c.soft)
                            }
                        }
                    }
                }
            }
        }
    }

    if (one) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth().padding(top = 6.dp).anchor(),
                Arrangement.spacedBy(16.dp),
                Alignment.Top,
            ) {
                Column(Modifier.weight(1f).k("gpu.$idx.name")) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        BasicText("显卡 ${gpu.index}", style = type(17, 600, c.ink, leading = 1.4f))
                        if (!monitored) Box(Modifier.k("gpu.$idx.unmonitored")) { StaticBadge("未参与监控") }
                    }
                    val subName = if (note.isNotEmpty()) "${gpu.name} · $note" else gpu.name
                    BasicText(subName.wrappable(), style = type(14, 450, c.soft, leading = 1.412f))
                }
                // 一直留出温度加过热提示两行的高度，提示出现时下面不动。
                Column(Modifier.heightIn(min = ((28f * 1.14f + 13f * 1.6f) * fs).dp), horizontalAlignment = Alignment.End) {
                    val unitSize = with(density) { (13f * fs).dp.toSp() }
                    BasicText(
                        if (gpu.temperature == null) buildAnnotatedString { append("不可用") }
                        else buildAnnotatedString {
                            append(gpu.temperature.roundToInt().toString())
                            withStyle(SpanStyle(fontSize = unitSize, fontWeight = FontWeight(500))) { append(" °C") }
                        },
                        Modifier.k("gpu.$idx.temp"),
                        style = type(28, 340, dimInk, leading = 1.14f),
                        maxLines = 1,
                        softWrap = false,
                    )
                    if (hot) {
                        Row(
                            Modifier.k("gpu.$idx.over"),
                            Arrangement.spacedBy(4.dp),
                            Alignment.CenterVertically,
                        ) {
                            Icon(Glyph.ALERT, 13.dp, c.warnFg)
                            BasicText("超过 ${hotAt}°C", style = type(13, 600, c.warnFg, leading = 1.6f))
                        }
                    }
                }
            }
            body()
        }
    } else {
        Column(Modifier.fillMaxWidth().anchor()) {
            if (idx > 0) Box(Modifier.fillMaxWidth().height(1.dp).background(c.line))
            val press = rememberPressProgress(targetKey = gpu.id)
            val angle by animateFloatAsState(if (open) 180f else 0f, tween(260, easing = FLOW))
            val tempText = when {
                gpu.temperature == null -> "温度不可用"
                hot -> "${gpu.temperature.roundToInt()}°C，超过 ${hotAt}°C"
                else -> "${gpu.temperature.roundToInt()}°C"
            }
            val powerText = gpu.power?.let { "${it.roundToInt()} W" } ?: "不可用"
            val utilText = gpu.utilization?.let(Words::percent) ?: "不可用"
            val vramText = if (used != null && total != null) "${(used / GiB).roundToLong()} / ${(total / GiB).roundToLong()} GiB" else "不可用"
            Row(
                Modifier.fillMaxWidth().heightIn(min = 72.dp)
                    .semantics {
                        contentDescription = "显卡 ${gpu.index} ${gpu.name}，$tempText，$powerText，$utilText，$vramText"
                        stateDescription = if (open) "已展开" else "已收起"
                    }
                    .rowPress(press) {
                        if (editingNote) nav.protect { editingNote = false; onToggle() } else onToggle()
                    }
                    .k("gpu.$idx")
                    .padding(vertical = 12.dp),
                Arrangement.spacedBy(12.dp),
                Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        BasicText(
                            buildAnnotatedString {
                                append("显卡 ${gpu.index}　")
                                withStyle(SpanStyle(fontWeight = FontWeight(450), color = c.soft)) { append(gpu.name.wrappable()) }
                            },
                            Modifier.k("gpu.$idx.name"),
                            style = type(15, 600, dimInk),
                        )
                        if (!monitored) Box(Modifier.k("gpu.$idx.unmonitored")) { StaticBadge("未参与监控") }
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Row(Modifier.k("gpu.$idx.sum.0"), verticalAlignment = Alignment.CenterVertically) {
                            if (hot) Icon(Glyph.ALERT, 12.dp, c.warnFg)
                            BasicText(tempText, style = type(13, 450, if (hot) c.warnFg else c.soft))
                        }
                        BasicText(powerText, Modifier.k("gpu.$idx.sum.1"), style = type(13, 450, c.soft))
                        BasicText(utilText, Modifier.k("gpu.$idx.sum.2"), style = type(13, 450, c.soft))
                        BasicText(vramText, Modifier.k("gpu.$idx.sum.3"), style = type(13, 450, c.soft))
                    }
                }
                Box(Modifier.rotate(angle)) { Icon(Glyph.DOWN, 16.dp, c.soft) }
            }
            Fold(open = open, immediate = noteErr.isNotEmpty() || !full && editingNote) { body() }
        }
    }
}

private data class TrackTarget(val key: String, val weight: Float, val color: Color, val free: Boolean = false)

private class TrackSlot(
    val key: String,
    color: Color,
    val free: Boolean,
    initialWeight: Float,
    initialGap: Float,
) {
    var color by mutableStateOf(color)
    val weight = Animatable(initialWeight)
    val gap = Animatable(initialGap)
    var targetWeight = initialWeight
    var exiting = false
}

@Composable
private fun VramTrack(gpu: Gpu, machine: Machine, used: Long?, free: Long?, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val instant = rememberCoroutineScope().speedScale == 0f
    val targets = buildList {
        val parts = gpu.parts
        if (parts == null) {
            val u = (used ?: 0L) / GiB.toFloat()
            if (u > 0f) add(TrackTarget("used", u, c.accent))
        } else {
            for (part in parts) {
                if (part.bytes <= 0L) continue
                val inst = machine.instances.find { it.id == part.instanceId }
                val color = inst?.let { c.lanes[it.color - 1] } ?: c.soft
                add(TrackTarget("part:${part.instanceId}", part.bytes / GiB.toFloat(), color))
            }
            val other = (gpu.otherBytes ?: 0L) / GiB.toFloat()
            if (other > 0f) add(TrackTarget("other", other, c.soft.copy(alpha = 0.55f)))
        }
        add(TrackTarget("free", maxOf(0.001f, (free ?: 0L) / GiB.toFloat()), c.ink, free = true))
    }

    val slots = remember(machine.id, gpu.id) {
        mutableStateListOf<TrackSlot>().apply {
            targets.forEach { add(TrackSlot(it.key, it.color, it.free, it.weight, 1f)) }
        }
    }

    // 合并新旧段：新出现的段从 0 长出来，消失的段留在原位收到 0 再去掉。
    val targetKeys = remember(targets) { targets.map { it.key to it.weight } }
    Snapshot.withoutReadObservation {
        if (instant) {
            val same = slots.size == targets.size && slots.indices.all {
                slots[it].key == targets[it].key && !slots[it].exiting && slots[it].weight.value == targets[it].weight
            }
            if (!same) {
                slots.clear()
                targets.forEach { slots.add(TrackSlot(it.key, it.color, it.free, it.weight, 1f)) }
            }
            slots.forEachIndexed { i, slot -> slot.color = targets[i].color }
        } else {
            val existing = slots.associateBy { it.key }
            val liveKeys = targets.mapTo(HashSet()) { it.key }
            val exitingBefore = mutableMapOf<String, MutableList<TrackSlot>>()
            val oldList = slots.toList()
            for (i in oldList.indices) {
                val s = oldList[i]
                if (s.key !in liveKeys) {
                    s.exiting = true
                    s.targetWeight = 0f
                    val anchor = oldList.subList(i + 1, oldList.size).firstOrNull { it.key in liveKeys }?.key ?: "free"
                    exitingBefore.getOrPut(anchor) { mutableListOf() }.add(s)
                }
            }
            val merged = buildList {
                for (t in targets) {
                    exitingBefore[t.key]?.let(::addAll)
                    val prev = existing[t.key]
                    if (prev != null) {
                        prev.color = t.color
                        prev.targetWeight = t.weight
                        prev.exiting = false
                        add(prev)
                    } else {
                        add(TrackSlot(t.key, t.color, t.free, initialWeight = 0f, initialGap = 0f).apply {
                            targetWeight = t.weight
                        })
                    }
                }
            }
            if (merged.size != slots.size || merged.indices.any { merged[it] !== slots[it] }) {
                slots.clear()
                slots.addAll(merged)
            }
        }
    }

    LaunchedEffect(machine.id, gpu.id, targetKeys, instant) {
        if (instant) return@LaunchedEffect
        val spec = tween<Float>(TURN, easing = FLOW)
        for (slot in slots.toList()) {
            launch {
                val wJob = launch { slot.weight.animateTo(slot.targetWeight, spec) }
                val gJob = launch { slot.gap.animateTo(if (slot.exiting) 0f else 1f, spec) }
                wJob.join()
                gJob.join()
                if (slot.exiting) slots.remove(slot)
            }
        }
    }

    Canvas(modifier.fillMaxWidth().height(12.dp)) {
        val totalWeight = slots.sumOf { it.weight.value.coerceAtLeast(0f).toDouble() }.toFloat()
        if (totalWeight <= 0f) return@Canvas
        val gapPx = 3.dp.toPx()
        val barH = 8.dp.toPx()
        val freeH = 1.5.dp.toPx()
        val radius = CornerRadius(4.dp.toPx())
        // 除「剩余」外，每段带着自己后面的 3dp 缝隙一起进出，避免增删段时跳缝。
        val totalGaps = slots.sumOf { if (it.free) 0.0 else (gapPx * it.gap.value.coerceIn(0f, 1f)).toDouble() }.toFloat()
        val usable = (size.width - totalGaps).coerceAtLeast(0f)
        var x = 0f
        for (slot in slots) {
            val w = usable * (slot.weight.value.coerceAtLeast(0f) / totalWeight)
            if (w > 0.1f) {
                if (slot.free) {
                    drawRect(slot.color, Offset(x, (size.height - freeH) / 2f), Size(w, freeH))
                } else {
                    drawRoundRect(slot.color, Offset(x, (size.height - barH) / 2f), Size(w, barH), radius)
                }
            }
            x += w
            if (!slot.free) x += gapPx * slot.gap.value.coerceIn(0f, 1f)
        }
    }
}
