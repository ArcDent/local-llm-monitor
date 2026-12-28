package llmon.app.ui.board

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.MutatePriority
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.changedToDownIgnoreConsumed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlinx.coroutines.CompletableDeferred
import llmon.app.core.*
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.TURN
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private sealed interface RowBody

private data class RowRead(
    val row: Board.Row,
    val checking: Boolean,
    val doing: Op?,
    val note: String,
    val dimInk: Color,
) : RowBody

private data class RowAsk(val ask: Ask, val name: String) : RowBody

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun InstanceRow(
    row: Board.Row,
    machine: Machine,
    state: AppState,
    dimInk: Color,
    onPress: () -> Unit,
    allowTap: () -> Boolean,
    onOpen: (Rect?) -> Unit,
    send: (Action) -> Unit,
) {
    val inst = row.instance
    val c = LocalColors.current
    val nav = LocalNav.current
    val density = LocalDensity.current
    val insets = LocalInsets.current
    val fs = density.fontScale
    val on = inst.state == RunState.RUNNING
    val ask = state.ask?.takeIf { it.instanceId == inst.id && nav.place.detail == null }
    val ops = Control.allowed(inst, machine.scope, quick = true)
    val can = ops.isNotEmpty()
    val showRestart = Op.STOP in ops
    // 空位不随确认开关变化，避免取消那一刻正在淡出的确认文字缩宽左移。
    val topPad = if (machine.scope == Scope.READ) 0.dp else 100.dp
    val readPad = when {
        !can -> 0.dp
        showRestart -> 100.dp
        else -> 52.dp
    }
    val barColor = if (on) c.lanes[inst.color - 1] else c.line
    val openSource = remember { MutableInteractionSource() }
    val pressed by openSource.collectIsPressedAsState()
    var bounds by remember { mutableStateOf<Rect?>(null) }
    val askLayoutReady = remember(ask) { CompletableDeferred<Float>() }
    val opsAlpha by animateFloatAsState(
        if (ask == null) 1f else 0f,
        if (ask == null) tween(156, delayMillis = 104, easing = LinearEasing) else tween(100, easing = LinearEasing),
    )
    val currentOnPress by rememberUpdatedState(onPress)
    val currentAllowTap by rememberUpdatedState(allowTap)

    val body: RowBody = if (ask == null) {
        RowRead(row, inst.id in state.checking, state.doing[inst.id], state.notes[inst.id].orEmpty(), dimInk)
    } else {
        RowAsk(ask, inst.name)
    }

    val scroll = nav.scrolls[Page.Dash]
    LaunchedEffect(ask, scroll) {
        if (ask == null || scroll == null) return@LaunchedEffect
        val askBottom = askLayoutReady.await()
        val dockTop = with(density) { scroll.viewportSize - (insets.bottom + 12.dp + (48f + 16f * fs).dp).toPx() }
        val limit = dockTop - with(density) { 8.dp.toPx() }
        val over = askBottom + with(density) { 14.dp.toPx() } - limit
        if (over <= 0f) return@LaunchedEffect
        val from = scroll.value
        val target = from + over.roundToInt()
        // Default 优先级在用户动手滚动时会被 UserInput 立即取消，不和手抢。
        scroll.scroll(MutatePriority.Default) {
            animate(0f, over, animationSpec = tween(TURN, easing = flow)) { cur, _ ->
                val delta = (from + cur).roundToInt() - scroll.value
                if (delta > 0) scrollBy(delta.toFloat())
            }
            if (scroll.value < target) {
                withFrameNanos {}
                val rest = target - scroll.value
                if (rest > 0) scrollBy(rest.toFloat())
            }
        }
    }

    Box(
        Modifier.fillMaxWidth().heightIn(min = 76.dp)
            .pointerInput(Unit) {
                awaitPointerEventScope {
                    while (true) {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        if (event.changes.any { it.changedToDownIgnoreConsumed() }) currentOnPress()
                    }
                }
            }
            .trackBounds { bounds = it }
            .edgeLine(c.line, top = false, bottom = true)
            .drawBehind {
                drawRoundRect(barColor, Offset(0f, 14.dp.toPx()), Size(3.dp.toPx(), size.height - 28.dp.toPx()), CornerRadius(2.dp.toPx()))
            }
            .k("inst.${inst.id}"),
    ) {
        Box(
            Modifier.matchParentSize().padding(bottom = 1.dp)
                .background(if (pressed) c.wash else Color.Transparent)
                .semantics { contentDescription = "${inst.name}，${inst.state.label}，查看详情" }
                .clickable(openSource, null, enabled = ask == null, role = Role.Button) {
                    if (currentAllowTap()) onOpen(bounds)
                }
                .k("inst.${inst.id}.open"),
        )
        Column(Modifier.fillMaxWidth().padding(start = 18.dp, top = 13.dp, bottom = 14.dp)) {
            FlowRow(
                Modifier.fillMaxWidth().padding(end = topPad),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalArrangement = Arrangement.spacedBy(0.dp),
            ) {
                BasicText(
                    inst.name.wrappable(),
                    Modifier.alignByBaseline().k("inst.${inst.id}.name"),
                    style = type(15, if (on) 600 else 480, dimInk, leading = 1.47f),
                )
                StateLabel(inst.state, Modifier.alignByBaseline().k("inst.${inst.id}.state"))
            }
            Spacer(Modifier.height(3.dp))
            Swap(body, Modifier.fillMaxWidth(), key = { it is RowAsk }) { shown ->
                when (shown) {
                    is RowAsk -> Column(
                        Modifier.fillMaxWidth()
                            .onGloballyPositioned { coords ->
                                if (shown.ask == ask && !askLayoutReady.isCompleted) {
                                    askLayoutReady.complete(coords.positionInRoot().y + coords.size.height)
                                }
                            }
                            .padding(top = 1.dp),
                    ) {
                        BasicText(shown.ask.text(shown.name).wrappable(), style = type(14, 450, c.ink, leading = 1.5f))
                        Row(
                            Modifier.fillMaxWidth().padding(top = 10.dp),
                            Arrangement.spacedBy(8.dp, Alignment.End),
                        ) {
                            Btn("取消", BtnKind.NORMAL, { send(Action.CancelAsk) }, small = true)
                            Btn("确认${shown.ask.op.label}", BtnKind.MAIN, { send(Action.Confirm(shown.ask)) }, small = true)
                        }
                    }
                    is RowRead -> Box(
                        Modifier.fillMaxWidth().padding(end = readPad).heightIn(min = (25.5f * fs).dp),
                    ) {
                        val shownRow = shown.row
                        val shownInst = shownRow.instance
                        val shownOn = shownInst.state == RunState.RUNNING
                        val shownStarting = shownInst.state == RunState.STARTING
                        when {
                            shown.checking -> BasicText("正在核对状态", Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.soft, leading = 1.7f))
                            shown.doing != null -> BasicText(shown.doing.doing, Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.soft, leading = 1.7f))
                            shown.note.isNotEmpty() -> BasicText(shown.note, Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.warnFg, leading = 1.7f))
                            shownOn -> {
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    if (shownRow.idle) {
                                        BasicText("空闲", Modifier.alignByBaseline().k("inst.${inst.id}.gen"), style = type(13, 450, c.soft, leading = 1.7f))
                                    } else if (shownInst.generation == null) {
                                        BasicText("不可用", Modifier.alignByBaseline().k("inst.${inst.id}.gen"), style = type(13, 450, c.soft, leading = 1.7f))
                                    } else {
                                        val unitSize = with(density) { (13f * fs).dp.toSp() }
                                        BasicText(
                                            buildAnnotatedString {
                                                append(shownRow.generation.orEmpty())
                                                withStyle(SpanStyle(fontSize = unitSize, fontWeight = FontWeight(450), color = c.soft)) {
                                                    append(" tok/s")
                                                }
                                            },
                                            Modifier.alignByBaseline().k("inst.${inst.id}.gen"),
                                            style = type(15, 600, shown.dimInk, leading = 1.7f),
                                        )
                                    }
                                    val qHot = (shownInst.queued ?: 0) > 0
                                    val qColor = when {
                                        qHot && shownInst.queueAlert -> c.warnFg
                                        qHot -> shown.dimInk
                                        else -> c.soft
                                    }
                                    val qWeight = if (qHot) 600 else 450
                                    Row(
                                        Modifier.alignByBaseline().k("inst.${inst.id}.queue"),
                                        Arrangement.spacedBy(3.dp),
                                        Alignment.CenterVertically,
                                    ) {
                                        if (shownInst.queueAlert) Icon(Glyph.ALERT, 13.dp, c.warnFg)
                                        BasicText(
                                            "排队 ${shownRow.queued ?: "不可用"}",
                                            style = type(13, qWeight, qColor, leading = 1.7f),
                                        )
                                    }
                                    BasicText(
                                        "显存 ${shownRow.vram ?: "不可用"}",
                                        Modifier.alignByBaseline().k("inst.${inst.id}.vram"),
                                        style = type(13, 450, c.soft, leading = 1.7f),
                                    )
                                    if (shownInst.revisionPending) {
                                        BasicText(
                                            "待重启生效",
                                            Modifier.alignByBaseline().k("inst.${inst.id}.pending"),
                                            style = type(13, 500, c.warnFg, leading = 1.7f),
                                        )
                                    }
                                }
                            }
                            shownStarting -> {
                                BasicText(shownRow.spent ?: "启动中，可以离开", Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.soft, leading = 1.7f))
                            }
                            else -> {
                                val text = when {
                                    shownInst.state == RunState.FAILED -> shownInst.shortReason.ifEmpty { shownInst.reason }
                                    shownInst.reason.isNotEmpty() -> shownInst.reason
                                    shownRow.stopped != null -> shownRow.stopped
                                    else -> ""
                                }
                                BasicText(text.wrappable(), Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.soft, leading = 1.7f))
                            }
                        }
                    }
                }
            }
        }
        if (can && (ask == null || opsAlpha > 0f)) {
            val busy = inst.id in state.checking || inst.id in state.doing
            Row(
                Modifier.align(Alignment.CenterEnd).offset(x = 10.dp).alpha(opsAlpha),
                Arrangement.spacedBy(6.dp),
                Alignment.CenterVertically,
            ) {
                if (showRestart) {
                    IconBtn(
                        Glyph.RESTART,
                        "重启 ${inst.name}",
                        { if (ask == null && currentAllowTap()) send(Action.Request(inst.id, Op.RESTART)) },
                        enabled = !busy && Op.RESTART in ops,
                        size = 18.dp,
                        modifier = Modifier.k("inst.${inst.id}.restart"),
                    )
                }
                val stopOp = if (Op.ABORT in ops) Op.ABORT else Op.STOP
                IconBtn(
                    Glyph.STOP,
                    "${stopOp.label} ${inst.name}",
                    { if (ask == null && currentAllowTap()) send(Action.Request(inst.id, stopOp)) },
                    enabled = !busy,
                    size = 18.dp,
                    modifier = Modifier.k("inst.${inst.id}.stop"),
                )
            }
        }
    }
}
