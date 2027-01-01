package llmon.app.ui.board

import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import llmon.app.core.*
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.frame.*
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

/** 取未裁切的正文终高；手指滚动会取消这次补滚。 */
@Composable
internal fun Modifier.revealOnBoard(target: Any?, closingAbove: Int = 0): Modifier {
    if (target == null) return this
    val scroll = LocalNav.current.scrolls[Page.Dash] ?: return this
    val dock = LocalDockController.current
    val density = LocalDensity.current
    val inset = LocalInsets.current.top
    val dragging by scroll.interactionSource.collectIsDraggedAsState()
    val layout = remember(target) { CompletableDeferred<Rect>() }
    LaunchedEffect(layout) {
        val bounds = layout.await()
        val top = bounds.top - closingAbove
        val min = with(density) { maxOf(inset, 44.dp).toPx() }
        val bottom = scroll.viewportSize - dock.obstruction - with(density) { 8.dp.toPx() }
        val over = minOf(top - min, maxOf(0f, top + bounds.height - bottom))
        if (over == 0f || dragging) return@LaunchedEffect
        val from = scroll.value
        val end = from + ceil(over).toInt()
        if (speedScale == 0f) scroll.scrollTo(end) else scroll.scroll {
            animate(0f, over, animationSpec = tween(TURN, easing = FLOW)) { cur, _ ->
                scrollBy(((from + cur).roundToInt() - scroll.value).toFloat())
            }
            if (scroll.value != end) {
                withFrameNanos { }
                scrollBy((end - scroll.value).toFloat())
            }
        }
    }
    return onGloballyPositioned { coords ->
        if (!layout.isCompleted) layout.complete(Rect(coords.positionInRoot(), Size(coords.size.width.toFloat(), coords.size.height.toFloat())))
    }
}

private data class RowTarget(
    val machine: String, val page: Long, val id: String, val invocation: String, val revision: String,
    val revisionNumber: Int?, val status: RunState?, val scope: Scope, val ops: Set<Op>, val offline: Boolean, val busy: Boolean,
)

private data class RowRead(val row: Board.Row, val stacked: Boolean, val ops: Set<Op>, val read: String,
                           val note: Boolean, val ink: Color, val onRail: Boolean)

