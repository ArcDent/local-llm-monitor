package llmon.app.ui.board

import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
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
        val min = with(density) { inset.toPx() }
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
                           val note: Boolean, val ink: Color)

@Composable
internal fun InstanceRow(
    row: Board.Row, machine: Machine, state: AppState, dimInk: Color, stacked: Boolean,
    onPress: () -> Unit, allowTap: () -> Boolean, onOpen: (Rect?) -> Unit, send: (Action) -> Unit,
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
        else -> row.instance.blocked
    }
    val body = RowRead(row, stacked, ops, message, note.isNotEmpty() || row.instance.blocked.isNotEmpty(), dimInk)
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
    val highlight = if (ask != null && !busy && !target.offline && machine.scope != Scope.READ)
        srgbMixOver(c.page, c.accent, if (c === Colors.dark) .12f else .075f) else null
    Box(Modifier.fillMaxWidth().edgeLine(c.line, top = false, bottom = true).k("inst.$id")
        .then(if (highlight == null) Modifier else Modifier.background(highlight, RoundedCornerShape(8.dp)))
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
        if (shown.stacked) Column(Modifier.fillMaxWidth()) {
            RowDetail(shown, enabled, highlight, Modifier.fillMaxWidth(), open)
            if (shown.ops.isNotEmpty()) Row(Modifier.fillMaxWidth().padding(start = 11.dp)
                .edgeLine(c.line).padding(top = 9.dp, bottom = 8.dp), Arrangement.spacedBy(6.dp, Alignment.End)) {
                QuickActions(shown, canAct, request)
            }
        } else Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            RowDetail(shown, enabled, highlight, Modifier.weight(1f), open)
            if (shown.ops.isNotEmpty()) {
                Spacer(Modifier.padding(horizontal = 6.dp).size(1.dp, 32.dp).background(c.frame))
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) { QuickActions(shown, canAct, request) }
            }
        }
    }
}

