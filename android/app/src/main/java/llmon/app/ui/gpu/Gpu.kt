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
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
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
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import kotlinx.coroutines.launch
import llmon.app.core.Gpu
import llmon.app.core.GpuPref
import llmon.app.core.HostInfo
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
import llmon.app.ui.board.RangeSection
import llmon.app.ui.board.UsageLine
import llmon.app.ui.board.historyEnd
import llmon.app.ui.board.isOffline
import llmon.app.ui.board.neverRead
import llmon.app.ui.board.rangeDirection
import llmon.app.ui.board.woes
import llmon.app.ui.draw.HistoryAxis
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
    var monitorFailure by remember(machine?.id) { mutableIntStateOf(0) }
    val updating = remember(machine?.id) { mutableStateMapOf<String, Boolean>() }
    var reprobing by remember(machine?.id) { mutableStateOf(false) }

    val connected = machine?.isConnected() == true
    val clock = LocalClock.current
    var probedAt by remember(machine?.id) { mutableStateOf<Long?>(null) }
    var hostError by remember(machine?.id) { mutableStateOf("") }
    suspend fun readHost(m: Machine) {
        if (!m.isConnected()) return
        val result = ops.host(m.id)
        hostError = if (result is Reply.Err) replyErrorMessage(result) else ""
    }
    val active = nav.activation(Page.Gpus) != null
    LaunchedEffect(machine?.id, connected, active) { if (machine != null && active) readHost(machine) }

    fun recordGpuPrefs(m: Machine, list: List<GpuPref>) {
        val baseById = m.gpus.associate { it.id to (it.monitored to it.note) }
        gpuPrefSnaps = list.associate { pref ->
            pref.id to (pref to (baseById[pref.id] ?: (pref.monitored to pref.note)))
        }
    }

    suspend fun readGpuSettings(m: Machine) {
        if (m.scope != Scope.FULL) {
            gpuPrefSnaps = emptyMap()
            opsError = ""
            return
        }
        if (!m.isConnected()) return
        opsError = ""
        when (val r = ops.gpuSettings(m.id)) {
            is Reply.Ok -> recordGpuPrefs(m, r.value)
            is Reply.Err -> {
                monitorFailure = 0
                opsError = replyErrorMessage(r)
            }
        }
    }

    LaunchedEffect(machine?.id, machine?.scope, connected, active) {
        if (machine != null && active) readGpuSettings(machine)
    }

    fun triggerReprobe() {
        val m = machine ?: return
        if (!connected || m.scope != Scope.FULL || reprobing) return
        reprobing = true
        scope.launch {
            try {
                hostError = ""
                when (val r = ops.reprobeHost(m.id)) {
                    is Reply.Ok -> {
                        probedAt = clock.millis()
                        send(Action.ShowSnack("已重新探测推理机器硬件"))
                    }
                    is Reply.Err -> hostError = replyErrorMessage(r)
                }
            } finally {
                reprobing = false
            }
        }
    }

    PageColumn(Page.Gpus, onRefresh = {
        send(Action.Retry)
        if (machine != null) {
            scope.launch { readGpuSettings(machine) }
            scope.launch { readHost(machine) }
        }
    }) {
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
                Modifier.align(Alignment.CenterHorizontally).padding(vertical = 36.dp).k("empty.0"),
                style = type(14, 450, c.soft),
            )
            return@PageColumn
        }
        LostSection(machine, onShowAddrs = { nav.openSub(Sub.MachinePage(machine.id)) }, send = send, showCheckLag = false)
        if (machine.neverRead()) return@PageColumn
        key(monitorFailure) {
            ErrorBar(opsError, onRetry = { scope.launch { readGpuSettings(machine) } }, reveal = monitorFailure != 0)
        }
        if (machine.gpus.isEmpty()) {
            BasicText(
                "没有读到显卡",
                Modifier.align(Alignment.CenterHorizontally).padding(vertical = 36.dp).k("empty.0"),
                style = type(14, 450, c.soft),
            )
        } else {
            if (machine.gpus.any { it.parts != null }) RangeSection(machine, state.prefs.metricRange, send)
            val one = machine.gpus.size == 1
            machine.gpus.forEachIndexed { idx, gpu -> key(machine.id, gpu.id) {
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
                                        send(Action.ShowSnack(if (next) "已开启显卡 ${gpu.index} 监控" else "已关闭显卡 ${gpu.index} 监控，不影响推理"))
                                    }
                                    is Reply.Err -> {
                                        monitorFailure++
                                        opsError = replyErrorMessage(r)
                                    }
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
            } }
        }
        val snapshot by remember(machine.id, ops) { ops.state(machine.id) }.collectAsState()
        val host = snapshot.host
        if (host != null || full || hostError.isNotEmpty()) {
            SectionHead("推理机器硬件", modifier = Modifier.padding(top = GroupGap), tag = "cap.0", action = if (!full) null else ({
                Pill(if (reprobing) "探测中…" else "重新探测", busy = reprobing, enabled = connected,
                    onClick = ::triggerReprobe, modifier = Modifier.k("gpu.reprobe"))
            }))
            ErrorBar(hostError, onRetry = { scope.launch { readHost(machine) } })
            if (host != null) HostSpec(machine, host, probedAt, if (machine.gpus.size == 1) {
                2 + (if (full) 1 else 0) + (if (machine.gpus.single().parts == null) 0 else 1)
            } else machine.gpus.size)
        }
    }
}

