package llmon.app.ui.ops

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.findRootCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.*
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import llmon.app.core.Failure
import llmon.app.core.Machine
import llmon.app.core.ModelWeight
import llmon.app.core.Scope
import llmon.app.core.Words
import llmon.app.net.Reply
import llmon.app.ui.Action
import llmon.app.ui.PortLocateIntent
import llmon.app.ui.bind.scanStep
import llmon.app.ui.board.isOffline
import llmon.app.ui.frame.LocalDockController
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.page
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

@Composable
internal fun Modifier.rowPress(
    press: PressProgress, role: Role = Role.Button, onClick: () -> Unit,
): Modifier {
    val c = LocalColors.current
    val fill = if (press.enabled) c.wash.copy(alpha = c.wash.alpha * press.value) else c.well
    return pressFeedback(press, role, onClick).background(fill)
        .then(if (press.enabled) Modifier else Modifier.border(1.dp, c.frame))
}

@Composable
internal fun ExpandRow(
    text: String, open: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true,
) {
    val c = LocalColors.current
    val angle by animateFloatAsState(if (open) 180f else 0f, tween(TURN, easing = FLOW))
    Row(modifier.fillMaxWidth().heightIn(min = 48.dp)
        .semantics { stateDescription = if (open) "已展开" else "已收起" }
        .rowPress(rememberPressProgress(enabled), onClick = onClick),
        Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        BasicText(text, Modifier.weight(1f), style = type(14, 600, if (enabled) c.ink else c.soft))
        Box(Modifier.graphicsLayer { rotationZ = angle }) { Icon(Glyph.DOWN, color = c.soft) }
    }
}

/** 只跟踪实际的输入框。等待旧内容退完，再按滚动区和底栏的实测位置补滚。 */
@Composable
internal fun Modifier.editFocus(
    requester: FocusRequester, active: Boolean = true, request: PortLocateIntent? = null,
    valid: () -> Boolean = { true },
): Modifier {
    if (!active) return this
    val nav = LocalNav.current
    val dock = LocalDockController.current
    val density = LocalDensity.current
    val top = with(density) { LocalInsets.current.top.toPx() }
    val margin = with(density) { 8.dp.toPx() }
    val generation = remember { nav.pageGeneration }
    val page = remember { nav.place.page() }
    val current by rememberUpdatedState(valid)
    var coords by remember { mutableStateOf<LayoutCoordinates?>(null) }
    var focused by remember(request) { mutableStateOf(false) }
    LaunchedEffect(request, requester) {
        fun live() = !focused && generation == nav.pageGeneration && current() && !nav.popups.covered
        // 端口由概览卸载通知放行；行内编辑在 Swap 前四成结束后才接焦点。
        var elapsed = 0f
        var last = withFrameNanos { it }
        while (live()) {
            val node = coords
            val canFocus = request != null || elapsed >= TURN * .4f || speedScale == 0f
            if (canFocus && node != null && node.isAttached && node.size.height > 0) {
                val y = node.positionInRoot().y
                val bottom = node.findRootCoordinates().size.height - dock.obstruction - margin
                val delta = if (y < top) y - top else maxOf(0f, y + node.size.height - bottom)
                val scroll = nav.scrolls[page]
                if (scroll != null && kotlin.math.abs(delta) >= .5f) {
                    val target = (scroll.value + delta).roundToInt().coerceIn(0, scroll.maxValue)
                    if (target == scroll.value && (speedScale == 0f || elapsed >= TURN)) {
                        if (request != null) nav.cancelPortLocate(request)
                        return@LaunchedEffect
                    }
                    if (speedScale == 0f) scroll.scrollTo(target) else scroll.animateScrollTo(target, tween(TURN, easing = FLOW))
                } else if (node.boundsInRoot().height >= node.size.height - 1) {
                    if (live() && !requester.requestFocus() && request != null) nav.cancelPortLocate(request)
                    return@LaunchedEffect
                }
            }
            val now = withFrameNanos { it }
            if (speedScale > 0f) elapsed += (now - last) / 1e6f / speedScale
            last = now
        }
    }
    return onGloballyPositioned { coords = it }.onFocusChanged { if (it.isFocused) focused = true }
}