@Composable
internal fun InstanceRow(
    row: Board.Row, machine: Machine, state: AppState, dimInk: Color, stacked: Boolean,
    onRail: Boolean, divider: Boolean, onPress: () -> Unit, allowTap: () -> Boolean, onOpen: (Rect?) -> Unit, send: (Action) -> Unit,
) {
    val id = row.instance.id
    val c = LocalColors.current
    val nav = LocalNav.current
    val dock = LocalDockController.current
    val current = machine.instances.firstOrNull { it.id == id }
    val ops = current?.let { Control.allowed(it, machine.scope, quick = true) }.orEmpty()
    val ask = state.ask?.takeIf { it.instanceId == id && nav.place.page() == Page.Dash }
    val busy = id in state.checking || id in state.doing
    val target = RowTarget(machine.id, nav.pageGeneration, id, current?.invocationId.orEmpty(), current?.revisionId.orEmpty(),
        current?.revision, current?.state, machine.scope, ops, machine.isOffline() || state.network == Network.NONE, busy)
    val checking = id in state.checking
    val note = state.notes[id].orEmpty()
    val message = when {
        checking -> "正在核对状态"
        id in state.doing -> state.doing.getValue(id).doing
        note.isNotEmpty() -> note
        row.instance.needsReview -> "等待人工核对，暂时不能启停。"
        else -> row.instance.blocked.ifEmpty { row.instance.warning }
    }
    val body = RowRead(row, stacked, ops, message, message.isNotEmpty() && !busy, dimInk, onRail)
    val latest by rememberUpdatedState(target)
    val latestBody by rememberUpdatedState(body)
    val start by rememberUpdatedState(onPress)
    val allowed by rememberUpdatedState(allowTap)
    var held by remember { mutableStateOf<Pair<RowTarget, RowRead>?>(null) }
    var cancelled by remember { mutableStateOf(false) }
    val region = remember { arrayOf(Rect.Zero) }
    // 一次手势失效后，即使状态变回来也不恢复点击资格。
    if (held != null && held?.first != target) SideEffect { cancelled = true }
    fun valid() = !cancelled && (held == null || held?.first == latest) && allowed() &&
        nav.pageGeneration == latest.page && nav.place == llmon.app.ui.Place() && !nav.popups.covered
    val enabled = current != null && !cancelled && (held == null || held?.first == target)
    val shown = held?.second ?: body
    val canAct = enabled && !busy && !target.offline
    val open: (Rect?) -> Unit = { if (enabled && valid()) onOpen(it) }
    val request: (Op) -> Unit = { op ->
        if (canAct && valid() && op in latest.ops) {
            dock.handoff = (state.ask ?: dock.handoff?.first)?.let { it to id }
            send(Action.Request(id, op))
        }
    }
    val active = (dock.handoff?.first ?: ask)?.takeIf { it.instanceId == id && it.op in ops && !target.offline }
    var asked by remember { mutableStateOf<Op?>(null) }
    LaunchedEffect(active, busy, target.offline, machine.scope) {
        if (active == null && asked != null && !busy && !target.offline && machine.scope != Scope.READ) {
            delay((TURN * speedScale).toLong())
        }
        asked = active?.op
    }
    val highlighted = if (busy || target.offline || machine.scope == Scope.READ) null else active?.op ?: asked
    Box(Modifier.fillMaxWidth().k("inst.$id")
        .then(if (highlighted == null) Modifier else Modifier.background(srgbLerp(c.surfaceElevated, c.accent, .07f)))
        .drawBehind { if (divider) drawRect(c.line, Offset(16.dp.toPx(), 0f), Size(size.width - 32.dp.toPx(), 1.dp.toPx())) }
        .onGloballyPositioned { coords ->
            region[0] = Rect(coords.positionInRoot(), Size(coords.size.width.toFloat(), coords.size.height.toFloat()))
        }.pointerInput(id) {
            awaitEachGesture {
                awaitFirstDown(false, PointerEventPass.Initial)
                val original = region[0]
                held = latest to latestBody
                start()
                try {
                    while (true) {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        if (original != region[0] || event.changes.size > 1) cancelled = true
                        val e = awaitPointerEvent(PointerEventPass.Final)
                        if (e.changes.none { it.pressed } || e.changes.any { it.isConsumed && it.position != it.previousPosition }) break
                    }
                } finally {
                    held = null
                    cancelled = false
                }
            }
        }) {
        val inst = shown.row.instance
        Tall(Triple(inst.state, shown.ops, shown.stacked), immediate = inst.state == RunState.FAILED || shown.note,
            modifier = Modifier.fillMaxWidth()) {
            if (shown.stacked) Column(Modifier.fillMaxWidth()) {
                RowDetail(shown, enabled, Modifier.fillMaxWidth(), open)
                if (shown.ops.isNotEmpty()) Row(Modifier.fillMaxWidth().freshIn().padding(start = 31.dp, end = 16.dp, bottom = 12.dp),
                    Arrangement.spacedBy(8.dp)) {
                    QuickActions(shown, canAct, highlighted, state.doing[id], request)
                }
            } else Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                RowDetail(shown, enabled, Modifier.weight(1f), open)
                if (shown.ops.isNotEmpty()) Row(Modifier.freshIn().padding(end = 10.dp)) {
                    QuickActions(shown, canAct, highlighted, state.doing[id], request)
                }
            }
        }
    }
}

@Composable
private fun RowScope.QuickActions(read: RowRead, enabled: Boolean, asked: Op?, doing: Op?, request: (Op) -> Unit) {
    val inst = read.row.instance
    @Composable fun action(op: Op) {
        val restart = op == Op.RESTART
        val label = "${op.label} ${inst.name}"
        val tag = "inst.${inst.id}." + if (restart) "restart" else "stop"
        val can = enabled && op in read.ops
        val active = asked == op
        if (read.stacked) Btn(op.label, if (restart) BtnKind.NORMAL else BtnKind.DANGER,
            { request(op) }, enabled = can, asked = active, busy = doing == op,
            modifier = Modifier.weight(1f).height(44.dp).semantics { contentDescription = label }.k(tag)
                .then(if (active && restart) Modifier.border(1.5.dp, LocalColors.current.warn, CircleShape) else Modifier))
        else IconBtn(if (restart) Glyph.RESTART else Glyph.STOP, label, { request(op) }, can,
            modifier = Modifier.k(tag), asked = active, busy = doing == op)
    }
    if (Op.STOP in read.ops) action(Op.RESTART)
    action(if (Op.ABORT in read.ops) Op.ABORT else Op.STOP)
}

