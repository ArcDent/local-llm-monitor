package llmon.app.ui.settings

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlin.math.ceil
import kotlin.math.roundToInt
import llmon.app.core.Address
import llmon.app.core.AddressState
import llmon.app.core.AddressView
import llmon.app.core.Machine
import llmon.app.core.Parsed
import llmon.app.core.RunState
import llmon.app.core.Trouble
import llmon.app.core.Words
import llmon.app.ui.Action
import llmon.app.ui.Tab
import llmon.app.ui.bind.scanStep
import llmon.app.ui.board.isOffline
import llmon.app.ui.board.routeLabel
import llmon.app.ui.board.troubleDetail
import llmon.app.ui.board.woes
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.k
import llmon.app.ui.ops.editFocus
import llmon.app.ui.ops.scopeName
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private sealed interface AddrEdit {
    val text: String
    val original: String
    val error: String
    /** 认原来的地址，不认第几个：编辑期间撤销上一步，顺序会变。 */
    data class Existing(override val text: String, override val original: String, override val error: String = "") : AddrEdit
    data class New(override val text: String = "https://", override val original: String = "https://", override val error: String = "") : AddrEdit
}

private sealed interface AddrSlot {
    data class View(
        val addr: AddressView,
        val using: Boolean,
        val index: Int,
        val showMore: Boolean,
    ) : AddrSlot
    data class Edit(
        val text: String,
        val original: String,
        val error: String,
    ) : AddrSlot
}