@Composable
fun SegBar(
    items: List<Pair<String, String>>,
    active: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (items.isEmpty()) return
    val c = LocalColors.current
    val still = rememberCoroutineScope().speedScale == 0f
    val activeIdx = items.indexOfFirst { it.first == active }.coerceAtLeast(0)
    val slide by animateFloatAsState(
        targetValue = activeIdx.toFloat(),
        animationSpec = if (still) snap() else tween(TURN, easing = flow),
        label = "segBar",
    )
    val count = items.size
    Box(
        modifier.fillMaxWidth().edgeLine(c.line, top = false, bottom = true).drawBehind {
            val segW = size.width / count
            val lineH = 2.dp.toPx()
            val x = slide * segW
            drawRoundRect(
                c.accent,
                Offset(x, size.height - lineH),
                Size(segW, lineH),
                CornerRadius(2.dp.toPx()),
            )
        },
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            items.forEachIndexed { idx, (key, label) ->
                val isSelected = key == active
                val press = rememberPressProgress(targetKey = key)
                Box(
                    Modifier.weight(1f).heightIn(min = 48.dp)
                        .semantics {
                            selected = isSelected
                            role = Role.Tab
                            contentDescription = label
                        }
                        .rowPress(press, Role.Tab) { if (!isSelected) onSelect(key) }
                        .k("seg.$idx")
                        .padding(horizontal = 6.dp, vertical = 10.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    BasicText(
                        label,
                        style = type(
                            14,
                            if (isSelected) 600 else 500,
                            if (isSelected) c.ink else c.soft,
                            leading = 1.35f,
                        ).copy(textAlign = TextAlign.Center),
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
fun Chip(
    label: String, selected: Boolean, onClick: () -> Unit, enabled: Boolean = true, modifier: Modifier = Modifier,
) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled, targetKey = label)
    val fill = if (selected) srgbMixOver(c.surface, c.selectedBg, c.selectedBg.alpha) else c.surface
    val line = if (selected) c.accent else srgbLerp(c.controlLine, c.controlHover, press.value)
    val shape = RoundedCornerShape(8.dp)
    Box(modifier.sizeIn(44.dp, 44.dp).semantics { this.selected = selected }
        .pressFeedback(press, Role.RadioButton) { if (!selected) onClick() }, Alignment.Center) {
        Row(Modifier.heightIn(min = 36.dp)
            .background(if (enabled) srgbLerp(fill, srgbMixOver(c.surface, c.wash, c.wash.alpha), press.value) else c.well, shape)
            .border(1.dp, if (enabled) line else c.frame, shape).padding(10.dp, 5.dp),
            Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
            RadioMark(selected, enabled)
            BasicText(label, style = type(13, 600, if (enabled) c.ink else c.soft, 18f / 13))
        }
    }
}

@Composable
fun PermGate(
    machineId: String,
    title: String,
    desc: String,
    send: (Action) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val text = buildString {
        if (title.isNotBlank()) append(title).append("：")
        append("当前密钥权限不支持这项管理操作，需要完全权限的管理密钥。")
        if (desc.isNotBlank()) append("\n").append(desc)
    }
    Note(
        tone = Tone.WARN,
        text = text,
        modifier = modifier.padding(top = 12.dp).k("perm.gate"),
        actions = {
            Pill(
                "更换管理密钥",
                main = true,
                onClick = { send(Action.StartBinding(scanStep(context), rekey = machineId)) },
                modifier = Modifier.k("perm.rekey"),
            )
        },
    )
}

@Composable
fun ManualEditDialog(open: Boolean, diff: String, onDismiss: () -> Unit, onOverwrite: () -> Unit) {
    val c = LocalColors.current
    ModalSheetFrame(open, "确认覆盖外部修改", onDismiss, Modifier.k("manual.edit.dialog"), immediate = open, actions = {
        Btn("取消", onClick = onDismiss, immediate = true, modifier = Modifier.k("manual.edit.cancel"))
        Btn("确认覆盖", BtnKind.CONFIRM_DANGER, onOverwrite, immediate = true, modifier = Modifier.k("manual.edit.confirm"))
    }) {
        BasicText("检测到服务文件被外部修改", style = type(15, 600, c.ink))
        BasicText("推理机器上的服务文件与上次保存不一致。确认覆盖后将用本次配置替换现有文件。",
            Modifier.padding(top = 6.dp), style = type(13, 450, c.soft, leading = 1.45f))
        BasicText(diff.ifBlank { "未提供差异详情，覆盖前请确认已在推理机器核对。" },
            Modifier.fillMaxWidth().padding(top = 10.dp).background(c.well, RoundedCornerShape(8.dp))
                .padding(10.dp).k("manual.edit.diff"), style = type(12, 400, c.ink).copy(fontFamily = FontFamily.Monospace))
    }
}

@Composable
fun BusyNote(text: String = "正在读取…", modifier: Modifier = Modifier) {
    BasicText(
        text,
        modifier.padding(vertical = 12.dp).k("busy"),
        style = type(13, 450, LocalColors.current.soft),
    )
}

@Composable
fun ErrorBar(text: String, onRetry: (() -> Unit)? = null, modifier: Modifier = Modifier) {
    if (text.isBlank()) return
    Note(
        tone = Tone.BAD,
        text = text,
        modifier = modifier.k("ops.err"),
        actions = onRetry?.let { retry ->
            { Pill("重试", onClick = retry) }
        },
    )
}

@Composable
fun SectionCap(
    title: String,
    modifier: Modifier = Modifier,
    action: (@Composable () -> Unit)? = null,
) {
    Row(
        modifier.fillMaxWidth().padding(top = 24.dp, bottom = 6.dp),
        Arrangement.SpaceBetween,
        Alignment.CenterVertically,
    ) {
        BasicText(title, style = type(13, 500, LocalColors.current.soft, leading = 1.54f))
        if (action != null) action()
    }
}

@Composable
fun OpsGoRow(
    id: String,
    name: String,
    subtitle: String = "",
    right: String = "",
    tone: Tone? = null,
    topDivider: Boolean = false,
    onClick: (Rect?) -> Unit,
) {
    val c = LocalColors.current
    var bounds by remember { mutableStateOf<Rect?>(null) }
    val rightColor = when (tone) {
        Tone.BAD -> c.badFg
        Tone.WARN -> c.warnFg
        null -> c.soft
    }
    Box(
        Modifier.fillMaxWidth().heightIn(min = 56.dp)
            .trackBounds { bounds = it }
            .let { if (topDivider) it.edgeLine(c.line, top = true) else it }
            .semantics {
                contentDescription = listOfNotNull(
                    name,
                    subtitle.takeIf { it.isNotEmpty() },
                    right.takeIf { it.isNotEmpty() },
                ).joinToString("，")
            }
            .rowPress(rememberPressProgress(survivesClick = false, targetKey = id)) { onClick(bounds) }
            .k(id),
    ) {
        WrapEndRow(
            gap = 12.dp,
            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(end = 26.dp),
        ) {
            Column(Modifier.padding(vertical = 8.dp)) {
                BasicText(name.wrappable(), Modifier.k("$id.name"), style = type(15, 600, c.ink))
                if (subtitle.isNotEmpty()) {
                    BasicText(subtitle.wrappable(), style = type(13, 450, c.soft, leading = 1.45f))
                }
            }
            if (right.isNotEmpty()) {
                Row(
                    Modifier.padding(vertical = 4.dp).k("$id.right"),
                    Arrangement.spacedBy(6.dp),
                    Alignment.CenterVertically,
                ) {
                    if (tone != null) Icon(Glyph.ALERT, 14.dp, rightColor)
                    BasicText(right, style = type(13, 450, rightColor))
                }
            }
        }
        Box(Modifier.align(Alignment.CenterEnd).padding(end = 2.dp)) {
            Icon(Glyph.RIGHT, 16.dp, c.soft)
        }
    }
}

@Composable
fun SwitchRow(
    label: String,
    subtitle: String = "",
    checked: Boolean,
    enabled: Boolean = true,
    topDivider: Boolean = false,
    modifier: Modifier = Modifier,
    onToggle: () -> Unit,
) {
    val c = LocalColors.current
    Row(
        modifier.fillMaxWidth().heightIn(min = 52.dp)
            .let { if (topDivider) it.edgeLine(c.line, top = true) else it }
            .semantics {
                contentDescription = label
                toggleableState = if (checked) ToggleableState.On else ToggleableState.Off
                role = Role.Switch
            }
            .rowPress(rememberPressProgress(enabled), Role.Switch, onToggle)
            .padding(vertical = 8.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            BasicText(label.wrappable(), style = type(14, 500, if (enabled) c.ink else c.soft))
            if (subtitle.isNotEmpty()) {
                BasicText(subtitle.wrappable(), style = type(13, 450, c.soft, leading = 1.45f))
            }
        }
        SwitchTrack(checked, enabled)
    }
}

@Composable
internal fun CheckRow(
    label: String, subtitle: String = "", checked: Boolean, enabled: Boolean = true,
    modifier: Modifier = Modifier, onToggle: () -> Unit,
) {
    val c = LocalColors.current
    Row(modifier.fillMaxWidth().heightIn(min = 52.dp).semantics { toggleableState = ToggleableState(checked) }
        .rowPress(rememberPressProgress(enabled), Role.Checkbox, onToggle).padding(vertical = 10.dp),
        Arrangement.spacedBy(10.dp)) {
        Box(Modifier.padding(top = (11f * LocalDensity.current.fontScale - 9f).dp)) { CheckboxMark(checked, enabled) }
        Column(Modifier.weight(1f)) {
            BasicText(label, style = type(14, 500, if (enabled) c.ink else c.soft))
            if (subtitle.isNotEmpty()) BasicText(subtitle, style = type(13, 450, c.soft))
        }
    }
}

@Composable
fun RadioRow(
    title: String,
    subtitle: String = "",
    badge: Pair<String, StaticTone>? = null,
    selected: Boolean,
    enabled: Boolean = true,
    topDivider: Boolean = false,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = LocalColors.current
    Row(
        modifier.fillMaxWidth().heightIn(min = 52.dp)
            .let { if (topDivider) it.edgeLine(c.line, top = true) else it }
            .semantics {
                this.selected = selected
                role = Role.RadioButton
            }
            .rowPress(rememberPressProgress(enabled, targetKey = title), Role.RadioButton) { if (!selected) onClick() }
            .padding(vertical = 10.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        RadioMark(selected, enabled)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                BasicText(title.wrappable(), style = type(14, 600, if (enabled) c.ink else c.soft))
                if (badge != null) StaticBadge(badge.first, badge.second)
            }
            if (subtitle.isNotEmpty()) {
                BasicText(subtitle.wrappable(), style = type(13, 450, c.soft, leading = 1.45f))
            }
        }
    }
}

@Composable
fun MonoField(
    label: String,
    value: String,
    onChange: (String) -> Unit,
    placeholder: String = "",
    numeric: Boolean = false,
    mono: Boolean = true,
    secret: Boolean = false,
    enabled: Boolean = true,
    error: String = "",
    modifier: Modifier = Modifier,
    inputModifier: Modifier = Modifier,
    labelModifier: Modifier = Modifier,
    focusRequester: FocusRequester? = null,
) {
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val nav = LocalNav.current
    val c = LocalColors.current
    val source = remember(secret) { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val shape = RoundedCornerShape(6.dp)
    val style = type(15, 450, if (enabled) c.ink else c.soft, 22f / 15).let {
        if (mono) it.copy(fontFamily = FontFamily.Monospace) else it
    }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (label.isNotEmpty()) {
            BasicText(label, labelModifier, style = type(13.5f, 500))
        }
        // Compose Foundation 动态切换 visualTransformation 不会刷新 isPassword 语义，切换敏感状态时重建输入框节点。
        key(secret) {
            BasicTextField(
                value = value,
                onValueChange = onChange,
                enabled = enabled,
                modifier = inputModifier.then(if (focusRequester == null) Modifier else Modifier.focusRequester(focusRequester))
                    .onFocusChanged { if (it.isFocused && focusRequester == null) nav.cancelPortLocate() }
                    .fillMaxWidth().heightIn(min = 48.dp)
                    .semantics {
                        if (label.isNotEmpty()) contentDescription = label
                        if (error.isNotEmpty()) error(error)
                    }
                    .drawBehind {
                        if (focused) drawRoundRect(
                            c.focus,
                            Offset(-3.dp.toPx(), -3.dp.toPx()),
                            Size(size.width + 6.dp.toPx(), size.height + 6.dp.toPx()),
                            CornerRadius(9.dp.toPx()),
                            style = Stroke(2.dp.toPx()),
                        )
                    }
                    .background(if (enabled) c.surface else c.well, shape)
                    .border(1.dp, if (error.isNotEmpty()) c.bad else if (enabled) c.controlLine else c.frame, shape)
                    .padding(horizontal = 13.dp),
                singleLine = true,
                textStyle = style,
                interactionSource = source,
                cursorBrush = SolidColor(c.ink),
                visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
                keyboardActions = KeyboardActions(onDone = { focus.clearFocus(); keyboard?.hide() }),
                keyboardOptions = KeyboardOptions(
                    imeAction = ImeAction.Done,
                    autoCorrectEnabled = false,
                    keyboardType = when {
                        secret -> KeyboardType.Password
                        numeric -> KeyboardType.Number
                        else -> KeyboardType.Uri
                    },
                ),
                decorationBox = { inner ->
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (value.isEmpty() && placeholder.isNotEmpty()) {
                            BasicText(placeholder, style = style.copy(color = c.muted))
                        }
                        inner()
                    }
                },
            )
        }
        if (error.isNotEmpty()) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(Glyph.CROSS, 12.dp, c.badFg)
                BasicText(error, style = type(13, 450, c.badFg))
            }
        }
    }
}

