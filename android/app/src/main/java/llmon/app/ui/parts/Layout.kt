package llmon.app.ui.parts

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.node.DrawModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import llmon.app.core.AddressState
import llmon.app.core.AddressView
import llmon.app.core.RunState
import llmon.app.core.label
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.locked
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.theme.*

private class EdgeLineNode(var color: Color, var top: Boolean, var bottom: Boolean) : Modifier.Node(), DrawModifierNode {
    override fun ContentDrawScope.draw() {
        drawContent()
        val stroke = 1.dp.toPx()
        val half = stroke / 2f
        if (top) drawLine(color, Offset(0f, half), Offset(size.width, half), stroke)
        if (bottom) drawLine(color, Offset(0f, size.height - half), Offset(size.width, size.height - half), stroke)
    }
}

private data class EdgeLineElement(val color: Color, val top: Boolean, val bottom: Boolean) : ModifierNodeElement<EdgeLineNode>() {
    override fun create() = EdgeLineNode(color, top, bottom)
    override fun update(node: EdgeLineNode) { node.color = color; node.top = top; node.bottom = bottom }
    override fun InspectorInfo.inspectableProperties() {
        // 核对工具按上边框检查行间分隔线，只在上边有线时上报 border。
        name = if (top) "border" else "bottomLine"
        properties["color"] = color
    }
}

fun Modifier.edgeLine(color: Color, top: Boolean = true, bottom: Boolean = false): Modifier =
    then(EdgeLineElement(color, top, bottom))

fun Modifier.bleedStart(extra: Dp): Modifier = layout { measurable, constraints ->
    val px = extra.roundToPx()
    val loose = constraints.copy(
        minWidth = (constraints.minWidth + px).coerceAtLeast(0),
        maxWidth = if (constraints.hasBoundedWidth) constraints.maxWidth + px else constraints.maxWidth,
    )
    val placeable = measurable.measure(loose)
    layout(placeable.width - px, placeable.height) { placeable.place(-px, 0) }
}

