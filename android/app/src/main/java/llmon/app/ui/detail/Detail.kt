package llmon.app.ui.detail

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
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
import llmon.app.core.RunState
import llmon.app.core.Words
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.Tab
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
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private class FailSnap(val reason: String, val log: List<String>)
private class RibbonSnap(val series: List<Double?>, val color: Color, val live: Boolean, val late: Boolean)
private class MetricsSnap(
    val ttftValue: String?,
    val ttftUnit: String,
    val ttftWhy: String,
    val kvValue: String?,
    val kvWhy: String,
)

@Composable
fun DetailPage(instanceId: String, state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val machine = state.machine
    val inst = machine?.instances?.find { it.id == instanceId }
    var logOpen by remember(instanceId) { mutableStateOf(false) }
    val failedNow = inst?.state == RunState.FAILED

    LaunchedEffect(instanceId, failedNow) { if (failedNow) logOpen = false }
    BackHandler(enabled = failedNow && logOpen) { logOpen = false }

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
        val note = state.notes[inst.id].orEmpty()

        val backLabel = if (nav.place.tab == Tab.GPU) "返回显卡" else "返回看板"
        Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
            BackBar(backLabel) { if (bad && logOpen) logOpen = false else nav.back() }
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
        // 样式稿未画详情页过期的样子，直接复用看板的连不上/密钥失效提示。
        LostSection(machine, onShowAddrs = null, send = send, showCheckLag = false)

        Column(Modifier.fillMaxWidth().padding(top = 4.dp)) {
            BasicText(inst.name.wrappable(), Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            val fs = LocalDensity.current.fontScale
            Row(
                Modifier.padding(top = 2.dp).heightIn(min = (4.3f + 17.7f * fs).dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                StateLabel(inst.state, Modifier.align(Alignment.Top).k("state"))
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
            }
        }

        if (note.isNotEmpty()) {
            BasicText(note, Modifier.padding(top = 10.dp), style = type(14, 450, c.warnFg))
        }

        val fail = if (bad) FailSnap(inst.reason.ifEmpty { inst.shortReason }, inst.log) else null
        val ribbon = if (hist) RibbonSnap(inst.series, c.lanes[inst.color - 1], on, late) else null
        val metrics = if (hist || on) {
            val ttft = if (on && inst.ttftMs != null) Words.millis(inst.ttftMs) else null
            val kv = if (on && inst.kvRatio != null) (inst.kvRatio * 100).roundToInt().toString() else null
            MetricsSnap(
                ttftValue = ttft?.first,
                ttftUnit = ttft?.second.orEmpty(),
                ttftWhy = if (inst.ttftWithQueue) "含排队时间" else "不含排队时间",
                kvValue = kv,
                kvWhy = inst.kvNote,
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
                Note(Tone.WARN, "$prefix。${inst.blocked}。请在网页处理后重试。", Modifier.k(blockedTag))
            }

            Held(ribbon, Modifier.fillMaxWidth()) { cur ->
                Column(Modifier.fillMaxWidth()) {
                    Spacer(Modifier.height(26.dp))
                    Ribbon(
                        series = cur.series,
                        color = cur.color,
                        live = cur.live,
                        modifier = Modifier.semantics { contentDescription = "最近 15 分钟的生成吞吐" }
                            .let { if (cur.late) it.alpha(0.55f) else it }
                            .k("ribbon"),
                    )
                    BasicText("最近 15 分钟的生成吞吐", Modifier.padding(top = 4.dp).k("ribbon.cap"), style = type(13, 450, c.soft))
                }
            }

            // 首 token 延迟与 KV 缓存保持 hist || on 条件不变，停止 15 分钟清空时随曲线一同平滑收起。
            Held(metrics, Modifier.fillMaxWidth()) { cur ->
                Row(Modifier.fillMaxWidth().padding(top = 16.dp), Arrangement.spacedBy(12.dp)) {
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
            }
        }

        Column(Modifier.fillMaxWidth().padding(top = 36.dp)) {
            BasicText("基本信息", Modifier.k("facts.title"), style = type(17, 600, c.ink, leading = 1.4f))
            Spacer(Modifier.height(10.dp))
            val facts = listOf(
                "框架版本" to inst.framework.ifEmpty { "不可用" },
                "模型" to inst.model.ifEmpty { "不可用" },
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