@Composable
fun CmdPreviewBox(command: String, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    Box(
        modifier.fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(c.well)
            .padding(12.dp),
    ) {
        BasicText(
            command.ifBlank { "暂无启动命令" },
            style = type(12, 400, c.ink, leading = 1.55f).copy(fontFamily = FontFamily.Monospace),
        )
    }
}

@Composable
fun TierGlyph(parallel: Int, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val lines = parallel.coerceIn(1, 4)
    Canvas(modifier.size(22.dp, 26.dp)) {
        val gap = 6.dp.toPx()
        for (i in 1..lines) {
            val y = center.y + gap * (i - (lines + 1) / 2f)
            drawLine(
                c.accent,
                Offset(0f, y),
                Offset(size.width, y),
                strokeWidth = 2.dp.toPx(),
                cap = androidx.compose.ui.graphics.StrokeCap.Round,
            )
        }
    }
}

fun isCompanionWeight(weight: ModelWeight): Boolean =
    weight.role == "配套权重" ||
        weight.role.equals("companion", ignoreCase = true) ||
        weight.name.contains("mmproj", ignoreCase = true) ||
        weight.path.contains("mmproj", ignoreCase = true)

fun scopeName(scope: Scope): String = when (scope) {
    Scope.READ -> "只读"
    Scope.OPERATE -> "看和启停"
    Scope.FULL -> "完全"
}

