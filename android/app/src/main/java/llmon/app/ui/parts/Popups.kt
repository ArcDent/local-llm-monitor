package llmon.app.ui.parts

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.pointer.*
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import kotlinx.coroutines.delay
import llmon.app.ui.Action
import llmon.app.ui.Snack
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.theme.*

@Composable
private fun Modifier.panel(radius: Dp): Modifier {
    val c = LocalColors.current
    val shape = RoundedCornerShape(radius)
    val shadow = if (c === Colors.dark) Shadow(40.dp, Color(0x85070510), offset = DpOffset(0.dp, 16.dp))
        else Shadow(32.dp, Color(0x1F151B2B), offset = DpOffset(0.dp, 12.dp))
    return dropShadow(shape, shadow).clip(shape).background(c.surfaceElevated, shape).border(1.dp, c.frame, shape)
}

enum class PopupPhase { UNMOUNTED, ENTERING, OPEN, EXITING }

internal class PopupStack {
    val entries = mutableStateListOf<Any>()
    val covered get() = entries.isNotEmpty()
}
internal val LocalPopups = staticCompositionLocalOf<PopupStack?> { null }

/** 关闭后只画最后一帧的绘图指令。业务内容、输入节点和回调均在退出首帧卸载。 */
@Composable
fun PopupHost(open: Boolean, onDismiss: () -> Unit, shift: Dp = 14.dp, modal: Boolean = true,
              immediate: Boolean = false, backdrop: Modifier = Modifier, content: @Composable BoxScope.(PopupPhase) -> Unit) {
    val scope = rememberCoroutineScope()
    val snap = scope.speedScale == 0f || immediate
    val fade = remember { Progress() }
    val rise = remember { Progress() }
    var phase by remember { mutableStateOf(PopupPhase.UNMOUNTED) }
    var touching by remember { mutableStateOf(false) }
    val stack = LocalPopups.current
    val token = remember { Any() }
    val covered = stack != null && token in stack.entries && stack.entries.lastOrNull() !== token
    val skip = snap || (!open && covered)
    LaunchedEffect(open, skip) {
        if (open) {
            phase = if (skip) PopupPhase.OPEN else PopupPhase.ENTERING
            if (skip) { fade.set(1f); rise.set(1f) }
            else {
                rise.go(this, 1f, 170, FLOW)
                fade.go(this, 1f, 170, FLOW) { phase = PopupPhase.OPEN }
            }
        } else {
            rise.set(rise.now)
            phase = PopupPhase.EXITING
            fun finish() { phase = PopupPhase.UNMOUNTED; rise.set(0f) }
            if (skip || fade.now == 0f) { fade.set(0f); finish() }
            else fade.go(this, 0f, 120, EXIT, ::finish)
        }
    }
    if (!open && !touching && (phase == PopupPhase.UNMOUNTED || skip)) return
    val focused = LocalWindowInfo.current.isWindowFocused
    if (covered || !focused) SideEffect { touching = false }
    DisposableEffect(stack, token) {
        stack?.entries?.add(token)
        onDispose { stack?.entries?.remove(token) }
    }
    val interactive by rememberUpdatedState(open && !covered)
    val close by rememberUpdatedState(onDismiss.takeIf { open })
    BackHandler(enabled = !covered) { if (interactive) close?.invoke() }
    val image = rememberGraphicsLayer()
    val c = LocalColors.current
    val offset = remember { arrayOf(shift) }
    if (open) SideEffect { offset[0] = shift }
    Box(Modifier.fillMaxSize().zIndex(if (covered) -1f else 1f).pointerInput(covered, focused) {
        try {
            awaitPointerEventScope {
                while (true) {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    touching = !covered && focused && event.changes.any { it.pressed }
                    if (!interactive) event.changes.forEach { it.consume() }
                }
            }
        } finally {
            touching = false
        }
    }) {
        Box(Modifier.matchParentSize().then(backdrop).pointerInput(Unit) { detectTapGestures { if (interactive) close?.invoke() } }
            .graphicsLayer { alpha = if (skip) (if (open) 1f else 0f) else fade.now }
            .background(if (modal) c.backdrop else Color.Transparent))
        Box(Modifier.matchParentSize().graphicsLayer {
            alpha = if (skip) (if (open) 1f else 0f) else fade.now
            translationY = if (skip) 0f else (if (open) shift else offset[0]).toPx() * (1f - rise.now)
        }.drawWithContent {
            if (open && !covered) image.record { this@drawWithContent.drawContent() }
            drawLayer(image)
        }) {
            if (open && !covered) content(if (snap || phase == PopupPhase.OPEN) PopupPhase.OPEN else PopupPhase.ENTERING)
        }
    }
}

@Composable
fun AnimatedPopMenu(
    open: Boolean, onDismiss: () -> Unit, modifier: Modifier = Modifier, machines: Boolean = false,
    upwards: Boolean = false, content: @Composable ColumnScope.() -> Unit,
) {
    PopupHost(open, onDismiss, if (upwards) 5.dp else (-5).dp, modal = false) {
        val menu = if (machines) Modifier.padding(horizontal = PageEdge).then(modifier).fillMaxWidth()
            else modifier.width(200.dp)
        Column(menu.heightIn(max = 366.dp).panel(18.dp).pointerInput(Unit) { detectTapGestures { } }
            .padding(7.dp).verticalScroll(rememberScrollState()), content = content)
    }
}

private fun Modifier.sheetInput(phase: PopupPhase) = pointerInput(phase) {
    if (phase == PopupPhase.OPEN) detectTapGestures { }
    else awaitPointerEventScope {
        while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
    }
}

