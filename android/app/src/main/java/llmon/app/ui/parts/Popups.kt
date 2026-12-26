package llmon.app.ui.parts

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import llmon.app.ui.Action
import llmon.app.ui.Snack
import llmon.app.ui.theme.*

@Composable
private fun Modifier.panel(): Modifier {
    val c = LocalColors.current
    val shape = RoundedCornerShape(12.dp)
    val shadow = if (c === Colors.dark) Shadow(40.dp, Color(0x85070510), offset = DpOffset(0.dp, 16.dp))
        else Shadow(32.dp, Color(0x1F151B2B), offset = DpOffset(0.dp, 12.dp))
    return dropShadow(shape, shadow).clip(shape).background(c.surfaceElevated, shape).border(1.dp, c.frame, shape)
}

@Composable
fun AnimatedPopMenu(
    open: Boolean,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    machines: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    var mounted by remember { mutableStateOf(open) }
    val alpha = remember { Animatable(if (open) 1f else 0f) }
    val shift = remember { Animatable(0f) }

    LaunchedEffect(open) {
        if (open) {
            if (!mounted) {
                mounted = true
                alpha.snapTo(0f)
                shift.snapTo(-5f)
            }
            // 菜单进 170ms，轻微下移落位；关动画时 animateTo 直接到终态。
            launch { shift.animateTo(0f, tween(170, easing = flow)) }
            alpha.animateTo(1f, tween(170, easing = flow))
        } else if (mounted) {
            alpha.animateTo(0f, tween(120, easing = LinearEasing))
            mounted = false
        }
    }

    if (!mounted) return
    BackHandler(enabled = open, onBack = onDismiss)
    Box(Modifier.fillMaxSize()) {
        if (open) {
            Box(Modifier.matchParentSize().pointerInput(onDismiss) { detectTapGestures { onDismiss() } })
        }
        val menu = if (machines) Modifier.padding(horizontal = 20.dp).then(modifier)
            .fillMaxWidth().heightIn(max = 366.dp) else modifier.width(188.dp)
        val motion = Modifier.graphicsLayer {
            this.alpha = alpha.value
            translationY = shift.value * density
        }
        Column(menu.then(motion).panel().padding(7.dp).verticalScroll(rememberScrollState()), content = content)
    }
}

@Composable
fun MenuItem(onClick: () -> Unit, modifier: Modifier = Modifier, selected: Boolean = false,
             machines: Boolean = false, content: @Composable RowScope.() -> Unit) {
    val c = LocalColors.current
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val fill = when { pressed -> c.wash; selected -> c.selectedBg; else -> Color.Transparent }
    Row(modifier.fillMaxWidth().heightIn(min = if (machines) 68.dp else 44.dp)
        .semantics { this.selected = selected }.tap(source, true, onClick)
        .background(fill, RoundedCornerShape(6.dp)).padding(12.dp, 7.dp),
        Arrangement.spacedBy(12.dp), Alignment.CenterVertically, content)
}

@Composable
fun SnackBar(snack: Snack, send: (Action) -> Unit, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val action = if (snack.undo) Action.Undo else snack.send
    val duration = if (snack.undo) 6500 else 3500
    val progress = remember(snack.key) { Animatable(1f) }
    val currentSend by rememberUpdatedState(send)
    // 关闭动画不能同时缩短用户可以点「撤销」的时间。
    LaunchedEffect(snack.key) { delay(duration.toLong()); currentSend(Action.DismissSnack) }
    if (action != null) LaunchedEffect(snack.key) { progress.animateTo(0f, tween(duration, easing = LinearEasing)) }
    Row(Modifier.padding(horizontal = 20.dp).then(modifier).fillMaxWidth().heightIn(min = 48.dp)
        .panel().semantics { liveRegion = LiveRegionMode.Polite }
        .drawBehind {
            if (action != null) drawRect(c.accent, Offset(0f, size.height - 3.dp.toPx()), Size(size.width * progress.value, 2.dp.toPx()))
        }.padding(17.dp, 5.dp, 7.dp, 5.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        BasicText(snack.text.wrappable(), Modifier.weight(1f), style = type())
        if (action != null) {
            val source = remember { MutableInteractionSource() }
            val pressed by source.collectIsPressedAsState()
            Box(Modifier.sizeIn(44.dp, 44.dp).tap(source, true) { send(action) }
                .background(if (pressed) c.wash else Color.Transparent).padding(horizontal = 12.dp), Alignment.Center) {
                BasicText(if (snack.undo) "撤销" else snack.action, style = type(14, 600, c.accent))
            }
        }
    }
}

@Composable
fun Fold(open: Boolean, modifier: Modifier = Modifier, instant: Boolean = false, content: @Composable () -> Unit) {
    val progress by animateFloatAsState(
        if (open) 1f else 0f,
        if (instant) snap() else tween(260, easing = flow),
    )
    if (open || progress > 0f) Box(modifier.clipToBounds().layout { measurable, constraints ->
        val child = measurable.measure(constraints.copy(minHeight = 0))
        layout(child.width, (child.height * progress).roundToInt()) { child.place(0, 0) }
    }) { content() }
}
