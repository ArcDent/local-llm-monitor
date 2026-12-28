package llmon.app.ui.ops

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.*
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import llmon.app.core.Failure
import llmon.app.core.Machine
import llmon.app.core.ModelWeight
import llmon.app.core.Scope
import llmon.app.core.Words
import llmon.app.net.Reply
import llmon.app.ui.Action
import llmon.app.ui.bind.scanStep
import llmon.app.ui.board.isOffline
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.speedScale
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

enum class BadgeTone { NEUTRAL, ACCENT, GOOD, WARN, BAD }

@Composable
fun Badge(
    text: String,
    tone: BadgeTone = BadgeTone.NEUTRAL,
    modifier: Modifier = Modifier,
    mono: Boolean = false,
) {
    val c = LocalColors.current
    val dark = c === Colors.dark
    val (bg, fg) = when (tone) {
        BadgeTone.NEUTRAL -> (if (dark) Color(0xFF2B2648) else Color(0xFFE7ECF4)) to c.ink
        BadgeTone.ACCENT -> (if (dark) Color(0xFF2C274C) else Color(0xFFEDEFFB)) to c.accent
        BadgeTone.GOOD -> (if (dark) Color(0xFF272B45) else Color(0xFFEAF2F2)) to c.goodFg
        BadgeTone.WARN -> (if (dark) Color(0xFF322940) else Color(0xFFF3F0EC)) to c.warnFg
        BadgeTone.BAD -> (if (dark) Color(0xFF322543) else Color(0xFFF6ECF0)) to c.badFg
    }
    val style = type(12, 600, fg, leading = 1.45f).let {
        if (mono) it.copy(fontFamily = FontFamily.Monospace) else it
    }
    Box(
        modifier.background(bg, RoundedCornerShape(4.dp)).padding(horizontal = 7.dp, vertical = 2.dp),
        contentAlignment = Alignment.Center,
    ) {
        BasicText(text, style = style, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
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
            val lineH = 3.dp.toPx()
            val inset = 6.dp.toPx()
            val x = slide * segW + inset
            val w = (segW - inset * 2).coerceAtLeast(12.dp.toPx())
            drawRoundRect(
                c.accent,
                Offset(x, size.height - lineH),
                Size(w, lineH),
                CornerRadius(2.dp.toPx()),
            )
        },
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            items.forEachIndexed { idx, (key, label) ->
                val isSelected = key == active
                val source = remember(key) { MutableInteractionSource() }
                Box(
                    Modifier.weight(1f).heightIn(min = 44.dp)
                        .semantics {
                            selected = isSelected
                            role = Role.Tab
                            contentDescription = label
                        }
                        .clickable(source, null, role = Role.Tab) { if (!isSelected) onSelect(key) }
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
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    tone: Tone? = null,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
) {
    val c = LocalColors.current
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val borderColor = when {
        !enabled -> c.line
        selected && tone == Tone.BAD -> c.bad
        selected && tone == Tone.WARN -> c.warn
        selected -> c.accent
        else -> c.frame
    }
    val fillColor = when {
        !enabled -> Color.Transparent
        selected -> c.selectedBg
        pressed -> c.wash
        else -> c.surface
    }
    val fgColor = when {
        !enabled -> c.muted
        selected && tone == Tone.BAD -> c.badFg
        selected && tone == Tone.WARN -> c.warnFg
        selected -> c.ink
        else -> c.soft
    }
    Box(
        modifier.heightIn(min = 44.dp)
            .semantics { this.selected = selected }
            .tap(source, enabled, onClick),
        contentAlignment = Alignment.Center,
    ) {
        val shape = RoundedCornerShape(99.dp)
        Box(
            Modifier.heightIn(min = 32.dp)
                .background(fillColor, shape)
                .border(1.dp, borderColor, shape)
                .padding(horizontal = 12.dp, vertical = 5.dp),
            contentAlignment = Alignment.Center,
        ) {
            BasicText(label, style = type(13, if (selected) 600 else 500, fgColor, leading = 1.35f))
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
fun ManualEditDialog(
    diff: String,
    onDismiss: () -> Unit,
    onOverwrite: () -> Unit,
) {
    val c = LocalColors.current
    val insets = LocalInsets.current
    val shape = RoundedCornerShape(12.dp)
    val shadow = if (c === Colors.dark) Shadow(40.dp, Color(0x85070510), offset = DpOffset(0.dp, 16.dp))
    else Shadow(32.dp, Color(0x1F151B2B), offset = DpOffset(0.dp, 12.dp))
    BackHandler(onBack = onDismiss)
    Box(Modifier.fillMaxSize().k("manual.edit.dialog"), contentAlignment = Alignment.BottomCenter) {
        Box(
            Modifier.matchParentSize()
                .background(c.backdrop)
                .pointerInput(onDismiss) { detectTapGestures { onDismiss() } },
        )
        Column(
            Modifier.fillMaxWidth()
                .padding(start = 20.dp, end = 20.dp, bottom = insets.bottom + 36.dp)
                .pointerInput(Unit) { detectTapGestures { } }
                .dropShadow(shape, shadow).clip(shape)
                .background(c.surfaceElevated, shape).border(1.dp, c.frame, shape)
                .semantics { dialog(); contentDescription = "确认覆盖外部修改" }
                .padding(16.dp),
        ) {
            BasicText("检测到服务文件被外部修改", style = type(15, 600, c.ink))
            BasicText(
                "推理机器上的服务文件与上次保存不一致。确认覆盖后将用本次配置替换现有文件。",
                Modifier.padding(top = 6.dp),
                style = type(13, 450, c.soft, leading = 1.45f),
            )
            Box(
                Modifier.fillMaxWidth().padding(top = 10.dp)
                    .heightIn(min = 60.dp, max = 220.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(c.well)
                    .verticalScroll(rememberScrollState())
                    .padding(10.dp)
                    .k("manual.edit.diff"),
            ) {
                BasicText(
                    diff.ifBlank { "服务端未提供差异详情，覆盖前请确认已在推理机器核对。" },
                    style = type(12, 400, c.ink, leading = 1.55f).copy(fontFamily = FontFamily.Monospace),
                )
            }
            Row(
                Modifier.fillMaxWidth().padding(top = 14.dp),
                Arrangement.spacedBy(8.dp, Alignment.End),
                Alignment.CenterVertically,
            ) {
                Btn("取消", BtnKind.NORMAL, onDismiss, modifier = Modifier.k("manual.edit.cancel"))
                Btn("确认覆盖", BtnKind.DANGER, onOverwrite, modifier = Modifier.k("manual.edit.confirm"))
            }
        }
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
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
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
            .background(if (pressed) c.wash else Color.Transparent)
            .semantics {
                contentDescription = listOfNotNull(
                    name,
                    subtitle.takeIf { it.isNotEmpty() },
                    right.takeIf { it.isNotEmpty() },
                ).joinToString("，")
            }
            .clickable(source, null, role = Role.Button) { onClick(bounds) }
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
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    Row(
        modifier.fillMaxWidth().heightIn(min = 52.dp)
            .let { if (topDivider) it.edgeLine(c.line, top = true) else it }
            .background(if (pressed && enabled) c.wash else Color.Transparent)
            .alpha(if (enabled) 1f else 0.5f)
            .semantics {
                contentDescription = label
                toggleableState = if (checked) ToggleableState.On else ToggleableState.Off
                role = Role.Switch
            }
            .clickable(source, null, enabled = enabled, role = Role.Switch, onClick = onToggle)
            .padding(vertical = 8.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            BasicText(label.wrappable(), style = type(14, 500, c.ink))
            if (subtitle.isNotEmpty()) {
                BasicText(subtitle.wrappable(), style = type(13, 450, c.soft, leading = 1.45f))
            }
        }
        Toggle(checked)
    }
}

@Composable
fun RadioRow(
    title: String,
    subtitle: String = "",
    badge: Pair<String, BadgeTone>? = null,
    selected: Boolean,
    enabled: Boolean = true,
    topDivider: Boolean = false,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = LocalColors.current
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    Row(
        modifier.fillMaxWidth().heightIn(min = 52.dp)
            .let { if (topDivider) it.edgeLine(c.line, top = true) else it }
            .background(if (pressed && enabled) c.wash else Color.Transparent)
            .alpha(if (enabled) 1f else 0.48f)
            .semantics {
                this.selected = selected
                role = Role.RadioButton
            }
            .clickable(source, null, enabled = enabled, role = Role.RadioButton, onClick = onClick)
            .padding(vertical = 10.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(18.dp)
                .border(
                    width = if (selected) 5.dp else 1.5.dp,
                    color = if (selected) c.accent else c.controlLine,
                    shape = CircleShape,
                ),
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                BasicText(title.wrappable(), style = type(14, 600, c.ink))
                if (badge != null) Badge(badge.first, badge.second)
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
) {
    val c = LocalColors.current
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val shape = RoundedCornerShape(6.dp)
    val style = type(15, 450, if (enabled) c.ink else c.soft).let {
        if (mono) it.copy(fontFamily = FontFamily.Monospace) else it
    }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (label.isNotEmpty()) {
            BasicText(label, style = type(13, 500, c.soft))
        }
        // Compose Foundation 动态切换 visualTransformation 不会刷新 isPassword 语义，切换敏感状态时重建输入框节点。
        key(secret) {
            BasicTextField(
                value = value,
                onValueChange = onChange,
                enabled = enabled,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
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
                    .border(1.dp, if (error.isNotEmpty()) c.bad else c.controlLine, shape)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                singleLine = true,
                textStyle = style,
                interactionSource = source,
                cursorBrush = SolidColor(c.ink),
                visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
                keyboardOptions = KeyboardOptions(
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
        val gap = size.height / (lines + 1)
        for (i in 1..lines) {
            val y = gap * i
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