fun formatBytesProgress(done: Long, total: Long): String {
    fun fmt(bytes: Long): String =
        if (bytes >= 1073741824L) Words.gib(bytes) else "${bytes / 1048576L} MiB"
    return if (total > 0L) "${fmt(done)} / ${fmt(total)}" else if (done > 0L) fmt(done) else ""
}

fun replyErrorMessage(err: Reply.Err): String {
    if (err.error.isNotBlank()) return err.error
    return when (val f = err.failure) {
        Failure.Offline, Failure.NoAddress -> "暂时连不上推理机器。"
        Failure.Timeout -> "请求超时，请稍后重试。"
        Failure.Closed -> "连接已断开，请稍后重试。"
        Failure.UntrustedCertificate -> "证书不受信任，请检查地址设置。"
        Failure.WrongMachine -> "地址连到的不是这台推理机器。"
        Failure.UnsupportedApi -> "推理机器版本太旧，不支持这项操作。"
        is Failure.NoEncryption -> "连接未加密，无法执行操作。"
        is Failure.Unverified -> f.bindingMessage
        is Failure.Http -> when (f.status) {
            403 -> "当前密钥权限不支持这项操作，需要完全权限的管理密钥。"
            404 -> "推理机器当前版本不支持这项接口。"
            409 -> "状态已变化，请刷新后重试。"
            else -> "请求失败（HTTP ${f.status}）。"
        }
    }
}

fun splitModelIds(raw: String): List<String> =
    raw.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }.distinct()

internal fun Machine.isConnected(): Boolean = !loading && !isOffline()
