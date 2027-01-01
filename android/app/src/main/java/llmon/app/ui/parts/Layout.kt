package llmon.app.ui.parts

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.node.DrawModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import llmon.app.core.RunState
import llmon.app.core.label
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.theme.*

private class EdgeLineNode(var color: Color, var top: Boolean) : Modifier.Node(), DrawModifierNode {
    override fun ContentDrawScope.draw() {
        drawContent()
        val stroke = 1.dp.toPx()
        val half = stroke / 2f
        if (top) drawLine(color, Offset(0f, half), Offset(size.width, half), stroke)
    }
}

private data class EdgeLineElement(val color: Color, val top: Boolean) : ModifierNodeElement<EdgeLineNode>() {
    override fun create() = EdgeLineNode(color, top)
    override fun update(node: EdgeLineNode) { node.color = color; node.top = top }
    override fun InspectorInfo.inspectableProperties() {
        if (!top) return
        name = "border"
        properties["color"] = color
        properties["width"] = 1.dp
    }
}

fun Modifier.edgeLine(color: Color, top: Boolean = true): Modifier =
    then(EdgeLineElement(color, top))

fun Modifier.bleedStart(extra: Dp): Modifier = layout { measurable, constraints ->
    val px = extra.roundToPx()
    val loose = constraints.copy(
        minWidth = (constraints.minWidth + px).coerceAtLeast(0),
        maxWidth = if (constraints.hasBoundedWidth) constraints.maxWidth + px else constraints.maxWidth,
    )
    val placeable = measurable.measure(loose)
    layout(placeable.width - px, placeable.height) { placeable.place(-px, 0) }
}

fun Modifier.trackBounds(onBounds: (Rect) -> Unit): Modifier =
    onGloballyPositioned { onBounds(it.boundsInRoot()) }

@Composable
fun StateLabel(state: RunState, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val fs = LocalDensity.current.fontScale
    val ink = when (state) {
        RunState.FAILED -> c.badFg
        RunState.STARTING, RunState.DISCONNECTED -> c.warnFg
        else -> c.soft
    }
    Row(modifier.height((20f * fs).dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
        StateMark(state)
        BasicText(state.label, style = type(13, 450, ink, leading = 1.4f), maxLines = 1, softWrap = false)
    }
}

@Composable
fun BackBar(label: String, title: String = "", right: (@Composable () -> Unit)? = null, onBack: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp), Arrangement.spacedBy(4.dp), Alignment.CenterVertically) {
        IconBtn(Glyph.LEFT, label, onBack, modifier = Modifier.bleedStart(10.dp).k("back"))
        if (title.isNotEmpty()) BasicText(title.wrappable(), Modifier.weight(1f).padding(vertical = 6.dp).k("title"),
            style = lineType(22, 28, 600))
        else Spacer(Modifier.weight(1f))
        if (right != null) Box(Modifier.layout { child, limits ->
            val item = child.measure(limits)
            layout((item.width - 10.dp.roundToPx()).coerceAtLeast(0), item.height) { item.place(0, 0) }
        }) { right() }
    }
}

@Composable
fun UnderlineTabs(items: List<String>, selected: Int, onSelect: (Int) -> Unit,
                  modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val still = rememberCoroutineScope().speedScale == 0f
    val position = remember { Progress(selected.toFloat()) }
    LaunchedEffect(selected, still) {
        if (still) position.set(selected.toFloat()) else position.go(this, selected.toFloat(), TURN)
    }
    Box(modifier.fillMaxWidth().heightIn(min = 48.dp).drawBehind {
        drawRect(c.line, Offset(0f, size.height - 1.dp.toPx()), Size(size.width, 1.dp.toPx()))
    }) {
        Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min)) {
            items.forEachIndexed { i, text ->
                val active = i == selected
                val press = rememberPressProgress(targetKey = text)
                Box(Modifier.weight(1f).heightIn(min = 48.dp).fillMaxHeight().k("seg.$i")
                    .semantics { this.selected = active }.pressFeedback(press, Role.Tab) { onSelect(i) }
                    .pressFill(press, c.ink.copy(alpha = 0f), c.ink), Alignment.Center) {
                    BasicText(text, style = lineType(15, 22, if (active) 600 else 500, if (active) c.ink else c.soft))
                }
            }
        }
        Spacer(Modifier.align(Alignment.BottomStart).fillMaxWidth(1f / items.size).height(2.dp)
            .layout { child, limits ->
                val item = child.measure(limits)
                layout(item.width, item.height) { item.place((item.width * (if (still) selected.toFloat() else position.now)).roundToInt(), 0) }
            }.k("seg.line").background(c.accent, RoundedCornerShape(2.dp)))
    }
}