fun Modifier.marginTop(offset: Dp): Modifier = layout { measurable, constraints ->
    val px = offset.roundToPx()
    val placeable = measurable.measure(constraints)
    layout(placeable.width, (placeable.height + px).coerceAtLeast(0)) { placeable.place(0, px) }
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
fun BackBar(label: String, onBack: () -> Unit) {
    Box(Modifier.height(48.dp), contentAlignment = Alignment.CenterStart) {
        IconBtn(Glyph.LEFT, label, onBack, size = 20.dp, modifier = Modifier.offset(x = (-12).dp).k("back"))
    }
}

@Composable
fun AddrRow(
    addr: AddressView,
    using: Boolean,
    index: Int,
    topDivider: Boolean,
    editable: Boolean = false,
    showMore: Boolean = false,
    onEdit: () -> Unit = {},
    onMore: (Rect) -> Unit = {},
    sub: String = "",
) {
    val c = LocalColors.current
    val (defaultText, statusColor) = when (addr.state) {
        AddressState.OK -> "已连通" to c.goodFg
        AddressState.NEVER -> "还没连上过" to c.soft
        AddressState.TRYING -> "正在试" to c.soft
        AddressState.FAILED -> addr.reason.ifEmpty { "连接超时" } to c.badFg
        AddressState.OTHER -> "不是同一台，已停止使用" to c.badFg
    }
    val statusText = sub.ifEmpty { if (using) "当前使用" else defaultText }
    val rowMod = Modifier.fillMaxWidth()
        .heightIn(min = if (editable) 68.dp else 60.dp)
        .let { if (topDivider) it.edgeLine(c.line, top = true) else it }
        .k("addr.$index")
        // 网页里分隔线占 1px 高。
        .padding(top = if (topDivider) 1.dp else 0.dp).padding(vertical = if (editable) 6.dp else 10.dp)
    Row(rowMod, Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        val body: @Composable ColumnScope.() -> Unit = {
            BasicText(addr.url.wrappable(), Modifier.k("addr.$index.url"), style = type(14, 450, c.ink))
            Spacer(Modifier.height(2.dp))
            Row(Modifier.k("addr.$index.state"), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                when (addr.state) {
                    AddressState.OK -> Icon(Glyph.CHECK, 12.dp, statusColor)
                    AddressState.TRYING -> Icon(Glyph.DOTS, 12.dp, statusColor)
                    AddressState.NEVER -> StateMark(RunState.STOPPED)
                    AddressState.FAILED -> StateMark(RunState.FAILED)
                    AddressState.OTHER -> StateMark(RunState.UNAVAILABLE)
                }
                BasicText(statusText, style = type(13, 450, statusColor))
            }
        }
        if (editable) {
            val source = remember { MutableInteractionSource() }
            Column(
                Modifier.weight(1f).heightIn(min = 48.dp)
                    .semantics { contentDescription = "编辑 ${addr.url}" }
                    .clickable(source, null, role = Role.Button, onClick = onEdit)
                    .k("addr.$index.open"),
                verticalArrangement = Arrangement.Center,
                content = body,
            )
        } else {
            Column(Modifier.weight(1f), content = body)
        }
        if (showMore) {
            var moreBounds = remember { Rect.Zero }
            IconBtn(
                Glyph.MORE,
                "${addr.url} 的更多操作",
                { onMore(moreBounds) },
                modifier = Modifier.trackBounds { moreBounds = it }.k("addr.$index.more"),
            )
        }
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
) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(6.dp)
    val textStyle = type(16, 450, c.ink)
    Column(
        Modifier.fillMaxWidth()
            .let { if (topDivider) it.edgeLine(c.line, top = true) else it }
            .padding(vertical = 12.dp),
    ) {
        BasicTextField(
            value = value,
            onValueChange = onChange,
            modifier = (if (numeric) Modifier.widthIn(max = 120.dp) else Modifier)
                .fillMaxWidth().heightIn(min = 48.dp)
                .semantics { contentDescription = label; if (error.isNotEmpty()) error(error) }
                .background(c.surface, shape).border(1.dp, c.controlLine, shape)
                .padding(horizontal = 13.dp),
            singleLine = true,
            textStyle = textStyle,
            cursorBrush = SolidColor(c.ink),
            keyboardOptions = KeyboardOptions(
                autoCorrectEnabled = false,
                keyboardType = if (numeric) KeyboardType.Number else KeyboardType.Uri,
                imeAction = ImeAction.Done,
            ),
            keyboardActions = KeyboardActions(onDone = { onSave() }),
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
            Pill("取消", onClick = onCancel)
            Pill("保存", main = true, onClick = onSave)
        }
    }
}

private val sheetExit = CubicBezierEasing(0.4f, 0f, 1f, 1f)

@Composable
fun SureSheet(
    open: Boolean,
    label: String,
    title: String,
    text: String = "",
    confirmLabel: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    val c = LocalColors.current
    val insets = LocalInsets.current
    val scope = rememberCoroutineScope()
    val fade = remember { Progress(if (open) 1f else 0f) }
    val rise = remember { Progress(if (open) 1f else 0f) }
    val was = remember { booleanArrayOf(open) }
    if (open != was[0]) {
        was[0] = open
        Snapshot.withoutReadObservation {
            if (open) {
                if (fade.now == 0f) rise.set(0f)
                if (scope.speedScale == 0f) {
                    fade.set(1f)
                    rise.set(1f)
                }
            } else {
                // 关闭时停在眼前的位置淡出，不再往下退。
                rise.set(rise.now)
                if (scope.speedScale == 0f) fade.set(0f)
            }
        }
    }
    LaunchedEffect(open) {
        if (open) {
            fade.go(scope, 1f, 170, flow)
            rise.go(scope, 1f, 170, flow)
        } else {
            fade.go(scope, 0f, 120, sheetExit)
        }
    }
    val there by remember { derivedStateOf { fade.now > 0f } }
    if (!open && !there) return

    val shape = RoundedCornerShape(12.dp)
    val shadow = if (c === Colors.dark) Shadow(40.dp, Color(0x85070510), offset = DpOffset(0.dp, 16.dp))
    else Shadow(32.dp, Color(0x1F151B2B), offset = DpOffset(0.dp, 12.dp))
    BackHandler(enabled = open, onBack = onDismiss)
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.BottomCenter) {
        Box(
            Modifier.matchParentSize()
                .graphicsLayer { alpha = fade.now }
                .background(c.backdrop)
                .then(if (open) Modifier.pointerInput(onDismiss) { detectTapGestures { onDismiss() } } else Modifier),
        )
        Column(
            Modifier.fillMaxWidth()
                .padding(start = 20.dp, end = 20.dp, bottom = insets.bottom + 36.dp)
                .graphicsLayer {
                    alpha = fade.now
                    translationY = (1f - rise.now) * 14.dp.toPx()
                }
                .then(if (open) Modifier.pointerInput(Unit) { detectTapGestures { } } else Modifier.locked())
                .dropShadow(shape, shadow).clip(shape)
                .background(c.surfaceElevated, shape).border(1.dp, c.frame, shape)
                .semantics { dialog(); contentDescription = label }
                .padding(16.dp),
        ) {
            BasicText(title.wrappable(), style = type(14, 600, c.ink))
            if (text.isNotEmpty()) BasicText(text.wrappable(), Modifier.padding(top = 6.dp), style = type(14, 450, c.ink, 1.45f))
            Row(
                Modifier.fillMaxWidth().padding(top = 14.dp),
                Arrangement.spacedBy(8.dp, Alignment.End),
                Alignment.CenterVertically,
            ) {
                Btn("取消", BtnKind.NORMAL, { if (open) onDismiss() })
                Btn(confirmLabel, BtnKind.DANGER, { if (open) onConfirm() })
            }
        }
    }
}

