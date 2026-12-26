package llmon.app.ui.board

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import llmon.app.core.*
import llmon.app.ui.Action
import llmon.app.ui.AppState
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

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
    val fs = LocalDensity.current.fontScale
    val on = inst.state == RunState.RUNNING
    val starting = inst.state == RunState.STARTING
    val ask = state.ask?.takeIf { it.instanceId == inst.id && nav.place.detail == null }
    val ops = Control.allowed(inst, machine.scope, quick = true)
    val can = ops.isNotEmpty()
    val showRestart = Op.STOP in ops
    val rightPad = when {
        !can || ask != null -> 0.dp
        showRestart -> 100.dp
        else -> 52.dp
    }
    val barColor = if (on) c.lanes[inst.color - 1] else c.line
    val openSource = remember { MutableInteractionSource() }
    val pressed by openSource.collectIsPressedAsState()
    var bounds by remember { mutableStateOf<Rect?>(null) }
    val opsAlpha by animateFloatAsState(if (ask == null) 1f else 0f, tween(100))
    val currentOnPress by rememberUpdatedState(onPress)
    val currentAllowTap by rememberUpdatedState(allowTap)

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
        Column(Modifier.fillMaxWidth().padding(start = 18.dp, top = 13.dp, end = rightPad, bottom = 14.dp)) {
            FlowRow(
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
            AnimatedContent(
                targetState = ask,
                transitionSpec = {
                    // 旧内容前 40% 退完，新内容后 60% 显出，高度 260ms 顺滑展开或收回。
                    (fadeIn(tween(156, delayMillis = 104, easing = LinearEasing)) togetherWith
                        fadeOut(tween(104, easing = LinearEasing)))
                        .using(SizeTransform(clip = true) { _, _ -> tween(260, easing = flow) })
                },
                contentKey = { it != null },
                label = "rowSwap",
            ) { currentAsk ->
                if (currentAsk != null) {
                    Column(Modifier.fillMaxWidth().padding(top = 1.dp)) {
                        BasicText(currentAsk.text(inst.name).wrappable(), style = type(14, 450, c.ink, leading = 1.5f))
                        Row(
                            Modifier.fillMaxWidth().padding(top = 10.dp),
                            Arrangement.spacedBy(8.dp, Alignment.End),
                        ) {
                            Btn("取消", BtnKind.NORMAL, { send(Action.CancelAsk) }, small = true)
                            Btn("确认${currentAsk.op.label}", BtnKind.MAIN, { send(Action.Confirm(currentAsk)) }, small = true)
                        }
                    }
                } else {
                    val checking = inst.id in state.checking
                    val doing = state.doing[inst.id]
                    val note = state.notes[inst.id].orEmpty()
                    when {
                        checking -> BasicText("正在核对状态", Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.soft, leading = 1.7f))
                        doing != null -> BasicText(doing.doing, Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.soft, leading = 1.7f))
                        note.isNotEmpty() -> BasicText(note, Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.warnFg, leading = 1.7f))
                        on -> {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                if (row.idle) {
                                    BasicText("空闲", Modifier.alignByBaseline().k("inst.${inst.id}.gen"), style = type(13, 450, c.soft, leading = 1.7f))
                                } else if (inst.generation == null) {
                                    BasicText("不可用", Modifier.alignByBaseline().k("inst.${inst.id}.gen"), style = type(13, 450, c.soft, leading = 1.7f))
                                } else {
                                    val unitSize = with(LocalDensity.current) { (13f * fs).dp.toSp() }
                                    BasicText(
                                        buildAnnotatedString {
                                            append(row.generation.orEmpty())
                                            withStyle(SpanStyle(fontSize = unitSize, fontWeight = FontWeight(450), color = c.soft)) {
                                                append(" tok/s")
                                            }
                                        },
                                        Modifier.alignByBaseline().k("inst.${inst.id}.gen"),
                                        style = type(15, 600, dimInk, leading = 1.7f),
                                    )
                                }
                                val qHot = (inst.queued ?: 0) > 0
                                val qColor = when {
                                    qHot && inst.queueAlert -> c.warnFg
                                    qHot -> dimInk
                                    else -> c.soft
                                }
                                val qWeight = if (qHot) 600 else 450
                                Row(
                                    Modifier.alignByBaseline().k("inst.${inst.id}.queue"),
                                    Arrangement.spacedBy(3.dp),
                                    Alignment.CenterVertically,
                                ) {
                                    if (inst.queueAlert) Icon(Glyph.ALERT, 13.dp, c.warnFg)
                                    BasicText(
                                        "排队 ${row.queued ?: "不可用"}",
                                        style = type(13, qWeight, qColor, leading = 1.7f),
                                    )
                                }
                                BasicText(
                                    "显存 ${row.vram ?: "不可用"}",
                                    Modifier.alignByBaseline().k("inst.${inst.id}.vram"),
                                    style = type(13, 450, c.soft, leading = 1.7f),
                                )
                            }
                        }
                        starting -> {
                            BasicText(row.spent ?: "启动中，可以离开", Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.soft, leading = 1.7f))
                        }
                        else -> {
                            val text = when {
                                inst.state == RunState.FAILED -> inst.shortReason.ifEmpty { inst.reason }
                                inst.reason.isNotEmpty() -> inst.reason
                                row.stopped != null -> row.stopped
                                else -> ""
                            }
                            BasicText(text.wrappable(), Modifier.k("inst.${inst.id}.read"), style = type(13, 450, c.soft, leading = 1.7f))
                        }
                    }
                }
            }
        }
        if (can && (ask == null || opsAlpha > 0f)) {
            val busy = inst.id in state.checking || inst.id in state.doing || ask != null
            Row(
                Modifier.align(Alignment.CenterEnd).offset(x = 10.dp).alpha(opsAlpha),
                Arrangement.spacedBy(6.dp),
                Alignment.CenterVertically,
            ) {
                if (showRestart) {
                    IconBtn(
                        Glyph.RESTART,
                        "重启 ${inst.name}",
                        { if (currentAllowTap()) send(Action.Request(inst.id, Op.RESTART)) },
                        enabled = !busy && Op.RESTART in ops,
                        size = 18.dp,
                        modifier = Modifier.k("inst.${inst.id}.restart"),
                    )
                }
                val stopOp = if (Op.ABORT in ops) Op.ABORT else Op.STOP
                IconBtn(
                    Glyph.STOP,
                    "${stopOp.label} ${inst.name}",
                    { if (currentAllowTap()) send(Action.Request(inst.id, stopOp)) },
                    enabled = !busy,
                    size = 18.dp,
                    modifier = Modifier.k("inst.${inst.id}.stop"),
                )
            }
        }
    }
}