@Composable
fun InlineEdit(
    value: String,
    label: String,
    error: String,
    onChange: (String) -> Unit,
    onCancel: () -> Unit,
    onSave: () -> Unit,
    numeric: Boolean = false,
    topDivider: Boolean = true,
    modifier: Modifier = Modifier,
    inputModifier: Modifier = Modifier,
    focusRequester: FocusRequester? = null,
    busy: Boolean = false,
) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(12.dp)
    val textStyle = lineType(15, 22, color = if (busy) c.muted else c.ink)
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    Column(
        modifier.fillMaxWidth()
            .let { if (topDivider) it.edgeLine(c.line, top = true) else it }
            .padding(vertical = 12.dp),
    ) {
        BasicTextField(
            value = value,
            onValueChange = onChange,
            enabled = !busy,
            modifier = inputModifier.then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier)
                .then(if (numeric) Modifier.widthIn(max = 120.dp) else Modifier)
                .fillMaxWidth().heightIn(min = 52.dp)
                .semantics { contentDescription = label; if (error.isNotEmpty()) error(error) }
                .background(if (busy) c.well else c.surface, shape).border(1.dp, if (busy) c.frame else if (error.isEmpty()) c.controlLine else c.bad, shape)
                .padding(horizontal = 15.dp),
            singleLine = true,
            textStyle = textStyle,
            cursorBrush = SolidColor(c.ink),
            keyboardOptions = KeyboardOptions(
                autoCorrectEnabled = false,
                keyboardType = if (numeric) KeyboardType.Number else KeyboardType.Uri,
                imeAction = ImeAction.Done,
            ),
            keyboardActions = KeyboardActions(onDone = { focus.clearFocus(); keyboard?.hide() }),
            decorationBox = { inner -> Box(contentAlignment = Alignment.CenterStart) { inner() } },
        )
        if (error.isNotEmpty()) {
            Row(Modifier.padding(top = 6.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                Icon(Glyph.CROSS, 12.dp, c.badFg)
                BasicText(error, style = type(14, 450, c.badFg))
            }
        }
        Row(
            Modifier.fillMaxWidth().padding(top = 10.dp),
            Arrangement.spacedBy(8.dp, Alignment.End),
            Alignment.CenterVertically,
        ) {
            Btn("取消", onClick = onCancel, enabled = !busy)
            Btn("保存", BtnKind.MAIN, onSave, enabled = !busy)
        }
    }
}

@Composable
fun SureSheet(
    open: Boolean, label: String, title: String, text: String = "", confirmLabel: String,
    onDismiss: () -> Unit, onConfirm: () -> Unit, immediate: Boolean = false,
    cancelLabel: String = "取消", danger: Boolean = true,
) {
    val c = LocalColors.current
    ModalSheetFrame(open, label, onDismiss, immediate = immediate, actions = {
        Btn(cancelLabel, onClick = onDismiss, immediate = true, small = true, modifier = Modifier.weight(1f))
        Btn(confirmLabel, if (danger) BtnKind.CONFIRM_DANGER else BtnKind.MAIN, onConfirm, immediate = true, small = true, modifier = Modifier.weight(1.35f))
    }) {
        BasicText(title.wrappable(), style = lineType(18, 24, 600))
        if (text.isNotEmpty()) BasicText(text.wrappable(), Modifier.padding(top = 6.dp), style = lineType(14, 22, color = c.soft))
    }
}
