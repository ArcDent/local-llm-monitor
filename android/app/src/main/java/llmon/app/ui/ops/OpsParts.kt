package llmon.app.ui.ops

import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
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
    return pressFeedback(press, role, onClick).pressFill(press,
        if (press.enabled) c.ink.copy(alpha = 0f) else c.well, c.ink)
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
fun PermGate(
    machineId: String,
    title: String,
    desc: String,
    send: (Action) -> Unit,
) {
    val context = LocalContext.current
    val text = desc.ifBlank { "${title}需要「完全」权限的管理密钥。" }
    Note(
        tone = null,
        text = text,
        modifier = Modifier.padding(top = 12.dp).k("perm.gate"),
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
fun BusyNote(text: String) {
    BasicText(
        text,
        Modifier.padding(vertical = 12.dp).k("busy"),
        style = type(13, 450, LocalColors.current.soft),
    )
}

// 每次失败都是独立事件，即使连续两次的说明完全相同。
internal class PageError(val text: String, val reveal: Boolean = false)

@Composable
internal fun ErrorBar(error: PageError?, onRetry: (() -> Unit)? = null) {
    if (error != null) key(error) { ErrorBar(error.text, onRetry, reveal = error.reveal) }
}

/** 用户刚点的操作失败时传 [reveal]，页面会滚到这条说明。读取失败和离线不滚，免得打断正在看的内容。 */
@Composable
fun ErrorBar(text: String, onRetry: (() -> Unit)? = null, reveal: Boolean = false) {
    if (text.isBlank()) return
    val view = remember { BringIntoViewRequester() }
    val above = with(LocalDensity.current) { (LocalInsets.current.top + 48.dp).toPx() }
    if (reveal) LaunchedEffect(text) {
        // 等这一帧排好版才有位置。上方留出状态栏和返回栏。
        withFrameNanos { }
        view.bringIntoView(Rect(0f, -above, 1f, 1f))
    }
    Note(
        tone = Tone.BAD,
        text = text,
        modifier = Modifier.bringIntoViewRequester(view).k("ops.err"),
        actions = onRetry?.let { retry ->
            { Pill("重试", onClick = retry) }
        },
    )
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
    val shape = RoundedCornerShape(12.dp)
    val style = lineType(15, 22, color = if (enabled) c.ink else c.soft).let {
        if (mono) it.copy(fontFamily = FontFamily.Monospace) else it
    }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (label.isNotEmpty()) {
            BasicText(label, labelModifier, style = lineType(13, 18, color = c.soft))
        }
        // 只换掩码不会刷新读屏的密码标记，敏感状态变化时要重建输入框。
        key(secret) {
            BasicTextField(
                value = value,
                onValueChange = onChange,
                enabled = enabled,
                modifier = inputModifier.then(if (focusRequester == null) Modifier else Modifier.focusRequester(focusRequester))
                    .onFocusChanged { if (it.isFocused && focusRequester == null) nav.cancelPortLocate() }
                    .fillMaxWidth().heightIn(min = 52.dp)
                    .semantics {
                        if (label.isNotEmpty()) contentDescription = label
                        if (error.isNotEmpty()) error(error)
                    }
                    .drawBehind {
                        if (focused) drawRoundRect(
                            c.focus,
                            Offset(-3.dp.toPx(), -3.dp.toPx()),
                            Size(size.width + 6.dp.toPx(), size.height + 6.dp.toPx()),
                            CornerRadius(15.dp.toPx()),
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

internal fun formatBytesProgress(done: Long, total: Long): String {
    if (total >= 1073741824L) return "${Words.gib(done).substringBefore(' ')} / ${Words.gib(total)}"
    return "${(done / 1048576.0).roundToInt()} / ${(total / 1048576.0).roundToInt()} MiB"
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

@Composable
internal fun WeightSearch(query: String, placeholder: String, onChange: (String) -> Unit) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(12.dp)
    val focus = LocalFocusManager.current
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val style = lineType(15, 22, color = if (query.isBlank()) c.muted else c.ink)
    Box(Modifier.fillMaxWidth().k("find")) {
        BasicTextField(query, onChange, Modifier.fillMaxWidth().heightIn(min = 48.dp).k("find.input")
            .semantics { contentDescription = placeholder }.background(c.surfaceElevated, shape)
            .border(if (focused) 2.dp else 1.dp, if (focused) c.focus else c.controlLine, shape)
            .padding(start = 38.dp, end = 14.dp), singleLine = true, textStyle = style, interactionSource = source,
            cursorBrush = SolidColor(c.ink), keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { focus.clearFocus() })) { input ->
            Box(contentAlignment = Alignment.CenterStart) {
                if (query.isEmpty()) BasicText(placeholder, style = style)
                input()
            }
        }
        Box(Modifier.align(Alignment.CenterStart).padding(start = 14.dp)) { Icon(Glyph.FIND, 16.dp, c.soft) }
    }
}

@Composable
internal fun ItemHead(tag: String, name: String, meta: String, failed: Boolean = false, right: @Composable () -> Unit) {
    val c = LocalColors.current
    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(10.dp)) {
        Column(Modifier.weight(1f)) {
            BasicText(name.wrappable(), Modifier.k("$tag.name"), style = lineType(15, 22, 600))
            if (meta.isNotEmpty()) BasicText(meta.wrappable(), Modifier.k("$tag.meta"),
                style = lineType(13, 20, color = if (failed) c.badFg else c.soft))
        }
        right()
    }
}

// 档位和规格的徽章与标题同行，下面的说明可以占满整行。
@Composable
internal fun OptionBody(tag: String, title: String, badge: Pair<String, StaticTone>?, selected: Boolean,
                        enabled: Boolean, onPick: () -> Unit, tier: Boolean = false, description: @Composable () -> Unit) {
    val c = LocalColors.current
    val press = rememberPressProgress(enabled, targetKey = tag)
    Row(Modifier.fillMaxWidth().k(tag).semantics { this.selected = selected }
        .pressFeedback(press, Role.RadioButton, onPick).pressFill(press, c.ink.copy(alpha = 0f), c.ink)
        .padding(16.dp, if (tier) 12.dp else 8.dp), Arrangement.spacedBy(12.dp),
        if (tier) Alignment.Top else Alignment.CenterVertically) {
        RadioMark(selected, enabled, modifier = Modifier.padding(top = if (tier) 1.dp else 0.dp).k("$tag.dot"))
        Column(Modifier.weight(1f)) {
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                BasicText(title, Modifier.weight(1f).k("$tag.name"), style = lineType(15, 22, 600, if (enabled) c.ink else c.muted))
                if (badge != null) StaticBadge(badge.first, badge.second, Modifier.k(if (tier) "$tag.fit" else "$tag.badge"))
            }
            description()
        }
    }
}