@Composable
private fun RowDetail(read: RowRead, enabled: Boolean, modifier: Modifier, open: (Rect?) -> Unit) {
    val c = LocalColors.current
    val inst = read.row.instance
    val tag = "inst.${inst.id}"
    val running = inst.state == RunState.RUNNING
    val failed = inst.state == RunState.FAILED
    val bar = when { running -> c.lanes[inst.color - 1]; failed -> c.bad; else -> c.frame }
    val press = rememberPressProgress(enabled, survivesClick = false, targetKey = inst.id)
    val density = LocalDensity.current
    val fs = density.fontScale
    var metrics by remember(inst.id, read.stacked, density) { mutableStateOf(IntSize.Zero) }
    var bounds by remember { mutableStateOf<Rect?>(null) }
    Box(modifier.heightIn(min = if (running || failed) 72.dp else 60.dp).trackBounds { bounds = it }
        .semantics { contentDescription = "${inst.name}，${inst.state.label}，查看详情" }
        .pressFeedback(press) { open(bounds) }.k("$tag.open")
        .pressFill(press, c.ink.copy(alpha = 0f), c.ink)
        .drawBehind {
            val h = if (running) 40.dp.toPx() else 32.dp.toPx()
            drawRoundRect(bar, Offset(16.dp.toPx(), (size.height - h) / 2), Size(3.dp.toPx(), h), CornerRadius(2.dp.toPx()))
        }.padding(end = 10.dp).padding(vertical = if (running) 10.dp else 8.dp), Alignment.CenterStart) {
        Box(Modifier.align(Alignment.CenterEnd)) { Icon(Glyph.RIGHT, 16.dp, c.soft) }
        BoxWithConstraints(Modifier.padding(start = 31.dp, end = 20.dp).fillMaxWidth()) {
            val style = lineType(16, 22, 600, if (running) read.ink else c.soft)
            val small = lineType(13, 20, color = c.soft)
            val measure = rememberTextMeasurer()
            val width = constraints.maxWidth
            val name = remember(inst.name, style, width) { measure.shortName(inst.name, style, width + with(density) { 1.dp.roundToPx() }) }
            val folded = measure.measure(name, style, softWrap = false).size.width + measure.measure(inst.state.label, small).size.width +
                with(density) { 30.dp.roundToPx() } > width
            val line = ceil(20 * fs).dp
            @Composable fun Status() {
                StateLabel(inst.state, Modifier.k("$tag.state"))
                if (inst.revisionPending) Box(Modifier.k("$tag.pending").semantics(mergeDescendants = true) {}) {
                    StaticBadge("待重启生效", StaticTone.WARN)
                }
            }
            Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(2.dp)) {
                FlowRow(Modifier.fillMaxWidth().heightIn(min = ceil(22 * fs).dp), horizontalArrangement = Arrangement.spacedBy(9.dp),
                    itemVerticalAlignment = Alignment.CenterVertically) {
                    BasicText(name.wrappable(), Modifier.k("$tag.name"), style = style)
                    if (!folded) Status()
                }
                val gen = when {
                    !running || read.onRail -> null
                    read.row.idle -> "空闲"
                    inst.generation == null -> "不可用"
                    else -> "${read.row.generation} tok/s"
                }
                val queue = "排队 ${read.row.queued ?: "不可用"}"
                val vram = "显存 ${read.row.vram ?: "不可用"}"
                val genStyle = lineType(13, 20, 600, read.ink)
                val inline = folded && running && !inst.revisionPending && with(density) {
                    val status = measure.measure(inst.state.label, small).size.width + 27.dp.roundToPx()
                    val rate = if (gen == null) 0 else measure.measure(gen, genStyle).size.width + 10.dp.roundToPx()
                    status + rate + measure.measure(queue, small).size.width + 10.dp.roundToPx() + measure.measure(vram, small).size.width <= width
                }
                Column(Modifier.freshIn()) {
                    if (folded && !inline) Row(Modifier.heightIn(min = line), Arrangement.spacedBy(10.dp)) { Status() }
                    if (running && read.read.isEmpty()) {
                        FlowRow(Modifier.fillMaxWidth().onSizeChanged { metrics = it }.heightIn(min = line),
                            horizontalArrangement = Arrangement.spacedBy(10.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                            if (inline) Status()
                            if (gen != null) BasicText(gen, Modifier.k("$tag.gen"), style = genStyle)
                            BasicText(queue, Modifier.k("$tag.queue"), style = small.copy(color = if (inst.queueAlert) c.warnFg else c.soft))
                            BasicText(vram, Modifier.k("$tag.vram"), style = small)
                        }
                    } else {
                        val text = read.read.ifEmpty { when (inst.state) {
                            RunState.STARTING -> read.row.spent ?: "启动中，可以离开"
                            RunState.FAILED -> inst.shortReason.ifEmpty { inst.reason }
                            else -> inst.reason.ifEmpty { read.row.stopped.orEmpty() }
                        } }
                        val min = if (read.read == "正在核对状态" && metrics.width == width) with(density) { metrics.height.toDp() } else 0.dp
                        val ink = when { failed -> c.badFg; read.note -> c.warnFg; else -> c.soft }
                        FlowRow(Modifier.heightIn(min = min), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            if (inline) Status()
                            if (text.isNotEmpty()) BasicText(text.wrappable(), Modifier.k("$tag.read"), style = small.copy(color = ink))
                        }
                    }
                }
            }
        }
    }
}
