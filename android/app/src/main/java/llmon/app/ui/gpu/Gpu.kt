package llmon.app.ui.gpu

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import llmon.app.core.Gpu
import llmon.app.core.Machine
import llmon.app.core.Words
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.board.LostSection
import llmon.app.ui.board.MachineHead
import llmon.app.ui.board.isOffline
import llmon.app.ui.board.neverRead
import llmon.app.ui.draw.LineChart
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.anchor
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private const val GiB = 1073741824.0

@Composable
fun GpuPage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val machine = state.machine
    PageColumn(Page.Gpus, onRefresh = { send(Action.Retry) }) {
        if (machine == null) return@PageColumn
        val c = LocalColors.current
        var addrsOpen by remember(machine.id) { mutableStateOf(false) }
        val opened = remember(machine.id) { mutableStateMapOf<String, Boolean>() }
        val late = machine.isOffline()
        val dimInk = if (late) c.soft else c.ink

        MachineHead(
            machine = machine,
            many = state.machines.size > 1,
            addrsOpen = addrsOpen,
            onToggleAddrs = { addrsOpen = !addrsOpen },
            onOpenMachines = { nav.machinesMenu(true) },
        )
        if (machine.loading) {
            BasicText(
                "正在连接 ${machine.name}",
                Modifier.padding(vertical = 48.dp).k("empty.0"),
                style = type(14, 450, c.soft),
            )
            return@PageColumn
        }
        LostSection(machine, onShowAddrs = { addrsOpen = true }, send = send, showCheckLag = false)
        if (machine.neverRead()) return@PageColumn
        if (machine.gpus.isEmpty()) {
            BasicText(
                "没有读到显卡",
                Modifier.padding(vertical = 48.dp).k("empty.0"),
                style = type(14, 450, c.soft),
            )
        } else {
            val one = machine.gpus.size == 1
            machine.gpus.forEachIndexed { idx, gpu ->
                GpuCard(
                    idx = idx,
                    gpu = gpu,
                    machine = machine,
                    hotAt = state.prefs.hotAt,
                    late = late,
                    dimInk = dimInk,
                    one = one,
                    open = one || opened[gpu.id] == true,
                    onToggle = { opened[gpu.id] = !(opened[gpu.id] == true) },
                    onOpenDetail = nav::openDetail,
                )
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
    hotAt: Int,
    late: Boolean,
    dimInk: Color,
    one: Boolean,
    open: Boolean,
    onToggle: () -> Unit,
    onOpenDetail: (String, Rect?) -> Unit,
) {
    val c = LocalColors.current
    val density = LocalDensity.current
    val fs = density.fontScale
    val clock = LocalClock.current
    val now = clock.millis()
    val hot = gpu.temperature != null && gpu.temperature >= hotAt
    val used = gpu.usedBytes
    val total = gpu.totalBytes
    val free = if (used != null && total != null) maxOf(0L, total - used) else null

    val body: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth().padding(bottom = 20.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(top = if (one) 16.dp else 0.dp).let { if (one) it.anchor() else it },
                Arrangement.spacedBy(12.dp),
            ) {
                MetricCell("功耗", gpu.power?.roundToInt()?.toString(), "W", "gpu.$idx.power", Modifier.weight(1f), color = dimInk)
                MetricCell("利用率", gpu.utilization?.let { (it * 100).roundToInt().toString() }, "%", "gpu.$idx.util", Modifier.weight(1f), color = dimInk)
            }

            Column(Modifier.fillMaxWidth().padding(top = 22.dp).let { if (one) it.anchor() else it }) {
                Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                    BasicText("显存", Modifier.k("gpu.$idx.vram.0"), style = type(13, 500, c.soft))
                    val vramText = if (used != null && total != null) "${Words.gib(used)} / ${Words.gib(total)}" else "不可用"
                    BasicText(vramText, Modifier.k("gpu.$idx.vram.1"), style = type(14, 450, dimInk))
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
                    for (part in parts) {
                        val inst = machine.instances.find { it.id == part.instanceId }
                        val barColor = inst?.let { c.lanes[it.color - 1] } ?: c.soft
                        val name = inst?.name ?: part.instanceId
                        val source = remember { MutableInteractionSource() }
                        val pressed by source.collectIsPressedAsState()
                        var bounds by remember { mutableStateOf<Rect?>(null) }
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 44.dp)
                                .trackBounds { bounds = it }
                                .edgeLine(c.line, top = false, bottom = true)
                                .background(if (pressed) c.wash else Color.Transparent)
                                .let {
                                    if (inst != null) {
                                        it.semantics { contentDescription = "$name 占显存 ${Words.gib(part.bytes)}，查看详情" }
                                            .clickable(source, null, role = Role.Button) { onOpenDetail(part.instanceId, bounds) }
                                    } else it
                                }
                                .k("gpu.$idx.part.${part.instanceId}")
                                .padding(vertical = 6.dp),
                            Arrangement.spacedBy(10.dp),
                            Alignment.CenterVertically,
                        ) {
                            Box(Modifier.size(12.dp, 3.dp).background(barColor, RoundedCornerShape(2.dp)))
                            BasicText(name.wrappable(), Modifier.weight(1f).k("gpu.$idx.part.${part.instanceId}.name"), style = type(14, 450, dimInk))
                            BasicText(Words.gib(part.bytes), style = type(14, 450, dimInk))
                            if (inst != null) Icon(Glyph.RIGHT, 16.dp, c.soft)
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
                        BasicText(otherText, style = type(14, 450, dimInk))
                    }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 44.dp).k("gpu.$idx.part.free"),
                        Arrangement.spacedBy(10.dp),
                        Alignment.CenterVertically,
                    ) {
                        Box(Modifier.size(12.dp, 1.5.dp).background(c.ink))
                        BasicText("剩余", Modifier.weight(1f).k("gpu.$idx.part.free.name"), style = type(14, 450, dimInk))
                        BasicText(free?.let(Words::gib) ?: "不可用", style = type(14, 450, dimInk))
                    }
                }
            }

            if (gpu.parts == null) {
                Column(Modifier.fillMaxWidth().padding(top = 20.dp)) {
                    Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), Arrangement.SpaceBetween) {
                        BasicText("最近 15 分钟", Modifier.k("gpu.$idx.plot.0.head.0"), style = type(13, 500, c.soft))
                        BasicText("不可用", Modifier.k("gpu.$idx.plot.0.head.1"), style = type(13, 500, c.soft))
                    }
                }
            } else {
                Column(Modifier.fillMaxWidth().padding(top = 20.dp).let { if (one) it.anchor() else it }) {
                    Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), Arrangement.SpaceBetween) {
                        BasicText("利用率", Modifier.k("gpu.$idx.plot.0.head.0"), style = type(13, 500, c.soft))
                        BasicText("100%", Modifier.k("gpu.$idx.plot.0.head.1"), style = type(13, 500, c.soft))
                    }
                    LineChart(
                        gpu.utilizations,
                        0.0,
                        1.0,
                        modifier = Modifier.semantics { contentDescription = "最近 15 分钟的显卡利用率" }
                            .let { if (late) it.alpha(0.55f) else it }
                            .k("gpu.$idx.plot.0"),
                    )
                }
                Column(Modifier.fillMaxWidth().padding(top = 20.dp).let { if (one) it.anchor() else it }) {
                    Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), Arrangement.SpaceBetween) {
                        BasicText("温度", Modifier.k("gpu.$idx.plot.1.head.0"), style = type(13, 500, c.soft))
                        BasicText("100°C", Modifier.k("gpu.$idx.plot.1.head.1"), style = type(13, 500, c.soft))
                    }
                    LineChart(
                        gpu.temperatures,
                        30.0,
                        100.0,
                        limit = hotAt.toDouble(),
                        modifier = Modifier.semantics { contentDescription = "最近 15 分钟的显卡温度" }
                            .let { if (late) it.alpha(0.55f) else it }
                            .k("gpu.$idx.plot.1"),
                    )
                    val axisStyle = type(12, 500, c.soft, leading = 1f)
                    Row(Modifier.fillMaxWidth().padding(top = 6.dp).height(16.dp), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                        BasicText(Words.clock(now - 900_000, clock.zone), Modifier.k("gpu.$idx.plot.1.axis.0"), style = axisStyle)
                        BasicText("现在", Modifier.k("gpu.$idx.plot.1.axis.1"), style = axisStyle)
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
                    BasicText("显卡 ${gpu.index}", style = type(17, 600, c.ink, leading = 1.4f))
                    BasicText(gpu.name.wrappable(), style = type(14, 450, c.soft, leading = 1.412f))
                }
                Column(horizontalAlignment = Alignment.End) {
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
            val source = remember { MutableInteractionSource() }
            val angle by animateFloatAsState(if (open) 180f else 0f, tween(260, easing = flow))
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
                    .clickable(source, null, role = Role.Button, onClick = onToggle)
                    .k("gpu.$idx")
                    .padding(vertical = 12.dp),
                Arrangement.spacedBy(12.dp),
                Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    BasicText(
                        buildAnnotatedString {
                            append("显卡 ${gpu.index}　")
                            withStyle(SpanStyle(fontWeight = FontWeight(450), color = c.soft)) { append(gpu.name.wrappable()) }
                        },
                        Modifier.k("gpu.$idx.name"),
                        style = type(15, 600, dimInk),
                    )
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
            Fold(open = open) { body() }
        }
    }
}

@Composable
private fun VramTrack(gpu: Gpu, machine: Machine, used: Long?, free: Long?, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(4.dp)
    Row(
        modifier.fillMaxWidth().height(12.dp),
        Arrangement.spacedBy(3.dp),
        Alignment.CenterVertically,
    ) {
        val parts = gpu.parts
        if (parts == null) {
            val u = (used ?: 0L).toFloat()
            if (u > 0f) Box(Modifier.weight(u).height(8.dp).background(c.accent, shape))
        } else {
            for (part in parts) {
                if (part.bytes <= 0L) continue
                val inst = machine.instances.find { it.id == part.instanceId }
                val color = inst?.let { c.lanes[it.color - 1] } ?: c.soft
                Box(Modifier.weight(part.bytes.toFloat()).height(8.dp).background(color, shape))
            }
            val other = gpu.otherBytes ?: 0L
            if (other > 0L) Box(Modifier.weight(other.toFloat()).height(8.dp).background(c.soft.copy(alpha = 0.55f), shape))
        }
        val freeWeight = maxOf(0.001f, (free ?: 0L).toFloat())
        Box(Modifier.weight(freeWeight).height(1.5.dp).background(c.ink))
    }
}