@Composable
private fun QuickActions(read: RowRead, enabled: Boolean, request: (Op) -> Unit) {
    val inst = read.row.instance
    @Composable fun action(op: Op) {
        val restart = op == Op.RESTART
        val label = "${op.label} ${inst.name}"
        val tag = "inst.${inst.id}." + if (restart) "restart" else "stop"
        val can = enabled && op in read.ops
        if (read.stacked) Btn(op.label, if (restart) BtnKind.NORMAL else BtnKind.DANGER,
            { request(op) }, enabled = can, modifier = Modifier.widthIn(min = if (op == Op.ABORT) 100.dp else 76.dp)
                .semantics { contentDescription = label }.k(tag))
        else IconBtn(if (restart) Glyph.RESTART else Glyph.STOP, label, { request(op) }, can, modifier = Modifier.k(tag))
    }
    if (Op.STOP in read.ops) action(Op.RESTART)
    action(if (Op.ABORT in read.ops) Op.ABORT else Op.STOP)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RowDetail(read: RowRead, enabled: Boolean, highlight: Color?, modifier: Modifier, open: (Rect?) -> Unit) {
    val c = LocalColors.current
    val inst = read.row.instance
    val tag = "inst.${inst.id}"
    val running = inst.state == RunState.RUNNING
    val bar = if (running) c.lanes[inst.color - 1] else c.frame
    val press = rememberPressProgress(enabled, survivesClick = false, targetKey = inst.id)
    val density = LocalDensity.current
    val fs = density.fontScale
    var metrics by remember(inst.id, read.stacked, density) { mutableStateOf(IntSize.Zero) }
    var bounds by remember { mutableStateOf<Rect?>(null) }
    Box(modifier.heightIn(min = if (read.stacked) 117.dp else 72.dp).trackBounds { bounds = it }
        .semantics { contentDescription = "${inst.name}，${inst.state.label}，查看详情" }
        .pressFeedback(press) { open(bounds) }.k("$tag.open")
        .then(if (highlight != null) Modifier.background(srgbMixOver(highlight, c.wash, c.wash.alpha * press.value), RoundedCornerShape(8.dp))
            else Modifier.background(c.wash.copy(alpha = c.wash.alpha * press.value)))
        .drawBehind {
            drawRoundRect(bar, Offset(0f, 10.dp.toPx()), Size(3.dp.toPx(), size.height - 20.dp.toPx()), CornerRadius(1.5.dp.toPx()))
        }.padding(start = 11.dp, end = 4.dp, top = 10.dp, bottom = 10.dp), Alignment.CenterStart) {
        Box(Modifier.align(Alignment.CenterEnd)) { Icon(Glyph.RIGHT, 16.dp, c.soft) }
        Column(Modifier.padding(end = 22.dp).fillMaxWidth(), Arrangement.spacedBy(2.dp)) {
            BoxWithConstraints(Modifier.fillMaxWidth()) {
                val style = type(15, 600, read.ink, 22f / 15)
                val measure = rememberTextMeasurer()
                val width = constraints.maxWidth
                val name = remember(inst.name, style, width) {
                    val short = measure.shortName(inst.name, style, (width * 1.88).toInt())
                    val result = measure.measure(short.wrappable(), style, constraints = androidx.compose.ui.unit.Constraints(maxWidth = width))
                    if (result.lineCount <= 2) short.wrappable() else measure.shortName(inst.name, style, width)
                }
                BasicText(name, Modifier.heightIn(min = ceil(22 * fs).dp).k("$tag.name"), style = style, maxLines = 2)
            }
            FlowRow(Modifier.fillMaxWidth().heightIn(min = ceil(22 * fs).dp), horizontalArrangement = Arrangement.spacedBy(6.dp),
                itemVerticalAlignment = Alignment.CenterVertically) {
                StateLabel(inst.state, Modifier.k("$tag.state"))
                if (inst.revisionPending) Box(Modifier.k("$tag.pending").semantics(mergeDescendants = true) {}) {
                    StaticBadge("待重启生效", StaticTone.WARN)
                }
            }
            val small = type(13, 450, c.soft, 20f / 13)
            if (running && read.read.isEmpty()) {
                FlowRow(Modifier.fillMaxWidth().onSizeChanged { metrics = it }.heightIn(min = ceil(20 * fs).dp), horizontalArrangement = Arrangement.spacedBy(8.dp),
                    itemVerticalAlignment = Alignment.CenterVertically) {
                    val gen = when {
                        read.row.idle -> "空闲"
                        inst.generation == null -> "不可用"
                        else -> "${read.row.generation} tok/s"
                    }
                    BasicText(gen, Modifier.k("$tag.gen"), style = type(15, 600, read.ink, 20f / 15))
                    BasicText("排队 ${read.row.queued ?: "不可用"}", Modifier.k("$tag.queue"),
                        style = small.copy(color = if (inst.queueAlert) c.warnFg else c.soft))
                    BasicText("显存 ${read.row.vram ?: "不可用"}", Modifier.k("$tag.vram"), style = small)
                }
            } else if (read.read == "正在核对状态") {
                BoxWithConstraints(Modifier.fillMaxWidth()) {
                    val height = if (metrics.width == constraints.maxWidth) with(density) { metrics.height.toDp() } else 0.dp
                    Box(Modifier.fillMaxWidth().heightIn(min = height), contentAlignment = Alignment.CenterStart) {
                        BasicText(read.read, Modifier.k("$tag.read"), style = small)
                    }
                }
            } else {
                val text = read.read.ifEmpty { when (inst.state) {
                    RunState.STARTING -> read.row.spent ?: "启动中，可以离开"
                    RunState.FAILED -> inst.shortReason.ifEmpty { inst.reason }
                    else -> inst.reason.ifEmpty { read.row.stopped.orEmpty() }
                } }
                if (text.isNotEmpty()) BasicText(text.wrappable(), Modifier.k("$tag.read"),
                    style = small.copy(color = if (read.note) c.warnFg else c.soft))
            }
        }
    }
}