@Composable
fun ModalSheetFrame(open: Boolean, label: String, onDismiss: () -> Unit, modifier: Modifier = Modifier,
                    immediate: Boolean = false, actions: @Composable RowScope.() -> Unit,
                    content: @Composable ColumnScope.() -> Unit) {
    val bars = LocalInsets.current
    val density = LocalDensity.current
    val ime = with(density) { WindowInsets.ime.getBottom(this).toDp() }
    PopupHost(open, onDismiss, immediate = immediate) { phase ->
        Column(Modifier.align(Alignment.BottomCenter).fillMaxWidth()
            .padding(start = PageEdge, end = PageEdge, top = bars.top + 16.dp, bottom = maxOf(bars.bottom, ime + 36.dp))
            .then(modifier).panel(18.dp).sheetInput(phase)
            .semantics { dialog(); contentDescription = label }.padding(17.dp, 19.dp, 17.dp, 17.dp)) {
            Column(Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState()), content = content)
            Row(Modifier.fillMaxWidth().padding(top = 16.dp), Arrangement.spacedBy(8.dp, Alignment.End),
                Alignment.CenterVertically, content = actions)
        }
    }
}

@Composable
fun BottomSheet(open: Boolean, title: String, onDismiss: () -> Unit, trailing: (@Composable () -> Unit)? = null,
                content: @Composable ColumnScope.() -> Unit) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)
    PopupHost(open, onDismiss, backdrop = Modifier.k("sheet.backdrop")) { phase ->
        CompositionLocalProvider(LocalElevated provides true) {
            Column(Modifier.align(Alignment.BottomCenter).fillMaxWidth().layout { child, limits ->
                val sheet = child.measure(limits.copy(maxHeight = (limits.maxHeight * .88f).toInt()))
                layout(sheet.width, sheet.height) { sheet.place(0, 0) }
            }.k("sheet").clip(shape).background(c.surfaceElevated, shape).border(1.dp, c.frame, shape)
                .sheetInput(phase).semantics { dialog(); contentDescription = title }
                .padding(start = 1.dp, end = 1.dp, top = 1.dp)) {
                Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(20.dp, 6.dp, 10.dp, 0.dp),
                    Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
                    BasicText(title, Modifier.weight(1f).k("sheet.title"), style = lineType(22, 28, 600))
                    trailing?.invoke()
                    IconBtn(Glyph.CROSS, "关闭", onDismiss, modifier = Modifier.k("sheet.close"))
                }
                Column(Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState())
                    .padding(20.dp, 0.dp, 20.dp, LocalInsets.current.bottom + 16.dp), content = content)
            }
        }
    }
}

@Composable
fun MenuItem(onClick: () -> Unit, modifier: Modifier = Modifier, selected: Boolean = false,
             content: @Composable RowScope.() -> Unit) {
    val c = LocalColors.current
    val press = rememberPressProgress(survivesClick = false)
    Row(modifier.fillMaxWidth().heightIn(min = 48.dp)
        .semantics { this.selected = selected }.pressFeedback(press, onClick = onClick)
        .pressFill(press, c.ink.copy(alpha = 0f), c.ink, radius = 13.dp)
        .padding(12.dp, 6.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically, content)
}

@Composable
fun SnackBar(snack: Snack, send: (Action) -> Unit, modifier: Modifier = Modifier, open: Boolean = true, managed: Boolean = false) {
    val c = LocalColors.current
    val action = if (snack.undo) Action.Undo(snack.id) else snack.send
    val duration = if (snack.undo) 6500 else 3500
    var progress by remember(snack.id, snack.remainingMs) { mutableFloatStateOf(snack.remainingMs.toFloat() / duration) }
    val active = open && !snack.paused
    val currentSend by rememberUpdatedState(send)
    // 关闭动画不能同时缩短用户可以点「撤销」的时间。
    if (active && !managed) LaunchedEffect(snack.id) {
        delay(snack.remainingMs)
        currentSend(Action.DismissSnack(snack.id))
    }
    if (active && action != null && rememberCoroutineScope().speedScale > 0f) LaunchedEffect(snack.id, snack.remainingMs) {
        val start = withFrameNanos { it }
        while (speedScale > 0f && progress > 0f) {
            val elapsed = (withFrameNanos { it } - start) / 1e6f
            progress = ((snack.remainingMs - elapsed) / duration).coerceAtLeast(0f)
        }
    }
    Row(Modifier.padding(horizontal = PageEdge).then(modifier).fillMaxWidth().heightIn(min = 52.dp)
        .panel(18.dp).semantics { liveRegion = LiveRegionMode.Polite }
        .drawBehind {
            if (action != null) drawRect(c.accent, Offset(0f, size.height - 3.dp.toPx()), Size(size.width * progress, 2.dp.toPx()))
        }.padding(19.dp, 5.dp, 9.dp, 5.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        BasicText(snack.text.wrappable(), Modifier.weight(1f), style = type())
        if (action != null) {
            val press = rememberPressProgress(active, survivesClick = false, immediate = true, targetKey = snack.id)
            Box(Modifier.sizeIn(44.dp, 44.dp).then(if (active) Modifier.pressFeedback(press) { send(action) } else Modifier)
                .pressFill(press, c.ink.copy(alpha = 0f), c.ink, radius = 99.dp).padding(horizontal = 12.dp), Alignment.Center) {
                BasicText(if (snack.undo) "撤销" else snack.action, style = type(14, 600, c.accent))
            }
        }
    }
}