@Composable
fun MachinePage(machine: Machine, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val c = LocalColors.current
    val clock = LocalClock.current
    val context = LocalContext.current
    val now = clock.millis()
    val lateCheck = now - machine.checkedAt > 45 * 60_000L
    val offline = machine.isOffline()

    var edit by remember(machine.id) { mutableStateOf<AddrEdit?>(null) }
    var menuFor by remember(machine.id) { mutableStateOf<String?>(null) }
    var menuAnchor by remember { mutableStateOf(Rect.Zero) }
    var askUnbind by remember(machine.id) { mutableStateOf(false) }
    val rowKeys = remember(machine.id) { mutableMapOf<String, Int>() }
    val keySeq = remember(machine.id) { intArrayOf(0) }

    val isDirty = edit != null && edit!!.text != edit!!.original
    DisposableEffect(edit != null, isDirty) {
        nav.dirty = isDirty
        if (edit != null) nav.setEditor { edit = null }
        onDispose { nav.dirty = false; nav.setEditor(null) }
    }

    // 撤销掉的正好是在编辑的那个，编辑框也跟着收起。
    val gone = (edit as? AddrEdit.Existing)?.let { e -> machine.addresses.none { it.url == e.original } } == true
    LaunchedEffect(gone) { if (gone) edit = null }

    fun saveEdit() {
        val current = edit ?: return
        if (current is AddrEdit.Existing && !isDirty) {
            edit = null
            return
        }
        val raw = current.text.trim()
        val parsed = if (raw.isEmpty()) null else Address.parse(raw)
        val normalized = (parsed as? Parsed.Ok)?.address?.url
        fun canonical(url: String) = (Address.parse(url) as? Parsed.Ok)?.address?.url ?: url
        val err = when {
            raw.isEmpty() -> "请填写地址"
            parsed == Parsed.Error.PUBLIC_IP -> "不能用公网 IP，请改用域名"
            normalized == null -> "要写成 http://地址:端口 或 https://域名"
            machine.addresses.any { canonical(it.url) == normalized && !(current is AddrEdit.Existing && it.url == current.original) } -> "已经有这个地址了"
            else -> ""
        }
        if (err.isNotEmpty()) {
            edit = when (current) {
                is AddrEdit.Existing -> current.copy(error = err)
                is AddrEdit.New -> current.copy(error = err)
            }
            return
        }
        val url = normalized!!
        val urls = machine.addresses.map { it.url }
        when (current) {
            is AddrEdit.Existing -> {
                // 改地址保存后沿用原来的行键，让 Rows 算同一行，不变成一删一增。
                rowKeys[url] = rowKeys.getOrPut(current.original) { ++keySeq[0] }
                send(Action.SaveAddresses(machine.id, urls.map { if (it == current.original) url else it }, "已改地址"))
            }
            is AddrEdit.New -> send(Action.SaveAddresses(machine.id, urls + url, "已添加地址"))
        }
        edit = null
    }

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.MachinePage(machine.id)) {
            BackBar(if (nav.place.tab == Tab.SET) "返回设置" else "返回", machine.name) { nav.back() }
            val woes = machine.woes()
            val reason = troubleDetail(machine)?.second ?: when {
                offline && machine.trouble != Trouble.AWAY ->
                    "所有地址都连不上。上次连接成功是 ${Words.clock(machine.staleSince ?: machine.checkedAt, clock.zone)}。"
                offline || woes.isNotEmpty() -> woes.firstOrNull() ?: "当前网络到不了"
                else -> null
            }
            Held(reason, arrive = Arrive.NOW) {
                Note(Tone.BAD, it, Modifier.padding(top = 12.dp, bottom = if (lateCheck) 0.dp else 12.dp).k("note.0"))
            }
            Fold(lateCheck, arrive = Arrive.NOW) {
                Note(Tone.WARN, "已经 ${Words.ago(machine.checkedAt, now)}没有检查。", Modifier.padding(top = 12.dp).k("note.late"))
            }
            Spacer(Modifier.height(if (lateCheck) GroupGap else 8.dp))
            SectionHead(if (reason != null) "地址" else machine.routeLabel() ?: "${machine.addresses.size} 个地址",
                tag = "cap.0", action = {
                    if (machine.addresses.size == 5) BasicText("最多 5 个", style = lineType(13, 20, color = c.soft))
                    else Fold(edit !is AddrEdit.New) {
                        Pill("添加地址", enabled = !isDirty, onClick = { edit = AddrEdit.New() },
                            modifier = Modifier.k("addr.add"), textModifier = Modifier.k("addr.add.text"))
                    }
                })
            Fold(isDirty) {
                BasicText("先保存或取消正在改的地址。", Modifier.padding(4.dp, 6.dp), style = lineType(13, 20, color = c.soft))
            }
            Group(tag = "group.0") {
                val used = HashSet<Int>(machine.addresses.size)
                val rows = machine.addresses.map { addr ->
                    var k = rowKeys.getOrPut(addr.url) { ++keySeq[0] }
                    if (!used.add(k)) {
                        k = ++keySeq[0]
                        rowKeys[addr.url] = k
                        used.add(k)
                    }
                    addr to k
                }
                key(machine.id) {
                    // 每行都画顶线，列表最顶 1dp 用底色盖住，换序和删首行时分隔线不闪也不出在第一行上面。
                    val maskTop = Modifier.drawWithContent {
                        drawContent()
                        val h = minOf(size.height, ceil(1.dp.toPx()))
                        if (h > 0f) drawRect(c.surfaceElevated, Offset.Zero, Size(size.width, h))
                    }
                    Rows(rows, key = { it.second }, modifier = maskTop) { i, (addr, _) ->
                        val cur = edit as? AddrEdit.Existing
                        val slot: AddrSlot = if (cur != null && cur.original == addr.url) {
                            AddrSlot.Edit(cur.text, cur.original, cur.error)
                        } else {
                            AddrSlot.View(addr, using = reason == null && !machine.loading && i == machine.route,
                                index = i, showMore = machine.addresses.size > 1)
                        }
                        val topLine = Modifier.drawBehind {
                            val inset = 16.dp.toPx()
                            drawRect(c.line, Offset(inset, 0f), Size(size.width - 2 * inset, 1.dp.toPx()))
                        }
                        Swap(slot, Modifier.fillMaxWidth().then(topLine), key = { it is AddrSlot.Edit },
                            immediate = slot is AddrSlot.Edit && slot.error.isNotEmpty()) { s ->
                            val requester = remember { FocusRequester() }
                            when (s) {
                                is AddrSlot.Edit -> InlineEdit(
                                    modifier = Modifier.padding(horizontal = 16.dp),
                                    focusRequester = requester,
                                    inputModifier = Modifier.editFocus(requester, cur?.original == s.original),
                                    value = s.text,
                                    label = "地址",
                                    error = s.error,
                                    onChange = {
                                        val active = edit as? AddrEdit.Existing
                                        if (active != null && active.original == s.original) edit = active.copy(text = it, error = "")
                                    },
                                    onCancel = { if ((edit as? AddrEdit.Existing)?.original == s.original) edit = null },
                                    onSave = { if ((edit as? AddrEdit.Existing)?.original == s.original) saveEdit() },
                                    topDivider = false,
                                )
                                is AddrSlot.View -> MachineAddress(
                                    addr = s.addr,
                                    sub = if (s.using) "正在使用" else "",
                                    index = s.index,
                                    enabled = !isDirty,
                                    showMore = s.showMore,
                                    onEdit = { if (!isDirty) edit = AddrEdit.Existing(s.addr.url, s.addr.url) },
                                    onMore = { rect -> menuAnchor = rect; menuFor = s.addr.url },
                                )
                            }
                        }
                    }
                    Held(edit as? AddrEdit.New, Modifier.fillMaxWidth().padding(horizontal = 16.dp), immediate = !edit?.error.isNullOrEmpty()) { adding ->
                        val requester = remember { FocusRequester() }
                        InlineEdit(
                            value = adding.text,
                            focusRequester = requester,
                            inputModifier = Modifier.editFocus(requester, edit is AddrEdit.New),
                            label = "新地址",
                            error = adding.error,
                            onChange = {
                                val active = edit as? AddrEdit.New
                                if (active != null) edit = active.copy(text = it, error = "")
                            },
                            onCancel = { if (edit is AddrEdit.New) edit = null },
                            onSave = { if (edit is AddrEdit.New) saveEdit() },
                            topDivider = false,
                        )
                    }
                }
            }
            Spacer(Modifier.height(GroupGap))
            Group(tag = "group.1") {
                GoRow("更换管理密钥", {
                    nav.protect { send(Action.StartBinding(scanStep(context), rekey = machine.id)) }
                }, "rekey", scopeName(machine.scope))
                Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).k("machine.version").padding(16.dp, 8.dp),
                    Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                    BasicText("推理机器上的版本", Modifier.weight(1f).k("machine.version.name"), style = lineType(15, 22))
                    BasicText(machine.version.ifEmpty { "不可用" }, Modifier.k("machine.version.right"), style = lineType(13, 18, color = c.soft))
                }
            }
            Spacer(Modifier.height(GroupGap))
            Btn("解除绑定", BtnKind.DANGER, { askUnbind = true }, wide = true, modifier = Modifier.k("unbind"))
        }

        val idx = menuFor?.let { url -> machine.addresses.indexOfFirst { it.url == url } } ?: -1
        val menuOpen = idx >= 0 && machine.addresses.size > 1 && !isDirty
        LaunchedEffect(menuOpen) { if (!menuOpen) menuFor = null }
        AddressMenu(menuAnchor.takeIf { menuOpen }, { menuFor = null }) {
            fun move(to: Int, said: String) {
                if (!menuOpen) return
                val next = machine.addresses.map { it.url }.toMutableList()
                val item = next.removeAt(idx)
                next.add(to, item)
                menuFor = null
                send(Action.SaveAddresses(machine.id, next, said))
            }
            if (idx > 0) MenuItem({ move(0, "已移到最前") }) { BasicText("移到最前", style = lineType(15, 22, 500)) }
            if (idx > 1) MenuItem({ move(idx - 1, "已上移") }) { BasicText("上移", style = lineType(15, 22, 500)) }
            if (machine.addresses.size > 1) {
                MenuItem({
                    if (!menuOpen) return@MenuItem
                    val urls = machine.addresses.map { it.url }
                    menuFor = null
                    send(Action.SaveAddresses(machine.id, urls.filterIndexed { k, _ -> k != idx }, "已删除地址"))
                }) { BasicText("删除", style = lineType(15, 22, 500, c.badFg)) }
            }
        }

        SureSheet(
            open = askUnbind,
            label = "解除绑定",
            title = "解除与 ${machine.name} 的绑定？",
            text = "手机会删除保存的地址和管理密钥，不再检查这台推理机器。生产实例继续运行，管理密钥不会被吊销。",
            confirmLabel = "解除绑定",
            onDismiss = { askUnbind = false },
            onConfirm = {
                askUnbind = false
                // 没保存的地址跟着一起不要了，不用再问。
                edit = null
                nav.dirty = false
                nav.setEditor(null)
                send(Action.Unbind(machine.id))
                nav.back()
            },
        )
    }
}