@Composable
fun MetricCell(
    label: String,
    value: String?,
    unit: String,
    tag: String,
    modifier: Modifier = Modifier,
    why: String = "",
    color: Color = LocalColors.current.ink,
) {
    val c = LocalColors.current
    val density = LocalDensity.current
    val unitSize = with(density) { (13f * density.fontScale).dp.toSp() }
    Column(modifier) {
        BasicText(label, Modifier.k("$tag.label"), style = type(13, 500, c.soft))
        if (value == null) {
            BasicText("不可用", Modifier.k(tag), style = type(17, 360, color, leading = 1.2f))
            // 网页里这一行的高度由外层 14px 的行高撑着，比小一号的字高。
            Spacer(Modifier.height((1.6f * density.fontScale).dp))
        } else {
            BasicText(
                buildAnnotatedString {
                    append(value)
                    if (unit.isNotEmpty()) {
                        withStyle(SpanStyle(fontSize = unitSize, fontWeight = FontWeight(500))) { append(" $unit") }
                    }
                },
                Modifier.k(tag),
                style = type(22, 360, color, leading = 1.2f),
            )
        }
        if (why.isNotEmpty()) {
            BasicText(why, Modifier.k("$tag.why"), style = type(12.5f, 450, c.soft, leading = 1.45f))
        }
    }
}

@Composable
fun WrapEndRow(
    gap: Dp = 12.dp,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Layout(content = content, modifier = modifier) { measurables, constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val placeables = measurables.map { it.measure(loose) }
        val width = if (constraints.hasBoundedWidth) constraints.maxWidth
        else placeables.sumOf { it.width }
        val gapPx = gap.roundToPx()
        if (placeables.isEmpty()) {
            return@Layout layout(width, constraints.minHeight) {}
        }
        if (placeables.size == 1) {
            val a = placeables[0]
            val h = maxOf(constraints.minHeight, a.height)
            return@Layout layout(width, h) { a.place(0, (h - a.height) / 2) }
        }
        val a = placeables[0]
        val b = placeables[1]
        if (a.width + gapPx + b.width <= width) {
            val h = maxOf(constraints.minHeight, a.height, b.height)
            layout(width, h) {
                a.place(0, (h - a.height) / 2)
                b.place(width - b.width, (h - b.height) / 2)
            }
        } else {
            val h = maxOf(constraints.minHeight, a.height + b.height)
            val top = ((h - (a.height + b.height)) / 2).coerceAtLeast(0)
            layout(width, h) {
                a.place(0, top)
                b.place(width - b.width, top + a.height)
            }
        }
    }
}