@Composable
private fun HostSpec(machine: Machine, host: HostInfo, probedAt: Long?, group: Int) {
    val c = LocalColors.current
    val big = LocalDensity.current.fontScale > 1.15f
    val cpu = listOfNotNull(host.cpuModel, host.cpuThreads?.let { "$it 个线程" }).joinToString("，").ifBlank { "不可用" }
    val total = host.memoryBytes ?: machine.memoryTotalBytes
    val memory = listOf(machine.memoryUsedBytes?.let { Words.tenth(it / GiB) }, total?.let { Words.tenth(it / GiB).removeSuffix(".0") })
    val clock = LocalClock.current
    val facts = listOf("处理器" to cpu, "物理内存" to if (memory.all { it == null }) "不可用" else
        memory.joinToString(" / ") { it ?: "不可用" } + " GiB", "上次探测" to (probedAt?.let { Words.clock(it, clock.zone) } ?: "不可用"))
    Group(tag = "group.$group") {
        Column(Modifier.padding(vertical = 6.dp)) {
            facts.forEachIndexed { i, (label, value) ->
                val padding = Modifier.fillMaxWidth().padding(16.dp, 9.dp)
                @Composable fun Label(modifier: Modifier) = BasicText(label, modifier.k("host.key.$i"), style = lineType(14, 22, color = c.soft))
                @Composable fun Value() = BasicText(value, Modifier.k("host.value.$i"), style = lineType(14, 22))
                if (big) Column(padding) { Label(Modifier); Value() }
                else Row(padding, Arrangement.spacedBy(12.dp)) { Label(Modifier.width(88.dp)); Value() }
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
    val tag = "gpu.$idx"
    val gap = if (one) 12.dp else 8.dp
    fun block() = Modifier.padding(top = gap).then(if (one) Modifier.anchor() else Modifier)
    fun group(n: Int) = if (one) "group.$n" else "$tag.group.$n"
    val body: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth().padding(bottom = if (one) 0.dp else 8.dp)) {
            CellGrid(modifier = block(), tag = group(0)) {
                NumCell("功耗", gpu.power?.roundToInt()?.toString(), "W", tag = "$tag.power", color = dimInk)
                NumCell("利用率", gpu.utilization?.let { (it * 100).roundToInt().toString() }, "%", tag = "$tag.util", color = dimInk)
            }
            Group(block(), tag = group(1)) {
                Column {
                    Column(Modifier.padding(16.dp, 14.dp)) {
                        Row(Modifier.fillMaxWidth().height(ceil(20 * fs).dp), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                            BasicText("显存", Modifier.k("$tag.vram.0"), style = lineType(13, 20, color = c.soft))
                            val vramText = if (used != null && total != null) "${Words.gib(used)} / ${Words.gib(total)}" else "不可用"
                            BasicText(vramText, Modifier.k("$tag.vram.1"), style = lineType(13, 20, color = if (over) c.warnFg else dimInk))
                        }
                        VramTrack(gpu, machine, used, free, Modifier.padding(top = 8.dp).k("$tag.track"))
                        if (gpu.parts == null) BasicText("读不到每个实例在这张卡上占多少。", Modifier.padding(top = 8.dp).k("$tag.nosplit"),
                            style = lineType(13, 20, color = c.soft))
                    }
                    if (gpu.parts != null) {
                        @Composable fun Part(id: String, name: String, value: String, color: Color, divider: Boolean, link: Boolean = false) {
                            var bounds by remember { mutableStateOf<Rect?>(null) }
                            val press = rememberPressProgress(link, survivesClick = false, targetKey = id)
                            Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).k("$tag.part.$id")
                                .drawBehind { if (divider) drawRect(c.line, Offset(16.dp.toPx(), 0f), Size(size.width - 32.dp.toPx(), 1.dp.toPx())) }
                                .then(if (link) Modifier.trackBounds { bounds = it }
                                    .semantics { contentDescription = "$name 占显存 $value，查看详情" }
                                    .pressFeedback(press) { onOpenDetail(id, bounds) }.pressFill(press, c.ink.copy(alpha = 0f), c.ink) else Modifier)
                                .padding(16.dp, 4.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                                Box(Modifier.size(12.dp).background(color, RoundedCornerShape(4.dp)))
                                BasicText(name.wrappable(), Modifier.weight(1f).k("$tag.part.$id.name"), style = lineType(15, 22, color = dimInk))
                                BasicText(value, Modifier.widthIn(min = (62 * fs).dp), style = lineType(14, 22, color = c.soft).copy(textAlign = TextAlign.End), softWrap = false)
                                if (link) Icon(Glyph.RIGHT, 16.dp, c.soft)
                            }
                        }
                        Rows(gpu.parts, key = { it.instanceId }) { i, part ->
                            val inst = machine.instances.find { it.id == part.instanceId }
                            Part(part.instanceId, inst?.name ?: part.instanceId, Words.gib(part.bytes), inst?.let { c.lanes[it.color - 1] } ?: c.soft, i > 0, inst != null)
                        }
                        Part("other", "其他程序", gpu.otherBytes?.takeIf { it > 0L }?.let(Words::gib) ?: "不可用", c.soft.copy(alpha = .55f), gpu.parts.isNotEmpty())
                        Part("free", "剩余", free?.let(Words::gib) ?: "不可用", c.line, true)
                    }
                }
            }
            if (gpu.parts == null) {
                Row(Modifier.fillMaxWidth().padding(top = gap), Arrangement.SpaceBetween) {
                    BasicText("最近 ${metricRange.label}", Modifier.k("$tag.plot.0.head.0"), style = lineType(13, 20, color = c.soft))
                    BasicText("不可用", Modifier.k("$tag.plot.0.head.1"), style = lineType(13, 20, color = c.soft))
                }
            } else Group(block(), tag = group(2)) {
                Swap(Triple(metricRange, gpu, machine.historyEnd), key = { it.first }, direction = rangeDirection(metricRange), immediate = late) { (range, card, end) ->
                    Column(Modifier.padding(16.dp, 14.dp)) {
                        repeat(2) { i ->
                            val plot = "$tag.plot.$i"
                            val label = if (i == 0) "利用率" else "温度"
                            Row(Modifier.fillMaxWidth().padding(top = if (i == 0) 0.dp else 16.dp, bottom = 4.dp).height(ceil(20 * fs).dp), Arrangement.SpaceBetween) {
                                BasicText(label, Modifier.k("$plot.head.0"), style = lineType(13, 20, color = c.soft))
                                BasicText(if (i == 0) "100%" else "100°C", Modifier.k("$plot.head.1"), style = lineType(13, 20, color = c.soft))
                            }
                            val mod = Modifier.semantics { contentDescription = "最近 ${range.label}的显卡$label" }.k(plot)
                            if (i == 0) LineChart(card.utilizations, 0.0, 1.0, modifier = mod, offline = late)
                            else LineChart(card.temperatures, 30.0, 100.0, hotAt.toDouble(), mod, late)
                        }
                        HistoryAxis(range, end, late, "$tag.plot.1")
                    }
                }
            }
            if (full) {
                Group(Modifier.padding(top = gap), tag = group(if (gpu.parts == null) 2 else 3)) {
                    SwitchRow("参与监控", monitored, onToggleMonitor, "$tag.monitor", enabled = !late && !monitoringBusy, subtitle = "关掉后不计入汇总")
                    Swap(editingNote, immediate = noteErr.isNotEmpty()) { editing ->
                        if (editing) {
                            val requester = remember { FocusRequester() }
                            InlineEdit(
                                busy = noteLock.busy,
                                focusRequester = requester,
                                inputModifier = Modifier.editFocus(requester, editingNote),
                                value = noteDraft,
                                label = "显卡备注",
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
                                topDivider = false,
                            )
                        } else {
                            val press = rememberPressProgress(!late && !nav.editing, survivesClick = false, targetKey = gpu.id)
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 56.dp)
                                    .semantics { contentDescription = "显卡备注：${note.ifEmpty { "未填写" }}" }
                                    .rowPress(press) {
                                        noteDraft = note
                                        noteErr = ""
                                        noteGeneration++
                                        editingNote = true
                                    }
                                    .k("gpu.$idx.note")
                                    .padding(16.dp, 8.dp),
                                Arrangement.spacedBy(12.dp),
                                Alignment.CenterVertically,
                            ) {
                                BasicText("备注", Modifier.k("gpu.$idx.note.label"), style = lineType(15, 22, 500))
                                BasicText(
                                    note.ifEmpty { "未填写" }.wrappable(),
                                    Modifier.weight(1f).k("gpu.$idx.note.value"),
                                    style = lineType(13, 18, color = c.soft).copy(textAlign = TextAlign.End),
                                )
                                Icon(Glyph.EDIT, 16.dp, c.soft)
                            }
                        }
                    }
                }
            }
        }
    }

    val temperature = gpu.temperature?.roundToInt()
    if (one) {
        Row(Modifier.fillMaxWidth().padding(top = 12.dp).anchor().padding(horizontal = 4.dp), Arrangement.spacedBy(12.dp)) {
            Column(Modifier.weight(1f)) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                    BasicText("显卡 ${gpu.index}", Modifier.height(ceil(24 * fs).dp).k("$tag.name"), style = lineType(17, 24, 600))
                    if (!monitored) StaticBadge("未参与监控", modifier = Modifier.k("$tag.unmonitored"))
                    if (hot) BasicText("超过 ${hotAt}°C", Modifier.k("$tag.over"), style = lineType(13, 20, color = c.warnFg))
                }
                BasicText(gpu.name.wrappable(), Modifier.k("$tag.model"), style = lineType(13, 20, color = c.soft))
            }
            val unitSize = with(density) { (13f * fs).dp.toSp() }
            val ink = if (hot && !late) c.warnFg else dimInk
            BasicText(buildAnnotatedString {
                append(temperature?.toString() ?: "不可用")
                if (temperature != null) withStyle(SpanStyle(if (hot) ink else c.soft, unitSize, FontWeight(450))) { append(" °C") }
            }, Modifier.height((40 * fs).dp).wrapContentHeight(unbounded = true).k("$tag.temp"), style = type(36, 340, ink, 1.1f), softWrap = false)
        }
        body()
    } else {
        val press = rememberPressProgress(targetKey = gpu.id)
        val angle = animateFloatAsState(if (open) 180f else 0f, tween(TURN, easing = FLOW))
        val tempText = temperature?.let { "$it°C" } ?: "温度不可用"
        val powerText = gpu.power?.let { "${it.roundToInt()} W" } ?: "不可用"
        val utilText = gpu.utilization?.let(Words::percent) ?: "不可用"
        val vramText = if (used != null && total != null) "${(used / GiB).roundToLong()} / ${(total / GiB).roundToLong()} GiB" else "不可用"
        Group(Modifier.padding(top = 12.dp).anchor(), tag = "group.$idx") {
            Box(Modifier.fillMaxWidth().heightIn(min = 76.dp).k(tag).semantics {
                contentDescription = "显卡 ${gpu.index} ${gpu.name}，$tempText，$powerText，$utilText，$vramText"
                stateDescription = if (open) "已展开" else "已收起"
            }.pressFeedback(press) {
                if (editingNote) nav.protect { editingNote = false; onToggle() } else onToggle()
            }.pressFill(press, c.ink.copy(alpha = 0f), c.ink).padding(horizontal = 16.dp), Alignment.Center) {
                Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                            BasicText("显卡 ${gpu.index}", Modifier.k("$tag.name"), style = lineType(16, 22, 600, dimInk))
                            BasicText(gpu.name.wrappable(), Modifier.k("$tag.model"), style = lineType(13, 20, color = c.soft))
                            if (!monitored) StaticBadge("未参与监控", modifier = Modifier.k("$tag.unmonitored"))
                        }
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            BasicText(tempText, Modifier.k("$tag.sum.0"), style = lineType(13, 20, 450, if (hot) c.warnFg else c.soft))
                            BasicText(utilText, Modifier.k("$tag.sum.1"), style = lineType(13, 20, color = c.soft))
                            BasicText(vramText, Modifier.k("$tag.sum.2"), style = lineType(13, 20, color = c.soft))
                        }
                    }
                    Box(Modifier.graphicsLayer { rotationZ = angle.value }) { Icon(Glyph.DOWN, 16.dp, c.soft) }
                }
                if (total != null && total > 0 && used != null) UsageLine((used.toFloat() / total).coerceIn(0f, 1f), "$tag.bar",
                    Modifier.align(Alignment.BottomCenter).padding(bottom = 7.dp))
            }
        }
        Fold(open = open, immediate = noteErr.isNotEmpty() || !full && editingNote) { body() }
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
        add(TrackTarget("free", maxOf(0.001f, (free ?: 0L) / GiB.toFloat()), c.line, free = true))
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
        val radius = CornerRadius(4.dp.toPx())
        // 除「剩余」外，每段带着自己后面的 3dp 缝隙一起进出，避免增删段时跳缝。
        val totalGaps = slots.sumOf { if (it.free) 0.0 else (gapPx * it.gap.value.coerceIn(0f, 1f)).toDouble() }.toFloat()
        val usable = (size.width - totalGaps).coerceAtLeast(0f)
        var x = 0f
        for (slot in slots) {
            val w = usable * (slot.weight.value.coerceAtLeast(0f) / totalWeight)
            if (w > 0.1f) drawRoundRect(slot.color, Offset(x, 0f), Size(w, size.height), radius)
            x += w
            if (!slot.free) x += gapPx * slot.gap.value.coerceIn(0f, 1f)
        }
    }
}