@Composable
internal fun AddressMenu(anchor: Rect?, onDismiss: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    val bounds = anchor ?: Rect.Zero
    val height = with(LocalDensity.current) { LocalConfiguration.current.screenHeightDp.dp.toPx() }
    val up = bounds.top > height - bounds.bottom
    AnimatedPopMenu(anchor != null, onDismiss, upwards = up, modifier = Modifier.layout { child, limits ->
        val gap = 6.dp.roundToPx()
        val room = if (up) bounds.top else limits.maxHeight - bounds.bottom
        val menu = child.measure(limits.copy(maxHeight = (room.roundToInt() - gap * 3).coerceAtLeast(0)))
        val x = minOf(bounds.right.roundToInt(), limits.maxWidth - 12.dp.roundToPx()) - menu.width
        val y = if (up) bounds.top.roundToInt() - gap - menu.height else bounds.bottom.roundToInt() + gap
        layout(menu.width, menu.height) { menu.place(maxOf(0, x), y) }
    }, content = content)
}

@Composable
internal fun MachineAddress(
    addr: AddressView, index: Int, sub: String, enabled: Boolean = true, showMore: Boolean = false,
    onEdit: (() -> Unit)? = null, onMore: (Rect) -> Unit = {},
) {
    val c = LocalColors.current
    val tag = "addr.$index"
    val (status, color) = when (addr.state) {
        AddressState.OK -> "已连通" to c.goodFg
        AddressState.NEVER -> "还没连上过" to c.soft
        AddressState.TRYING -> "正在试" to c.soft
        AddressState.FAILED -> addr.reason.ifEmpty { "连接超时" } to c.badFg
        AddressState.OTHER -> "不是同一台，已停止使用" to c.badFg
    }
    Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).k(tag).padding(16.dp, 8.dp, 4.dp, 8.dp),
        verticalAlignment = Alignment.CenterVertically) {
        val open = if (onEdit == null) Modifier else {
            val press = rememberPressProgress(enabled, survivesClick = false, targetKey = addr.url)
            Modifier.heightIn(min = 44.dp).k("$tag.open").semantics { contentDescription = "编辑 ${addr.url}" }
                .pressFeedback(press, onClick = onEdit).pressFill(press, c.ink.copy(alpha = 0f), c.ink)
                .padding(end = 12.dp)
        }
        Column(Modifier.weight(1f).then(open), verticalArrangement = Arrangement.Center) {
            BasicText(addr.url.wrappable(), Modifier.k("$tag.url"), style = lineType(15, 22, 500))
            Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                when (addr.state) {
                    AddressState.OK -> Icon(Glyph.CHECK, 12.dp, color)
                    AddressState.TRYING -> {
                        var visible by remember { mutableStateOf(false) }
                        Box(Modifier.trackBounds { visible = !it.isEmpty }) { TryingRing(visible) }
                    }
                    AddressState.NEVER -> StateMark(RunState.STOPPED)
                    AddressState.FAILED -> StateMark(RunState.FAILED)
                    AddressState.OTHER -> StateMark(RunState.UNAVAILABLE)
                }
                BasicText(sub.ifEmpty { status }, Modifier.k("$tag.state"), style = lineType(13, 20, color = color))
            }
        }
        if (showMore) {
            var bounds by remember { mutableStateOf(Rect.Zero) }
            IconBtn(Glyph.MORE, "${addr.url} 的更多操作", { onMore(bounds) }, enabled, bare = true,
                modifier = Modifier.trackBounds { bounds = it }.k("$tag.more"))
        }
    }
}
