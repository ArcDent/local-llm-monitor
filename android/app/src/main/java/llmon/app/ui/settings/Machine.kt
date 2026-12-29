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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.ceil
import kotlin.math.roundToInt
import llmon.app.core.Address
import llmon.app.core.AddressView
import llmon.app.core.Machine
import llmon.app.core.Parsed
import llmon.app.core.Scope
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
import llmon.app.ui.ops.rowPress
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
        val topDivider: Boolean,
        val showMore: Boolean,
    ) : AddrSlot
    data class Edit(
        val text: String,
        val original: String,
        val error: String,
        val topDivider: Boolean,
    ) : AddrSlot
}

private fun scopeLabel(scope: Scope): String = when (scope) {
    Scope.READ -> "只读"
    Scope.FULL -> "完全"
    Scope.OPERATE -> "看和启停"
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
            BackBar(if (nav.place.tab == Tab.SET) "返回设置" else "返回") { nav.back() }
            BasicText(machine.name.wrappable(), Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            BasicText(
                buildAnnotatedString {
                    append("${scopeLabel(machine.scope)} · ${machine.version}")
                    if (lateCheck) {
                        withStyle(SpanStyle(color = c.warnFg)) { append("，${Words.ago(machine.checkedAt, now)}没检查") }
                    }
                },
                Modifier.padding(top = 4.dp).k("sub"),
                style = type(13, 450, c.soft, leading = 1.54f),
            )

            val woes = machine.woes()
            val reason = troubleDetail(machine)?.second ?: when {
                offline && machine.trouble != Trouble.AWAY ->
                    "所有地址都连不上。上次连接成功是 ${Words.clock(machine.staleSince ?: machine.checkedAt, clock.zone)}。"
                offline || woes.isNotEmpty() -> woes.firstOrNull() ?: "当前网络到不了"
                else -> null
            }
            Column(Modifier.fillMaxWidth().padding(top = 20.dp)) {
                BasicText(buildAnnotatedString {
                    append("连接方式 · ")
                    if (reason != null) withStyle(SpanStyle(color = c.badFg)) { append(reason) }
                    else append(machine.routeLabel() ?: "${machine.addresses.size} 个地址")
                }, Modifier.padding(bottom = 4.dp).k("cap.0"), style = type(13, 500, c.soft, leading = 1.54f))
                if (edit != null) BasicText("先保存或取消当前编辑，再改其他地址。", style = type(13, 450, c.soft))
                if (machine.addresses.size == 5) BasicText("最多保存 5 个地址。", style = type(13, 450, c.soft))
                Column(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 12.dp)) {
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
                            if (h > 0f) drawRect(c.page, Offset.Zero, Size(size.width, h))
                        }
                        Rows(rows, key = { it.second }, modifier = maskTop) { i, (addr, _) ->
                            val cur = edit as? AddrEdit.Existing
                            val slot: AddrSlot = if (cur != null && cur.original == addr.url) {
                                AddrSlot.Edit(cur.text, cur.original, cur.error, topDivider = i > 0)
                            } else {
                                AddrSlot.View(addr, using = !offline && !machine.loading && woes.isEmpty() && i == machine.route,
                                    index = i, topDivider = i > 0, showMore = machine.addresses.size > 1)
                            }
                            val topLine = if (i == 0) {
                                Modifier.drawBehind {
                                    val stroke = 1.dp.toPx()
                                    drawLine(c.line, Offset(0f, stroke / 2f), Offset(size.width, stroke / 2f), stroke)
                                }
                            } else {
                                Modifier
                            }
                            Swap(slot, Modifier.fillMaxWidth().then(topLine), key = { it is AddrSlot.Edit },
                                immediate = slot is AddrSlot.Edit && slot.error.isNotEmpty()) { s ->
                                val requester = remember { FocusRequester() }
                                when (s) {
                                    is AddrSlot.Edit -> InlineEdit(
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
                                        topDivider = s.topDivider,
                                    )
                                    is AddrSlot.View -> AddrRow(
                                        addr = s.addr,
                                        using = s.using,
                                        index = s.index,
                                        topDivider = s.topDivider,
                                        editable = !isDirty,
                                        showMore = s.showMore && !isDirty,
                                        onEdit = { if (!isDirty) edit = AddrEdit.Existing(s.addr.url, s.addr.url) },
                                        onMore = { rect -> menuAnchor = rect; menuFor = s.addr.url },
                                    )
                                }
                            }
                        }
                        Held(edit as? AddrEdit.New, Modifier.fillMaxWidth(), immediate = !edit?.error.isNullOrEmpty()) { adding ->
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
                                topDivider = machine.addresses.isNotEmpty(),
                            )
                        }
                    }
                }
                key(machine.id) {
                    Fold(edit !is AddrEdit.New && machine.addresses.size < 5) {
                        Pill(
                            "添加地址",
                            enabled = !isDirty,
                            onClick = { edit = AddrEdit.New() },
                            modifier = Modifier.k("addr.add"),
                            textModifier = Modifier.k("addr.add.text"),
                        )
                    }
                }
            }

            Column(Modifier.fillMaxWidth().padding(top = 28.dp)) {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp)
                        .semantics { contentDescription = "更换管理密钥" }
                        .rowPress(rememberPressProgress(survivesClick = false)) {
                            nav.protect { send(Action.StartBinding(scanStep(context), rekey = machine.id)) }
                        }
                        .k("rekey"),
                    Arrangement.SpaceBetween,
                    Alignment.CenterVertically,
                ) {
                    BasicText("更换管理密钥", Modifier.k("rekey.name"), style = type(14, 450, c.ink))
                    Box(Modifier.padding(end = 2.dp)) { Icon(Glyph.RIGHT, 16.dp, c.soft) }
                }

                Spacer(Modifier.height(24.dp))
                Btn("解除绑定", BtnKind.DANGER, { askUnbind = true }, wide = true, modifier = Modifier.k("unbind"))
            }
        }

        val idx = menuFor?.let { url -> machine.addresses.indexOfFirst { it.url == url } } ?: -1
        val menuOpen = idx >= 0 && machine.addresses.size > 1 && !isDirty
        LaunchedEffect(menuOpen) { if (!menuOpen) menuFor = null }
        val density = LocalDensity.current
        val topPx = (menuAnchor.bottom + with(density) { 6.dp.toPx() }).roundToInt()
        AnimatedPopMenu(
            open = menuOpen,
            onDismiss = { menuFor = null },
            modifier = Modifier.align(Alignment.TopEnd)
                .padding(end = 12.dp)
                .offset { IntOffset(0, topPx) },
        ) {
            fun move(to: Int, said: String) {
                if (!menuOpen) return
                val next = machine.addresses.map { it.url }.toMutableList()
                val item = next.removeAt(idx)
                next.add(to, item)
                menuFor = null
                send(Action.SaveAddresses(machine.id, next, said))
            }
            if (idx > 0) MenuItem({ move(0, "已移到最前") }) { BasicText("移到最前", style = type(14, 450, c.ink)) }
            if (idx > 1) MenuItem({ move(idx - 1, "已上移") }) { BasicText("上移", style = type(14, 450, c.ink)) }
            if (machine.addresses.size > 1) {
                MenuItem({
                    if (!menuOpen) return@MenuItem
                    val urls = machine.addresses.map { it.url }
                    menuFor = null
                    send(Action.SaveAddresses(machine.id, urls.filterIndexed { k, _ -> k != idx }, "已删除地址"))
                }) { BasicText("删除", style = type(14, 450, c.badFg)) }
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
